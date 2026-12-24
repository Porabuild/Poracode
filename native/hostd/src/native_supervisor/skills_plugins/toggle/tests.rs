#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};

use super::super::{SkillsPluginsService, manifest};
use crate::events::EventBus;

const BODY: &str = "---\nname: x\ndescription: A skill\n---\nBody\n";

struct Host {
    service: SkillsPluginsService,
    home: PathBuf,
    _dir: tempfile::TempDir,
}

impl Host {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let service = SkillsPluginsService::new(dir.path().join("data"), Arc::new(EventBus::new()));
        let home = dir.path().join("data").join("home");
        Self {
            service,
            home,
            _dir: dir,
        }
    }

    fn skill(&self, folder: &str) -> PathBuf {
        let folder = self.home.join(folder);
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("SKILL.md"), BODY).unwrap();
        folder
    }

    fn call(&self, method: &str, path: &Path, enabled: bool) -> Result<Value, String> {
        self.service
            .dispatch(method, &json!({ "absolutePath": path, "enabled": enabled }))
    }

    fn listed(&self, origin: &str) -> Vec<Value> {
        self.service.dispatch("scanSkills", &json!({})).unwrap()["skills"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|skill| skill["origin"] == origin)
            .cloned()
            .collect()
    }
}

fn is_link(path: &Path) -> bool {
    fs::read_link(path).is_ok()
}

#[test]
fn a_linked_import_follows_its_source_off_and_on() {
    let host = Host::new();
    let source = host.skill(".claude/skills/x");
    host.service
        .dispatch(
            "importSkills",
            &json!({ "skills": [{
                "sourcePath": source, "destinationScope": "global", "mode": "link"
            }] }),
        )
        .unwrap();
    let import = host.home.join(".agents/skills/x");
    let listed = host.listed("managed");
    assert_eq!(listed[0]["linked"], true, "{listed:?}");
    assert!(listed[0]["sourcePath"].as_str().unwrap().ends_with('x'));

    host.call("setSkillEnabled", &source, false).unwrap();
    let source_off = host.home.join(".claude/skills.poracode-disabled/x");
    let import_off = host.home.join(".agents/skills.poracode-disabled/x");
    assert!(!source.exists() && import.symlink_metadata().is_err());
    assert!(is_link(&import_off));
    assert_eq!(
        import_off.canonicalize().unwrap(),
        source_off.canonicalize().unwrap()
    );

    host.call("setSkillEnabled", &source_off, true).unwrap();
    assert!(source.join("SKILL.md").is_file() && is_link(&import));
    assert_eq!(
        import.canonicalize().unwrap(),
        source.canonicalize().unwrap()
    );
    assert!(import_off.symlink_metadata().is_err());
}

/// The stable app and earlier nightlies used different folders for a skill the
/// user switched off. Both kinds must stay visible and come back on.
#[test]
fn skills_switched_off_by_other_versions_are_listed_and_come_back() {
    let host = Host::new();
    let stable = host.skill(".claude/skills.poracode-disabled/x");
    let nightly = host.skill(".claude/skills/.disabled/y");
    let listed = host.listed("external");
    assert_eq!(listed.len(), 2, "{listed:?}");
    for (skill, folder) in listed.iter().zip([&stable, &nightly]) {
        assert_eq!(skill["enabled"], false);
        assert_eq!(
            Path::new(skill["skillFilePath"].as_str().unwrap()),
            folder.join("SKILL.md")
        );
    }
    for (off, name) in [(stable, "x"), (nightly, "y")] {
        host.call("setSkillEnabled", &off, true).unwrap();
        let on = host.home.join(".claude/skills").join(name);
        assert!(!off.exists() && on.join("SKILL.md").is_file());
    }
}

#[test]
fn a_toggle_that_cannot_finish_changes_nothing() {
    let host = Host::new();
    let source = host.skill(".claude/skills/x");
    let older = host.skill(".claude/skills/.disabled/x");
    assert!(host.call("setSkillEnabled", &source, false).is_err());
    assert!(source.join("SKILL.md").is_file() && older.join("SKILL.md").is_file());
}

#[test]
fn enabling_a_providers_skill_replaces_the_copy_poracode_made() {
    let host = Host::new();
    let own = host.skill(".claude/skills/.disabled/x");
    let copy = host.skill(".claude/skills/x");
    let shared = host.home.join(".agents/skills/x");
    manifest::write(
        &copy,
        manifest::MODE_PROJECTION,
        shared.to_string_lossy().into_owned(),
        "hash".to_owned(),
    )
    .unwrap();
    host.call("setSkillEnabled", &own, true).unwrap();
    assert!(!own.exists() && copy.join("SKILL.md").is_file());
    assert!(manifest::read(&copy).is_none());
    let left = fs::read_dir(host.home.join(".claude/skills"))
        .unwrap()
        .filter(|entry| entry.as_ref().unwrap().file_name() != ".disabled")
        .count();
    assert_eq!(left, 1);
}

#[test]
fn a_providers_skill_can_be_deleted_but_not_its_hidden_folders() {
    let host = Host::new();
    let source = host.skill(".claude/skills/x");
    host.call("deleteSkill", &source, false).unwrap();
    assert!(!source.exists());
    let system = host.skill(".codex/skills/.system");
    assert!(host.call("deleteSkill", &system, false).is_err());
    assert!(host.call("setSkillEnabled", &system, false).is_err());
    assert!(host.call("deleteSkill", &host.home, false).is_err());
    assert!(system.join("SKILL.md").is_file());
}

/// Dotfile managers link skills with paths relative to the skill folder.
#[cfg(unix)]
#[test]
fn a_relative_link_still_works_when_it_is_off() {
    let host = Host::new();
    host.skill("dotfiles/x");
    let link = host.home.join(".claude/skills/x");
    fs::create_dir_all(link.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink("../../dotfiles/x", &link).unwrap();

    host.call("setSkillEnabled", &link, false).unwrap();
    let off = host.home.join(".claude/skills.poracode-disabled/x");
    assert_eq!(fs::read_link(&off).unwrap(), Path::new("../../dotfiles/x"));
    assert!(fs::symlink_metadata(&link).is_err());
    let listed = host.listed("external");
    assert_eq!((listed.len(), &listed[0]["enabled"]), (1, &json!(false)));

    host.call("setSkillEnabled", &off, true).unwrap();
    assert_eq!(fs::read_link(&link).unwrap(), Path::new("../../dotfiles/x"));
    assert!(fs::symlink_metadata(&off).is_err());
}
