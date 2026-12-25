//! Which folders hold skills for a request: the host's or a WSL distro's, the
//! ones Poracode manages and the ones providers read.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::Value;

use super::super::providers::skill_support::{SKILL_SUPPORT, SkillRoot, skill_support};
use super::super::skill_entries::{DISABLED_SUFFIX, disabled_root};
use super::super::wsl::{to_wsl_unc_path, validate_distro_name};
use super::profiles::SkillProfile;
use crate::native_supervisor::git_workspace::strip_windows_verbatim;

const BUILT_IN_SUFFIX: &str = "-built-in";

type HostVariable = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
/// A distro's home as this process reaches it and as the distro names it.
type WslHome = Arc<dyn Fn(&str) -> Option<(PathBuf, String)> + Send + Sync>;
/// The values a distro's login shell has for the named variables.
type WslVariables = Arc<dyn Fn(&str, &[&str]) -> BTreeMap<String, String> + Send + Sync>;

/// What this process knows about the machines that hold skills.
pub(crate) struct SkillHosts {
    base_dir: PathBuf,
    home: OnceLock<PathBuf>,
    pub(super) variable: HostVariable,
    pub(super) wsl_home: WslHome,
    pub(super) wsl_variables: WslVariables,
}

impl SkillHosts {
    pub(super) fn new(base_dir: PathBuf) -> Self {
        let hosts = Self {
            base_dir,
            home: OnceLock::new(),
            variable: Arc::new(|name| std::env::var(name).ok()),
            wsl_home: Arc::new(|distro| {
                let linux = super::super::mcp::resolve_wsl_home(distro)?;
                let unc = to_wsl_unc_path(distro, &linux).ok()?;
                Some((PathBuf::from(unc), linux))
            }),
            wsl_variables: Arc::new(read_wsl_variables),
        };
        // Unit tests never read or write the developer's own skill folders.
        #[cfg(test)]
        let hosts = {
            hosts.set_home(hosts.base_dir.join("home"));
            Self {
                variable: Arc::new(|_| None),
                wsl_home: Arc::new(|_| None),
                wsl_variables: Arc::new(|_, _| BTreeMap::new()),
                ..hosts
            }
        };
        hosts
    }

    /// Replaces the user's home, once, before the first request.
    pub(super) fn set_home(&self, home: PathBuf) {
        let _already_set = self.home.set(home);
    }

    fn home(&self) -> PathBuf {
        self.home
            .get_or_init(|| super::user_home(&self.base_dir))
            .clone()
    }

    /// The machine a request's `projectLocation` and `wslDistro` select.
    pub(super) fn environment(
        &self,
        project_location: Option<&Value>,
        wsl_distro: Option<&str>,
    ) -> Result<Environment, String> {
        let location = project_location.filter(|location| !location.is_null());
        let wsl_project = location.is_some_and(|location| location["kind"] == "wsl");
        let distro = if wsl_project {
            location.and_then(|location| location["distro"].as_str())
        } else {
            wsl_distro
        }
        .filter(|distro| !distro.is_empty());
        let Some(distro) = distro else {
            if wsl_project {
                return Err("A WSL project requires a distro.".to_owned());
            }
            return Ok(Environment {
                home: Folder::host(self.home()),
                project: location
                    .and_then(super::extract_project_path)
                    .map(Folder::host),
                distro: None,
                distro_variables: BTreeMap::new(),
                poracode_global: Folder::host(self.base_dir.join("skills")),
            });
        };
        let distro = validate_distro_name(distro)?.to_owned();
        if location.is_some() && !wsl_project {
            return Err("A Windows project cannot be combined with a WSL skills target.".into());
        }
        let (path, display) = (self.wsl_home)(&distro)
            .ok_or_else(|| format!("Unable to resolve the home directory for {distro}."))?;
        let home = Folder {
            path,
            display,
            linux: true,
        };
        let project = location
            .map(|location| {
                let linux = location["linuxPath"]
                    .as_str()
                    .ok_or_else(|| "A WSL project requires linuxPath.".to_owned())?;
                let path = match location["uncPath"].as_str() {
                    Some(unc) => unc.to_owned(),
                    None => to_wsl_unc_path(&distro, linux)?,
                };
                Ok::<_, String>(Folder {
                    path: PathBuf::from(path),
                    display: linux.to_owned(),
                    linux: true,
                })
            })
            .transpose()?;
        let overrides: Vec<&str> = SKILL_SUPPORT
            .iter()
            .flat_map(|support| support.roots)
            .filter_map(|root| root.global_env.map(|(name, _)| name))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        Ok(Environment {
            distro_variables: (self.wsl_variables)(&distro, &overrides),
            poracode_global: home.join(".poracode/skills"),
            home,
            project,
            distro: Some(distro),
        })
    }
}

/// The variables are a fixed list of names, passed as arguments to the script.
fn read_wsl_variables(distro: &str, names: &[&str]) -> BTreeMap<String, String> {
    const SCRIPT: &str = r#"for name; do value=$(printenv "$name") && printf '%s=%s\0' "$name" "$value"; done; true"#;
    let mut command = super::super::binary_exec::hidden_command("wsl.exe");
    command
        .args(["-d", distro, "--exec", "sh", "-lc", SCRIPT, "sh"])
        .args(names);
    let timeout = Duration::from_secs(15);
    let Ok(output) = super::super::binary_exec::run_command_with_timeout(command, timeout) else {
        return BTreeMap::new();
    };
    String::from_utf8_lossy(&output.stdout)
        .split('\0')
        .filter_map(|entry| entry.split_once('='))
        // A login shell may print its own text ahead of the first entry.
        .filter_map(|(name, value)| {
            let name = names.iter().find(|wanted| name.ends_with(*wanted))?;
            Some(((*name).to_owned(), value.to_owned()))
        })
        .collect()
}

/// A folder as this process reaches it and as an agent on its machine names it.
#[derive(Clone, Debug)]
pub(super) struct Folder {
    pub(super) path: PathBuf,
    pub(super) display: String,
    linux: bool,
}

impl Folder {
    pub(super) fn host(path: PathBuf) -> Self {
        Self {
            display: path.to_string_lossy().into_owned(),
            path,
            linux: false,
        }
    }

    pub(super) fn join(&self, relative: &str) -> Self {
        let mut path = self.path.clone();
        path.extend(relative.split('/'));
        let display = if self.linux {
            format!("{}/{relative}", self.display.trim_end_matches('/'))
        } else {
            path.to_string_lossy().into_owned()
        };
        Self {
            path,
            display,
            linux: self.linux,
        }
    }

    /// The folder beside this skill root that holds its disabled skills.
    pub(super) fn disabled(&self) -> Self {
        let path = disabled_root(&self.path);
        let display = if self.linux {
            format!("{}{DISABLED_SUFFIX}", self.display.trim_end_matches('/'))
        } else {
            path.to_string_lossy().into_owned()
        };
        Self {
            path,
            display,
            linux: self.linux,
        }
    }

    /// A configured folder: absolute, `~`-relative or relative to `home`.
    pub(super) fn configured(home: &Self, value: &str) -> Self {
        if home.linux {
            let value = value.replace('\\', "/");
            return match value.strip_prefix('~') {
                Some("") => home.clone(),
                Some(rest) if rest.starts_with('/') => home.join(&rest[1..]),
                _ if value.starts_with('/') => Self {
                    // Same share as the home, so only the distro's path changes.
                    path: wsl_sibling(home, &value),
                    display: value,
                    linux: true,
                },
                _ => home.join(&value),
            };
        }
        let path = match value.strip_prefix('~') {
            Some("") => home.path.clone(),
            Some(rest) if rest.starts_with(['/', '\\']) => home.path.join(&rest[1..]),
            _ => home.path.join(value),
        };
        Self::host(path)
    }
}

/// Reaches `linux` through the same share `home` was reached through.
fn wsl_sibling(home: &Folder, linux: &str) -> PathBuf {
    let mut root = home.path.clone();
    for _ in home.display.split('/').filter(|part| !part.is_empty()) {
        root.pop();
    }
    root.extend(linux.split('/').filter(|part| !part.is_empty()));
    root
}

pub(super) struct Environment {
    pub(super) home: Folder,
    pub(super) project: Option<Folder>,
    pub(super) distro: Option<String>,
    distro_variables: BTreeMap<String, String>,
    poracode_global: Folder,
}

/// Who owns the skills of a folder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Origin {
    Managed,
    External,
    /// Installed by a provider for itself.
    BuiltIn,
    /// Shipped with this app.
    Bundled,
    Plugin,
}

impl Origin {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Managed => "managed",
            Self::External => "external",
            Self::BuiltIn | Self::Bundled => "built-in",
            Self::Plugin => "plugin",
        }
    }
}

/// Id and label of the section a client shows a skill in.
type Group = (String, String);

fn group(id: &str, label: &str) -> Group {
    (id.to_owned(), label.to_owned())
}

fn poracode_group() -> Group {
    group("poracode", "Poracode")
}

/// One folder to scan for skills.
#[derive(Debug)]
pub(super) struct LocatedRoot {
    pub(super) folder: Folder,
    pub(super) provider_id: &'static str,
    pub(super) provider_label: &'static str,
    pub(super) scope: &'static str,
    pub(super) availability: Option<&'static str>,
    pub(super) origin: Origin,
    pub(super) group: Group,
}

impl LocatedRoot {
    fn read_only(
        folder: Folder,
        provider_id: &'static str,
        provider_label: &'static str,
        origin: Origin,
        group: Group,
    ) -> Self {
        Self {
            folder,
            provider_id,
            provider_label,
            scope: "global",
            availability: None,
            origin,
            group,
        }
    }

    pub(super) fn bundled(path: PathBuf) -> Self {
        Self::read_only(
            Folder::host(strip_windows_verbatim(&path)),
            "poracode-built-in",
            "Poracode built-ins",
            Origin::Bundled,
            poracode_group(),
        )
    }

    pub(super) fn plugin(folder: Folder) -> Self {
        Self::read_only(
            folder,
            "plugin",
            "Plugin",
            Origin::Plugin,
            group("plugin", "Plugin"),
        )
    }

    /// Whether the user may switch, or delete, a skill of this folder.
    pub(super) fn changeable(&self) -> bool {
        matches!(self.origin, Origin::Managed | Origin::External)
    }

    /// The id of the provider folder this one is, or is inside of.
    pub(super) fn root_id(&self) -> &str {
        self.provider_id
            .strip_suffix(BUILT_IN_SUFFIX)
            .unwrap_or(self.provider_id)
    }
}

impl Environment {
    fn scope_base(&self, scope: &str) -> Option<&Folder> {
        if scope == "project" {
            self.project.as_ref()
        } else {
            Some(&self.home)
        }
    }

    /// How this process reads a path the machine's agents use.
    pub(super) fn readable(&self, path: &str) -> PathBuf {
        if self.distro.is_some() && path.starts_with('/') {
            wsl_sibling(&self.home, path)
        } else {
            PathBuf::from(path)
        }
    }

    /// The folder Poracode installs into for a scope and availability.
    pub(super) fn managed_root(&self, scope: &str, availability: &str) -> Result<Folder, String> {
        let poracode = availability == "poracode";
        if scope == "project" {
            let project = self
                .project
                .as_ref()
                .ok_or_else(|| "projectLocation is required for project scope".to_owned())?;
            return Ok(project.join(if poracode {
                ".poracode/skills"
            } else {
                ".agents/skills"
            }));
        }
        Ok(if poracode {
            self.poracode_global.clone()
        } else {
            self.home.join(".agents/skills")
        })
    }

    /// A provider's folder for a scope, honoring its override variable.
    pub(super) fn provider_root(
        &self,
        root: &SkillRoot,
        scope: &str,
        variable: &dyn Fn(&str) -> Option<String>,
    ) -> Option<Folder> {
        if scope == "global"
            && let Some((name, below)) = root.global_env
            && let Some(value) = variable(name)
            && !value.trim().is_empty()
        {
            return Some(Folder::configured(&self.home, value.trim()).join(below));
        }
        let relative = if scope == "project" {
            root.project
        } else {
            root.global
        }?;
        Some(self.scope_base(scope)?.join(relative))
    }

    /// A variable as the machine's agents see it, `process` being this one's.
    pub(super) fn variable(
        &self,
        name: &str,
        process: &dyn Fn(&str) -> Option<String>,
    ) -> Option<String> {
        // A distro does not share this process's variables.
        match self.distro {
            None => process(name),
            Some(_) => self.distro_variables.get(name).cloned(),
        }
    }

    /// Every folder to scan, project before global and managed before external.
    /// Without `agent_kind` every provider's and profile's folders are listed;
    /// with it, only that one's.
    pub(super) fn roots(
        &self,
        agent_kind: Option<&str>,
        variable: &dyn Fn(&str) -> Option<String>,
        profiles: &[SkillProfile],
    ) -> Vec<LocatedRoot> {
        let selected: Vec<_> = match agent_kind {
            Some(kind) => skill_support(kind)
                .map(|support| (support, profiles.iter().find(|p| p.kind == kind)))
                .into_iter()
                .collect(),
            None => SKILL_SUPPORT
                .iter()
                .map(|support| (support, None))
                .chain(
                    profiles
                        .iter()
                        .filter_map(|profile| Some((skill_support(&profile.kind)?, Some(profile)))),
                )
                .collect(),
        };
        let mut out: Vec<LocatedRoot> = Vec::new();
        let mut seen: Vec<PathBuf> = Vec::new();
        let mut push = |root: LocatedRoot| {
            let key = canonical(&root.folder.path);
            if !seen.contains(&key) {
                seen.push(key);
                out.push(root);
            }
        };
        for scope in ["project", "global"] {
            if self.scope_base(scope).is_none() {
                continue;
            }
            for (availability, provider_id, provider_label) in [
                ("shared", "agents", "Shared agents"),
                ("poracode", "poracode", "Poracode only"),
            ] {
                if let Ok(folder) = self.managed_root(scope, availability) {
                    push(LocatedRoot {
                        folder,
                        provider_id,
                        provider_label,
                        scope,
                        availability: Some(availability),
                        origin: Origin::Managed,
                        group: poracode_group(),
                    });
                }
            }
            for (support, profile, root) in selected.iter().flat_map(|&(support, profile)| {
                support
                    .roots
                    .iter()
                    .map(move |root| (support, profile, root))
            }) {
                let lookup = |name: &str| {
                    profile
                        .and_then(|profile| profile.variables.get(name).cloned())
                        .or_else(|| self.variable(name, variable))
                };
                if profile.is_some_and(|_| support.profile_excluded_roots.contains(&root.id)) {
                    continue;
                }
                let Some(folder) = self.provider_root(root, scope, &lookup) else {
                    continue;
                };
                let located = |folder, provider_id, provider_label, origin| LocatedRoot {
                    folder,
                    provider_id,
                    provider_label,
                    scope,
                    availability: None,
                    origin,
                    group: match profile {
                        Some(profile) => group(&profile.kind, &profile.label),
                        None => group(support.kind, support.label()),
                    },
                };
                if let Some(built_in) = &root.built_in {
                    push(located(
                        folder.join(built_in.path),
                        built_in.id,
                        built_in.label,
                        Origin::BuiltIn,
                    ));
                }
                push(located(folder, root.id, root.label, Origin::External));
            }
        }
        out
    }
}

/// The identity of a folder that may be reached through links or not exist yet.
pub(super) fn canonical(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_owned())
}
