//! Devin sessions.

use super::super::lsp::diagnostics::Snapshot;
use super::*;

// ---------------------------------------------------------------------------
// DevinAcp lane
// ---------------------------------------------------------------------------

fn usage_key(response: &Value) -> Option<String> {
    response["_meta"]["cognition.ai/userMessageId"]
        .as_str()
        .filter(|id| !id.trim().is_empty() && id.len() <= 200)
        .map(|id| format!("native:{id}"))
}

pub(super) fn devin_option_has_value(options: &Value, value: &str) -> bool {
    options.as_array().is_some_and(|options| {
        options.iter().any(|option| {
            option["value"].as_str() == Some(value)
                || devin_option_has_value(&option["options"], value)
        })
    })
}

pub(super) fn devin_config_selection<'a>(
    options: &'a Value,
    value: &str,
    effort: bool,
) -> Result<&'a str, String> {
    let option = options.as_array().and_then(|options| {
        options.iter().find(|option| {
            let id = option["id"].as_str().unwrap_or("");
            let category = option["category"].as_str().unwrap_or("");
            let is_effort =
                category == "thought_level" || matches!(id, "thought_level" | "reasoning_effort");
            option["type"] == "select"
                && if effort {
                    is_effort && devin_option_has_value(&option["options"], value)
                } else {
                    !is_effort
                        && (category == "model" || matches!(id, "model" | "devin_version"))
                        && devin_option_has_value(&option["options"], value)
                }
        })
    });
    option
        .and_then(|option| option["id"].as_str())
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            format!(
                "Devin session does not advertise the requested {}: {value}",
                if effort { "effort" } else { "model" }
            )
        })
}

/// The stored policy ids, grouped by the Devin mode that honors them.
const DEVIN_MODES: [&[&str]; 5] = [
    DEVIN_ACCEPT_EDITS,
    &["smart", "normal", "auto"],
    &["ask"],
    &["plan"],
    DEVIN_BYPASS,
];
const DEVIN_ACCEPT_EDITS: &[&str] = &[
    "accept-edits",
    "accept_edits",
    "acceptedits",
    "auto_edit",
    "autoedit",
    "default",
    "code",
];
const DEVIN_BYPASS: &[&str] = &[
    "bypass",
    "never",
    "yolo",
    "dangerous",
    "autopilot",
    "bypass-permissions",
];

/// Devin defaults to full access, and a selected permission level it no longer
/// offers is never swapped for another one.
pub(super) fn devin_mode(posture: &acp_modes::Posture<'_>, available: &[String]) -> Option<String> {
    if posture.plan {
        return acp_modes::standard_mode(posture, available);
    }
    let policy = posture.policy.map(str::to_ascii_lowercase);
    if let Some(aliases) = policy.as_deref().and_then(|policy| {
        DEVIN_MODES
            .into_iter()
            .find(|aliases| aliases.contains(&policy))
    }) {
        return acp_modes::offered(available, aliases);
    }
    acp_modes::offered(available, DEVIN_BYPASS)
        .or_else(|| acp_modes::offered(available, DEVIN_ACCEPT_EDITS))
        .or_else(|| acp_modes::standard_mode(posture, available))
}

fn select_devin_option<R: Read, W: Write>(
    client: &mut DevinClient<R, W>,
    session_id: &str,
    options: &mut Value,
    id: &str,
    value: &str,
) -> Result<(), String> {
    let selected = |options: &Value| {
        options.as_array().is_some_and(|entries| {
            entries
                .iter()
                .any(|entry| entry["id"] == id && entry["currentValue"] == value)
        })
    };
    if selected(options) {
        return Ok(());
    }
    let response = client
        .set_config_option(session_id, id, value)
        .map_err(|err| err.to_string())?;
    *options = response["configOptions"].clone();
    if !selected(options) {
        return Err(format!("Devin did not confirm configuration {id}"));
    }
    Ok(())
}

/// Devin's Fast mode is its `speed` select. A session without that selector
/// cannot run fast.
fn select_devin_speed<R: Read, W: Write>(
    client: &mut DevinClient<R, W>,
    session_id: &str,
    options: &mut Value,
    fast: bool,
) -> Result<(), String> {
    let binding = acp_profiles::fast_binding("devin").ok_or("Devin declares no fast selector")?;
    let advertised = options.as_array().is_some_and(|entries| {
        entries.iter().any(|entry| {
            entry["id"] == binding.config_id
                && entry["type"] == "select"
                && entry["options"].as_array().map(Vec::len) == Some(2)
                && devin_option_has_value(&entry["options"], binding.disabled)
                && devin_option_has_value(&entry["options"], binding.enabled)
        })
    });
    if !advertised {
        return if fast {
            Err("Devin session does not advertise the requested fast mode".to_owned())
        } else {
            Ok(())
        };
    }
    let value = if fast {
        binding.enabled
    } else {
        binding.disabled
    };
    select_devin_option(client, session_id, options, binding.config_id, value)
}

pub(super) fn configure_devin_session<R: Read, W: Write>(
    client: &mut DevinClient<R, W>,
    session_id: &str,
    options: &mut Value,
    posture: Option<&acp_modes::Posture<'_>>,
    model: Option<&str>,
    effort: Option<&str>,
    fast: Option<bool>,
) -> Result<(), String> {
    if let Some(posture) = posture
        && let Some(option) = options.as_array().and_then(|entries| {
            entries.iter().find(|entry| {
                entry["type"] == "select" && (entry["category"] == "mode" || entry["id"] == "mode")
            })
        })
        && let Some(id) = option["id"].as_str().map(str::to_owned)
    {
        let available: Vec<String> = option["options"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| entry["value"].as_str().map(str::to_owned))
            .collect();
        if let Some(mode) = devin_mode(posture, &available) {
            select_devin_option(client, session_id, options, &id, &mode)?;
        }
    }
    for (value, effort) in [
        (model.filter(|v| !v.is_empty()), false),
        (effort.filter(|v| !v.is_empty() && *v != "default"), true),
    ] {
        let Some(value) = value else { continue };
        let id = devin_config_selection(options, value, effort)?.to_owned();
        select_devin_option(client, session_id, options, &id, value)?;
    }
    // After the model: which models offer a speed differs.
    if let Some(fast) = fast {
        select_devin_speed(client, session_id, options, fast)?;
    }
    Ok(())
}

pub(super) fn open_devin_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    diagnostics: Option<super::super::lsp::diagnostics::Source>,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let user_mcp = acp_user_mcp_servers(&config.user_mcp_servers)?;
    let servers: Vec<_> = config.mcp_servers.iter().chain(user_mcp.iter()).collect();
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("devin");
    let args = config
        .args_override
        .clone()
        .unwrap_or_else(|| vec!["acp".to_owned()]);
    let pipe = spawn_pipe_for_config(execd, "devin", command, args, config, BTreeMap::new())?;
    let (reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();

    let mut client = DevinClient::new(reader, writer);
    let broker = PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink));
    let terminals = AcpTerminalRegistry::new(Arc::clone(execd), &config.cwd, config.wsl.clone());
    let call_args = super::acp_permissions::ReportedArgs::default();
    // Bound to the launch's project: an agent asks about its own checkout only.
    let diagnostics = diagnostics.map(|source| {
        let location = config.extra["projectLocation"].clone();
        move || source(&location)
    });
    if diagnostics.is_some() {
        client.set_capability_meta(devin_diagnostics::capability_meta());
    }
    let handler = HostAcpHandler {
        services: AcpClientCapabilities::all(),
        broker: Arc::clone(&broker),
        terminals: Arc::clone(&terminals),
        auto_approve: false,
        agent_dirs: Vec::new(),
        call_args: Arc::clone(&call_args),
        normalize_request: None,
        normalize_call: None,
        elicitation: None,
        reply_watch: None,
        extension: None,
    };
    client.set_request_handler(agent_requests(handler, diagnostics));
    let init = client
        .initialize(&config.client_name, &config.client_version)
        .map_err(|err| {
            let _ = writer_for_handle.close();
            err.to_string()
        })?;
    let mut start_req = DevinStartSession::new(&config.cwd);
    let advertised = |transport: &str| {
        init.raw
            .pointer(&format!("/agentCapabilities/mcpCapabilities/{transport}"))
            .and_then(Value::as_bool)
            == Some(true)
    };
    let sent_mcp = mcp_delivery::accepted(&servers, advertised("http"), advertised("sse"), true);
    start_req.mcp_servers = sent_mcp
        .iter()
        .map(|server| match server {
            McpServer::Stdio {
                name,
                command,
                args,
                env,
            } => json!({"name":name, "command":command, "args":args, "env":env}),
            _ => json!(server),
        })
        .collect();
    let session = match config.resume_session_id.as_deref() {
        Some(sid) if init.supports_resume => client.resume_session(sid, &start_req),
        Some(sid) => client.load_session(sid, &start_req),
        None => client.start_session(&start_req),
    }
    .map_err(|err| {
        let _ = writer_for_handle.close();
        err.to_string()
    })?;

    let mut devin_options = session.raw["configOptions"].clone();
    let configure = configure_devin_session(
        &mut client,
        &session.session_id,
        &mut devin_options,
        None,
        config.model.as_deref(),
        config.reasoning_effort.as_deref(),
        config.extra["config"]["fast"].as_bool(),
    );
    if let Err(err) = configure {
        let _ = writer_for_handle.close();
        return Err(err);
    }

    sink.on_session_ref(&session.session_id);
    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.acp_call_args = call_args;
    mapper.emit_session_started(sink.as_ref());
    mcp_delivery::warn_undelivered(
        sink.as_ref(),
        &config.thread_id,
        &config.provider_id,
        &servers,
        &sent_mcp,
    );

    let steering = devin_steering(&init.raw);
    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let cancel_requested = Arc::new(AtomicBool::new(false));
    let dispatch_gate = Arc::new(Mutex::new(AcpDispatch::default()));
    let worker_gate = Arc::clone(&dispatch_gate);
    let steers = AcpSteers::new(
        client.oob_waiters(),
        Arc::clone(&dispatch_gate),
        Arc::clone(&cancel_requested),
    );
    let worker_cancelled = Arc::clone(&cancel_requested);
    let worker_broker = Arc::clone(&broker);
    let pipe_core = Arc::clone(&writer_for_handle.core);
    let pipe_pending = install_pipe_wake(&pipe_core, tx.clone());
    let pipe_tx = tx.clone();
    let mut view = devin_view::DevinView::new(
        &session.session_id,
        mapper,
        Arc::clone(&sink),
        terminals,
        Arc::clone(&dispatch_gate),
        Arc::clone(&cancel_requested),
    );
    view.settle(&mut client, Some(devin_options));
    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_sid = session.session_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);
    let launch_policy = config.approval_mode.clone();
    let mut fresh_usage = config.resume_session_id.is_none();
    let mut model = config.model.clone();
    let capabilities = serde_json::from_value::<InitializeResponse>(init.raw).ok();
    let prompt_capabilities = capabilities
        .as_ref()
        .map(|init| init.agent_capabilities.prompt_capabilities.clone())
        .unwrap_or_default();
    let prompt_cwd = config.cwd.clone();
    let prompt_wsl = config.wsl.clone();
    let steer_keeps_message = steering.is_some_and(|profile| profile.replies_in_new_message);
    let steer_fn = steering.map(|profile| {
        let (cwd, wsl, caps) = (
            prompt_cwd.clone(),
            prompt_wsl.clone(),
            prompt_capabilities.clone(),
        );
        steers.sender(
            profile,
            Box::new(move |prompt, segments| {
                acp_content::prompt_blocks(prompt, segments, &cwd, wsl.as_ref(), &caps)
            }),
        )
    });

    let worker = thread::Builder::new()
        .name(format!("provider-devin-{}", config.thread_id))
        .spawn(move || {
            let mut exit_reason: Option<String> = None;
            loop {
                if client.has_buffered_input() || pipe_has_data(&pipe_core) {
                    wake_pipe_worker(&pipe_tx, &pipe_pending);
                }
                let cmd = match view.activity.quiet_at {
                    Some(at) => {
                        match rx.recv_timeout(at.saturating_duration_since(Instant::now())) {
                            Ok(cmd) => cmd,
                            Err(mpsc::RecvTimeoutError::Timeout) => {
                                view.quiet();
                                continue;
                            }
                            Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        }
                    }
                    None => match rx.recv() {
                        Ok(cmd) => cmd,
                        Err(_) => break,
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
                        // What the agent already said belongs before this turn.
                        for _ in 0..1024 {
                            if !(client.has_buffered_input() || pipe_has_data(&pipe_core)) {
                                break;
                            }
                            // A lost agent is reported by the prompt below.
                            if !matches!(view.pump(&mut client), Ok(true)) {
                                break;
                            }
                        }
                        view.end_self_started("completed");
                        view.activity.muted = false;
                        view.shape.turn_started();
                        view.mapper
                            .emit_turn_started(worker_sink.as_ref(), &turn_id);
                        if let Some(turn_config) = turn_config.as_deref() {
                            let mut options = view.options.clone();
                            let configured = configure_devin_session(
                                &mut client,
                                &worker_sid,
                                &mut options,
                                Some(&acp_modes::Posture::of_turn(
                                    Some(turn_config),
                                    launch_policy.as_deref(),
                                )),
                                turn_config["model"].as_str(),
                                turn_config["effort"].as_str(),
                                turn_config["fast"].as_bool(),
                            );
                            view.settle(&mut client, configured.is_ok().then_some(options));
                            if let Err(err) = configured {
                                if !lock_unpoisoned(&worker_gate).queued.remove(&turn_id) {
                                    view.complete_turn(&turn_id, "cancelled");
                                    continue;
                                }
                                view.mapper.emit_error(worker_sink.as_ref(), &err);
                                view.complete_turn(&turn_id, "failed");
                                continue;
                            }
                        }
                        if let Some(selected) =
                            turn_config.as_ref().and_then(|c| c["model"].as_str())
                        {
                            model = Some(selected.to_owned());
                        }
                        let blocks = acp_content::prompt_blocks(
                            &prompt,
                            segments.as_ref(),
                            &prompt_cwd,
                            prompt_wsl.as_ref(),
                            &prompt_capabilities,
                        );
                        // Held until the prompt is written, so neither a cancel
                        // nor a steer can precede it.
                        let mut gate = lock_unpoisoned(&worker_gate);
                        if !gate.begin(&turn_id, &worker_cancelled) {
                            drop(gate);
                            view.complete_turn(&turn_id, "cancelled");
                            continue;
                        }
                        // A Stop left permission requests refused.
                        if !worker_broker.resume() {
                            gate.running = None;
                            drop(gate);
                            view.complete_turn(&turn_id, "cancelled");
                            continue;
                        }
                        let mut dispatch = Some(gate);
                        let mut saw_error = false;
                        let mut on_event = |event: &DevinEvent| {
                            saw_error |= matches!(event, DevinEvent::Error(_));
                            view.show(event);
                        };
                        let result = client.send_prompt_content(
                            &worker_sid,
                            &blocks,
                            &mut on_event,
                            &mut || drop(dispatch.take()),
                        );
                        drop(dispatch);
                        let mut sample_index = 0;
                        let result = steers.settle(
                            result,
                            |request| {
                                match request {
                                    SteerRequest::Await(id, _) => {
                                        client.session_prompt_reply(&worker_sid, id, &mut on_event)
                                    }
                                    SteerRequest::Retry(content) => client.send_prompt_content(
                                        &worker_sid,
                                        content,
                                        &mut on_event,
                                        &mut || {},
                                    ),
                                }
                                .map(SteerReply::Prompt)
                            },
                            |err| matches!(err, DevinClientError::Io(_) | DevinClientError::Closed),
                            DevinClientError::InvalidMessage,
                            |sample| {
                                let response = match sample {
                                    SteerSample::Prompt(prompt) => &prompt.raw,
                                    SteerSample::Buffered(response) => response,
                                };
                                let key = usage_key(response).or_else(|| {
                                    (sample_index > 0)
                                        .then(|| format!("{turn_id}:steer-{sample_index}"))
                                });
                                sample_index += 1;
                                let usage = acp_usage::Prompt {
                                    profile: acp_usage::PromptUsage::PerCall,
                                    session: &worker_sid,
                                    thread: &worker_thread_id,
                                    turn: &turn_id,
                                    model: model.as_deref(),
                                    sample_key: key.as_deref(),
                                    provider_usd: None,
                                };
                                if usage.emit(&response["usage"], worker_sink.as_ref(), fresh_usage)
                                {
                                    fresh_usage = false;
                                }
                            },
                        );
                        match result {
                            Ok(completion) => {
                                let state = match completion.status {
                                    DevinTurnStatus::Completed => "completed",
                                    DevinTurnStatus::Cancelled => "cancelled",
                                    DevinTurnStatus::Refused | DevinTurnStatus::Other(_) => {
                                        if completion.stop_reason == "interrupted" {
                                            "interrupted"
                                        } else {
                                            "failed"
                                        }
                                    }
                                };
                                view.complete_turn(&turn_id, state);
                            }
                            Err(err) => {
                                if !saw_error {
                                    view.mapper
                                        .emit_error(worker_sink.as_ref(), &err.to_string());
                                }
                                view.complete_turn(&turn_id, "failed");
                                if matches!(err, DevinClientError::Io(_) | DevinClientError::Closed)
                                {
                                    exit_reason = Some(err.to_string());
                                    break;
                                }
                            }
                        }
                    }
                    WorkerCommand::Rollback { reply, .. } => {
                        let _ = reply.send(Err("Devin rollback is unsupported.".to_owned()));
                    }
                    WorkerCommand::PipeReady => {
                        pipe_pending.store(false, Ordering::Release);
                        if worker_cancelled.load(Ordering::Acquire)
                            && lock_unpoisoned(&worker_gate).self_started.is_some()
                        {
                            view.end_self_started("cancelled");
                        }
                        if !client.has_buffered_input() && !pipe_has_data(&pipe_core) {
                            continue;
                        }
                        match view.pump(&mut client) {
                            Ok(true) => {}
                            Ok(false) => {
                                exit_reason = Some(DevinClientError::Closed.to_string());
                                break;
                            }
                            Err(error @ DevinClientError::Io(_)) => {
                                exit_reason = Some(error.to_string());
                                break;
                            }
                            // One bad message does not end the session.
                            Err(error) => {
                                eprintln!("[devin] ignored a message between turns: {error}")
                            }
                        }
                    }
                    WorkerCommand::HydrateGoal { .. } | WorkerCommand::Close => {
                        let _ = client.close_session(&worker_sid);
                        break;
                    }
                }
            }
            view.close();
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                exit_reason.as_deref(),
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn Devin worker thread: {err}")
        })?;

    Ok(Arc::new(StdioSessionHandle {
        codex_turns: None,
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id: Arc::new(Mutex::new(Some(session.session_id))),
        lane: RuntimeLane::DevinAcp,
        tx: Mutex::new(Some(tx)),
        worker: Mutex::new(Some(worker)),
        broker,
        pipe_writer: writer_for_handle,
        cancel_fn: Box::new(|writer, session_id, _| {
            let Some(sid) = session_id else {
                return Err("no active Devin session id".to_owned());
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
        acp_terminals: None,
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook: None,
    }))
}

/// What one event shows in the chat, with Devin's own fields read.
pub(super) fn transcript_update(
    shape: &mut devin_acp_shape::Shape,
    session_id: &str,
    event: &DevinEvent,
) -> Option<SessionUpdate> {
    let mut update = shared_update(session_id, event)?;
    shape.update(&mut update).then_some(update)
}

/// Replies, tool calls and plans are standard ACP updates, so they become rows
/// the same way as for other ACP sessions.
fn shared_update(session_id: &str, event: &DevinEvent) -> Option<SessionUpdate> {
    let block = |text: &str| ContentBlock::Text {
        text: text.to_owned(),
    };
    let (kind, payload) = match event {
        DevinEvent::TextDelta { text, raw } => (
            SessionUpdateKind::AgentMessageChunk(block(text)),
            raw.clone(),
        ),
        DevinEvent::ReasoningDelta { text, raw } => (
            SessionUpdateKind::AgentThoughtChunk(block(text)),
            raw.clone(),
        ),
        DevinEvent::ToolCall(call) => {
            let tool_call_id = call.tool_call_id.clone();
            let kind = match call.phase {
                DevinToolCallPhase::Started => SessionUpdateKind::ToolCall { tool_call_id },
                DevinToolCallPhase::Updated => SessionUpdateKind::ToolCallUpdate { tool_call_id },
            };
            let mut payload = call.raw.clone();
            // Input streams in after the call opens; an empty one must not
            // replace what the row already shows.
            if call.raw_input.is_none()
                && let Some(payload) = payload.as_object_mut()
            {
                payload.remove("rawInput");
            }
            (kind, payload)
        }
        DevinEvent::SessionUpdate { kind, raw } => {
            (SessionUpdateKind::Other(kind.clone()), raw.clone())
        }
        _ => return None,
    };
    Some(SessionUpdate {
        session_id: session_id.to_owned(),
        kind,
        payload,
    })
}

/// The requests Devin makes of the host. It asks before it runs a tool in
/// every mode but bypass, answered on the same card as for other ACP sessions,
/// and pulls the editor's diagnostics when the host offers them.
fn agent_requests(
    mut handler: HostAcpHandler,
    diagnostics: Option<impl Fn() -> Option<Snapshot> + Send + 'static>,
) -> DevinRequestHandler {
    Box::new(move |method, params| match method {
        "session/request_permission" => handler.request_permission(params.clone()).ok().map(Ok),
        "elicitation/create" => handler
            .elicitation(devin_acp_shape::allow_other_answer(params.clone()))
            .ok()
            .map(Ok),
        devin_diagnostics::METHOD => {
            devin_diagnostics::answer(params, diagnostics.as_ref().map(|read| || read()))
        }
        _ => None,
    })
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    /// `speed` as a live Devin session advertises it.
    #[test]
    fn the_fast_toggle_selects_devins_speed() {
        let speed = |current: &str| {
            json!([{"id":"speed", "name":"Speed", "category":"model_config", "type":"select",
                "currentValue":current, "options":[{"value":"standard", "name":"Standard"},
                {"value":"fast", "name":"Fast"}]}])
        };
        let writes = |mut options: Value, fast: Option<bool>, answer: &str| {
            let reply = json!({"jsonrpc":"2.0", "id":1,
                "result":{"configOptions":speed(answer)}});
            let mut client =
                DevinClient::new(std::io::Cursor::new(format!("{reply}\n")), Vec::new());
            let result = configure_devin_session(
                &mut client,
                "session",
                &mut options,
                None,
                None,
                None,
                fast,
            );
            let written = String::from_utf8(client.writer().clone()).expect("utf8");
            let written: Vec<Value> = written
                .lines()
                .map(|line| serde_json::from_str(line).expect("request"))
                .collect();
            result.map(|()| written)
        };
        for (current, fast, wanted) in [("standard", true, "fast"), ("fast", false, "standard")] {
            let written = writes(speed(current), Some(fast), wanted).expect("speed");
            assert_eq!(written.len(), 1);
            assert_eq!(written[0]["method"], "session/set_config_option");
            assert_eq!(written[0]["params"]["configId"], "speed");
            assert_eq!(written[0]["params"]["value"], wanted);
        }
        for (options, fast) in [
            (speed("fast"), None),
            (speed("standard"), Some(false)),
            (json!([]), Some(false)),
        ] {
            assert!(
                writes(options, fast, "standard")
                    .expect("no write")
                    .is_empty()
            );
        }
        assert!(writes(json!([]), Some(true), "fast").is_err());
    }

    #[test]
    fn plans_and_edit_diffs_reach_the_chat() {
        struct Events(Mutex<Vec<Value>>);
        impl ProviderEventSink for Events {
            fn on_runtime_event(&self, event: Value) {
                lock_unpoisoned(&self.0).push(event);
            }
        }
        // Read through the client, as a turn does.
        let diff = json!([{"type":"diff", "path":"a.rs", "oldText":"a", "newText":"b"}]);
        let updates = [
            json!({"sessionUpdate":"plan", "entries":[{"content":"Fix it", "status":"in_progress"}]}),
            json!({"sessionUpdate":"tool_call", "toolCallId":"edit", "title":"Edit a.rs",
                "status":"completed", "content":diff}),
        ];
        let mut input = updates
            .map(|update| {
                json!({"jsonrpc":"2.0", "method":"session/update",
                    "params":{"sessionId":"session", "update":update}})
                .to_string()
            })
            .join("\n");
        input.push_str(
            "\n{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"stopReason\":\"end_turn\"}}\n",
        );
        let state = tempfile::tempdir().expect("fixture");
        let execd = ExecdClient::new(
            super::super::super::execd_client::ExecdClientConfig::direct_only(state.path()),
        )
        .expect("execd");
        let terminals = AcpTerminalRegistry::new(Arc::new(execd), ".", None);
        let sink = Events(Mutex::new(Vec::new()));
        let mut mapper = CanonicalTurnMapper::new("thread");
        DevinClient::new(std::io::Cursor::new(input), Vec::new())
            .send_prompt("session", "go", &mut |event| {
                if let Some(update) = shared_update("session", event) {
                    map_acp_session_update(&update, &mut mapper, &sink, &terminals);
                }
            })
            .expect("turn");
        let events = lock_unpoisoned(&sink.0)
            .iter()
            .map(Value::to_string)
            .collect::<String>();
        assert!(events.contains("Fix it"), "{events}");
        assert!(
            events.contains(r#""editOldText":"a","editNewText":"b""#),
            "{events}"
        );
    }

    /// Updates of one prompt as Devin sends them: a goal, a sub-agent with a
    /// call of its own, and a command that failed.
    #[test]
    fn goals_sub_agents_and_exit_codes_reach_the_chat() {
        struct Events(Mutex<Vec<Value>>);
        impl ProviderEventSink for Events {
            fn on_runtime_event(&self, event: Value) {
                lock_unpoisoned(&self.0).push(event);
            }
        }
        let text = |text: &str| json!([{"type":"content", "content":{"type":"text", "text":text}}]);
        let goal = |status: &str| {
            json!({"sessionUpdate":"session_info_update", "_meta":{"cognition.ai/goal":
                {"id":"0", "objective":"Ship it", "status":status, "turns":1}}})
        };
        let said = |message: &str, text: &str| {
            json!({"sessionUpdate":"agent_message_chunk", "content":{"type":"text", "text":text},
                "_meta":{"cognition.ai/streamingMessageId":message}})
        };
        let launch = json!({"cognition.ai/inferenceToolName":"run_subagent"});
        let updates = [
            goal("running"),
            json!({"sessionUpdate":"tool_call", "toolCallId":"call", "title":"Ran explore subagent",
                "rawInput":{"title":"Multiply", "task":"11 * 13", "profile":"subagent_explore",
                    "is_background":true}, "_meta":launch}),
            json!({"sessionUpdate":"tool_call_update", "toolCallId":"a0", "status":"in_progress",
                "_meta":{"cognition.ai/subagent_started":{"agentId":"a0", "title":"Multiply",
                    "task":"11 * 13", "profile":"Explore", "isBackground":true}}}),
            json!({"sessionUpdate":"tool_call_update", "toolCallId":"call", "status":"completed",
                "content":text("Started"), "_meta":launch}),
            json!({"sessionUpdate":"tool_call", "toolCallId":"child", "title":"Read a.rs",
                "kind":"read", "status":"completed", "rawInput":{"file_path":"a.rs"},
                "_meta":{"cognition.ai/subagent_context":{"parentAgentId":"a0"}}}),
            json!({"sessionUpdate":"tool_call_update", "toolCallId":"a0", "status":"completed",
                "_meta":{"cognition.ai/subagent_completed":{"agentId":"a0", "success":true,
                    "summary":"143"}}}),
            json!({"sessionUpdate":"tool_call", "toolCallId":"exec", "title":"make",
                "kind":"execute", "status":"completed", "content":text("Exited with code 2"),
                "_meta":{"cognition.ai/inferenceToolName":"exec"}}),
            goal("complete"),
            said("m1", "One, "),
            said("m1", "two."),
            said("m2", "Stopped."),
        ];
        let mut input = updates
            .map(|update| {
                json!({"jsonrpc":"2.0", "method":"session/update",
                    "params":{"sessionId":"session", "update":update}})
                .to_string()
            })
            .join("\n");
        input.push_str(
            "\n{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"stopReason\":\"end_turn\"}}\n",
        );
        let state = tempfile::tempdir().expect("fixture");
        let execd = ExecdClient::new(
            super::super::super::execd_client::ExecdClientConfig::direct_only(state.path()),
        )
        .expect("execd");
        let terminals = AcpTerminalRegistry::new(Arc::new(execd), ".", None);
        let sink = Events(Mutex::new(Vec::new()));
        let mut mapper = CanonicalTurnMapper::new("thread");
        let mut shape = devin_acp_shape::Shape::default();
        DevinClient::new(std::io::Cursor::new(input), Vec::new())
            .send_prompt("session", "go", &mut |event| {
                if let Some(update) = transcript_update(&mut shape, "session", event) {
                    map_acp_session_update(&update, &mut mapper, &sink, &terminals);
                }
            })
            .expect("turn");
        let events = lock_unpoisoned(&sink.0).clone();
        let of = |kind: &str| {
            events
                .iter()
                .filter(|event| event["type"] == kind)
                .collect::<Vec<_>>()
        };
        let started = of("item.started");
        // The goal card, the sub-agent row, its call, the command and two
        // messages.
        assert_eq!(started.len(), 6, "{started:?}");
        let written = |row: &Value| {
            of("content.delta")
                .into_iter()
                .filter(|event| event["itemId"] == row["itemId"])
                .filter_map(|event| event["delta"].as_str())
                .collect::<String>()
        };
        assert_eq!(written(started[4]), "One, two.");
        assert_eq!(written(started[5]), "Stopped.");
        assert_eq!(started[0]["itemType"], "goal");
        assert_eq!(started[0]["payload"]["objective"], "Ship it");
        assert_eq!(started[1]["payload"]["name"], "Multiply");
        assert_eq!(started[1]["payload"]["isSubAgent"], true);
        // Devin names the profile properly once the agent starts.
        assert!(
            of("item.updated")
                .iter()
                .any(|event| event["payload"]["args"]["subagent_type"] == "Explore")
        );
        assert_eq!(started[2]["parentItemId"], started[1]["itemId"]);
        let done: Vec<_> = of("item.completed")
            .into_iter()
            .filter(|event| event["itemId"] == started[1]["itemId"])
            .collect();
        assert_eq!(done.len(), 1, "{done:?}");
        assert_eq!(done[0]["payload"]["result"], "143");
        assert!(events.iter().any(|event| event["payload"]["exitCode"] == 2));
        assert!(
            events
                .iter()
                .any(|event| event["payload"]["status"] == "complete")
        );
    }

    /// The custom-answer form as a live Devin session asks it.
    #[test]
    fn a_question_form_reaches_the_user_and_takes_their_own_answer() {
        struct Card(mpsc::Sender<Value>);
        impl ProviderEventSink for Card {
            fn on_runtime_event(&self, event: Value) {
                if event["type"] == "request.opened" {
                    let _ = self.0.send(event);
                }
            }
        }
        let (tx, opened) = mpsc::channel();
        let broker = PendingRequestBroker::new("thread", Arc::new(Card(tx)));
        let state = tempfile::tempdir().expect("fixture");
        let execd = ExecdClient::new(
            super::super::super::execd_client::ExecdClientConfig::direct_only(state.path()),
        )
        .expect("execd");
        let handler = HostAcpHandler {
            broker: Arc::clone(&broker),
            services: AcpClientCapabilities::all(),
            terminals: AcpTerminalRegistry::new(Arc::new(execd), ".", None),
            auto_approve: false,
            agent_dirs: Vec::new(),
            call_args: Arc::default(),
            normalize_request: None,
            normalize_call: None,
            elicitation: None,
            reply_watch: None,
            extension: None,
        };
        let mut handler = agent_requests(handler, None::<fn() -> Option<Snapshot>>);
        let request = json!({"sessionId":"session", "mode":"form", "message":"Pick a color",
            "requestedSchema":{"type":"object", "required":["q0"], "properties":{"q0":
                {"type":"string", "title":"Color", "oneOf":[{"const":"Blue", "title":"Blue"},
                {"const":"Green", "title":"Green"}]}}},
            "_meta":{"cognition.ai/allowOther":true}});
        let answer = thread::spawn(move || handler("elicitation/create", &request));
        let card = opened
            .recv_timeout(Duration::from_secs(10))
            .expect("question card");
        assert_eq!(card["requestType"], "tool_user_input");
        assert!(card.to_string().contains(r#""allowCustom":true"#), "{card}");
        let reply = json!({"action":"accept", "content":{"q0":"Teal"},
            "_meta":{"cognition.ai/allowOther":true}});
        broker
            .resolve(
                card["requestId"].as_str().expect("request id"),
                reply.clone(),
            )
            .expect("resolve");
        assert_eq!(answer.join().expect("handler"), Some(Ok(reply)));
    }

    #[test]
    fn a_permission_request_waits_for_the_users_choice() {
        struct Card(mpsc::Sender<Value>);
        impl ProviderEventSink for Card {
            fn on_runtime_event(&self, event: Value) {
                if event["type"] == "request.opened" {
                    let _ = self.0.send(event);
                }
            }
        }
        let (tx, opened) = mpsc::channel();
        let broker = PendingRequestBroker::new("thread", Arc::new(Card(tx)));
        let state = tempfile::tempdir().expect("fixture");
        let execd = ExecdClient::new(
            super::super::super::execd_client::ExecdClientConfig::direct_only(state.path()),
        )
        .expect("execd");
        let handler = HostAcpHandler {
            broker: Arc::clone(&broker),
            services: AcpClientCapabilities::all(),
            terminals: AcpTerminalRegistry::new(Arc::new(execd), ".", None),
            auto_approve: false,
            agent_dirs: Vec::new(),
            call_args: Arc::new(Mutex::new(
                [("call".to_owned(), json!({"command":"cargo test"}))].into(),
            )),
            normalize_request: None,
            normalize_call: None,
            elicitation: None,
            reply_watch: None,
            extension: None,
        };
        let mut handler = agent_requests(handler, None::<fn() -> Option<Snapshot>>);
        let request = json!({
            "toolCall": {"toolCallId":"call", "title":"Run tests", "kind":"execute"},
            "options": [{"optionId":"allow", "name":"Allow", "kind":"allow_once"}],
        });
        let answer = thread::spawn(move || handler("session/request_permission", &request));
        let card = opened
            .recv_timeout(Duration::from_secs(10))
            .expect("approval card");
        assert_eq!(card["requestType"], "command_execution_approval");
        // The command comes from the call that opened the row.
        assert!(card.to_string().contains("cargo test"), "{card}");
        broker
            .resolve(
                card["requestId"].as_str().expect("request id"),
                json!({"optionId":"allow"}),
            )
            .expect("resolve");
        assert_eq!(
            answer.join().expect("handler"),
            Some(Ok(
                json!({"outcome":{"outcome":"selected","optionId":"allow"}})
            ))
        );
    }

    #[test]
    fn repeated_devin_responses_share_the_native_sample_key() {
        let key = |id: &str| usage_key(&json!({"_meta":{"cognition.ai/userMessageId":id}}));
        assert_eq!(key("message").as_deref(), Some("native:message"));
        assert_eq!(key(" "), None);
        assert_eq!(key(&"x".repeat(201)), None);
    }

    #[test]
    fn devin_keeps_the_selected_permission_level() {
        let available: Vec<String> = ["accept-edits", "smart", "ask", "plan", "bypass"]
            .map(str::to_owned)
            .to_vec();
        for (config, expected) in [
            (json!({}), Some("bypass")),
            (json!({"approvalPolicy":"never"}), Some("bypass")),
            (json!({"approvalPolicy":"default"}), Some("accept-edits")),
            (json!({"approvalPolicy":"normal"}), Some("smart")),
            (json!({"approvalPolicy":"ask"}), Some("ask")),
            (
                json!({"approvalPolicy":"never","mode":"plan"}),
                Some("plan"),
            ),
        ] {
            let posture = acp_modes::Posture::of_turn(Some(&config), None);
            assert_eq!(
                devin_mode(&posture, &available).as_deref(),
                expected,
                "{config}"
            );
        }
        let posture = json!({"approvalPolicy":"ask"});
        let posture = acp_modes::Posture::of_turn(Some(&posture), None);
        assert_eq!(devin_mode(&posture, &["bypass".to_owned()]), None);
    }
}
