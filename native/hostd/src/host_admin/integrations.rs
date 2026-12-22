//! Plugin accounts and MCP server authorization.

use super::*;

#[derive(Debug, Default)]
pub(super) struct IntegrationOpState {
    pub(super) cancelled: bool,
    pub(super) flow_id: Option<String>,
}

impl HostAdminService {
    pub(super) fn handle_plugin_accounts_list(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
        let resp = self.call_bridge(
            "pluginAccounts",
            json!({ "action": "list", "pluginName": plugin_name }),
        )?;
        let accounts = resp
            .get("accounts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(json!({
            "formatVersion": HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION,
            "scope": "plugin-service-accounts",
            "pluginName": plugin_name,
            "operation": "list",
            "accounts": accounts,
        }))
    }

    pub(super) fn handle_plugin_account_select(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
        let server_name = req_nonempty_str(command, "serverName", 200)?;
        let account_id = req_nonempty_str(command, "accountId", 200)?;
        self.assert_can_persist_secrets()?;
        let list = self.call_bridge(
            "pluginAccounts",
            json!({
                "action": "select",
                "pluginName": plugin_name,
                "serverName": server_name,
                "accountId": account_id,
            }),
        )?;
        let accounts = list
            .get("accounts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(json!({
            "formatVersion": HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION,
            "scope": "plugin-service-accounts",
            "pluginName": plugin_name,
            "operation": "select",
            "accounts": accounts,
        }))
    }

    pub(super) fn handle_plugin_account_logout(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
        let server_name = req_nonempty_str(command, "serverName", 200)?;
        let account_id = req_nonempty_str(command, "accountId", 200)?;
        let list = self.call_bridge(
            "pluginAccounts",
            json!({
                "action": "logout",
                "pluginName": plugin_name,
                "serverName": server_name,
                "accountId": account_id,
            }),
        )?;
        let accounts = list
            .get("accounts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(json!({
            "formatVersion": HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION,
            "scope": "plugin-service-accounts",
            "pluginName": plugin_name,
            "operation": "logout",
            "accounts": accounts,
        }))
    }

    pub(super) fn handle_mcp_auth_status(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let settings = self.read_settings_map()?;
        let (server, shared_ids) = require_oauth_mcp_server(&settings, server_id)?;
        let rev = self.mcp_revision(&server)?;
        let header_auth = has_authorization_header(&server);
        let status = self.call_bridge("getMcpOauthStatus", json!({}))?;
        let server_url = server
            .pointer("/transport/url")
            .and_then(Value::as_str)
            .map(str::trim);
        let usable = status
            .get("usableCredentials")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| {
                server_url.is_some_and(|url| {
                    status
                        .get("authenticatedUrls")
                        .and_then(Value::as_array)
                        .is_some_and(|urls| urls.iter().any(|u| u.as_str() == Some(url)))
                })
            });
        Ok(json!({
            "formatVersion": HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION,
            "scope": "saved-user-oauth",
            "server": summarize_mcp_server(&server)?,
            "usableCredentials": usable,
            "headerAuthorization": header_auth,
            "sharedServerIds": shared_ids,
            "serverRevision": rev,
        }))
    }

    pub(super) fn handle_mcp_auth_logout(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let expected_rev = req_sha256_hex(command, "expectedServerRevision")?;
        let settings = self.read_settings_map()?;
        let (server, shared_ids) = require_oauth_mcp_server(&settings, server_id)?;
        let actual_rev = self.mcp_revision(&server)?;
        if actual_rev != expected_rev {
            return Err("MCP server configuration changed since inspection. Retry.".to_owned());
        }
        let server_url = server
            .pointer("/transport/url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "MCP server URL is required for OAuth logout.".to_owned())?;
        let header_auth = has_authorization_header(&server);
        let _ = self.call_bridge("clearMcpServerOauth", json!({ "url": server_url }))?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION,
            "scope": "saved-user-oauth",
            "serverId": server_id,
            "loggedOut": true,
            "headerAuthorization": header_auth,
            "sharedServerIds": shared_ids,
        }))
    }

    pub(super) fn handle_mcp_auth_start(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let op_id = req_nonempty_str(command, "operationId", 64)?;
        validate_uuid(op_id, "operationId")?;
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let expected_rev = req_sha256_hex(command, "expectedServerRevision")?;
        self.assert_can_persist_secrets()?;
        let settings = self.read_settings_map()?;
        let (server, _shared_ids) = require_oauth_mcp_server(&settings, server_id)?;
        let actual_rev = self.mcp_revision(&server)?;
        if actual_rev != expected_rev {
            return Err("MCP server configuration changed since inspection. Retry.".to_owned());
        }
        lock_mutex(&self.integration_ops).insert(
            op_id.to_owned(),
            IntegrationOpState {
                cancelled: false,
                flow_id: None,
            },
        );
        let res = self.call_bridge("beginMcpServerOauth", json!({ "server": server }))?;
        if let Some(flow_id) = res.get("flowId").and_then(Value::as_str)
            && let Some(op) = lock_mutex(&self.integration_ops).get_mut(op_id)
        {
            op.flow_id = Some(flow_id.to_owned());
        }
        Ok(res)
    }

    pub(super) fn handle_mcp_auth_wait(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let op_id = req_nonempty_str(command, "operationId", 64)?;
        validate_uuid(op_id, "operationId")?;
        let _server_id = req_nonempty_str(command, "serverId", 256)?;
        let _expected_rev = req_sha256_hex(command, "expectedServerRevision")?;
        let flow_id = {
            let ops = lock_mutex(&self.integration_ops);
            if let Some(op) = ops.get(op_id) {
                if op.cancelled {
                    return Err("Integration authentication was cancelled.".to_owned());
                }
                op.flow_id.clone().unwrap_or_else(|| op_id.to_owned())
            } else {
                op_id.to_owned()
            }
        };
        self.call_bridge("waitMcpServerOauth", json!({ "flowId": flow_id }))
    }

    pub(super) fn handle_plugin_account_start(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let op_id = req_nonempty_str(command, "operationId", 64)?;
        validate_uuid(op_id, "operationId")?;
        let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
        let server_name = req_nonempty_str(command, "serverName", 200)?;
        let account_id = opt_str(command, "accountId");
        let label = opt_str(command, "label");
        self.assert_can_persist_secrets()?;
        lock_mutex(&self.integration_ops).insert(op_id.to_owned(), IntegrationOpState::default());
        self.call_bridge(
            "startPluginAccountLogin",
            json!({
                "operationId": op_id,
                "pluginName": plugin_name,
                "serverName": server_name,
                "accountId": account_id,
                "label": label,
            }),
        )
    }

    pub(super) fn handle_plugin_account_wait(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let op_id = req_nonempty_str(command, "operationId", 64)?;
        validate_uuid(op_id, "operationId")?;
        let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
        let server_name = req_nonempty_str(command, "serverName", 200)?;
        let account_id = req_nonempty_str(command, "accountId", 200)?;
        if lock_mutex(&self.integration_ops)
            .get(op_id)
            .is_some_and(|op| op.cancelled)
        {
            return Err("Integration authentication was cancelled.".to_owned());
        }
        self.call_bridge(
            "waitPluginAccountLogin",
            json!({
                "operationId": op_id,
                "pluginName": plugin_name,
                "serverName": server_name,
                "accountId": account_id,
            }),
        )
    }

    pub(super) fn handle_integration_auth_cancel(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let op_id = req_nonempty_str(command, "operationId", 64)?;
        validate_uuid(op_id, "operationId")?;
        if let Some(op) = lock_mutex(&self.integration_ops).get_mut(op_id) {
            op.cancelled = true;
        }
        if let Some(bridge) = &self.supervisor_bridge {
            let _ = bridge.request("cancelIntegrationAuth", json!({ "operationId": op_id }));
        }
        Ok(json!({
            "operationId": op_id,
            "cancelled": true,
        }))
    }
}

pub(super) fn require_oauth_mcp_server(
    settings: &Map<String, Value>,
    server_id: &str,
) -> Result<(Value, Vec<String>), String> {
    let server = find_mcp_server(settings, server_id)?;
    let transport = server
        .get("transport")
        .and_then(Value::as_object)
        .ok_or_else(|| "MCP server missing transport.".to_owned())?;
    let ttype = transport.get("type").and_then(Value::as_str).unwrap_or("");
    if ttype != "http" && ttype != "sse" {
        return Err("Only remote HTTP or SSE MCP servers support OAuth credentials.".to_owned());
    }
    let target_url = transport.get("url").and_then(Value::as_str).unwrap_or("");
    let mut shared = vec![server_id.to_owned()];
    if let Some(servers) = settings.get("mcpServers").and_then(Value::as_array) {
        for other in servers {
            let oid = other.get("id").and_then(Value::as_str).unwrap_or("");
            if oid.is_empty() || oid == server_id {
                continue;
            }
            let ourl = other
                .get("transport")
                .and_then(|t| t.get("url"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if !target_url.is_empty() && ourl == target_url {
                shared.push(oid.to_owned());
            }
        }
    }
    Ok((server, shared))
}

pub(super) fn has_authorization_header(server: &Value) -> bool {
    server
        .get("transport")
        .and_then(|t| t.get("headers"))
        .and_then(Value::as_object)
        .is_some_and(|headers| {
            headers
                .keys()
                .any(|k| k.eq_ignore_ascii_case("authorization"))
        })
}
