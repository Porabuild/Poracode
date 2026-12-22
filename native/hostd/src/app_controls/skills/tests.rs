#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;

use super::*;
use crate::app_controls::tests::test_mcp_with_supervisor;
use crate::native_supervisor::skills_plugins::MAX_SKILL_FILE_BYTES;

fn call(mcp: &AppControlsMcpServer, name: &str, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(name, &args, &McpThreadIdentity::default())
}

#[test]
fn a_skill_is_imported_read_disabled_and_removed() {
    let (dir, mcp, _native) = test_mcp_with_supervisor();
    let source = dir.path().join("home/.claude/skills/greet");
    fs::create_dir_all(&source).unwrap();
    let body = "---\nname: greet\ndescription: Greets people.\n---\nSay hello.\n";
    fs::write(source.join("SKILL.md"), body).unwrap();
    call(
        &mcp,
        "import_skill",
        json!({ "sourcePath": source.to_string_lossy(), "destinationScope": "global",
            "mode": "copy" }),
    )
    .unwrap();
    // The provider's own folder is listed too.
    let managed = |mcp: &AppControlsMcpServer| {
        let listed = call(mcp, "list_skills", json!({ "query": "greets" })).unwrap();
        listed["global"]
            .as_array()
            .unwrap()
            .iter()
            .find(|skill| skill["origin"] == "managed")
            .cloned()
    };
    let skill = managed(&mcp).unwrap();
    let id = skill["id"].clone();
    let path = skill["absolutePath"].clone();
    assert!(Path::new(path.as_str().unwrap()).starts_with(dir.path()));
    let read = call(&mcp, "read_skill", json!({ "skillId": id })).unwrap();
    assert_eq!(read["content"], body);

    let folder = path.as_str().unwrap();
    fs::write(
        Path::new(folder).join("SKILL.md"),
        format!("{body}{}", "x".repeat(MAX_SKILL_FILE_BYTES as usize)),
    )
    .unwrap();
    assert!(call(&mcp, "read_skill", json!({ "skillId": id })).is_err());
    let oversized = read_skill_file(folder, "greet").unwrap_err();
    assert!(oversized.contains("too large"), "{oversized}");

    call(
        &mcp,
        "set_skill_enabled",
        json!({ "absolutePath": path, "enabled": false }),
    )
    .unwrap();
    let disabled = managed(&mcp).unwrap();
    assert_eq!(disabled["enabled"], false);
    let disabled_id = disabled["id"].clone();
    let refused = call(&mcp, "read_skill", json!({ "skillId": disabled_id })).unwrap_err();
    assert!(refused.contains("disabled"), "{refused}");
    call(&mcp, "remove_skill", json!({ "skillId": disabled_id })).unwrap();
    assert_eq!(managed(&mcp), None);
    assert!(source.join("SKILL.md").is_file());
}

#[test]
fn skill_changes_refuse_unknown_targets() {
    let (_dir, mcp, _native) = test_mcp_with_supervisor();
    for (name, args) in [
        ("remove_skill", json!({ "skillId": "missing" })),
        (
            "remove_skill",
            json!({ "skillId": "x", "projectId": HOME_PROJECT_ID }),
        ),
        ("read_skill", json!({ "skillId": "missing" })),
        (
            "install_marketplace_skill",
            json!({ "marketplace": "skills-sh", "marketplaceSkillId": "a",
                "destinationScope": "project" }),
        ),
        (
            "install_marketplace_skill",
            json!({ "marketplace": "other", "marketplaceSkillId": "a",
                "destinationScope": "global" }),
        ),
        (
            "import_skill",
            json!({ "sourcePath": "x", "destinationScope": "global" }),
        ),
        (
            "list_skill_marketplace",
            json!({ "marketplace": "skills-sh", "limit": 101 }),
        ),
    ] {
        assert!(call(&mcp, name, args.clone()).is_err(), "{name} {args}");
    }
}
