//! The files and folders an ACP agent may reach through the host.
//!
//! An agent works in one folder. It may also read the user's skill folders and
//! use its provider's own folder in the user's home. A thread opened on a home
//! directory is not restricted. Paths are checked as written and again with
//! every link resolved, so neither `..` nor a link leads outside. This is a
//! preflight check, not a sandbox: a link swapped in between the check and the
//! access is not caught.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use poracode_supervisor::acp_client::RpcError;
use serde_json::json;

use super::super::wsl_launch::WslTarget;

/// Skill folders under a user's home that agents load `SKILL.md` from. Read
/// only: a skill is instructions, not session state.
const SKILL_DIRS: &[&str] = &[
    ".agents/skills",
    ".agents/commands",
    ".grok/skills",
    ".grok/commands",
    ".grok/bundled/skills",
    ".claude/skills",
    ".claude/commands",
    ".cursor/skills",
    ".cursor/commands",
];

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum AcpAccess {
    Read,
    Write,
    Terminal,
}

/// A path the agent may use.
#[derive(Debug)]
pub(super) struct AcpPath {
    /// Normalized, as the agent names it.
    pub(super) agent: String,
    /// As the host opens it.
    pub(super) host: PathBuf,
}

pub(super) struct AcpWorkspace<'a> {
    /// The folder the agent works in, as the agent names it.
    pub(super) root: &'a str,
    pub(super) wsl: Option<&'a WslTarget>,
    /// Folders the provider keeps its own state in: relative to a user's home,
    /// or absolute for a profile's own.
    pub(super) agent_dirs: &'a [String],
}

/// An absolute path split into its anchor and its folded segments.
#[derive(Clone)]
struct Lexical {
    windows: bool,
    /// Empty for a POSIX path, else the drive or `\\server\share`.
    anchor: String,
    parts: Vec<String>,
}

impl Lexical {
    fn parse(path: &str, windows: bool) -> Self {
        let separators: &[char] = if windows { &['\\', '/'] } else { &['/'] };
        let mut segments = path.split(separators).filter(|part| !part.is_empty());
        let anchor = if !windows {
            String::new()
        } else if path.starts_with(r"\\") {
            let server = segments.next().unwrap_or_default();
            let share = segments.next().unwrap_or_default();
            format!(r"\\{server}\{share}")
        } else {
            segments.next().unwrap_or_default().to_owned()
        };
        let mut parts: Vec<String> = Vec::new();
        for segment in segments {
            match segment {
                "." => {}
                ".." => {
                    parts.pop();
                }
                _ => parts.push(segment.to_owned()),
            }
        }
        Self {
            windows,
            anchor,
            parts,
        }
    }

    fn text(&self) -> String {
        let separator = if self.windows { "\\" } else { "/" };
        format!("{}{separator}{}", self.anchor, self.parts.join(separator))
    }

    fn same(&self, left: &str, right: &str) -> bool {
        if self.windows {
            left.to_lowercase() == right.to_lowercase()
        } else {
            left == right
        }
    }

    fn contains(&self, other: &Self) -> bool {
        self.windows == other.windows
            && self.same(&self.anchor, &other.anchor)
            && other.parts.len() >= self.parts.len()
            && self
                .parts
                .iter()
                .zip(&other.parts)
                .all(|(left, right)| self.same(left, right))
    }

    /// Windows drops trailing dots and spaces, so such a segment could name a
    /// parent folder after the check.
    fn ambiguous(&self) -> bool {
        self.windows
            && self
                .parts
                .iter()
                .any(|part| part.trim_end_matches([' ', '.']).is_empty())
    }

    /// The number of segments in `<a user's home>/<dir>`, when this path lies
    /// strictly inside it.
    fn home_folder(&self, dir: &str) -> Option<usize> {
        let first = self.parts.first()?;
        let home = if self.windows {
            self.anchor.ends_with(':') && self.same(first, "Users")
        } else {
            matches!(first.as_str(), "home" | "Users")
        };
        let home = match () {
            () if home => 2,
            () if !self.windows && first == "root" => 1,
            () => return None,
        };
        let mut length = home;
        for segment in dir.split('/').filter(|part| !part.is_empty()) {
            if !self.same(self.parts.get(length)?, segment) {
                return None;
            }
            length += 1;
        }
        (self.parts.len() > length).then_some(length)
    }

    fn prefix(&self, length: usize) -> Self {
        Self {
            windows: self.windows,
            anchor: self.anchor.clone(),
            parts: self.parts[..length].to_vec(),
        }
    }
}

fn windows_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with(r"\\")
        || (bytes.len() > 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/'))
}

/// Whether `path` is a user's home directory itself.
pub(super) fn home_directory(path: &str, windows: bool) -> bool {
    let path = path.replace('\\', "/");
    let path = path.trim_end_matches('/');
    let parts: Vec<_> = path.split('/').collect();
    let drive = parts.first().is_some_and(|part| {
        part.len() == 2 && part.as_bytes()[0].is_ascii_alphabetic() && part.ends_with(':')
    });
    if windows || drive {
        return drive
            && parts.len() == 3
            && parts[1].eq_ignore_ascii_case("Users")
            && !parts[2].is_empty();
    }
    path == "/root"
        || (parts.len() == 3
            && parts[0].is_empty()
            && matches!(parts[1], "home" | "Users")
            && !parts[2].is_empty())
}

pub(super) fn refused(message: impl Into<String>) -> RpcError {
    RpcError::new(-32602, message)
}

fn outside(raw: &str) -> RpcError {
    refused(format!("Path is outside the project: {raw}"))
}

/// A host failure as the agent can classify it.
pub(super) fn fs_error(raw: &str, error: &std::io::Error) -> RpcError {
    if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) {
        return RpcError {
            code: -32002,
            message: format!("Resource not found: {raw}"),
            data: Some(json!({ "uri": raw })),
        };
    }
    RpcError {
        code: -32603,
        message: format!("Internal error: {error}"),
        data: Some(json!({ "path": raw, "message": error.to_string() })),
    }
}

/// `path` with links resolved, through its nearest existing ancestor when it
/// does not exist yet. A dangling link is not a missing folder.
fn canonical(path: &Path, raw: &str) -> Result<PathBuf, RpcError> {
    let mut candidate = path;
    let mut missing = Vec::new();
    loop {
        match std::fs::canonicalize(candidate) {
            Ok(mut real) => {
                real.extend(missing.iter().rev());
                return Ok(real);
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                match std::fs::symlink_metadata(candidate) {
                    Ok(entry) if entry.is_symlink() => {
                        return Err(refused("Unresolved filesystem link in ACP path."));
                    }
                    Err(stat) if stat.kind() != ErrorKind::NotFound => {
                        return Err(fs_error(raw, &stat));
                    }
                    _ => {}
                }
                let (Some(parent), Some(name)) = (candidate.parent(), candidate.file_name()) else {
                    return Err(fs_error(raw, &error));
                };
                missing.push(name);
                candidate = parent;
            }
            Err(error) => return Err(fs_error(raw, &error)),
        }
    }
}

impl AcpWorkspace<'_> {
    fn windows(&self) -> bool {
        self.wsl.is_none() && windows_absolute(self.root)
    }

    fn unrestricted(&self) -> bool {
        home_directory(self.root, self.windows())
    }

    fn lexical(&self, raw: &str) -> Lexical {
        if windows_absolute(raw) {
            return Lexical::parse(raw, true);
        }
        let windows = self.windows();
        if !windows && raw.starts_with('/') {
            return Lexical::parse(raw, false);
        }
        let separator = if windows { '\\' } else { '/' };
        Lexical::parse(&format!("{}{separator}{raw}", self.root), windows)
    }

    fn host(&self, path: &Lexical) -> Result<PathBuf, RpcError> {
        let text = path.text();
        match self.wsl {
            Some(target) if !path.windows => {
                target.host_path(&text).map(PathBuf::from).map_err(refused)
            }
            _ => Ok(PathBuf::from(text)),
        }
    }

    /// The path `raw` names, when the agent may use it that way.
    pub(super) fn authorize(&self, raw: &str, access: AcpAccess) -> Result<AcpPath, RpcError> {
        let path = self.lexical(raw);
        if path.ambiguous() {
            return Err(outside(raw));
        }
        if !self.unrestricted() {
            let mut roots = vec![self.lexical(self.root)];
            let inside = roots[0].contains(&path);
            let mut excepted = false;
            if path.windows == self.windows() && access != AcpAccess::Terminal {
                let skills: &[&str] = match access {
                    AcpAccess::Read => SKILL_DIRS,
                    _ => &[],
                };
                for dir in skills {
                    let Some(length) = path.home_folder(dir) else {
                        continue;
                    };
                    excepted = true;
                    roots.push(path.prefix(length));
                    // Skill imports link each entry to its source; links
                    // nested in an entry still have to stay inside it.
                    roots.push(path.prefix(length + 1));
                }
                for dir in self.agent_dirs {
                    let length = if windows_absolute(dir) || dir.starts_with('/') {
                        let folder = self.lexical(dir);
                        (folder.contains(&path) && path.parts.len() > folder.parts.len())
                            .then_some(folder.parts.len())
                    } else {
                        path.home_folder(dir)
                    };
                    if let Some(length) = length {
                        excepted = true;
                        roots.push(path.prefix(length));
                    }
                }
            }
            if !inside && !excepted {
                return Err(outside(raw));
            }
            let target = canonical(&self.host(&path)?, raw)?;
            let mut approved = false;
            for root in &roots {
                if target.starts_with(canonical(&self.host(root)?, raw)?) {
                    approved = true;
                    break;
                }
            }
            if !approved {
                return Err(refused(
                    "Canonical path is outside the approved ACP workspace roots.",
                ));
            }
        }
        Ok(AcpPath {
            host: self.host(&path)?,
            agent: path.text(),
        })
    }

    /// The user-global file for a project-relative skill path: agents join a
    /// skill catalog's relative root against their working folder.
    pub(super) fn global_skill(&self, raw: &str) -> Option<String> {
        let project = self.lexical(self.root);
        let path = self.lexical(raw);
        if !project.contains(&path) {
            return None;
        }
        let relative = &path.parts[project.parts.len()..];
        let skill = SKILL_DIRS.iter().any(|dir| {
            let dir: Vec<_> = dir.split('/').collect();
            relative.len() > dir.len()
                && dir.iter().zip(relative).all(|(left, right)| *left == right)
        });
        if !skill {
            return None;
        }
        let mut home = if self.wsl.is_some() {
            project
        } else {
            Lexical::parse(&std::env::home_dir()?.to_string_lossy(), project.windows)
        };
        let length = match home.parts.first()?.as_str() {
            "root" if !home.windows => 1,
            first if home.same(first, "Users") || (!home.windows && first == "home") => 2,
            _ => return None,
        };
        if home.parts.len() < length {
            return None;
        }
        home.parts.truncate(length);
        home.parts.extend_from_slice(relative);
        Some(home.text())
    }
}
