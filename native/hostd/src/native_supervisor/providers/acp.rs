//! Agent Client Protocol sessions.

use super::*;

pub(super) struct HostAcpHandler {
    pub(super) broker: Arc<PendingRequestBroker>,
    pub(super) services: AcpClientCapabilities,
    pub(super) terminals: Arc<AcpTerminalRegistry>,
    /// Set per turn: answer plain permission requests without asking.
    pub(super) auto_approve: bool,
    /// Home-relative folders the provider keeps its own state in.
    pub(super) agent_dirs: Vec<String>,
    pub(super) call_args: acp_permissions::ReportedArgs,
    pub(super) normalize_request: Option<acp_profiles::PermissionShape>,
    pub(super) normalize_call: Option<fn(&mut Value)>,
    /// The provider's reading of its forms.
    pub(super) elicitation: Option<acp_questions::ElicitationShape>,
    /// Shared with the update handlers, which show it each update.
    pub(super) reply_watch: Option<SharedReplyWatch>,
    /// The provider's reading of messages outside the protocol.
    pub(super) extension: Option<Box<dyn acp_profiles::ExtensionReader>>,
}

pub(super) type SharedReplyWatch = Arc<Mutex<Box<dyn acp_profiles::ReplyWatch>>>;

impl HostAcpHandler {
    fn workspace(&self) -> AcpWorkspace<'_> {
        AcpWorkspace {
            root: &self.terminals.default_cwd,
            wsl: self.terminals.wsl.as_ref(),
            agent_dirs: &self.agent_dirs,
        }
    }

    fn terminal_service(&self) -> Result<&AcpTerminalRegistry, RpcError> {
        if !self.services.terminal {
            return Err(RpcError::new(-32601, "Client service unavailable"));
        }
        Ok(&self.terminals)
    }
}

impl AcpClientHandler for HostAcpHandler {
    fn prompt_sent(&mut self) {
        if let Some(watch) = &self.reply_watch {
            lock_unpoisoned(watch).start();
        }
    }

    fn reply_ended_out_of_band(&mut self) -> bool {
        self.reply_watch
            .as_ref()
            .is_some_and(|watch| lock_unpoisoned(watch).ended())
    }

    fn request_permission(&mut self, mut params: Value) -> Result<Value, RpcError> {
        if let Some(normalize) = &self.normalize_request {
            normalize(&mut params);
        }
        // A question stays with the user whatever the approval posture.
        let questions = acp_questions::permission_questions(&params);
        if !questions.is_empty() {
            return Ok(acp_questions::ask_permission_questions(
                &self.broker,
                &params,
                &questions,
            ));
        }
        if self.auto_approve
            && let Some(option_id) = acp_modes::auto_approval(&params)
        {
            return Ok(json!({ "outcome": { "outcome": "selected", "optionId": option_id } }));
        }
        let reported = params["toolCall"]["toolCallId"]
            .as_str()
            .and_then(|id| lock_unpoisoned(&self.call_args).get(id).cloned());
        if reported.is_none()
            && let Some(normalize) = self.normalize_call
            && let Some(tool_call) = params.get_mut("toolCall")
        {
            normalize(tool_call);
        }
        let (request_type, payload) = acp_permissions::approval(&params, reported.as_ref());
        let response = self.broker.ask_with(request_type, payload);
        let Some(resp) = response else {
            return Ok(json!({ "outcome": { "outcome": "cancelled" } }));
        };
        if resp.get("outcome").is_some() {
            return Ok(resp);
        }
        if let Some(option_id) = resp
            .get("optionId")
            .and_then(Value::as_str)
            .or_else(|| resp.as_str())
        {
            return Ok(json!({
                "outcome": {
                    "outcome": "selected",
                    "optionId": option_id,
                }
            }));
        }
        Ok(json!({ "outcome": { "outcome": "cancelled" } }))
    }

    fn extension_notification(&mut self, method: &str, params: &Value) -> Extension {
        self.extension
            .as_mut()
            .map_or_else(Extension::default, |reader| {
                reader.notification(method, params)
            })
    }

    fn extension_response(&mut self, method: &str, outcome: Result<Value, String>) -> Extension {
        self.extension
            .as_mut()
            .map_or_else(Extension::default, |reader| {
                reader.response(method, outcome)
            })
    }

    fn elicitation(&mut self, params: Value) -> Result<Value, RpcError> {
        Ok(match self.elicitation {
            Some(shape) => {
                let reply = acp_questions::ask_elicitation(&self.broker, (shape.present)(&params));
                (shape.answer)(&params, reply)
            }
            None => acp_questions::ask_elicitation(&self.broker, params),
        })
    }

    fn fs_read_text_file(&mut self, params: Value) -> Result<Value, RpcError> {
        if !self.services.fs_read {
            return Err(RpcError::new(-32601, "Client service unavailable"));
        }
        let path_str = params
            .get("path")
            .and_then(Value::as_str)
            .filter(|p| !p.trim().is_empty())
            .ok_or_else(|| RpcError::new(-32602, "fs/read_text_file requires path"))?;
        let workspace = self.workspace();
        let file = workspace.authorize(path_str, AcpAccess::Read)?;
        // Bytes that are not UTF-8 become replacement characters.
        let read = |path: &std::path::Path| {
            std::fs::read(path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        };
        let text = match read(file.host.as_ref()) {
            Ok(text) => text,
            Err(error) => {
                let missing = fs_error(path_str, &error);
                let Some(skill) = (missing.code == -32002)
                    .then(|| workspace.global_skill(path_str))
                    .flatten()
                else {
                    return Err(missing);
                };
                let skill = workspace.authorize(&skill, AcpAccess::Read)?;
                read(skill.host.as_ref()).map_err(|_| missing)?
            }
        };
        let line_start = params
            .get("line")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
            .unwrap_or(1)
            .saturating_sub(1);
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok());
        let content = if line_start > 0 || limit.is_some() {
            let mut lines = text.lines().skip(line_start);
            let collected: Vec<&str> = match limit {
                Some(n) => lines.by_ref().take(n).collect(),
                None => lines.collect(),
            };
            collected.join("\n")
        } else {
            text
        };
        Ok(json!({ "content": content }))
    }

    fn fs_write_text_file(&mut self, params: Value) -> Result<Value, RpcError> {
        if !self.services.fs_write {
            return Err(RpcError::new(-32601, "Client service unavailable"));
        }
        let path_str = params
            .get("path")
            .and_then(Value::as_str)
            .filter(|p| !p.trim().is_empty())
            .ok_or_else(|| RpcError::new(-32602, "fs/write_text_file requires path"))?;
        let content = params
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::new(-32602, "fs/write_text_file requires content"))?;
        let file = self.workspace().authorize(path_str, AcpAccess::Write)?;
        let path = file.host.as_path();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(path, content).map_err(|err| fs_error(path_str, &err))?;
        Ok(json!({}))
    }

    fn terminal_create(&mut self, mut params: Value) -> Result<Value, RpcError> {
        self.terminal_service()?;
        let requested = params["cwd"]
            .as_str()
            .filter(|cwd| !cwd.trim().is_empty())
            .unwrap_or(&self.terminals.default_cwd)
            .to_owned();
        let cwd = self
            .workspace()
            .authorize(&requested, AcpAccess::Terminal)?;
        let entry = std::fs::metadata(&cwd.host).map_err(|err| fs_error(&requested, &err))?;
        if !entry.is_dir() {
            return Err(refused("ACP terminal cwd is not a directory."));
        }
        if let Some(object) = params.as_object_mut() {
            object.insert("cwd".to_owned(), Value::String(cwd.agent));
        }
        self.terminals.create(&params)
    }

    fn terminal_output(&mut self, params: Value) -> Result<Value, RpcError> {
        self.terminal_service()?.output(&params)
    }

    fn ready_updates(&mut self) -> Vec<Value> {
        self.extension
            .as_mut()
            .map_or_else(Vec::new, |extension| extension.ready())
    }

    fn defer_reply(&mut self, id: &Value, method: &str, params: &Value) -> bool {
        method == "terminal/wait_for_exit"
            && self
                .terminal_service()
                .is_ok_and(|terminals| terminals.defer_wait(id, params))
    }

    fn terminal_wait_for_exit(&mut self, params: Value) -> Result<Value, RpcError> {
        self.terminal_service()?.wait_for_exit(&params)
    }

    fn terminal_kill(&mut self, params: Value) -> Result<Value, RpcError> {
        self.terminal_service()?.kill(&params)
    }

    fn terminal_release(&mut self, params: Value) -> Result<Value, RpcError> {
        self.terminal_service()?.release(&params)
    }
}

const THINKING_OPEN: [&str; 3] = ["<thinking>", "<think>", "<antThinking>"];
const THINKING_CLOSE: [&str; 3] = ["</thinking>", "</think>", "</antThinking>"];

/// Reply text. Some models start it with tagged reasoning; a tag further on is
/// part of the answer. A blank chunk only marks a stream boundary, so it opens
/// no message of its own.
pub(super) fn emit_reply_text(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    mut text: &str,
) {
    loop {
        let tags = if mapper.acp_thinking {
            THINKING_CLOSE
        } else {
            THINKING_OPEN
        };
        let answering = !mapper.acp_thinking && mapper.open_assistant_item_id.is_some();
        let tag = tags
            .iter()
            .filter_map(|tag| Some((text.find(tag)?, tag.len())))
            .min()
            .filter(|(at, _)| mapper.acp_thinking || (!answering && text[..*at].trim().is_empty()));
        let head = tag.map_or(text, |(at, _)| &text[..at]);
        if mapper.acp_thinking {
            mapper.emit_reasoning_delta(sink, head);
        } else if mapper.open_assistant_item_id.is_some() || !head.trim().is_empty() {
            mapper.emit_text_delta(sink, head);
        }
        let Some((at, length)) = tag else { return };
        mapper.acp_thinking = !mapper.acp_thinking;
        if !mapper.acp_thinking {
            mapper.close_reasoning(sink);
        }
        text = &text[at + length..];
    }
}

pub(super) fn map_acp_session_update(
    update: &SessionUpdate,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    terminals: &AcpTerminalRegistry,
) {
    // A goal change on a call stands for the call; on anything else the update
    // still says what it said.
    if acp_meta_tools::goal_marker(&update.payload, mapper, sink)
        && let SessionUpdateKind::ToolCall { tool_call_id } = &update.kind
    {
        mapper.acp_hidden_tools.insert(tool_call_id.clone());
    }
    let finish = &update.payload["_meta"][acp_meta_tools::FINISH_CALL_META];
    if let Some(call_id) = finish["toolCallId"].as_str() {
        update_shown_call(finish, call_id, mapper, sink, terminals);
    }
    if let Some(call_id) = update.payload["_meta"][acp_meta_tools::PARENT_CALL_META].as_str() {
        let mut own = update.clone();
        // The parent may be a call of a sub-agent itself, which its own
        // mapper finds. A sub-agent whose row has ended has nowhere to show
        // its work.
        let owner = if mapper.open_tools.contains_key(call_id)
            || mapper.acp_detached.contains_key(call_id)
        {
            if let Some(meta) = own.payload["_meta"].as_object_mut() {
                meta.remove(acp_meta_tools::PARENT_CALL_META);
            }
            call_id.to_owned()
        } else if let Some(owner) = mapper.child_holding(call_id) {
            owner
        } else {
            return;
        };
        in_sub_agent(mapper, sink, &owner, |child, nested| {
            map_acp_session_update(&own, child, nested, terminals);
        });
        return;
    }
    if update.payload["_meta"][acp_meta_tools::NEW_MESSAGE_META] == true {
        mapper.close_assistant(sink);
        mapper.close_reasoning(sink);
    }
    match &update.kind {
        SessionUpdateKind::AgentMessageChunk(block) => {
            keeping_plan(mapper, |mapper| match block {
                ContentBlock::Text { text } => emit_reply_text(mapper, sink, text),
                other => {
                    if let Some(block) = acp_content::reply_attachment(other) {
                        mapper.emit_reply_block(sink, block);
                    }
                }
            });
        }
        SessionUpdateKind::AgentThoughtChunk(block) => {
            if let ContentBlock::Text { text } = block {
                keeping_plan(mapper, |mapper| mapper.emit_reasoning_delta(sink, text));
            }
        }
        SessionUpdateKind::ToolCall { tool_call_id }
        | SessionUpdateKind::ToolCallUpdate { tool_call_id } => {
            // The question form and its answer row stand in for this call.
            if matches!(update.kind, SessionUpdateKind::ToolCall { .. })
                && acp_questions::is_ask_user_tool(&update.payload)
            {
                mapper.acp_hidden_tools.insert(tool_call_id.clone());
            }
            if mapper.acp_hidden_tools.contains(tool_call_id)
                || acp_meta_tools::tool_call(&update.payload, tool_call_id, mapper, sink)
            {
                return;
            }
            if update.payload["_meta"][acp_meta_tools::BACKGROUND_META] == true {
                mapper.acp_background.insert(tool_call_id.clone());
            }
            acp_tool_calls::map_tool_call(
                &update.payload,
                tool_call_id,
                matches!(update.kind, SessionUpdateKind::ToolCallUpdate { .. }),
                mapper,
                sink,
                terminals,
            );
        }
        SessionUpdateKind::Other(kind) => {
            if kind == "usage_update"
                && let Some(event) = acp_usage::context(&mapper.thread_id, &update.payload)
            {
                sink.on_runtime_event(event);
            }
            if kind == "plan"
                && let Some(entries) = update.payload["entries"]
                    .as_array()
                    .or_else(|| update.payload["content"]["entries"].as_array())
            {
                mapper.emit_plan_steps(sink, acp_meta_tools::listed_steps(entries));
            }
            if kind == "plan_update" {
                let plan = &update.payload["plan"];
                match plan["type"].as_str() {
                    Some("items") => {
                        let entries = plan["entries"].as_array().map_or(&[][..], Vec::as_slice);
                        mapper.emit_plan_steps(sink, acp_meta_tools::listed_steps(entries));
                    }
                    Some("markdown") => {
                        let text = plan["content"].as_str().unwrap_or_default();
                        let steps = acp_meta_tools::markdown_steps(text);
                        if !steps.is_empty() {
                            mapper.emit_plan_steps(sink, steps);
                        }
                    }
                    _ => {}
                }
            }
            if kind == "plan_removed" {
                mapper.close_plan(sink);
            }
        }
    }
}

/// A plan stays one card until its steps are all done or the turn ends: the
/// text and calls between its updates do not close it.
pub(super) fn keeping_plan(
    mapper: &mut CanonicalTurnMapper,
    work: impl FnOnce(&mut CanonicalTurnMapper),
) {
    let plan = mapper.open_plan_item_id.take();
    work(mapper);
    if mapper.open_plan_item_id.is_none() {
        mapper.open_plan_item_id = plan;
    }
}

/// Runs `work` on what the sub-agent of `owner` has open, under its row.
fn in_sub_agent(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    owner: &str,
    work: impl FnOnce(&mut CanonicalTurnMapper, &dyn ProviderEventSink),
) {
    let detached = || mapper.acp_detached.get(owner).map(|(open, _)| open);
    let Some((parent, _)) = mapper.open_tools.get(owner).or_else(detached).cloned() else {
        return;
    };
    let mut child = mapper
        .acp_children
        .remove(owner)
        .unwrap_or_else(|| CanonicalTurnMapper::new(mapper.thread_id.clone()));
    child.acp_agent_dirs.clone_from(&mapper.acp_agent_dirs);
    let nested = acp_meta_tools::NestedSink {
        sink,
        parent: &parent,
    };
    work(&mut child, &nested);
    mapper.acp_children.insert(owner.to_owned(), child);
}

/// Applies an [`acp_meta_tools::FINISH_CALL_META`] update to the row it names.
fn update_shown_call(
    update: &Value,
    call_id: &str,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    terminals: &AcpTerminalRegistry,
) {
    let here = mapper.open_tools.contains_key(call_id) || mapper.acp_detached.contains_key(call_id);
    if !here {
        if let Some(owner) = mapper.child_holding(call_id) {
            in_sub_agent(mapper, sink, &owner, |child, nested| {
                update_shown_call(update, call_id, child, nested, terminals);
            });
        }
        return;
    }
    let detached = mapper.attach_call(call_id);
    if update["_meta"][acp_meta_tools::BACKGROUND_META] == true {
        mapper.acp_background.insert(call_id.to_owned());
    }
    acp_tool_calls::map_tool_call(update, call_id, true, mapper, sink, terminals);
    if detached {
        mapper.detach_call(call_id);
    }
}

/// Ends a turn that could not be run.
fn fail_turn(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    turn_id: &str,
    message: &str,
) {
    mapper.emit_error(sink, message);
    sink.on_status_change(ThreadStatus::Error, ThreadAttention::Error);
    mapper.emit_turn_completed(sink, turn_id, "failed");
}

/// Keeps the end of what the agent said after a Stop.
fn keep_reply_tail(tail: &mut String, update: &SessionUpdateKind) {
    let SessionUpdateKind::AgentMessageChunk(ContentBlock::Text { text }) = update else {
        return;
    };
    tail.push_str(text);
    let mut cut = tail.len().saturating_sub(512);
    while !tail.is_char_boundary(cut) {
        cut += 1;
    }
    tail.drain(..cut);
}

/// Some agents answer a Stop with `end_turn` and only say so in words.
fn acknowledges_stop(reply_tail: &str) -> bool {
    reply_tail
        .to_ascii_lowercase()
        .contains("operation cancelled by user")
}

fn turn_outcome(
    stop_reason: &str,
    activity: bool,
    cancelled: bool,
    empty_error: Option<impl FnOnce() -> &'static str>,
) -> Result<&'static str, &'static str> {
    if stop_reason == "end_turn"
        && !activity
        && !cancelled
        && let Some(message) = empty_error
    {
        return Err(message());
    }
    Ok(acp_stop_reason_to_turn_state(stop_reason))
}

#[test]
fn silent_completion_only_fails_for_an_uninterrupted_turn_with_an_error_policy() {
    let policy: Option<fn() -> &'static str> = Some(|| "no response");
    assert_eq!(
        turn_outcome("end_turn", false, false, policy),
        Err("no response")
    );
    assert_eq!(
        turn_outcome("end_turn", true, false, policy),
        Ok("completed")
    );
    assert_eq!(
        turn_outcome("end_turn", false, true, policy),
        Ok("completed")
    );
    assert_eq!(
        turn_outcome("end_turn", false, false, None::<fn() -> &'static str>),
        Ok("completed")
    );
    assert_eq!(
        turn_outcome("cancelled", false, false, policy),
        Ok("cancelled")
    );
}

#[test]
fn disabled_client_services_reject_even_unadvertised_calls() -> Result<(), String> {
    use crate::native_supervisor::execd_client::ExecdClientConfig;
    struct Sink;
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, _: Value) {}
    }
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path()))?;
    let mut handler = HostAcpHandler {
        broker: PendingRequestBroker::new("thread", Arc::new(Sink)),
        services: AcpClientCapabilities::default(),
        terminals: AcpTerminalRegistry::new(Arc::new(execd), ".", None),
        auto_approve: true,
        agent_dirs: Vec::new(),
        call_args: Arc::default(),
        normalize_request: None,
        normalize_call: None,
        elicitation: None,
        reply_watch: None,
        extension: None,
    };
    assert!(!handler.defer_reply(&json!(1), "terminal/wait_for_exit", &Value::Null));
    for result in [
        handler.fs_read_text_file(Value::Null),
        handler.fs_write_text_file(Value::Null),
        handler.terminal_create(Value::Null),
        handler.terminal_output(Value::Null),
        handler.terminal_wait_for_exit(Value::Null),
        handler.terminal_kill(Value::Null),
        handler.terminal_release(Value::Null),
    ] {
        assert_eq!(result.err().map(|e| e.code), Some(-32601));
    }
    Ok(())
}

pub(super) fn acp_stop_reason_to_turn_state(stop_reason: &str) -> &'static str {
    match stop_reason {
        "cancelled" => "cancelled",
        "interrupted" => "interrupted",
        "refusal" | "error" | "failed" => "failed",
        _ => "completed",
    }
}

pub(super) enum AcpBackend<R, W> {
    Generic(AcpClient<R, W>),
    Antigravity(AntigravityClient<R, W>),
    Grok(GrokClient<R, W>),
}

pub(super) fn antigravity_variant(
    options: Option<&Value>,
    model: &str,
    effort: &str,
) -> Option<String> {
    use super::super::detection::providers::antigravity::normalize_acp_model_selection;
    for entry in options?.as_array()? {
        if let Some(value) = entry["value"].as_str() {
            let pair = normalize_acp_model_selection(value).or_else(|| value.rsplit_once('-'));
            if pair.is_some_and(|(id, level)| id == model && level.eq_ignore_ascii_case(effort)) {
                return Some(value.to_owned());
            }
        } else if let Some(value) = antigravity_variant(entry.get("options"), model, effort) {
            return Some(value);
        }
    }
    None
}

fn model_option(options: Option<&Value>) -> Option<&Value> {
    options?.as_array()?.iter().find(|item| {
        item["type"] == "select"
            && item["category"] == "model"
            && item["id"] != "reasoning_effort"
            && item["id"] != "thought_level"
    })
}

/// Which requested selection the agent's current values do not show.
fn kept_selection(
    options: Option<&Value>,
    model: Option<&str>,
    effort: Option<&str>,
) -> Option<&'static str> {
    let kept = |option: Option<&Value>, desired: Option<&str>| {
        let (Some(option), Some(desired)) = (option, desired) else {
            return false;
        };
        acp_select_value(option.get("options"), desired)
            .is_some_and(|value| option["currentValue"] != value.as_str())
    };
    if kept(model_option(options), model) {
        return Some("model");
    }
    let effort = effort.filter(|effort| *effort != "default");
    let ladder = acp_config_options::role_option(options, None, "effort");
    kept(ladder, effort).then_some("effort")
}

/// Whether the agent offers `model`. One that offers no choice cannot tell.
fn lists_model(options: Option<&Value>, model: &str) -> bool {
    model_option(options).is_none_or(|option| {
        matches!(model, "default" | "auto")
            || acp_select_value(option.get("options"), model).is_some()
    })
}

pub(super) fn acp_select_value(options: Option<&Value>, desired: &str) -> Option<String> {
    for option in options?.as_array()? {
        if let Some(value) = option.get("value").and_then(Value::as_str) {
            let base = value.split('[').next().unwrap_or(value);
            let base = if base.ends_with(')') {
                base.rsplit_once('(').map_or(base, |(prefix, _)| prefix)
            } else {
                base
            };
            let name = option.get("name").and_then(Value::as_str);
            if value.eq_ignore_ascii_case(desired)
                || base.eq_ignore_ascii_case(desired)
                || name.is_some_and(|name| name.eq_ignore_ascii_case(desired))
                || (base == "default" && desired.eq_ignore_ascii_case("auto"))
                || (value == "extra-high" && desired == "xhigh")
                || (value == "xhigh" && desired == "extra-high")
            {
                return Some(value.to_owned());
            }
        } else if let Some(value) = acp_select_value(option.get("options"), desired) {
            return Some(value);
        }
    }
    None
}

impl<R: Read, W: Write> AcpBackend<R, W> {
    /// Antigravity and Grok have their own handshakes and no such extensions.
    pub(super) fn set_initialize_meta(&mut self, meta: Value) {
        if let Self::Generic(client) = self {
            client.set_initialize_meta(meta);
        }
    }

    pub(super) fn initialize_with_capabilities(
        &mut self,
        client_name: &str,
        client_version: &str,
        capabilities: AcpClientCapabilities,
    ) -> Result<InitializeResponse, String> {
        match self {
            Self::Generic(client) => client
                .initialize_with_capabilities(
                    &ClientInfo::new(client_name, client_version),
                    capabilities,
                )
                .map_err(|err| err.to_string()),
            Self::Antigravity(client) => client
                .initialize_with_capabilities(client_name, client_version, capabilities)
                .map_err(|err| err.to_string()),
            Self::Grok(client) => client
                .initialize_with_capabilities(client_name, client_version, capabilities)
                .map_err(|err| err.to_string()),
        }
    }

    pub(super) fn open_or_resume_session(
        &mut self,
        init: &InitializeResponse,
        cwd: &str,
        mcp_servers: &[McpServer],
        resume_session_id: Option<&str>,
        check: Option<acp_errors::SignInCheck>,
        handler: &mut dyn AcpClientHandler,
    ) -> Result<SessionOpenOutcome, String> {
        if let Some(sid) = resume_session_id {
            let mut ignore = |_: &SessionUpdate| {};
            let failed = |error: AcpClientError| {
                let found = acp_errors::failure(&error, check);
                if found.auth_required {
                    found.message
                } else {
                    acp_errors::resume_failure(&error)
                }
            };
            return if init
                .agent_capabilities
                .session_capabilities
                .supports_resume()
            {
                match self {
                    Self::Generic(c) => c
                        .session_resume_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(failed),
                    Self::Antigravity(c) => c
                        .resume_session_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| match e {
                            AntigravityClientError::Acp(e) => failed(e),
                            other => other.to_string(),
                        }),
                    Self::Grok(c) => c
                        .resume_session_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|GrokClientError::Acp(e)| failed(e)),
                }
            } else {
                match self {
                    Self::Generic(c) => c
                        .session_load_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(failed),
                    Self::Antigravity(c) => c
                        .load_session_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| match e {
                            AntigravityClientError::Acp(e) => failed(e),
                            other => other.to_string(),
                        }),
                    Self::Grok(c) => c
                        .load_session_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|GrokClientError::Acp(e)| failed(e)),
                }
            };
        }
        let client = match self {
            Self::Generic(c) => c,
            Self::Antigravity(c) => c.acp_mut(),
            Self::Grok(c) => c.acp_mut(),
        };
        client
            .session_new_outcome(cwd, mcp_servers)
            .map_err(|e| acp_errors::failure(&e, check).message)
    }

    pub(super) fn client_mut(&mut self) -> &mut AcpClient<R, W> {
        match self {
            Self::Generic(c) => c,
            Self::Antigravity(c) => c.acp_mut(),
            Self::Grok(c) => c.acp_mut(),
        }
    }

    /// [`Self::sync_selection`] for agents that may keep the previous model: the
    /// reply is read back and the selection sent once more, since setting the
    /// effort can put the model back.
    pub(super) fn sync_confirmed(
        &mut self,
        session_id: &str,
        options: &mut Option<Value>,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<(), String> {
        let mut unconfirmed = "model";
        for _ in 0..2 {
            self.sync_selection(session_id, options, model, effort, true)?;
            match kept_selection(options.as_ref(), model, effort) {
                Some(kept) => unconfirmed = kept,
                None => return Ok(()),
            }
        }
        Err(format!(
            "The agent did not confirm the requested {unconfirmed} selection"
        ))
    }

    /// `trust_model` skips a model the agent already reports as current.
    pub(super) fn sync_selection(
        &mut self,
        session_id: &str,
        options: &mut Option<Value>,
        model: Option<&str>,
        effort: Option<&str>,
        trust_model: bool,
    ) -> Result<(), String> {
        let antigravity = matches!(self, Self::Antigravity(_));
        let client = self.client_mut();
        // A refused model does not keep the effort from being set.
        let mut outcome = Ok(());
        let mut select = |is_model: bool, desired: &str| -> Result<(), String> {
            let option = if is_model {
                model_option(options.as_ref())
            } else {
                // The graded ladder, never an on/off toggle filed beside it.
                acp_config_options::role_option(options.as_ref(), None, "effort")
            };
            let Some(option) = option else {
                if is_model {
                    match client.session_set_model(session_id, desired) {
                        Ok(()) => {}
                        Err(poracode_supervisor::acp_client::AcpClientError::Rpc {
                            code: -32601,
                            ..
                        }) if matches!(desired, "auto" | "default") => {}
                        Err(error) => return Err(error.to_string()),
                    }
                }
                return Ok(());
            };
            let Some(id) = option.get("id").and_then(Value::as_str) else {
                return Ok(());
            };
            let value = acp_select_value(option.get("options"), desired)
                .or_else(|| {
                    // A cold catalog can offer only the provider default. Keep the
                    // session's actual selection until a concrete model is chosen.
                    if is_model && matches!(desired, "default" | "auto") {
                        return option["currentValue"]
                            .as_str()
                            .filter(|v| !v.is_empty())
                            .map(str::to_owned);
                    }
                    if is_model && antigravity {
                        antigravity_variant(option.get("options"), desired, effort?)
                    } else {
                        None
                    }
                })
                .ok_or_else(|| {
                    format!(
                        "ACP did not advertise the requested {}: {desired}",
                        if is_model { "model" } else { "effort" }
                    )
                })?;
            if option.get("currentValue").and_then(Value::as_str) == Some(value.as_str())
                && (trust_model || !is_model)
            {
                return Ok(());
            }
            let response = client
                .session_set_config_option(session_id, id, &value)
                .map_err(|e| e.to_string())?;
            if let Some(updated) = response.get("configOptions").filter(|v| v.is_array()) {
                *options = Some(updated.clone());
            }
            Ok(())
        };
        for (is_model, desired) in [(true, model), (false, effort)] {
            let desired =
                desired.filter(|value| !value.is_empty() && (is_model || *value != "default"));
            if let Some(desired) = desired {
                outcome = outcome.and(select(is_model, desired));
            }
        }
        outcome
    }

    pub(super) fn send_prompt_with_handler(
        &mut self,
        session_id: &str,
        content: &[ContentBlock],
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
        on_sent: &mut dyn FnMut(),
    ) -> Result<PromptResponse, AcpClientError> {
        let client = match self {
            Self::Generic(client) => client,
            Self::Antigravity(client) => client.acp_mut(),
            Self::Grok(client) => client.acp_mut(),
        };
        client.session_prompt_with_handler_on_sent(session_id, content, on_update, handler, on_sent)
    }

    pub(super) fn set_dropped_session_check(&mut self, check: DroppedSessionCheck) {
        match self {
            Self::Generic(c) => c.set_dropped_session_check(check),
            Self::Antigravity(c) => c.acp_mut().set_dropped_session_check(check),
            Self::Grok(c) => c.acp_mut().set_dropped_session_check(check),
        }
    }

    pub(super) fn set_config_options_shape(&mut self, shape: fn(&mut Value)) {
        match self {
            Self::Generic(c) => c.set_config_options_shape(shape),
            Self::Antigravity(c) => c.acp_mut().set_config_options_shape(shape),
            Self::Grok(c) => c.acp_mut().set_config_options_shape(shape),
        }
    }

    pub(super) fn take_dropped_session(&mut self) -> bool {
        match self {
            Self::Generic(c) => c.take_dropped_session(),
            Self::Antigravity(c) => c.acp_mut().take_dropped_session(),
            Self::Grok(c) => c.acp_mut().take_dropped_session(),
        }
    }

    pub(super) fn take_late_reply(&mut self) -> bool {
        match self {
            Self::Generic(c) => c.take_late_reply(),
            Self::Antigravity(c) => c.acp_mut().take_late_reply(),
            Self::Grok(c) => c.acp_mut().take_late_reply(),
        }
    }

    /// The answer to a steer that the agent has not given yet.
    pub(super) fn steer_reply(
        &mut self,
        steer_id: &str,
        wire: SteeringWire,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<SteerReply<PromptResponse>, AcpClientError> {
        let client = match self {
            Self::Generic(client) => client,
            Self::Antigravity(client) => client.acp_mut(),
            Self::Grok(client) => client.acp_mut(),
        };
        match wire {
            SteeringWire::Prompt(_) => client
                .session_prompt_reply(steer_id, on_update, handler)
                .map(SteerReply::Prompt),
            SteeringWire::Extension { .. } => client
                .extension_reply(steer_id, on_update, handler)
                .map(SteerReply::Raw),
        }
    }

    pub(super) fn has_buffered_input(&mut self) -> bool {
        match self {
            Self::Generic(client) => client.has_buffered_input(),
            Self::Antigravity(client) => client.acp_mut().has_buffered_input(),
            Self::Grok(client) => client.acp_mut().has_buffered_input(),
        }
    }

    pub(super) fn pump_idle(
        &mut self,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<bool, AcpClientError> {
        let client = match self {
            Self::Generic(client) => client,
            Self::Antigravity(client) => client.acp_mut(),
            Self::Grok(client) => client.acp_mut(),
        };
        client.pump_idle(on_update, handler)
    }

    /// Selects a mode through its config option when the agent has one.
    /// Returns the refreshed options in that case.
    pub(super) fn set_mode(
        &mut self,
        session_id: &str,
        config_id: Option<&str>,
        mode_id: &str,
        handler: &mut dyn AcpClientHandler,
    ) -> Result<Option<Value>, AcpClientError> {
        let client = match self {
            Self::Generic(client) => client,
            Self::Antigravity(client) => client.acp_mut(),
            Self::Grok(client) => client.acp_mut(),
        };
        let Some(config_id) = config_id else {
            client.session_set_mode_with_handler(session_id, mode_id, handler)?;
            return Ok(None);
        };
        let mut result = client
            .session_set_config_option_with_handler(session_id, config_id, mode_id, handler)?;
        Ok(Some(result["configOptions"].take()).filter(Value::is_array))
    }

    pub(super) fn oob_waiters(&mut self) -> OobResponseWaiters {
        match self {
            Self::Generic(c) => c.oob_waiters(),
            Self::Antigravity(c) => c.acp_mut().oob_waiters(),
            Self::Grok(c) => c.acp_mut().oob_waiters(),
        }
    }

    pub(super) fn close_session(&mut self, session_id: &str) {
        match self {
            Self::Generic(c) => {
                let _ = c.session_close(session_id);
            }
            Self::Antigravity(c) => {
                let _ = c.close_session(session_id);
            }
            Self::Grok(c) => {
                let _ = c.close_session(session_id);
            }
        }
    }
}

#[derive(Default)]
pub(super) struct AcpDispatch {
    pub(super) queued: BTreeSet<String>,
    pub(super) running: Option<String>,
    /// A turn the agent started itself, with no prompt in flight.
    pub(super) self_started: Option<String>,
    /// The running turn the user last stopped.
    pub(super) interrupted: Option<String>,
}

impl AcpDispatch {
    pub(super) fn begin(&mut self, turn_id: &str, stopped: &AtomicBool) -> bool {
        let Some(id) = self.queued.take(turn_id) else {
            return false;
        };
        stopped.store(false, Ordering::Release);
        self.running = Some(id);
        true
    }

    pub(super) fn cancel(&mut self, turn_id: &str) -> bool {
        self.queued.remove(turn_id);
        if self.running.as_deref() == Some(turn_id) {
            self.interrupted = Some(turn_id.to_owned());
            return true;
        }
        self.self_started.as_deref() == Some(turn_id)
    }
}

pub(super) fn acp_manifest_args(
    manifest: &AcpProviderManifest,
    config: &ProviderSessionConfig,
) -> Vec<String> {
    if let Some(args) = &config.args_override {
        return args.clone();
    }
    let mut args = Vec::new();
    if manifest.id == "kimi"
        && let Some(model) = config
            .model
            .as_deref()
            .filter(|model| !model.trim().is_empty())
    {
        args.extend(["-m".to_owned(), model.to_owned()]);
    }
    args.extend(manifest.acp_args.iter().cloned());
    args
}

pub(super) fn open_acp_session(
    execd: &Arc<ExecdClient>,
    lane: RuntimeLane,
    manifest: Option<&AcpProviderManifest>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let manifest = manifest.map(|manifest| {
        let mut manifest = manifest.clone();
        if let Some(provider) = acp_profiles::registry_provider(&config.provider_id) {
            manifest.id = provider.to_owned();
        }
        manifest
    });
    let manifest = manifest.as_ref();
    let provider = base_provider(manifest, config);
    let fixed_at_launch = acp_profiles::permission_flags(provider).is_some();
    let relaunches = fixed_at_launch || acp_profiles::stop_ends_process(provider);
    let session = open_acp_process(execd, lane, manifest, config, Arc::clone(&sink))?;
    if !relaunches {
        return Ok(session.session);
    }
    let execd = Arc::clone(execd);
    let manifest = manifest.cloned();
    Ok(Arc::new(relaunch::Relaunching::new(
        session,
        config.clone(),
        Box::new(move |config| {
            open_acp_process(&execd, lane, manifest.as_ref(), config, Arc::clone(&sink))
        }),
    )))
}

/// A permission level fixed by launch flags: the launch a turn asking for the
/// other level needs.
fn permission_change(
    flags: acp_profiles::PermissionFlags,
    launched: &ProviderSessionConfig,
    turn: Option<&Value>,
) -> Option<ProviderSessionConfig> {
    let policy = turn?["approvalPolicy"]
        .as_str()
        .filter(|policy| !policy.is_empty())?;
    let changed = flags(Some(policy)) != flags(launched.approval_mode.as_deref());
    changed.then(|| {
        let mut next = launched.clone();
        next.approval_mode = Some(policy.to_owned());
        next
    })
}

/// What the agent is sent for a message. An agent that reads only its
/// workspace gets outside attachments copied into the project first.
fn message_blocks(
    prompt: &str,
    segments: Option<&Value>,
    cwd: &str,
    wsl: Option<&super::super::wsl_launch::WslTarget>,
    capabilities: &poracode_supervisor::PromptCapabilities,
    workspace_only: bool,
) -> Vec<ContentBlock> {
    if !workspace_only {
        return acp_content::prompt_blocks(prompt, segments, cwd, wsl, capabilities);
    }
    let (prompt, segments) = workspace_attachments::localize(prompt, segments, Path::new(cwd));
    acp_content::prompt_blocks(&prompt, segments.as_ref(), cwd, wsl, capabilities)
}

/// The provider behind a session, without the profile it may run under.
fn base_provider<'a>(
    manifest: Option<&'a AcpProviderManifest>,
    config: &'a ProviderSessionConfig,
) -> &'a str {
    manifest.map_or_else(
        || config.provider_id.split(':').next().unwrap_or_default(),
        |manifest| manifest.id.as_str(),
    )
}

fn open_acp_process(
    execd: &Arc<ExecdClient>,
    lane: RuntimeLane,
    manifest: Option<&AcpProviderManifest>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<relaunch::Launched, String> {
    let provider = base_provider(manifest, config);
    let (command, mut args) = match lane {
        RuntimeLane::Acp => {
            let m = manifest.ok_or_else(|| "missing ACP manifest".to_owned())?;
            let bin = config
                .command_override
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(m.binary.as_str());
            if bin.is_empty() {
                return Err(format!(
                    "provider '{}' has no fixed binary and requires command_override",
                    m.id
                ));
            }
            let args = acp_manifest_args(m, config);
            (bin.to_owned(), args)
        }
        RuntimeLane::AntigravityAcp => {
            let mut launch = AntigravityLaunchConfig::new().with_cwd(&config.cwd);
            if let Some(cmd) = config
                .command_override
                .as_deref()
                .filter(|s| !s.trim().is_empty())
            {
                launch = launch.with_binary(cmd);
            }
            let args = config
                .args_override
                .clone()
                .unwrap_or_else(|| launch.args());
            (launch.binary, args)
        }
        RuntimeLane::GrokAcp => {
            let launch = super::grok_acp::launch(config);
            let args = config
                .args_override
                .clone()
                .unwrap_or_else(|| launch.args());
            (launch.binary, args)
        }
        _ => return Err(format!("unsupported ACP lane: {lane:?}")),
    };

    if config.args_override.is_none() {
        let version = || launch_cli_version(&command, &config.env, config.wsl.as_ref());
        let gated = acp_profiles::versioned_args(provider, version);
        args.extend(gated.iter().map(|arg| (*arg).to_owned()));
    }
    let bypass_args = acp_profiles::permission_flags(provider)
        .map_or(&[][..], |flags| flags(config.approval_mode.as_deref()));
    let bypassing = !bypass_args.is_empty();
    args.extend(bypass_args.iter().map(|arg| (*arg).to_owned()));

    let is_deepseek = manifest.is_some_and(|manifest| manifest.id == "deepseek");
    let deepseek_home = is_deepseek && deepseek_home_location(&config.extra["projectLocation"]);
    let deepseek_patch = if is_deepseek {
        let settings = &config.extra["agentSettings"];
        let windows = config.extra["projectLocation"]["kind"] == "windows";
        let dir = stage_deepseek_policy(&mut args, settings, windows)?;
        if let Some(session) = config.resume_session_id.as_deref() {
            write_deepseek_policy(
                dir.path(),
                session,
                config.approval_mode.as_deref(),
                deepseek_home,
            )?;
        }
        Some(dir)
    } else {
        None
    };

    let user_mcp = acp_user_mcp_servers(&config.user_mcp_servers)?;
    if let Some(prepare) = acp_profiles::prepare_workspace(provider) {
        prepare(config);
    }
    let mut env = acp_profiles::launch_env(provider, config.approval_mode.as_deref());
    env.extend(
        acp_profiles::env(provider)
            .iter()
            .filter(|(key, _)| !config.env.contains_key(*key))
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned())),
    );
    let empty_response_error = acp_profiles::empty_response_error(provider);
    let mut params = pipe_params_for_config("acp", &command, args, config, env)?;
    // A profile can pin the agent's own process; the session keeps the project.
    if config.wsl.is_none()
        && let Some(cwd) = config.extra["agentProcessCwd"].as_str()
    {
        cwd.clone_into(&mut params.cwd);
    }
    params.tail_stderr = empty_response_error.is_some();
    let pipe = ExecdPipeIo::open(execd, params)?;
    let (mut reader, writer) = pipe.split();
    reader.wake = acp_profiles::reply_poll(provider);
    let writer_for_handle = writer.clone();
    let agent_stderr = writer.clone();

    let mut backend = match lane {
        RuntimeLane::Acp => AcpBackend::Generic(AcpClient::new(reader, writer)),
        RuntimeLane::AntigravityAcp => {
            AcpBackend::Antigravity(AntigravityClient::new(reader, writer))
        }
        RuntimeLane::GrokAcp => AcpBackend::Grok(GrokClient::new(reader, writer)),
        _ => return Err(format!("unsupported ACP lane: {lane:?}")),
    };

    if let Some(check) = acp_profiles::dropped_session(provider) {
        backend.set_dropped_session_check(check);
    }
    if let Some(shape) = acp_profiles::config_options(provider) {
        backend.set_config_options_shape(shape);
    }

    let broker = PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink));
    let terminals = AcpTerminalRegistry::new(Arc::clone(execd), &config.cwd, config.wsl.clone());
    let reply_writer = writer_for_handle.clone();
    terminals.set_replies(move |line| {
        // A closed pipe means the agent is gone and needs no answer.
        let _ = reply_writer.write_line(line);
    });
    let hide_update = acp_profiles::hide_update(provider);
    let usage_profile = acp_profiles::usage(provider);
    let metadata_usage = acp_profiles::metadata_usage(provider);
    let provider_usd = acp_profiles::provider_usd(provider);
    let mut fresh_usage = config.resume_session_id.is_none();
    let mut handler = HostAcpHandler {
        services: acp_profiles::client_services(provider),
        broker: Arc::clone(&broker),
        terminals: Arc::clone(&terminals),
        auto_approve: false,
        call_args: Arc::default(),
        normalize_request: acp_profiles::permission_normalizer(provider, config),
        normalize_call: acp_profiles::tool_call_normalizer(provider),
        elicitation: acp_profiles::elicitation_shape(provider),
        agent_dirs: acp_profiles::home_dirs(provider, &config.env),
        reply_watch: None,
        extension: None,
    };
    let followed = acp_profiles::followed(provider, config).map(|(reader, outbox)| {
        handler.extension = Some(Box::new(outbox));
        reader
    });
    let extension_shape = acp_profiles::extensions(provider).map(|extensions| {
        handler.extension = Some(extensions.reader);
        backend.set_initialize_meta(extensions.initialize_meta);
        extensions.shape
    });

    let init = backend
        .initialize_with_capabilities(
            &config.client_name,
            &config.client_version,
            handler.services,
        )
        .inspect_err(|_| {
            let _ = writer_for_handle.close();
        })?;
    let sign_in_check = acp_profiles::sign_in_check(provider);
    let goal_commands = acp_profiles::goal_commands(provider);
    let requested_mcp: Vec<_> = config.mcp_servers.iter().chain(user_mcp.iter()).collect();
    let advertised = &init.agent_capabilities.mcp_capabilities;
    let session_cwd = acp_profiles::session_cwd(provider, &config.cwd);
    let (opened, sent_mcp) = mcp_delivery::open_with_servers(
        &requested_mcp,
        advertised.http,
        advertised.sse,
        acp_profiles::mcp(provider),
        |servers| {
            backend.open_or_resume_session(
                &init,
                &session_cwd,
                servers,
                config.resume_session_id.as_deref(),
                sign_in_check,
                &mut handler,
            )
        },
    )
    .inspect_err(|_| {
        let _ = writer_for_handle.close();
    })?;

    let acp_session_id = opened.session_id;
    let given_up = Arc::new(AtomicBool::new(false));
    let reply_watch: SharedReplyWatch = Arc::new(Mutex::new(Box::new(acp_errors::GiveUp {
        watch: acp_profiles::reply_watch(provider, config, &acp_session_id),
        given_up: Arc::clone(&given_up),
    })));
    handler.reply_watch = Some(Arc::clone(&reply_watch));
    if let Some(dir) = &deepseek_patch
        && let Err(error) = write_deepseek_policy(
            dir.path(),
            &acp_session_id,
            config.approval_mode.as_deref(),
            deepseek_home,
        )
    {
        let _ = writer_for_handle.close();
        return Err(error);
    }
    sink.on_session_ref(&acp_session_id);
    let deepseek_approval = config.approval_mode.clone();
    let mode_profile = manifest.map_or(acp_modes::STANDARD, |m| acp_profiles::modes(&m.id));
    let mut session_modes =
        acp_modes::SessionModes::new(opened.modes.as_ref(), opened.config_options.as_ref());
    let launch_policy = config.approval_mode.clone();
    let mut acp_options = opened.config_options;
    let mut active_selection = acp_selection::Selection::from_session(config);
    let controls = manifest.and_then(|m| acp_profiles::controls(&m.id));
    let mut activity = acp_activity::SessionActivity::new(
        acp_config_sync::ConfigBindings {
            fast: acp_profiles::fast_binding(provider),
            // These agents advertise one value per model and effort pair.
            model: (lane != RuntimeLane::AntigravityAcp).then(|| {
                controls.map_or(str::trim as fn(&str) -> &str, |controls| controls.normalize)
            }),
        },
        config.resume_session_id.is_some(),
        acp_profiles::tool_call_normalizer(provider),
    );
    activity.reader = followed.or_else(|| acp_profiles::update_reader(provider));
    activity.reply_error = acp_profiles::reply_error(provider);
    activity.sub_agents = (!acp_profiles::reports_sub_agent_work(provider)).then(Default::default);
    if let Some(reader) = &mut activity.reader {
        reader.attach(acp_profiles::ReaderSession {
            config,
            session_id: &acp_session_id,
            sink: Arc::clone(&sink),
        });
    }
    activity.shape = extension_shape.or_else(|| acp_profiles::update_shape(provider, config));
    activity.only_session =
        (!acp_profiles::reads_child_sessions(provider)).then(|| acp_session_id.clone());
    activity.publish_controls(sink.as_ref(), acp_options.as_ref());
    let fast_model = acp_profiles::fast_model(provider);
    let initial_fast = config.extra["config"]["fast"].as_bool();
    let initial_model = config.model.as_deref().map(|model| {
        acp_selection::fast_variant(fast_model, model, initial_fast, acp_options.as_ref())
    });
    let initial_effort = config.reasoning_effort.clone();
    let misreports_model = acp_profiles::misreports_first_model(provider);
    // Grok starts on the model it was launched with. For the others only the
    // session tells: Kimi takes a model flag and ignores it here.
    let mut selected_model = if lane == RuntimeLane::GrokAcp {
        initial_model.clone()
    } else {
        None
    };
    let mut selected_effort = if lane == RuntimeLane::GrokAcp {
        initial_effort.clone()
    } else {
        None
    };
    let strict_selection = acp_profiles::confirms_selection(provider);
    let needs_listed_model = acp_profiles::needs_listed_model(provider);
    let stop_ends_process = acp_profiles::stop_ends_process(provider);
    let withdrawn = Arc::new(AtomicBool::new(false));
    let worker_withdrawn = Arc::clone(&withdrawn);
    let worker_writer = writer_for_handle.clone();
    let initial_toggles = acp_selection::Toggles::of(&config.extra["config"]);
    let toggle_binding = acp_profiles::fast_binding(provider);
    let mut selected_toggles = None;

    let mut prompt_capabilities = init.agent_capabilities.prompt_capabilities.clone();
    if acp_profiles::links_image_attachments(provider) {
        prompt_capabilities.image = false;
    }
    let prompt_cwd = config.cwd.clone();
    let prompt_wsl = config.wsl.clone();
    // Only for a project on this filesystem: a distribution's paths are its own.
    let workspace_only = acp_profiles::reads_only_the_workspace(provider) && prompt_wsl.is_none();
    let compose_steer: ComposeSteer = {
        let (cwd, wsl) = (prompt_cwd.clone(), prompt_wsl.clone());
        let capabilities = prompt_capabilities.clone();
        Box::new(move |prompt, segments| {
            message_blocks(
                prompt,
                segments,
                &cwd,
                wsl.as_ref(),
                &capabilities,
                workspace_only,
            )
        })
    };
    let steering = acp_profiles::steering(provider).filter(|profile| (profile.offered)(&init));
    let oob_waiters = backend.oob_waiters();
    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.acp_agent_dirs.clone_from(&handler.agent_dirs);
    handler.call_args = Arc::clone(&mapper.acp_call_args);
    mapper.emit_session_started(sink.as_ref());
    mcp_delivery::warn_undelivered(
        sink.as_ref(),
        &config.thread_id,
        &config.provider_id,
        &requested_mcp,
        &sent_mcp,
    );

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let pipe_core = Arc::clone(&writer_for_handle.core);
    let pipe_pending = install_pipe_wake(&pipe_core, tx.clone());
    let pipe_tx = tx.clone();
    if let Some(extension) = &mut handler.extension {
        let (tx, pending) = (tx.clone(), Arc::clone(&pipe_pending));
        extension.wake_with(Box::new(move || wake_pipe_worker(&tx, &pending)));
    }
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let cancel_requested = Arc::new(AtomicBool::new(false));

    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_sid = acp_session_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);
    let worker_terminals = Arc::clone(&terminals);
    let dispatch_gate = Arc::new(Mutex::new(AcpDispatch::default()));
    let worker_gate = Arc::clone(&dispatch_gate);
    let mut recovery = acp_recovery::Recovery {
        init: init.clone(),
        cwd: session_cwd.clone().into_owned(),
        servers: sent_mcp,
        sign_in_check,
        session_id: acp_session_id.clone(),
        gate: Arc::clone(&dispatch_gate),
        reopened: None,
        again: None,
        retried: None,
    };
    let steers = AcpSteers::new(
        oob_waiters,
        Arc::clone(&dispatch_gate),
        Arc::clone(&cancel_requested),
    );
    let worker_steers = Arc::clone(&steers);
    let worker_broker = Arc::clone(&broker);
    let worker_cancelled = Arc::clone(&cancel_requested);
    let worker = thread::Builder::new()
        .name(format!("provider-acp-{}", config.thread_id))
        .spawn(move || {
            let mut exit_reason: Option<String> = None;
            let mut mode_fallback_warned: Option<(String, String)> = None;
            loop {
                if backend.has_buffered_input() || pipe_has_data(&pipe_core) {
                    wake_pipe_worker(&pipe_tx, &pipe_pending);
                }
                let cmd = match recovery.again.take() {
                    Some(cmd) => cmd,
                    None => match activity.quiet_at {
                        Some(at) => {
                            match rx.recv_timeout(at.saturating_duration_since(Instant::now())) {
                                Ok(cmd) => cmd,
                                Err(mpsc::RecvTimeoutError::Timeout) => {
                                    // A silent build or test is still the agent working.
                                    let in_command = mapper
                                        .acp_tools
                                        .values()
                                        .any(|(item_type, _)| *item_type == "command_execution");
                                    if in_command {
                                        activity.keep_open();
                                    } else {
                                        activity.quiet_at = None;
                                        if let Some(turn) =
                                            lock_unpoisoned(&worker_gate).self_started.take()
                                        {
                                            activity.turn_ended(&mut mapper, worker_sink.as_ref());
                                            activity.complete_turn(
                                                &mut mapper,
                                                worker_sink.as_ref(),
                                                &turn,
                                                "completed",
                                            );
                                        }
                                    }
                                    continue;
                                }
                                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                            }
                        }
                        None => match rx.recv() {
                            Ok(cmd) => cmd,
                            Err(_) => break,
                        },
                    },
                };
                match cmd {
                    WorkerCommand::Prompt {
                        turn_id,
                        prompt,
                        segments,
                        turn_config,
                        ..
                    } => {
                        let _ = backend.take_dropped_session();
                        if let Some(opened) = recovery.reopened.take() {
                            session_modes = acp_modes::SessionModes::new(
                                opened.modes.as_ref(),
                                opened.config_options.as_ref(),
                            );
                            acp_options = opened.config_options;
                            selected_model = None;
                            selected_effort = None;
                            selected_toggles = None;
                            mode_fallback_warned = None;
                        }
                        // A prompt sent again keeps the turn it opened.
                        let retry = recovery.is_retry(&turn_id);
                        // What the agent already said belongs before this turn.
                        for params in handler.ready_updates() {
                            if let Ok(update) = parse_session_update(&params) {
                                activity.apply(
                                    &update,
                                    acp_activity::SessionView {
                                        modes: &mut session_modes,
                                        options: &mut acp_options,
                                        mapper: &mut mapper,
                                        sink: worker_sink.as_ref(),
                                        terminals: &worker_terminals,
                                    },
                                );
                            }
                        }
                        for _ in 0..if retry { 0 } else { 1024 } {
                            if !(backend.has_buffered_input() || pipe_has_data(&pipe_core)) {
                                break;
                            }
                            let mut on_update = |update: &SessionUpdate| {
                                activity.apply(
                                    update,
                                    acp_activity::SessionView {
                                        modes: &mut session_modes,
                                        options: &mut acp_options,
                                        mapper: &mut mapper,
                                        sink: worker_sink.as_ref(),
                                        terminals: &worker_terminals,
                                    },
                                );
                            };
                            // A lost agent is reported by the prompt below.
                            if !matches!(backend.pump_idle(&mut on_update, &mut handler), Ok(true))
                            {
                                break;
                            }
                        }
                        // The prompt below ends whatever turn that answer would have.
                        let _ = backend.take_late_reply();
                        activity.end_replay();
                        activity.quiet_at = None;
                        activity.muted = false;
                        // A steer can adopt the self-started turn's own id.
                        if let Some(turn) = lock_unpoisoned(&worker_gate).self_started.take()
                            && turn != turn_id
                        {
                            activity.turn_ended(&mut mapper, worker_sink.as_ref());
                            activity.complete_turn(
                                &mut mapper,
                                worker_sink.as_ref(),
                                &turn,
                                "completed",
                            );
                        }
                        activity.turn_started();
                        if !retry {
                            mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        }
                        if let Some(command) = goal_commands.filter(|_| !retry) {
                            command(&prompt, &mut mapper, worker_sink.as_ref());
                        }
                        let model = turn_config
                            .as_deref()
                            .and_then(|value| value.get("model"))
                            .and_then(Value::as_str)
                            .or(initial_model.as_deref());
                        let fast = turn_config
                            .as_deref()
                            .and_then(|value| value["fast"].as_bool())
                            .or(initial_fast);
                        let wired = model.map(|model| {
                            let options = acp_options.as_ref();
                            acp_selection::fast_variant(fast_model, model, fast, options)
                        });
                        let model = wired.as_deref();
                        let effort = turn_config
                            .as_deref()
                            .and_then(|value| {
                                value.get("effort").or_else(|| value.get("reasoningEffort"))
                            })
                            .and_then(Value::as_str)
                            .or(initial_effort.as_deref());
                        if let Some(dir) = &deepseek_patch {
                            let approval = turn_config
                                .as_deref()
                                .and_then(|value| value.get("approvalPolicy"))
                                .and_then(Value::as_str)
                                .or(deepseek_approval.as_deref());
                            if let Err(error) = write_deepseek_policy(
                                dir.path(),
                                &worker_sid,
                                approval,
                                deepseek_home,
                            ) {
                                lock_unpoisoned(&worker_gate).queued.remove(&turn_id);
                                fail_turn(&mut mapper, worker_sink.as_ref(), &turn_id, &error);
                                continue;
                            }
                        }
                        let posture = acp_modes::Posture::of_turn(
                            turn_config.as_deref(),
                            launch_policy.as_deref(),
                        );
                        handler.auto_approve = !bypassing
                            && (mode_profile.host_approves)(
                                &posture,
                                &session_modes.available(acp_options.as_ref()),
                            );
                        if !lock_unpoisoned(&worker_gate).queued.contains(&turn_id) {
                            mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, "cancelled");
                            continue;
                        }
                        // Before the model: a mode can change which ones exist.
                        match session_modes.apply(
                            mode_profile,
                            &posture,
                            &mut acp_options,
                            &worker_sid,
                            &mut backend,
                            &mut handler,
                        ) {
                            Ok(acp_modes::Applied::Matched) => {
                                mode_fallback_warned = None;
                            }
                            Ok(acp_modes::Applied::Fallback { requested, kept }) => {
                                let available = session_modes.available(acp_options.as_ref());
                                worker_sink.update_config(&mut |config| {
                                    acp_config_sync::apply_mode(config, &kept, &available);
                                });
                                let key = (requested.clone(), kept.clone());
                                if mode_fallback_warned.as_ref() != Some(&key) {
                                    worker_sink.on_runtime_event(json!({
                                        "type": "warning",
                                        "threadId": worker_thread_id,
                                        "message": format!(
                                            "This agent does not offer \"{requested}\" mode in this environment; running in \"{kept}\" mode instead. Switch to Trusted to run commands without approval prompts."
                                        ),
                                    }));
                                    mode_fallback_warned = Some(key);
                                }
                            }
                            Err(refused) => {
                                let attempt = acp_recovery::Attempt {
                                    turn_id: &turn_id,
                                    prompt: &prompt,
                                    segments: segments.as_ref(),
                                    config: turn_config.as_deref(),
                                };
                                let dropped = recovery.after_failure(
                                    attempt,
                                    true,
                                    &mut backend,
                                    &mut handler,
                                );
                                if matches!(dropped, acp_recovery::Dropped::Reopened) {
                                    continue;
                                }
                                // The turn runs in the mode the agent kept, unless
                                // that one allows more than the user picked.
                                if matches!(dropped, acp_recovery::Dropped::No)
                                    && refused.harmless
                                    && !strict_selection
                                {
                                    eprintln!("[acp] {}", refused.message);
                                    let kept = refused.kept.unwrap_or_else(|| "default".to_owned());
                                    let available = session_modes.available(acp_options.as_ref());
                                    worker_sink.update_config(&mut |config| {
                                        acp_config_sync::apply_mode(config, &kept, &available);
                                    });
                                    let requested = posture
                                        .policy
                                        .unwrap_or("requested")
                                        .to_owned();
                                    let key = (requested, kept.clone());
                                    if mode_fallback_warned.as_ref() != Some(&key) {
                                        worker_sink.on_runtime_event(json!({
                                            "type": "warning",
                                            "threadId": worker_thread_id,
                                            "message": format!(
                                                "{}. Running in \"{kept}\" mode instead. Switch to Trusted to run commands without approval prompts.",
                                                refused.message
                                            ),
                                        }));
                                        mode_fallback_warned = Some(key);
                                    }
                                } else {
                                    lock_unpoisoned(&worker_gate).queued.remove(&turn_id);
                                    let sink = worker_sink.as_ref();
                                    fail_turn(&mut mapper, sink, &turn_id, &refused.message);
                                    if matches!(dropped, acp_recovery::Dropped::Lost) {
                                        exit_reason = Some(refused.message);
                                        break;
                                    }
                                    continue;
                                }
                            }
                        }
                        let toggles = turn_config
                            .as_deref()
                            .map(acp_selection::Toggles::of)
                            .unwrap_or_default()
                            .over(&initial_toggles);
                        // A new model can bring its own thinking, fast and context.
                        let toggles_due = selected_model.as_deref() != model
                            || selected_toggles.as_ref() != Some(&toggles);
                        if controls.is_some() || toggles_due || selected_effort.as_deref() != effort
                        {
                            if !lock_unpoisoned(&worker_gate).queued.contains(&turn_id) {
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "cancelled",
                                );
                                continue;
                            }
                            let selection_result =
                                if let (Some(binding), AcpBackend::Generic(client)) =
                                    (controls, &mut backend)
                                {
                                    let selection = turn_config
                                        .as_deref()
                                        .map(acp_selection::Selection::from_config);
                                    acp_selection::apply(
                                        &mut acp_options,
                                        binding,
                                        &mut active_selection,
                                        selection.as_ref(),
                                        |id, value| {
                                            let mut result = client
                                                .session_set_config_option_with_handler(
                                                    &worker_sid,
                                                    id,
                                                    value,
                                                    &mut handler,
                                                )
                                                .map_err(|e| e.to_string())?;
                                            if !result["configOptions"].is_array() {
                                                return Err("Missing ACP configOptions".into());
                                            }
                                            Ok(result["configOptions"].take())
                                        },
                                    )
                                } else if strict_selection {
                                    backend.sync_confirmed(
                                        &worker_sid,
                                        &mut acp_options,
                                        model,
                                        effort,
                                    )
                                } else {
                                    backend.sync_selection(
                                        &worker_sid,
                                        &mut acp_options,
                                        model.filter(|_| {
                                            selected_model.as_deref() != model
                                                || lane == RuntimeLane::AntigravityAcp
                                        }),
                                        effort.filter(|_| {
                                            selected_effort.as_deref() != effort
                                                || selected_model.as_deref() != model
                                        }),
                                        selected_model.is_some() || !misreports_model,
                                    )
                                };
                            let toggled =
                                if toggles_due && (selection_result.is_ok() || !strict_selection) {
                                    acp_selection::apply_toggles(
                                        &mut acp_options,
                                        toggle_binding,
                                        &toggles,
                                        strict_selection,
                                        |id, value| {
                                            backend
                                                .client_mut()
                                                .session_set_config_option_with_handler(
                                                    &worker_sid,
                                                    id,
                                                    value,
                                                    &mut handler,
                                                )
                                                .map_err(|e| e.to_string())
                                        },
                                    )
                                } else {
                                    Ok(())
                                };
                            let selection_result = selection_result.and(toggled);
                            activity.publish_controls(worker_sink.as_ref(), acp_options.as_ref());
                            if let Err(error) = selection_result {
                                // The model may already have changed before the effort failed.
                                selected_model = None;
                                selected_effort = None;
                                selected_toggles = None;
                                if !lock_unpoisoned(&worker_gate).queued.contains(&turn_id) {
                                    mapper.emit_turn_completed(
                                        worker_sink.as_ref(),
                                        &turn_id,
                                        "cancelled",
                                    );
                                    continue;
                                }
                                let attempt = acp_recovery::Attempt {
                                    turn_id: &turn_id,
                                    prompt: &prompt,
                                    segments: segments.as_ref(),
                                    config: turn_config.as_deref(),
                                };
                                let dropped = recovery.after_failure(
                                    attempt,
                                    true,
                                    &mut backend,
                                    &mut handler,
                                );
                                if matches!(dropped, acp_recovery::Dropped::Reopened) {
                                    continue;
                                }
                                let unlisted = model.filter(|model| {
                                    needs_listed_model && !lists_model(acp_options.as_ref(), model)
                                });
                                let error = unlisted.map_or(error, |model| {
                                    format!("The model \"{model}\" is not available for this account. Choose another model and try again.")
                                });
                                // Otherwise the turn runs with what the agent
                                // has, and the next one asks again.
                                if strict_selection
                                    || unlisted.is_some()
                                    || !matches!(dropped, acp_recovery::Dropped::No)
                                {
                                    lock_unpoisoned(&worker_gate).queued.remove(&turn_id);
                                    let sink = worker_sink.as_ref();
                                    fail_turn(&mut mapper, sink, &turn_id, &error);
                                    if matches!(dropped, acp_recovery::Dropped::Lost) {
                                        exit_reason = Some(error);
                                        break;
                                    }
                                    continue;
                                }
                                eprintln!("[acp] selection not applied: {error}");
                            } else {
                                selected_model = model.map(str::to_owned);
                                selected_effort = effort.map(str::to_owned);
                                selected_toggles = Some(toggles);
                            }
                        }
                        let mut gate = lock_unpoisoned(&worker_gate);
                        if !gate.begin(&turn_id, &worker_cancelled) {
                            drop(gate);
                            mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, "cancelled");
                            continue;
                        }
                        if !worker_broker.resume() {
                            gate.running = None;
                            drop(gate);
                            mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, "cancelled");
                            continue;
                        }
                        worker_terminals.resume();
                        let mut dispatch = Some(gate);
                        let mut on_sent = || drop(dispatch.take());
                        let mut had_activity = false;
                        let mut stop_reply = String::new();
                        let mut on_update = |update: &SessionUpdate| {
                            lock_unpoisoned(&reply_watch).observe(update);
                            if worker_cancelled.load(Ordering::Acquire) {
                                keep_reply_tail(&mut stop_reply, &update.kind);
                            }
                            if !activity.accepts(update)
                                || hide_update(
                                    &update.kind,
                                    worker_cancelled.load(Ordering::Acquire),
                                )
                            {
                                return;
                            }
                            had_activity |= match &update.kind {
                                SessionUpdateKind::Other(kind) => {
                                    kind == "plan" || kind == "plan_update"
                                }
                                _ => true,
                            };
                            activity.apply(
                                update,
                                acp_activity::SessionView {
                                    modes: &mut session_modes,
                                    options: &mut acp_options,
                                    mapper: &mut mapper,
                                    sink: worker_sink.as_ref(),
                                    terminals: &worker_terminals,
                                },
                            );
                            if activity.fatal() {
                                given_up.store(true, Ordering::Release);
                            }
                        };
                        let content = message_blocks(
                            &prompt,
                            segments.as_ref(),
                            &prompt_cwd,
                            prompt_wsl.as_ref(),
                            &prompt_capabilities,
                            workspace_only,
                        );
                        // Stderr from before this turn says nothing about it.
                        if empty_response_error.is_some() {
                            agent_stderr.clear_stderr_tail();
                        }
                        let result = backend.send_prompt_with_handler(
                            &worker_sid,
                            &content,
                            &mut on_update,
                            &mut handler,
                            &mut on_sent,
                        );
                        drop(dispatch);
                        let mut sample_index = 0;
                        let result = worker_steers.settle(
                            result,
                            |request| match request {
                                SteerRequest::Await(id, wire) => {
                                    backend.steer_reply(id, wire, &mut on_update, &mut handler)
                                }
                                SteerRequest::Retry(content) => backend
                                    .send_prompt_with_handler(
                                        &worker_sid,
                                        content,
                                        &mut on_update,
                                        &mut handler,
                                        &mut || {},
                                    )
                                    .map(SteerReply::Prompt),
                            },
                            |err| matches!(err, AcpClientError::Io(_) | AcpClientError::Closed),
                            AcpClientError::InvalidMessage,
                            |sample| {
                                let (sample, meta) = match sample {
                                    SteerSample::Prompt(prompt) => (&prompt.usage, &prompt.meta),
                                    SteerSample::Buffered(response) => {
                                        (&response["usage"], &response["_meta"])
                                    }
                                };
                                let per_call = metadata_usage.and_then(|read| read(meta));
                                let key = (sample_index > 0)
                                    .then(|| format!("{turn_id}:steer-{sample_index}"));
                                let prompt = acp_usage::Prompt {
                                    profile: if per_call.is_some() {
                                        acp_usage::PromptUsage::PerCall
                                    } else {
                                        usage_profile
                                    },
                                    session: &worker_sid,
                                    thread: &worker_thread_id,
                                    turn: &turn_id,
                                    model,
                                    sample_key: key.as_deref(),
                                    provider_usd,
                                };
                                if prompt.emit(
                                    per_call.as_ref().unwrap_or(sample),
                                    worker_sink.as_ref(),
                                    fresh_usage,
                                ) {
                                    fresh_usage = false;
                                }
                                sample_index += 1;
                            },
                        );
                        activity.turn_ended(&mut mapper, worker_sink.as_ref());
                        if given_up.load(Ordering::Acquire) {
                            // The prompt is still open and would be retried.
                            if let Err(error) = backend.client_mut().session_cancel(&worker_sid) {
                                eprintln!("[acp] cancel after a quota error failed: {error}");
                            }
                        } else if handler.reply_ended_out_of_band() {
                            mapper.detach_commands();
                        }
                        match result {
                            Ok(resp) => {
                                let stopped = worker_cancelled.load(Ordering::Acquire);
                                let stop_reason = if stopped
                                    && resp.stop_reason == "end_turn"
                                    && acknowledges_stop(&stop_reply)
                                {
                                    "cancelled"
                                } else {
                                    resp.stop_reason.as_str()
                                };
                                // The reply was cut short, which only the
                                // thread's status says.
                                if matches!(stop_reason, "max_tokens" | "max_turn_requests") {
                                    worker_sink.on_status_change(
                                        ThreadStatus::Error,
                                        ThreadAttention::Error,
                                    );
                                }
                                let state = turn_outcome(
                                    stop_reason,
                                    had_activity,
                                    stopped,
                                    // An unanswered take reads as no stderr,
                                    // which is the general message.
                                    empty_response_error.map(|explain| {
                                        let stderr = &agent_stderr;
                                        move || {
                                            explain(&stderr.take_stderr_tail().unwrap_or_default())
                                        }
                                    }),
                                )
                                .unwrap_or_else(|message| {
                                    mapper.emit_error(worker_sink.as_ref(), message);
                                    "failed"
                                });
                                let state = if activity.failed() { "failed" } else { state };
                                if state == "completed" {
                                    activity.prompt_completed(
                                        &prompt,
                                        &mut mapper,
                                        worker_sink.as_ref(),
                                    );
                                }
                                activity.muted = matches!(state, "cancelled" | "interrupted");
                                activity.complete_turn(
                                    &mut mapper,
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    state,
                                );
                            }
                            Err(err)
                                if lock_unpoisoned(&worker_gate).interrupted.as_deref()
                                    == Some(turn_id.as_str())
                                    && acp_errors::is_abort(&err) =>
                            {
                                activity.muted = true;
                                activity.complete_turn(
                                    &mut mapper,
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "cancelled",
                                );
                            }
                            Err(err) => {
                                let stopped = lock_unpoisoned(&worker_gate).interrupted.as_deref()
                                    == Some(turn_id.as_str());
                                let attempt = acp_recovery::Attempt {
                                    turn_id: &turn_id,
                                    prompt: &prompt,
                                    segments: segments.as_ref(),
                                    config: turn_config.as_deref(),
                                };
                                let dropped = recovery.after_failure(
                                    attempt,
                                    !had_activity && !stopped,
                                    &mut backend,
                                    &mut handler,
                                );
                                if matches!(dropped, acp_recovery::Dropped::Reopened) {
                                    continue;
                                }
                                let failure = acp_errors::failure(&err, sign_in_check);
                                let message = failure.message;
                                // A failure already in the reply says more than
                                // the bare "Internal error" that follows it.
                                if failure.auth_required {
                                    mapper.emit_auth_error(worker_sink.as_ref(), &message);
                                } else if !activity.failed() {
                                    mapper.emit_error(worker_sink.as_ref(), &message);
                                }
                                activity.complete_turn(
                                    &mut mapper,
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                // The agent is still there after a rejected
                                // prompt; only a lost transport or session ends it.
                                if matches!(dropped, acp_recovery::Dropped::Lost)
                                    || matches!(err, AcpClientError::Io(_) | AcpClientError::Closed)
                                {
                                    exit_reason = Some(message);
                                    break;
                                }
                            }
                        }
                        worker_terminals.clear_released();
                    }
                    WorkerCommand::Rollback { reply, .. } => {
                        let _ = reply.send(Err("ACP rollback is unsupported.".to_owned()));
                    }
                    WorkerCommand::PipeReady => {
                        pipe_pending.store(false, Ordering::Release);
                        let stopped = worker_cancelled.load(Ordering::Acquire);
                        if stopped
                            && let Some(turn) = lock_unpoisoned(&worker_gate).self_started.take()
                        {
                            // Set before the turn ends, so whatever is sent
                            // next starts a new process.
                            if stop_ends_process {
                                worker_exited.store(true, Ordering::Release);
                                worker_withdrawn.store(true, Ordering::Release);
                                let _ = worker_writer.close();
                            }
                            activity.quiet_at = None;
                            activity.muted = true;
                            activity.turn_ended(&mut mapper, worker_sink.as_ref());
                            activity.complete_turn(
                                &mut mapper,
                                worker_sink.as_ref(),
                                &turn,
                                "cancelled",
                            );
                            if stop_ends_process {
                                break;
                            }
                        }
                        let found = handler.ready_updates();
                        let readable = backend.has_buffered_input() || pipe_has_data(&pipe_core);
                        if found.is_empty() && !readable {
                            continue;
                        }
                        let was_idle = lock_unpoisoned(&worker_gate).self_started.is_none();
                        let mut on_update = |update: &SessionUpdate| {
                            let idle = lock_unpoisoned(&worker_gate).self_started.is_none();
                            // Output of a detached command, or news of a call that
                            // ended, is not the agent at work.
                            let aside = update.payload["toolCallId"].as_str().is_some_and(|id| {
                                let is_update =
                                    matches!(update.kind, SessionUpdateKind::ToolCallUpdate { .. });
                                mapper.acp_detached.contains_key(id)
                                    || mapper.reports_ended_call(id, is_update)
                            });
                            let works = !aside && activity.starts_turn(update);
                            if works && idle {
                                let turn = format!("turn-{}", Uuid::new_v4());
                                worker_cancelled.store(false, Ordering::Release);
                                lock_unpoisoned(&worker_gate).self_started = Some(turn.clone());
                                mapper.emit_turn_started(worker_sink.as_ref(), &turn);
                            }
                            if works {
                                activity.keep_open();
                            }
                            activity.apply(
                                update,
                                acp_activity::SessionView {
                                    modes: &mut session_modes,
                                    options: &mut acp_options,
                                    mapper: &mut mapper,
                                    sink: worker_sink.as_ref(),
                                    terminals: &worker_terminals,
                                },
                            );
                        };
                        for params in &found {
                            if let Ok(update) = parse_session_update(params) {
                                on_update(&update);
                            }
                        }
                        if !readable {
                            // A reply read from the session's files is whole, so
                            // the turn it opened has nothing to wait for.
                            // The gate is not held while the turn is ended.
                            let opened = was_idle
                                .then(|| lock_unpoisoned(&worker_gate).self_started.take())
                                .flatten();
                            if let Some(turn) = opened {
                                activity.quiet_at = None;
                                activity.turn_ended(&mut mapper, worker_sink.as_ref());
                                activity.complete_turn(
                                    &mut mapper,
                                    worker_sink.as_ref(),
                                    &turn,
                                    "completed",
                                );
                            }
                            continue;
                        }
                        let pumped = backend.pump_idle(&mut on_update, &mut handler);
                        // The held prompt's answer ends the turn its report opened.
                        if backend.take_late_reply()
                            && let Some(turn) = lock_unpoisoned(&worker_gate).self_started.take()
                        {
                            activity.quiet_at = None;
                            activity.turn_ended(&mut mapper, worker_sink.as_ref());
                            activity.complete_turn(
                                &mut mapper,
                                worker_sink.as_ref(),
                                &turn,
                                "completed",
                            );
                        }
                        match pumped {
                            Ok(true) => {}
                            // A stream the host is closing is not a failure.
                            Ok(false) => {
                                exit_reason = (!worker_terminals.is_closed())
                                    .then(|| AcpClientError::Closed.to_string());
                                break;
                            }
                            Err(error @ AcpClientError::Io(_)) => {
                                exit_reason =
                                    (!worker_terminals.is_closed()).then(|| error.to_string());
                                break;
                            }
                            // One bad message does not end the session.
                            Err(error) => {
                                eprintln!("[acp] ignored a message between turns: {error}")
                            }
                        }
                    }
                    WorkerCommand::HydrateGoal { .. } | WorkerCommand::Close => {
                        backend.close_session(&worker_sid);
                        break;
                    }
                }
            }
            activity.session_closing();
            let detached: Vec<String> = mapper.acp_detached.keys().cloned().collect();
            if !detached.is_empty() {
                for id in detached {
                    mapper.attach_call(&id);
                }
                mapper.close_open_items(worker_sink.as_ref(), true);
            }
            worker_terminals.close_all();
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                exit_reason.as_deref(),
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn ACP worker thread: {err}")
        })?;

    let steer_keeps_message = steering.is_some_and(|profile| profile.replies_in_new_message);
    let steer_fn = steering.map(|profile| steers.sender(profile, compose_steer));

    let session = Arc::new(StdioSessionHandle {
        codex_turns: None,
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id: Arc::new(Mutex::new(Some(acp_session_id))),
        lane,
        tx: Mutex::new(Some(tx)),
        worker: Mutex::new(Some(worker)),
        broker,
        pipe_writer: writer_for_handle,
        cancel_fn: Box::new(|writer, session_id, _| {
            let Some(sid) = session_id else {
                return Err("no active ACP session id".to_owned());
            };
            let line = json!({
                "jsonrpc": "2.0",
                "method": "session/cancel",
                "params": { "sessionId": sid }
            })
            .to_string();
            writer.write_line(&line)
        }),
        steer_fn,
        steer_keeps_message,
        rollback_fn: None,
        create_anchor_fn: None,
        restore_anchor_fn: None,
        goal_fn: None,
        voice: None,
        active_turn_id: Mutex::new(None),
        cancel_requested,
        acp_dispatch: Some(dispatch_gate),
        acp_terminals: Some(Arc::clone(&terminals)),
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook: Some(Box::new(move || terminals.close_all())),
    });
    // A permission level fixed by launch flags makes a turn that needs the
    // other one start the process again.
    let outdated: relaunch::Outdated = match acp_profiles::permission_flags(provider) {
        Some(flags) => Arc::new(move |launched, turn| permission_change(flags, launched, turn)),
        None => Arc::new(|_, _| None),
    };
    Ok(relaunch::Launched {
        session,
        outdated,
        withdrawn,
    })
}
