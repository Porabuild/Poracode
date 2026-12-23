//! Devin sessions.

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

pub(super) fn configure_devin_session<R: Read, W: Write>(
    client: &mut DevinClient<R, W>,
    session_id: &str,
    options: &mut Value,
    posture: Option<&acp_modes::Posture<'_>>,
    model: Option<&str>,
    effort: Option<&str>,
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
    Ok(())
}

pub(super) fn open_devin_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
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
    );
    if let Err(err) = configure {
        let _ = writer_for_handle.close();
        return Err(err);
    }

    sink.on_session_ref(&session.session_id);
    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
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
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt {
                        turn_id,
                        prompt,
                        segments,
                        turn_config,
                        ..
                    } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        if let Some(turn_config) = turn_config.as_deref()
                            && let Err(err) = configure_devin_session(
                                &mut client,
                                &worker_sid,
                                &mut devin_options,
                                Some(&acp_modes::Posture::of_turn(
                                    Some(turn_config),
                                    launch_policy.as_deref(),
                                )),
                                turn_config["model"].as_str(),
                                turn_config["effort"].as_str(),
                            )
                        {
                            if !lock_unpoisoned(&worker_gate).queued.remove(&turn_id) {
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "cancelled",
                                );
                                continue;
                            }
                            mapper.emit_error(worker_sink.as_ref(), &err);
                            mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, "failed");
                            continue;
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
                            mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, "cancelled");
                            continue;
                        }
                        let mut dispatch = Some(gate);
                        let mut saw_error = false;
                        let mut on_event = |event: &DevinEvent| match event {
                            DevinEvent::TextDelta { text, .. } => {
                                mapper.emit_text_delta(worker_sink.as_ref(), text);
                            }
                            DevinEvent::ReasoningDelta { text, .. } => {
                                mapper.emit_reasoning_delta(worker_sink.as_ref(), text);
                            }
                            DevinEvent::ToolCall(tc) => {
                                let status = match (tc.phase, tc.status.as_deref()) {
                                    (_, Some("completed")) => "success",
                                    (_, Some("failed" | "cancelled")) => "error",
                                    (
                                        DevinToolCallPhase::Started | DevinToolCallPhase::Updated,
                                        _,
                                    ) => "running",
                                };
                                let name = match tc.title.as_deref() {
                                    Some(title) => title,
                                    None if mapper.open_tools.contains_key(&tc.tool_call_id) => "",
                                    None => tc.kind.as_deref().unwrap_or(""),
                                };
                                mapper.emit_tool_call(
                                    worker_sink.as_ref(),
                                    &tc.tool_call_id,
                                    name,
                                    status,
                                    tc.raw_input.clone(),
                                    tc.content_text.as_ref().map(|t| json!(t)),
                                );
                            }
                            DevinEvent::Error(err) => {
                                saw_error = true;
                                mapper.emit_error(worker_sink.as_ref(), &err.message);
                            }
                            DevinEvent::SessionUpdate { kind, raw } if kind == "usage_update" => {
                                if let Some(event) = acp_usage::context(&worker_thread_id, raw) {
                                    worker_sink.on_runtime_event(event);
                                }
                            }
                            DevinEvent::TurnCompleted(_)
                            | DevinEvent::ServerRequest { .. }
                            | DevinEvent::SessionUpdate { .. }
                            | DevinEvent::Notification { .. } => {}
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
                                mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, state);
                            }
                            Err(err) => {
                                if !saw_error {
                                    mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                }
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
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
                    WorkerCommand::PipeReady => {}
                    WorkerCommand::HydrateGoal { .. } | WorkerCommand::Close => {
                        let _ = client.close_session(&worker_sid);
                        break;
                    }
                }
            }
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
        broker: PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink)),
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
        rollback_fn: None,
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

#[cfg(test)]
mod tests {
    use super::*;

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
