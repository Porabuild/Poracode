//! OpenCode's own packages. The CLI writes its config files; the server it
//! starts lists, checks and updates what is configured.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::native_supervisor::agent_cli::AgentTarget;
use crate::native_supervisor::binary_exec::run_command_with_timeout;
use crate::native_supervisor::detection::binary::{build_probe_command, user_home_dir};
use crate::native_supervisor::detection::providers::opencode::{
    OpenCodeApi, resolve_opencode_binary, start_opencode_server,
};
use crate::native_supervisor::mcp::strip_jsonc;

const CLI_FAILED: &str =
    "OpenCode could not update the plugin. Check the package name and network connection.";

/// One change at a time: the CLI and the server rewrite the same files.
static OPERATIONS: Mutex<()> = Mutex::new(());

pub(super) fn manage(
    target: &AgentTarget,
    action: &str,
    package: Option<&str>,
    latest_version: &dyn Fn(&str) -> Option<String>,
) -> Result<Vec<Value>, String> {
    if *target != AgentTarget::Native {
        return Err(
            "Managing OpenCode plugins inside WSL is not supported yet. Run `opencode plugin` in the distro."
                .to_owned(),
        );
    }
    let change = Change::parse(action, package)?;
    let _guard = OPERATIONS.lock().unwrap_or_else(PoisonError::into_inner);
    let (binary, _) =
        resolve_opencode_binary(None).ok_or_else(|| "OpenCode is not installed.".to_owned())?;
    let cli = |args: &[&str], timeout: Duration| {
        let command =
            build_probe_command(&binary, args, &BTreeMap::new(), user_home_dir().as_deref());
        run_command_with_timeout(command, timeout)
            .ok()
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
    };
    if let Change::Cli { verb, package, .. } = change {
        cli(&["plugin", verb, package], Duration::from_secs(120))
            .ok_or_else(|| CLI_FAILED.to_owned())?;
    }
    let server = start_opencode_server(&binary, &BTreeMap::new())
        .ok_or_else(|| "OpenCode did not start.".to_owned())?;
    server.api.await_activation();
    let config_dir = cli(&["debug", "paths", "config"], Duration::from_secs(10))
        .filter(|directory| !directory.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| "Could not find the native plugin configuration.".to_owned())?;
    let catalog = Catalog {
        api: &server.api,
        config_dir,
    };
    catalog.apply(&change, latest_version)
}

#[derive(Clone, Copy)]
enum Change<'a> {
    List,
    Check,
    Update(&'a str),
    Cli {
        verb: &'static str,
        package: &'a str,
        present_after: bool,
    },
}

impl<'a> Change<'a> {
    fn parse(action: &str, package: Option<&'a str>) -> Result<Self, String> {
        // The target becomes a CLI argument.
        let target = || {
            package
                .map(str::trim)
                .filter(|value| {
                    !value.is_empty()
                        && value.chars().count() <= 512
                        && !value.starts_with('-')
                        && !value.chars().any(|c| c.is_whitespace() || c.is_control())
                })
                .ok_or_else(|| "Invalid plugin package target.".to_owned())
        };
        Ok(match action {
            "list" => Self::List,
            "check" => Self::Check,
            "update" => Self::Update(target()?),
            "install" => Self::Cli {
                verb: "add",
                package: target()?,
                present_after: true,
            },
            "remove" => Self::Cli {
                verb: "remove",
                package: target()?,
                present_after: false,
            },
            other => return Err(format!("Unsupported manageAgentPlugins action: {other}")),
        })
    }
}

struct Catalog<'a> {
    api: &'a OpenCodeApi,
    config_dir: PathBuf,
}

impl Catalog<'_> {
    fn apply(
        &self,
        change: &Change<'_>,
        latest_version: &dyn Fn(&str) -> Option<String>,
    ) -> Result<Vec<Value>, String> {
        match *change {
            Change::List => self.packages(false),
            Change::Check => {
                let mut packages = self.packages(true)?;
                for package in &mut packages {
                    add_latest_version(package, latest_version);
                }
                Ok(packages)
            }
            Change::Update(target) => self.update(target),
            Change::Cli {
                package,
                present_after,
                ..
            } => {
                // The server notices config changes after the CLI has exited.
                let deadline = Instant::now() + Duration::from_secs(10);
                loop {
                    let packages = self.packages(false)?;
                    if find(&packages, package).is_some() == present_after {
                        return Ok(packages);
                    }
                    if Instant::now() >= deadline {
                        return Err(
                            "Plugin configuration changed but its catalog has not refreshed. Refresh the plugin list."
                                .to_owned(),
                        );
                    }
                    thread::sleep(Duration::from_millis(250));
                }
            }
        }
    }

    /// The server only starts an update: wait until the new version is in place.
    fn update(&self, target: &str) -> Result<Vec<Value>, String> {
        let before = self.packages(false)?;
        let before_version = find(&before, target).map(|package| package["version"].clone());
        self.api
            .post("/api/plugin/update", &json!({ "targets": [target] }))?;
        let started = Instant::now();
        let mut seen_updating = false;
        loop {
            let packages = self.packages(false)?;
            let Some(package) = find(&packages, target) else {
                return Ok(packages);
            };
            let updating = package["updating"] == true;
            seen_updating |= updating;
            let changed = Some(&package["version"]) != before_version.as_ref();
            // The flag is raised asynchronously, so give it a moment to appear.
            if (!updating && (seen_updating || changed || started.elapsed().as_secs() >= 1))
                || started.elapsed() >= Duration::from_secs(120)
            {
                return Ok(packages);
            }
            thread::sleep(Duration::from_millis(500));
        }
    }

    /// The server's package entries plus those only the terminal config names.
    fn packages(&self, check: bool) -> Result<Vec<Value>, String> {
        let answer = if check {
            self.api.post("/api/plugin/check", &json!({}))?
        } else {
            self.api.get("/api/plugin")?
        };
        let entries = answer["data"]
            .as_array()
            .ok_or_else(|| "OpenCode sent an unreadable plugin list.".to_owned())?;
        let mut packages: Vec<Value> = entries.iter().filter_map(server_package).collect();
        for target in self.terminal_targets()? {
            if find(&packages, &target).is_none() {
                packages.push(json!({
                    "target": target, "status": "configured",
                    "outdated": false, "server": false, "terminal": true,
                }));
            }
        }
        Ok(packages)
    }

    fn terminal_targets(&self) -> Result<Vec<String>, String> {
        let invalid = || "Invalid terminal plugins configuration.".to_owned();
        let text = match std::fs::read_to_string(self.config_dir.join("cli.json")) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(format!("Cannot read the terminal configuration: {error}")),
        };
        let config: Value = serde_json::from_str(&strip_jsonc(&text)).map_err(|_| invalid())?;
        let entries = match config.as_object().ok_or_else(invalid)?.get("plugins") {
            None => return Ok(Vec::new()),
            Some(plugins) => plugins.as_array().ok_or_else(invalid)?,
        };
        Ok(entries
            .iter()
            .filter_map(|entry| entry.as_str().or_else(|| entry["package"].as_str()))
            .filter(|target| is_package_target(target))
            .map(str::to_owned)
            .collect())
    }
}

/// Control rules and local plugins are not package manager targets.
fn is_package_target(target: &str) -> bool {
    let drive_path = target.len() > 2
        && target.as_bytes()[0].is_ascii_alphabetic()
        && matches!(&target.as_bytes()[1..3], b":/" | b":\\");
    !(target.is_empty()
        || target.starts_with(['-', '.', '*', '/'])
        || target.starts_with("file:")
        || target.ends_with(".*")
        || drive_path)
}

fn find<'a>(packages: &'a [Value], target: &str) -> Option<&'a Value> {
    packages.iter().find(|package| package["target"] == target)
}

/// Local and built-in plugins cannot be removed with `plugin remove`.
fn server_package(plugin: &Value) -> Option<Value> {
    let source = &plugin["source"];
    if source["type"] != "package" {
        return None;
    }
    let status = plugin["state"]["status"]
        .as_str()
        .filter(|status| matches!(*status, "active" | "failed"))
        .unwrap_or("configured");
    let mut package = Map::from_iter([
        ("target".to_owned(), source["target"].as_str()?.into()),
        ("status".to_owned(), status.into()),
        ("outdated".to_owned(), (source["outdated"] == true).into()),
        (
            "server".to_owned(),
            (plugin["features"]["server"] == true).into(),
        ),
        (
            "terminal".to_owned(),
            (plugin["features"]["tui"] == true).into(),
        ),
    ]);
    for (key, value) in [("id", &plugin["id"]), ("version", &source["version"])] {
        if let Some(value) = value.as_str().filter(|value| !value.is_empty()) {
            package.insert(key.to_owned(), value.into());
        }
    }
    if source["updating"].as_bool() == Some(true) || source["updating"].is_string() {
        package.insert("updating".to_owned(), true.into());
    }
    Some(Value::Object(package))
}

/// The server flags outdated packages without saying what an update installs.
fn add_latest_version(package: &mut Value, latest_version: &dyn Fn(&str) -> Option<String>) {
    if package["outdated"] != true {
        return;
    }
    let latest = package["target"]
        .as_str()
        .and_then(npm_name)
        .and_then(latest_version);
    if let Some(latest) = latest
        && package["version"] != latest.as_str()
    {
        package["latestVersion"] = latest.into();
    }
}

/// The npm name of a target; nothing for Git, file and URL targets.
fn npm_name(target: &str) -> Option<&str> {
    // `git@host:vendor/goal.git` would otherwise name the unrelated `git`.
    if target.contains(':') {
        return None;
    }
    let version_at = match target.strip_prefix('@') {
        Some(scoped) => scoped
            .find('/')
            .and_then(|slash| scoped[slash..].find('@').map(|at| 1 + slash + at)),
        None => target.find('@'),
    };
    let name = &target[..version_at.unwrap_or(target.len())];
    let part = |part: &str| {
        part.starts_with(|c: char| c.is_ascii_alphanumeric())
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    };
    let valid = match name.strip_prefix('@') {
        Some(scoped) => scoped
            .split_once('/')
            .is_some_and(|(scope, name)| part(scope) && part(name)),
        None => part(name),
    };
    valid.then_some(name)
}

#[cfg(test)]
mod tests;
