//! The native setup methods end to end, against a made-up home folder.

use std::fs;
use std::path::PathBuf;

use super::*;
use crate::native_supervisor::mcp::native_setup::service::HostEnvironment;
use crate::settings_authority::{SettingsAuthority, SettingsWriteOptions};

struct Host {
    root: PathBuf,
    settings: Arc<SettingsAuthority>,
    service: McpService,
    // Dropped last: Windows cannot delete a folder with open files in it.
    _temp: tempfile::TempDir,
}

impl Host {
    fn new(settings: Value) -> Self {
        let temp = tempfile::tempdir().expect("temporary folder");
        // The real name, so that no linked ancestor is refused.
        let root = if cfg!(windows) {
            temp.path().to_path_buf()
        } else {
            temp.path().canonicalize().expect("real path")
        };
        let base = root.join("app");
        fs::create_dir_all(&base).expect("base");
        let db = EmbeddedDb::open(&base.join("state.sqlite")).expect("db");
        let authority = Arc::new(SettingsAuthority::open(&base).expect("settings"));
        let service = McpService::new(base, Arc::new(db), Arc::new(EventBus::new()))
            .with_settings(Arc::clone(&authority));
        let host = Self {
            _temp: temp,
            root,
            settings: authority,
            service,
        };
        host.save(settings);
        host
    }

    fn save(&self, settings: Value) {
        let patch = settings.as_object().expect("object").clone();
        self.settings
            .patch(patch, None, SettingsWriteOptions::user_ui())
            .expect("saved settings");
    }

    fn call(&self, params: &Value, apply: bool) -> Result<Value, String> {
        let home = self.root.to_string_lossy().into_owned();
        let host = HostEnvironment {
            windows: cfg!(windows),
            variable: &|name| matches!(name, "HOME" | "USERPROFILE").then(|| home.clone()),
            wsl_home: &|_| None,
        };
        if apply {
            self.service.change_native_mcp(params, &host)
        } else {
            self.service.native_mcp_status(params, &host)
        }
    }
}

fn request(kind: &str) -> Value {
    json!({ "agentKind": kind, "env": { "kind": "native" } })
}

#[test]
fn other_agents_answer_unsupported() {
    let host = Host::new(json!({"agentInstances": {"work": {"driver": "claude"}}}));
    for kind in [
        "claude",
        "codex",
        "gemini",
        "cursor",
        "opencode",
        "grok:missing",
        "grok:work",
        "fx:work",
    ] {
        assert_eq!(
            host.call(&request(kind), false).expect("status"),
            json!({
                "supported": false,
                "candidates": [],
                "installedNames": [],
                "modifiedNames": [],
            }),
            "{kind}"
        );
    }
}

#[test]
fn installs_with_opened_secrets_and_only_on_request() {
    let host = Host::new(json!({}));
    // Sealed under this host's key, as saved settings hold it.
    let sealed = host.service.secrets().seal("opened-value").expect("seal");
    assert_ne!(sealed, "opened-value");
    let server = json!({
        "id": "id",
        "name": "proof",
        "enabled": true,
        "timeoutMs": 30_000,
        "transport": {
            "type": "stdio",
            "command": "node",
            "args": [],
            "env": { "TOKEN": sealed },
        },
    });
    host.save(json!({ "mcpServers": [server] }));
    let config = host.root.join(".fx").join("mcp.json");
    let status = host.call(&request("fx"), false).expect("status");
    assert_eq!(status["configPath"], config.to_string_lossy().as_ref());
    assert!(!config.exists());
    assert!(!status.to_string().contains("opened-value"));

    let mut params = request("fx");
    params["revision"] = status["revision"].clone();
    params["installIds"] = json!(["id"]);
    params["removeNames"] = json!([]);
    let status = host.call(&params, true).expect("apply");
    assert_eq!(status["installedNames"], json!(["proof"]));
    let text = fs::read_to_string(&config).expect("config");
    assert!(text.contains("opened-value"));
    assert!(!status.to_string().contains("opened-value"));
    let error = host.call(&params, true).expect_err("stale");
    assert!(error.contains("refresh"));
}

#[test]
fn rejects_malformed_selections() {
    let host = Host::new(json!({}));
    let mut params = request("fx");
    params["revision"] = json!("r");
    params["installIds"] = json!([1]);
    params["removeNames"] = json!([]);
    assert!(host.call(&params, true).is_err());
    assert!(host.call(&json!({"agentKind": "fx"}), false).is_err());
}
