//! Engine tests with made-up agents. Every file lives in a temporary folder.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::installation::{Installation, digest, entry_digest};
use super::*;

mod editing;

const STRICT: ConfigFormat = ConfigFormat::Json(JsonFormat {
    comments: false,
    tables: &["mcpServers"],
    defaults: &[],
});
static JSONC: ConfigFormat = ConfigFormat::Json(JsonFormat {
    comments: true,
    tables: &["mcpServers"],
    defaults: &[],
});
static TOML: ConfigFormat = ConfigFormat::Toml(TomlFormat {
    table: "mcp_servers",
});

fn transport_entry(server: &UserMcpServer) -> Result<Value, &'static str> {
    serde_json::to_value(&server.transport).map_err(|_| "unrepresentable")
}

static PLAIN: NativeMcpSupport = NativeMcpSupport {
    config_path: |_| None,
    format: STRICT,
    entry: transport_entry,
    profiles: None,
};

/// A temporary folder by its real name, so no linked ancestor is refused.
struct Folder {
    _temp: tempfile::TempDir,
    root: PathBuf,
}

impl Folder {
    fn new() -> Self {
        let temp = tempfile::tempdir().expect("temporary folder");
        let root = if cfg!(windows) {
            temp.path().to_path_buf()
        } else {
            temp.path().canonicalize().expect("real path")
        };
        Self { _temp: temp, root }
    }

    fn config(&self) -> PathBuf {
        self.root.join("provider").join("config.json")
    }

    fn write_config(&self, text: &str) {
        fs::create_dir_all(self.root.join("provider")).expect("folder");
        fs::write(self.config(), text).expect("config");
    }

    fn read_config(&self) -> String {
        fs::read_to_string(self.config()).expect("config")
    }

    fn installation(&self, format: &'static ConfigFormat) -> Installation<'static> {
        Installation::new(self.config(), format, &self.root.join("app"), None)
            .expect("installation")
    }
}

fn apply_entries(
    installation: &Installation<'_>,
    additions: &[(&str, Value)],
    removals: &[&str],
) -> Result<(), String> {
    let additions: Vec<_> = additions
        .iter()
        .map(|(name, entry)| ((*name).to_owned(), entry.clone()))
        .collect();
    let removals: Vec<_> = removals.iter().map(|name| (*name).to_owned()).collect();
    installation.apply(&installation.snapshot()?.revision, &additions, &removals)
}

fn owned(installation: &Installation<'_>) -> Vec<String> {
    installation.snapshot().expect("snapshot").owned
}

fn saved(name: &str) -> Value {
    json!({
        "id": "id",
        "name": name,
        "enabled": true,
        "description": "",
        "timeoutMs": 30_000,
        "transport": { "type": "stdio", "command": "node", "args": [], "env": {} },
    })
}

#[test]
fn inspection_creates_nothing() {
    let folder = Folder::new();
    assert!(owned(&folder.installation(&JSONC)).is_empty());
    assert!(!folder.root.join("provider").exists());
    assert!(!folder.root.join("app").exists());
}

#[test]
fn preserves_other_settings_and_keeps_secrets_out_of_the_manifest() {
    let folder = Folder::new();
    folder.write_config(
        "{\n // keep this comment\n \"unrelated\": true, \"mcpServers\": {\"existing\": {\"command\":\"keep\"}}\n}",
    );
    let installation = folder.installation(&JSONC);
    let entry = json!({ "command": "node", "env": { "TOKEN": "private-value" } });
    apply_entries(&installation, &[("proof", entry)], &[]).expect("install");
    assert_eq!(owned(&installation), ["proof"]);
    let manifest = fs::read_to_string(installation.manifest_path()).expect("manifest");
    assert!(!manifest.contains("private-value"));
    apply_entries(&installation, &[], &["proof"]).expect("remove");
    let entries = installation.snapshot().expect("snapshot").entries;
    assert_eq!(
        Value::Object(entries),
        json!({ "existing": { "command": "keep" } })
    );
    assert!(folder.read_config().contains("// keep this comment"));
    let manifest = fs::read_to_string(installation.manifest_path()).expect("manifest");
    let manifest: Value = serde_json::from_str(&manifest).expect("json");
    assert_eq!(manifest["entries"], json!({}));
}

#[test]
fn leaves_an_existing_entry_without_acquiring_it() {
    let folder = Folder::new();
    let text = r#"{"mcpServers":{"proof":{"command":"user"}}}"#;
    folder.write_config(text);
    let installation = folder.installation(&JSONC);
    let error = apply_entries(&installation, &[("proof", json!({"command":"new"}))], &[])
        .expect_err("refused");
    assert!(error.contains("not owned"));
    assert!(!installation.manifest_path().exists());
    assert_eq!(folder.read_config(), text);
}

#[test]
fn preserves_an_entry_the_user_edited() {
    let folder = Folder::new();
    let installation = folder.installation(&JSONC);
    let entry = json!({ "command": "original" });
    apply_entries(&installation, &[("proof", entry)], &[]).expect("install");
    folder.write_config(r#"{"mcpServers":{"proof":{"command":"edited"}}}"#);
    assert_eq!(
        installation.snapshot().expect("snapshot").modified,
        ["proof"]
    );
    let error = apply_entries(&installation, &[], &["proof"]).expect_err("refused");
    assert!(error.contains("not owned"));
    assert!(folder.read_config().contains("edited"));
}

#[test]
fn rejects_a_stale_preview() {
    let folder = Folder::new();
    folder.write_config("{}");
    let installation = folder.installation(&JSONC);
    let revision = installation.snapshot().expect("snapshot").revision;
    folder.write_config(r#"{"changed":true}"#);
    let error = installation
        .apply(&revision, &[("proof".to_owned(), json!({}))], &[])
        .expect_err("stale");
    assert!(error.contains("changed"));
    assert!(!installation.manifest_path().exists());
}

#[test]
fn rejects_duplicate_keys_and_unknown_manifests() {
    let folder = Folder::new();
    folder.write_config(r#"{"mcpServers":{},"mcpServers":{}}"#);
    let installation = folder.installation(&JSONC);
    let error = installation.snapshot().map(|_| ()).expect_err("duplicate");
    assert!(error.contains("Duplicate"));
    folder.write_config("{}");
    fs::create_dir_all(folder.root.join("app").join("native-mcp-config")).expect("folder");
    let path = installation.config_path();
    for manifest in [
        json!({"version": 0, "configPath": path, "entries": {}}),
        json!({"version": 1, "configPath": "elsewhere", "entries": {}}),
        json!({"version": 1, "configPath": path, "entries": {"a": []}}),
        json!({"version": 1, "configPath": path, "entries": {"a": ["nope"]}}),
    ] {
        fs::write(installation.manifest_path(), manifest.to_string()).expect("manifest");
        assert!(installation.snapshot().is_err(), "{manifest}");
    }
}

#[test]
fn removes_owned_servers_with_object_member_names() {
    for name in ["constructor", "toString"] {
        let folder = Folder::new();
        let installation = folder.installation(&JSONC);
        apply_entries(&installation, &[(name, json!({"command":"node"}))], &[]).expect("install");
        assert_eq!(owned(&installation), [name]);
        apply_entries(&installation, &[], &[name]).expect("remove");
        assert!(
            !installation
                .snapshot()
                .expect("snapshot")
                .entries
                .contains_key(name)
        );
    }
}

#[test]
fn rejects_a_reserved_key_before_creating_files() {
    let folder = Folder::new();
    let installation = folder.installation(&JSONC);
    let error = apply_entries(
        &installation,
        &[("__proto__", json!({"command":"node"}))],
        &[],
    )
    .expect_err("refused");
    assert!(error.contains("Unsupported native configuration key"));
    assert!(!folder.config().exists());
    assert!(!installation.manifest_path().exists());
}

#[test]
fn an_interrupted_update_still_owns_either_version() {
    let folder = Folder::new();
    let installation = folder.installation(&JSONC);
    let entry = json!({ "command": "one" });
    apply_entries(&installation, &[("proof", entry.clone())], &[]).expect("install");
    let next = json!({ "command": "two" });
    fs::write(
        installation.manifest_path(),
        json!({
            "version": 1,
            "configPath": installation.config_path(),
            "entries": { "proof": [entry_digest(&next), entry_digest(&entry)] },
        })
        .to_string(),
    )
    .expect("journal");
    assert_eq!(owned(&installation), ["proof"]);
    folder.write_config(&json!({ "mcpServers": { "proof": next } }).to_string());
    assert_eq!(owned(&installation), ["proof"]);
}

#[cfg(unix)]
#[test]
fn does_not_replace_a_link_or_its_target() {
    let folder = Folder::new();
    folder.write_config("{}");
    let target = folder.root.join("original.json");
    fs::write(&target, "{}").expect("target");
    fs::remove_file(folder.config()).expect("remove");
    std::os::unix::fs::symlink("../original.json", folder.config()).expect("link");
    let installation = folder.installation(&JSONC);
    let error = apply_entries(&installation, &[("proof", json!({}))], &[]).expect_err("refused");
    assert!(error.contains("symbolic"));
    assert_eq!(fs::read_to_string(target).expect("target"), "{}");
}

#[cfg(unix)]
#[test]
fn writes_private_files() {
    use std::os::unix::fs::PermissionsExt;
    let folder = Folder::new();
    let installation = folder.installation(&JSONC);
    apply_entries(&installation, &[("proof", json!({"command":"node"}))], &[]).expect("install");
    let mode = |path: &Path| fs::metadata(path).expect("metadata").permissions().mode() & 0o777;
    assert_eq!(mode(&folder.config()), 0o600);
    assert_eq!(mode(installation.manifest_path()), 0o600);
    assert_eq!(mode(&folder.root.join("provider")), 0o700);
}

#[cfg(windows)]
#[test]
fn writes_private_files() {
    use std::os::windows::fs::OpenOptionsExt;
    let folder = Folder::new();
    folder.write_config("{}");
    let installation = folder.installation(&JSONC);
    apply_entries(&installation, &[("proof", json!({"command":"node"}))], &[]).expect("install");
    for path in [folder.config().as_path(), installation.manifest_path()] {
        let file = fs::OpenOptions::new()
            .read(true)
            // READ_CONTROL
            .access_mode(0x0002_0000)
            .open(path)
            .expect("open");
        crate::windows_file::tests::assert_private_acl(&file).expect("owner only");
    }
}

/// A distribution's files are restricted from inside it, before content.
#[test]
fn restricts_an_empty_file_before_writing_it() {
    let folder = Folder::new();
    let seen_by_confine = Arc::new(std::sync::Mutex::new(Vec::new()));
    let record = Arc::clone(&seen_by_confine);
    let confine = move |path: &Path, mode: &str| {
        let length = if path.is_file() {
            fs::metadata(path).map_err(|e| e.to_string())?.len()
        } else {
            0
        };
        record.lock().expect("lock").push((mode.to_owned(), length));
        Ok(())
    };
    let installation = Installation::new(
        folder.config(),
        &JSONC,
        &folder.root.join("app"),
        Some(&confine),
    )
    .expect("installation");
    apply_entries(&installation, &[("proof", json!({"command":"node"}))], &[]).expect("install");
    assert_eq!(
        *seen_by_confine.lock().expect("lock"),
        [("700".to_owned(), 0), ("600".to_owned(), 0)]
    );
    assert_eq!(owned(&installation), ["proof"]);

    let refuse = |_: &Path, _: &str| Err("cannot protect".to_owned());
    let installation = Installation::new(
        folder.config(),
        &JSONC,
        &folder.root.join("app"),
        Some(&refuse),
    )
    .expect("installation");
    let before = folder.read_config();
    assert!(apply_entries(&installation, &[("other", json!({}))], &[]).is_err());
    assert_eq!(folder.read_config(), before);
    let left: Vec<_> = fs::read_dir(folder.root.join("provider"))
        .expect("folder")
        .map(|entry| entry.expect("entry").file_name())
        .collect();
    assert_eq!(left, ["config.json"]);
}

/// Vectors from the previous implementation: `JSON.stringify` of the value
/// with keys sorted, hashed with SHA-256.
#[test]
fn digests_match_the_previous_implementation() {
    let sample = r#"{"b":[0.1,1.0,-0,1e21,1e20,1e-7,1e-6,123456789012345678,-2.5,1.5e300,1e999],"10":true,"2":null,"01":"x","a":"q\"\\\/\b\f\n\r\t\u0001\u007f é \u2028","Z":{},"😀":1,"￿":2}"#;
    let value = super::jsonc::parse(sample, false)
        .map(|node| node.to_value())
        .expect("sample");
    assert_eq!(
        entry_digest(&value),
        "a31e228c2db145db1d276ac881c1b19f0cde029e39f93f8d11d9bb15c2ae8237"
    );
    assert_eq!(
        entry_digest(&json!({"command": "node", "args": ["a"], "env": {"B": "2", "A": "1"}})),
        "a9d5464c052c0039985c70d2cafcb295abb5cbdc8ee74dd130b189af125dc923"
    );
    assert_eq!(
        digest(r"C:\x\config.json"),
        "c0fc147911cb09d7642e17a2a169dcfd07d7a5e145ec2f94dbaf8df9376d5d1b"
    );
}

/// What `smol-toml` 's writer and the previous manifest recorded for one
/// installed server.
const EARLIER_TOML: &str = "# keep this\n[models]\ndefault = \"my-model\"\n# BEGIN Poracode MCP c1cda26362828b69\n[mcp_servers.proof]\ncommand = \"node\"\nargs = [ \"server.mjs\" ]\nstartup_timeout_sec = 45\ntool_timeout_sec = 45\n\n[mcp_servers.proof.env]\nFIXTURE = \"value\"\n# END Poracode MCP c1cda26362828b69\n";
const EARLIER_TOML_DIGEST: &str =
    "a3fd1fb89adffe4183aefb8c3c4826b29f02ec6f38729a00d25f849aedca9322";

fn toml_server() -> Value {
    json!({
        "command": "node",
        "args": ["server.mjs"],
        "env": { "FIXTURE": "value" },
        "startup_timeout_sec": 45,
        "tool_timeout_sec": 45,
    })
}

#[test]
fn keeps_ownership_recorded_by_the_previous_implementation() {
    let folder = Folder::new();
    folder.write_config(EARLIER_TOML);
    let installation = folder.installation(&TOML);
    let manifest = |value: &str| {
        fs::create_dir_all(folder.root.join("app").join("native-mcp-config")).expect("folder");
        fs::write(
            installation.manifest_path(),
            json!({
                "version": 1,
                "configPath": installation.config_path(),
                "entries": { "proof": [value] },
            })
            .to_string(),
        )
        .expect("manifest");
    };
    manifest(EARLIER_TOML_DIGEST);
    assert_eq!(owned(&installation), ["proof"]);
    apply_entries(&installation, &[], &["proof"]).expect("remove");
    assert_eq!(
        folder.read_config(),
        "# keep this\n[models]\ndefault = \"my-model\"\n"
    );
}

#[test]
fn writes_marked_toml_blocks_and_refuses_edited_ones() {
    let folder = Folder::new();
    let user = "# keep this\n[models]\ndefault = \"my-model\"\n";
    folder.write_config(user);
    let installation = folder.installation(&TOML);
    apply_entries(&installation, &[("proof", toml_server())], &[]).expect("install");
    assert_eq!(folder.read_config(), EARLIER_TOML);
    // Updating an owned block replaces it in place of a second copy.
    apply_entries(&installation, &[("proof", toml_server())], &[]).expect("update");
    assert_eq!(folder.read_config(), EARLIER_TOML);
    let edited = EARLIER_TOML.replace("command = \"node\"", "# my comment\ncommand = \"node\"");
    folder.write_config(&edited);
    assert_eq!(
        installation.snapshot().expect("snapshot").modified,
        ["proof"]
    );
    let error = apply_entries(&installation, &[], &["proof"]).expect_err("refused");
    assert!(error.contains("not owned"));
    assert_eq!(folder.read_config(), edited);
}

#[test]
fn keeps_line_endings_and_quotes_dotted_toml_names() {
    let folder = Folder::new();
    folder.write_config("# mine\r\n");
    let installation = folder.installation(&TOML);
    let entry = json!({
        "url": "https://example.test/\"a\"",
        "headers": { "X Y": "line\ttab\u{1}" },
    });
    apply_entries(&installation, &[("a.b", entry.clone())], &[]).expect("install");
    let text = folder.read_config();
    assert!(text.contains("[mcp_servers.\"a.b\"]\r\n"));
    assert!(!text.replace("\r\n", "").contains('\n'));
    assert_eq!(
        installation.snapshot().expect("snapshot").entries["a.b"]["value"],
        entry
    );
    apply_entries(&installation, &[], &["a.b"]).expect("remove");
    assert_eq!(folder.read_config(), "# mine\r\n");
}

#[test]
fn refuses_ambiguous_toml() {
    for text in [
        "mcp_servers = 1\n",
        "[mcp_servers.a]\nx = 1\n[mcp_servers.a]\n",
        "# BEGIN Poracode MCP c1cda26362828b69\n[mcp_servers.proof]\n",
        "[mcp_servers.__proto__]\nx = 1\n",
    ] {
        let folder = Folder::new();
        folder.write_config(text);
        let installation = folder.installation(&TOML);
        assert!(
            apply_entries(&installation, &[("proof", toml_server())], &[]).is_err(),
            "{text}"
        );
        assert_eq!(folder.read_config(), text);
    }
    // Markers around someone else's table are not Poracode's to replace.
    let folder = Folder::new();
    let text = "# BEGIN Poracode MCP c1cda26362828b69\n[other]\nx = 1\n# END Poracode MCP c1cda26362828b69\n";
    folder.write_config(text);
    let installation = folder.installation(&TOML);
    assert!(apply_entries(&installation, &[("proof", toml_server())], &[]).is_err());
    assert_eq!(folder.read_config(), text);
    // An inline table cannot take another server.
    let folder = Folder::new();
    folder.write_config("mcp_servers = { a = { command = \"x\" } }\n");
    let installation = folder.installation(&TOML);
    let error =
        apply_entries(&installation, &[("proof", toml_server())], &[]).expect_err("cannot extend");
    assert!(!error.contains("command"));
}

fn status_of(installation: &Installation<'_>, servers: &[Value]) -> Value {
    inspect(&PLAIN, installation, servers)
}

fn selection(status: &Value, install: &[&str], remove: &[&str]) -> Selection {
    Selection {
        revision: status["revision"].as_str().expect("revision").to_owned(),
        install_ids: install.iter().map(|id| (*id).to_owned()).collect(),
        remove_names: remove.iter().map(|name| (*name).to_owned()).collect(),
    }
}

fn keep(_: &mut Value) -> Result<(), String> {
    Ok(())
}

#[test]
fn installs_selected_servers_and_removes_them_after_the_source_is_gone() {
    let folder = Folder::new();
    let installation = folder.installation(&JSONC);
    let servers = [saved("proof")];
    let status = status_of(&installation, &servers);
    assert_eq!(status["installedNames"], json!([]));
    let chosen = selection(&status, &["id"], &[]);
    assert_eq!(
        apply(&PLAIN, &installation, &servers, &chosen, &keep),
        Ok(true)
    );
    let status = status_of(&installation, &[]);
    assert_eq!(status["installedNames"], json!(["proof"]));
    let chosen = selection(&status, &[], &["proof"]);
    apply(&PLAIN, &installation, &[], &chosen, &keep).expect("remove");
    assert_eq!(
        installation.snapshot().expect("snapshot").entries,
        Map::new()
    );
}

#[test]
fn rejects_stale_previews_unknown_ids_and_unowned_removals() {
    let folder = Folder::new();
    let installation = folder.installation(&JSONC);
    let servers = [saved("proof")];
    let status = status_of(&installation, &servers);
    let mut changed = servers.clone();
    changed[0]["transport"]["command"] = json!("changed");
    let error = apply(
        &PLAIN,
        &installation,
        &changed,
        &selection(&status, &["id"], &[]),
        &keep,
    )
    .expect_err("stale");
    assert!(error.contains("changed"));
    let error = apply(
        &PLAIN,
        &installation,
        &servers,
        &selection(&status, &["unknown"], &[]),
        &keep,
    )
    .expect_err("unknown");
    assert!(error.contains("cannot be installed"));
    let error = apply(
        &PLAIN,
        &installation,
        &servers,
        &selection(&status, &[], &["unknown"]),
        &keep,
    )
    .expect_err("unowned");
    assert!(error.contains("removal"));
    assert!(!folder.config().exists());
}

#[test]
fn rejects_a_native_edit_made_after_the_preview_was_validated() {
    let folder = Folder::new();
    let installation = folder.installation(&JSONC);
    let servers = [saved("proof")];
    let status = status_of(&installation, &servers);
    // Secrets are opened between validating the preview and committing.
    let edit = |_: &mut Value| {
        folder.write_config(r#"{"external":true}"#);
        Ok(())
    };
    let error = apply(
        &PLAIN,
        &installation,
        &servers,
        &selection(&status, &["id"], &[]),
        &edit,
    )
    .expect_err("changed");
    assert!(error.contains("changed"));
    assert_eq!(folder.read_config(), r#"{"external":true}"#);
}

#[test]
fn describes_candidates_without_exposing_more_than_the_origin() {
    let folder = Folder::new();
    folder.write_config(r#"{"mcpServers":{"taken":{"command":"user"}}}"#);
    let installation = folder.installation(&JSONC);
    let mut http = saved("web");
    http["id"] = json!("web");
    http["transport"] = json!({"type": "http", "url": "https://example.test:8443/p?key=hidden"});
    let mut off = saved("off");
    off["id"] = json!("off");
    off["enabled"] = json!(false);
    let mut taken = saved("taken");
    taken["id"] = json!("taken");
    let mut twice = saved("twice");
    twice["id"] = json!("twice-1");
    let mut again = saved("twice");
    again["id"] = json!("twice-2");
    let status = status_of(&installation, &[http, off, taken, twice, again]);
    let candidate = |id: &str| {
        status["candidates"]
            .as_array()
            .expect("candidates")
            .iter()
            .find(|candidate| candidate["id"] == id)
            .expect("candidate")
            .clone()
    };
    assert_eq!(
        candidate("web"),
        json!({
            "id": "web",
            "name": "web",
            "target": "https://example.test:8443",
            "eligible": true,
            "conflict": false,
            "installed": false,
        })
    );
    assert_eq!(candidate("off")["eligible"], false);
    assert_eq!(candidate("taken")["conflict"], true);
    assert_eq!(candidate("twice-1")["eligible"], false);
    assert_eq!(candidate("twice-2")["eligible"], false);
    assert!(!status.to_string().contains("hidden"));
}

#[test]
fn reports_an_unreadable_config_without_its_contents() {
    let folder = Folder::new();
    folder.write_config("{ secret-token ");
    let status = status_of(&folder.installation(&JSONC), &[saved("proof")]);
    assert_eq!(
        status,
        json!({
            "supported": true,
            "issue": "invalid-config",
            "candidates": [],
            "installedNames": [],
            "modifiedNames": [],
        })
    );
}
