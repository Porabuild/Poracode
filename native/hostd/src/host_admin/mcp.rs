//! Saved MCP server inventory and configuration.

use super::*;

const DEFAULT_MCP_TIMEOUT_MS: u64 = 30_000;
const REDACTED_SECRET_VALUE: &str = "\u{ab}redacted\u{bb}";
/// Names of the built-in servers (`BUILT_IN_MCP_SERVER_NAMES`).
const RESERVED_MCP_SERVER_NAMES: [&str; 5] = [
    "browser",
    "crossagents",
    "chrome",
    "computer_use",
    "poracode",
];

impl HostAdminService {
    pub(super) fn handle_mcp_list(&self) -> Result<Value, String> {
        let settings = self.read_settings_map()?;
        let servers = settings
            .get("mcpServers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .iter()
            .map(summarize_mcp_server)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_INVENTORY_FORMAT_VERSION,
            "scope": "saved-user",
            "servers": servers,
        }))
    }

    pub(super) fn handle_mcp_inspect(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let server = self.saved_mcp_server(server_id)?;
        let summary = summarize_mcp_server(&server)?;
        let mut obj = summary
            .as_object()
            .cloned()
            .ok_or_else(|| "Invalid MCP server summary.".to_owned())?;
        let stdio = server["transport"]["type"] == "stdio";
        let names = |field: &str| {
            server["transport"][field]
                .as_object()
                .map(|values| values.keys().cloned().collect::<Vec<_>>())
                .unwrap_or_default()
        };
        let env_names = if stdio { names("env") } else { Vec::new() };
        let header_names = if stdio { Vec::new() } else { names("headers") };
        let disabled_tools = server
            .get("disabledTools")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        obj.insert("environmentNames".to_owned(), json!(env_names));
        obj.insert("headerNames".to_owned(), json!(header_names));
        obj.insert("disabledTools".to_owned(), json!(disabled_tools));
        Ok(json!({
            "formatVersion": HOST_ADMIN_INVENTORY_FORMAT_VERSION,
            "scope": "saved-user",
            "server": Value::Object(obj),
        }))
    }

    pub(super) fn handle_mcp_check_add(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", HOST_ADMIN_MAX_REQUEST_BYTES)?;
        let name = req_nonempty_str(command, "name", HOST_ADMIN_MAX_REQUEST_BYTES)?;
        validate_mcp_server_name(name)?;
        self.assert_can_persist_secrets()?;
        let servers = saved_mcp_servers(&self.read_settings_map()?);
        if servers
            .iter()
            .any(|server| server["id"] == server_id || same_mcp_server_name(server, name))
        {
            return Err(
                "A saved user MCP server already uses this ID or name. Use mcp configure for replacement; no values were collected or saved."
                    .to_owned(),
            );
        }
        Ok(json!({
            "formatVersion": HOST_ADMIN_INVENTORY_FORMAT_VERSION,
            "scope": "saved-user",
            "checked": true,
            "serverId": server_id,
            "name": name,
        }))
    }

    pub(super) fn handle_mcp_add(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let server = self.submitted_mcp_server(command)?;
        let server_id = server["id"].clone();
        let server_name = server["name"].as_str().unwrap_or_default().to_owned();
        self.edit_settings_field("mcpServers", is_active, |current| {
            let mut list = current.as_array().cloned().unwrap_or_default();
            if list.iter().any(|existing| existing["id"] == server_id) {
                return Err(
                    "A saved MCP server already uses this ID. Use mcp configure with its exact ID."
                        .to_owned(),
                );
            }
            assert_unique_mcp_name(&list, &server_id, &server_name)?;
            list.push(server.clone());
            Ok(Value::Array(list))
        })?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_MCP_DEFINITION_FORMAT_VERSION,
            "scope": "saved-user",
            "change": "add",
            "serverId": server_id,
        }))
    }

    pub(super) fn handle_mcp_prepare_configuration(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        self.assert_can_persist_secrets()?;
        let server = self.saved_mcp_server(server_id)?;
        let mut summary = summarize_mcp_server(&server)?;
        summary["serverRevision"] = json!(self.mcp_revision(&server)?);
        Ok(summary)
    }

    pub(super) fn handle_mcp_configure_checked(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let expected = req_sha256_hex(command, "expectedServerRevision")?;
        let server = self.submitted_mcp_server(command)?;
        let server_id = server["id"].clone();
        let server_name = server["name"].as_str().unwrap_or_default().to_owned();
        self.edit_settings_field("mcpServers", is_active, |current| {
            let mut list = current.as_array().cloned().unwrap_or_default();
            let position =
                require_saved_mcp_server(&list, server_id.as_str().unwrap_or_default())?;
            if self.mcp_revision(&list[position])? != expected {
                return Err(
                    "The selected MCP server changed. Nothing was saved; run mcp configure again and review its definition."
                        .to_owned(),
                );
            }
            assert_unique_mcp_name(&list, &server_id, &server_name)?;
            list[position] = server.clone();
            Ok(Value::Array(list))
        })?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_MCP_DEFINITION_FORMAT_VERSION,
            "scope": "saved-user",
            "change": "configure",
            "serverId": server_id,
        }))
    }

    pub(super) fn handle_mcp_set_enabled(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let enabled = command
            .get("enabled")
            .and_then(Value::as_bool)
            .ok_or_else(|| "Missing enabled boolean.".to_owned())?;
        self.edit_settings_field("mcpServers", is_active, |current| {
            let mut list = current.as_array().cloned().unwrap_or_default();
            let position = require_saved_mcp_server(&list, server_id)?;
            list[position]["enabled"] = json!(enabled);
            Ok(Value::Array(list))
        })?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_MCP_CHANGE_FORMAT_VERSION,
            "scope": "saved-user",
            "serverId": server_id,
            "change": "set-enabled",
            "enabled": enabled,
        }))
    }

    pub(super) fn handle_mcp_remove(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        self.edit_settings_field("mcpServers", is_active, |current| {
            let mut list = current.as_array().cloned().unwrap_or_default();
            list.remove(require_saved_mcp_server(&list, server_id)?);
            Ok(Value::Array(list))
        })?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_MCP_CHANGE_FORMAT_VERSION,
            "scope": "saved-user",
            "serverId": server_id,
            "change": "remove",
        }))
    }

    fn saved_mcp_server(&self, server_id: &str) -> Result<Value, String> {
        let servers = saved_mcp_servers(&self.read_settings_map()?);
        Ok(servers[require_saved_mcp_server(&servers, server_id)?].clone())
    }

    /// A complete submitted definition, with the schema defaults applied and
    /// its values sealed. Only the public fields can be set.
    pub(super) fn submitted_mcp_server(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        self.assert_can_persist_secrets()?;
        let raw = command
            .get("server")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing server definition.".to_owned())?;
        only_fields(
            raw,
            &[
                "id",
                "name",
                "description",
                "enabled",
                "timeoutMs",
                "disabledTools",
                "transport",
            ],
        )?;
        let id = req_nonempty_str(raw, "id", HOST_ADMIN_MAX_REQUEST_BYTES)?;
        let name = req_nonempty_str(raw, "name", HOST_ADMIN_MAX_REQUEST_BYTES)?;
        validate_mcp_server_name(name)?;
        let mut server = json!({
            "id": id,
            "name": name,
            "description": typed_or(raw, "description", Value::is_string, json!(""))?,
            "enabled": typed_or(raw, "enabled", Value::is_boolean, json!(true))?,
            "timeoutMs": typed_or(
                raw,
                "timeoutMs",
                |value| value.as_u64().is_some_and(|timeout| timeout > 0),
                json!(DEFAULT_MCP_TIMEOUT_MS),
            )?,
        });
        if let Some(disabled) = raw.get("disabledTools") {
            if !disabled.as_array().is_some_and(|tools| {
                tools
                    .iter()
                    .all(|tool| tool.as_str().is_some_and(|tool| !tool.is_empty()))
            }) {
                return Err("Invalid MCP definition field 'disabledTools'.".to_owned());
            }
            server["disabledTools"] = disabled.clone();
        }
        let transport = raw
            .get("transport")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing MCP server transport.".to_owned())?;
        if json!(transport).to_string().contains(REDACTED_SECRET_VALUE) {
            return Err(
                "Full MCP definitions require explicit values, not redaction markers. No stored credentials were copied."
                    .to_owned(),
            );
        }
        server["transport"] = self.submitted_mcp_transport(transport)?;
        Ok(server)
    }

    fn submitted_mcp_transport(&self, raw: &Map<String, Value>) -> Result<Value, String> {
        let values = |field: &str| -> Result<Value, String> {
            match raw.get(field) {
                None => Ok(json!({})),
                Some(Value::Object(map)) => Ok(Value::Object(self.seal_mcp_kv(map)?)),
                Some(_) => Err(format!("Invalid MCP definition field '{field}'.")),
            }
        };
        match req_nonempty_str(raw, "type", 32)? {
            "stdio" => {
                only_fields(raw, &["type", "command", "args", "env", "cwd"])?;
                let strings = |value: &Value| {
                    value
                        .as_array()
                        .is_some_and(|items| items.iter().all(Value::is_string))
                };
                let mut transport = json!({
                    "type": "stdio",
                    "command": req_nonempty_str(raw, "command", HOST_ADMIN_MAX_REQUEST_BYTES)?,
                    "args": typed_or(raw, "args", strings, json!([]))?,
                    "env": values("env")?,
                });
                if raw.contains_key("cwd") {
                    transport["cwd"] =
                        json!(req_nonempty_str(raw, "cwd", HOST_ADMIN_MAX_REQUEST_BYTES)?);
                }
                Ok(transport)
            }
            kind @ ("http" | "sse") => {
                only_fields(raw, &["type", "url", "headers"])?;
                let url = req_nonempty_str(raw, "url", HOST_ADMIN_MAX_REQUEST_BYTES)?;
                if !crate::native_supervisor::user_mcp::valid_url(url.trim()) {
                    return Err("Invalid MCP server URL.".to_owned());
                }
                if let Some(headers) = raw.get("headers") {
                    let parsed: BTreeMap<String, String> = serde_json::from_value(headers.clone())
                        .map_err(|_| "Invalid MCP server headers.".to_owned())?;
                    if !crate::native_supervisor::user_mcp::valid_headers(&parsed) {
                        return Err("Invalid MCP server headers.".to_owned());
                    }
                }
                Ok(json!({ "type": kind, "url": url, "headers": values("headers")? }))
            }
            other => Err(format!("Unsupported MCP transport type '{other}'.")),
        }
    }

    pub(super) fn seal_mcp_kv(
        &self,
        map: &Map<String, Value>,
    ) -> Result<Map<String, Value>, String> {
        let mut out = Map::new();
        for (k, v) in map {
            if k == "__proto__" || k.is_empty() {
                return Err("Unsupported MCP value name.".to_owned());
            }
            let plain = v
                .as_str()
                .ok_or_else(|| format!("MCP value for '{k}' must be a string."))?;
            if is_encrypted_secret(plain) {
                return Err(
                    "Enter plaintext MCP values; stored ciphertext cannot be imported.".to_owned(),
                );
            }
            out.insert(k.clone(), json!(self.seal_secret(plain)?));
        }
        Ok(out)
    }

    pub(super) fn mcp_revision(&self, server: &Value) -> Result<String, String> {
        let canonical = canonical_json(server);
        let serialized = serde_json::to_string(&canonical).map_err(|err| err.to_string())?;
        let mut message = b"mcp-v1\0".to_vec();
        message.extend_from_slice(serialized.as_bytes());
        Ok(hmac_sha256_hex(&self.hmac_secret, &message))
    }
}

pub(super) fn saved_mcp_servers(settings: &Map<String, Value>) -> Vec<Value> {
    settings
        .get("mcpServers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// Position of the one saved server with this id.
pub(super) fn require_saved_mcp_server(
    servers: &[Value],
    server_id: &str,
) -> Result<usize, String> {
    let mut matches = servers
        .iter()
        .enumerate()
        .filter(|(_, server)| server["id"] == server_id);
    let (position, _) = matches.next().ok_or_else(|| {
        "Saved MCP server not found. Run mcp list; use its exact ID, not its name.".to_owned()
    })?;
    if matches.next().is_some() {
        return Err(
            "More than one saved MCP server uses this ID. Repair duplicate IDs in the saved configuration; no server was selected."
                .to_owned(),
        );
    }
    Ok(position)
}

fn same_mcp_server_name(server: &Value, name: &str) -> bool {
    server["name"]
        .as_str()
        .is_some_and(|other| other.trim().to_lowercase() == name.trim().to_lowercase())
}

fn assert_unique_mcp_name(servers: &[Value], server_id: &Value, name: &str) -> Result<(), String> {
    if servers
        .iter()
        .any(|server| server["id"] != *server_id && same_mcp_server_name(server, name))
    {
        return Err(
            "A saved MCP server already uses this name. Choose a unique name; no other server was replaced."
                .to_owned(),
        );
    }
    Ok(())
}

fn only_fields(raw: &Map<String, Value>, allowed: &[&str]) -> Result<(), String> {
    match raw.keys().find(|key| !allowed.contains(&key.as_str())) {
        Some(key) => Err(format!("Unsupported MCP definition field '{key}'.")),
        None => Ok(()),
    }
}

fn typed_or(
    raw: &Map<String, Value>,
    field: &str,
    accepts: impl Fn(&Value) -> bool,
    default: Value,
) -> Result<Value, String> {
    match raw.get(field) {
        None => Ok(default),
        Some(value) if accepts(value) => Ok(value.clone()),
        Some(_) => Err(format!("Invalid MCP definition field '{field}'.")),
    }
}

pub(super) fn summarize_mcp_server(server: &Value) -> Result<Value, String> {
    let obj = server
        .as_object()
        .ok_or_else(|| "Corrupted MCP server entry.".to_owned())?;
    let id = req_nonempty_str(obj, "id", HOST_ADMIN_MAX_REQUEST_BYTES)?;
    let name = req_nonempty_str(obj, "name", HOST_ADMIN_MAX_REQUEST_BYTES)?;
    let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let transport = obj
        .get("transport")
        .and_then(|t| t.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("stdio");
    let timeout_ms = obj
        .get("timeoutMs")
        .and_then(Value::as_u64)
        .filter(|t| *t > 0)
        .unwrap_or(DEFAULT_MCP_TIMEOUT_MS);
    let disabled_tool_count = obj
        .get("disabledTools")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    Ok(json!({
        "id": id,
        "name": name,
        "enabled": enabled,
        "transport": transport,
        "timeoutMs": timeout_ms,
        "disabledToolCount": disabled_tool_count,
    }))
}

/// `isValidMcpServerName`: the shared pattern, minus the built-in names.
pub(super) fn validate_mcp_server_name(name: &str) -> Result<(), String> {
    let mut bytes = name.bytes();
    let valid = bytes.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && bytes.all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        && !RESERVED_MCP_SERVER_NAMES
            .iter()
            .any(|reserved| reserved.eq_ignore_ascii_case(name));
    if !valid {
        return Err("Invalid MCP server name.".to_owned());
    }
    Ok(())
}
