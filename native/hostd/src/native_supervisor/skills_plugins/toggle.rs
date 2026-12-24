//! Switching a skill off moves it beside its skill folder, where no provider
//! looks. Links Poracode imported to it move along.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use uuid::Uuid;

use super::super::skill_entries::{SkillEntry, disabled_root, disabled_roots};
use super::import::link_dir;
use super::roots::Origin;
use super::{
    Environment, SkillsPluginsService, existing_skill_path, manifest, plugin_link_or_reparse,
};
use crate::native_supervisor::git_workspace::strip_windows_verbatim;

/// A managed link to the skill being switched.
struct LinkedImport {
    from: PathBuf,
    to: PathBuf,
}

impl SkillsPluginsService {
    /// The skill at `path` and whether Poracode manages its folder. Plugin and
    /// built-in skills are not in a skill folder of their own.
    pub(super) fn changeable_skill(
        &self,
        environment: &Environment,
        path: &Path,
    ) -> Result<(SkillEntry, bool), String> {
        environment
            .roots(None, self.hosts.variable.as_ref(), &self.skill_profiles())
            .iter()
            .filter(|root| root.changeable())
            .find_map(|root| {
                let entry = SkillEntry::find(path, &root.folder.path)?;
                Some((entry, root.origin == Origin::Managed))
            })
            .ok_or_else(|| {
                "This skill is managed by its provider and cannot be changed here.".to_owned()
            })
    }

    pub(super) fn set_skill_enabled(&self, params: &Value) -> Result<Value, String> {
        let abs_path = params["absolutePath"]
            .as_str()
            .ok_or_else(|| "absolutePath is required".to_owned())?;
        let enabled = params["enabled"]
            .as_bool()
            .ok_or_else(|| "enabled is required".to_owned())?;
        let path = existing_skill_path(abs_path)?;
        let environment = self.environment(params)?;
        // An earlier version recorded some disabled skills instead of moving them.
        let mut recorded = self.read_disabled_skill_paths();
        let was_recorded = forget(&mut recorded, &path);
        match self.changeable_skill(&environment, &path) {
            Ok((entry, managed)) => switch(&environment, &entry, managed, enabled)?,
            Err(_) if enabled && was_recorded => {}
            Err(error) => return Err(error),
        }
        if was_recorded {
            self.write_disabled_skill_paths(&recorded)?;
        }
        self.events.publish(json!({
            "type": "skills-changed",
            "absolutePath": abs_path,
            "enabled": enabled,
        }));
        Ok(Value::Null)
    }
}

fn forget(recorded: &mut BTreeSet<String>, path: &Path) -> bool {
    recorded.remove(&*path.to_string_lossy())
        | path
            .canonicalize()
            .is_ok_and(|real| recorded.remove(&*real.to_string_lossy()))
}

fn switch(
    environment: &Environment,
    entry: &SkillEntry,
    managed: bool,
    enabled: bool,
) -> Result<(), String> {
    if managed || enabled != entry.disabled {
        return entry.set_enabled(enabled);
    }
    let links = linked_imports(environment, entry, enabled)?;
    let destination = entry.location(!enabled);
    // Poracode's own copy of a shared skill gives way to the provider's.
    let displaced = (enabled
        && manifest::read(&destination)
            .is_some_and(|record| record.mode == manifest::MODE_PROJECTION))
    .then(|| destination.with_file_name(format!(".poracode-enable-{}", Uuid::new_v4())));
    if let Some(aside) = &displaced {
        fs::rename(&destination, aside).map_err(|e| format!("Failed replacing a copy: {e}"))?;
    }
    let moved = entry.set_enabled(enabled).and_then(|()| {
        relink(&links, &destination).inspect_err(|_| {
            if let Err(error) = entry.relocate(enabled) {
                eprintln!(
                    "[skills] could not restore {}: {error}",
                    entry.path().display()
                );
            }
        })
    });
    if let Some(aside) = &displaced {
        if moved.is_err() {
            restore(aside, &destination);
        } else if let Err(error) = fs::remove_dir_all(aside) {
            eprintln!("[skills] could not remove {}: {error}", aside.display());
        }
    }
    moved
}

fn restore(from: &Path, to: &Path) {
    if let Err(error) = fs::rename(from, to) {
        eprintln!(
            "[skills] could not restore {} from {}: {error}",
            to.display(),
            from.display()
        );
    }
}

fn linked_imports(
    environment: &Environment,
    entry: &SkillEntry,
    enabled: bool,
) -> Result<Vec<LinkedImport>, String> {
    let mut links = Vec::new();
    // Only host-global skills can be imported as links.
    if environment.distro.is_some() {
        return Ok(links);
    }
    let Ok(source) = entry.path().canonicalize() else {
        return Ok(links);
    };
    for availability in ["shared", "poracode"] {
        let root = environment.managed_root("global", availability)?.path;
        let active = root.join(entry.name());
        let (candidates, to) = if enabled {
            (
                disabled_roots(&root)
                    .map(|folder| folder.join(entry.name()))
                    .to_vec(),
                active,
            )
        } else {
            (vec![active], disabled_root(&root).join(entry.name()))
        };
        let ours = candidates.into_iter().find(|from| {
            from.symlink_metadata()
                .is_ok_and(|metadata| plugin_link_or_reparse(&metadata))
                && from.canonicalize().is_ok_and(|target| target == source)
        });
        let Some(from) = ours else {
            continue;
        };
        if to.symlink_metadata().is_ok() {
            return Err(format!(
                "A linked skill named {} already exists in the destination.",
                entry.name().to_string_lossy()
            ));
        }
        links.push(LinkedImport { from, to });
    }
    Ok(links)
}

/// Points every link at the skill's new place. On failure the old links stay
/// and are valid again once the skill moves back.
fn relink(links: &[LinkedImport], target: &Path) -> Result<(), String> {
    let target = strip_windows_verbatim(target);
    let mut created = Vec::new();
    for link in links {
        let made = link
            .to
            .parent()
            .map_or(Ok(()), fs::create_dir_all)
            .and_then(|()| link_dir(&target, &link.to));
        if let Err(error) = made {
            for path in created {
                remove_link(path);
            }
            return Err(format!("Failed moving a linked skill: {error}"));
        }
        created.push(&link.to);
    }
    for link in links {
        remove_link(&link.from);
    }
    Ok(())
}

/// `remove_dir_all` removes a link itself and leaves its target alone.
fn remove_link(path: &Path) {
    if let Err(error) = fs::remove_dir_all(path) {
        eprintln!("[skills] could not remove {}: {error}", path.display());
    }
}

#[cfg(test)]
mod tests;
