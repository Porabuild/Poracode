#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};

use super::super::SkillsPluginsService;
use super::super::import::link_dir;
use crate::events::EventBus;

fn service(dir: &Path) -> (SkillsPluginsService, PathBuf) {
    let data = dir.join("data");
    let service = SkillsPluginsService::new(data.clone(), Arc::new(EventBus::new()));
    (service, data.join("home"))
}

fn skill(folder: &Path, name: &str) {
    fs::create_dir_all(folder).unwrap();
    let text = format!("---\nname: {name}\ndescription: A skill\n---\nBody\n");
    fs::write(folder.join("SKILL.md"), text).unwrap();
}

/// A path built from native separators, which `mklink` needs.
fn under(base: &Path, relative: &str) -> PathBuf {
    let mut path = base.to_owned();
    path.extend(relative.split('/'));
    path
}

fn scan(service: &SkillsPluginsService, params: Value) -> (Vec<Value>, Vec<String>) {
    let scanned = service.dispatch("scanSkills", &params).unwrap();
    let effective = serde_json::from_value(scanned["effectiveSkillIds"].clone()).unwrap();
    (scanned["skills"].as_array().unwrap().clone(), effective)
}

#[test]
fn only_direct_folders_are_skills_and_linked_ones_are_listed() {
    let dir = tempfile::tempdir().unwrap();
    let (service, home) = service(dir.path());
    let elsewhere = under(dir.path(), "elsewhere/linked");
    skill(&elsewhere, "linked");
    let claude = under(&home, ".claude/skills");
    skill(&claude.join("own"), "own");
    skill(&under(&claude, "own/nested"), "nested");
    fs::create_dir_all(claude.join("empty")).unwrap();
    link_dir(&elsewhere, &claude.join("linked")).unwrap();

    let (skills, _) = scan(&service, json!({}));
    let names: Vec<_> = skills.iter().map(|skill| &skill["name"]).collect();
    assert_eq!(names, ["empty", "linked", "own"]);
    assert_eq!(skills[0]["invalidReason"], "missing-file");
    assert_eq!(skills[0]["valid"], false);
    assert_eq!(skills[1]["linked"], true);
    assert_eq!(
        Path::new(skills[1]["sourcePath"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        elsewhere.canonicalize().unwrap()
    );
    assert_eq!(skills[2]["linked"], false);
}

#[test]
fn a_provider_may_use_a_skill_that_cannot_be_imported() {
    let dir = tempfile::tempdir().unwrap();
    let (service, home) = service(dir.path());
    skill(&under(&home, ".claude/skills/folder"), "Other Name");
    skill(&under(&home, ".agents/skills/folder"), "Other Name");
    let (skills, _) = scan(&service, json!({}));
    let of = |origin: &str| {
        skills
            .iter()
            .find(|skill| skill["origin"] == origin)
            .unwrap()
    };
    assert_eq!(of("external")["valid"], true);
    assert_eq!(of("external")["portable"], false);
    assert_eq!(of("managed")["valid"], false);
}

#[test]
fn shipped_and_built_in_skills_are_listed_but_cannot_be_changed() {
    let dir = tempfile::tempdir().unwrap();
    let (mut service, home) = service(dir.path());
    let shipped = under(dir.path(), "resources/skills");
    skill(&shipped.join("creator"), "creator");
    service.configured_skills_dir = Some(shipped.clone());
    let system = under(&home, ".codex/skills/.system");
    skill(&system.join("imagegen"), "imagegen");

    let (skills, effective) = scan(&service, json!({ "agentKind": "codex" }));
    let ids: Vec<_> = skills.iter().map(|skill| &skill["providerId"]).collect();
    assert_eq!(ids, ["codex-built-in", "poracode-built-in"]);
    assert_eq!(effective.len(), 2);
    for skill in &skills {
        assert_eq!(skill["origin"], "built-in");
        assert_eq!(skill["mutable"], false);
        let path = json!({ "absolutePath": skill["absolutePath"], "enabled": false });
        assert!(service.dispatch("setSkillEnabled", &path).is_err());
        assert!(service.dispatch("deleteSkill", &path).is_err());
    }
    // Another provider does not read Codex's own skills.
    let (skills, _) = scan(&service, json!({ "agentKind": "claude" }));
    assert_eq!(skills.len(), 1);
    assert_eq!(skills[0]["providerGroupLabel"], "Poracode");
}

#[test]
fn the_providers_own_order_decides_which_skill_of_a_name_is_used() {
    let dir = tempfile::tempdir().unwrap();
    let (service, home) = service(dir.path());
    let project = dir.path().join("project");
    for root in [
        home.join(".agents"),
        home.join(".claude"),
        home.join(".codex"),
        project.join(".claude"),
    ] {
        skill(&under(&root, "skills/x"), "x");
    }
    let used = |params: Value| {
        let (_, effective) = scan(&service, params);
        assert_eq!(effective.len(), 1, "{effective:?}");
        effective[0].clone()
    };
    let location = json!({ "kind": "posix", "path": project });
    let in_project = |kind: &str| json!({ "agentKind": kind, "projectLocation": location });
    // Claude reads its own folders first, the user's before the project's.
    assert!(used(in_project("claude")).starts_with("claude:global:"));
    assert!(used(in_project("copilot")).starts_with("claude:project:"));
    assert!(used(json!({ "agentKind": "codex" })).starts_with("agents:global:"));
    // Poracode's own skills come right before the shared ones.
    skill(&under(dir.path(), "data/skills/x"), "x");
    assert!(used(json!({ "agentKind": "codex" })).starts_with("poracode:global:"));
    assert!(used(in_project("claude")).starts_with("claude:global:"));
}

#[test]
fn a_profile_thread_uses_the_profiles_own_skills() {
    let dir = tempfile::tempdir().unwrap();
    let (service, home) = service(dir.path());
    let work = dir.path().join("work");
    skill(&under(&home, ".claude/skills/default-only"), "default-only");
    skill(&under(&work, "skills/work-only"), "work-only");
    let instances = json!({"work": {"driver": "claude", "label": "Work",
        "config": {"configDir": work}}});
    let service = service.with_agent_instances(move || instances.clone());
    let names = |skills: &[Value]| -> Vec<String> {
        let name = |skill: &Value| skill["name"].as_str().unwrap().to_owned();
        skills.iter().map(name).collect()
    };

    let (profile, _) = scan(&service, json!({"agentKind": "claude:work"}));
    assert_eq!(names(&profile), ["work-only"]);
    assert_eq!(profile[0]["providerGroupId"], "claude:work");
    assert_eq!(profile[0]["providerGroupLabel"], "Work");
    let (base, _) = scan(&service, json!({"agentKind": "claude"}));
    assert_eq!(names(&base), ["default-only"]);
    let (all, _) = scan(&service, json!({}));
    assert_eq!(names(&all), ["default-only", "work-only"]);

    // Listed means it can be switched off.
    let switched = json!({"absolutePath": profile[0]["absolutePath"], "enabled": false});
    service.dispatch("setSkillEnabled", &switched).unwrap();
}

#[test]
fn a_folder_moved_inside_a_distro_is_followed() {
    let dir = tempfile::tempdir().unwrap();
    let (mut service, _) = service(dir.path());
    let home = under(dir.path(), "share/home/dev");
    skill(&under(&home, "alt/skills/moved"), "moved");
    let found = home.clone();
    service.hosts.wsl_home = Arc::new(move |_| Some((found.clone(), "/home/dev".to_owned())));
    service.hosts.wsl_variables = Arc::new(|_, names| {
        assert!(names.contains(&"CLAUDE_CONFIG_DIR"));
        [("CLAUDE_CONFIG_DIR".to_owned(), "/home/dev/alt".to_owned())].into()
    });

    let (skills, _) = scan(
        &service,
        json!({"agentKind": "claude", "wslDistro": "Ubuntu"}),
    );

    assert_eq!(skills.len(), 1);
    assert_eq!(skills[0]["name"], "moved");
}
