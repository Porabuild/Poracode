//! Claude stream-json sessions.

use super::*;

// ---------------------------------------------------------------------------
// ClaudeStreamJson lane (Decision 9 spike)
// ---------------------------------------------------------------------------

pub(super) struct HostClaudeHandler {
    pub(super) broker: Arc<PendingRequestBroker>,
}

impl ClaudeControlHandler for HostClaudeHandler {
    fn can_use_tool(&mut self, request: &ClaudePermissionRequest) -> ClaudePermissionDecision {
        let details = json!({
            "toolName": request.tool_name,
            "input": request.input,
            "blockedPath": request.blocked_path,
        });
        let options = json!([
            { "optionId": "allow", "label": "Allow" },
            { "optionId": "deny", "label": "Deny" },
        ]);
        let summary = format!("Allow {}?", request.tool_name);
        let resp = self
            .broker
            .ask("tool_call_approval", &summary, Some(details), Some(options));
        let Some(resp) = resp else {
            return ClaudePermissionDecision::deny("cancelled");
        };
        let allowed = resp
            .get("optionId")
            .and_then(Value::as_str)
            .is_some_and(|id| id == "allow" || id == "accept")
            || resp.get("behavior").and_then(Value::as_str) == Some("allow");
        if allowed {
            match resp.get("updatedInput").cloned() {
                Some(updated) => ClaudePermissionDecision::allow_with_input(updated),
                None => ClaudePermissionDecision::allow(),
            }
        } else {
            ClaudePermissionDecision::deny("denied by user")
        }
    }
}

pub(super) fn open_claude_stream_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("claude");
    let args = config.args_override.clone().unwrap_or_else(|| {
        let mut a: Vec<String> = CLAUDE_STREAM_PROTOCOL_ARGS
            .iter()
            .map(|s| (*s).to_owned())
            .collect();
        if let Some(model) = &config.model
            && !model.trim().is_empty()
        {
            a.push("--model".to_owned());
            a.push(model.clone());
        }
        if let Some(resume) = &config.resume_session_id
            && !resume.trim().is_empty()
        {
            a.push("--resume".to_owned());
            a.push(resume.clone());
        }
        a
    });

    let initial_mcp = super::super::claude_mcp::ClaudeMcpConfig::servers(
        &config.mcp_servers,
        &config.user_mcp_servers,
    )?;
    if initial_mcp
        .as_object()
        .is_some_and(|servers| !servers.is_empty())
        && args
            .iter()
            .any(|arg| arg == "--mcp-config" || arg.starts_with("--mcp-config="))
    {
        return Err("Claude MCP configuration was already supplied.".to_owned());
    }
    let pipe = spawn_pipe_for_config(
        execd,
        "claude-stream",
        command,
        args,
        config,
        BTreeMap::new(),
    )?;
    let (reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();

    let mut client = ClaudeStreamClient::new(reader, writer);
    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.emit_session_started(sink.as_ref());

    let broker = PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink));
    let mut handler = HostClaudeHandler {
        broker: Arc::clone(&broker),
    };

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let cancel_requested = Arc::new(AtomicBool::new(false));
    let session_id_slot: Arc<Mutex<Option<String>>> =
        Arc::new(Mutex::new(config.resume_session_id.clone()));

    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);
    let worker_cancel = Arc::clone(&cancel_requested);
    let worker_sid_slot = Arc::clone(&session_id_slot);

    let worker = thread::Builder::new()
        .name(format!("provider-claude-{}", config.thread_id))
        .spawn(move || {
            // Manage the whole set dynamically so removal never replays launch credentials.
            let mut exit_reason = None;
            let mut initial_mcp = Some(initial_mcp);
            let mut applied_mcp = json!({});
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt {
                        turn_id,
                        prompt,
                        claude_mcp,
                        ..
                    } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        if let Some(desired) = claude_mcp.or(initial_mcp.take()) {
                            if desired != applied_mcp {
                                let deadline = Instant::now() + Duration::from_secs(30);
                                client.reader_mut().deadline = Some(deadline);
                                struct DenyTools;
                                impl ClaudeControlHandler for DenyTools {}
                                let result = client.set_mcp_servers(
                                    &desired,
                                    deadline,
                                    &mut DenyTools,
                                    &mut |_| {},
                                );
                                client.reader_mut().deadline = None;
                                if !matches!(result, Ok(reply) if reply.failed.is_empty()) {
                                    let reason =
                                        "Claude MCP synchronization failed. Restart the session.";
                                    exit_reason = Some(reason);
                                    mapper.emit_error(worker_sink.as_ref(), reason);
                                    mapper.emit_turn_result(
                                        worker_sink.as_ref(),
                                        &turn_id,
                                        "failed",
                                    );
                                    break;
                                }
                                applied_mcp = desired;
                            }
                            if worker_cancel.load(Ordering::Acquire) {
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "interrupted",
                                );
                                continue;
                            }
                        }
                        let mut on_frame = |frame: &ClaudeStreamFrame| match frame {
                            ClaudeStreamFrame::System(sys) => {
                                if let Some(sid) = &sys.session_id {
                                    *lock_unpoisoned(&worker_sid_slot) = Some(sid.clone());
                                }
                            }
                            ClaudeStreamFrame::Assistant(asst) => {
                                if let Some(sid) = &asst.session_id {
                                    *lock_unpoisoned(&worker_sid_slot) = Some(sid.clone());
                                }
                                for block in &asst.blocks {
                                    match block {
                                        ClaudeContentBlock::Text { text } => {
                                            mapper.emit_text_delta(worker_sink.as_ref(), text);
                                        }
                                        ClaudeContentBlock::Thinking { thinking } => {
                                            mapper.emit_reasoning_delta(
                                                worker_sink.as_ref(),
                                                thinking,
                                            );
                                        }
                                        ClaudeContentBlock::ToolUse { id, name, input } => {
                                            mapper.emit_tool_call(
                                                worker_sink.as_ref(),
                                                id,
                                                name,
                                                "running",
                                                Some(input.clone()),
                                                None,
                                            );
                                        }
                                        ClaudeContentBlock::Other { .. } => {}
                                    }
                                }
                            }
                            ClaudeStreamFrame::Result(res) => {
                                if let Some(sid) = &res.session_id {
                                    *lock_unpoisoned(&worker_sid_slot) = Some(sid.clone());
                                }
                                if res.is_error
                                    && let Some(err_msg) = res.errors.first()
                                {
                                    mapper.emit_error(worker_sink.as_ref(), err_msg);
                                }
                            }
                            ClaudeStreamFrame::ControlRequest(_)
                            | ClaudeStreamFrame::ControlResponse(_)
                            | ClaudeStreamFrame::Other { .. } => {}
                        };
                        match client.run_turn(&prompt, &mut handler, &mut on_frame) {
                            Ok(res) => {
                                let state = if worker_cancel.load(Ordering::Acquire)
                                    || res.subtype == "interrupted"
                                {
                                    "interrupted"
                                } else if res.is_error {
                                    "failed"
                                } else {
                                    "completed"
                                };
                                mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, state);
                            }
                            Err(err) => {
                                exit_reason = Some("Claude stream terminated during the turn.");
                                mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                mapper.emit_turn_result(worker_sink.as_ref(), &turn_id, "failed");
                                break;
                            }
                        }
                    }
                    WorkerCommand::Rollback { reply, .. } => {
                        let _ = reply.send(Err(
                            "Claude stream rollback is unsupported; use the sidecar session."
                                .to_owned(),
                        ));
                    }
                    WorkerCommand::PipeReady => {}
                    WorkerCommand::HydrateGoal { .. } | WorkerCommand::Close => break,
                }
            }
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                exit_reason,
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn Claude stream worker thread: {err}")
        })?;

    Ok(Arc::new(StdioSessionHandle {
        codex_turns: None,
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id: session_id_slot,
        lane: RuntimeLane::ClaudeStreamJson,
        tx: Mutex::new(Some(tx)),
        worker: Mutex::new(Some(worker)),
        broker,
        pipe_writer: writer_for_handle,
        cancel_fn: Box::new(|writer, _, _| {
            let line = json!({
                "type": "control_request",
                "request_id": format!("req-int-{}", Uuid::new_v4()),
                "request": { "subtype": "interrupt" }
            })
            .to_string();
            writer.write_line(&line)
        }),
        steer_fn: None,
        steer_keeps_message: false,
        rollback_fn: None,
        create_anchor_fn: None,
        restore_anchor_fn: None,
        goal_fn: None,
        voice: None,
        active_turn_id: Mutex::new(None),
        cancel_requested,
        acp_dispatch: None,
        acp_terminals: None,
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook: None,
    }))
}
