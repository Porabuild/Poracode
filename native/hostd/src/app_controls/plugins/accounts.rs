//! `manage_plugin_accounts`: a plugin's OAuth accounts, through the same
//! supervisor command as Settings.

#[cfg(test)]
mod tests;

use serde_json::{Value, json};

use super::plugin_name;
use crate::app_controls::arg_values::{only, opt_str};
use crate::app_controls::mcp_servers::{DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS};
use crate::app_controls::{AppControlsMcpServer, ToolSpec, req_str, tool};
use crate::secret_keyring::SecretKeyring;

const ACTIONS: [&str; 5] = ["list", "begin", "wait", "select", "logout"];

pub(super) fn spec() -> ToolSpec {
    let text = json!({ "type": "string", "minLength": 1 });
    tool(
        "manage_plugin_accounts",
        "plugins",
        "List, connect, select, or log out of OAuth service accounts for an installed plugin. Use action list for account IDs and list_plugins for server names. For begin supply serverName and a user-assigned label; accountId reconnects an existing account. Give the user the returned authorizationUrl and call wait with flowId. Select and logout require serverName and accountId. Only account metadata is returned.",
        false,
        false,
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["action", "pluginName"],
            "properties": {
                "action": { "type": "string", "enum": ACTIONS },
                "pluginName": text,
                "serverName": text,
                "accountId": { "type": "string", "format": "uuid" },
                "label": { "type": "string", "minLength": 1, "maxLength": 120 },
                "flowId": text,
                "waitSeconds": { "type": "integer", "minimum": 1, "maximum": MAX_WAIT_SECONDS },
            },
        }),
    )
}

impl AppControlsMcpServer {
    pub(super) fn manage_plugin_accounts(&self, args: &Value) -> Result<Value, String> {
        only(
            args,
            &[
                "action",
                "pluginName",
                "serverName",
                "accountId",
                "label",
                "flowId",
                "waitSeconds",
            ],
        )?;
        let action = req_str(args, "action")?;
        let plugin = plugin_name(args, "pluginName")?;
        let list = json!({ "action": "list", "pluginName": plugin });
        if action == "list" {
            return self.plugin_accounts(plugin, list);
        }
        if action == "wait" {
            let flow_id =
                opt_str(args, "flowId")?.ok_or("Provide the flowId returned by begin.")?;
            let seconds = args["waitSeconds"].as_u64().unwrap_or(DEFAULT_WAIT_SECONDS);
            let mut reply = self.wait_for_sign_in(flow_id, seconds);
            reply["accounts"] = self.plugin_accounts(plugin, list)?["accounts"].clone();
            return Ok(reply);
        }
        let server =
            opt_str(args, "serverName")?.ok_or("Provide a serverName from list_plugins.")?;
        SecretKeyring::for_root(self.settings.data_root()).assert_can_persist()?;
        let mut command = json!({ "action": action, "pluginName": plugin, "serverName": server });
        if action == "begin" {
            let label =
                req_str(args, "label").map_err(|_| "Provide a user-assigned account label.")?;
            command["label"] = json!(label);
            if let Some(account) = opt_str(args, "accountId")? {
                command["accountId"] = json!(account);
            }
        } else {
            command["accountId"] = json!(
                opt_str(args, "accountId")?
                    .ok_or("Provide an accountId from manage_plugin_accounts with action list.")?
            );
        }
        let reply = self.plugin_accounts(plugin, command)?;
        // Wait from now, so the flow completes even if the next call is late.
        if reply["authorization"]["status"] == "redirect"
            && let Some(flow_id) = reply["authorization"]["flowId"].as_str()
        {
            self.watch_sign_in(flow_id);
        }
        Ok(reply)
    }

    fn plugin_accounts(&self, plugin: &str, command: Value) -> Result<Value, String> {
        let result = self.call_supervisor("pluginAccounts", command)?;
        let accounts = result["accounts"]
            .as_array()
            .filter(|accounts| accounts.iter().all(|one| one["pluginName"] == plugin))
            .ok_or("The supervisor returned a different plugin account inventory.")?;
        let mut reply = json!({ "accounts": accounts });
        for key in ["accountId", "authorization"] {
            if !result[key].is_null() {
                reply[key] = result[key].clone();
            }
        }
        Ok(reply)
    }
}
