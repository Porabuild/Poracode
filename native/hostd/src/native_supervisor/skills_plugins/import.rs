//! Importing a skill from a provider's folder into one Poracode manages, by
//! copy or by link. An import replaces its destination, so every rule is
//! checked before anything on disk moves.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

use poracode_supervisor::skills_scanner::SKILL_FILE_NAME;
use serde_json::{Value, json};

use super::super::skill_entries::{Installed, SkillEntry, disabled_roots, stage};
use super::roots::Origin;
use super::{
    Environment, SkillsPluginsService, copy_dir_safely, plugin_link_or_reparse,
    read_skill_frontmatter, validate_skill_file,
};
use crate::native_supervisor::git_workspace::strip_windows_verbatim;

struct Import {
    environment: Environment,
    /// Resolved through every link, so that neither a copy nor a link can pass
    /// through the destination it replaces.
    source: PathBuf,
    root: PathBuf,
    name: OsString,
    link: bool,
    replace: bool,
}

impl SkillsPluginsService {
    pub(super) fn import_skills(&self, params: &Value) -> Result<Value, String> {
        let items = params["skills"]
            .as_array()
            .ok_or_else(|| "skills array is required".to_owned())?;
        // Every skill is checked and built before the first one is replaced, so
        // that a batch lands whole or not at all.
        let mut imports = Vec::new();
        let mut destinations = BTreeSet::new();
        for item in items {
            let import = self.prepare_import(item)?;
            let destination = import.root.join(&import.name);
            let mut key = resolve_existing(&destination)
                .to_string_lossy()
                .into_owned();
            if cfg!(windows) {
                key = key.to_lowercase();
            }
            if !destinations.insert(key) {
                return Err(format!(
                    "More than one selected skill would import to {}.",
                    destination.display()
                ));
            }
            imports.push(import);
        }
        let staged = imports
            .iter()
            .map(|import| {
                stage(&import.root, &import.name, import.replace, |staged| {
                    if !import.link {
                        return copy_dir_safely(&import.source, staged);
                    }
                    let target = strip_windows_verbatim(&import.source);
                    link_dir(&target, staged).map_err(|e| format!("Failed linking skill: {e}"))
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let mut installed = Vec::new();
        for skill in staged {
            match skill.commit() {
                Ok(skill) => installed.push(skill),
                Err(error) => {
                    installed.into_iter().rev().for_each(Installed::rollback);
                    return Err(error);
                }
            }
        }
        let imported: Vec<String> = installed
            .into_iter()
            .map(|skill| skill.keep().to_string_lossy().into_owned())
            .collect();
        let mut synced = BTreeSet::new();
        for import in &imports {
            if synced.insert(import.root.clone()) {
                self.sync_copies(&import.environment, None, &BTreeMap::new());
            }
        }
        Ok(json!({ "imported": imported }))
    }

    fn prepare_import(&self, item: &Value) -> Result<Import, String> {
        let source = PathBuf::from(
            item["sourcePath"]
                .as_str()
                .ok_or_else(|| "sourcePath is required".to_owned())?,
        );
        let environment = self.environment(item)?;
        let source_project = item
            .get("sourceProjectLocation")
            .filter(|location| !location.is_null());
        let source_distro = item["sourceWslDistro"].as_str();
        let elsewhere = (source_project.is_some() || source_distro.is_some())
            .then(|| self.hosts.environment(source_project, source_distro))
            .transpose()?;
        let external = elsewhere
            .as_ref()
            .unwrap_or(&environment)
            .roots(None, self.hosts.variable.as_ref(), &self.skill_profiles())
            .iter()
            .find(|root| SkillEntry::find(&source, &root.folder.path).is_some())
            .is_some_and(|root| root.origin == Origin::External);
        if !external {
            return Err(
                "Only skills discovered in an external provider folder can be imported.".to_owned(),
            );
        }

        let name = source
            .file_name()
            .ok_or_else(|| "Invalid source skill folder".to_owned())?
            .to_owned();
        let folder = name.to_string_lossy();
        let skill_file = source.join(SKILL_FILE_NAME);
        let metadata = read_skill_frontmatter(&skill_file, &folder);
        if let (false, reason) = validate_skill_file(&skill_file, &folder, &metadata) {
            return Err(format!(
                "Cannot import an invalid skill ({}).",
                reason.unwrap_or("invalid")
            ));
        }

        let scope = item["destinationScope"].as_str().unwrap_or("global");
        let link = item["mode"] == "link";
        if link && (scope != "global" || environment.distro.is_some()) {
            return Err("Linked imports are available only for host-global skills.".to_owned());
        }
        let availability = item["availability"].as_str().unwrap_or("shared");
        let root = environment.managed_root(scope, availability)?.path;

        let source = source
            .canonicalize()
            .map_err(|e| format!("Cannot resolve skill source: {e}"))?;
        let resolved_root = resolve_existing(&root);
        for destination in std::iter::once(resolved_root.clone())
            .chain(disabled_roots(&resolved_root))
            .map(|folder| folder.join(&name))
        {
            // A link there is only unhooked, so what it points at is safe.
            let destination = match destination.symlink_metadata() {
                Ok(meta) if !plugin_link_or_reparse(&meta) => resolve_existing(&destination),
                _ => destination,
            };
            if source.starts_with(&destination) || destination.starts_with(&source) {
                return Err(
                    "The skill source and its destination are the same folder or contain each other."
                        .to_owned(),
                );
            }
        }

        Ok(Import {
            environment,
            source,
            root,
            name,
            link,
            replace: item["replace"].as_bool().unwrap_or(false),
        })
    }
}

#[cfg(unix)]
pub(super) fn link_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

/// Most Windows accounts may not create symlinks, but anyone can create a
/// junction, which only `cmd` offers.
#[cfg(windows)]
pub(super) fn link_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt as _;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    // `cmd` reads a forward slash as the start of a switch.
    let native = |path: &Path| path.components().collect::<PathBuf>();
    // A path cannot contain a quote, and `cmd` does not parse arguments the way
    // `args` escapes them.
    let output = std::process::Command::new("cmd.exe")
        .raw_arg(format!(
            "/D /S /C \"mklink /J \"{}\" \"{}\"\"",
            native(link).display(),
            native(target).display()
        ))
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null())
        .output()?;
    if output.status.success() {
        return Ok(());
    }
    // A network folder cannot be the target of a junction.
    std::os::windows::fs::symlink_dir(target, link)
}

/// `canonicalize` for a path that may not exist yet.
pub(super) fn resolve_existing(path: &Path) -> PathBuf {
    path.ancestors()
        .find_map(|ancestor| {
            let resolved = fs::canonicalize(ancestor).ok()?;
            Some(resolved.join(path.strip_prefix(ancestor).ok()?))
        })
        .unwrap_or_else(|| path.to_owned())
}

#[cfg(test)]
mod tests;
