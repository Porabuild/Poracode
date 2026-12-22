//! OAuth accounts for plugin MCP servers. `plugin-accounts.json` holds their
//! metadata; tokens live in the MCP OAuth store under keys no client can name.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::SkillsPluginsService;
use crate::native_supervisor::mcp::McpService;
use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport};

const STORE_FILE: &str = "plugin-accounts.json";
const STORE_VERSION: u32 = 1;
/// Starts every account's credential key; generic MCP requests refuse it.
pub(in crate::native_supervisor) const CREDENTIAL_PREFIX: &str = "plugin-account-v1:";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Account {
    id: String,
    plugin_name: String,
    server_name: String,
    label: String,
    selected: bool,
    url: String,
}

impl Account {
    fn credential_key(&self) -> String {
        let identity = json!([self.plugin_name, self.server_name, self.id, self.url]);
        format!("{CREDENTIAL_PREFIX}{identity}")
    }

    fn belongs_to(&self, plugin_name: &str, server_name: &str) -> bool {
        self.plugin_name == plugin_name && self.server_name == server_name
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Store {
    version: u32,
    accounts: Vec<Account>,
}

/// Only a missing file is an empty store: anything this build cannot read must
/// not be replaced.
fn read_store(base_dir: &Path) -> Result<Store, String> {
    let text = match fs::read_to_string(base_dir.join(STORE_FILE)) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Store {
                version: STORE_VERSION,
                accounts: Vec::new(),
            });
        }
        Err(error) => return Err(format!("Cannot read saved plugin accounts: {error}")),
    };
    serde_json::from_str::<Store>(&text)
        .ok()
        .filter(|store| store.version == STORE_VERSION)
        .ok_or_else(|| {
            "Saved plugin accounts are damaged or from a newer version; they were not changed."
                .to_owned()
        })
}

fn write_store(base_dir: &Path, store: &Store) -> Result<(), String> {
    let encoded = serde_json::to_string_pretty(store).map_err(|error| error.to_string())?;
    crate::private_file::replace(&base_dir.join(STORE_FILE), &format!("{encoded}\n"))
        .map_err(|error| format!("Failed writing {STORE_FILE}: {error}"))
}

/// A remote MCP server a plugin declares.
struct Declaration {
    url: String,
    transport: Value,
    has_authorization: bool,
}

fn declaration(plugin: &Value, server_name: &str) -> Option<Declaration> {
    let entry = &plugin["mcpServers"]
        .as_array()?
        .iter()
        .find(|server| server["name"] == server_name)?["entry"];
    let kind = match entry["type"].as_str()? {
        "streamable-http" => "http",
        "sse" => "sse",
        _ => return None,
    };
    let url = entry["url"].as_str()?.trim().to_owned();
    let headers = entry["headers"].as_object().cloned().unwrap_or_default();
    Some(Declaration {
        has_authorization: headers
            .keys()
            .any(|name| name.eq_ignore_ascii_case("authorization")),
        transport: json!({ "type": kind, "url": url, "headers": headers }),
        url,
    })
}

/// Accounts whose server the plugin still declares at the same address.
fn listed(plugin: &Value, store: &Store, mcp: Option<&McpService>) -> Value {
    let accounts: Vec<Value> = store
        .accounts
        .iter()
        .filter(|account| {
            plugin["name"] == account.plugin_name.as_str()
                && declaration(plugin, &account.server_name)
                    .is_some_and(|declared| declared.url == account.url)
        })
        .map(|account| {
            let (status, scopes) = mcp.map_or(("disconnected", Vec::new()), |mcp| {
                mcp.credential_status(&account.credential_key())
            });
            json!({
                "id": account.id,
                "pluginName": account.plugin_name,
                "serverName": account.server_name,
                "label": account.label,
                "selected": account.selected,
                "status": status,
                "scopes": scopes,
            })
        })
        .collect();
    json!({ "accounts": accounts })
}

fn required<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    params[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{key} is required"))
}

impl SkillsPluginsService {
    pub(super) fn plugin_accounts(&self, params: &Value) -> Result<Value, String> {
        let action = required(params, "action")?;
        let plugin_name = required(params, "pluginName")?;
        // A store this build cannot read is reported before anything else.
        read_store(&self.base_dir)?;
        let plugin = self
            .collect_loaded_plugins(None)
            .into_iter()
            .find(|plugin| plugin["name"] == plugin_name)
            .ok_or_else(|| "Plugin not found.".to_owned())?;
        let mcp = self.mcp.as_deref();
        if action == "begin" {
            return self.begin_plugin_sign_in(params, &plugin, plugin_name);
        }
        let _lock = self.accounts_lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut store = read_store(&self.base_dir)?;
        if action == "list" {
            return Ok(listed(&plugin, &store, mcp));
        }
        if !matches!(action, "select" | "logout") {
            return Err(format!("Unsupported pluginAccounts action: {action}"));
        }
        let server_name = required(params, "serverName")?;
        let account_id = required(params, "accountId")?;
        let declared = declaration(&plugin, server_name)
            .ok_or_else(|| "This service does not support MCP OAuth sign-in.".to_owned())?;
        let key = store
            .accounts
            .iter()
            .find(|account| {
                account.id == account_id
                    && account.belongs_to(plugin_name, server_name)
                    && account.url == declared.url
            })
            .map(Account::credential_key)
            .ok_or_else(|| "Plugin account not found.".to_owned())?;
        let mcp_service = mcp.ok_or_else(|| "MCP sign-in is not available.".to_owned())?;
        if action == "logout" {
            mcp_service.clear_credential(&key)?;
        } else {
            if mcp_service.credential_status(&key).0 != "connected" {
                return Err("Sign in before selecting this account.".to_owned());
            }
            for account in &mut store.accounts {
                if account.belongs_to(plugin_name, server_name) {
                    account.selected = account.id == account_id;
                }
            }
            write_store(&self.base_dir, &store)?;
        }
        Ok(listed(&plugin, &store, mcp))
    }

    /// Records the account, then starts the browser flow for its own key. A new
    /// account that cannot start one is removed again.
    fn begin_plugin_sign_in(
        &self,
        params: &Value,
        plugin: &Value,
        plugin_name: &str,
    ) -> Result<Value, String> {
        let server_name = required(params, "serverName")?;
        let label = required(params, "label")?.trim();
        if label.is_empty() || label.chars().count() > 120 {
            return Err("label is required".to_owned());
        }
        let declared = declaration(plugin, server_name)
            .ok_or_else(|| "This service does not support MCP OAuth sign-in.".to_owned())?;
        let mcp = self
            .mcp
            .as_deref()
            .ok_or_else(|| "MCP sign-in is not available.".to_owned())?;
        let requested = params["accountId"].as_str();
        let (account, created) = {
            let _lock = self.accounts_lock.lock().unwrap_or_else(|p| p.into_inner());
            let mut store = read_store(&self.base_dir)?;
            let found = requested.and_then(|id| {
                store.accounts.iter().position(|account| {
                    account.id == id
                        && account.belongs_to(plugin_name, server_name)
                        && account.url == declared.url
                })
            });
            if requested.is_some() && found.is_none() {
                return Err("Plugin account not found.".to_owned());
            }
            if declared.has_authorization {
                return Err(
                    "This package supplies its own authorization header; OAuth accounts are unavailable."
                        .to_owned(),
                );
            }
            let index = match found {
                Some(index) => {
                    store.accounts[index].label = label.to_owned();
                    index
                }
                None => {
                    let selected = !store.accounts.iter().any(|account| {
                        account.belongs_to(plugin_name, server_name)
                            && account.url == declared.url
                            && account.selected
                    });
                    store.accounts.push(Account {
                        id: Uuid::new_v4().to_string(),
                        plugin_name: plugin_name.to_owned(),
                        server_name: server_name.to_owned(),
                        label: label.to_owned(),
                        selected,
                        url: declared.url.clone(),
                    });
                    store.accounts.len() - 1
                }
            };
            write_store(&self.base_dir, &store)?;
            (store.accounts[index].clone(), found.is_none())
        };
        // Discovery talks to the network: other account requests stay usable.
        let authorization = mcp.begin_oauth_for_credential(
            &json!({ "transport": declared.transport }),
            Some(&account.credential_key()),
        );
        let failed = authorization["status"] == "error";
        let _lock = self.accounts_lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut store = read_store(&self.base_dir)?;
        if failed && created {
            store.accounts.retain(|saved| saved.id != account.id);
            write_store(&self.base_dir, &store)?;
        }
        let mut reply: Map<String, Value> = listed(plugin, &store, Some(mcp))
            .as_object()
            .cloned()
            .unwrap_or_default();
        reply.insert("authorization".to_owned(), authorization);
        if !(failed && created) {
            reply.insert("accountId".to_owned(), account.id.into());
        }
        Ok(Value::Object(reply))
    }

    pub(super) fn remove_plugin_accounts(&self, plugin_name: &str) -> Result<(), String> {
        let _lock = self.accounts_lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut store = read_store(&self.base_dir)?;
        let (removed, kept): (Vec<_>, Vec<_>) = store
            .accounts
            .into_iter()
            .partition(|account| account.plugin_name == plugin_name);
        if removed.is_empty() {
            return Ok(());
        }
        if let Some(mcp) = &self.mcp {
            for account in &removed {
                mcp.clear_credential(&account.credential_key())?;
            }
        }
        store.accounts = kept;
        write_store(&self.base_dir, &store)
    }
}

/// Give each plugin server that has accounts the selected one's token. A server
/// whose selected account is not signed in is left out of the launch; one
/// without accounts is used as declared.
pub(in crate::native_supervisor) fn authorize_launch(
    base_dir: &Path,
    servers: &mut Vec<UserMcpServer>,
    tokens: impl FnOnce(&[&str]) -> HashMap<String, String>,
) {
    if !servers
        .iter()
        .any(|server| server.id.starts_with("plugin:"))
    {
        return;
    }
    let store = match read_store(base_dir) {
        Ok(store) => store,
        Err(error) => {
            eprintln!("[hostd] plugin servers start signed out: {error}");
            return;
        }
    };
    // For each server that has accounts: the key of the selected one.
    let mut keys: BTreeMap<String, Option<String>> = BTreeMap::new();
    for server in servers.iter() {
        let (UserMcpTransport::Http { url, headers } | UserMcpTransport::Sse { url, headers }) =
            &server.transport
        else {
            continue;
        };
        if headers
            .keys()
            .any(|name| name.eq_ignore_ascii_case("authorization"))
        {
            continue;
        }
        let accounts = store.accounts.iter().filter(|account| {
            server.id == format!("plugin:{}:{}", account.plugin_name, account.server_name)
                && account.url == *url
        });
        for account in accounts {
            let selected = keys.entry(server.id.clone()).or_default();
            if account.selected {
                *selected = Some(account.credential_key());
            }
        }
    }
    let wanted: Vec<&str> = keys.values().flatten().map(String::as_str).collect();
    let tokens = tokens(&wanted);
    servers.retain_mut(|server| {
        let Some(key) = keys.get(&server.id) else {
            return true;
        };
        let token = key
            .as_ref()
            .and_then(|key| tokens.get(key))
            .filter(|token| {
                !token.is_empty() && !token.bytes().any(|byte| byte.is_ascii_control())
            });
        let (UserMcpTransport::Http { headers, .. } | UserMcpTransport::Sse { headers, .. }) =
            &mut server.transport
        else {
            return true;
        };
        let Some(token) = token else {
            return false;
        };
        headers.insert("Authorization".to_owned(), format!("Bearer {token}"));
        true
    });
}

#[cfg(test)]
mod tests;
