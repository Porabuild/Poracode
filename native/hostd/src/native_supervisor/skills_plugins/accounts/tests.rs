#![allow(clippy::unwrap_used)]

use std::sync::Arc;

use super::*;
use crate::db::EmbeddedDb;
use crate::events::EventBus;

struct Fixture {
    plugins: SkillsPluginsService,
    // Dropped last: Windows cannot delete a folder with open files in it.
    dir: tempfile::TempDir,
}

/// A user plugin whose one server is a closed loopback port: no request leaves
/// the machine and no sign-in can start.
fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("plugins").join("demo");
    fs::create_dir_all(&root).unwrap();
    fs::write(
        root.join("plugin.json"),
        r#"{"name":"demo","version":"1.0.0","description":"Demo"}"#,
    )
    .unwrap();
    fs::write(
        root.join("mcp.json"),
        r#"{"mcpServers":{"docs":{"type":"streamable-http","url":"http://127.0.0.1:9/mcp"}}}"#,
    )
    .unwrap();
    let events = Arc::new(EventBus::new());
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
    let mcp = Arc::new(McpService::new(
        dir.path().to_path_buf(),
        db,
        Arc::clone(&events),
    ));
    let plugins =
        SkillsPluginsService::new(dir.path().to_path_buf(), events).with_mcp(Arc::clone(&mcp));
    Fixture { dir, plugins }
}

fn account(id: &str, selected: bool) -> Account {
    Account {
        id: id.to_owned(),
        plugin_name: "demo".to_owned(),
        server_name: "docs".to_owned(),
        label: id.to_owned(),
        selected,
        url: "http://127.0.0.1:9/mcp".to_owned(),
    }
}

impl Fixture {
    fn save(&self, accounts: Vec<Account>, signed_in: &[&Account]) {
        let store = Store {
            version: STORE_VERSION,
            accounts,
        };
        write_store(self.dir.path(), &store).unwrap();
        let tokens: Map<String, Value> = signed_in
            .iter()
            .map(|account| {
                let entry = json!({
                    "accessToken": format!("token-{}", account.id),
                    "tokenEndpoint": "http://127.0.0.1:9/token",
                    "savedAtMs": 1,
                });
                (account.credential_key(), entry)
            })
            .collect();
        fs::write(
            self.dir.path().join("mcp-oauth.json"),
            json!({ "version": 1, "servers": tokens }).to_string(),
        )
        .unwrap();
    }

    fn call(&self, action: &str, account: &str) -> Result<Value, String> {
        self.plugins.dispatch(
            "pluginAccounts",
            &json!({ "action": action, "pluginName": "demo",
                     "serverName": "docs", "accountId": account }),
        )
    }

    fn launch_headers(&self) -> Option<BTreeMap<String, String>> {
        let mut servers = vec![UserMcpServer {
            id: "plugin:demo:docs".to_owned(),
            name: "demo.docs".to_owned(),
            timeout_ms: 30_000,
            disabled_tools: Vec::new(),
            approval_mode: None,
            transport: UserMcpTransport::Http {
                url: "http://127.0.0.1:9/mcp".to_owned(),
                headers: BTreeMap::new(),
            },
        }];
        let mcp = self.plugins.mcp.clone().unwrap();
        authorize_launch(self.dir.path(), &mut servers, |keys| {
            mcp.valid_tokens_for_keys(keys)
        });
        match servers.pop()?.transport {
            UserMcpTransport::Http { headers, .. } => Some(headers),
            _ => None,
        }
    }
}

#[test]
fn a_sign_in_that_cannot_start_leaves_no_account() {
    let fixture = fixture();
    let reply = fixture
        .plugins
        .dispatch(
            "pluginAccounts",
            &json!({ "action": "begin", "pluginName": "demo",
                     "serverName": "docs", "label": "Work" }),
        )
        .unwrap();
    assert_eq!(reply["authorization"]["status"], "error");
    assert_eq!(reply["accounts"], json!([]));
    assert!(reply.get("accountId").is_none());
}

#[test]
fn only_a_signed_in_account_can_be_selected_and_reaches_launches() {
    let fixture = fixture();
    let (first, second) = (account("first", true), account("second", false));
    fixture.save(vec![first.clone(), second.clone()], &[]);

    let error = fixture.call("select", "second").unwrap_err();
    assert_eq!(error, "Sign in before selecting this account.");
    // The selected account has no token: the server is not borrowed or sent bare.
    assert_eq!(fixture.launch_headers(), None);

    fixture.save(vec![first, second.clone()], &[&second]);
    let reply = fixture.call("select", "second").unwrap();
    assert_eq!(reply["accounts"][1]["status"], "connected");
    assert_eq!(reply["accounts"][1]["selected"], true);
    assert_eq!(
        fixture.launch_headers().unwrap()["Authorization"],
        "Bearer token-second"
    );

    let reply = fixture.call("logout", "second").unwrap();
    assert_eq!(reply["accounts"][1]["status"], "disconnected");
    assert_eq!(fixture.launch_headers(), None);
}

#[test]
fn a_server_without_accounts_is_launched_as_declared() {
    let fixture = fixture();
    assert_eq!(fixture.launch_headers(), Some(BTreeMap::new()));
}

#[test]
fn removing_a_plugin_forgets_its_tokens() {
    let fixture = fixture();
    let first = account("first", true);
    fixture.save(vec![first.clone()], &[&first]);
    fixture.plugins.remove_plugin_accounts("demo").unwrap();
    let mcp = fixture.plugins.mcp.clone().unwrap();
    assert_eq!(
        mcp.credential_status(&first.credential_key()).0,
        "disconnected"
    );
}

#[test]
fn controlled_authentication_signs_in_a_plugin_account() {
    let fixture = fixture();
    let mcp = fixture.plugins.mcp.clone().unwrap();
    let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = std::sync::Arc::clone(&requests);
    mcp.set_plugin_sign_in(move |request| {
        seen.lock().unwrap().push(request.clone());
        Ok(match request["label"].as_str() {
            Some("Work") => json!({ "accountId": "account-1",
                "authorization": { "status": "authorized" } }),
            _ => json!({ "authorization":
                { "status": "error", "message": "token endpoint said secret-detail" } }),
        })
    });
    let start = |operation: &str, label: &str| {
        mcp.dispatch(
            "controlMcpAuthentication",
            &json!({ "version": 1, "operationId": operation, "action": "start",
                "target": { "scope": "plugin-service", "pluginName": "demo",
                    "serverName": "docs", "label": label } }),
        )
        .unwrap()
    };

    let signed_in = start("one", "Work");
    assert_eq!(signed_in["authorization"]["status"], "authorized");
    assert_eq!(signed_in["target"]["accountId"], "account-1");
    assert_eq!(
        requests.lock().unwrap()[0],
        json!({ "action": "begin", "pluginName": "demo", "serverName": "docs",
            "label": "Work" })
    );

    let failed = start("two", "Other");
    assert_eq!(failed["authorization"]["status"], "error");
    assert!(!failed.to_string().contains("secret-detail"), "{failed}");
}
