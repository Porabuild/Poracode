//! Sessions that run in the Node sidecar.

use super::*;

// ---------------------------------------------------------------------------
// NodeSidecar lane (Class 3: cursor, claude)
// ---------------------------------------------------------------------------

pub(super) struct SidecarBridgeSink {
    pub(super) thread_id: String,
    pub(super) mapper: Mutex<CanonicalTurnMapper>,
    pub(super) reasoning_source: Mutex<Option<String>>,
    pub(super) sink: Arc<dyn ProviderEventSink>,
}

impl SidecarBridgeSink {
    pub(super) fn new(thread_id: &str, sink: Arc<dyn ProviderEventSink>) -> Arc<Self> {
        Arc::new(Self {
            thread_id: thread_id.to_owned(),
            mapper: Mutex::new(CanonicalTurnMapper::new(thread_id)),
            reasoning_source: Mutex::new(None),
            sink,
        })
    }
}

pub(super) fn parse_sidecar_thread_status(raw: &str) -> ThreadStatus {
    match raw {
        "working" => ThreadStatus::Working,
        "launching" => ThreadStatus::Launching,
        "needs_approval" | "needs-approval" | "needsApproval" => ThreadStatus::NeedsApproval,
        "needs_reply" | "needs-reply" | "needsReply" | "needs-input" | "needsInput" => {
            ThreadStatus::NeedsReply
        }
        "finished" | "completed" => ThreadStatus::Finished,
        "error" => ThreadStatus::Error,
        "inactive" => ThreadStatus::Inactive,
        _ => ThreadStatus::Idle,
    }
}

pub(super) fn parse_sidecar_thread_attention(
    raw: Option<&str>,
    status: ThreadStatus,
) -> ThreadAttention {
    match raw {
        Some("needs-approval" | "needs_approval" | "needsApproval") => {
            ThreadAttention::NeedsApproval
        }
        Some("needs-reply" | "needs_reply" | "needsReply" | "needs-input" | "needsInput") => {
            ThreadAttention::NeedsReply
        }
        Some("working") => ThreadAttention::Working,
        Some("error") => ThreadAttention::Error,
        Some("none" | "completed") => ThreadAttention::None,
        _ => match status {
            ThreadStatus::Working | ThreadStatus::Launching => ThreadAttention::Working,
            ThreadStatus::NeedsApproval => ThreadAttention::NeedsApproval,
            ThreadStatus::NeedsReply => ThreadAttention::NeedsReply,
            ThreadStatus::Error => ThreadAttention::Error,
            ThreadStatus::Inactive | ThreadStatus::Idle | ThreadStatus::Finished => {
                ThreadAttention::None
            }
        },
    }
}

impl SidecarSessionSink for SidecarBridgeSink {
    fn on_session_started(&self, _session_id: &str) {
        let mapper = lock_unpoisoned(&self.mapper);
        mapper.emit_session_started(self.sink.as_ref());
    }

    fn on_text_delta(&self, _session_id: &str, _turn_id: &str, delta: &str) {
        let mut mapper = lock_unpoisoned(&self.mapper);
        mapper.emit_text_delta(self.sink.as_ref(), delta);
    }

    fn on_tool_call(
        &self,
        _session_id: &str,
        _turn_id: &str,
        tool_call_id: &str,
        name: &str,
        status: SidecarToolCallStatus,
        input: Option<&Value>,
        result: Option<&Value>,
    ) {
        let status_str = match status {
            SidecarToolCallStatus::Running => "running",
            SidecarToolCallStatus::Completed => "success",
            SidecarToolCallStatus::Failed => "error",
        };
        let mut mapper = lock_unpoisoned(&self.mapper);
        mapper.emit_tool_call(
            self.sink.as_ref(),
            tool_call_id,
            name,
            status_str,
            input.cloned(),
            result.cloned(),
        );
    }

    fn on_runtime_event(&self, _session_id: &str, turn_id: &str, event: &SidecarRuntimeEvent) {
        let mut mapper = lock_unpoisoned(&self.mapper);
        match event {
            SidecarRuntimeEvent::ContentDelta {
                item_id,
                stream,
                delta,
                replace,
            } if stream == "reasoning_text" && !item_id.is_empty() => {
                let mut source = lock_unpoisoned(&self.reasoning_source);
                if source.as_ref() != Some(item_id) {
                    mapper.close_reasoning(self.sink.as_ref());
                    *source = Some(item_id.clone());
                }
                mapper.emit_reasoning_update(self.sink.as_ref(), delta, replace.unwrap_or(false));
            }
            SidecarRuntimeEvent::UsageSpent { usage }
                if matches!(usage.counter_kind.as_str(), "cumulative" | "per-call")
                    && !usage.scope_id.is_empty()
                    && !usage.sample_id.is_empty()
                    && usage.counter <= 9_007_199_254_740_991
                    && usage.cost.as_ref().is_none_or(|cost| {
                        cost.amount.as_f64().is_some_and(|amount| amount >= 0.0)
                            && cost.currency.len() == 3
                            && cost.currency.bytes().all(|b| b.is_ascii_uppercase())
                    }) =>
            {
                let mut usage = json!(usage);
                if usage.get("turnId").is_some() {
                    usage["turnId"] = json!(turn_id);
                }
                self.sink.on_runtime_event(json!({
                    "type": "usage.spent", "threadId": mapper.thread_id, "usage": usage
                }));
            }
            SidecarRuntimeEvent::ContextUpdated { usage }
                if usage.max_tokens != Some(0)
                    && usage.breakdown.as_ref().is_none_or(|entries| {
                        entries
                            .iter()
                            .all(|entry| !entry.id.is_empty() && !entry.label.is_empty())
                    }) =>
            {
                self.sink.on_runtime_event(json!({
                    "type": "context.updated", "threadId": mapper.thread_id, "usage": usage
                }));
            }
            _ => {}
        }
    }

    fn on_turn_completed(&self, _session_id: &str, turn_id: &str, stop_reason: Option<&str>) {
        let state = match stop_reason {
            Some("cancelled") => "cancelled",
            Some("interrupted") => "interrupted",
            Some("failed" | "error") => "failed",
            _ => "completed",
        };
        lock_unpoisoned(&self.mapper).emit_turn_result(self.sink.as_ref(), turn_id, state);
        // Draining a queued prompt synchronously re-enters this mapper.
        self.sink.on_turn_completed(turn_id, Some(state));
    }

    fn on_request_opened(&self, _session_id: &str, request_id: &str, method: &str, params: &Value) {
        self.sink.on_runtime_event(json!({
            "type": "request.opened",
            "threadId": self.thread_id,
            "requestId": request_id,
            "requestType": method,
            "payload": params,
        }));
    }

    fn on_request_resolved(&self, _session_id: &str, request_id: &str) {
        self.sink.on_runtime_event(json!({
            "type": "request.resolved",
            "threadId": self.thread_id,
            "requestId": request_id,
        }));
    }

    fn on_session_status(
        &self,
        _session_id: &str,
        status: &str,
        attention: Option<&str>,
        provider_session_id: Option<&str>,
    ) {
        if let Some(ref_id) = provider_session_id.filter(|s| !s.is_empty()) {
            self.sink.on_session_ref(ref_id);
        }
        let parsed_status = parse_sidecar_thread_status(status);
        let parsed_attention = parse_sidecar_thread_attention(attention, parsed_status);
        self.sink.on_status_change(parsed_status, parsed_attention);
    }

    fn on_session_warning(&self, _session_id: &str, message: &str) {
        self.sink.on_runtime_event(json!({
            "type": "warning",
            "threadId": self.thread_id,
            "message": message,
            "presentation": "notice",
        }));
    }

    fn on_error(&self, _session_id: Option<&str>, code: &str, message: &str, fatal: bool) {
        let mut mapper = lock_unpoisoned(&self.mapper);
        if fatal {
            mapper.close_open_items(self.sink.as_ref(), true);
        }
        let msg = if code.is_empty() {
            message.to_owned()
        } else {
            format!("{code}: {message}")
        };
        mapper.emit_error(self.sink.as_ref(), &msg);
        drop(mapper);
        if fatal {
            self.sink.on_exit(None, Some(&msg));
        }
    }
}

pub(super) fn sidecar_turn_settings(config: &Value, launch: &Value, local: bool) -> Value {
    let mut selected = json!({});
    for key in [
        "model",
        "effort",
        "contextSize",
        "fast",
        "mode",
        "approvalPolicy",
        "approvalsReviewer",
        "sandboxMode",
    ] {
        let value = if local && matches!(key, "model" | "effort" | "fast" | "contextSize") {
            &launch[key]
        } else {
            &config[key]
        };
        if !value.is_null() {
            selected[key] = value.clone();
        }
    }
    if selected["model"].is_null() {
        selected["model"] = json!(launch["model"].as_str().unwrap_or("auto"));
    }
    selected
}

pub(super) struct SidecarProviderSessionHandle {
    pub(super) wsl_mcp: Mutex<WslSidecarMcp>,
    pub(super) launch_settings: Value,
    pub(super) local_profile: bool,
    pub(super) provider_id: String,
    pub(super) thread_id: String,
    pub(super) session_id: String,
    pub(super) sidecar: Arc<SidecarManager>,
    pub(super) bridge: Arc<SidecarBridgeSink>,
    pub(super) active_turn_id: Mutex<Option<String>>,
    pub(super) closed: AtomicBool,
    pub(super) exited_emitted: AtomicBool,
}

impl SidecarProviderSessionHandle {
    pub(super) fn submit_prompt(
        &self,
        turn_id: &str,
        prompt: &str,
        segments: Option<&Value>,
        mcp: Option<Vec<Value>>,
        config: Option<&Value>,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        *lock_unpoisoned(&self.active_turn_id) = Some(turn_id.to_owned());
        {
            let mapper = lock_unpoisoned(&self.bridge.mapper);
            mapper.emit_turn_started(self.bridge.sink.as_ref(), turn_id);
        }
        let settings =
            config.map(|v| sidecar_turn_settings(v, &self.launch_settings, self.local_profile));
        self.sidecar.send_prompt_with_mcp_and_config(
            &self.session_id,
            turn_id,
            prompt,
            segments,
            mcp,
            settings.as_ref(),
            lock_unpoisoned(&self.wsl_mcp).relay_path.as_deref(),
        )
    }
}

impl ProviderSessionHandle for SidecarProviderSessionHandle {
    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    fn thread_id(&self) -> &str {
        &self.thread_id
    }

    fn session_id(&self) -> Option<String> {
        Some(self.session_id.clone())
    }

    fn lane(&self) -> RuntimeLane {
        RuntimeLane::NodeSidecar
    }

    fn send_prompt(&self, turn_id: &str, prompt: &str) -> Result<(), String> {
        self.submit_prompt(turn_id, prompt, None, None, None)
    }

    fn start_mcp_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: &Value,
        servers: &[UserMcpServer],
        builtins: &[McpServer],
        segments: Option<&Value>,
    ) -> Result<(), String> {
        let mcp = {
            let mut scope = lock_unpoisoned(&self.wsl_mcp);
            if self.closed.load(Ordering::Acquire) {
                return Err("sidecar session is closed".to_owned());
            }
            scope.servers(&self.provider_id, servers, builtins)?
        };
        self.submit_prompt(turn_id, prompt, segments, Some(mcp), Some(config))
    }

    fn supports_native_steer(&self) -> bool {
        true
    }

    /// Claude's CLI process can keep background work running after an
    /// interrupt, so Stop retires it and the next message resumes.
    fn stop_retires_session(&self) -> bool {
        self.provider_id == "claude"
    }

    fn steer_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
    ) -> Result<(), String> {
        self.steer_segmented_turn(turn_id, prompt, config, None)
    }

    fn steer_segmented_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        let settings =
            config.map(|v| sidecar_turn_settings(v, &self.launch_settings, self.local_profile));
        self.sidecar.steer_turn_with_config(
            &self.session_id,
            turn_id,
            prompt,
            segments,
            settings.as_ref(),
        )
    }

    fn cancel(&self) -> Result<(), String> {
        let active_turn = lock_unpoisoned(&self.active_turn_id).clone();
        self.sidecar
            .cancel(&self.session_id, active_turn.as_deref())
    }

    fn respond_server_request(&self, request_id: &str, response: Value) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        self.sidecar
            .resolve_server_request(&self.session_id, request_id, response)
    }

    fn create_revert_anchor(&self, num_turns: u64) -> Result<Option<Value>, String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        self.sidecar
            .create_revert_anchor(&self.session_id, num_turns)
    }

    fn restore_revert_anchor(&self, anchor: &Value) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        self.sidecar
            .restore_revert_anchor(&self.session_id, anchor.clone())
            .map(|_| ())
    }

    fn rollback(&self, num_turns: u64) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        self.sidecar
            .rollback(&self.session_id, num_turns)
            .map(|_| ())
    }

    fn close(&self) -> Result<(), String> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let res = self.sidecar.end_session(&self.session_id);
        lock_unpoisoned(&self.wsl_mcp).grants.clear();
        emit_session_exited_once(
            &self.exited_emitted,
            self.bridge.sink.as_ref(),
            &self.thread_id,
            None,
        );
        res
    }
}

impl Drop for SidecarProviderSessionHandle {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

pub(super) struct WslSidecarMcp {
    pub(super) distro: Option<String>,
    pub(super) linux_cwd: String,
    pub(super) relay_path: Option<String>,
    pub(super) grants: Vec<(
        String,
        Vec<Value>,
        Vec<super::super::private_mcp::PrivateMcpFile>,
    )>,
}

impl WslSidecarMcp {
    pub(super) fn servers(
        &mut self,
        provider_id: &str,
        users: &[UserMcpServer],
        builtins: &[McpServer],
    ) -> Result<Vec<Value>, String> {
        let Some(distro) = self.distro.as_deref() else {
            return sidecar_mcp_servers(provider_id, users, builtins);
        };
        if users.is_empty() && builtins.is_empty() {
            self.grants.clear();
            return Ok(Vec::new());
        }
        if provider_id != "claude" {
            return Err("This sidecar MCP configuration is unsupported in WSL.".into());
        }
        let builtin_servers = sidecar_mcp_servers(provider_id, &[], builtins)?;
        let mut original: Vec<_> = users
            .iter()
            .map(|server| {
                json!({
                    "id":server.id, "name":server.name, "timeoutMs":server.timeout_ms,
                    "disabledTools":server.disabled_tools, "transport":server.transport
                })
            })
            .collect();
        original.extend(builtin_servers.iter().cloned());
        if original.is_empty() {
            return Ok(original);
        }
        let digest = crate::auth::sha256_hex(&Value::Array(original).to_string());
        if let Some(index) = self.grants.iter().position(|(key, _, _)| *key == digest) {
            let grant = self.grants.remove(index);
            let relay = grant.1.clone();
            self.grants.push(grant);
            return Ok(relay);
        }
        let mut files = Vec::new();
        let mut users = users.to_vec();
        let (config, env) = super::super::wsl_mcp::prepare(
            distro,
            builtins,
            &mut users,
            &mut files,
            true,
            &self.linux_cwd,
        )?;
        let mut relay = sidecar_mcp_servers(provider_id, &users, &[])?;
        if !env.is_empty() {
            return Err("Unexpected WSL MCP environment grant.".into());
        }
        if !builtin_servers.is_empty() {
            relay.extend(sidecar_wsl_relay_servers(
                &builtin_servers,
                &config.ok_or("Missing WSL MCP relay.")?,
            )?);
        }
        for server in &relay {
            let transport = &server["transport"];
            if transport["type"] != "stdio"
                || transport["args"].as_array().is_none_or(|args| {
                    args.len() != 2 || args[0] != "--launch-file" || !args[1].is_string()
                })
                || transport["env"] != json!({})
            {
                return Err("Invalid WSL MCP relay transport.".into());
            }
            let path = server["transport"]["command"]
                .as_str()
                .ok_or("Missing WSL MCP relay path.")?;
            if self
                .relay_path
                .as_deref()
                .is_some_and(|prior| prior != path)
            {
                return Err("WSL MCP relay path changed.".into());
            }
            self.relay_path = Some(path.to_owned());
        }
        self.grants.push((digest, relay.clone(), files));
        if self.grants.len() > 2 {
            self.grants.remove(0);
        }
        Ok(relay)
    }
}

pub(super) fn sidecar_wsl_relay_servers(
    original: &[Value],
    config: &Value,
) -> Result<Vec<Value>, String> {
    let entries = config
        .as_object()
        .ok_or("Invalid WSL MCP relay configuration.")?;
    original.iter().map(|server| {
        let name = server["name"].as_str().ok_or("Missing WSL MCP name.")?;
        let prefix = format!("mcp_servers.poracode_{name}_");
        let entry = entries.iter().find(|(key, _)| key.starts_with(&prefix))
            .map(|(_, value)| value).ok_or("Missing WSL MCP relay.")?;
        if !entry["command"].is_string() || !entry["args"].is_array() {
            return Err("Invalid WSL MCP relay configuration.".into());
        }
        Ok(json!({
            "id": server["id"], "name": name, "enabled": true, "timeoutMs": server["timeoutMs"],
            "transport": {"type":"stdio", "command":entry["command"], "args":entry["args"], "env":{}}
        }))
    }).collect()
}

pub(super) fn sidecar_mcp_servers(
    provider_id: &str,
    users: &[UserMcpServer],
    builtins: &[McpServer],
) -> Result<Vec<Value>, String> {
    require_unrestricted_mcp(users)?;
    let mut mcp_servers = Vec::new();
    for server in users {
        let transport = match &server.transport {
            UserMcpTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                if provider_id == "claude" && cwd.is_some() {
                    return Err(
                        "MCP working directories are not supported by this provider.".to_owned(),
                    );
                }
                let mut transport =
                    json!({ "type": "stdio", "command": command, "args": args, "env": env });
                if let Some(cwd) = cwd {
                    transport["cwd"] = json!(cwd);
                }
                transport
            }
            UserMcpTransport::Http { url, headers } => {
                json!({ "type": "http", "url": url, "headers": headers })
            }
            UserMcpTransport::Sse { url, headers } => {
                json!({ "type": "sse", "url": url, "headers": headers })
            }
        };
        mcp_servers.push(json!({
            "id": server.id, "name": server.name, "enabled": true,
            "timeoutMs": server.timeout_ms, "transport": transport
        }));
    }
    let mut builtin_names = BTreeSet::new();
    for server in builtins {
        let (name, url, token) = builtin_mcp_http(server)?;
        if !builtin_names.insert(name) {
            return Err("Conflicting sidecar built-in MCP server names.".to_owned());
        }
        let id = match name {
            "computer_use" => "computer-use",
            "poracode" => "app-controls",
            _ => name,
        };
        mcp_servers.push(json!({
            "id": id, "name": name, "enabled": true, "timeoutMs": if name == "crossagents" { 600000 } else { 30000 },
            "transport": { "type": "http", "url": url, "headers": { "Authorization": format!("Bearer {token}") } }
        }));
    }
    Ok(mcp_servers)
}

pub(crate) fn sidecar_wsl_location(
    location: &Value,
    execution: &Value,
    cwd: &str,
) -> Result<Option<SidecarWslLocation>, String> {
    let mut distro: Option<&str> = None;
    for source in [location, execution] {
        if source["kind"] != "wsl" {
            continue;
        }
        let selected =
            super::super::wsl::validate_distro_name(source["distro"].as_str().unwrap_or_default())?;
        if distro.is_some_and(|prior| !prior.eq_ignore_ascii_case(selected)) {
            return Err("Sidecar WSL distributions disagree".into());
        }
        distro = Some(selected);
    }
    let Some(distro) = distro else {
        return Ok(None);
    };
    let valid_path = |path: &str| {
        path == "/"
            || (path.starts_with('/')
                && !path
                    .chars()
                    .any(|ch| ch.is_control() || matches!(ch, '\\' | ':'))
                && !path
                    .split('/')
                    .skip(1)
                    .any(|part| matches!(part, "" | "." | "..")))
    };
    if location["kind"] == "wsl" && !location["linuxPath"].as_str().is_some_and(valid_path) {
        return Err("Invalid WSL project location".into());
    }
    let linux_path = if let Some((owner, path)) = super::super::wsl::parse_wsl_unc_path(cwd) {
        if !owner.eq_ignore_ascii_case(distro) {
            return Err("Sidecar working directory belongs to another WSL distribution".into());
        }
        path
    } else if location["kind"] != "wsl"
        && cwd.len() > 2
        && let Some(path) = super::super::wsl::windows_path_to_wsl_mnt(cwd)
    {
        path
    } else {
        cwd.to_owned()
    };
    if !valid_path(&linux_path) {
        return Err("Invalid WSL working directory".into());
    }
    Ok(Some(SidecarWslLocation {
        distro: distro.to_owned(),
        linux_path,
        relay_path: None,
    }))
}

pub(super) fn open_sidecar_session(
    sidecar: &Arc<SidecarManager>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let mut wsl_location = sidecar_wsl_location(
        &config.extra["projectLocation"],
        &config.extra["config"]["executionEnvironment"],
        &config.cwd,
    )?;
    if wsl_location.is_some()
        && (!cfg!(windows)
            || !matches!(config.provider_id.as_str(), "claude" | "cursor")
            || config.sidecar_profile_env.is_some())
    {
        return Err("This sidecar configuration is not supported in WSL.".into());
    }
    let mut wsl_mcp = WslSidecarMcp {
        distro: wsl_location
            .as_ref()
            .map(|location| location.distro.clone()),
        linux_cwd: wsl_location.as_ref().map_or_else(
            || config.cwd.clone(),
            |location| location.linux_path.clone(),
        ),
        relay_path: None,
        grants: Vec::new(),
    };
    let mcp_servers = wsl_mcp.servers(
        &config.provider_id,
        &config.user_mcp_servers,
        &config.mcp_servers,
    )?;
    if let Some(location) = &mut wsl_location {
        location.relay_path = wsl_mcp.relay_path.clone();
    }
    let session_id = format!("sidecar-{}", Uuid::new_v4());
    let bridge = SidecarBridgeSink::new(&config.thread_id, sink);
    sidecar.start_session_with_profile_env(
        &session_id,
        &config.thread_id,
        &config.provider_id,
        wsl_location
            .as_ref()
            .map_or(config.cwd.as_str(), |loc| loc.linux_path.as_str()),
        config.model.as_deref(),
        config.resume_session_id.as_deref(),
        &mcp_servers,
        config.sidecar_profile_env.as_ref(),
        config.extra["config"]["contextSize"].as_str(),
        wsl_location.as_ref(),
        bridge.clone(),
    )?;

    Ok(Arc::new(SidecarProviderSessionHandle {
        wsl_mcp: Mutex::new(wsl_mcp),
        launch_settings: sidecar_turn_settings(
            &config.extra["config"],
            &json!({"model":config.model}),
            false,
        ),
        local_profile: config.extra["localClaude"] == true,
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id,
        sidecar: Arc::clone(sidecar),
        bridge,
        active_turn_id: Mutex::new(None),
        closed: AtomicBool::new(false),
        exited_emitted: AtomicBool::new(false),
    }))
}
