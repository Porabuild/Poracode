//! The status hooks of terminal CLIs. Some take them for one launch from the
//! packaged forwarder; others read them only from a file in the user's home,
//! which this host edits when the user asks.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Value, json};

use super::providers::terminal_provider;

/// The helpers this install ships, the forwarder among them.
pub(crate) fn installed_helpers_dir() -> Option<PathBuf> {
    let configured = std::env::var_os("PORACODE_WSL_HELPERS_DIR").map(PathBuf::from);
    crate::packaged_assets::helpers_dir(
        std::env::current_exe().ok().as_deref(),
        configured.as_deref(),
    )
}

mod user_file;

/// Status hooks a CLI reads only from a file in the user's home.
pub(crate) struct UserHooks {
    /// The file this host edits, under `home` unless the CLI's own variable
    /// moves it.
    pub(crate) file: fn(home: &Path, variable: Variable) -> PathBuf,
    /// An earlier name of a file this host wrote, cleared with the current one.
    pub(crate) legacy_file: Option<&'static str>,
    pub(crate) events: &'static [&'static str],
    /// The entry listed under one event.
    pub(crate) entry: fn(&HookLines, event: &str) -> Value,
    /// Top-level numbers the CLI requires, added when absent.
    pub(crate) required: &'static [(&'static str, u64)],
    /// The file exists only for these hooks and is deleted with them.
    pub(crate) own_file: bool,
}

pub(crate) type Variable = fn(&str) -> Option<String>;

/// The staged forwarder, quoted for each shell a CLI may run it with. An event
/// name follows.
pub(crate) struct HookLines {
    pub(crate) native: String,
    pub(crate) bash: String,
    pub(crate) powershell: Option<String>,
}

impl HookLines {
    fn new(binary: &Path) -> Result<Self, String> {
        let path = binary
            .to_str()
            .ok_or("The hook forwarder path is not valid UTF-8.")?;
        let bash = format!("'{}'", path.replace('\'', r"'\''"));
        Ok(if cfg!(windows) {
            Self {
                native: format!("\"{path}\""),
                bash,
                powershell: Some(format!("& '{}'", path.replace('\'', "''"))),
            }
        } else {
            Self {
                native: bash.clone(),
                bash,
                powershell: None,
            }
        })
    }
}

/// One edit of a user's file at a time.
static EDITS: Mutex<()> = Mutex::new(());

/// Where the hooks of this install come from and go to.
pub(crate) struct HookPlugins {
    pub(crate) data_dir: PathBuf,
    /// The packaged helpers directory; `None` in a build without them.
    pub(crate) helpers: Option<PathBuf>,
    pub(crate) home: Option<PathBuf>,
    pub(crate) variable: Variable,
}

/// The packaged files one provider's hooks need.
pub(crate) struct Packaged {
    pub(crate) binary: PathBuf,
    pub(crate) spec: PathBuf,
    manifest: PathBuf,
}

enum Support {
    /// Attached to each launch; nothing to install.
    PerLaunch,
    UserFile(&'static UserHooks),
}

impl HookPlugins {
    pub(crate) fn new(data_dir: PathBuf, helpers: Option<PathBuf>) -> Self {
        Self {
            data_dir,
            helpers,
            home: super::binary_exec::user_home_dir(),
            variable: |name| std::env::var(name).ok(),
        }
    }

    /// Reads and writes the user's files under `home` alone.
    #[cfg(test)]
    pub(crate) fn with_home(mut self, home: PathBuf) -> Self {
        self.home = Some(home);
        self.variable = |_| None;
        self
    }

    fn support(kind: &str) -> Option<Support> {
        let provider = terminal_provider(kind)?;
        match provider.user_hooks {
            Some(hooks) => Some(Support::UserFile(hooks)),
            None => provider.takes_hooks.then_some(Support::PerLaunch),
        }
    }

    pub(crate) fn packaged(&self, kind: &str) -> Option<Packaged> {
        let helpers = self.helpers.as_deref()?;
        let plugin = helpers.parent()?.join("agent-plugins").join(kind);
        let packaged = Packaged {
            binary: helpers
                .join("hook")
                .join(super::mcp::mcp_relay_target_triple())
                .join(binary_name()),
            spec: plugin.join("hook-spec.json"),
            manifest: plugin.join("plugin.json"),
        };
        (packaged.binary.is_file() && packaged.spec.is_file()).then_some(packaged)
    }

    /// The data-root copy a user's file points at, so that it survives an
    /// update of the app.
    fn staged_dir(&self, kind: &str) -> PathBuf {
        self.data_dir.join("agent-plugins").join(kind)
    }

    fn stage(&self, kind: &str, packaged: &Packaged) -> Result<PathBuf, String> {
        let directory = self.staged_dir(kind);
        let failed = |error| format!("The hook files could not be prepared: {error}");
        std::fs::create_dir_all(&directory).map_err(failed)?;
        let binary = directory.join(binary_name());
        for (from, to) in [
            (&packaged.binary, binary.clone()),
            (&packaged.spec, directory.join("hook-spec.json")),
            (&packaged.manifest, directory.join("plugin.json")),
        ] {
            refresh_copy(from, &to).map_err(failed)?;
        }
        Ok(binary)
    }

    fn user_file(&self, hooks: &UserHooks) -> Option<PathBuf> {
        Some((hooks.file)(self.home.as_deref()?, self.variable))
    }

    fn installed_in_user_file(&self, kind: &str, hooks: &UserHooks) -> bool {
        self.staged_dir(kind).join(binary_name()).is_file()
            && self
                .user_file(hooks)
                .and_then(|path| std::fs::read_to_string(path).ok())
                .is_some_and(|text| user_file::installed(&text, hooks, kind))
    }

    /// Whether a launch of `kind` should carry the hook environment because the
    /// user's file runs the forwarder. Brings the staged copy up to date.
    pub(crate) fn installed_for_launch(&self, kind: &str) -> bool {
        let Some(Support::UserFile(hooks)) = Self::support(kind) else {
            return false;
        };
        if !self.installed_in_user_file(kind, hooks) {
            return false;
        }
        if let Some(packaged) = self.packaged(kind)
            && let Err(error) = self.stage(kind, &packaged)
        {
            eprintln!("[hostd] status hooks for {kind} were not refreshed: {error}");
        }
        true
    }

    pub(crate) fn status(&self, kind: &str, env: &Value, bundled: Option<&str>) -> Value {
        let packaged = self.packaged(kind);
        let bundled = packaged
            .as_ref()
            .and_then(|packaged| manifest_version(&packaged.manifest))
            .or_else(|| bundled.map(str::to_owned))
            .unwrap_or_else(|| "0.0.0".to_owned());
        let mut status = json!({
            "agentKind": kind,
            "env": env,
            "supported": false,
            "installed": false,
            "bundledVersion": bundled,
            "canUninstall": false,
        });
        let support = Self::support(kind);
        let reason = match &support {
            None => Some("unsupported provider"),
            Some(_) if env["kind"] == "wsl" => Some("unsupported environment"),
            Some(_) if packaged.is_none() => Some("the hook forwarder is not installed"),
            Some(_) => None,
        };
        if let Some(reason) = reason {
            status["reason"] = json!(reason);
            // Hooks already in a user's file can be removed even when this
            // build cannot add them.
            if env["kind"] != "wsl"
                && let Some(Support::UserFile(hooks)) = support
            {
                let installed = self.installed_in_user_file(kind, hooks);
                status["canUninstall"] = json!(installed);
                status["installed"] = json!(installed);
            }
            return status;
        }
        status["supported"] = json!(true);
        match support {
            Some(Support::PerLaunch) => {
                status["installed"] = json!(true);
                status["version"] = json!(bundled);
            }
            Some(Support::UserFile(hooks)) => {
                status["canUninstall"] = json!(true);
                if self.installed_in_user_file(kind, hooks) {
                    status["installed"] = json!(true);
                    let staged = self.staged_dir(kind).join("plugin.json");
                    if let Some(version) = manifest_version(&staged) {
                        status["version"] = json!(version);
                    }
                }
            }
            None => {}
        }
        status
    }

    pub(crate) fn install(&self, kind: &str, env: &Value) -> Result<(), String> {
        let support = Self::support(kind).ok_or_else(|| unsupported(kind))?;
        if env["kind"] == "wsl" {
            return Err(UNSUPPORTED_ENVIRONMENT.to_owned());
        }
        let packaged = self
            .packaged(kind)
            .ok_or("This build does not include the hook forwarder. Nothing was changed.")?;
        let Support::UserFile(hooks) = support else {
            // The next launch attaches them.
            return Ok(());
        };
        let path = self
            .user_file(hooks)
            .ok_or("The home directory is unavailable.")?;
        let _edit = EDITS.lock().unwrap_or_else(|p| p.into_inner());
        let binary = self.stage(kind, &packaged)?;
        let lines = HookLines::new(&binary)?;
        let current = user_file::read(&path)?;
        let next = user_file::add(current.as_deref(), hooks, &lines, kind)
            .map_err(|error| format!("{} was not changed: {error}", path.display()))?;
        if current.as_deref() != Some(next.as_str()) {
            user_file::write(&path, &next)?;
        }
        if let Some(legacy) = hooks.legacy_file
            && let Err(error) = user_file::clear(&path.with_file_name(legacy), hooks, kind)
        {
            eprintln!("[hostd] an earlier {kind} hook file was kept: {error}");
        }
        Ok(())
    }

    pub(crate) fn uninstall(&self, kind: &str, env: &Value) -> Result<(), String> {
        let hooks = match Self::support(kind) {
            None => return Err(unsupported(kind)),
            Some(Support::PerLaunch) => {
                return Err(format!(
                    "{kind} hooks are attached to each launch and cannot be uninstalled. Nothing was changed."
                ));
            }
            Some(Support::UserFile(hooks)) => hooks,
        };
        if env["kind"] == "wsl" {
            return Err(UNSUPPORTED_ENVIRONMENT.to_owned());
        }
        let path = self
            .user_file(hooks)
            .ok_or("The home directory is unavailable.")?;
        let _edit = EDITS.lock().unwrap_or_else(|p| p.into_inner());
        user_file::clear(&path, hooks, kind)?;
        if let Some(legacy) = hooks.legacy_file {
            user_file::clear(&path.with_file_name(legacy), hooks, kind)?;
        }
        // Only the files staged above; anything else there is left alone.
        let staged = self.staged_dir(kind);
        for name in [binary_name(), "hook-spec.json", "plugin.json"] {
            let _ = std::fs::remove_file(staged.join(name));
        }
        let _ = std::fs::remove_dir(staged);
        Ok(())
    }
}

const UNSUPPORTED_ENVIRONMENT: &str =
    "CLI hook plugin is not supported in this environment. Nothing was changed.";

fn unsupported(kind: &str) -> String {
    format!("CLI hook plugin is not supported for {kind}. Nothing was changed.")
}

fn binary_name() -> &'static str {
    if cfg!(windows) {
        "poracode-hook.exe"
    } else {
        "poracode-hook"
    }
}

fn manifest_version(path: &Path) -> Option<String> {
    let manifest: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    manifest["version"].as_str().map(str::to_owned)
}

/// Copies `from` over `to` when they differ. A forwarder that is running
/// cannot be replaced on Windows; the older copy stays until the next launch.
fn refresh_copy(from: &Path, to: &Path) -> std::io::Result<()> {
    let bytes = std::fs::read(from)?;
    if std::fs::read(to).is_ok_and(|current| current == bytes) {
        return Ok(());
    }
    let parent = to.parent().unwrap_or(to);
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    std::io::Write::write_all(&mut file, &bytes)?;
    std::fs::set_permissions(file.path(), std::fs::metadata(from)?.permissions())?;
    match file.persist(to) {
        Ok(_) => Ok(()),
        Err(_) if to.is_file() => Ok(()),
        Err(error) => Err(error.error),
    }
}

#[cfg(test)]
mod tests;
