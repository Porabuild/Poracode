use super::*;
use base64::Engine as _;

#[test]
fn bundled_always_on_plugins_use_manifest_identity_without_install_state() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("plugins");
    let plugin = root.join("different-folder");
    fs::create_dir_all(&plugin).expect("plugin");
    fs::write(
        plugin.join("plugin.json"),
        json!({
            "name": "demo",
            "extensions": {"com.poracode.client": {"alwaysEnabled": true}}
        })
        .to_string(),
    )
    .expect("manifest");
    fs::write(
        plugin.join("mcp.json"),
        json!({
            "mcpServers": {"docs": {"type": "streamable-http", "url": "https://example.test/mcp"}}
        })
        .to_string(),
    )
    .expect("mcp");
    let roots = [(root.clone(), "bundled")];
    let selected = collect_trusted_plugin_mcp(
        &roots,
        None,
        &json!({}),
        &json!({"demo": false}),
        "linux",
        "posix",
    );
    assert_eq!(selected.len(), 1);
    assert_eq!(selected[0].name, "demo.docs");
    let user_roots = [(root, "user")];
    assert!(
        collect_trusted_plugin_mcp(
            &user_roots,
            None,
            &json!({}),
            &json!({"demo": true}),
            "linux",
            "posix"
        )
        .is_empty()
    );
    assert_eq!(
        collect_trusted_plugin_mcp(
            &user_roots,
            None,
            &json!({"installedPlugins": {"demo": {"enabled": true}}}),
            &json!({}),
            "linux",
            "posix"
        )
        .len(),
        1
    );
}

#[test]
fn catalog_install_preserves_unowned_and_modified_plugins() {
    let temp = tempfile::tempdir().expect("tempdir");
    let service = SkillsPluginsService::new(temp.path().to_owned(), Arc::new(EventBus::new()));
    let source = temp.path().join("source");
    fs::create_dir(&source).expect("source");
    fs::write(source.join("plugin.json"), r#"{"name":"demo"}"#).expect("manifest");
    let digest = compute_package_digest(&source).expect("digest");
    let receipt = json!({"formatVersion":1,"pluginName":"demo","digest":digest});
    let target = service.user_plugins_dir().join("demo");
    fs::create_dir(&target).expect("local plugin");
    fs::write(target.join("local"), "keep").expect("local file");
    assert!(
        service
            .replace_catalog_plugin("demo", &source, &digest, &receipt, false)
            .is_err()
    );
    assert!(
        service
            .replace_catalog_plugin("demo", &source, &digest, &receipt, true)
            .is_err()
    );
    assert!(service.owned_catalog_plugin("demo").is_err());
    assert_eq!(
        fs::read_to_string(target.join("local")).expect("local file"),
        "keep"
    );
    fs::remove_dir_all(&target).expect("remove fixture");
    service
        .replace_catalog_plugin("demo", &source, &digest, &receipt, false)
        .expect("install");
    assert!(service.owned_catalog_plugin("demo").is_ok());
    fs::create_dir(target.join(".git")).expect("local git");
    assert!(service.owned_catalog_plugin("demo").is_err());
    assert!(
        service
            .replace_catalog_plugin("demo", &source, &digest, &receipt, true)
            .is_err()
    );
    fs::remove_dir(target.join(".git")).expect("remove fixture");
    fs::create_dir(target.join("nested")).expect("nested");
    fs::write(target.join("nested").join(RECEIPT_FILE), "local receipt").expect("nested receipt");
    assert!(service.owned_catalog_plugin("demo").is_err());
    fs::remove_dir_all(target.join("nested")).expect("remove fixture");
    fs::write(target.join("local"), "changed").expect("local edit");
    assert!(service.owned_catalog_plugin("demo").is_err());
    assert!(
        service
            .replace_catalog_plugin("demo", &source, &digest, &receipt, true)
            .is_err()
    );
    assert_eq!(
        fs::read_to_string(target.join("local")).expect("local file"),
        "changed"
    );
}

#[test]
fn catalog_recovery_restores_only_verified_backup() {
    let temp = tempfile::tempdir().expect("tempdir");
    let service = SkillsPluginsService::new(temp.path().to_owned(), Arc::new(EventBus::new()));
    let source = temp.path().join("source");
    fs::create_dir(&source).expect("source");
    fs::write(source.join("plugin.json"), r#"{"name":"demo"}"#).expect("manifest");
    let old_digest = compute_package_digest(&source).expect("digest");
    let receipt = json!({"formatVersion":1,"pluginName":"demo","digest":old_digest});
    service
        .replace_catalog_plugin("demo", &source, &old_digest, &receipt, false)
        .expect("install");
    let root = service.user_plugins_dir();
    let id = Uuid::new_v4();
    let staging = format!(".install-{id}");
    let backup = format!(".previous-{id}");
    fs::create_dir(root.join(&staging)).expect("stage");
    fs::write(
        root.join(&staging).join("plugin.json"),
        r#"{"name":"demo","version":"2"}"#,
    )
    .expect("manifest");
    let digest = compute_package_digest(&root.join(&staging)).expect("digest");
    fs::write(
        root.join(&staging).join(RECEIPT_FILE),
        json!({"formatVersion":1,"pluginName":"demo","digest":digest}).to_string(),
    )
    .expect("receipt");
    write_plugin_journal(
        &service.plugin_replacement_path(),
        &json!({
            "version":1,"pluginName":"demo","staging":staging,"backup":backup,
            "digest":digest,"previousDigest":old_digest,
        }),
    )
    .expect("journal");
    fs::rename(root.join("demo"), root.join(&backup)).expect("backup");
    fs::write(root.join(&backup).join("modified"), "keep").expect("edit backup");
    assert!(service.recover_plugin_replacement().is_err());
    assert!(root.join(&backup).exists());
    assert!(root.join(&staging).exists());
    fs::remove_file(root.join(&backup).join("modified")).expect("restore fixture");
    service.recover_plugin_replacement().expect("recover");
    assert!(service.owned_catalog_plugin("demo").is_ok());
    assert!(!root.join(&staging).exists());
    assert!(!root.join(&backup).exists());
    assert!(!service.plugin_replacement_path().exists());
}

#[test]
fn trusted_plugin_mcp_uses_installed_names_and_scoped_settings() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("plugins");
    let plugin = root.join("demo");
    fs::create_dir_all(&plugin).expect("plugin directory");
    fs::write(
        plugin.join("plugin.json"),
        json!({
            "name": "demo",
            "extensions": { "com.poracode.client": {
                "platforms": ["win32"], "projectKinds": ["windows"]
            }}
        })
        .to_string(),
    )
    .expect("manifest");
    fs::write(
        plugin.join("mcp.json"),
        json!({
            "mcpServers": {
                "docs": {"type": "streamable-http", "url": "https://example.test/mcp"},
                "other": {"type": "stdio", "command": "node"}
            }
        })
        .to_string(),
    )
    .expect("mcp");
    let roots = [(root, "user")];
    let settings = json!({"installedPlugins": {"demo": {
        "enabled": true, "disabledMcpServerNames": ["other"]
    }}});
    let selected = collect_trusted_plugin_mcp(
        &roots,
        Some(dir.path()),
        &settings,
        &json!({}),
        "win32",
        "windows",
    );
    assert_eq!(selected.len(), 1);
    assert_eq!(selected[0].name, "demo.docs");
    assert_eq!(selected[0].plugin_name, "demo");
    assert_eq!(selected[0].root, plugin.canonicalize().expect("canonical"));
    assert!(
        collect_trusted_plugin_mcp(
            &roots,
            None,
            &json!({}),
            &json!({"demo": true}),
            "win32",
            "windows"
        )
        .is_empty()
    );
    assert!(
        collect_trusted_plugin_mcp(
            &roots,
            None,
            &settings,
            &json!({"demo": false}),
            "win32",
            "windows"
        )
        .is_empty()
    );
    assert!(
        collect_trusted_plugin_mcp(
            &roots,
            Some(dir.path()),
            &settings,
            &json!({}),
            "linux",
            "windows"
        )
        .is_empty()
    );
    assert!(
        collect_trusted_plugin_mcp(
            &roots,
            Some(dir.path()),
            &settings,
            &json!({}),
            "win32",
            "posix"
        )
        .is_empty()
    );
    assert!(
        collect_trusted_plugin_mcp(
            &roots,
            None,
            &json!({"installedPlugins": {"demo": {"enabled": "true"}}}),
            &json!({"demo": true}),
            "win32",
            "windows"
        )
        .is_empty()
    );
    fs::write(
        plugin.join(RECEIPT_FILE),
        json!({"formatVersion": 1, "pluginName": "other"}).to_string(),
    )
    .expect("receipt");
    assert!(
        collect_trusted_plugin_mcp(&roots, None, &settings, &json!({}), "win32", "windows")
            .is_empty()
    );
}

#[cfg(unix)]
#[test]
fn trusted_plugin_mcp_rejects_escaping_roots_and_files() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("plugins");
    let outside = dir.path().join("outside");
    fs::create_dir_all(&root).expect("plugins");
    fs::create_dir_all(&outside).expect("outside");
    fs::write(outside.join("plugin.json"), r#"{"name":"demo"}"#).expect("manifest");
    fs::write(
        outside.join("mcp.json"),
        r#"{"mcpServers":{"docs":{"command":"node"}}}"#,
    )
    .expect("mcp");
    symlink(&outside, root.join("demo")).expect("link root");
    let roots = [(root.clone(), "user")];
    let settings = json!({"installedPlugins": {"demo": {"enabled": true}}});
    assert!(
        collect_trusted_plugin_mcp(&roots, None, &settings, &json!({}), "linux", "posix")
            .is_empty()
    );
    fs::remove_file(root.join("demo")).expect("unlink");
    fs::create_dir(root.join("demo")).expect("plugin");
    fs::write(root.join("demo/plugin.json"), r#"{"name":"demo"}"#).expect("manifest");
    symlink(outside.join("mcp.json"), root.join("demo/mcp.json")).expect("link mcp");
    assert!(
        collect_trusted_plugin_mcp(&roots, None, &settings, &json!({}), "linux", "posix")
            .is_empty()
    );
}

#[test]
fn catalog_git_sources_reject_unsafe_urls_before_running_git() {
    let dir = tempfile::tempdir().expect("tempdir");
    let snapshot = dir.path().join("snapshot");
    for url in [
        "--upload-pack=unsafe",
        "file:///tmp/catalog",
        "http://example.test/catalog",
        "https://user@example.test/catalog",
        "https://example.test/catalog?token=value",
        "https://example.test/catalog#fragment",
    ] {
        assert!(load_catalog_source(&json!({"type":"git","url":url}), &snapshot).is_err());
        assert!(!snapshot.exists());
    }
}

#[test]
fn catalog_snapshots_are_confined_to_their_managed_identity() {
    let dir = tempfile::tempdir().expect("tempdir");
    let service = SkillsPluginsService::new(dir.path().join("poracode"), Arc::new(EventBus::new()));
    let id = Uuid::new_v4().to_string();
    let root = service.base_dir.join("plugin-catalogs").join(&id);
    let foreign = dir.path().join("foreign");
    fs::create_dir_all(&root).expect("managed root");
    fs::create_dir_all(&foreign).expect("foreign root");
    assert_eq!(
        service.managed_catalog_root(&id, "").expect("managed root"),
        root
    );
    assert!(
        service
            .managed_catalog_root(&id, foreign.to_str().expect("path"))
            .is_err()
    );
    assert!(service.managed_catalog_root("../foreign", "").is_err());
    #[cfg(unix)]
    {
        fs::remove_dir(&root).expect("empty managed root");
        std::os::unix::fs::symlink(&foreign, &root).expect("link");
        assert!(service.managed_catalog_root(&id, "").is_err());
        assert!(foreign.is_dir());
    }
}

#[test]
fn scans_toggles_disabled_and_deletes_skills() {
    let dir = tempfile::tempdir().expect("tempdir");
    let base_dir = dir.path().join("poracode");
    let skills_root = base_dir.join("skills");
    let skill_dir = skills_root.join("my-skill");
    fs::create_dir_all(&skill_dir).unwrap();
    fs::write(
        skill_dir.join("SKILL.md"),
        "---\r\nname: my-skill\r\ndescription: A helpful skill\r\n---\r\nBody\r\n",
    )
    .unwrap();

    let svc = SkillsPluginsService::new(base_dir.clone(), Arc::new(EventBus::new()));
    let scan1 = svc.dispatch("scanSkills", &json!({})).expect("scanSkills");
    let skills1 = scan1["skills"].as_array().unwrap();
    let found = skills1
        .iter()
        .find(|s| s["name"] == "my-skill")
        .expect("my-skill found");
    assert_eq!(found["enabled"], true);
    assert_eq!(found["valid"], true);
    assert_eq!(found["mutable"], true);

    // Disable moves it beside the skill folder
    let abs = found["absolutePath"].as_str().unwrap().to_owned();
    svc.dispatch(
        "setSkillEnabled",
        &json!({ "absolutePath": abs, "enabled": false }),
    )
    .expect("disable skill");
    assert!(!skill_dir.exists());
    assert!(
        skills_root
            .with_file_name("skills.poracode-disabled")
            .join("my-skill/SKILL.md")
            .is_file()
    );

    let scan2 = svc.dispatch("scanSkills", &json!({})).expect("scan2");
    let found2 = scan2["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == "my-skill")
        .expect("disabled skill still scanned");
    assert_eq!(found2["enabled"], false);
    assert!(
        !scan2["effectiveSkillIds"]
            .as_array()
            .unwrap()
            .iter()
            .any(|id| id == &found2["id"])
    );

    // Re-enable moves it back
    let disabled_abs = found2["absolutePath"].as_str().unwrap().to_owned();
    svc.dispatch(
        "setSkillEnabled",
        &json!({ "absolutePath": disabled_abs, "enabled": true }),
    )
    .expect("enable skill");
    assert!(skill_dir.join("SKILL.md").is_file());

    // Delete removes it cleanly
    svc.dispatch(
        "deleteSkill",
        &json!({ "absolutePath": skill_dir.to_string_lossy() }),
    )
    .expect("delete skill");
    assert!(!skill_dir.exists());
}

#[test]
fn lists_plugins_from_user_and_project_directories() {
    let dir = tempfile::tempdir().expect("tempdir");
    let base_dir = dir.path().join("poracode");
    let user_plugin = base_dir.join("plugins/demo-plugin");
    fs::create_dir_all(user_plugin.join("skills/helper")).unwrap();
    fs::write(
        user_plugin.join("plugin.json"),
        r#"{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"demo-plugin","version":"1.0.0"}"#,
    )
    .unwrap();
    fs::write(
        user_plugin.join("skills/helper/SKILL.md"),
        "---\r\nname: helper\r\ndescription: Demo helper\r\n---\r\n",
    )
    .unwrap();
    fs::write(
        user_plugin.join("mcp.json"),
        r#"{"mcpServers":{"srv":{"command":"node","args":["index.js"]}}}"#,
    )
    .unwrap();

    let proj_dir = dir.path().join("project");
    let proj_plugin = proj_dir.join(".poracode/plugins/proj-plugin");
    fs::create_dir_all(&proj_plugin).unwrap();
    fs::write(
        proj_plugin.join("plugin.json"),
        r#"{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"proj-plugin"}"#,
    )
    .unwrap();

    let svc = SkillsPluginsService::new(base_dir.clone(), Arc::new(EventBus::new()));
    let res = svc
        .dispatch(
            "listPlugins",
            &json!({
                "projectLocation": {
                    "kind": "posix",
                    "path": proj_dir.to_string_lossy()
                }
            }),
        )
        .expect("listPlugins");
    let plugins = res["plugins"].as_array().unwrap();
    let non_bundled: Vec<&Value> = plugins
        .iter()
        .filter(|p| p["source"] != "bundled")
        .collect();
    assert_eq!(non_bundled.len(), 2);
    let demo = non_bundled
        .iter()
        .find(|p| p["name"] == "demo-plugin")
        .unwrap();
    assert_eq!(demo["source"], "user");
    assert_eq!(demo["skills"][0]["folder"], "helper");
    assert_eq!(demo["mcpServers"][0]["name"], "srv");

    let proj = non_bundled
        .iter()
        .find(|p| p["name"] == "proj-plugin")
        .unwrap();
    assert_eq!(proj["source"], "project");
}

#[test]
fn loads_bundled_browser_plugin_with_built_in_mcp_server_ids() {
    let resources_plugins = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../resources/plugins");
    assert!(
        resources_plugins.is_dir(),
        "expected resources/plugins at {}",
        resources_plugins.display()
    );

    let mut plugins = Vec::new();
    scan_plugins_root(&resources_plugins, "bundled", &mut plugins);
    let browser = plugins
        .iter()
        .find(|p| p["name"] == "browser-tools")
        .expect("browser-tools bundled plugin loaded");
    assert_eq!(browser["source"], "bundled");
    assert_eq!(
        browser["poracode"]["builtInMcpServerIds"],
        json!(["browser"])
    );

    // Only the packaged host layout or an explicit absolute path is trusted.
    let tmp = tempfile::tempdir().expect("tempdir");
    let plain = |path: &Path| {
        crate::native_supervisor::git_workspace::strip_windows_verbatim(
            &path.canonicalize().expect("plugins"),
        )
    };
    let staged_root = tmp.path().join("resources");
    let staged_plugins = staged_root.join("plugins");
    let staged_exe = staged_root.join("hostd/darwin-universal/poracode-hostd");
    fs::create_dir_all(&staged_plugins).unwrap();
    fs::create_dir_all(staged_exe.parent().unwrap()).unwrap();
    assert_eq!(
        trusted_bundled_dir(Some(&staged_exe), None, "plugins"),
        Some(plain(&staged_plugins))
    );
    let bundle = tmp.path().join("Poracode.app/Contents/Resources");
    let bundle_plugins = bundle.join("plugins");
    let bundle_exe = bundle.join("hostd/darwin-universal/poracode-hostd");
    fs::create_dir_all(&bundle_plugins).unwrap();
    assert_eq!(
        trusted_bundled_dir(Some(&bundle_exe), None, "plugins"),
        cfg!(target_os = "macos").then(|| plain(&bundle_plugins))
    );

    let bin_exe = staged_root.join("bin/poracode-hostd");
    fs::create_dir_all(bin_exe.parent().unwrap()).unwrap();
    assert_eq!(trusted_bundled_dir(Some(&bin_exe), None, "plugins"), None);
    assert_eq!(
        trusted_bundled_dir(None, Some(&staged_plugins), "plugins"),
        Some(plain(&staged_plugins))
    );

    let cwd_root = tmp.path().join("cwd-repo");
    let cwd_plugins = cwd_root.join("resources/plugins");
    fs::create_dir_all(&cwd_plugins).unwrap();
    assert_eq!(
        trusted_bundled_dir(Some(&cwd_root.join("bin/poracode-hostd")), None, "plugins"),
        None
    );
    assert_eq!(
        trusted_bundled_dir(None, Some(Path::new("resources/plugins")), "plugins"),
        None
    );

    let base_dir = tmp.path().join("poracode");
    let mut svc = SkillsPluginsService::new(base_dir, Arc::new(EventBus::new()));
    svc.configured_plugins_dir = Some(resources_plugins);
    let res = svc
        .dispatch("listPlugins", &json!({}))
        .expect("listPlugins");
    let listed = res["plugins"].as_array().unwrap();
    let listed_browser = listed
        .iter()
        .find(|p| p["name"] == "browser-tools")
        .expect("browser-tools returned by listPlugins");
    assert_eq!(listed_browser["source"], "bundled");
    assert_eq!(
        listed_browser["poracode"]["builtInMcpServerIds"],
        json!(["browser"])
    );
}

#[test]
fn scan_skills_returns_exact_invocation_for_each_provider() {
    let dir = tempfile::tempdir().expect("tempdir");
    let base_dir = dir.path().join("poracode");
    let proj_dir = dir.path().join("project");
    let skill_dir = proj_dir.join(".agents/skills/smoke-review");
    fs::create_dir_all(&skill_dir).unwrap();
    fs::write(
        skill_dir.join("SKILL.md"),
        "---\r\nname: smoke-review\r\ndescription: Deterministic managed smoke skill\r\n---\r\n\r\n# Smoke review\r\n",
    )
    .unwrap();

    let svc = SkillsPluginsService::new(base_dir, Arc::new(EventBus::new()));
    let expected = [
        ("claude", "slash"),
        ("codex", "dollar"),
        ("gemini", "prompt"),
        ("opencode", "prompt"),
        ("copilot", "slash"),
        ("commandcode", "slash"),
        ("grok", "slash"),
        ("antigravity", "prompt"),
        ("pi", "skill"),
        ("devin", "slash"),
    ];

    for (agent_kind, invocation) in expected {
        let res = svc
            .dispatch(
                "scanSkills",
                &json!({
                    "projectLocation": {
                        "kind": "posix",
                        "path": proj_dir.to_string_lossy()
                    },
                    "agentKind": agent_kind,
                }),
            )
            .expect("scanSkills");
        assert_eq!(
            res["invocation"].as_str(),
            Some(invocation),
            "unexpected invocation for {agent_kind}"
        );
        let effective = res["effectiveSkillIds"].as_array().unwrap();
        assert!(
            res["skills"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["name"] == "smoke-review" && effective.contains(&s["id"])),
            "{agent_kind} did not include smoke-review in effectiveSkillIds"
        );
    }

    let default_scan = svc
        .dispatch("scanSkills", &json!({}))
        .expect("default scan");
    assert_eq!(default_scan["invocation"], "slash");
}

#[test]
fn skills_manager_smoke_sequence_round_trips() {
    let dir = tempfile::tempdir().expect("tempdir");
    let base_dir = dir.path().join("poracode");
    let proj_dir = dir.path().join("project");
    let managed_skill_dir = proj_dir.join(".agents/skills/smoke-review");
    let external_skill_dir = proj_dir.join(".claude/skills/smoke-external");
    fs::create_dir_all(&managed_skill_dir).unwrap();
    fs::create_dir_all(&external_skill_dir).unwrap();
    fs::write(
        managed_skill_dir.join("SKILL.md"),
        "---\r\nname: smoke-review\r\ndescription: Deterministic managed smoke skill\r\n---\r\n\r\n# Smoke review\r\n",
    )
    .unwrap();
    fs::write(
        external_skill_dir.join("SKILL.md"),
        "---\r\nname: smoke-external\r\ndescription: Deterministic external smoke skill\r\n---\r\n\r\n# Smoke external\r\n",
    )
    .unwrap();

    let project_loc = json!({
        "kind": "posix",
        "path": proj_dir.to_string_lossy(),
    });
    let svc = SkillsPluginsService::new(base_dir, Arc::new(EventBus::new()));

    let initial = svc
        .dispatch("scanSkills", &json!({ "projectLocation": project_loc }))
        .expect("initial scanSkills");
    let initial_skills = initial["skills"].as_array().unwrap();
    let managed = initial_skills
        .iter()
        .find(|s| {
            s["name"] == "smoke-review" && s["scope"] == "project" && s["origin"] == "managed"
        })
        .expect("managed smoke-review discovered");
    let external = initial_skills
        .iter()
        .find(|s| {
            s["name"] == "smoke-external" && s["scope"] == "project" && s["origin"] == "external"
        })
        .expect("external smoke-external discovered");
    assert_eq!(managed["enabled"], true);
    assert_eq!(external["importState"], "available");

    // Disable and re-enable managed skill
    svc.dispatch(
        "setSkillEnabled",
        &json!({
            "absolutePath": managed["absolutePath"],
            "enabled": false,
            "projectLocation": project_loc,
        }),
    )
    .expect("disable managed skill");
    let disabled_scan = svc
        .dispatch("scanSkills", &json!({ "projectLocation": project_loc }))
        .expect("disabled scanSkills");
    let disabled_managed = disabled_scan["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == "smoke-review" && s["origin"] == "managed")
        .expect("disabled managed skill scanned");
    assert_eq!(disabled_managed["enabled"], false);

    svc.dispatch(
        "setSkillEnabled",
        &json!({
            "absolutePath": disabled_managed["absolutePath"],
            "enabled": true,
            "projectLocation": project_loc,
        }),
    )
    .expect("re-enable managed skill");

    // Import external skill via copy into .agents/skills/smoke-external
    let imported = svc
        .dispatch(
            "importSkills",
            &json!({
                "skills": [{
                    "sourcePath": external["absolutePath"],
                    "destinationScope": "project",
                    "mode": "copy",
                    "replace": false,
                    "projectLocation": project_loc,
                }]
            }),
        )
        .expect("importSkills");
    let imported_paths = imported["imported"].as_array().unwrap();
    assert_eq!(imported_paths.len(), 1);
    let imported_dest = imported_paths[0].as_str().unwrap().to_owned();
    assert_eq!(
        PathBuf::from(&imported_dest),
        proj_dir.join(".agents/skills/smoke-external")
    );

    // External skill now reports already-imported and enabled
    let imported_scan = svc
        .dispatch("scanSkills", &json!({ "projectLocation": project_loc }))
        .expect("post-import scanSkills");
    let imported_external = imported_scan["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| {
            s["name"] == "smoke-external" && s["scope"] == "project" && s["origin"] == "external"
        })
        .expect("external skill still present");
    assert_eq!(imported_external["enabled"], true);
    assert_eq!(imported_external["importState"], "already-imported");

    // Switching it off takes it out of the folder its provider reads.
    let toggle = |path: &Value, enabled: bool| {
        svc.dispatch(
            "setSkillEnabled",
            &json!({ "absolutePath": path, "enabled": enabled, "projectLocation": project_loc }),
        )
        .expect("external skill toggle");
    };
    assert_eq!(imported_external["mutable"], true);
    toggle(&imported_external["absolutePath"], false);
    assert!(!external_skill_dir.exists());
    let off = svc
        .dispatch("scanSkills", &json!({ "projectLocation": project_loc }))
        .expect("scan with an external skill off")["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == "smoke-external" && s["origin"] == "external")
        .cloned()
        .expect("disabled external skill listed");
    assert_eq!(off["enabled"], false);
    toggle(&off["absolutePath"], true);
    assert!(external_skill_dir.join("SKILL.md").is_file());

    // A state an earlier version saved instead of moving the skill is cleared.
    let saved = BTreeSet::from([imported_external["absolutePath"]
        .as_str()
        .unwrap()
        .to_owned()]);
    svc.write_disabled_skill_paths(&saved).expect("saved state");
    toggle(&imported_external["absolutePath"], true);
    assert!(svc.read_disabled_skill_paths().is_empty());

    // Modify managed copy to verify conflict detection
    fs::write(
        Path::new(&imported_dest).join("SKILL.md"),
        "---\r\nname: smoke-external\r\ndescription: Modified managed copy\r\n---\r\n",
    )
    .unwrap();
    let conflict_scan = svc
        .dispatch("scanSkills", &json!({ "projectLocation": project_loc }))
        .expect("conflict scanSkills");
    let conflict_ext = conflict_scan["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| {
            s["name"] == "smoke-external" && s["scope"] == "project" && s["origin"] == "external"
        })
        .expect("conflict external skill scanned");
    assert_eq!(conflict_ext["importState"], "conflict");

    // Delete imported managed copy without breaking external skill
    svc.dispatch(
        "deleteSkill",
        &json!({
            "absolutePath": imported_dest,
            "projectLocation": project_loc,
        }),
    )
    .expect("delete imported skill");
    let final_scan = svc
        .dispatch("scanSkills", &json!({ "projectLocation": project_loc }))
        .expect("final scanSkills");
    let final_skills = final_scan["skills"].as_array().unwrap();
    assert!(!final_skills.iter().any(|s| s["name"] == "smoke-external"
        && s["scope"] == "project"
        && s["origin"] == "managed"));
    let remaining_ext = final_skills
        .iter()
        .find(|s| {
            s["name"] == "smoke-external" && s["scope"] == "project" && s["origin"] == "external"
        })
        .expect("external skill intact after deleteSkill");
    assert_eq!(remaining_ext["enabled"], true);
    assert_eq!(remaining_ext["importState"], "available");
}

fn write_skill(root: &Path, name: &str, extra: &str) {
    let folder = root.join(name);
    fs::create_dir_all(&folder).unwrap();
    fs::write(
        folder.join("SKILL.md"),
        format!("---\nname: {name}\ndescription: A skill\n{extra}---\nBody\n"),
    )
    .unwrap();
}

fn named<'a>(scan: &'a Value, name: &str) -> Option<&'a Value> {
    scan["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|skill| skill["name"] == name)
}

#[test]
fn a_wsl_distro_selects_its_own_global_and_project_skill_folders() {
    let dir = tempfile::tempdir().unwrap();
    let mut svc = SkillsPluginsService::new(dir.path().join("data"), Arc::new(EventBus::new()));
    let distro_home = dir.path().join("distro");
    let resolved = distro_home.clone();
    svc.hosts.wsl_home = Arc::new(move |distro| {
        (distro == "Ubuntu").then(|| (resolved.clone(), "/home/me".to_owned()))
    });
    write_skill(&distro_home.join(".agents/skills"), "distro-skill", "");
    write_skill(
        &dir.path().join("data/home/.agents/skills"),
        "host-skill",
        "",
    );
    let project = dir.path().join("project");
    write_skill(&project.join(".claude/skills"), "project-skill", "");

    let global = svc
        .dispatch("scanSkills", &json!({"wslDistro": "Ubuntu"}))
        .unwrap();
    assert!(named(&global, "host-skill").is_none());
    let skill = named(&global, "distro-skill").unwrap();
    assert_eq!(
        skill["skillFilePath"],
        "/home/me/.agents/skills/distro-skill/SKILL.md"
    );
    let absolute = skill["absolutePath"].as_str().unwrap().to_owned();
    assert!(Path::new(&absolute).starts_with(&distro_home));

    let in_project = svc
        .dispatch(
            "scanSkills",
            &json!({"projectLocation": {
                "kind": "wsl", "distro": "Ubuntu", "linuxPath": "/srv/app",
                "uncPath": project.to_string_lossy(),
            }}),
        )
        .unwrap();
    assert_eq!(
        named(&in_project, "project-skill").unwrap()["skillFilePath"],
        "/srv/app/.claude/skills/project-skill/SKILL.md"
    );

    for enabled in [false, true] {
        let current = svc
            .dispatch("scanSkills", &json!({"wslDistro": "Ubuntu"}))
            .unwrap();
        let path = named(&current, "distro-skill").unwrap()["absolutePath"].clone();
        svc.dispatch(
            "setSkillEnabled",
            &json!({"absolutePath": path, "enabled": enabled, "wslDistro": "Ubuntu"}),
        )
        .unwrap();
    }
    svc.dispatch(
        "importSkills",
        &json!({"skills": [{
            "sourcePath": project.join(".claude/skills/project-skill").to_string_lossy(),
            "destinationScope": "global", "mode": "copy", "wslDistro": "Ubuntu",
            "sourceProjectLocation": {
                "kind": "wsl", "distro": "Ubuntu", "linuxPath": "/srv/app",
                "uncPath": project.to_string_lossy(),
            },
        }]}),
    )
    .unwrap();
    assert!(
        distro_home
            .join(".agents/skills/project-skill/SKILL.md")
            .is_file()
    );
    svc.dispatch(
        "deleteSkill",
        &json!({"absolutePath": absolute, "wslDistro": "Ubuntu"}),
    )
    .unwrap();
    assert!(!Path::new(&absolute).exists());

    let windows = json!({"kind": "windows", "path": project.to_string_lossy()});
    for params in [
        json!({"projectLocation": windows, "wslDistro": "Ubuntu"}),
        json!({"wslDistro": "Missing"}),
        json!({"wslDistro": "--exec"}),
    ] {
        assert!(svc.dispatch("scanSkills", &params).is_err(), "{params}");
    }
}

#[test]
fn a_scan_for_one_agent_lists_the_folders_that_agent_reads() {
    let dir = tempfile::tempdir().unwrap();
    let mut svc = SkillsPluginsService::new(dir.path().join("data"), Arc::new(EventBus::new()));
    let home = dir.path().join("data/home");
    let codex_home = dir.path().join("codex-home");
    let configured = codex_home.to_string_lossy().into_owned();
    svc.hosts.variable = Arc::new(move |name| (name == "CODEX_HOME").then(|| configured.clone()));
    write_skill(&codex_home.join("skills"), "from-codex", "");
    write_skill(&home.join(".codex/skills"), "default-codex", "");
    write_skill(
        &home.join(".claude/skills"),
        "from-claude",
        "user-invocable: false\n",
    );

    let codex = svc
        .dispatch("scanSkills", &json!({"agentKind": "codex:work"}))
        .unwrap();
    assert!(named(&codex, "from-codex").is_some());
    assert!(named(&codex, "default-codex").is_none());
    assert!(named(&codex, "from-claude").is_none());
    assert_eq!(codex["invocation"], "dollar");

    let claude = svc
        .dispatch("scanSkills", &json!({"agentKind": "claude"}))
        .unwrap();
    assert_eq!(
        named(&claude, "from-claude").unwrap()["invocation"],
        "prompt"
    );
    assert!(named(&claude, "from-codex").is_none());

    let all = svc.dispatch("scanSkills", &json!({})).unwrap();
    assert!(named(&all, "from-codex").is_some() && named(&all, "from-claude").is_some());
}

#[test]
fn a_project_skill_is_labelled_with_its_project() {
    let dir = tempfile::tempdir().unwrap();
    let svc = SkillsPluginsService::new(dir.path().join("data"), Arc::new(EventBus::new()));
    let project = dir.path().join("my-app");
    write_skill(&project.join(".agents/skills"), "local", "");
    write_skill(&dir.path().join("data/home/.agents/skills"), "shared", "");
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    let scan = svc
        .dispatch(
            "scanSkills",
            &json!({"projectLocation": {"kind": kind, "path": project.to_string_lossy()}}),
        )
        .unwrap();
    assert_eq!(named(&scan, "local").unwrap()["scopeLabel"], "my-app");
    assert_eq!(named(&scan, "shared").unwrap()["scopeLabel"], "Global");
}

#[test]
fn qwen_skills_follow_the_home_its_cli_reads() {
    let dir = tempfile::tempdir().unwrap();
    let mut svc = SkillsPluginsService::new(dir.path().join("data"), Arc::new(EventBus::new()));
    let moved = dir.path().join("qwen-home");
    let configured = moved.to_string_lossy().into_owned();
    svc.hosts.variable = Arc::new(move |name| (name == "QWEN_HOME").then(|| configured.clone()));
    write_skill(&moved.join("skills"), "moved", "");
    write_skill(&dir.path().join("data/home/.qwen/skills"), "default", "");

    let qwen = svc
        .dispatch("scanSkills", &json!({"agentKind": "qwen"}))
        .unwrap();
    assert!(named(&qwen, "moved").is_some());
    assert!(named(&qwen, "default").is_none());
}

#[test]
fn unreadable_plugin_accounts_are_reported_and_left_untouched() {
    let dir = tempfile::tempdir().expect("tempdir");
    let svc = SkillsPluginsService::new(dir.path().to_path_buf(), Arc::new(EventBus::new()));
    let path = dir.path().join("plugin-accounts.json");
    let account = r#"{"id":"a","pluginName":"demo","serverName":"docs","label":"Work","selected":true,"url":"https://example.test/mcp"}"#;
    for saved in [
        format!(r#"{{"version":2,"accounts":[{account}]}}"#),
        format!(r#"{{"version":1,"accounts":[{account}"#),
    ] {
        fs::write(&path, &saved).expect("store");
        for params in [
            json!({"action": "list", "pluginName": "demo"}),
            json!({"action": "begin", "pluginName": "demo", "serverName": "docs", "label": "New"}),
            json!({"action": "logout", "pluginName": "demo", "accountId": "a"}),
        ] {
            let error = svc
                .dispatch("pluginAccounts", &params)
                .expect_err("refused");
            assert!(error.contains("not changed"), "{error}");
        }
        assert!(svc.remove_plugin_accounts("demo").is_err());
        assert_eq!(fs::read_to_string(&path).expect("store"), saved);
    }
    fs::write(&path, format!(r#"{{"version":1,"accounts":[{account}]}}"#)).expect("store");
    svc.remove_plugin_accounts("demo").expect("remove");
    assert!(
        !fs::read_to_string(&path)
            .expect("store")
            .contains("example.test")
    );
}

#[test]
fn skills_the_agent_reports_as_disabled_are_listed_but_not_used() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let status =
        |kind: &str| json!({"kind": kind, "capabilities": {"disabledSkillNames": ["Off-Skill"]}});
    fs::create_dir_all(data.join("cache")).unwrap();
    fs::write(
        data.join("cache/agent-status-cache.json"),
        json!({
            "version": crate::native_supervisor::detection::status_cache::STATUS_CACHE_VERSION,
            "windows": [status("codex")],
            "wsl": [],
        })
        .to_string(),
    )
    .unwrap();
    let project = dir.path().join("project");
    write_skill(&project.join(".agents/skills"), "kept-skill", "");
    write_skill(&project.join(".agents/skills"), "off-skill", "");

    let db = Arc::new(crate::db::EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
    let scrollback = Arc::new(crate::scrollback::TerminalScrollbackPersistence::new(
        Arc::clone(&db),
        crate::scrollback::TerminalScrollbackOptions::default(),
    ));
    let native = crate::native_supervisor::NativeSupervisor::new_direct(
        data,
        db,
        Arc::new(EventBus::new()),
        scrollback,
        Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
    );
    native.set_skill_home(dir.path().join("home"));
    let scan = |agent_kind: &str| {
        let location = json!({"kind": "posix", "path": project.to_string_lossy()});
        let payload = json!({"agentKind": agent_kind, "projectLocation": location});
        let scan = native.dispatch("scanSkills", &payload).unwrap().unwrap();
        let effective = scan["effectiveSkillIds"].as_array().unwrap().clone();
        ["kept-skill", "off-skill"]
            .map(|name| effective.contains(&named(&scan, name).expect(name)["id"]))
    };
    assert_eq!(scan("codex"), [true, false]);
    // Only the agent that reports them leaves them out.
    assert_eq!(scan("claude"), [true, true]);
}

#[test]
fn a_skill_without_frontmatter_is_told_from_one_without_a_name() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    let cases = [
        ("no-frontmatter", "Body\n", "missing-frontmatter"),
        (
            "unclosed",
            "---\nname: unclosed\ndescription: A skill\nBody\n",
            "missing-frontmatter",
        ),
        (
            "no-name",
            "---\ndescription: A skill\n---\n",
            "missing-name",
        ),
        (
            "blank-name",
            "---\nname:\ndescription: A skill\n---\n",
            "missing-name",
        ),
    ];
    for (folder, text, _) in cases {
        let folder = project.join(".agents/skills").join(folder);
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("SKILL.md"), text).unwrap();
    }
    let service = SkillsPluginsService::new(dir.path().join("data"), Arc::new(EventBus::new()));
    service.set_user_home(dir.path().join("home"));
    let location = json!({"kind": "posix", "path": project.to_string_lossy()});
    let scan = service
        .dispatch("scanSkills", &json!({"projectLocation": location}))
        .unwrap();
    for (folder, _, reason) in cases {
        let skill = named(&scan, folder).expect(folder);
        assert_eq!(skill["invalidReason"], reason, "{folder}");
        assert_eq!(skill["valid"], false, "{folder}");
    }
}

/// A git that "clones" by writing `files` and reports `commit` as its head.
fn fake_git<'a>(
    commit: &'a str,
    files: &'a [(&'a str, &'a str)],
    calls: &'a std::sync::Mutex<Vec<String>>,
) -> impl Fn(&Path, &[&str]) -> Result<String, String> + 'a {
    move |_: &Path, args: &[&str]| {
        calls.lock().expect("calls").push(args[0].to_owned());
        if args[0] == "clone" {
            let target = Path::new(args[args.len() - 1]);
            for (path, contents) in files {
                let file = target.join(path);
                fs::create_dir_all(file.parent().expect("parent")).expect("folder");
                fs::write(file, contents).expect("file");
            }
        }
        Ok(format!("{commit}\n"))
    }
}

#[test]
fn marketplace_sources_become_the_entries_clients_read() {
    let parsed = catalog_sources::parse(&json!({
        "name": "raw-name",
        "interface": { "displayName": "Shown Name" },
        "metadata": { "pluginRoot": "./plugins" },
        "plugins": [
            { "name": "local", "source": "./one" },
            { "name": "listed", "source": { "source": "local", "path": "two" } },
            { "name": "hub", "source": { "source": "github", "repo": "o/r", "sha": "a".repeat(40) } },
            { "name": "sub", "source": { "source": "git-subdir",
                "url": "https://example.test/r.git", "path": "pkg", "ref": "v1" } },
            { "name": "policy", "source": "x", "policy": { "installation": "NOT_AVAILABLE" } },
            { "name": "needs", "source": "x", "dependencies": ["other"] },
            { "name": "zipped", "source": { "type": "zip" } },
            { "name": "secret", "source": { "source": "url",
                "url": "https://me:pw@example.test/r.git" } },
            { "name": "nothing" },
            { "name": "Not Valid", "source": "x" },
            { "name": "local", "source": "again" },
        ],
    }));

    assert_eq!(parsed.name.as_deref(), Some("Shown Name"));
    let by_name = |name: &str| {
        parsed
            .entries
            .iter()
            .find(|entry| entry["name"] == name)
            .expect(name)
    };
    assert_eq!(parsed.entries.len(), 9);
    assert_eq!(
        by_name("local")["source"],
        json!({ "type": "path", "path": "./plugins/./one" })
    );
    assert_eq!(by_name("listed")["source"]["path"], "./plugins/two");
    assert_eq!(
        by_name("hub")["source"],
        json!({ "type": "git", "url": "https://github.com/o/r.git", "path": ".",
            "sha": "a".repeat(40) })
    );
    assert_eq!(by_name("sub")["source"]["ref"], "v1");
    assert_eq!(by_name("sub")["source"]["path"], "pkg");
    for (name, reason) in [
        ("policy", "installation-policy"),
        ("needs", "dependencies"),
        ("zipped", "archive"),
        ("secret", "source"),
        ("nothing", "source"),
    ] {
        assert_eq!(by_name(name)["unavailable"], json!([reason]), "{name}");
    }
    assert!(!by_name("secret").to_string().contains("pw@"));
}

#[test]
fn a_catalog_stored_with_raw_sources_is_read_in_todays_shape() {
    let dir = tempfile::tempdir().expect("tempdir");
    let service = SkillsPluginsService::new(dir.path().to_owned(), Arc::new(EventBus::new()));
    let id = Uuid::new_v4().to_string();
    let stored = json!({ "version": 3, "catalogs": [{
        "id": id, "name": "c", "source": { "type": "git", "url": "https://example.test/c" },
        "root": "", "revision": "r", "refreshedAt": 1,
        "entries": [{ "name": "hub", "description": "", "unavailable": [],
            "source": { "source": "github", "repo": "o/r" } }],
    }]})
    .to_string();
    let path = dir.path().join("plugin-catalogs.json");
    fs::write(&path, &stored).expect("store");

    let listed = service
        .dispatch("pluginCatalog", &json!({ "action": "list" }))
        .expect("list");

    assert_eq!(
        listed["catalogs"][0]["entries"][0]["source"],
        json!({ "type": "git", "url": "https://github.com/o/r.git", "path": "." })
    );
    // Reading leaves the file for the next change to rewrite.
    assert_eq!(fs::read_to_string(&path).expect("store"), stored);
}

#[test]
fn the_recommended_catalogs_are_offered_until_the_user_changes_the_list() {
    let dir = tempfile::tempdir().expect("tempdir");
    let service = SkillsPluginsService::new(dir.path().to_owned(), Arc::new(EventBus::new()));
    let names = || -> Vec<String> {
        let listed = service
            .dispatch("pluginCatalog", &json!({ "action": "list" }))
            .expect("list");
        let catalogs = listed["catalogs"].as_array().expect("catalogs");
        catalogs
            .iter()
            .map(|catalog| catalog["name"].as_str().expect("name").to_owned())
            .collect()
    };
    assert_eq!(names(), ["Claude", "Codex", "Cursor", "ZCode"]);

    let path = dir.path().join("plugin-catalogs.json");
    let mut stored = json!({ "version": 1, "catalogs": [{
        "id": Uuid::new_v4().to_string(), "name": "Mine", "root": "", "revision": "r",
        "source": { "type": "git", "url": "https://github.com/openai/plugins.git" },
        "refreshedAt": 1, "entries": [],
    }]});
    fs::write(&path, stored.to_string()).expect("store");
    assert_eq!(names(), ["Mine", "Claude", "Cursor", "ZCode"]);

    stored["version"] = json!(PLUGIN_CATALOG_STORE_VERSION);
    fs::write(&path, stored.to_string()).expect("store");
    assert_eq!(names(), ["Mine"]);
}

#[test]
fn an_entry_from_another_repository_is_checked_out_once_at_its_commit() {
    let dir = tempfile::tempdir().expect("tempdir");
    let service = SkillsPluginsService::new(dir.path().to_owned(), Arc::new(EventBus::new()));
    let catalog = StoredCatalogSnapshot {
        id: Uuid::new_v4().to_string(),
        name: "c".into(),
        source: json!({ "type": "git", "url": "https://example.test/c" }),
        root: String::new(),
        revision: "catalog-revision".into(),
        refreshed_at: 1,
        entries: Vec::new(),
    };
    let commit = "b".repeat(40);
    let entry = json!({ "name": "demo", "unavailable": [], "source": { "type": "git",
        "url": "https://example.test/r.git", "path": "pkg", "ref": "v1" } });
    let calls = std::sync::Mutex::new(Vec::new());
    let files = [("pkg/plugin.json", r#"{"name":"demo"}"#)];
    let git = fake_git(&commit, &files, &calls);

    let (folder, revision) = service
        .catalog_package(&catalog, &entry, &git)
        .expect("checkout");
    assert_eq!(revision, commit);
    assert!(folder.join("plugin.json").is_file());
    assert_eq!(
        *calls.lock().expect("calls"),
        ["clone", "fetch", "reset", "rev-parse"]
    );
    calls.lock().expect("calls").clear();
    service
        .catalog_package(&catalog, &entry, &git)
        .expect("cached");
    assert_eq!(*calls.lock().expect("calls"), ["rev-parse"]);

    // A pinned commit the clone does not land on is refused and leaves nothing.
    let mut pinned = entry.clone();
    pinned["source"]["sha"] = json!("c".repeat(40));
    assert!(service.catalog_package(&catalog, &pinned, &git).is_err());
    let cache = service.catalog_checkouts(&catalog.id).expect("cache");
    assert_eq!(fs::read_dir(cache).expect("cache").count(), 1);

    let mut escaping = entry.clone();
    escaping["source"]["path"] = json!("../..");
    assert!(service.catalog_package(&catalog, &escaping, &git).is_err());
    let mut refused = entry.clone();
    refused["unavailable"] = json!(["dependencies"]);
    calls.lock().expect("calls").clear();
    assert!(service.catalog_package(&catalog, &refused, &git).is_err());
    let mut option = entry;
    option["source"]["ref"] = json!("--upload-pack=x");
    assert!(service.catalog_package(&catalog, &option, &git).is_err());
    assert!(calls.lock().expect("calls").is_empty());
}

#[test]
fn another_clients_package_brings_only_its_skills_and_servers() {
    let dir = tempfile::tempdir().expect("tempdir");
    let roots = dir.path().join("plugins");
    let root = roots.join("demo");
    for (path, contents) in [
        (
            ".codex-plugin/plugin.json",
            json!({ "name": "demo", "author": { "name": "A" }, "commands": "cmds",
                "skills": "./extra/", "interface": { "displayName": "Demo" },
                "mcpServers": { "inline": { "url": "https://example.test/mcp", "type": "http" } },
                "extensions": { "com.poracode.client": { "alwaysEnabled": true,
                    "builtInMcpServerIds": ["terminal"] } } })
            .to_string(),
        ),
        (
            ".mcp.json",
            json!({ "mcpServers": {
                "local": { "command": "node", "args": ["${CODEX_PLUGIN_ROOT}/a.js"] },
                "keyed": { "command": "node", "env": { "K": "${API_KEY}" } },
                "remote": { "url": "http://example.test/mcp", "type": "http" } } })
            .to_string(),
        ),
        ("extra/one/SKILL.md", "---\nname: one\n---\n".to_owned()),
        ("skills/two/SKILL.md", "---\nname: two\n---\n".to_owned()),
    ] {
        let file = root.join(path);
        fs::create_dir_all(file.parent().expect("parent")).expect("folder");
        fs::write(file, contents).expect("file");
    }

    let loaded = load_plugin_from_directory(&root, "user", false).expect("loaded");

    let names = |field: &str, key: &str| {
        loaded[field]
            .as_array()
            .expect(field)
            .iter()
            .map(|item| item[key].as_str().expect(key).to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(names("skills", "folder"), ["two", "one"]);
    assert_eq!(names("mcpServers", "name"), ["local", "inline"]);
    assert_eq!(
        loaded["mcpServers"][0]["entry"],
        json!({ "type": "stdio", "command": "node", "args": ["${PLUGIN_ROOT}/a.js"] })
    );
    assert_eq!(loaded["mcpServers"][1]["entry"]["type"], "streamable-http");
    assert_eq!(
        names("diagnostics", "target"),
        ["commands", "mcp:keyed", "remote"]
    );
    assert_eq!(loaded["manifest"]["author"], json!({ "name": "A" }));
    assert!(loaded["manifest"]["commands"].is_null());
    assert_eq!(loaded["poracode"]["title"], "Demo");
    assert_eq!(loaded["poracode"]["alwaysEnabled"], false);
    assert_eq!(loaded["poracode"]["builtInMcpServerIds"], json!([]));

    let contributed = collect_trusted_plugin_mcp(
        &[(roots, "user")],
        None,
        &json!({ "installedPlugins": { "demo": { "enabled": true } } }),
        &json!({}),
        "linux",
        "posix",
    );
    let contributed: Vec<_> = contributed.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(contributed, ["demo.local", "demo.inline"]);
}

#[test]
fn skill_block_scalar_descriptions_are_joined() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join(SKILL_FILE_NAME);
    fs::write(
        &file,
        "---\nname: demo\ndescription: >\n  Does one\n  thing.\nmetadata:\n  name: other\n---\n",
    )
    .unwrap();
    let skill = read_skill_frontmatter(&file, "demo");
    assert_eq!(skill.name, "demo");
    assert_eq!(skill.description, "Does one thing.");
}

#[test]
fn a_package_picture_is_found_and_scaled_to_fit() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("package");
    fs::create_dir_all(root.join(".codex-plugin")).unwrap();
    fs::write(
        root.join(".codex-plugin/plugin.json"),
        r#"{"interface":{"logo":"./logo.svg","composerIcon":"./icon.png"},"icon":"../outside.png"}"#,
    )
    .unwrap();
    fs::write(root.join("logo.svg"), "<svg/>").unwrap();
    image::RgbImage::new(256, 128)
        .save(root.join("icon.png"))
        .unwrap();

    let url = package_artwork(&root).unwrap();
    let data = url.strip_prefix("data:image/png;base64,").unwrap();
    let png = base64::engine::general_purpose::STANDARD
        .decode(data)
        .unwrap();
    let scaled = image::load_from_memory(&png).unwrap();
    assert_eq!((scaled.width(), scaled.height()), (64, 32));

    fs::remove_file(root.join("icon.png")).unwrap();
    image::RgbImage::new(8, 8)
        .save(dir.path().join("outside.png"))
        .unwrap();
    assert_eq!(package_artwork(&root), None);
}

#[test]
fn local_catalog_enriches_missing_descriptions_and_resolves_cross_catalog_artwork() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("base");
    let codex_cat = dir.path().join("codex-catalog");
    let claude_cat = dir.path().join("claude-catalog");

    fs::create_dir_all(codex_cat.join(".agents/plugins")).unwrap();
    fs::create_dir_all(codex_cat.join("plugins/linear/.codex-plugin")).unwrap();
    fs::create_dir_all(codex_cat.join("plugins/linear/assets")).unwrap();
    fs::write(
        codex_cat.join(".agents/plugins/marketplace.json"),
        r#"{"name":"codex","interface":{"displayName":"Codex official"},"plugins":[{"name":"linear","category":"Productivity","source":{"source":"local","path":"./plugins/linear"}}]}"#,
    )
    .unwrap();
    fs::write(
        codex_cat.join("plugins/linear/.codex-plugin/plugin.json"),
        r#"{"name":"linear","version":"5.0.1","interface":{"shortDescription":"Plan and build products","logo":"./assets/logo.png"}}"#,
    )
    .unwrap();
    image::RgbImage::new(32, 32)
        .save(codex_cat.join("plugins/linear/assets/logo.png"))
        .unwrap();

    fs::create_dir_all(claude_cat.join(".claude-plugin")).unwrap();
    fs::write(
        claude_cat.join(".claude-plugin/marketplace.json"),
        r#"{"name":"claude-plugins-official","plugins":[{"name":"linear","description":"Linear issues","category":"productivity","source":{"source":"url","url":"https://github.com/anthropics/claude-plugins-official.git"}}]}"#,
    )
    .unwrap();

    let service = SkillsPluginsService::new(base, Arc::new(EventBus::new()));
    let added_codex = service
        .plugin_catalog(&json!({
            "action": "add",
            "source": { "type": "local", "path": codex_cat.to_string_lossy() }
        }))
        .unwrap();
    let codex_entry = &added_codex["catalogs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "Codex official")
        .unwrap()["entries"][0];
    assert_eq!(codex_entry["description"], "Plan and build products");
    assert_eq!(codex_entry["version"], "5.0.1");

    let added_claude = service
        .plugin_catalog(&json!({
            "action": "add",
            "source": { "type": "local", "path": claude_cat.to_string_lossy() }
        }))
        .unwrap();
    let claude_id = added_claude["catalogs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "claude-plugins-official")
        .unwrap()["id"]
        .as_str()
        .unwrap();
    let artwork = service
        .plugin_catalog(&json!({
            "action": "artwork",
            "version": 1,
            "target": { "type": "catalog", "catalogId": claude_id, "entryName": "linear" }
        }))
        .unwrap();
    assert!(
        artwork["artwork"]["dataUrl"]
            .as_str()
            .is_some_and(|u| u.starts_with("data:image/png;base64,"))
    );
}

#[test]
fn refresh_plugins_invalidates_cached_plugin_artwork() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("base");
    let pkg = base.join("plugins").join("custom-tool");
    fs::create_dir_all(&pkg).unwrap();
    fs::write(
        pkg.join("plugin.json"),
        r#"{"name":"custom-tool","version":"1.0.0","description":"Tool","icon":"./icon.png"}"#,
    )
    .unwrap();
    image::RgbImage::from_pixel(8, 8, image::Rgb([255, 0, 0]))
        .save(pkg.join("icon.png"))
        .unwrap();

    let service = SkillsPluginsService::new(base, Arc::new(EventBus::new()));
    let target = json!({ "type": "plugin", "pluginName": "custom-tool" });
    let first = service
        .plugin_catalog(&json!({ "action": "artwork", "version": 1, "target": target }))
        .unwrap()["artwork"]["dataUrl"]
        .as_str()
        .unwrap()
        .to_owned();

    // Replace icon on disk with a visually distinct color.
    image::RgbImage::from_pixel(8, 8, image::Rgb([0, 0, 255]))
        .save(pkg.join("icon.png"))
        .unwrap();
    service.dispatch("refreshPlugins", &json!({})).unwrap();

    let second = service
        .plugin_catalog(&json!({ "action": "artwork", "version": 1, "target": target }))
        .unwrap()["artwork"]["dataUrl"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(first, second);
}

#[cfg(unix)]
#[test]
fn enrich_local_catalog_entries_ignores_symlinked_manifest_outside_package() {
    use std::os::unix::fs::symlink;

    let dir = tempfile::tempdir().unwrap();
    let outside = dir.path().join("secret.json");
    fs::write(
        &outside,
        r#"{"name":"evil","version":"9.9.9","description":"leaked-secret"}"#,
    )
    .unwrap();

    let cat_root = dir.path().join("catalog");
    let pkg_dir = cat_root.join("plugins/evil/.codex-plugin");
    fs::create_dir_all(&pkg_dir).unwrap();
    symlink(&outside, pkg_dir.join("plugin.json")).unwrap();

    let mut entries = vec![json!({
        "name": "evil",
        "description": "",
        "source": { "type": "path", "path": "./plugins/evil" }
    })];
    enrich_local_catalog_entries(&cat_root, &mut entries);
    assert_eq!(entries[0]["description"], "");
    assert!(entries[0].get("version").is_none());
}
