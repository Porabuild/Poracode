//! Links or copies Poracode's shared skills into the folders of providers that
//! do not read `.agents/skills`. A provider version that follows links gets
//! them, so a skill adds no second copy to a project. Only a copy this module
//! made, or an absolute link to a shared skill, is changed or removed; any
//! other link or folder is left as it is.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use poracode_supervisor::skills_scanner::SKILL_FILE_NAME;

use super::super::detection::binary::parse_semver_triplet;
use super::super::git_workspace::strip_windows_verbatim;
use super::super::providers::skill_support::{SKILL_SUPPORT, SkillRoot, skill_support};
use super::super::skill_entries;
use super::import::link_dir;
use super::roots::{Environment, canonical};
use super::{
    compute_skill_digest, copy_dir_safely, manifest, plugin_link_or_reparse,
    read_skill_frontmatter, validate_skill_file,
};

/// The version of an agent installed on this host.
pub(super) type AgentVersion = dyn Fn(&str) -> Option<String> + Send + Sync;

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
    version: &AgentVersion,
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
        // A link made from Windows leads nowhere inside a distribution.
        let follows_links = |root: &SkillRoot, kind: &str| {
            environment.distro.is_none()
                && root.links_from.is_some_and(|first| {
                    version(kind)
                        .and_then(|own| parse_semver_triplet(&own))
                        .is_some_and(|own| own >= first)
                })
        };
        let targets: Vec<(PathBuf, bool)> = selected
            .iter()
            .flat_map(|support| {
                support
                    .projection_roots
                    .iter()
                    .map(move |root| (support, root))
            })
            .filter_map(|(support, root)| {
                let folder = environment.provider_root(root, scope, variable)?;
                let links = follows_links(root, agent_kind.unwrap_or(support.kind));
                Some((folder.path, links))
            })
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
        for (target, sources, links) in targets
            .into_iter()
            .map(|(target, links)| (target, Some(&sources), links))
            .chain(retired.into_iter().map(|target| (target, None, false)))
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
            sync_folder(&target, &managed_path, sources, links);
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
        let metadata = read_skill_frontmatter(&skill_file, name);
        if !validate_skill_file(&skill_file, name, &metadata).0 {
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

/// Whether `folder` is a link this module may have made to a shared skill,
/// which need not exist any more. Its own links are always absolute, so a
/// relative one, as a project may track, belongs to someone else.
fn owned_link(folder: &Path, managed: &Path) -> bool {
    fs::symlink_metadata(folder).is_ok_and(|metadata| plugin_link_or_reparse(&metadata))
        && fs::read_link(folder).is_ok_and(|source| {
            let source = strip_windows_verbatim(&source);
            source.is_absolute()
                && source.file_name() == folder.file_name()
                && source
                    .parent()
                    .is_some_and(|parent| canonical(parent) == managed)
        })
}

/// `sources` is `None` for a folder that no longer receives copies.
fn sync_folder(
    target: &Path,
    managed: &Path,
    sources: Option<&BTreeMap<String, Source>>,
    links: bool,
) {
    let receives = sources.is_some();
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
            && (owned_copy(&folder, managed).is_some() || receives && owned_link(&folder, managed))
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
            Some(record) if !links && record.source_hash == source.hash => continue,
            Some(_) => true,
            None if fs::symlink_metadata(&destination).is_ok() => continue,
            None => false,
        };
        let installed = skill_entries::install(target, name.as_ref(), replace, |staged| {
            if links {
                match link_dir(&strip_windows_verbatim(&source.folder), staged) {
                    Ok(()) => return Ok(()),
                    Err(error) => eprintln!("[skills] copying {name}, a link failed: {error}"),
                }
            }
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
