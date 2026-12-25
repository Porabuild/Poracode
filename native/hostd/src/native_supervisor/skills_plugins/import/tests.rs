#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::Path;
use std::sync::Arc;

use serde_json::{Value, json};

use super::super::SkillsPluginsService;
use crate::events::EventBus;

const BODY: &str = "---\nname: x\ndescription: A skill\n---\nBody\n";

fn service(dir: &Path) -> SkillsPluginsService {
    SkillsPluginsService::new(dir.join("data"), Arc::new(EventBus::new()))
}

fn skill(folder: &Path, body: &str) {
    fs::create_dir_all(folder).unwrap();
    fs::write(folder.join("SKILL.md"), body).unwrap();
}

/// Windows needs a privilege for symlinks but not for junctions.
fn link(source: &Path, target: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(source, target).unwrap();
    // `cmd` reads a forward slash as the start of a switch.
    #[cfg(windows)]
    assert!(
        std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(target.components().collect::<std::path::PathBuf>())
            .arg(source.components().collect::<std::path::PathBuf>())
            .output()
            .unwrap()
            .status
            .success()
    );
}

fn import(service: &SkillsPluginsService, item: Value) -> Result<Value, String> {
    service.dispatch("importSkills", &json!({ "skills": [item] }))
}

#[test]
fn an_import_never_replaces_the_files_it_reads() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path());
    let home = dir.path().join("data/home");
    let installed = home.join(".agents/skills/x");
    let disabled = home.join(".agents/skills.poracode-disabled/x");
    skill(&installed, BODY);
    skill(&disabled, BODY);
    let external = home.join(".claude/skills");
    fs::create_dir_all(&external).unwrap();

    for target in [&installed, &disabled] {
        let through_link = external.join("x");
        link(target, &through_link);
        for source in [&through_link, target] {
            for mode in ["link", "copy"] {
                let item = json!({ "sourcePath": source, "destinationScope": "global",
                    "mode": mode, "replace": true });
                let error = import(&service, item).unwrap_err();
                let expected = if source == &through_link {
                    "same folder"
                } else {
                    "external provider folder"
                };
                assert!(error.contains(expected), "{source:?} {mode}: {error}");
                assert_eq!(fs::read_to_string(target.join("SKILL.md")).unwrap(), BODY);
            }
        }
        fs::remove_dir(&through_link)
            .or_else(|_| fs::remove_file(&through_link))
            .unwrap();
    }
}

#[test]
fn a_source_holding_its_own_destination_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path());
    // A project inside an external skill folder: copying that skill into the
    // project would copy its own staging folder.
    let source = dir.path().join("data/home/.claude/skills/x");
    skill(&source, BODY);
    let project = json!({ "kind": "posix", "path": source.join("app") });
    let error = import(
        &service,
        json!({ "sourcePath": source, "destinationScope": "project", "mode": "copy",
            "projectLocation": project }),
    )
    .unwrap_err();
    assert!(error.contains("contain each other"), "{error}");
    assert!(!source.join("app").exists());
}

#[test]
fn only_a_valid_provider_skill_is_imported_and_only_global_ones_as_links() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path());
    let external = dir.path().join("data/home/.claude/skills");
    let elsewhere = dir.path().join("elsewhere/x");
    skill(&elsewhere, BODY);
    skill(&external.join("x"), BODY);
    skill(&external.join("nameless"), "Body\n");
    skill(
        &external.join("big"),
        &format!(
            "---\nname: big\ndescription: A skill\n---\n{}",
            "x".repeat(super::super::MAX_SKILL_FILE_BYTES as usize)
        ),
    );
    let item = |source: &Path, mode: &str, scope: &str| {
        json!({ "sourcePath": source, "destinationScope": scope, "mode": mode,
            "projectLocation": { "kind": "posix", "path": dir.path().join("project") } })
    };
    for (request, expected) in [
        (
            item(&elsewhere, "copy", "global"),
            "external provider folder",
        ),
        (
            item(&external.join("nameless"), "copy", "global"),
            "missing-frontmatter",
        ),
        (item(&external.join("big"), "copy", "global"), "too-large"),
        (
            item(&external.join("x"), "link", "project"),
            "only for host-global",
        ),
    ] {
        let error = import(&service, request.clone()).unwrap_err();
        assert!(error.contains(expected), "{request}: {error}");
    }
    assert!(!dir.path().join("data/home/.agents").exists());
    assert!(!dir.path().join("project").exists());

    import(&service, item(&external.join("x"), "copy", "global")).unwrap();
    assert!(
        dir.path()
            .join("data/home/.agents/skills/x/SKILL.md")
            .is_file()
    );
}

#[test]
fn a_linked_import_follows_its_source() {
    let dir = tempfile::tempdir().unwrap();
    // Both characters mean something to the shell that creates the link.
    let base = dir.path().join("a & (b)");
    let service = service(&base);
    let source = base.join("data/home/.claude/skills/x");
    skill(&source, BODY);
    import(
        &service,
        json!({ "sourcePath": source, "destinationScope": "global", "mode": "link" }),
    )
    .unwrap();

    let edited = format!("{BODY}edited");
    fs::write(source.join("SKILL.md"), &edited).unwrap();
    let linked = base.join("data/home/.agents/skills/x");
    assert_eq!(fs::read_to_string(linked.join("SKILL.md")).unwrap(), edited);
}

#[test]
fn a_batch_imports_every_skill_or_none() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path());
    let home = dir.path().join("data/home");
    for folder in [
        ".claude/skills/one",
        ".claude/skills/two",
        ".codex/skills/one",
    ] {
        let name = folder.rsplit('/').next().unwrap();
        skill(
            &home.join(folder),
            &BODY.replace("name: x", &format!("name: {name}")),
        );
    }
    let existing = home.join(".agents/skills/two");
    skill(&existing, "kept");
    let item = |source: &str| json!({ "sourcePath": home.join(source), "replace": false });
    let import = |items: Vec<Value>| service.dispatch("importSkills", &json!({ "skills": items }));

    import(vec![item(".claude/skills/one"), item(".claude/skills/two")]).unwrap_err();
    assert!(!home.join(".agents/skills/one").exists());

    let mut twice = [item(".claude/skills/one"), item(".codex/skills/one")];
    twice
        .iter_mut()
        .for_each(|item| item["replace"] = json!(true));
    let error = import(twice.to_vec()).unwrap_err();
    assert!(error.contains("More than one selected skill"), "{error}");
    assert!(!home.join(".agents/skills/one").exists());
    assert_eq!(
        fs::read_to_string(existing.join("SKILL.md")).unwrap(),
        "kept"
    );
    let left: Vec<_> = fs::read_dir(home.join(".agents/skills"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(left, ["two"]);
}
