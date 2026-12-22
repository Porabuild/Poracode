//! Copies Poracode's shared skills into the folders of providers that do not
//! read `.agents/skills`. Only folders this module created are changed or
//! removed; a link, or a folder someone else made, is left as it is.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use poracode_supervisor::skills_scanner::SKILL_FILE_NAME;

use super::super::providers::skill_support::{SKILL_SUPPORT, skill_support};
use super::super::skill_entries;
use super::roots::{Environment, canonical};
use super::{
    compute_skill_digest, copy_dir_safely, manifest, plugin_link_or_reparse,
    read_skill_frontmatter, validate_skill_file,
};

const DISABLED_DIR: &str = ".disabled";

struct Source {
    folder: PathBuf,
    hash: String,
}

/// Brings the provider folders of `agent_kind`, or of every provider, in step
/// with the shared skills. A folder that cannot be written is logged and never
/// stops the others.
pub(super) fn sync(
    environment: &Environment,
    agent_kind: Option<&str>,
    variable: &dyn Fn(&str) -> Option<String>,
    disabled: &dyn Fn(&Path) -> bool,
) {
    let selected: Vec<_> = match agent_kind {
        Some(kind) => skill_support(kind).into_iter().collect(),
        None => SKILL_SUPPORT.iter().collect(),
    };
    for scope in ["global", "project"] {
        let Ok(managed) = environment.managed_root(scope, "shared") else {
            continue;
        };
        let managed_path = canonical(&managed.path);
        let resolve = |roots: &[_]| -> Vec<PathBuf> {
            roots
                .iter()
                .filter_map(|root| environment.provider_root(root, scope, variable))
                .map(|folder| folder.path)
                .collect()
        };
        // A folder any provider receives copies in is never cleared for another.
        let receiving: Vec<PathBuf> = SKILL_SUPPORT
            .iter()
            .flat_map(|support| resolve(support.projection_roots))
            .map(|path| canonical(&path))
            .collect();
        let targets: Vec<PathBuf> = selected
            .iter()
            .flat_map(|support| resolve(support.projection_roots))
            .collect();
        let retired: Vec<PathBuf> = selected
            .iter()
            .flat_map(|support| resolve(support.roots))
            .filter(|path| !receiving.contains(&canonical(path)))
            .collect();
        if targets.is_empty() && retired.is_empty() {
            continue;
        }
        let sources = shared_skills(&managed.path, disabled);
        let mut done: Vec<PathBuf> = Vec::new();
        for (target, sources) in targets
            .into_iter()
            .map(|target| (target, Some(&sources)))
            .chain(retired.into_iter().map(|target| (target, None)))
        {
            let key = canonical(&target);
            // A folder linked to the shared one already holds every skill.
            if done.contains(&key)
                || key.starts_with(&managed_path)
                || managed_path.starts_with(&key)
            {
                continue;
            }
            done.push(key);
            sync_folder(&target, &managed_path, sources);
        }
    }
}

/// The valid, enabled skills of a shared folder by name.
fn shared_skills(root: &Path, disabled: &dyn Fn(&Path) -> bool) -> BTreeMap<String, Source> {
    let mut sources = BTreeMap::new();
    let Ok(entries) = fs::read_dir(root) else {
        return sources;
    };
    for folder in entries.filter_map(Result::ok).map(|entry| entry.path()) {
        let Some(name) = folder.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let skill_file = folder.join(SKILL_FILE_NAME);
        if name.starts_with('.') || !skill_file.is_file() || disabled(&folder) {
            continue;
        }
        let (skill_name, description) = read_skill_frontmatter(&skill_file, name);
        if !validate_skill_file(&skill_file, name, &skill_name, &description).0 {
            continue;
        }
        match compute_skill_digest(&folder) {
            Ok(hash) => {
                sources.insert(name.to_owned(), Source { folder, hash });
            }
            Err(error) => eprintln!("[skills] {error}"),
        }
    }
    sources
}

/// The manifest of a copy this module made from `managed`, if `folder` is one.
fn owned_copy(folder: &Path, managed: &Path) -> Option<manifest::SkillManifest> {
    let metadata = fs::symlink_metadata(folder).ok()?;
    if !metadata.is_dir() || plugin_link_or_reparse(&metadata) {
        return None;
    }
    let record = manifest::read(folder)?;
    let source = Path::new(&record.source_path);
    (record.mode == manifest::MODE_PROJECTION
        && source.file_name() == folder.file_name()
        && source
            .parent()
            .is_some_and(|parent| canonical(parent) == managed))
    .then_some(record)
}

/// `sources` is `None` for a folder that no longer receives copies.
fn sync_folder(target: &Path, managed: &Path, sources: Option<&BTreeMap<String, Source>>) {
    let empty = BTreeMap::new();
    let sources = sources.unwrap_or(&empty);
    // Git without symlink support checks a tracked link out as a file.
    if target.exists() && !target.is_dir() {
        return;
    }
    for entry in fs::read_dir(target).into_iter().flatten().flatten() {
        let folder = entry.path();
        let wanted = entry
            .file_name()
            .to_str()
            .is_some_and(|name| sources.contains_key(name));
        if !wanted
            && owned_copy(&folder, managed).is_some()
            && let Err(error) = fs::remove_dir_all(&folder)
        {
            eprintln!("[skills] could not remove {}: {error}", folder.display());
        }
    }
    for (name, source) in sources {
        // The user switched this provider's copy off.
        if fs::symlink_metadata(target.join(DISABLED_DIR).join(name)).is_ok() {
            continue;
        }
        let destination = target.join(name);
        let replace = match owned_copy(&destination, managed) {
            Some(record) if record.source_hash == source.hash => continue,
            Some(_) => true,
            None if fs::symlink_metadata(&destination).is_ok() => continue,
            None => false,
        };
        let installed = skill_entries::install(target, name.as_ref(), replace, |staged| {
            copy_dir_safely(&source.folder, staged)?;
            manifest::write(
                staged,
                manifest::MODE_PROJECTION,
                source.folder.to_string_lossy().into_owned(),
                source.hash.clone(),
            )
        });
        if let Err(error) = installed {
            eprintln!(
                "[skills] could not copy {name} to {}: {error}",
                target.display()
            );
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests;
