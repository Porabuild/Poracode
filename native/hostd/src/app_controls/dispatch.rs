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
        if let Some(result) = self.project_tool(name, args, identity) {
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
                        .ok_or_else(|| format!("Unknown settings section: {section}"))?;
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
            "get_app_info" => Ok(json!({
                "appVersion": self.app_version,
                "helperVersion": crate::HELPER_VERSION,
                "platform": crate::platform_name(),
                "arch": crate::arch_name(),
            })),
            "get_usage" => {
                let offset = args.get("offset").and_then(Value::as_i64).unwrap_or(0);
                let today_index = args.get("todayIndex").and_then(Value::as_i64).unwrap_or(0);
                self.db.usage_summary(offset, today_index)
            }
            "search" => {
                let query = args
                    .get("query")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                if query.is_empty() {
                    return Err("query must be non-empty".to_owned());
                }
                self.db.search_conversations(query)
            }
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
            "get_current_thread" => {
                let id = identity
                    .thread_id
                    .as_deref()
                    .ok_or_else(|| "No calling thread identity on MCP session.".to_owned())?;
                self.db
                    .execute_op("read_thread", &json!({ "id": id }))
                    .map_err(|e| e.message)
            }
            "list_threads" => {
                let project_id = args.get("projectId").and_then(Value::as_str);
                let threads = self.db.threads(project_id)?;
                Ok(json!({ "threads": threads }))
            }
            "get_thread" => {
                let id = req_str(args, "threadId")?;
                let thread = self
                    .db
                    .execute_op("read_thread", &json!({ "id": id }))
                    .map_err(|e| e.message)?;
                if thread.is_null() {
                    return Err("Thread not found.".to_owned());
                }
                Ok(thread)
            }
            "read_thread" | "read_thread_history" => {
                let id = req_str(args, "threadId")?;
                if id.starts_with("xhost-thread-read:v2.") && !self.db.thread_exists(id) {
                    if identity
                        .disabled_tools
                        .iter()
                        .any(|tool| tool == "read_thread")
                    {
                        return Err("Tool disabled: read_thread".into());
                    }
                    let target = identity
                        .thread_id
                        .as_deref()
                        .ok_or("Cross-host reads require a receiving thread.")?;
                    return self.events.relay.read(&self.db, target, args);
                }
                if let Some(native) = self.native_supervisor.as_ref().and_then(Weak::upgrade) {
                    native.flush_runtime_events(id);
                }
                let read_notice = || {
                    let (gap, notice) = self.db.read_runtime_gap_and_notice(id)?;
                    if gap.is_some() {
                        return Err("Thread has an unacknowledged runtime history gap; acknowledge the gap before reading.".to_owned());
                    }
                    Ok(notice)
                };
                read_notice()?;
                let mut history = self
                    .db
                    .thread_history(id)?
                    .ok_or_else(|| "Thread not found.".to_owned())?;
                let notice = read_notice()?;
                if let Some(notice) = notice {
                    history["runtimeNotice"] = notice;
                }
                Ok(history)
            }
            "update_thread" => {
                let id = req_str(args, "threadId")?;
                let mut patch = args.clone();
                if let Some(obj) = patch.as_object_mut()
                    && let Some(rename) = obj.remove("rename")
                {
                    obj.insert("title".to_owned(), rename);
                }
                self.db
                    .update_thread_metadata(id, &patch, &self.events)?
                    .ok_or_else(|| "Thread not found.".to_owned())
            }
            "create_thread" => self.call_supervisor("startThread", args.clone()),
            "send_to_thread" => self.call_supervisor("sendThreadInput", args.clone()),
            "stop_thread" => {
                let id = req_str(args, "threadId")?;
                if identity.thread_id.as_deref() == Some(id) {
                    return Err("You cannot stop your own thread.".to_owned());
                }
                self.call_supervisor("interruptThread", args.clone())
            }
            "steer_thread" => self.call_supervisor("setPendingSteer", args.clone()),
            "thread_goal" => self.call_supervisor("controlThreadGoal", args.clone()),
            "reopen_thread" => self.call_supervisor("ensureThreadRunning", args.clone()),
            // Schedules & PR watches
            "list_schedules" => self.db.schedules(),
            "create_schedule" | "update_schedule" => {
                let task = args.get("task").unwrap_or(args);
                self.db.upsert_schedule(task, &self.events)
            }
            "delete_schedule" => {
                let id = req_str(args, "id")?;
                let deleted = self.db.delete_schedule(id, &self.events)?;
                Ok(json!({ "ok": true, "deleted": deleted }))
            }
            "list_schedule_runs" => {
                let id = req_str(args, "id")?;
                self.db
                    .execute_op("read_schedule_runs", &json!({ "id": id }))
                    .map_err(|e| e.message)
            }
            "list_schedule_run_inbox" => self
                .db
                .execute_op("read_schedule_inbox", args)
                .map_err(|e| e.message),
            "pr_watch" => match args.get("action").and_then(Value::as_str) {
                Some("list") | None => self.db.pr_watches(),
                Some("upsert") => {
                    let watch = args.get("watch").unwrap_or(args);
                    self.db.upsert_pr_watch(watch, &self.events)
                }
                Some("delete") => {
                    let project_id = req_str(args, "projectId")?;
                    let pr_number = args
                        .get("prNumber")
                        .and_then(Value::as_i64)
                        .ok_or_else(|| "prNumber is required".to_owned())?;
                    let deleted = self
                        .db
                        .delete_pr_watch(project_id, pr_number, &self.events)?;
                    Ok(json!({ "ok": true, "deleted": deleted }))
                }
                Some(other) => Err(format!("Unsupported pr_watch action: {other}")),
            },
            // Memory tools
            "memory_list" => self.db.memory_entries(),
            "memory_save" => {
                let entry = args.get("entry").unwrap_or(args);
                self.db.upsert_memory_entry(entry, &self.events)
            }
            "memory_delete" => {
                let id = req_str(args, "id")?;
                let deleted = self.db.delete_memory_entry(id, &self.events)?;
                Ok(json!({ "ok": true, "deleted": deleted }))
            }
            // Supervisor-routed tools (terminals, git, github, reviews, files, devices, etc.)
            "list_terminals" => self.call_supervisor("listTerminals", args.clone()),
            "read_terminal" => self.call_supervisor("readTerminalScrollback", args.clone()),
            "git_status" => self.call_supervisor("getGitStatus", args.clone()),
            "git_diff" => self.call_supervisor("getGitDiff", args.clone()),
            "git_stage" => self.call_supervisor("gitStage", args.clone()),
            "git_commit" => self.call_supervisor("gitCommit", args.clone()),
            "git_sync" => self.call_supervisor("gitSync", args.clone()),
            "gh_list_prs" => self.call_supervisor("ghListPrs", args.clone()),
            "gh_get_pr" => self.call_supervisor("ghGetPrDetails", args.clone()),
            other => self.call_supervisor(other, args.clone()),
        }
    }

    pub(super) fn call_supervisor(&self, method: &str, payload: Value) -> Result<Value, String> {
        if crate::http_v3::has_untrusted_launch_overrides(method, &payload) {
            return Err("Process launch overrides are not allowed.".to_owned());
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

pub(super) fn req_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{key} is required"))
}
