//! Tool calls.

use super::*;

impl AppControlsMcpServer {
    /// Execute one named `app-controls` tool or gateway call.
    pub fn dispatch_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        match name {
            "poracode_discover" => self.tool_discover(args, identity),
            "poracode_read" => self.tool_gateway_invoke(args, identity, true),
            "poracode_run" => self.tool_gateway_invoke(args, identity, false),
            _ => self.dispatch_operation(name, args, identity),
        }
    }

    pub(super) fn tool_discover(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let disabled: HashSet<&str> = identity.disabled_tools.iter().map(String::as_str).collect();
        if let Some(ops) = args.get("operations").and_then(Value::as_array) {
            let mut found = Vec::new();
            let mut unknown = Vec::new();
            let mut blocked = Vec::new();
            for op in ops {
                let Some(op_name) = op.as_str() else {
                    continue;
                };
                if disabled.contains(op_name) {
                    blocked.push(op_name);
                    continue;
                }
                if let Some(&idx) = self.tools_by_name.get(op_name) {
                    let spec = &self.tools[idx];
                    if matches!(
                        spec.name,
                        "poracode_discover" | "poracode_read" | "poracode_run"
                    ) {
                        unknown.push(op_name);
                        continue;
                    }
                    found.push(json!({
                        "name": spec.name,
                        "domain": spec.domain,
                        "access": if spec.read_only { "read" } else { "write" },
                        "description": spec.description,
                        "inputSchema": spec.input_schema,
                    }));
                } else {
                    unknown.push(op_name);
                }
            }
            let mut out = Map::new();
            out.insert("operations".to_owned(), Value::Array(found));
            if !unknown.is_empty() {
                out.insert("unknown".to_owned(), json!(unknown));
            }
            if !blocked.is_empty() {
                out.insert("disabled".to_owned(), json!(blocked));
            }
            return Ok(Value::Object(out));
        }

        let domain_filter = args.get("domain").and_then(Value::as_str);
        let query_tokens: Vec<String> = args
            .get("query")
            .and_then(Value::as_str)
            .map(|q| {
                q.to_ascii_lowercase()
                    .split(|c: char| !c.is_alphanumeric())
                    .filter(|t| !t.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();

        let matches: Vec<&ToolSpec> = self
            .tools
            .iter()
            .filter(|spec| {
                !matches!(
                    spec.name,
                    "poracode_discover" | "poracode_read" | "poracode_run"
                ) && !disabled.contains(spec.name)
                    && domain_filter.is_none_or(|d| spec.domain == d)
                    && (query_tokens.is_empty() || {
                        let hay = format!("{} {} {}", spec.name, spec.domain, spec.description)
                            .to_ascii_lowercase();
                        query_tokens.iter().all(|tok| hay.contains(tok))
                    })
            })
            .collect();

        Ok(json!({
            "count": matches.len(),
            "operations": matches.iter().map(|spec| json!({
                "name": spec.name,
                "domain": spec.domain,
                "access": if spec.read_only { "read" } else { "write" },
                "summary": spec.description,
            })).collect::<Vec<_>>()
        }))
    }

    pub(super) fn tool_gateway_invoke(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
        read_only_required: bool,
    ) -> Result<Value, String> {
        let operation = args
            .get("operation")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "operation is required".to_owned())?;
        if matches!(
            operation,
            "poracode_discover" | "poracode_read" | "poracode_run"
        ) {
            return Err(format!("Unknown Poracode operation: {operation}"));
        }
        let Some(&idx) = self.tools_by_name.get(operation) else {
            return Err(format!(
                "Unknown Poracode operation: {operation}. Call poracode_discover to list available operations."
            ));
        };
        if identity.disabled_tools.iter().any(|d| d == operation) {
            return Err(format!("Tool disabled by Poracode: {operation}"));
        }
        let spec = &self.tools[idx];
        if read_only_required && !spec.read_only {
            return Err(format!(
                "Operation \"{operation}\" can mutate state and cannot run via poracode_read. Call poracode_run instead."
            ));
        }
        let params = args.get("params").cloned().unwrap_or_else(|| json!({}));
        self.dispatch_operation(operation, &params, identity)
    }

    pub(super) fn dispatch_operation(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        // Both come before the check: review tools fill in the caller's
        // project first and then check the result themselves, and a paired
        // host's thread takes the relay's arguments, not this schema's.
        if let Some(result) = self.review_tool(name, args, identity) {
            return result;
        }
        if name == "read_thread_history"
            && let Some(result) = self.cross_host_read(args, identity)
        {
            return result;
        }
        self.check_args(name, args)?;
        if let Some(result) = self.thread_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.thread_runtime_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.thread_launch_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.thread_lifecycle_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.catalog_order_tool(name, args) {
            return result;
        }
        if let Some(result) = self.git_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.git_remote_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.worktree_tool(name, args) {
            return result;
        }
        if let Some(result) = self.git_text_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.file_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.terminal_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.workspace_tool(name, args) {
            return result;
        }
        if let Some(result) = self.experiment_tool(name, args) {
            return result;
        }
        if let Some(result) = self.project_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.mcp_server_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.plugin_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.skill_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.agent_tool(name, args) {
            return result;
        }
        if let Some(result) = self.provider_auth_tool(name, args) {
            return result;
        }
        if let Some(result) = self.provider_settings_tool(name, args) {
            return result;
        }
        if let Some(result) = self.provider_profile_tool(name, args) {
            return result;
        }
        if let Some(result) = self.provider_installation_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.desktop_tool(name, args) {
            return result;
        }
        if let Some(result) = self.schedule_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.memory_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.pr_watch_tool(name, args) {
            return result;
        }
        match name {
            // Settings tools (enforcing allow_privacy_write = false)
            "get_settings" => {
                let redacted = self.settings.read_redacted().map_err(|e| e.to_string())?;
                if let Some(section) = args.get("section").and_then(Value::as_str) {
                    let value = redacted
                        .get(section)
                        .cloned()
                        .ok_or_else(|| unknown_section(section, &redacted))?;
                    Ok(json!({ "section": section, "value": value }))
                } else {
                    Ok(json!({ "settings": redacted }))
                }
            }
            "update_settings" => {
                let patch = args
                    .get("patch")
                    .ok_or_else(|| "patch must be an object".to_owned())?;
                let expected = match args.get("expectedVersion") {
                    None | Some(Value::Null) => None,
                    Some(value) => Some(
                        value
                            .as_i64()
                            .filter(|v| *v >= 0)
                            .ok_or("expectedVersion must be a non-negative integer.")?,
                    ),
                };
                let (_, _) = self
                    .settings
                    .update_settings(patch, expected)
                    .map_err(|e| e.to_string())?;
                let mut keys: Vec<String> = patch
                    .as_object()
                    .map(|m| m.keys().cloned().collect())
                    .unwrap_or_default();
                keys.sort();
                Ok(json!({ "updated": true, "appliedKeys": keys }))
            }
            // App info & usage & search
            "get_app_info" => self.app_info(),
            "get_usage" => {
                let offset = args.get("offset").and_then(Value::as_i64).unwrap_or(0);
                let today_index = args.get("todayIndex").and_then(Value::as_i64).unwrap_or(0);
                self.db.usage_summary(offset, today_index)
            }
            "search" => self.search_tool(args),
            // Projects & notes
            "get_project_notes" => {
                let id = req_str(args, "projectId")?;
                let notes = self
                    .db
                    .project_notes(id)?
                    .ok_or_else(|| "Project not found.".to_owned())?;
                Ok(json!({ "projectId": id, "notes": notes }))
            }
            "update_project_notes" => {
                let id = req_str(args, "projectId")?;
                let base_rev = args.get("baseRevision").cloned();
                let replacement = json!({
                    "doc": args.get("doc").cloned().unwrap_or(Value::Null),
                    "todos": args.get("todos").cloned().unwrap_or_else(|| json!([])),
                });
                let now = now_iso_utc();
                match self.db.compare_and_set_project_notes(
                    id,
                    base_rev,
                    &replacement,
                    &now,
                    &self.events,
                )? {
                    ProjectNotesSave::Saved(notes) => {
                        Ok(json!({ "projectId": id, "notes": notes }))
                    }
                    ProjectNotesSave::ProjectMissing => Err("Project not found.".to_owned()),
                    ProjectNotesSave::Conflict => Err("Project notes conflict.".to_owned()),
                }
            }
            // Threads
            other => self.call_supervisor(other, args.clone()),
        }
    }

    pub(super) fn call_supervisor(&self, method: &str, payload: Value) -> Result<Value, String> {
        if crate::http_v3::has_untrusted_launch_overrides(method, &payload) {
            return Err("Process launch overrides are not allowed.".to_owned());
        }
        #[cfg(test)]
        if let Some(fake) = &self.fake_supervisor {
            return fake(method, payload);
        }
        let native = self.native_supervisor.as_ref().and_then(Weak::upgrade);
        if native.is_none() && self.supervisor_bridge.is_none() {
            return Err("Supervisor bridge is not configured on this host.".to_owned());
        }
        crate::native_supervisor::dispatch_native_or_bridge(
            native.as_deref(),
            self.supervisor_bridge.as_deref(),
            method,
            payload,
        )
        .map_err(|e| e.to_string())
    }
}

fn unknown_section(section: &str, settings: &Value) -> String {
    let mut valid: Vec<&str> = settings
        .as_object()
        .into_iter()
        .flatten()
        .map(|(key, _)| key.as_str())
        .collect();
    valid.sort_unstable();
    format!(
        "Unknown settings section: {section}. Valid sections: {}.",
        valid.join(", ")
    )
}
