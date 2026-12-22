//! Saved MCP server inventory and configuration.

use super::*;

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
        let settings = self.read_settings_map()?;
        let server = find_mcp_server(&settings, server_id)?;
        let summary = summarize_mcp_server(&server)?;
        let mut obj = summary
            .as_object()
            .cloned()
            .ok_or_else(|| "Invalid MCP server summary.".to_owned())?;
        let env_names = server
            .get("transport")
            .and_then(|t| t.get("env"))
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        let header_names = server
            .get("transport")
            .and_then(|t| t.get("headers"))
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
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
        let name = req_nonempty_str(command, "name", 256)?;
        validate_mcp_server_name(name)?;
        self.assert_can_persist_secrets()?;
        let settings = self.read_settings_map()?;
        if let Some(servers) = settings.get("mcpServers").and_then(Value::as_array) {
            for s in servers {
                let sid = s.get("id").and_then(Value::as_str).unwrap_or("");
                let sname = s.get("name").and_then(Value::as_str).unwrap_or("");
                if sid == server_id || sname.eq_ignore_ascii_case(name) {
                    return Err(
                        "A saved user MCP server already uses this ID or name. Use mcp configure for replacement; no values were collected or saved."
                            .to_owned(),
                    );
                }
            }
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
        let raw_server = command
            .get("server")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing server definition.".to_owned())?;
        let sealed_server = self.validate_and_seal_mcp_server(raw_server)?;
        let server_id = sealed_server
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing MCP server id.".to_owned())?
            .to_owned();
        let server_name = sealed_server
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing MCP server name.".to_owned())?
            .to_owned();

        self.edit_settings_field("mcpServers", is_active, |current| {
            let mut list = current.as_array().cloned().unwrap_or_default();
            for existing in &list {
                let eid = existing.get("id").and_then(Value::as_str).unwrap_or("");
                let ename = existing.get("name").and_then(Value::as_str).unwrap_or("");
                if eid == server_id || ename.eq_ignore_ascii_case(&server_name) {
                    return Err(
                        "A saved user MCP server already uses this ID or name. Use mcp configure for replacement."
                            .to_owned(),
                    );
                }
            }
            list.push(sealed_server.clone());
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
        let settings = self.read_settings_map()?;
        let server = find_mcp_server(&settings, server_id)?;
        let mut summary = summarize_mcp_server(&server)?
            .as_object()
            .cloned()
            .ok_or_else(|| "Invalid MCP server summary.".to_owned())?;
        summary.insert(
            "serverRevision".to_owned(),
            json!(self.mcp_revision(&server)?),
        );
        Ok(Value::Object(summary))
    }

    pub(super) fn handle_mcp_configure_checked(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let raw_server = command
            .get("server")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing server definition.".to_owned())?;
        let expected_rev = req_sha256_hex(command, "expectedServerRevision")?;
        let sealed_server = self.validate_and_seal_mcp_server(raw_server)?;
        let server_id = sealed_server
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing MCP server id.".to_owned())?
            .to_owned();
        let server_name = sealed_server
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing MCP server name.".to_owned())?
            .to_owned();

        self.edit_settings_field("mcpServers", is_active, |current| {
            let mut list = current.as_array().cloned().unwrap_or_default();
            let pos = list
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(&server_id))
                .ok_or_else(|| {
                    "MCP server not found. Run mcp list to inspect saved user servers.".to_owned()
                })?;
            let actual_rev = self.mcp_revision(&list[pos])?;
            if actual_rev != expected_rev {
                return Err("MCP server configuration changed since preparation. Retry.".to_owned());
            }
            for (idx, other) in list.iter().enumerate() {
                if idx != pos
                    && other
                        .get("name")
                        .and_then(Value::as_str)
                        .is_some_and(|n| n.eq_ignore_ascii_case(&server_name))
                {
                    return Err("Another saved user MCP server already uses that name.".to_owned());
                }
            }
            list[pos] = sealed_server.clone();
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
            let pos = list
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(server_id))
                .ok_or_else(|| "MCP server not found. Run mcp list.".to_owned())?;
            let mut obj = list[pos]
                .as_object()
                .cloned()
                .ok_or_else(|| "Corrupted MCP server entry.".to_owned())?;
            obj.insert("enabled".to_owned(), json!(enabled));
            list[pos] = Value::Object(obj);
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
            let pos = list
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(server_id))
                .ok_or_else(|| "MCP server not found. Run mcp list.".to_owned())?;
            list.remove(pos);
            Ok(Value::Array(list))
        })?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_MCP_CHANGE_FORMAT_VERSION,
            "scope": "saved-user",
            "serverId": server_id,
            "change": "remove",
        }))
    }

    pub(super) fn validate_and_seal_mcp_server(
        &self,
        raw: &Map<String, Value>,
    ) -> Result<Value, String> {
        let id = req_nonempty_str(raw, "id", 256)?;
        let name = req_nonempty_str(raw, "name", 256)?;
        validate_mcp_server_name(name)?;
        let transport = raw
            .get("transport")
            .and_then(Value::as_object)
            .cloned()
            .ok_or_else(|| "Missing MCP server transport.".to_owned())?;
        let transport_type = req_nonempty_str(&transport, "type", 32)?;
        let mut sealed_transport = transport.clone();

        match transport_type {
            "stdio" => {
                let _ = req_nonempty_str(&transport, "command", 4096)?;
                if let Some(env_map) = transport.get("env").and_then(Value::as_object) {
                    let sealed_env = self.seal_mcp_kv(env_map)?;
                    sealed_transport.insert("env".to_owned(), Value::Object(sealed_env));
                }
            }
            "http" | "sse" => {
                let url = req_nonempty_str(&transport, "url", 4096)?;
                if !crate::native_supervisor::user_mcp::valid_url(url) {
                    return Err("Invalid MCP server URL.".to_owned());
                }
                if let Some(headers) = transport.get("headers") {
                    let parsed: BTreeMap<String, String> = serde_json::from_value(headers.clone())
                        .map_err(|_| "Invalid MCP server headers.".to_owned())?;
                    if !crate::native_supervisor::user_mcp::valid_headers(&parsed) {
                        return Err("Invalid MCP server headers.".to_owned());
                    }
                    let headers_map = headers
                        .as_object()
                        .ok_or_else(|| "Invalid MCP server headers.".to_owned())?;
                    let sealed_headers = self.seal_mcp_kv(headers_map)?;
                    sealed_transport.insert("headers".to_owned(), Value::Object(sealed_headers));
                }
            }
            other => return Err(format!("Unsupported MCP transport type '{other}'.")),
        }

        let mut server = raw.clone();
        server.insert("id".to_owned(), json!(id));
        server.insert("name".to_owned(), json!(name));
        server.insert("transport".to_owned(), Value::Object(sealed_transport));
        Ok(Value::Object(server))
    }

    pub(super) fn seal_mcp_kv(
        &self,
        map: &Map<String, Value>,
    ) -> Result<Map<String, Value>, String> {
        if !map.is_empty() {
            self.assert_can_persist_secrets()?;
        }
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

pub(super) fn find_mcp_server(
    settings: &Map<String, Value>,
    server_id: &str,
) -> Result<Value, String> {
    settings
        .get("mcpServers")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|s| s.get("id").and_then(Value::as_str) == Some(server_id))
                .cloned()
        })
        .ok_or_else(|| {
            "MCP server not found. Run mcp list to inspect saved user servers.".to_owned()
        })
}

pub(super) fn summarize_mcp_server(server: &Value) -> Result<Value, String> {
    let obj = server
        .as_object()
        .ok_or_else(|| "Corrupted MCP server entry.".to_owned())?;
    let id = req_nonempty_str(obj, "id", 256)?;
    let name = req_nonempty_str(obj, "name", 256)?;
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
        .unwrap_or(30_000);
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

pub(super) fn validate_mcp_server_name(name: &str) -> Result<(), String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 120 || trimmed == "__proto__" || trimmed.contains('\0')
    {
        return Err("Invalid MCP server name.".to_owned());
    }
    Ok(())
}
