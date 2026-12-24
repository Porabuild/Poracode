//! Whether this machine shows any sign of `@cursor/sdk`, asked before a worker
//! is started to look for it. The worker's own discovery stays the authority:
//! these are the places it searches, read without starting `npm` or `pnpm`.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};

use super::super::super::detection::probe_scope::{self, ProbeDistro};

const PACKAGE: &str = "@cursor/sdk";

type Variables = Box<dyn Fn(&str) -> Option<String>>;

/// The machine a worker would run on: this one, or the probed distribution.
pub(super) struct Machine {
    var: Variables,
    /// Windows keeps a prefix's modules beside its binaries.
    windows: bool,
    home: Option<PathBuf>,
    /// Module folders no user setting names.
    system: Vec<PathBuf>,
    /// Where the worker's project search starts.
    project: PathBuf,
}

impl Machine {
    /// Call inside the probe scope: distribution paths are resolved through it.
    pub(super) fn probed(distro: Option<Arc<ProbeDistro>>, root: &Path) -> Self {
        let posix_system = [
            "/usr/lib/node_modules",
            "/usr/local/lib/node_modules",
            "/opt/homebrew/lib/node_modules",
        ];
        match distro {
            Some(distro) => Self {
                windows: false,
                home: Some(distro.home.clone()),
                system: posix_system.map(probe_scope::host_path).to_vec(),
                project: distro.home.clone(),
                var: Box::new(move |name| distro.env.get(name).cloned()),
            },
            None => Self {
                windows: cfg!(windows),
                home: crate::native_supervisor::detection::binary::user_home_dir(),
                system: if cfg!(windows) {
                    Vec::new()
                } else {
                    posix_system.map(PathBuf::from).to_vec()
                },
                project: root.to_path_buf(),
                var: Box::new(|name| std::env::var(name).ok()),
            },
        }
    }

    pub(super) fn var(&self, name: &str) -> Option<String> {
        (self.var)(name).filter(|value| !value.trim().is_empty())
    }

    pub(super) fn has_package(&self) -> bool {
        self.module_roots().iter().any(|root| {
            let package = if root.ends_with(PACKAGE) {
                return exists(root);
            } else if root.ends_with("@cursor") {
                root.join("sdk")
            } else {
                root.join(PACKAGE)
            };
            exists(&package) || exists(&root.join("node_modules").join(PACKAGE))
        })
    }

    fn path(&self, value: &str) -> PathBuf {
        match value.strip_prefix("~/").or(value.strip_prefix("${HOME}/")) {
            Some(rest) => self
                .home
                .as_deref()
                .map_or_else(|| PathBuf::from(value), |home| home.join(rest)),
            None => probe_scope::host_path(value),
        }
    }

    fn list(&self, name: &str) -> Vec<PathBuf> {
        let Some(value) = self.var(name) else {
            return Vec::new();
        };
        if self.windows {
            std::env::split_paths(&value).collect()
        } else {
            value
                .split(':')
                .filter(|entry| !entry.is_empty())
                .map(|entry| self.path(entry))
                .collect()
        }
    }

    fn prefix_modules(&self, prefix: &Path) -> PathBuf {
        if self.windows {
            prefix.join("node_modules")
        } else {
            prefix.join("lib").join("node_modules")
        }
    }

    /// The `prefix` of the user's own npm configuration.
    fn npmrc_prefix(&self) -> Option<PathBuf> {
        let file = self
            .var("npm_config_userconfig")
            .map(|path| self.path(&path))
            .or_else(|| self.home.as_ref().map(|home| home.join(".npmrc")))?;
        let text = std::fs::read_to_string(file).ok()?;
        text.lines().find_map(|line| {
            let (key, value) = line.split_once('=')?;
            let value = value.trim().trim_matches('"');
            (key.trim() == "prefix" && !value.is_empty()).then(|| self.path(value))
        })
    }

    fn module_roots(&self) -> Vec<PathBuf> {
        let mut roots = self.system.clone();
        roots.extend(self.project.ancestors().map(|dir| dir.join("node_modules")));
        roots.extend(self.list("NODE_PATH"));
        // A prefix whose binaries can be run is on `PATH`; so are `node` and `npm`.
        for dir in self.list("PATH") {
            if self.windows {
                roots.push(dir.join("node_modules"));
            } else if let Some(prefix) = dir.parent() {
                roots.push(self.prefix_modules(prefix));
            }
        }
        let prefixes = ["npm_config_prefix", "NPM_CONFIG_PREFIX"]
            .iter()
            .filter_map(|name| self.var(name).map(|value| self.path(&value)))
            .chain(self.npmrc_prefix());
        roots.extend(prefixes.map(|prefix| self.prefix_modules(&prefix)));
        let under_home = |relative: &str| self.home.as_ref().map(|home| home.join(relative));
        let dir_of = |name: &str| self.var(name).map(|value| self.path(&value));
        let mut pnpm = vec![dir_of("PNPM_HOME")];
        if self.windows {
            roots.extend(dir_of("APPDATA").map(|dir| dir.join("npm").join("node_modules")));
            roots.extend(dir_of("ProgramFiles").map(|dir| dir.join("nodejs").join("node_modules")));
            pnpm.push(dir_of("LOCALAPPDATA").map(|dir| dir.join("pnpm")));
        } else {
            for prefix in [".npm-global", ".local"] {
                roots.extend(under_home(prefix).map(|dir| self.prefix_modules(&dir)));
            }
            pnpm.push(dir_of("XDG_DATA_HOME").map(|dir| dir.join("pnpm")));
            pnpm.push(under_home(".local/share/pnpm"));
            pnpm.push(under_home("Library/pnpm"));
        }
        for base in pnpm.into_iter().flatten() {
            let Ok(layouts) = std::fs::read_dir(base.join("global")) else {
                continue;
            };
            roots.extend(
                layouts
                    .flatten()
                    .map(|layout| layout.path().join("node_modules")),
            );
        }
        roots
    }
}

/// A link counts: a distribution's own may not open from this side.
fn exists(path: &Path) -> bool {
    path.symlink_metadata().is_ok()
}

/// The installation the worker last resolved on this host (`sdkInstallPin.ts`),
/// while its package is still there.
pub(super) fn recorded_install(root: &Path) -> Option<Value> {
    let text = std::fs::read(root.join("package-install-pins.json")).ok()?;
    let file: Value = serde_json::from_slice(&text).ok()?;
    let pin = &file["pins"]["cursor-sdk"];
    let installed = file["version"] == 1
        && pin["packageName"] == PACKAGE
        && Path::new(pin["packageRoot"].as_str()?)
            .join("package.json")
            .is_file();
    installed.then(|| json!({"sdkVersion": pin["version"], "source": pin["source"]}))
}

#[cfg(test)]
impl Machine {
    /// A machine holding only what `vars` and `home` name.
    pub(super) fn fake(windows: bool, home: &Path, vars: &[(&str, &Path)]) -> Self {
        let vars: std::collections::BTreeMap<String, String> = vars
            .iter()
            .map(|(name, path)| ((*name).to_owned(), path.to_string_lossy().into_owned()))
            .collect();
        Self {
            var: Box::new(move |name| vars.get(name).cloned()),
            windows,
            home: Some(home.to_path_buf()),
            system: Vec::new(),
            project: home.join("data"),
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    fn install(modules: &Path) {
        std::fs::create_dir_all(modules.join("@cursor").join("sdk")).expect("package");
    }

    #[test]
    fn a_machine_without_the_package_shows_no_sign_of_it() {
        let home = tempfile::tempdir().expect("home");
        let other = home.path().join("npm").join("node_modules");
        std::fs::create_dir_all(other.join("@cursor").join("other")).expect("other");
        for windows in [true, false] {
            let vars = [("APPDATA", home.path()), ("PATH", other.as_path())];
            assert!(!Machine::fake(windows, home.path(), &vars).has_package());
        }
    }

    #[test]
    fn the_package_is_seen_wherever_the_worker_would_find_it() {
        type Case = (bool, &'static str, &'static str);
        // Platform, the variable naming the folder, and where the modules are.
        let cases: [Case; 9] = [
            (true, "APPDATA", "set/npm/node_modules"),
            (true, "PATH", "set/node_modules"),
            (true, "NODE_PATH", "set"),
            (true, "LOCALAPPDATA", "set/pnpm/global/5/node_modules"),
            (false, "PATH", "lib/node_modules"),
            (false, "npm_config_prefix", "set/lib/node_modules"),
            (false, "PNPM_HOME", "set/global/5/node_modules"),
            (false, "", ".npm-global/lib/node_modules"),
            (false, "", "data/node_modules"),
        ];
        for (windows, name, modules) in cases {
            let home = tempfile::tempdir().expect("home");
            install(&home.path().join(modules));
            let set = home.path().join("set");
            // Distribution lists are split at `:`, which a Windows path holds.
            let set = match (windows, name) {
                (false, "PATH") => PathBuf::from("~/bin"),
                _ => set,
            };
            let vars = [(name, set.as_path())];
            assert!(
                Machine::fake(windows, home.path(), &vars).has_package(),
                "{name} {modules}"
            );
        }
    }

    #[test]
    fn an_npm_configured_prefix_is_searched() {
        let home = tempfile::tempdir().expect("home");
        std::fs::write(home.path().join(".npmrc"), "prefix = ~/elsewhere\n").expect("npmrc");
        install(&home.path().join("elsewhere/lib/node_modules"));
        assert!(Machine::fake(false, home.path(), &[]).has_package());
    }

    #[test]
    fn a_recorded_install_counts_only_while_its_package_is_there() {
        let root = tempfile::tempdir().expect("root");
        let package = root.path().join("sdk");
        std::fs::create_dir_all(&package).expect("package");
        let pins = json!({"version":1,"pins":{"cursor-sdk":{"packageName":PACKAGE,
            "packageRoot":package,"version":"1.7.0","source":"global-npm"}}});
        std::fs::write(
            root.path().join("package-install-pins.json"),
            pins.to_string(),
        )
        .expect("pins");
        assert_eq!(recorded_install(root.path()), None);
        std::fs::write(package.join("package.json"), "{}").expect("manifest");
        assert_eq!(
            recorded_install(root.path()),
            Some(json!({"sdkVersion":"1.7.0","source":"global-npm"}))
        );
    }
}
