//! `mcp-oauth.json`: MCP and plugin-account sign-ins, sealed at rest.
//!
//! Version 1 keeps the entry shape every release has used: `tokens` and
//! `clientInformation` are sealed JSON documents. Builds from the first native
//! host wrote plaintext entries (`accessToken`, ...) under the same version;
//! those are still read and are sealed by the next write.

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::secret_keyring::SecretKeyring;

pub(super) const FILE_NAME: &str = "mcp-oauth.json";
const VERSION: u64 = 1;

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TokenEntry {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub token_endpoint: Option<String>,
    pub client_id: Option<String>,
    pub expires_at_ms: Option<u128>,
    pub saved_at_ms: u128,
    #[serde(skip)]
    pub client_secret: Option<String>,
    #[serde(skip)]
    pub issuer: Option<String>,
    #[serde(skip)]
    pub scope: Option<String>,
    /// The protected resource the tokens were issued for.
    #[serde(skip)]
    pub resource: Option<String>,
    #[serde(skip)]
    pub client_auth_method: Option<String>,
    /// The sealed client registration, carried over unchanged.
    #[serde(skip)]
    pub client_information: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct StoredTokens {
    access_token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    refresh_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_in: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    issuer: Option<String>,
    #[serde(rename = "tokenEndpoint", skip_serializing_if = "Option::is_none")]
    token_endpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resource: Option<String>,
    #[serde(default = "bearer")]
    token_type: String,
}

fn bearer() -> String {
    "Bearer".to_owned()
}

#[derive(Default)]
enum Condition {
    #[default]
    Usable,
    /// Not JSON. Replaced on the next write, after a copy is kept.
    Damaged,
    /// Unreadable, or written by a newer release. Never overwritten.
    Protected,
}

#[derive(Default)]
pub(super) struct OAuthStore {
    condition: Condition,
    /// Entries exactly as stored, including any this build cannot use.
    stored: Map<String, Value>,
    servers: BTreeMap<String, TokenEntry>,
}

impl OAuthStore {
    pub fn read(root: &Path, keyring: &SecretKeyring) -> Self {
        let protected = Self {
            condition: Condition::Protected,
            ..Self::default()
        };
        let raw = match std::fs::read(root.join(FILE_NAME)) {
            Ok(raw) => raw,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Self::default(),
            Err(_) => return protected,
        };
        let Ok(mut document) = serde_json::from_slice::<Value>(&raw) else {
            return Self {
                condition: Condition::Damaged,
                ..Self::default()
            };
        };
        // The oldest stores carry no version.
        if document
            .get("version")
            .is_some_and(|version| version.as_u64() != Some(VERSION))
        {
            return protected;
        }
        let mut stored = match document.get_mut("servers").map(Value::take) {
            Some(Value::Object(servers)) => servers,
            None | Some(_) => Map::new(),
        };
        // The first native builds saved the authorization code as a token.
        stored.retain(|_, entry| !is_plaintext(entry) || entry["tokenEndpoint"].is_string());
        let servers = stored
            .iter()
            .filter_map(|(key, entry)| Some((key.clone(), decode(entry, keyring)?)))
            .collect();
        Self {
            condition: Condition::Usable,
            stored,
            servers,
        }
    }

    pub fn has_plaintext(&self) -> bool {
        self.stored.values().any(is_plaintext)
    }

    pub fn entries(&self) -> impl Iterator<Item = (&String, &TokenEntry)> {
        self.servers.iter()
    }

    pub fn get(&self, key: &str) -> Option<&TokenEntry> {
        self.servers.get(key)
    }

    /// The client registered for a sign-in, which may have no tokens yet.
    pub fn client_information(&self, key: &str, keyring: &SecretKeyring) -> Option<Value> {
        let sealed = match self.servers.get(key) {
            Some(entry) => entry.client_information.as_deref()?,
            None => self.stored.get(key)?["clientInformation"].as_str()?,
        };
        serde_json::from_str(&keyring.open(sealed).ok()?).ok()
    }

    pub fn set_client_information(&mut self, key: &str, sealed: String) {
        if let Some(entry) = self.servers.get_mut(key) {
            entry.client_information = Some(sealed.clone());
        }
        let entry = self.stored.entry(key).or_insert_with(|| json!({}));
        if !is_plaintext(entry)
            && let Some(fields) = entry.as_object_mut()
        {
            fields.insert("clientInformation".to_owned(), json!(sealed));
        }
    }

    pub fn insert(&mut self, key: &str, entry: TokenEntry) {
        self.stored.remove(key);
        self.servers.insert(key.to_owned(), entry);
    }

    pub fn remove(&mut self, key: &str) {
        self.stored.remove(key);
        self.servers.remove(key);
    }

    pub fn write(&self, root: &Path, keyring: &SecretKeyring) -> Result<(), String> {
        let path = root.join(FILE_NAME);
        match self.condition {
            Condition::Usable => {}
            Condition::Damaged => {
                std::fs::copy(&path, root.join(format!("{FILE_NAME}.damaged")))
                    .map_err(|error| format!("Could not keep the damaged sign-ins: {error}"))?;
            }
            Condition::Protected => {
                return Err(
                    "Saved MCP sign-ins are unreadable or from a newer version; they were not changed."
                        .to_owned(),
                );
            }
        }
        let mut servers = self.stored.clone();
        for (key, entry) in &self.servers {
            if servers.get(key).is_none_or(is_plaintext) {
                servers.insert(key.clone(), encode(entry, keyring)?);
            }
        }
        let document = json!({ "version": VERSION, "servers": servers });
        let text = serde_json::to_string_pretty(&document).map_err(|error| error.to_string())?;
        crate::private_file::replace(&path, &format!("{text}\n"))
            .map_err(|error| format!("Failed saving MCP sign-ins: {error}"))
    }
}

fn is_plaintext(entry: &Value) -> bool {
    entry.get("accessToken").is_some()
}

fn decode(entry: &Value, keyring: &SecretKeyring) -> Option<TokenEntry> {
    if is_plaintext(entry) {
        return serde_json::from_value(entry.clone()).ok();
    }
    let open = |field: &str| keyring.open(entry[field].as_str()?).ok();
    let tokens: StoredTokens = serde_json::from_str(&open("tokens")?).ok()?;
    let client: Value = open("clientInformation")
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    let text = |field: &str| client[field].as_str().map(str::to_owned);
    // Every real sign-in has a registered client or says where it came from.
    // An entry with neither holds the authorization code, not a token.
    if client.is_null()
        && tokens.token_endpoint.is_none()
        && tokens.issuer.is_none()
        && tokens.refresh_token.is_none()
        && tokens.expires_in.is_none()
    {
        return None;
    }
    let saved_at_ms = u128::from(entry["tokensSavedAt"].as_u64().unwrap_or(0));
    Some(TokenEntry {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        token_endpoint: tokens.token_endpoint,
        client_id: text("client_id"),
        expires_at_ms: tokens
            .expires_in
            .map(|seconds| saved_at_ms + (seconds.max(0.0) * 1000.0) as u128),
        saved_at_ms,
        client_secret: text("client_secret"),
        issuer: tokens.issuer.or_else(|| text("issuer")),
        scope: tokens.scope,
        resource: tokens.resource,
        client_auth_method: text("token_endpoint_auth_method"),
        client_information: entry["clientInformation"].as_str().map(str::to_owned),
    })
}

fn encode(entry: &TokenEntry, keyring: &SecretKeyring) -> Result<Value, String> {
    let tokens = serde_json::to_string(&StoredTokens {
        access_token: entry.access_token.clone(),
        refresh_token: entry.refresh_token.clone(),
        expires_in: entry
            .expires_at_ms
            .map(|expires| expires.saturating_sub(entry.saved_at_ms) as f64 / 1000.0),
        scope: entry.scope.clone(),
        issuer: entry.issuer.clone(),
        token_endpoint: entry.token_endpoint.clone(),
        resource: entry.resource.clone(),
        token_type: bearer(),
    })
    .map_err(|error| error.to_string())?;
    let mut stored = json!({
        "tokens": keyring.seal(&tokens)?,
        "tokensSavedAt": u64::try_from(entry.saved_at_ms).unwrap_or(u64::MAX),
    });
    if let Some(client) = &entry.client_information {
        stored["clientInformation"] = json!(client);
    } else if let Some(client_id) = &entry.client_id {
        stored["clientInformation"] =
            json!(keyring.seal(&json!({ "client_id": client_id }).to_string())?);
    }
    Ok(stored)
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use std::sync::Arc;

    const URL: &str = "https://mcp.example.test/mcp";

    fn root() -> (tempfile::TempDir, Arc<SecretKeyring>) {
        let dir = tempfile::tempdir().expect("root");
        let keyring = SecretKeyring::for_root(dir.path());
        (dir, keyring)
    }

    fn save(dir: &Path, document: &Value) {
        std::fs::write(dir.join(FILE_NAME), document.to_string()).expect("fixture");
    }

    fn stored(dir: &Path) -> Value {
        serde_json::from_slice(&std::fs::read(dir.join(FILE_NAME)).expect("store")).expect("json")
    }

    #[test]
    fn sign_ins_from_before_the_native_host_survive_a_new_one() {
        let (dir, keyring) = root();
        let client = keyring
            .seal(r#"{"client_id":"registered","client_secret":"hush"}"#)
            .expect("seal");
        let tokens = keyring
            .seal(r#"{"access_token":"old","refresh_token":"again","expires_in":60,"token_type":"Bearer","issuer":"https://login.example.test"}"#)
            .expect("seal");
        let entry = json!({"clientInformation": client, "tokens": tokens, "tokensSavedAt": 1_000});
        let registered_only = json!({ "clientInformation": client });
        save(
            dir.path(),
            &json!({"version": 1, "servers": {URL: entry, "https://other.test/": registered_only}}),
        );

        let mut store = OAuthStore::read(dir.path(), &keyring);
        let old = store.get(URL).expect("old sign-in").clone();
        assert_eq!(old.access_token, "old");
        assert_eq!(old.refresh_token.as_deref(), Some("again"));
        assert_eq!(old.expires_at_ms, Some(61_000));
        assert_eq!(old.client_id.as_deref(), Some("registered"));
        assert_eq!(old.client_secret.as_deref(), Some("hush"));
        assert_eq!(old.issuer.as_deref(), Some("https://login.example.test"));

        store.insert(
            "plugin-account-v1:new",
            TokenEntry {
                access_token: "fresh".into(),
                ..TokenEntry::default()
            },
        );
        store.write(dir.path(), &keyring).expect("write");
        let after = stored(dir.path());
        assert_eq!(after["servers"][URL], entry);
        assert_eq!(after["servers"]["https://other.test/"], registered_only);

        // A refreshed token keeps the original client registration.
        let mut store = OAuthStore::read(dir.path(), &keyring);
        store.insert(
            URL,
            TokenEntry {
                access_token: "rotated".into(),
                ..old
            },
        );
        store.write(dir.path(), &keyring).expect("write");
        assert_eq!(
            stored(dir.path())["servers"][URL]["clientInformation"],
            json!(client)
        );
        assert_eq!(
            OAuthStore::read(dir.path(), &keyring)
                .get(URL)
                .expect("entry")
                .access_token,
            "rotated"
        );
    }

    #[test]
    fn plaintext_entries_are_read_and_then_sealed() {
        let (dir, keyring) = root();
        save(
            dir.path(),
            &json!({"version": 1, "servers": {URL: {"accessToken": "exposed", "refreshToken": "again",
                "tokenEndpoint": "https://mcp.example.test/token", "clientId": "c",
                "expiresAtMs": 9_000, "savedAtMs": 1_000}}}),
        );
        let store = OAuthStore::read(dir.path(), &keyring);
        assert!(store.has_plaintext());
        let before = store.get(URL).expect("entry").clone();
        store.write(dir.path(), &keyring).expect("write");

        let text = std::fs::read_to_string(dir.path().join(FILE_NAME)).expect("store");
        assert!(!text.contains("exposed") && !text.contains("again"));
        let store = OAuthStore::read(dir.path(), &keyring);
        assert!(!store.has_plaintext());
        let mut after = store.get(URL).expect("entry").clone();
        assert!(after.client_information.take().is_some());
        assert_eq!(after, before);
    }

    #[test]
    fn newer_and_damaged_stores_are_not_lost() {
        let (dir, keyring) = root();
        let newer = json!({"version": 2, "servers": {URL: {"future": true}}});
        save(dir.path(), &newer);
        let mut store = OAuthStore::read(dir.path(), &keyring);
        store.insert(URL, TokenEntry::default());
        assert!(store.write(dir.path(), &keyring).is_err());
        assert_eq!(stored(dir.path()), newer);

        std::fs::write(dir.path().join(FILE_NAME), r#"{"version":1,"serv"#).expect("damage");
        let mut store = OAuthStore::read(dir.path(), &keyring);
        store.insert(URL, TokenEntry::default());
        store.write(dir.path(), &keyring).expect("write");
        assert_eq!(
            std::fs::read_to_string(dir.path().join(format!("{FILE_NAME}.damaged")))
                .expect("backup"),
            r#"{"version":1,"serv"#
        );
    }
}
