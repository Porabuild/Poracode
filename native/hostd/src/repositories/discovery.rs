//! Finds the Git repositories of a project folder.
//!
//! Two sources: `.gitmodules` of the root repository, at any depth, and `.git`
//! entries up to two levels below the folder. Links are never followed, so a
//! found path cannot leave the project. A WSL project is read by a script
//! inside its distribution, because Windows cannot judge Linux links.

use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;

use poracode_paths::watch::ignored_tree;

use crate::native_supervisor::git_workspace::{
    GitExecOptions, ProjectLocation, exec_git_opts, exec_shell_script, submodule_checkout_paths,
};

/// Limits of one scan. The first level is read whole before the second starts,
/// so a huge folder still shows the repositories directly inside it.
const MAX_ENTRIES: usize = 20_000;
const MAX_FOUND: usize = 500;
const MAX_WATCHED_FOLDERS: usize = 2_000;
const MAX_GIT_FILE_BYTES: u64 = 8 * 1024;

const WSL_SCAN: &str = concat!(include_str!("git_folder.sh"), include_str!("scan.sh"));
const WSL_PROBE: &str = concat!(include_str!("git_folder.sh"), include_str!("probe.sh"));

/// Where a checkout keeps its Git data, as absolute paths of the project's
/// own system.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GitFolder {
    pub git_dir: String,
    /// Shared by all worktrees of one repository.
    pub common_dir: String,
}

impl GitFolder {
    fn is_linked_worktree(&self) -> bool {
        self.git_dir != self.common_dir
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Probe {
    Ready(GitFolder),
    Missing,
    /// The folder is there without a repository in it.
    Empty,
    /// A link leads out of the project.
    Outside,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Found {
    /// Relative to the project, with forward slashes.
    pub path: String,
    pub submodule: bool,
    pub probe: Probe,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct Discovery {
    /// The repository at the project folder itself.
    pub root: Option<GitFolder>,
    /// The repository that contains a project folder which is not one itself.
    pub outer: Option<GitFolder>,
    pub found: Vec<Found>,
    /// A limit ended the scan early.
    pub truncated: bool,
    stamp: Vec<Stamp>,
}

type Stamp = (PathBuf, Option<(SystemTime, u64)>);

#[derive(Default)]
struct Scan {
    root: Option<GitFolder>,
    outer: Option<GitFolder>,
    candidates: Vec<(String, GitFolder)>,
    /// Folders whose content decided the result, relative to the project.
    folders: Vec<String>,
    truncated: bool,
}

impl Discovery {
    /// Whether nothing that the scan depended on has changed since.
    pub(crate) fn is_current(&self) -> bool {
        self.stamp
            .iter()
            .all(|(path, before)| stamp_of(path) == *before)
    }
}

fn stamp_of(path: &Path) -> Option<(SystemTime, u64)> {
    let meta = fs::symlink_metadata(path).ok()?;
    // The size of a folder is not stable on every system.
    let size = if meta.is_dir() { 0 } else { meta.len() };
    Some((meta.modified().ok()?, size))
}

pub(crate) fn discover(location: &ProjectLocation) -> Result<Discovery, String> {
    let host_root = PathBuf::from(location.fs_path());
    // Taken before reading, so a change during the scan makes it stale.
    let mut stamp: Vec<Stamp> = ["", ".gitmodules", ".gitignore"]
        .iter()
        .map(|name| host_root.join(name))
        .map(|path| (path.clone(), stamp_of(&path)))
        .collect();
    let mut scan = if location.is_wsl() {
        scan_with_shell(location)?
    } else {
        scan_native(&host_root)?
    };
    let relevant = |path: &str| !ignored_tree(&format!("{path}/"));
    scan.candidates.retain(|(path, _)| relevant(path));

    let mut found: BTreeMap<String, Found> = BTreeMap::new();
    if scan.root.is_some() {
        let mut modules = submodule_checkout_paths(location)?;
        modules.truncate(MAX_FOUND);
        for (path, probe) in modules.iter().zip(probe_inside(location, &modules)?) {
            if probe == Probe::Outside {
                continue;
            }
            found.insert(
                path.clone(),
                Found {
                    path: path.clone(),
                    submodule: true,
                    probe,
                },
            );
        }
        let others: Vec<&str> = scan
            .candidates
            .iter()
            .map(|(path, _)| path.as_str())
            .filter(|path| !found.contains_key(*path))
            .collect();
        let ignored = ignored_by_git(location, &others)?;
        scan.candidates.retain(|(path, _)| !ignored.contains(path));
    }
    for (path, folder) in scan.candidates {
        found.entry(path.clone()).or_insert(Found {
            path,
            submodule: false,
            probe: Probe::Ready(folder),
        });
    }

    let waiting = found
        .values()
        .filter(|entry| !matches!(entry.probe, Probe::Ready(_)))
        .map(|entry| entry.path.clone());
    let folders: Vec<String> = scan
        .folders
        .into_iter()
        .chain(waiting)
        .take(MAX_WATCHED_FOLDERS)
        .collect();
    stamp.extend(folders.into_iter().map(|folder| {
        let path = join_relative(&host_root, &folder);
        let now = stamp_of(&path);
        (path, now)
    }));
    let truncated = scan.truncated || found.len() > MAX_FOUND;
    Ok(Discovery {
        root: scan.root,
        outer: scan.outer,
        found: found.into_values().take(MAX_FOUND).collect(),
        truncated,
        stamp,
    })
}

fn join_relative(root: &Path, relative: &str) -> PathBuf {
    relative
        .split('/')
        .filter(|part| !part.is_empty())
        .fold(root.to_path_buf(), |path, part| path.join(part))
}

fn scan_native(root: &Path) -> Result<Scan, String> {
    let mut scan = Scan {
        // Git follows a linked `.git`, and the user picked this folder.
        root: git_folder(root, true),
        ..Scan::default()
    };
    if scan.root.is_none() {
        scan.outer = root
            .ancestors()
            .skip(1)
            .find_map(|folder| git_folder(folder, true));
    }
    let mut left = MAX_ENTRIES;
    let mut first = Vec::new();
    let names = child_folders(root, &mut left, &mut scan.truncated)
        .map_err(|error| format!("Cannot read the project folder: {error}"))?;
    for name in names {
        visit(root, name, &mut scan, Some(&mut first));
    }
    for parent in first {
        if left == 0 {
            scan.truncated = true;
            break;
        }
        // One unreadable folder holds no repository that could be used.
        let Ok(names) = child_folders(
            &join_relative(root, &parent),
            &mut left,
            &mut scan.truncated,
        ) else {
            continue;
        };
        scan.folders.push(parent.clone());
        for name in names {
            visit(root, format!("{parent}/{name}"), &mut scan, None);
        }
    }
    Ok(scan)
}

/// Records a repository, or queues a plain folder for the next level. A
/// repository's own content belongs to it and is not searched.
fn visit(root: &Path, relative: String, scan: &mut Scan, next: Option<&mut Vec<String>>) {
    match git_folder(&join_relative(root, &relative), false) {
        Some(folder) if folder.is_linked_worktree() => {}
        Some(folder) => scan.candidates.push((relative, folder)),
        None => {
            if let Some(next) = next {
                next.push(relative);
            }
        }
    }
}

fn child_folders(
    folder: &Path,
    left: &mut usize,
    truncated: &mut bool,
) -> std::io::Result<Vec<String>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(folder)? {
        if *left == 0 {
            *truncated = true;
            break;
        }
        *left -= 1;
        let entry = entry?;
        // Not true for a link to a folder, or for a Windows junction.
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        // A name that is not Unicode cannot travel to clients.
        if let Ok(name) = entry.file_name().into_string()
            && !ignored_tree(&format!("{name}/"))
        {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

/// The Git data of a checkout whose top folder is `folder`.
fn git_folder(folder: &Path, follow_link: bool) -> Option<GitFolder> {
    let entry = folder.join(".git");
    let mut kind = fs::symlink_metadata(&entry).ok()?.file_type();
    if kind.is_symlink() {
        if !follow_link {
            return None;
        }
        kind = fs::metadata(&entry).ok()?.file_type();
    }
    let git_dir = if kind.is_dir() {
        entry
    } else {
        let text = read_small(&entry)?;
        folder.join(text.lines().next()?.strip_prefix("gitdir: ")?.trim_end())
    };
    if !git_dir.join("HEAD").is_file() {
        return None;
    }
    let git_dir = fs::canonicalize(git_dir).ok()?;
    let common_dir = match read_small(&git_dir.join("commondir")) {
        Some(common) => fs::canonicalize(git_dir.join(common.trim_end())).ok()?,
        None => git_dir.clone(),
    };
    let text = |path: PathBuf| path.into_os_string().into_string().ok();
    Some(GitFolder {
        git_dir: text(git_dir)?,
        common_dir: text(common_dir)?,
    })
}

fn read_small(path: &Path) -> Option<String> {
    let mut text = String::new();
    fs::File::open(path)
        .ok()?
        .take(MAX_GIT_FILE_BYTES)
        .read_to_string(&mut text)
        .ok()?;
    Some(text)
}

/// The branch checked out in `folder`, read without starting Git. `Ok(None)`
/// for a detached HEAD and for formats that do not name the branch there.
pub(crate) fn current_branch(
    location: &ProjectLocation,
    folder: &GitFolder,
) -> Result<Option<String>, String> {
    let path = location.host_path(&folder.git_dir).join("HEAD");
    let head = read_small(&path).ok_or("The repository's HEAD could not be read.")?;
    Ok(head
        .trim_end()
        .strip_prefix("ref: refs/heads/")
        .filter(|branch| !branch.is_empty() && *branch != ".invalid")
        .map(str::to_owned))
}

/// Which of the candidates the root repository ignores.
fn ignored_by_git(location: &ProjectLocation, paths: &[&str]) -> Result<Vec<String>, String> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let input = paths.iter().fold(String::new(), |mut input, path| {
        input.push_str(path);
        input.push('\0');
        input
    });
    let options = GitExecOptions {
        // Exit code 1: none of them.
        accepted_exit_codes: &[1],
        stdin_input: Some(&input),
        ..GitExecOptions::default()
    };
    let ignored = exec_git_opts(location, &["check-ignore", "-z", "--stdin"], &options)?;
    Ok(ignored
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
        .collect())
}

/// Looks at paths relative to the project, in order.
fn probe_inside(location: &ProjectLocation, paths: &[String]) -> Result<Vec<Probe>, String> {
    if location.is_wsl() {
        return probe_with_shell(location, "inside", paths);
    }
    let root = fs::canonicalize(location.fs_path())
        .map_err(|error| format!("Cannot read the project folder: {error}"))?;
    Ok(paths
        .iter()
        .map(|path| {
            let folder = join_relative(&root, path);
            match fs::canonicalize(&folder) {
                Ok(real) if !real.starts_with(&root) => Probe::Outside,
                Ok(_) => probe_folder(&folder),
                Err(_) => Probe::Missing,
            }
        })
        .collect())
}

/// Looks at folders anywhere on the project's system, in order.
pub(crate) fn probe_folders(
    location: &ProjectLocation,
    paths: &[String],
) -> Result<Vec<Probe>, String> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    if location.is_wsl() {
        return probe_with_shell(location, "anywhere", paths);
    }
    Ok(paths
        .iter()
        .map(|path| probe_folder(Path::new(path)))
        .collect())
}

fn probe_folder(folder: &Path) -> Probe {
    match fs::metadata(folder) {
        Ok(meta) if meta.is_dir() => git_folder(folder, true).map_or(Probe::Empty, Probe::Ready),
        _ => Probe::Missing,
    }
}

/// Whether `folder` still is inside the project once links are resolved. WSL
/// scans cannot be rechecked from here and are trusted while they are cached.
pub(crate) fn stays_inside(location: &ProjectLocation, relative: &str) -> bool {
    if location.is_wsl() {
        return true;
    }
    let root = PathBuf::from(location.fs_path());
    match (
        fs::canonicalize(&root),
        fs::canonicalize(join_relative(&root, relative)),
    ) {
        (Ok(root), Ok(folder)) => folder.starts_with(root),
        _ => false,
    }
}

/// `path` relative to `root`, both of the project's own system. Compares the
/// text only, so it costs nothing for a path of another project.
pub(crate) fn relative_to(location: &ProjectLocation, path: &str) -> Option<String> {
    let windows = matches!(location, ProjectLocation::Windows { .. });
    let parts = |path: &str| -> Option<Vec<String>> {
        let path = if windows {
            path.replace('\\', "/")
        } else {
            path.to_owned()
        };
        let mut parts = Vec::new();
        for part in path.split('/').filter(|part| !matches!(*part, "" | ".")) {
            if part == ".." {
                return None;
            }
            parts.push(part.to_owned());
        }
        Some(parts)
    };
    let root = parts(location.posix_path())?;
    let path = parts(path)?;
    let same = |a: &str, b: &str| {
        if windows {
            a.to_lowercase() == b.to_lowercase()
        } else {
            a == b
        }
    };
    let inside = path.len() > root.len() && root.iter().zip(&path).all(|(a, b)| same(a, b));
    inside.then(|| path[root.len()..].join("/"))
}

fn scan_with_shell(location: &ProjectLocation) -> Result<Scan, String> {
    let output = exec_shell_script(location, WSL_SCAN, &[&MAX_ENTRIES.to_string()])?;
    let mut fields = output.split('\0');
    let mut scan = Scan::default();
    while let Some(kind) = fields.next().filter(|kind| !kind.is_empty()) {
        let (Some(path), Some(git_dir), Some(common_dir)) =
            (fields.next(), fields.next(), fields.next())
        else {
            return Err("The project folder scan was cut short.".to_owned());
        };
        let folder = GitFolder {
            git_dir: git_dir.to_owned(),
            common_dir: common_dir.to_owned(),
        };
        match kind {
            "root" => scan.root = Some(folder),
            "outer" => scan.outer = Some(folder),
            "found" if folder.is_linked_worktree() => {}
            "found" => scan.candidates.push((path.to_owned(), folder)),
            "folder" => scan.folders.push(path.to_owned()),
            "truncated" => scan.truncated = true,
            "end" => return Ok(scan),
            _ => return Err("The project folder scan was not understood.".to_owned()),
        }
    }
    Err("The project folder scan was cut short.".to_owned())
}

fn probe_with_shell(
    location: &ProjectLocation,
    scope: &str,
    paths: &[String],
) -> Result<Vec<Probe>, String> {
    let mut out = Vec::with_capacity(paths.len());
    // Windows limits the length of a command line.
    for paths in paths.chunks(50) {
        let args: Vec<&str> = std::iter::once(scope)
            .chain(paths.iter().map(String::as_str))
            .collect();
        let output = exec_shell_script(location, WSL_PROBE, &args)?;
        let fields: Vec<&str> = output.split('\0').collect();
        if fields.len() != paths.len() * 3 + 1 {
            return Err("The repository check was cut short.".to_owned());
        }
        for entry in fields.as_chunks::<3>().0 {
            out.push(match entry[0] {
                "ready" => Probe::Ready(GitFolder {
                    git_dir: entry[1].to_owned(),
                    common_dir: entry[2].to_owned(),
                }),
                "missing" => Probe::Missing,
                "empty" => Probe::Empty,
                "outside" => Probe::Outside,
                _ => return Err("The repository check was not understood.".to_owned()),
            });
        }
    }
    Ok(out)
}

/// An absolute path without `..`, as typed or picked by the user.
pub(crate) fn is_plain_absolute(location: &ProjectLocation, path: &str) -> bool {
    let absolute = match location {
        ProjectLocation::Windows { .. } => {
            let bytes = path.as_bytes();
            matches!(bytes, [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic())
                || path.starts_with(r"\\")
        }
        _ => path.starts_with('/'),
    };
    absolute
        && !path.contains(char::is_control)
        && !Path::new(path)
            .components()
            .any(|part| part == Component::ParentDir)
        && !path.split(['/', '\\']).any(|part| part == "..")
}

#[cfg(test)]
mod tests;
