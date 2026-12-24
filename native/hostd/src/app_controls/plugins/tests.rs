#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::Path;

use super::*;
use crate::app_controls::tests::test_mcp_with_supervisor;

fn call(mcp: &AppControlsMcpServer, name: &str, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(name, &args, &McpThreadIdentity::default())
}

fn write_package(root: &Path) {
    let package = root.join("plugins").join("sample");
    fs::create_dir_all(package.join("skills").join("greet")).unwrap();
    fs::write(
        package.join("plugin.json"),
        r#"{"name":"sample","version":"1.2.0","description":"Sample package"}"#,
    )
    .unwrap();
    fs::write(
        package.join("skills").join("greet").join("SKILL.md"),
        "---\nname: greet\ndescription: Greets.\n---\nBody\n",
    )
    .unwrap();
    fs::write(
        package.join("mcp.json"),
        r#"{"mcpServers":{"remote":{"type":"http","url":"https://example.test/",
            "headers":{"X-Key":"package-secret"}}}}"#,
    )
    .unwrap();
}

#[test]
fn a_plugin_is_listed_without_secrets_and_switched_by_contribution() {
    let (dir, mcp, _native) = test_mcp_with_supervisor();
    write_package(dir.path());
    let find = |reply: &Value| {
        reply["plugins"]
            .as_array()
            .unwrap()
            .iter()
            .find(|plugin| plugin["name"] == "sample")
            .cloned()
            .unwrap()
    };
    let listed = call(&mcp, "list_plugins", json!({ "query": "sample package" })).unwrap();
    assert!(!listed.to_string().contains("package-secret"), "{listed}");
    let plugin = find(&listed);
    assert_eq!(plugin["installed"], false);
    assert_eq!(plugin["skills"], json!(["greet"]));
    assert_eq!(plugin["mcpServers"][0]["headerNames"], json!(["X-Key"]));

    let skill_off = json!({ "pluginName": "sample", "target": "skill",
        "contributionId": "greet", "enabled": false });
    let refused = call(&mcp, "configure_plugin", skill_off.clone()).unwrap_err();
    assert!(refused.contains("Activate the plugin"), "{refused}");
    call(
        &mcp,
        "configure_plugin",
        json!({ "pluginName": "sample", "enabled": true }),
    )
    .unwrap();
    let switched = call(&mcp, "configure_plugin", skill_off).unwrap();
    assert_eq!(switched["plugin"]["enabled"], true);
    assert_eq!(switched["plugin"]["disabledSkills"], json!(["greet"]));
    assert_eq!(
        mcp.installed_plugins().unwrap()["sample"]["version"],
        "1.2.0"
    );
    for args in [
        json!({ "pluginName": "missing", "enabled": true }),
        json!({ "pluginName": "sample", "enabled": true, "contributionId": "greet" }),
        json!({ "pluginName": "sample", "enabled": true, "target": "mcp-server",
            "contributionId": "nope" }),
        json!({ "pluginName": "sample", "enabled": true, "privacy": {} }),
    ] {
        assert!(
            call(&mcp, "configure_plugin", args.clone()).is_err(),
            "{args}"
        );
    }
}

#[test]
fn a_reviewed_package_installs_from_a_local_catalog_and_uninstalls() {
    let (dir, mcp, _native) = test_mcp_with_supervisor();
    let catalog = dir.path().join("catalog");
    write_package(&catalog);
    fs::create_dir_all(catalog.join(".agents").join("plugins")).unwrap();
    fs::write(
        catalog
            .join(".agents")
            .join("plugins")
            .join("marketplace.json"),
        r#"{"name":"Local","plugins":[{"name":"sample","source":"./plugins/sample",
            "description":"Sample package"}]}"#,
    )
    .unwrap();
    for args in [
        json!({ "action": "add", "repository": "http://example.test/repo" }),
        json!({ "action": "add", "repository": "https://user:pass@example.test/repo" }),
        json!({ "action": "add", "localPath": "relative" }),
        json!({ "action": "remove" }),
    ] {
        assert!(
            call(&mcp, "manage_plugin_catalog", args.clone()).is_err(),
            "{args}"
        );
    }
    let added = call(
        &mcp,
        "manage_plugin_catalog",
        json!({ "action": "add", "localPath": catalog.to_string_lossy() }),
    )
    .unwrap();
    let catalog_id = added["catalogs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|catalog| catalog["name"] == "Local")
        .unwrap()["id"]
        .clone();
    let browsed = call(&mcp, "list_plugin_catalogs", json!({ "query": "sample" })).unwrap();
    assert_eq!(browsed["entries"][0]["entryName"], "sample");
    let package = json!({ "catalogId": catalog_id, "entryName": "sample" });
    let inspected = call(&mcp, "inspect_plugin_package", package.clone()).unwrap();
    let mut install = package;
    install["reviewDigest"] = json!("0".repeat(64));
    assert!(call(&mcp, "install_plugin", install.clone()).is_err());
    install["reviewDigest"] = inspected["package"]["reviewDigest"].clone();
    let installed = call(&mcp, "install_plugin", install).unwrap();
    assert_eq!(installed["settingsSaved"], true);
    assert!(!installed.to_string().contains("package-secret"));
    assert!(mcp.installed_plugins().unwrap().contains_key("sample"));
    let removed = call(
        &mcp,
        "remove_plugin_package",
        json!({ "pluginName": "sample" }),
    )
    .unwrap();
    assert_eq!(removed["settingsSaved"], true);
    assert!(!mcp.installed_plugins().unwrap().contains_key("sample"));
    assert!(!dir.path().join("plugins").join("sample").exists());
}
