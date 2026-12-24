//! How a provider's CLI names conversations, and the helpers for finding the
//! ones it names itself.

use crate::native_supervisor::{mcp::resolve_wsl_home, wsl::location_unc_path};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// The conversation one launch belongs to.
#[derive(Clone, Copy, Default)]
pub(crate) enum TerminalSession<'a> {
    /// A new one that the CLI names.
    #[default]
    Fresh,
    /// A new one under an id the launcher chose.
    Assigned(&'a str),
    Resume(&'a str),
}

/// How the id of a new conversation is learned.
pub(crate) enum SessionIds {
    /// The CLI accepts an id from the launcher.
    Assigned,
    /// The CLI picks the id; it appears in the CLI's session store.
    Stored(SessionStore),
    /// Only known when another surface created the conversation.
    External,
}

pub(crate) struct SessionStore {
    /// Every stored session that could be this project's. A missing store is
    /// empty; an unreadable one is an error.
    pub(crate) list: fn(&SessionScope) -> Result<Vec<StoredSession>, String>,
    /// The session id, when the entry belongs to this project.
    pub(crate) claim: fn(&SessionScope, &StoredSession) -> Option<String>,
}

pub(crate) struct StoredSession {
    /// Identity that stays the same while the session is written to.
    pub(crate) key: String,
    pub(crate) path: PathBuf,
    pub(crate) modified: SystemTime,
}

/// Where and with what environment the CLI runs.
pub(crate) struct SessionScope {
    pub(crate) cwd: String,
    /// The CLI being launched.
    pub(crate) command: String,
    pub(crate) env: BTreeMap<String, String>,
    /// The CLI runs inside a WSL distribution.
    pub(crate) wsl: bool,
    /// That distribution's files, when they can be reached from here.
    pub(crate) distro: Option<Distro>,
}

/// A WSL distribution's filesystem as the host opens it.
pub(crate) struct Distro {
    pub(crate) name: String,
    /// Its `/`.
    pub(crate) root: PathBuf,
    /// The user's home, as a path inside it.
    pub(crate) home: String,
}

impl Distro {
    pub(crate) fn resolve(name: &str) -> Option<Self> {
        Some(Self {
            name: name.to_owned(),
            root: location_unc_path(name, "/").into(),
            home: resolve_wsl_home(name)?,
        })
    }

    fn path(&self, inside: &str) -> PathBuf {
        self.root.join(inside.trim_start_matches('/'))
    }
}

impl SessionScope {
    pub(crate) fn var(&self, name: &str) -> Option<&str> {
        self.env
            .get(name)
            .map(String::as_str)
            .filter(|value| !value.trim().is_empty())
    }

    /// The directory `variable` names, as a path the host can open.
    pub(crate) fn path_var(&self, variable: &str) -> Option<PathBuf> {
        let path = self.var(variable)?;
        Some(match &self.distro {
            Some(distro) => distro.path(path),
            None => PathBuf::from(path),
        })
    }

    pub(crate) fn home(&self) -> Option<PathBuf> {
        match &self.distro {
            Some(distro) => Some(distro.path(&distro.home)),
            None => self.path_var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }),
        }
    }

    /// The directory named by `variable`, else `fallback` under the home.
    pub(crate) fn dir(&self, variable: &str, fallback: &str) -> Option<PathBuf> {
        self.path_var(variable)
            .or_else(|| self.home().map(|home| home.join(fallback)))
    }

    /// The working directory as a path the host can open.
    pub(crate) fn host_cwd(&self) -> PathBuf {
        match &self.distro {
            Some(distro) => distro.path(&self.cwd),
            None => PathBuf::from(&self.cwd),
        }
    }

    pub(crate) fn is_cwd(&self, path: &str) -> bool {
        comparable(path) == comparable(&self.cwd)
    }
}

fn comparable(path: &str) -> String {
    let path = path.trim().replace('\\', "/");
    let path = path.trim_end_matches('/');
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path.to_owned()
    }
}

/// The directory's entries as sessions keyed by path; missing is empty.
pub(crate) fn entries(dir: &Path) -> Result<Vec<StoredSession>, String> {
    let read = match std::fs::read_dir(dir) {
        Ok(read) => read,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("{}: {error}", dir.display())),
    };
    Ok(read
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            Some(StoredSession {
                key: path.to_string_lossy().into_owned(),
                modified: entry.metadata().ok()?.modified().ok()?,
                path,
            })
        })
        .collect())
}

/// Everything `depth` directory levels below `dir`.
pub(crate) fn entries_at_depth(dir: &Path, depth: usize) -> Result<Vec<StoredSession>, String> {
    let mut level = entries(dir)?;
    for _ in 1..depth {
        let mut next = Vec::new();
        for entry in level.iter().filter(|entry| entry.path.is_dir()) {
            next.extend(entries(&entry.path)?);
        }
        level = next;
    }
    Ok(level)
}

pub(crate) fn name(path: &Path) -> &str {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
}

pub(crate) fn is_uuid(value: &str) -> bool {
    value.len() == 36 && uuid::Uuid::parse_str(value).is_ok()
}

/// At most `limit` bytes from the start of the file.
pub(crate) fn read_prefix(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(limit)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(bytes)
}

pub(crate) fn read_text_prefix(path: &Path, limit: u64) -> Option<String> {
    Some(String::from_utf8_lossy(&read_prefix(path, limit)?).into_owned())
}
