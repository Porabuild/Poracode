//! The skills a host shows: every folder of every skill root, the ones shipped
//! with the app, and those of plugins in use.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::super::providers::skill_support::{Invocation, SkillSupport, skill_support};
use super::super::skill_entries::disabled_roots;
use super::roots::{Folder, LocatedRoot, Origin, canonical};
use super::{
    SKILL_FILE_NAME, SkillsPluginsService, compute_skill_digest, frontmatter_value, manifest,
    plugin_link_or_reparse, read_skill_frontmatter, validate_skill_file,
};
use crate::native_supervisor::git_workspace::strip_windows_verbatim;

impl SkillsPluginsService {
    pub(super) fn scan_skills_rpc(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"].as_str();
        let environment = self.environment(params)?;
        let profiles = self.skill_profiles();
        let project_name = environment.project.as_ref().map(|project| {
            let path = project.display.trim_end_matches(['/', '\\']);
            path.rsplit(['/', '\\']).next().unwrap_or(path)
        });
        let mut roots = environment.roots(agent_kind, self.hosts.variable.as_ref(), &profiles);
        roots.extend(self.bundled_skills_dir().map(LocatedRoot::bundled));
        let recorded = self.read_disabled_skill_paths();
        let support = agent_kind.and_then(skill_support);
        let plain_request_key = support.and_then(|support| support.plain_request_key);
        let managed: Vec<PathBuf> = roots
            .iter()
            .filter(|root| root.origin == Origin::Managed)
            .map(|root| canonical(&root.folder.path))
            .collect();

        let mut skills: Vec<Value> = Vec::new();
        let mut issues: Vec<Value> = Vec::new();
        let mut usable: Vec<(Rank, String, String)> = Vec::new();
        for root in &roots {
            let off = disabled_roots(&root.folder.path).map(|folder| (folder, true));
            for (parent, disabled) in std::iter::once((root.folder.path.clone(), false)).chain(off)
            {
                let folders = skill_folders(&parent).unwrap_or_else(|error| {
                    issues.push(json!({
                        "providerId": root.provider_id,
                        "path": root.folder.display,
                        "message": error.to_string(),
                    }));
                    Vec::new()
                });
                for folder in folders {
                    if root.origin == Origin::External && is_provider_copy(&folder, root, &managed)
                    {
                        continue;
                    }
                    let enabled = !disabled
                        && !recorded.contains(&*folder.to_string_lossy())
                        && !recorded.contains(&*canonical(&folder).to_string_lossy());
                    let mut skill = describe(root, &folder, enabled, plain_request_key);
                    if root.scope == "project"
                        && let Some(name) = project_name
                    {
                        skill["scopeLabel"] = json!(name);
                    }
                    if enabled && skill["valid"] == true {
                        usable.push((
                            rank(support, root),
                            text(&skill, "name").to_lowercase(),
                            text(&skill, "id"),
                        ));
                    }
                    skills.push(skill);
                }
            }
        }
        for plugin in self.plugin_skills(
            params["projectLocation"].as_object(),
            &params["pluginOverrides"],
        ) {
            let root = LocatedRoot::plugin(Folder::host(plugin.root.clone()));
            let mut skill = describe(&root, &plugin.folder, plugin.enabled, plain_request_key);
            let provider = format!("plugin:{}", plugin.name);
            skill["id"] = json!(format!("global:{provider}:{}", text(&skill, "folderName")));
            for key in ["providerId", "providerGroupId"] {
                skill[key] = json!(provider);
            }
            for key in ["providerLabel", "providerGroupLabel", "pluginName"] {
                skill[key] = json!(plugin.title);
            }
            skill["providerGroupOrder"] = json!(-2);
            skill["pluginId"] = json!(plugin.name);
            if plugin.enabled && skill["valid"] == true {
                usable.push((
                    LAST,
                    text(&skill, "name").to_lowercase(),
                    text(&skill, "id"),
                ));
            }
            skills.push(skill);
        }
        mark_import_state(&mut skills);

        // A skill the agent has switched off stays listed, but is not used.
        let mut names: BTreeSet<String> = agent_kind.map_or_else(BTreeSet::new, |kind| {
            (self.disabled_skill_names)(kind, environment.distro.as_deref())
                .iter()
                .map(|name| name.to_lowercase())
                .collect()
        });
        // The first skill of a name in the provider's own order is the one used.
        usable.sort_by_key(|(rank, ..)| *rank);
        let effective: Vec<String> = usable
            .into_iter()
            .filter(|(_, name, _)| names.insert(name.clone()))
            .map(|(_, _, id)| id)
            .collect();
        let invocation = match agent_kind {
            Some(_) => support.map_or(Invocation::Prompt, |support| support.invocation),
            None => Invocation::Slash,
        };
        Ok(json!({
            "skills": skills,
            "effectiveSkillIds": effective,
            "invocation": invocation.as_str(),
            "issues": issues,
            "canLinkToGlobal": environment.distro.is_none(),
        }))
    }
}

/// Scope, then the root's place in the provider's order.
type Rank = (usize, usize);
/// Shipped and plugin skills give way to any other of the same name.
const LAST: Rank = (usize::MAX, 0);

fn rank(support: Option<&SkillSupport>, root: &LocatedRoot) -> Rank {
    if root.origin == Origin::Bundled {
        return LAST;
    }
    let global = root.scope == "global";
    let user_first = support.is_some_and(|support| support.user_skills_first);
    let place = |id: &str| {
        support?.roots.iter().position(|root| {
            let scoped = if global { root.global } else { root.project };
            root.id == id && scoped.is_some()
        })
    };
    let unlisted = support.map_or(0, |support| support.roots.len());
    let shared = place("agents").unwrap_or(unlisted);
    let position = match root.origin {
        // Poracode's own skills come right before the shared ones.
        Origin::Managed if root.availability == Some("poracode") => shared * 2,
        Origin::Managed => shared * 2 + 1,
        _ => place(root.root_id()).unwrap_or(unlisted) * 2,
    };
    // A built-in one follows the folder it lives in.
    let position = position + usize::from(root.origin == Origin::BuiltIn);
    (usize::from(global != user_first), position)
}

fn text(skill: &Value, key: &str) -> String {
    skill[key].as_str().unwrap_or_default().to_owned()
}

/// The skill folders directly in `parent`, links to folders included. Hidden
/// ones are a provider's or this app's own.
fn skill_folders(parent: &Path) -> std::io::Result<Vec<PathBuf>> {
    let entries = match fs::read_dir(parent) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut folders: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .filter(|entry| !entry.file_name().as_encoded_bytes().starts_with(b"."))
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    folders.sort();
    Ok(folders)
}

fn describe(
    root: &LocatedRoot,
    folder: &Path,
    enabled: bool,
    plain_request_key: Option<&str>,
) -> Value {
    let folder_name = folder.file_name().unwrap_or_default().to_string_lossy();
    let file = folder.join(SKILL_FILE_NAME);
    let metadata = read_skill_frontmatter(&file, &folder_name);
    let (portable, reason) = validate_skill_file(&file, &folder_name, &metadata);
    // Providers accept more than Poracode does, so only an unreadable skill of
    // theirs is unusable. An import still needs a portable one.
    let valid = portable
        || (root.origin != Origin::Managed && file_can_be_read(reason.unwrap_or_default()));
    let shown = match folder.strip_prefix(&root.folder.path) {
        Ok(below) => root
            .folder
            .join(&below.to_string_lossy().replace('\\', "/")),
        Err(_) => {
            let off = root.folder.disabled();
            if folder.parent() == Some(off.path.as_path()) {
                off.join(&folder_name)
            } else {
                root.folder.join(&folder_name)
            }
        }
    }
    .join(SKILL_FILE_NAME);
    let mut skill = json!({
        "id": format!("{}:{}:{}", root.provider_id, root.scope, folder.to_string_lossy()),
        "name": metadata.name,
        "description": metadata.description,
        "folderName": folder_name,
        "absolutePath": folder.to_string_lossy(),
        "skillFilePath": shown.display,
        "rootPath": root.folder.path.to_string_lossy(),
        "providerId": root.provider_id,
        "providerLabel": root.provider_label,
        "providerGroupId": root.group.0,
        "providerGroupLabel": root.group.1,
        "scope": root.scope,
        "scopeLabel": if root.scope == "project" { "Project" } else { "Global" },
        "origin": root.origin.as_str(),
        "enabled": enabled,
        "mutable": root.changeable(),
        "valid": valid,
        "portable": portable,
        "linked": false,
    });
    if matches!(root.origin, Origin::Managed | Origin::Bundled) {
        skill["providerGroupOrder"] = json!(-1);
    }
    if let Some(availability) = root.availability {
        skill["availability"] = json!(availability);
    }
    if let Some(reason) = reason {
        skill["invalidReason"] = json!(reason);
    }
    if plain_request_key
        .is_some_and(|key| frontmatter_value(&file, key).as_deref() == Some("false"))
    {
        skill["invocation"] = json!(Invocation::Prompt.as_str());
    }
    let source = if fs::symlink_metadata(folder).is_ok_and(|meta| plugin_link_or_reparse(&meta)) {
        fs::read_link(folder).ok().map(|target| {
            skill["linked"] = json!(true);
            let target = folder
                .parent()
                .map_or(target.clone(), |parent| parent.join(&target));
            strip_windows_verbatim(&target)
                .to_string_lossy()
                .into_owned()
        })
    } else {
        manifest::read(folder).map(|record| record.source_path)
    };
    if let Some(source) = source {
        skill["sourcePath"] = json!(source);
    }
    skill
}

fn file_can_be_read(reason: &str) -> bool {
    !matches!(reason, "missing-file" | "too-large" | "read-error")
}

/// A folder in a provider root that only repeats a shared skill for that
/// provider, whether Poracode copied it or linked it.
fn is_provider_copy(folder: &Path, root: &LocatedRoot, managed: &[PathBuf]) -> bool {
    if manifest::read(folder).is_some_and(|record| record.mode == manifest::MODE_PROJECTION) {
        return true;
    }
    // The Node host linked copies instead. A provider folder that is itself a
    // link to the shared one was already listed once.
    !managed.contains(&canonical(&root.folder.path))
        && fs::symlink_metadata(folder).is_ok_and(|meta| plugin_link_or_reparse(&meta))
        && canonical(folder)
            .parent()
            .is_some_and(|parent| managed.iter().any(|root| root == parent))
}

/// Compares each provider skill with the shared one of its name and scope.
/// Shared skills are only read when there is something to compare them with.
fn mark_import_state(skills: &mut [Value]) {
    let same = |a: &Value, b: &Value| {
        a["scope"] == b["scope"] && text(a, "name").eq_ignore_ascii_case(&text(b, "name"))
    };
    for index in 0..skills.len() {
        if skills[index]["origin"] != "external" || skills[index]["valid"] != true {
            continue;
        }
        let shared = skills.iter().find(|skill| {
            skill["origin"] == "managed"
                && skill["availability"] != "poracode"
                && skill["valid"] == true
                && same(skill, &skills[index])
        });
        let digest = |skill: &Value| {
            compute_skill_digest(&canonical(Path::new(&text(skill, "absolutePath"))))
        };
        let state = match shared.map(digest) {
            None => "available",
            Some(Ok(shared)) if digest(&skills[index]).is_ok_and(|own| own == shared) => {
                "already-imported"
            }
            Some(_) => "conflict",
        };
        skills[index]["importState"] = json!(state);
    }
}

#[cfg(test)]
mod tests;
