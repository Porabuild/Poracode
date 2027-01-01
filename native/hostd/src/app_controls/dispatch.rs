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
        self.check_args("poracode_discover", args)?;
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
                    let mut row = discovery_row(spec);
                    row["description"] = json!(spec.description);
                    row["inputSchema"] = spec.input_schema.clone();
                    found.push(row);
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

        let enabled = self
            .tools
            .iter()
            .filter(|spec| spec.domain != "gateway" && !disabled.contains(spec.name));
        if domain_filter.is_none() && args.get("query").is_none() {
            return Ok(operation_index(&enabled.collect::<Vec<_>>()));
        }
        let matches: Vec<&ToolSpec> = enabled
            .filter(|spec| {
                domain_filter.is_none_or(|d| spec.domain == d) && {
                    let hay = format!("{} {} {}", spec.name, spec.domain, spec.description)
                        .to_ascii_lowercase();
                    query_tokens.iter().all(|tok| hay.contains(tok))
                }
            })
            .collect();

        let inline_schemas = matches.len() <= INLINE_SCHEMA_MATCHES;
        let operations: Vec<Value> = matches
            .iter()
            .map(|spec| {
                let mut row = discovery_row(spec);
                row["summary"] = json!(summarize(spec.description));
                if inline_schemas {
                    row["inputSchema"] = spec.input_schema.clone();
                }
                row
            })
            .collect();
        Ok(json!({ "count": matches.len(), "operations": operations }))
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
            return Err(format!(
                "Tool disabled by Poracode: {operation}. Ask the user to enable it in App Controls settings."
            ));
        }
        let spec = &self.tools[idx];
        if read_only_required && !spec.read_only {
            return Err(format!(
                "Operation \"{operation}\" can mutate state and cannot run via poracode_read. Call poracode_run instead."
            ));
        }
        let params = args.get("params").cloned().unwrap_or_else(|| json!({}));
        self.dispatch_operation(operation, &params, identity)
            .map_err(|error| {
                // Quote the schema when the arguments are what was refused.
                match self.check_args(operation, &params) {
                    Err(issue) if issue == error => invalid_params(spec, &issue),
                    _ => error,
                }
            })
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
        if let Some(result) = self.handoff_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.catalog_order_tool(name, args) {
            return result;
        }
        if let Some(result) = self.git_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.repository_tool(name, args, identity) {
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
        if let Some(result) = self.project_action_tool(name, args) {
            return result;
        }
        if let Some(result) = self.workspace_tool(name, args) {
            return result;
        }
        if let Some(result) = self.experiment_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.project_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.notes_tool(name, args) {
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
        if let Some(result) = self.provider_hooks_tool(name, args) {
            return result;
        }
        if let Some(result) = self.provider_installation_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.desktop_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.device_tool(name, args, identity) {
            return result;
        }
        if let Some(result) = self.transfer_tool(name, args, identity) {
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
            "get_usage" => self.provider_usage(args),
            "search" => self.search_tool(args),
            // Threads
            other => self.call_supervisor(other, args.clone()),
        }
    }

    /// Plan limits and reset windows, as the usage panel reads them.
    fn provider_usage(&self, args: &Value) -> Result<Value, String> {
        let method = if args["refresh"] == true {
            "refreshProviderUsage"
        } else {
            "getProviderUsage"
        };
        let payload = match args["providerId"].as_str() {
            Some(id) => json!({ "providerIds": [id] }),
            None => json!({}),
        };
        let response = self.call_supervisor(method, payload)?;
        Ok(json!({
            "fromCache": response["fromCache"],
            "count": response["snapshots"].as_array().map_or(0, Vec::len),
            "snapshots": response["snapshots"],
        }))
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

/// A listing this short carries the input schemas with it.
const INLINE_SCHEMA_MATCHES: usize = 5;
/// Larger schemas are named by their parameters in an argument error.
const ERROR_SCHEMA_CHARS: usize = 1_500;

/// Domains in the order the index lists them.
pub(super) const DISCOVERY_DOMAINS: [&str; 16] = [
    "threads",
    "terminals",
    "projects",
    "workspaces",
    "git",
    "reviews",
    "schedules",
    "files",
    "mcp",
    "plugins",
    "skills",
    "providers",
    "settings",
    "memory",
    "experiments",
    "devices",
];

fn discovery_row(spec: &ToolSpec) -> Value {
    let mut row = json!({
        "name": spec.name,
        "domain": spec.domain,
        "access": if spec.read_only { "read" } else { "write" },
    });
    if spec.direct {
        row["directTool"] = json!(true);
    }
    row
}

/// Every operation by name only, so the first look stays small.
fn operation_index(specs: &[&ToolSpec]) -> Value {
    let domains: Vec<Value> = DISCOVERY_DOMAINS
        .iter()
        .filter_map(|domain| {
            let mut entry = json!({ "domain": domain });
            let mut count = 0;
            for (access, read_only) in [("read", true), ("write", false)] {
                let names: Vec<&str> = specs
                    .iter()
                    .filter(|spec| spec.domain == *domain && spec.read_only == read_only)
                    .map(|spec| spec.name)
                    .collect();
                count += names.len();
                if !names.is_empty() {
                    entry[access] = json!(names);
                }
            }
            entry["count"] = json!(count);
            (count > 0).then_some(entry)
        })
        .collect();
    json!({ "domains": domains })
}

/// The first sentence, short enough for a listing row.
fn summarize(description: &str) -> String {
    let sentence = description.split(". ").next().unwrap_or_default().trim();
    let summary = format!("{}.", sentence.trim_end_matches('.'));
    if summary.chars().count() <= 140 {
        return summary;
    }
    let cut: String = summary.chars().take(139).collect();
    format!("{}\u{2026}", cut.trim_end())
}

fn invalid_params(spec: &ToolSpec, issue: &str) -> String {
    let name = spec.name;
    let schema = spec.input_schema.to_string();
    if schema.len() <= ERROR_SCHEMA_CHARS {
        return format!("Invalid params for {name}: {issue} Expected inputSchema: {schema}");
    }
    let accepted = spec.input_schema["properties"]
        .as_object()
        .map(|fields| {
            let names: Vec<&str> = fields.keys().map(String::as_str).collect();
            format!(" Accepted params: {}.", names.join(", "))
        })
        .unwrap_or_default();
    format!(
        "Invalid params for {name}: {issue}{accepted} Call poracode_discover({{ operations: [\"{name}\"] }}) for the full schema."
    )
}
