//! Plugin accounts and MCP server authorization.

use std::collections::BTreeSet;
use std::sync::mpsc::{self, RecvTimeoutError};

use super::mcp::{require_saved_mcp_server, saved_mcp_servers, summarize_mcp_server};
use super::*;
use crate::native_supervisor::skills_plugins::is_valid_plugin_name;

const CONTROL_VERSION: u64 = 1;
const CONNECTION_POLL: Duration = Duration::from_millis(100);
const RETIREMENT_LIMIT: Duration = Duration::from_secs(10);
const ERROR_MESSAGE_LIMIT: usize = 200;
const FOREIGN_INVENTORY: &str =
    "The supervisor returned a different plugin account inventory; no accounts were printed.";
const FOREIGN_OPERATION: &str =
    "The supervisor returned a different integration authentication operation.";
const FOREIGN_TARGET: &str =
    "The supervisor returned a different integration authentication target.";
const UNCONFIRMED_RETIREMENT: &str = "Integration authentication retirement was not confirmed.";

/// A saved remote MCP server and what its login would share credentials with.
struct McpAuthTarget {
    server: Value,
    url: String,
    shared_server_ids: Vec<String>,
    revision: String,
    header_authorization: bool,
}

impl HostAdminService {
    pub(super) fn handle_plugin_accounts_list(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let plugin_name = req_plugin_name(command)?;
        let payload = json!({ "action": "list", "pluginName": plugin_name });
        self.plugin_account_reply(plugin_name, "list", payload)
    }

    pub(super) fn handle_plugin_account_select(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        self.change_plugin_account(command, "select")
    }

    pub(super) fn handle_plugin_account_logout(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        self.change_plugin_account(command, "logout")
    }

    fn change_plugin_account(
        &self,
        command: &Map<String, Value>,
        operation: &str,
    ) -> Result<Value, String> {
        let plugin_name = req_plugin_name(command)?;
        let server_name = req_nonempty_str(command, "serverName", 200)?;
        let account_id = req_nonempty_str(command, "accountId", 200)?;
        validate_uuid(account_id, "accountId")?;
        self.assert_can_persist_secrets()?;
        let payload = json!({
            "action": operation,
            "pluginName": plugin_name,
            "serverName": server_name,
            "accountId": account_id,
        });
        self.plugin_account_reply(plugin_name, operation, payload)
    }

    fn plugin_account_reply(
        &self,
        plugin_name: &str,
        operation: &str,
        payload: Value,
    ) -> Result<Value, String> {
        Ok(json!({
            "formatVersion": HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION,
            "scope": "plugin-service-accounts",
            "pluginName": plugin_name,
            "operation": operation,
            "accounts": self.plugin_accounts(plugin_name, payload)?,
        }))
    }

    /// The accounts of one plugin, reduced to the public account fields.
    fn plugin_accounts(&self, plugin_name: &str, payload: Value) -> Result<Vec<Value>, String> {
        let response = self.call_bridge("pluginAccounts", payload)?;
        let accounts = response["accounts"]
            .as_array()
            .ok_or_else(|| FOREIGN_INVENTORY.to_owned())?;
        accounts
            .iter()
            .map(|account| {
                if account["pluginName"] != plugin_name {
                    return Err(FOREIGN_INVENTORY.to_owned());
                }
                let mut public = Map::new();
                for field in [
                    "id",
                    "pluginName",
                    "serverName",
                    "label",
                    "scopes",
                    "status",
                    "selected",
                ] {
                    let value = account
                        .get(field)
                        .ok_or_else(|| FOREIGN_INVENTORY.to_owned())?;
                    public.insert(field.to_owned(), value.clone());
                }
                Ok(Value::Object(public))
            })
            .collect()
    }

    /// `selectMcpAuthenticationTarget`: exactly one saved HTTP or SSE server.
    fn mcp_auth_target(&self, server_id: &str) -> Result<McpAuthTarget, String> {
        let servers = saved_mcp_servers(&self.read_settings_map()?);
        let server = servers[require_saved_mcp_server(&servers, server_id)?].clone();
        let transport = &server["transport"];
        if transport["type"] == "stdio" {
            return Err(
                "This saved MCP server uses stdio. OAuth applies only to HTTP or SSE \
                        servers; provider accounts are separate."
                    .to_owned(),
            );
        }
        let url = transport["url"]
            .as_str()
            .ok_or_else(|| "This saved MCP server has no URL.".to_owned())?
            .to_owned();
        let header_authorization = transport["headers"].as_object().is_some_and(|headers| {
            headers
                .keys()
                .any(|name| name.eq_ignore_ascii_case("authorization"))
        });
        let shared_server_ids: BTreeSet<&str> = servers
            .iter()
            .filter(|other| {
                other["transport"]["type"] != "stdio" && other["transport"]["url"] == url.as_str()
            })
            .filter_map(|other| other["id"].as_str())
            .collect();
        let shared_server_ids: Vec<String> =
            shared_server_ids.into_iter().map(str::to_owned).collect();
        let bound = canonical_json(&json!({
            "server": server,
            "sharedServerIds": shared_server_ids,
        }));
        let mut message = b"mcp-auth-v1\0".to_vec();
        message.extend_from_slice(bound.to_string().as_bytes());
        Ok(McpAuthTarget {
            revision: hmac_sha256_hex(&self.hmac_secret, &message),
            server,
            url,
            shared_server_ids,
            header_authorization,
        })
    }

    fn mcp_credentials_usable(&self, url: &str) -> Result<bool, String> {
        let status = self.call_bridge("getMcpOauthStatus", json!({}))?;
        let urls = status["authenticatedUrls"]
            .as_array()
            .ok_or_else(|| "The supervisor returned no MCP credential status.".to_owned())?;
        Ok(urls.iter().any(|entry| entry == url))
    }

    pub(super) fn handle_mcp_auth_status(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let target = self.mcp_auth_target(server_id)?;
        let usable = self.mcp_credentials_usable(&target.url)?;
        if self.mcp_auth_target(server_id)?.revision != target.revision {
            return Err(
                "The selected MCP definition changed while reading authentication \
                        status. Retry mcp auth status; no metadata was printed."
                    .to_owned(),
            );
        }
        Ok(json!({
            "formatVersion": HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION,
            "scope": "saved-user-oauth",
            "server": summarize_mcp_server(&target.server)?,
            "usableCredentials": usable,
            "headerAuthorization": target.header_authorization,
            "sharedServerIds": target.shared_server_ids,
            "serverRevision": target.revision,
        }))
    }

    pub(super) fn handle_mcp_auth_logout(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let expected = req_sha256_hex(command, "expectedServerRevision")?;
        let target = self.mcp_auth_target(server_id)?;
        if target.revision != expected {
            return Err(
                "The selected MCP definition changed. No credentials were cleared; \
                        review mcp auth status and retry logout."
                    .to_owned(),
            );
        }
        self.assert_can_persist_secrets()?;
        self.call_bridge("clearMcpServerOauth", json!({ "url": target.url }))?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION,
            "scope": "saved-user-oauth",
            "serverId": server_id,
            "loggedOut": true,
            "headerAuthorization": target.header_authorization,
            "sharedServerIds": target.shared_server_ids,
        }))
    }

    pub(super) fn handle_mcp_auth_start(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        self.control_mcp_login(command, "start", is_active)
    }

    pub(super) fn handle_mcp_auth_wait(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        self.control_mcp_login(command, "wait", is_active)
    }

    fn control_mcp_login(
        &self,
        command: &Map<String, Value>,
        action: &str,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let operation_id = req_operation_id(command)?;
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let expected = req_sha256_hex(command, "expectedServerRevision")?;
        self.assert_can_persist_secrets()?;
        let unchanged = || -> Result<McpAuthTarget, String> {
            let target = self.mcp_auth_target(server_id)?;
            if target.revision != expected {
                return Err(
                    "The selected MCP definition changed. Login was not confirmed; \
                            review mcp auth status and start again."
                        .to_owned(),
                );
            }
            if target.header_authorization {
                return Err(
                    "The configured Authorization header takes precedence. Remove it \
                            with mcp configure before OAuth login."
                        .to_owned(),
                );
            }
            Ok(target)
        };
        let target = match unchanged() {
            Ok(target) => target,
            Err(error) => {
                if action == "wait" {
                    self.cancel_authentication(operation_id)?;
                }
                return Err(error);
            }
        };
        let identity = json!({ "scope": "saved-user", "serverId": server_id });
        let sent = match action {
            "start" => json!({ "scope": "saved-user", "server": target.server }),
            _ => identity.clone(),
        };
        self.control_login(operation_id, action, sent, &identity, is_active, |reply| {
            unchanged()?;
            if reply["authorization"]["status"] == "authorized"
                && !self.mcp_credentials_usable(&target.url)?
            {
                return Err("The saved MCP credentials are no longer usable; no \
                            authentication was confirmed."
                    .to_owned());
            }
            Ok(())
        })
    }

    pub(super) fn handle_plugin_account_start(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        self.control_plugin_login(command, "start", is_active)
    }

    pub(super) fn handle_plugin_account_wait(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        self.control_plugin_login(command, "wait", is_active)
    }

    fn control_plugin_login(
        &self,
        command: &Map<String, Value>,
        action: &str,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let operation_id = req_operation_id(command)?;
        let plugin_name = req_plugin_name(command)?;
        let server_name = req_nonempty_str(command, "serverName", 200)?;
        let account_id = opt_str(command, "accountId");
        if let Some(account_id) = account_id {
            validate_uuid(account_id, "accountId")?;
        }
        self.assert_can_persist_secrets()?;
        let mut identity = json!({
            "scope": "plugin-service",
            "pluginName": plugin_name,
            "serverName": server_name,
        });
        if let Some(account_id) = account_id {
            identity["accountId"] = json!(account_id);
        }
        let mut sent = identity.clone();
        if action == "start" {
            sent["label"] = json!(req_nonempty_str(command, "label", 120)?);
        }
        self.control_login(operation_id, action, sent, &identity, is_active, |reply| {
            if reply["authorization"]["status"] != "authorized" {
                return Ok(());
            }
            let target = &reply["target"];
            let accounts = self.plugin_accounts(
                plugin_name,
                json!({ "action": "list", "pluginName": plugin_name }),
            )?;
            if !accounts.iter().any(|account| {
                account["id"] == target["accountId"]
                    && account["serverName"] == target["serverName"]
                    && account["status"] == "connected"
            }) {
                return Err("The selected plugin account is no longer connected; no \
                            authentication was confirmed."
                    .to_owned());
            }
            Ok(())
        })
    }

    /// Run one supervisor start or wait, check that it answered for this
    /// operation and target, and cancel it when the result cannot be trusted
    /// or the caller is gone.
    fn control_login(
        &self,
        operation_id: &str,
        action: &str,
        sent: Value,
        identity: &Value,
        is_active: ActiveGuard<'_>,
        confirm: impl FnOnce(&Value) -> Result<(), String>,
    ) -> Result<Value, String> {
        let command = json!({
            "version": CONTROL_VERSION,
            "operationId": operation_id,
            "action": action,
            "target": sent,
        });
        let outcome = self
            .call_while_connected(command, is_active)
            .and_then(|result| {
                let reply = authentication_reply(&result, operation_id, action, identity)?;
                confirm(&reply)?;
                is_active()?;
                Ok(reply)
            });
        outcome.map_err(|error| match self.cancel_authentication(operation_id) {
            Ok(_) => error,
            Err(_) => format!("{error} {UNCONFIRMED_RETIREMENT}"),
        })
    }

    fn call_while_connected(
        &self,
        command: Value,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        is_active()?;
        let operation_id = command["operationId"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let supervisor = self.supervisor();
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || {
            // The receiver only disappears after the retirement limit.
            let _ = sender.send(supervisor.call("controlMcpAuthentication", command));
        });
        loop {
            match receiver.recv_timeout(CONNECTION_POLL) {
                Ok(result) => return result,
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(
                        "The supervisor did not answer the authentication request.".to_owned()
                    );
                }
                Err(RecvTimeoutError::Timeout) => {
                    if let Err(gone) = is_active() {
                        self.cancel_authentication(&operation_id)?;
                        receiver
                            .recv_timeout(RETIREMENT_LIMIT)
                            .map_err(|_| UNCONFIRMED_RETIREMENT.to_owned())?
                            .ok();
                        return Err(gone);
                    }
                }
            }
        }
    }

    fn cancel_authentication(&self, operation_id: &str) -> Result<Value, String> {
        let result = self.call_bridge(
            "controlMcpAuthentication",
            json!({
                "version": CONTROL_VERSION,
                "operationId": operation_id,
                "action": "cancel",
            }),
        )?;
        if result["action"] != "cancel"
            || result["operationId"] != operation_id
            || result["cancelled"] != true
        {
            return Err("Integration cancellation was not confirmed.".to_owned());
        }
        Ok(json!({
            "version": CONTROL_VERSION,
            "operationId": operation_id,
            "action": "cancel",
            "cancelled": true,
        }))
    }

    pub(super) fn handle_integration_auth_cancel(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        self.cancel_authentication(req_operation_id(command)?)
    }
}

fn req_operation_id(command: &Map<String, Value>) -> Result<&str, String> {
    let operation_id = req_nonempty_str(command, "operationId", 64)?;
    validate_uuid(operation_id, "operationId")?;
    Ok(operation_id)
}

fn req_plugin_name(command: &Map<String, Value>) -> Result<&str, String> {
    let name = req_nonempty_str(command, "pluginName", 64)?;
    if !is_valid_plugin_name(name) {
        return Err("Invalid plugin name.".to_owned());
    }
    Ok(name)
}

/// Rebuild the supervisor's result from the fields the protocol declares.
fn authentication_reply(
    result: &Value,
    operation_id: &str,
    action: &str,
    identity: &Value,
) -> Result<Value, String> {
    if result["action"] != action || result["operationId"] != operation_id {
        return Err(FOREIGN_OPERATION.to_owned());
    }
    let authorization = &result["authorization"];
    let authorization = match authorization["status"].as_str() {
        Some("authorized") => json!({ "status": "authorized" }),
        Some("error") => {
            let message = authorization["message"]
                .as_str()
                .filter(|message| !message.is_empty())
                .unwrap_or("Sign-in failed.");
            json!({ "status": "error", "message": bounded_message(message) })
        }
        Some("redirect") if action == "start" => json!({
            "status": "redirect",
            "flowId": authorization["flowId"],
            "authorizationUrl": authorization["authorizationUrl"],
        }),
        _ => return Err(FOREIGN_OPERATION.to_owned()),
    };
    let target = &result["target"];
    let mut expected = identity.clone();
    // A first plugin login learns its account id from the supervisor.
    if expected["scope"] == "plugin-service" && expected.get("accountId").is_none() {
        match target.get("accountId") {
            Some(account_id) => expected["accountId"] = account_id.clone(),
            None if authorization["status"] == "error" => {}
            None => return Err(FOREIGN_TARGET.to_owned()),
        }
    }
    if *target != expected {
        return Err(FOREIGN_TARGET.to_owned());
    }
    Ok(json!({
        "version": CONTROL_VERSION,
        "operationId": operation_id,
        "action": action,
        "target": expected,
        "authorization": authorization,
    }))
}

/// The schema bounds the message in UTF-16 units.
fn bounded_message(message: &str) -> String {
    let mut units = 0;
    message
        .chars()
        .take_while(|character| {
            units += character.len_utf16();
            units <= ERROR_MESSAGE_LIMIT
        })
        .collect()
}
