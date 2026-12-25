//! Following links inside a WSL project.
//!
//! Windows cannot follow a Linux link seen through the WSL share. The host
//! opens a path itself only while it finds no link in it; otherwise the
//! distribution resolves it, containment is judged on the real Linux paths, and
//! the host opens that real path and nothing else.

use super::super::wsl::{exec_args, validate_distro_name};
use super::*;

/// Arguments: `resolve` or `list`, the project root, a path under it. Prints,
/// NUL-terminated, the kind and real path of the root and of the path (`d`
/// directory, `f` file, `o` other, `n` nothing there). `list` adds the name,
/// kind and real path of every link in that directory.
pub(super) const DISTRO_PATHS_SCRIPT: &str = r#"command -v readlink >/dev/null || { echo 'readlink is not available' >&2; exit 127; }
put() {
  if [ -e "$1" ] && p=$(readlink -f -- "$1" && echo .); then
    if [ -d "$1" ]; then k=d; elif [ -f "$1" ]; then k=f; else k=o; fi
    p=${p%??}
  else
    k=n p=
  fi
  printf '%s\0%s\0' "$k" "$p"
}
mode=$1 root=${2%/}
put "${root:-/}"
put "$root/$3"
[ "$mode" = list ] && [ "$k" = d ] || exit 0
dir=${p%/}
for entry in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
  [ -L "$entry" ] || continue
  printf '%s\0' "${entry##*/}"
  put "$entry"
done
exit 0"#;

const MAX_ANSWER_BYTES: usize = 8 * 1024 * 1024;
const UNVERIFIED: &str = "The path could not be verified inside the project.";
const OUTSIDE: &str = "Path escapes the project root.";

/// Where this host meets a distribution's files.
pub(super) trait DistroHost: Send + Sync {
    /// Runs [`DISTRO_PATHS_SCRIPT`] in `distro` and returns what it printed.
    fn run(&self, distro: &str, args: &[&str]) -> Result<Vec<u8>, String>;
    /// Where this host opens a Linux path of `distro`.
    fn host_path(&self, distro: &str, linux_path: &str) -> PathBuf;
    /// Whether the entry is a link, which only the distribution may follow.
    fn is_link(&self, path: &Path, meta: &fs::Metadata) -> bool;
}

pub(super) struct SystemDistroHost;

impl DistroHost for SystemDistroHost {
    fn run(&self, distro: &str, args: &[&str]) -> Result<Vec<u8>, String> {
        let distro = validate_distro_name(distro)?;
        let mut command = super::super::binary_exec::hidden_command("wsl.exe");
        let script = ["/bin/sh", "-c", DISTRO_PATHS_SCRIPT, "poracode-paths"];
        command.args(exec_args(distro, None, script.iter().chain(args).copied()));
        command.env("WSL_UTF8", "1");
        let failed = |detail: &str| {
            format!("Failed to resolve paths in WSL distribution {distro}: {detail}")
        };
        let output = super::super::binary_exec::run_command_with_output_limit(
            command,
            GIT_DEFAULT_TIMEOUT,
            MAX_ANSWER_BYTES,
        )
        .map_err(|err| failed(&err))?;
        if !output.status.success() {
            // `wsl.exe` words its own failures on stdout.
            let said = [&output.stderr, &output.stdout]
                .into_iter()
                .map(|bytes| String::from_utf8_lossy(bytes).trim().to_owned())
                .find(|text| !text.is_empty())
                .unwrap_or_else(|| output.status.to_string());
            return Err(failed(&said.chars().take(300).collect::<String>()));
        }
        Ok(output.stdout)
    }

    fn host_path(&self, distro: &str, linux_path: &str) -> PathBuf {
        PathBuf::from(
            wsl_drvf_to_windows_path(linux_path)
                .unwrap_or_else(|| location_unc_path(distro, linux_path)),
        )
    }

    fn is_link(&self, path: &Path, meta: &fs::Metadata) -> bool {
        if meta.file_type().is_symlink() {
            return true;
        }
        // On the share, any reparse point is something Windows may not follow.
        // Elsewhere other reparse points, such as cloud files, are not links.
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            let share = path.to_string_lossy().to_ascii_lowercase();
            meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
                && (share.starts_with(r"\\wsl") || share.starts_with(r"\\?\unc\wsl"))
        }
        #[cfg(not(windows))]
        {
            let _ = path;
            false
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum ResolveError {
    /// Nothing is there.
    Missing(String),
    /// It is there, or may be, and must not be opened.
    Refused(String),
    /// The question could not be answered.
    Failed(String),
}

impl From<ResolveError> for String {
    fn from(error: ResolveError) -> Self {
        match error {
            ResolveError::Missing(message)
            | ResolveError::Refused(message)
            | ResolveError::Failed(message) => message,
        }
    }
}

fn missing(what: &str) -> ResolveError {
    ResolveError::Missing(format!("{what}: No such file or directory"))
}

/// A project folder as this host may open it.
pub(super) struct ContainedRoot {
    /// Canonical; for a WSL project also free of links.
    pub(super) host: PathBuf,
    /// The distribution and the project path in it.
    wsl: Option<(String, String)>,
}

impl ContainedRoot {
    pub(super) fn is_wsl(&self) -> bool {
        self.wsl.is_some()
    }
}

/// What the distribution says about one path.
struct Found {
    kind: String,
    real: String,
}

struct Answer {
    /// The real Linux path of the root, and where this host opens it.
    real_root: String,
    host_root: PathBuf,
    target: Found,
    links: Vec<(String, Found)>,
}

impl Answer {
    /// The host path of `found`, proven to be inside the root and link-free.
    fn open(&self, host: &dyn DistroHost, found: &Found) -> Result<PathBuf, ResolveError> {
        let inner = if found.real == self.real_root {
            ""
        } else {
            found
                .real
                .strip_prefix(self.real_root.trim_end_matches('/'))
                .and_then(|rest| rest.strip_prefix('/'))
                .ok_or_else(|| ResolveError::Refused(OUTSIDE.to_owned()))?
        };
        // Windows would read these as a separator, a stream or another folder.
        if inner.contains(['\\', ':']) || inner.split('/').any(|part| part == "..") {
            return Err(ResolveError::Refused(UNVERIFIED.to_owned()));
        }
        match probe(host, &self.host_root, inner) {
            Probe::Direct(path) => Ok(path),
            Probe::Missing => Err(missing("Failed to resolve path")),
            Probe::Ask => Err(ResolveError::Refused(UNVERIFIED.to_owned())),
        }
    }
}

enum Probe {
    /// The host reaches the entry inside the root without following a link.
    Direct(PathBuf),
    /// There is nothing there, and no link led to that.
    Missing,
    /// Only the distribution can tell.
    Ask,
}

/// Looks for `relative` under the canonical `root` using the host alone.
fn probe(host: &dyn DistroHost, root: &Path, relative: &str) -> Probe {
    let mut current = root.to_path_buf();
    for part in relative.split('/').filter(|part| !part.is_empty()) {
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(meta) if host.is_link(&current, &meta) => return Probe::Ask,
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Probe::Missing,
            Err(_) => return Probe::Ask,
        }
    }
    match fs::canonicalize(&current) {
        Ok(real) if real.starts_with(root) => Probe::Direct(real),
        _ => Probe::Ask,
    }
}

/// One `wsl.exe` launch about `relative` under `linux_root`.
fn ask(
    host: &dyn DistroHost,
    distro: &str,
    linux_root: &str,
    relative: &str,
    list: bool,
) -> Result<Answer, ResolveError> {
    let mode = if list { "list" } else { "resolve" };
    let relative = if relative.is_empty() { "." } else { relative };
    let output = host
        .run(distro, &[mode, linux_root, relative])
        .map_err(ResolveError::Failed)?;
    let unreadable = || {
        ResolveError::Failed(format!(
            "WSL distribution {distro} gave an unreadable answer about {linux_root}."
        ))
    };
    let mut fields = output
        .strip_suffix(b"\0")
        .ok_or_else(unreadable)?
        .split(|byte| *byte == 0)
        .map(std::str::from_utf8);
    let mut text = || fields.next().and_then(Result::ok).ok_or_else(unreadable);
    let root = Found {
        kind: text()?.to_owned(),
        real: text()?.to_owned(),
    };
    let target = Found {
        kind: text()?.to_owned(),
        real: text()?.to_owned(),
    };
    let mut links = Vec::new();
    while let Some(name) = fields.next() {
        let (Some(kind), Some(real)) = (fields.next(), fields.next()) else {
            return Err(unreadable());
        };
        // A name that is not text stays unconfirmed, so it opens nothing.
        if let (Ok(name), Ok(kind), Ok(real)) = (name, kind, real) {
            let (kind, real) = (kind.to_owned(), real.to_owned());
            links.push((name.to_owned(), Found { kind, real }));
        }
    }
    if root.kind != "d" {
        return Err(missing(&format!(
            "Failed to resolve project root {linux_root}"
        )));
    }
    // Windows drops a trailing dot or space, which would name another folder.
    if !root.real.starts_with('/')
        || root.real.contains(['\\', ':'])
        || root.real.split('/').any(|part| part.ends_with(['.', ' ']))
    {
        return Err(ResolveError::Refused(UNVERIFIED.to_owned()));
    }
    let host_root = fs::canonicalize(host.host_path(distro, &root.real)).map_err(|err| {
        ResolveError::Failed(format!(
            "Failed to resolve project root {linux_root}: {err}"
        ))
    })?;
    Ok(Answer {
        real_root: root.real,
        host_root,
        target,
        links,
    })
}

/// A directory of a WSL project.
pub(super) struct DistroDirectory {
    pub(super) path: PathBuf,
    pub(super) entries: Vec<fs::DirEntry>,
    /// Links the distribution reported, with the real path of each one that
    /// leads to a directory inside the project.
    pub(super) links: HashMap<String, Option<PathBuf>>,
}

fn read_entries(path: &Path) -> Result<Vec<fs::DirEntry>, ResolveError> {
    fs::read_dir(path)
        .and_then(Iterator::collect)
        .map_err(|err| {
            ResolveError::Failed(format!(
                "Failed to read directory {}: {err}",
                path.display()
            ))
        })
}

fn contained(root: &Path, relative: &str) -> Result<PathBuf, ResolveError> {
    resolve_contained_existing_path(root, relative).map_err(|message| {
        // Windows words a missing parent folder as its own error.
        if message.contains("No such file")
            || message.contains("os error 2")
            || (cfg!(windows) && message.contains("os error 3"))
        {
            ResolveError::Missing(message)
        } else {
            ResolveError::Refused(message)
        }
    })
}

impl GitWorkspaceService {
    pub(super) fn contained_root(
        &self,
        location: &ProjectLocation,
    ) -> Result<ContainedRoot, ResolveError> {
        let path = PathBuf::from(location.fs_path());
        let ProjectLocation::Wsl {
            distro, linux_path, ..
        } = location
        else {
            return Ok(ContainedRoot {
                host: contained(&path, "")?,
                wsl: None,
            });
        };
        let host = match fs::canonicalize(&path) {
            Ok(host) => host,
            Err(_) => ask(self.distro.as_ref(), distro, linux_path, "", false)?.host_root,
        };
        Ok(ContainedRoot {
            host,
            wsl: Some((distro.clone(), linux_path.clone())),
        })
    }

    /// The path to open for an existing entry under an already opened root.
    pub(super) fn resolve_in(
        &self,
        root: &ContainedRoot,
        relative: &str,
    ) -> Result<PathBuf, ResolveError> {
        let Some((distro, linux_root)) = &root.wsl else {
            return contained(&root.host, relative);
        };
        match probe(self.distro.as_ref(), &root.host, relative) {
            Probe::Direct(path) => Ok(path),
            Probe::Missing => Err(missing(&format!("Failed to resolve path {relative}"))),
            Probe::Ask => self
                .ask_for(distro, linux_root, relative)
                .map(|(_, path)| path),
        }
    }

    /// The path the host opens for an entry under [`Self::resolve_in`]'s root
    /// that needs no question: `None` for anything behind a link in WSL.
    pub(super) fn resolve_without_links(
        &self,
        root: &ContainedRoot,
        relative: &str,
    ) -> Option<PathBuf> {
        if root.wsl.is_none() {
            return contained(&root.host, relative).ok();
        }
        match probe(self.distro.as_ref(), &root.host, relative) {
            Probe::Direct(path) => Some(path),
            Probe::Missing | Probe::Ask => None,
        }
    }

    /// The canonical root and the path to open for an existing project entry.
    /// A WSL project costs at most one launch, and none without a link.
    pub(super) fn resolve_project_entry(
        &self,
        location: &ProjectLocation,
        relative: &str,
    ) -> Result<(PathBuf, PathBuf), ResolveError> {
        let root = PathBuf::from(location.fs_path());
        let ProjectLocation::Wsl {
            distro, linux_path, ..
        } = location
        else {
            let path = contained(&root, relative)?;
            return Ok((contained(&root, "")?, path));
        };
        self.resolve_distro_entry(distro, linux_path, &root, relative)
    }

    fn resolve_distro_entry(
        &self,
        distro: &str,
        linux_root: &str,
        host_root: &Path,
        relative: &str,
    ) -> Result<(PathBuf, PathBuf), ResolveError> {
        if let Ok(root) = fs::canonicalize(host_root) {
            match probe(self.distro.as_ref(), &root, relative) {
                Probe::Direct(path) => return Ok((root, path)),
                Probe::Missing => {
                    return Err(missing(&format!("Failed to resolve path {relative}")));
                }
                Probe::Ask => {}
            }
        }
        self.ask_for(distro, linux_root, relative)
    }

    fn ask_for(
        &self,
        distro: &str,
        linux_root: &str,
        relative: &str,
    ) -> Result<(PathBuf, PathBuf), ResolveError> {
        let answer = ask(self.distro.as_ref(), distro, linux_root, relative, false)?;
        if answer.target.kind == "n" {
            return Err(missing(&format!("Failed to resolve path {relative}")));
        }
        let path = answer.open(self.distro.as_ref(), &answer.target)?;
        Ok((answer.host_root, path))
    }

    /// The path to open for an absolute path of the project's system, which may
    /// be outside the project. In WSL a link may lead anywhere below the folder
    /// that holds it, and no further.
    pub(super) fn resolve_absolute(
        &self,
        location: &ProjectLocation,
        absolute: &str,
    ) -> Result<PathBuf, ResolveError> {
        if let ProjectLocation::Wsl { distro, .. } = location
            && absolute.starts_with('/')
            && let Some((parent, name)) = absolute.rsplit_once('/')
            && !matches!(name, "" | "." | "..")
            && !name.contains('\\')
        {
            let parent = if parent.is_empty() { "/" } else { parent };
            let host_parent = self.distro.host_path(distro, parent);
            return self
                .resolve_distro_entry(distro, parent, &host_parent, name)
                .map(|(_, path)| path);
        }
        Ok(location.host_path(absolute))
    }

    /// A directory of a WSL project. One launch covers a linked folder and
    /// every link in it; a folder without links needs none.
    pub(super) fn list_distro_directory(
        &self,
        location: &ProjectLocation,
        relative: &str,
    ) -> Result<DistroDirectory, ResolveError> {
        let ProjectLocation::Wsl {
            distro, linux_path, ..
        } = location
        else {
            return Err(ResolveError::Failed("Not a WSL project.".to_owned()));
        };
        let host = self.distro.as_ref();
        let direct = match fs::canonicalize(location.fs_path()) {
            Ok(root) => match probe(host, &root, relative) {
                Probe::Direct(path) => Some(path),
                Probe::Missing => {
                    return Err(missing(&format!("Failed to resolve path {relative}")));
                }
                Probe::Ask => None,
            },
            Err(_) => None,
        };
        let (path, entries, answer) = if let Some(path) = direct {
            let entries = read_entries(&path)?;
            let linked = entries.iter().any(|entry| {
                entry
                    .metadata()
                    .is_ok_and(|meta| host.is_link(&entry.path(), &meta))
            });
            let answer = linked
                .then(|| ask(host, distro, linux_path, relative, true))
                .transpose()?;
            (path, entries, answer)
        } else {
            let answer = ask(host, distro, linux_path, relative, true)?;
            if answer.target.kind == "n" {
                return Err(missing(&format!("Failed to resolve path {relative}")));
            }
            let path = answer.open(host, &answer.target)?;
            (path.clone(), read_entries(&path)?, Some(answer))
        };
        let links = answer.map_or_else(HashMap::new, |answer| {
            answer
                .links
                .iter()
                .map(|(name, found)| {
                    let directory = (found.kind == "d")
                        .then(|| answer.open(host, found).ok())
                        .flatten();
                    (name.clone(), directory)
                })
                .collect()
        });
        Ok(DistroDirectory {
            path,
            entries,
            links,
        })
    }

    /// For the HTTP routes that open project files themselves.
    pub(super) fn handle_resolve_distro_project_path(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        if !location.is_wsl() {
            return Err("Not a WSL project.".to_owned());
        }
        let relative = normalize_project_relative_path(required_str(payload, "path")?)?;
        match self.resolve_project_entry(&location, &relative) {
            Ok((root, path)) => Ok(json!({ "root": root, "path": path })),
            Err(ResolveError::Missing(_)) => Ok(json!({ "refused": "missing" })),
            Err(ResolveError::Refused(_)) => Ok(json!({ "refused": "outside" })),
            Err(ResolveError::Failed(message)) => Err(message),
        }
    }
}

#[cfg(test)]
mod tests;
