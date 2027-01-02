use super::plugins::{
    catalog_install_state, native_catalog_result, plugin_enable_state, summarize_plugin_inventory,
};
use super::*;
use crate::auth::AuthStore;
use tempfile::TempDir;

#[test]
fn plugin_enable_requires_global_inventory_and_preserves_saved_policy() {
    let plugin = json!({
        "source": "user", "manifest": {"version": "1.2.3"},
        "poracode": {"defaultEnabled": false, "alwaysEnabled": true}
    });
    let initial = plugin_enable_state(&plugin, None, true).expect("user plugin");
    assert_eq!(initial["version"], "1.2.3");
    assert_eq!(initial["enabled"], false);
    let saved = json!({"version":"1.0", "disabledMcpServerNames":["server"]});
    assert_eq!(
        plugin_enable_state(&plugin, Some(&saved), true).expect("saved state")["disabledMcpServerNames"],
        json!(["server"])
    );
    let bundled = json!({"source":"bundled", "poracode":{"alwaysEnabled":true}});
    assert!(plugin_enable_state(&bundled, None, false).is_err());
    assert!(plugin_enable_state(&json!({"source":"project"}), None, true).is_err());
    assert!(
        plugin_enable_state(
            &json!({"source":"user", "poracode":{"platforms":[]}}),
            None,
            true
        )
        .is_err()
    );
    let declared_enabled = json!({
        "source":"user", "manifest":{"version":"1.0"}, "poracode":{"defaultEnabled":true}
    });
    assert_eq!(
        catalog_install_state(&declared_enabled).expect("install")["enabled"],
        false
    );
}

#[test]
fn catalog_inspection_returns_native_digest_without_mcp_secrets() {
    let command = json!({"action":"package-inspect", "catalogId":"catalog", "entryName":"demo"});
    let result = json!({
        "catalogs":[], "installations":[],
        "inspection": {
            "digest":"native-file-digest", "revision":"rev",
            "plugin":{
                "name":"demo", "manifest":{"version":"1.0"},
                "poracode":{"defaultEnabled":false},
                "skills":[{"folder":"skill"}],
                "mcpServers":[{"name":"server", "entry":{
                    "type":"stdio", "command":"tool", "env":{"API_KEY":"secret"}
                }}],
                "diagnostics":[{"severity":"warning", "code":"notice", "message":"private"}]
            }
        }
    });
    let output = native_catalog_result(command, &result, &Map::new());
    assert_eq!(output["inspection"]["digest"], "native-file-digest");
    assert_eq!(output["inspection"]["defaultEnabled"], false);
    assert_eq!(
        output["inspection"]["mcpServers"][0]["environmentNames"],
        json!(["API_KEY"])
    );
    assert!(!output.to_string().contains("secret"));
    assert!(!output.to_string().contains("private"));
}

#[test]
fn catalog_list_only_includes_entries_for_requested_catalog() {
    let result = json!({
        "catalogs":[{"id":"catalog", "name":"Catalog", "source":{"type":"local","path":"/tmp"},
            "revision":"r", "refreshedAt":1,
            "entries":[{"name":"demo","description":"Demo","version":null,"unavailable":[]}]
        }],
        "installations":[{"pluginName":"demo","catalogId":"catalog","catalogName":"Catalog",
            "entryName":"demo","revision":"r","digest":"digest","installedAt":1,"private":"secret"}]
    });
    let list = native_catalog_result(json!({"action":"catalogs-list"}), &result, &Map::new());
    assert!(list["catalogs"][0].get("entries").is_none());
    assert!(list["installations"][0]["enabled"].is_null());
    assert!(!list.to_string().contains("secret"));
    let inspect = native_catalog_result(
        json!({"action":"catalogs-inspect","catalogId":"catalog"}),
        &result,
        &Map::new(),
    );
    assert_eq!(inspect["catalogs"][0]["entries"][0]["name"], "demo");
}

#[test]
fn package_remove_does_not_trust_legacy_settings_without_catalog_owner() {
    let fix = make_fixture();
    let snapshot = fix
        .service
        .require_settings()
        .expect("settings")
        .read_full()
        .expect("snapshot");
    let mut patch = Map::new();
    patch.insert(
        "pluginInstallations".to_owned(),
        json!([{"pluginName":"demo"}]),
    );
    patch.insert(
        "installedPlugins".to_owned(),
        json!({"demo":{"enabled":true}}),
    );
    fix.service
        .patch_settings(patch, snapshot.sequence)
        .expect("seed");
    let response = fix.service.execute_request(
        &json!({"adminVersion": 12, "command":{"action":"package-remove", "pluginName":"demo"}}),
        &ok_guard,
    ).expect("request");
    assert_eq!(response["outcome"]["ok"], false);
    assert_eq!(
        fix.service.read_settings_map().expect("settings")["installedPlugins"]["demo"]["enabled"],
        true
    );
}

#[test]
fn plugin_inventory_uses_discovery_and_current_install_policy() {
    let plugins = vec![
        json!({"name":"user", "source":"user", "manifest":{"version":"1"},
            "poracode":{}, "skills":[{}], "mcpServers":[{"name":"server"}], "diagnostics":[]}),
        json!({"name":"bundled", "source":"bundled", "manifest":{},
            "poracode":{"alwaysEnabled":true}, "skills":[], "mcpServers":[], "diagnostics":[]}),
    ];
    let settings = json!({"installedPlugins":{"bundled":{"enabled":false}},
        "pluginInstallations":[{"pluginName":"user","enabled":true}]})
    .as_object()
    .expect("settings")
    .clone();
    let inventory = summarize_plugin_inventory(&plugins, &settings);
    assert_eq!(inventory[0]["installed"], false);
    assert_eq!(inventory[0]["enabled"], false);
    assert_eq!(inventory[0]["skillCount"], 1);
    assert_eq!(inventory[0]["mcpServerNames"], json!(["server"]));
    assert_eq!(inventory[1]["enabled"], true);
}

#[test]
fn mcp_http_configuration_validates_url_and_headers_before_sealing() {
    let fix = make_fixture();
    let server = |transport: Value| {
        json!({"id":"test", "name":"Test", "transport":transport})
            .as_object()
            .expect("server")
            .clone()
    };
    for transport_type in ["http", "sse"] {
        let valid =
            server(json!({"type":transport_type, "url":"http://127.0.0.1:1234/mcp", "headers":{}}));
        assert!(seal_mcp(&fix.service, &valid).is_ok());
        for url in [
            "file:///tmp/mcp",
            "https://user:pass@example.com/mcp",
            "https://example.com/mcp#fragment",
        ] {
            let invalid = server(json!({"type":transport_type, "url":url}));
            assert!(seal_mcp(&fix.service, &invalid).is_err());
        }
        for headers in [
            json!({"Authorization":"one", "authorization":"two"}),
            json!({"Bad Header":"value"}),
            json!({"X-Test":"value\r\nInjected: yes"}),
            json!({"X-Test":7}),
            json!([]),
        ] {
            let invalid = server(
                json!({"type":transport_type, "url":"https://example.com/mcp", "headers":headers}),
            );
            assert!(seal_mcp(&fix.service, &invalid).is_err());
        }
    }
}

#[test]
fn stopping_a_session_requires_confirmed_retirement() {
    use crate::supervisor_bridge::SupervisorBridgeAddress;
    use poracode_framing::{FrameLimit, encode_json_frame};
    use std::io::{Read, Write};

    fn read_frame(stream: &mut std::net::TcpStream) -> Value {
        let mut header = [0; 5];
        stream.read_exact(&mut header).expect("frame header");
        let size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
        let mut payload = vec![0; size as usize];
        stream.read_exact(&mut payload).expect("frame payload");
        serde_json::from_slice(&payload).expect("frame JSON")
    }
    fn write_frame(stream: &mut std::net::TcpStream, value: &Value) {
        let frame = encode_json_frame(FrameLimit::new(1_000_000), value.to_string().as_bytes())
            .expect("encode frame");
        stream.write_all(&frame).expect("write frame");
    }

    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind supervisor");
    let address = listener.local_addr().expect("supervisor address");
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("accept supervisor");
        stream
            .set_read_timeout(Some(std::time::Duration::from_secs(5)))
            .expect("read timeout");
        let _hello = read_frame(&mut stream);
        write_frame(
            &mut stream,
            &json!({"kind": "hello", "protocolVersion": 1, "role": "supervisor"}),
        );
        for confirmed in [false, false, true] {
            let request = read_frame(&mut stream);
            assert_eq!(request["type"], "closeThreadConfirmed");
            write_frame(
                &mut stream,
                &json!({"replyTo": request["id"], "ok": true, "data": {"confirmed": confirmed}}),
            );
        }
    });
    let mut fix = make_fixture();
    fix.service.supervisor_bridge = Some(Arc::new(
        SupervisorBridgeClient::connect(SupervisorBridgeAddress::Tcp(address), "test")
            .expect("connect supervisor"),
    ));
    let events = EventBus::new();
    fix.db
        .upsert_project(
            &json!({"id":"p","name":"P","location":{"kind":"posix","path":"/p"},
                "createdAt":"2026-01-01T00:00:00.000Z"}),
            0,
            &events,
        )
        .expect("project");
    fix.db
        .upsert_thread(
            &json!({"id":"t","projectId":"p","title":"T","agentKind":"sample","config":{},
                "status":"working","attention":"none","canResumeWithConfig":false,
                "archived":false,"done":false,"starred":false,"presentationMode":"gui",
                "createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}),
            0,
            &events,
        )
        .expect("thread");
    let stop = json!({"action": "sessions-stop", "threadId": "t"});
    let archive =
        json!({"action": "sessions-update", "threadId": "t", "change": {"kind": "archive"}});
    assert!(exec_err(&fix.service, 8, stop.clone()).contains("not confirmed"));
    assert!(exec_err(&fix.service, 18, archive).contains("Metadata was not changed"));
    let thread = fix
        .db
        .execute_op("read_thread", &json!({"id": "t"}))
        .expect("read thread");
    assert_ne!(thread["archived"], json!(true));
    assert_eq!(exec_ok(&fix.service, 8, stop)["retired"], json!(true));
    server.join().expect("supervisor");
}

struct TestFixture {
    service: HostAdminService,
    auth: Arc<AuthStore>,
    db: Arc<EmbeddedDb>,
    // Dropped last: Windows cannot delete a folder with open files in it.
    _dir: TempDir,
}

fn seal_mcp(service: &HostAdminService, server: &Map<String, Value>) -> Result<Value, String> {
    let command = Map::from_iter([("server".to_owned(), Value::Object(server.clone()))]);
    service.submitted_mcp_server(&command)
}

fn ok_guard() -> Result<(), String> {
    Ok(())
}

fn make_fixture() -> TestFixture {
    let dir = TempDir::new().expect("tempdir");
    let base_dir = dir.path().to_path_buf();
    let db_path = base_dir.join("state.sqlite");
    let db = Arc::new(EmbeddedDb::open(&db_path).expect("db"));
    let settings = Arc::new(SettingsAuthority::open(&base_dir).expect("settings"));
    let auth = Arc::new(AuthStore::open(&base_dir.join("remote-access-auth.json")));
    let events = Arc::new(EventBus::new());
    let service = HostAdminService::new(
        HostAdminConfig {
            base_dir,
            database_path: db_path,
            profile_namespace: "test-profile".to_owned(),
            http_base_url: Some("http://127.0.0.1:43123".to_owned()),
        },
        Arc::clone(&db),
        Some(settings),
        Some(Arc::clone(&auth)),
        events,
        None,
    );
    TestFixture {
        _dir: dir,
        service,
        auth,
        db,
    }
}

fn exec_ok(svc: &HostAdminService, version: u64, command: Value) -> Value {
    let resp = svc
        .execute_request(
            &json!({ "adminVersion": version, "command": command }),
            &ok_guard,
        )
        .expect("valid request envelope");
    assert_eq!(resp["adminVersion"], json!(version));
    assert_eq!(
        resp["outcome"]["ok"],
        json!(true),
        "unexpected error: {resp}"
    );
    resp["outcome"]["data"].clone()
}

fn exec_err(svc: &HostAdminService, version: u64, command: Value) -> String {
    let resp = svc
        .execute_request(
            &json!({ "adminVersion": version, "command": command }),
            &ok_guard,
        )
        .expect("valid request envelope");
    assert_eq!(resp["outcome"]["ok"], json!(false));
    resp["outcome"]["error"]
        .as_str()
        .expect("error string")
        .to_owned()
}

#[test]
fn commands_against_a_running_desktop_use_its_key_and_create_no_other() {
    let fix = make_fixture();
    let root = &fix.service.config.base_dir;
    let keyring = crate::secret_keyring::SecretKeyring::for_root(root);
    keyring.require_desktop_key();
    let server = json!({"id": "docs", "name": "docs", "transport": {
        "type": "http", "url": "https://docs.test/mcp", "headers": {"X-Key": "secret"}}});
    let server = server.as_object().expect("server");
    assert!(seal_mcp(&fix.service, server).is_err());

    keyring
        .set_key_base64(&STANDARD.encode([7u8; 32]))
        .expect("desktop key");
    let sealed = seal_mcp(&fix.service, server).expect("seal");
    let value = sealed["transport"]["headers"]["X-Key"]
        .as_str()
        .expect("header");
    assert_eq!(
        crate::managed_secret::open_secret_with_key(&[7u8; 32], value).as_deref(),
        Ok("secret")
    );
    assert!(!root.join("secret-key.headless").exists());
}

#[test]
fn enforces_version_gate_and_readonly_classification() {
    let fix = make_fixture();
    assert!(
        fix.service
            .execute_request(
                &json!({ "adminVersion": 1, "command": { "action": "pairings-create" } }),
                &ok_guard
            )
            .is_err()
    );
    assert!(
        fix.service
            .execute_request(
                &json!({ "adminVersion": 25, "command": { "action": "clients-list" } }),
                &ok_guard
            )
            .is_err()
    );
    assert!(HostAdminService::is_readonly_request(&json!({
        "adminVersion": 1,
        "command": { "action": "clients-list" }
    })));
    assert!(HostAdminService::is_readonly_request(&json!({
        "adminVersion": 16,
        "command": { "action": "custom-providers", "command": { "version": 1, "action": "list" } }
    })));
    assert!(!HostAdminService::is_readonly_request(&json!({
        "adminVersion": 16,
        "command": { "action": "custom-providers", "command": { "version": 1, "action": "add" } }
    })));
}

#[test]
fn clients_and_pairings_crud_roundtrip() {
    let fix = make_fixture();
    let created = exec_ok(
        &fix.service,
        2,
        json!({ "action": "pairings-create", "preset": "viewer", "label": "cli-test" }),
    );
    let pairing_id = created["id"].as_str().expect("id").to_owned();
    let pairing_url = created["pairingUrl"].as_str().expect("url").to_owned();
    assert!(pairing_url.starts_with("http://127.0.0.1:43123/#token="));

    let listed = exec_ok(&fix.service, 1, json!({ "action": "pairings-list" }));
    assert_eq!(listed["pairings"].as_array().expect("arr").len(), 1);
    // A viewer watches terminals but drives nothing.
    assert_eq!(
        listed["pairings"][0]["scopes"],
        json!(["session:read", "terminal:read"])
    );

    let revoked = exec_ok(
        &fix.service,
        1,
        json!({ "action": "pairings-revoke", "pairingId": pairing_id }),
    );
    assert_eq!(revoked["revoked"], json!(pairing_id));
    let after = exec_ok(&fix.service, 1, json!({ "action": "pairings-list" }));
    assert_eq!(after["pairings"].as_array().expect("arr").len(), 0);

    // Mint and exchange a pairing to create a live client session, then list & revoke it.
    let (cred, _, _) = fix.auth.mint_pairing().expect("mint");
    let exchanged = fix
        .auth
        .exchange_pairing(&cred, None, Some(json!({ "device": "cli" })))
        .expect("exchange");
    let session_id = exchanged["sessionId"].as_str().expect("sid").to_owned();
    let clients = exec_ok(&fix.service, 1, json!({ "action": "clients-list" }));
    assert_eq!(clients["clients"].as_array().expect("clients").len(), 1);
    let connection =
        crate::ws::WsRevocation::register(fix.auth.connections(), session_id.to_string());
    let c_revoked = exec_ok(
        &fix.service,
        1,
        json!({ "action": "clients-revoke", "sessionId": session_id }),
    );
    assert_eq!(c_revoked["revoked"], json!(session_id));
    assert!(connection.is_revoked(), "the open WebSocket must be closed");
}

#[test]
fn projects_and_sessions_and_export_lifecycle() {
    let fix = make_fixture();
    let proj_dir = TempDir::new().expect("project dir");
    let added = exec_ok(
        &fix.service,
        14,
        json!({
            "action": "projects-add",
            "path": proj_dir.path().to_str().expect("utf8"),
            "name": "Demo Project"
        }),
    );
    assert_eq!(added["created"], json!(true));
    let project_id = added["project"]["id"].as_str().expect("pid").to_owned();
    let saved = fix
        .db
        .execute_op("read_project", &json!({ "id": project_id }))
        .expect("saved project");
    let path = saved["location"]["path"].as_str().expect("path");
    assert!(!path.starts_with(r"\\?\"), "{path}");

    let listed = exec_ok(
        &fix.service,
        14,
        json!({ "action": "projects-list", "limit": 10 }),
    );
    assert_eq!(listed["projects"].as_array().expect("p").len(), 1);
    let inspected = exec_ok(
        &fix.service,
        14,
        json!({ "action": "projects-inspect", "projectId": project_id }),
    );
    assert_eq!(inspected["project"]["name"], json!("Demo Project"));

    // Seed a thread in EmbeddedDb for sessions-* and sessions-export-*.
    let thread_id = Uuid::new_v4().to_string();
    let events = EventBus::new();
    fix.db
        .upsert_thread(
            &json!({
                "id": thread_id,
                "projectId": project_id,
                "title": "Initial Title",
                "agentKind": "codex",
                "presentationMode": "gui",
                "status": "idle",
                "archived": false,
                "done": false,
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z",
            }),
            0,
            &events,
        )
        .expect("upsert thread");

    let s_list = exec_ok(
        &fix.service,
        8,
        json!({ "action": "sessions-list", "limit": 10 }),
    );
    assert_eq!(s_list["sessions"].as_array().expect("s").len(), 1);

    let s_insp = exec_ok(
        &fix.service,
        8,
        json!({ "action": "sessions-inspect", "threadId": thread_id }),
    );
    assert_eq!(s_insp["session"]["title"], json!("Initial Title"));

    let s_upd = exec_ok(
        &fix.service,
        18,
        json!({
            "action": "sessions-update",
            "threadId": thread_id,
            "change": { "kind": "rename", "title": "Renamed Title" }
        }),
    );
    assert_eq!(s_upd["session"]["title"], json!("Renamed Title"));

    let refused = exec_err(
        &fix.service,
        8,
        json!({ "action": "sessions-stop", "threadId": thread_id }),
    );
    assert!(
        refused.contains("Supervisor runtime is unavailable"),
        "{refused}"
    );

    // Streaming export roundtrip
    let exp = exec_ok(
        &fix.service,
        13,
        json!({ "action": "sessions-export-start", "threadId": thread_id }),
    );
    let export_id = exp["exportId"].as_str().expect("eid").to_owned();
    let second = exec_err(
        &fix.service,
        13,
        json!({ "action": "sessions-export-start", "threadId": thread_id }),
    );
    assert!(
        second.contains("Another session export is active"),
        "{second}"
    );
    let mut offset = 0u64;
    let mut raw_bytes = Vec::new();
    let final_sha = loop {
        let chunk = exec_ok(
            &fix.service,
            13,
            json!({
                "action": "sessions-export-read",
                "threadId": thread_id,
                "exportId": export_id,
                "offset": offset,
            }),
        );
        if chunk["finished"] == json!(true) {
            break chunk["sha256"].as_str().expect("sha").to_owned();
        }
        let decoded = STANDARD
            .decode(chunk["data"].as_str().expect("b64"))
            .expect("valid b64");
        raw_bytes.extend_from_slice(&decoded);
        offset = chunk["nextOffset"].as_u64().expect("nextOffset");
    };
    assert_eq!(final_sha.len(), 64);
    assert!(!raw_bytes.is_empty());

    let cancel = |export_id: &str| json!({ "action": "sessions-export-cancel", "threadId": thread_id, "exportId": export_id });
    // Cancelling a finished export again succeeds; an unknown one does not.
    assert_eq!(
        exec_ok(&fix.service, 13, cancel(&export_id))["closed"],
        true
    );
    assert!(exec_err(&fix.service, 13, cancel(&Uuid::new_v4().to_string())).contains("unknown"));
    let next = exec_ok(
        &fix.service,
        13,
        json!({ "action": "sessions-export-start", "threadId": thread_id }),
    );
    let skipped = exec_err(
        &fix.service,
        13,
        json!({ "action": "sessions-export-read", "threadId": thread_id,
            "exportId": next["exportId"], "offset": 5 }),
    );
    assert!(skipped.contains("offset mismatch"), "{skipped}");
}

#[test]
fn providers_profiles_custom_acp_and_mcp_and_catalogs() {
    let fix = make_fixture();
    // Profile drivers & check-add & add & prepare & configure-checked & unset & remove
    let drivers = exec_ok(&fix.service, 5, json!({ "action": "providers-drivers" }));
    assert_eq!(drivers["drivers"].as_array().expect("d").len(), 6);

    let check = exec_ok(
        &fix.service,
        5,
        json!({
            "action": "providers-check-add",
            "profile": { "id": "work-devin", "driver": "devin", "displayName": "Work Devin" },
            "environmentNames": ["DEVIN_API_KEY"],
        }),
    );
    assert_eq!(check["checked"], json!(true));

    let _ = exec_ok(
        &fix.service,
        1,
        json!({
            "action": "providers-add",
            "profile": {
                "id": "work-devin",
                "driver": "devin",
                "displayName": "Work Devin",
                "environment": { "DEVIN_API_KEY": { "value": "secret-123", "sensitive": true } }
            }
        }),
    );
    let prep = exec_ok(
        &fix.service,
        3,
        json!({ "action": "providers-prepare-configuration", "instanceId": "work-devin" }),
    );
    let rev = prep["profileRevision"].as_str().expect("rev").to_owned();
    let _ = exec_ok(
        &fix.service,
        3,
        json!({
            "action": "providers-configure-checked",
            "instanceId": "work-devin",
            "expectedProfileRevision": rev,
            "displayName": "Updated Devin",
        }),
    );
    let err = exec_err(
        &fix.service,
        3,
        json!({
            "action": "providers-configure-checked",
            "instanceId": "work-devin",
            "expectedProfileRevision": rev,
            "displayName": "Stale Retry",
        }),
    );
    assert!(err.contains("changed"));

    let unset = exec_ok(
        &fix.service,
        2,
        json!({
            "action": "providers-unset-environment",
            "instanceId": "work-devin",
            "names": ["DEVIN_API_KEY"],
        }),
    );
    assert_eq!(unset["unset"], json!(["DEVIN_API_KEY"]));

    // Inventory projection
    let inv = exec_ok(
        &fix.service,
        17,
        json!({ "action": "providers-inventory", "refresh": false }),
    );
    assert_eq!(inv["observation"]["state"], json!("missing"));
    assert_eq!(inv["configurationScope"], json!("host"));
    assert_eq!(inv["profiles"].as_array().expect("p").len(), 1);

    let _ = exec_ok(
        &fix.service,
        2,
        json!({ "action": "providers-remove", "instanceId": "work-devin" }),
    );

    // Custom ACP lifecycle
    let _ = exec_ok(
        &fix.service,
        16,
        json!({
            "action": "custom-providers",
            "command": {
                "version": 1,
                "action": "add",
                "id": "my-acp",
                "displayName": "My ACP",
                "definition": { "binary": "/usr/local/bin/my-acp", "cwd": "project", "authMode": "none" },
                "environment": { "TOKEN": "fixture-token" }
            }
        }),
    );
    let c_insp = exec_ok(
        &fix.service,
        16,
        json!({
            "action": "custom-providers",
            "command": { "version": 1, "action": "inspect", "id": "my-acp" }
        }),
    );
    let c_rev = c_insp["agent"]["revision"]
        .as_str()
        .expect("crev")
        .to_owned();
    assert_eq!(c_insp["scope"], "custom-native-acp");
    assert_eq!(c_insp["agent"]["kind"], "acp-generic:my-acp");
    assert_eq!(c_insp["agent"]["environmentNames"], json!(["TOKEN"]));
    assert!(!c_insp.to_string().contains("fixture-token"), "{c_insp}");
    let saved = fix.service.read_settings_map().expect("settings");
    let instance = &saved["agentInstances"]["my-acp"];
    assert_eq!(instance["driver"], "acp-generic");
    assert_eq!(
        instance["config"]["environmentCommands"]["native"],
        json!({ "binary": "/usr/local/bin/my-acp" })
    );
    assert_ne!(instance["environment"]["TOKEN"]["value"], "fixture-token");
    let configured = exec_ok(
        &fix.service,
        16,
        json!({
            "action": "custom-providers",
            "command": { "version": 1, "action": "configure", "id": "my-acp",
                "expectedRevision": c_rev, "enabled": false, "environment": { "TOKEN": "" } }
        }),
    );
    assert_eq!(configured["agent"]["enabled"], false);
    assert_eq!(configured["agent"]["environmentNames"], json!([]));
    let remove = |revision: &str| {
        json!({
            "action": "custom-providers",
            "command": { "version": 1, "action": "remove", "id": "my-acp",
                "expectedRevision": revision }
        })
    };
    assert!(exec_err(&fix.service, 16, remove(&c_rev)).contains("registration changed"));
    let removed = exec_ok(
        &fix.service,
        16,
        remove(configured["agent"]["revision"].as_str().expect("rev")),
    );
    assert_eq!(removed["removed"], true);

    // MCP CRUD
    let chk = exec_ok(
        &fix.service,
        9,
        json!({ "action": "mcp-check-add", "serverId": "srv-1", "name": "demo-mcp" }),
    );
    assert_eq!(chk["checked"], json!(true));
    let _ = exec_ok(
        &fix.service,
        7,
        json!({
            "action": "mcp-add",
            "server": {
                "id": "srv-1",
                "name": "demo-mcp",
                "enabled": true,
                "timeoutMs": 5000,
                "disabledTools": [],
                "transport": { "type": "stdio", "command": "npx", "args": [], "env": { "SECRET": "val" } }
            }
        }),
    );
    let m_prep = exec_ok(
        &fix.service,
        7,
        json!({ "action": "mcp-prepare-configuration", "serverId": "srv-1" }),
    );
    let m_rev = m_prep["serverRevision"].as_str().expect("mrev").to_owned();
    let _ = exec_ok(
        &fix.service,
        7,
        json!({
            "action": "mcp-configure-checked",
            "expectedServerRevision": m_rev,
            "server": {
                "id": "srv-1",
                "name": "demo-mcp-v2",
                "enabled": true,
                "timeoutMs": 6000,
                "disabledTools": [],
                "transport": { "type": "http", "url": "https://mcp.example.com", "headers": {} }
            }
        }),
    );
    let _ = exec_ok(
        &fix.service,
        6,
        json!({ "action": "mcp-set-enabled", "serverId": "srv-1", "enabled": false }),
    );
    let _ = exec_ok(
        &fix.service,
        6,
        json!({ "action": "mcp-remove", "serverId": "srv-1" }),
    );

    // Catalogs & plugins
    let error = exec_err(
        &fix.service,
        12,
        json!({
            "action": "catalogs-add",
            "source": { "type": "git", "url": "https://example.com/plugins" }
        }),
    );
    assert!(error.contains("Supervisor runtime is unavailable"));
}

#[test]
fn catalog_sources_are_validated_before_the_supervisor() {
    let fix = make_fixture();
    let err = exec_err(
        &fix.service,
        12,
        json!({
            "action": "catalogs-add",
            "source": { "type": "git", "url": "http://insecure.example.com" }
        }),
    );
    assert!(err.contains("HTTPS"));

    let add = |path: &str| json!({ "action": "catalogs-add", "source": { "type": "local", "path": path } });
    assert!(exec_err(&fix.service, 12, add("catalog")).contains("absolute host path"));
    let root = fix.service.config.base_dir.join("catalog");
    let err = exec_err(&fix.service, 12, add(root.to_str().expect("utf8")));
    assert!(err.contains("Supervisor runtime is unavailable"));
}

#[test]
fn mcp_oauth_and_plugin_account_dispatch_matches_native_supervisor_methods() {
    let dir = TempDir::new().expect("tempdir");
    let base_dir = dir.path().to_path_buf();
    let db_path = base_dir.join("state.sqlite");
    let db = Arc::new(EmbeddedDb::open(&db_path).expect("db"));
    let settings = Arc::new(SettingsAuthority::open(&base_dir).expect("settings"));
    let auth = Arc::new(AuthStore::open(&base_dir.join("remote-access-auth.json")));
    let events = Arc::new(EventBus::new());
    let scrollback = Arc::new(crate::scrollback::TerminalScrollbackPersistence::new(
        Arc::clone(&db),
        crate::scrollback::TerminalScrollbackOptions::default(),
    ));
    let sessions = Arc::new(poracode_supervisor::SupervisorSessionRegistry::new());
    let native = Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
        base_dir.clone(),
        Arc::clone(&db),
        Arc::clone(&events),
        scrollback,
        sessions,
    ));
    let service = HostAdminService::new(
        HostAdminConfig {
            base_dir,
            database_path: db_path,
            profile_namespace: "test-profile".to_owned(),
            http_base_url: Some("http://127.0.0.1:43123".to_owned()),
        },
        Arc::clone(&db),
        Some(Arc::clone(&settings)),
        Some(auth),
        events,
        None,
    )
    .with_native_supervisor(native);

    // Seed an OAuth-capable HTTP MCP server in settings.
    let snap = settings.read_full().expect("settings");
    let mut patch = Map::new();
    patch.insert(
        "mcpServers".to_owned(),
        json!([{
            "id": "srv1",
            "name": "Test OAuth",
            "transport": {
                "type": "http",
                "url": "https://mcp.example.com/mcp",
                "auth": { "type": "oauth" }
            }
        }]),
    );
    settings
        .patch(
            patch,
            Some(snap.sequence),
            crate::settings_authority::SettingsWriteOptions::user_ui(),
        )
        .expect("patch mcp");

    // getMcpOauthStatus + clearMcpServerOauth dispatch through NativeSupervisor without unknown-method error.
    let status = exec_ok(
        &service,
        10,
        json!({ "action": "mcp-auth-status", "serverId": "srv1" }),
    );
    assert_eq!(status["usableCredentials"], json!(false));
    let rev = status["serverRevision"].as_str().expect("rev").to_owned();
    let logout = exec_ok(
        &service,
        10,
        json!({
            "action": "mcp-auth-logout",
            "serverId": "srv1",
            "expectedServerRevision": rev
        }),
    );
    assert_eq!(logout["loggedOut"], json!(true));

    // A thread without a live session is already retired.
    assert_eq!(
        service.retire_thread_runtime("nonexistent-thread"),
        Ok(true)
    );
}

#[test]
fn profile_removal_drops_the_settings_keyed_by_its_agent_kinds() {
    let fix = make_fixture();
    for id in ["work", "keep"] {
        let added = exec_ok(
            &fix.service,
            1,
            json!({
                "action": "providers-add",
                "profile": { "id": id, "driver": "cursor", "displayName": id }
            }),
        );
        assert_eq!(added, json!({ "profileId": id, "saved": true }));
    }
    let settings = fix.service.require_settings().expect("settings");
    let snapshot = settings.read_full().expect("snapshot");
    assert_eq!(
        snapshot.settings["agentInstances"]["work"]["driver"],
        "grok"
    );
    let patch = json!({
        "disabledAgents": ["cursor:work", "grok:keep"],
        "hiddenModels": { "grok:work-sdk": ["a"], "grok:keep-sdk": ["b"] },
        "providerOrder": ["grok:work", "claude"],
    });
    fix.service
        .patch_settings(
            patch.as_object().cloned().expect("patch"),
            snapshot.sequence,
        )
        .expect("saved");

    let removed = exec_ok(
        &fix.service,
        2,
        json!({ "action": "providers-remove", "instanceId": "work" }),
    );
    assert_eq!(removed, json!({ "removed": "work" }));
    let after = settings.read_full().expect("snapshot").settings;
    assert_eq!(after["disabledAgents"], json!(["grok:keep"]));
    assert_eq!(after["hiddenModels"], json!({ "grok:keep-sdk": ["b"] }));
    assert_eq!(after["providerOrder"], json!(["claude"]));
    assert!(after["agentInstances"].get("work").is_none());
}

#[test]
fn provider_summaries_omit_absent_fields_instead_of_sending_null() {
    let summary = super::providers::admin_provider_summary(&json!({
        "kind": "codex",
        "label": "Codex",
        "installed": true,
        "version": null,
        "authState": "authenticated",
        "secret": "not an admin field",
        "runtimeVariants": { "acp": {} },
    }));
    assert_eq!(
        summary,
        json!({
            "kind": "codex",
            "label": "Codex",
            "installed": true,
            "authState": "authenticated",
            "runtimes": ["acp"],
        })
    );
}

#[test]
fn a_current_status_cache_file_is_read_without_discovery() {
    use crate::native_supervisor::detection::status_cache::{
        STATUS_CACHE_VERSION, status_cache_path_for,
    };
    let fix = make_fixture();
    let path = status_cache_path_for(fix._dir.path());
    std::fs::create_dir_all(path.parent().expect("cache dir")).expect("cache dir");
    let env = if cfg!(windows) { "windows" } else { "posix" };
    let cache = json!({
        "version": STATUS_CACHE_VERSION,
        "windows": [{
            "kind": "codex", "label": "Codex", "installed": true,
            "authState": "authenticated", "envKind": env,
        }],
        "wsl": [],
    });
    std::fs::write(&path, cache.to_string()).expect("cache file");

    let inventory = exec_ok(
        &fix.service,
        17,
        json!({ "action": "providers-inventory", "refresh": false }),
    );
    assert_eq!(
        inventory["observation"],
        json!({ "source": "saved-cache", "state": "available", "version": STATUS_CACHE_VERSION })
    );
    assert_eq!(inventory["providers"][0]["kind"], "codex");
}

fn native_supervisor_fixture() -> TestFixture {
    let mut fix = make_fixture();
    let base_dir = fix._dir.path().to_path_buf();
    let events = Arc::new(EventBus::new());
    let native = crate::native_supervisor::NativeSupervisor::new_direct(
        base_dir.clone(),
        Arc::clone(&fix.db),
        Arc::clone(&events),
        Arc::new(crate::scrollback::TerminalScrollbackPersistence::new(
            Arc::clone(&fix.db),
            crate::scrollback::TerminalScrollbackOptions::default(),
        )),
        Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
    );
    fix.service = fix.service.with_native_supervisor(Arc::new(native));
    fix
}

#[test]
fn mcp_definitions_apply_schema_defaults_and_refuse_private_fields() {
    let fix = make_fixture();
    let add = |server: Value| json!({ "action": "mcp-add", "server": server });
    let server = json!({ "id": "a", "name": "docs",
        "transport": { "type": "stdio", "command": "docs-mcp" } });
    exec_ok(&fix.service, 7, add(server.clone()));
    let saved = fix.service.read_settings_map().expect("settings")["mcpServers"][0].clone();
    assert_eq!(saved["description"], "");
    assert_eq!(saved["enabled"], true);
    assert_eq!(saved["timeoutMs"], 30_000);
    assert_eq!(saved["transport"]["args"], json!([]));
    assert_eq!(saved["transport"]["env"], json!({}));

    assert!(exec_err(&fix.service, 7, add(server)).contains("already uses this ID"));
    let same_name = json!({ "id": "b", "name": "DOCS",
        "transport": { "type": "stdio", "command": "docs-mcp" } });
    assert!(exec_err(&fix.service, 7, add(same_name)).contains("already uses this name"));
    let redacted = json!({ "id": "c", "name": "masked", "transport": {
        "type": "stdio", "command": "x", "env": { "KEY": "\u{ab}redacted\u{bb}" } } });
    assert!(exec_err(&fix.service, 7, add(redacted)).contains("redaction markers"));
    let private = json!({ "id": "d", "name": "private", "credentialRef": "x",
        "transport": { "type": "stdio", "command": "x" } });
    assert!(exec_err(&fix.service, 7, add(private)).contains("Unsupported MCP definition"));
    let reserved = json!({ "id": "e", "name": "poracode",
        "transport": { "type": "stdio", "command": "x" } });
    assert!(exec_err(&fix.service, 7, add(reserved)).contains("Invalid MCP server name"));
}

/// An MCP server without sign-in metadata that registers any client.
fn oauth_server_url() -> String {
    use std::io::{Read as _, Write as _};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind MCP server");
    let address = listener.local_addr().expect("address");
    thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut request = Vec::new();
            let mut chunk = [0; 1024];
            // The registration has a JSON body, which can arrive after its headers.
            // Closing the connection before reading it would reset it.
            while !request.ends_with(b"}")
                && (request.starts_with(b"POST ") || !request.ends_with(b"\r\n\r\n"))
            {
                match stream.read(&mut chunk) {
                    Ok(read) if read > 0 => request.extend_from_slice(&chunk[..read]),
                    _ => break,
                }
            }
            let (status, body) = if request.starts_with(b"POST ") {
                ("201 Created", r#"{"client_id":"client"}"#)
            } else {
                ("404 Not Found", "")
            };
            let _ = write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    format!("http://{address}/mcp")
}

fn save_oauth_server(fix: &TestFixture) -> String {
    exec_ok(
        &fix.service,
        7,
        json!({ "action": "mcp-add", "server": { "id": "srv", "name": "oauth",
            "transport": { "type": "http", "url": oauth_server_url() } } }),
    );
    exec_ok(
        &fix.service,
        10,
        json!({ "action": "mcp-auth-status", "serverId": "srv" }),
    )["serverRevision"]
        .as_str()
        .expect("revision")
        .to_owned()
}

#[test]
fn mcp_login_is_cancelled_when_the_caller_disconnects_or_cancels() {
    let fix = native_supervisor_fixture();
    let revision = save_oauth_server(&fix);
    let command = |action: &str, operation: &str| {
        json!({ "action": action, "operationId": operation, "serverId": "srv",
            "expectedServerRevision": revision })
    };

    let gone = "11111111-1111-4111-8111-111111111111";
    let started = exec_ok(&fix.service, 11, command("mcp-auth-start", gone));
    assert_eq!(started["authorization"]["status"], "redirect", "{started}");
    assert_eq!(
        started["target"],
        json!({ "scope": "saved-user", "serverId": "srv" })
    );
    let began = Instant::now();
    let disconnects = || {
        if began.elapsed() > Duration::from_millis(300) {
            return Err("The caller disconnected.".to_owned());
        }
        Ok(())
    };
    let reply = fix.service.execute_request(
        &json!({ "adminVersion": 11, "command": command("mcp-auth-wait", gone) }),
        &disconnects,
    );
    let text = reply.map_or_else(|error| error, |reply| reply.to_string());
    assert!(text.contains("The caller disconnected."), "{text}");
    assert!(!text.contains("retirement was not confirmed"), "{text}");
    assert!(began.elapsed() < Duration::from_secs(20));

    let cancelled = "22222222-2222-4222-8222-222222222222";
    exec_ok(&fix.service, 11, command("mcp-auth-start", cancelled));
    let service = &fix.service;
    let waited = thread::scope(|scope| {
        let waiter = scope.spawn(|| exec_ok(service, 11, command("mcp-auth-wait", cancelled)));
        thread::sleep(Duration::from_millis(300));
        let receipt = exec_ok(
            service,
            11,
            json!({ "action": "integration-auth-cancel", "operationId": cancelled }),
        );
        assert_eq!(receipt["cancelled"], true);
        waiter.join().expect("waiter")
    });
    assert_eq!(
        waited["authorization"],
        json!({ "status": "error", "message": "Sign-in was canceled." })
    );
}
