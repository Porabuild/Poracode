#![allow(clippy::unwrap_used, clippy::expect_used)]

use super::*;
use crate::app_controls::tests::test_mcp_with_supervisor;

fn call(mcp: &AppControlsMcpServer, name: &str, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(name, &args, &McpThreadIdentity::default())
}

#[test]
fn a_skill_is_imported_read_disabled_and_removed() {
    let (dir, mcp, _native) = test_mcp_with_supervisor();
    let source = dir.path().join("elsewhere").join("greet");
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
    let listed = call(&mcp, "list_skills", json!({ "query": "greets" })).unwrap();
    assert_eq!(listed["count"], 1, "{listed}");
    let skill = listed["global"][0].clone();
    let id = skill["id"].clone();
    let path = skill["absolutePath"].clone();
    assert!(Path::new(path.as_str().unwrap()).starts_with(dir.path()));
    let read = call(&mcp, "read_skill", json!({ "skillId": id })).unwrap();
    assert_eq!(read["content"], body);

    let folder = path.as_str().unwrap();
    fs::write(
        Path::new(folder).join("SKILL.md"),
        format!("{body}{}", "x".repeat(MAX_READ_SKILL_BYTES as usize)),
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
    let disabled = call(&mcp, "list_skills", json!({ "query": "greets" })).unwrap();
    assert_eq!(disabled["global"][0]["enabled"], false);
    let disabled_id = disabled["global"][0]["id"].clone();
    let refused = call(&mcp, "read_skill", json!({ "skillId": disabled_id })).unwrap_err();
    assert!(refused.contains("disabled"), "{refused}");
    call(&mcp, "remove_skill", json!({ "skillId": disabled_id })).unwrap();
    let after = call(&mcp, "list_skills", json!({ "query": "greets" })).unwrap();
    assert_eq!(after["count"], 0);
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
