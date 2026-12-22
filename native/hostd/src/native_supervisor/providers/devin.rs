//! Devin sessions.

use super::*;

// ---------------------------------------------------------------------------
// DevinAcp lane
// ---------------------------------------------------------------------------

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
    let mut extra_env = BTreeMap::new();
    if servers.iter().any(|server| match server {
        McpServer::Http { url, .. } | McpServer::Sse { url, .. } => Url::parse(url)
            .ok()
            .and_then(|url| url.host_str().map(str::to_owned))
            .is_some_and(|host| {
                matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]" | "::1")
            }),
        McpServer::Stdio { .. } => false,
    }) {
        let current = config
            .env
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("no_proxy"))
            .map(|(_, value)| value.clone())
            .or_else(|| std::env::var("NO_PROXY").ok())
            .or_else(|| std::env::var("no_proxy").ok())
            .unwrap_or_default();
        let no_proxy = [current.as_str(), "127.0.0.1,localhost,::1"]
            .into_iter()
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>()
            .join(",");
        extra_env.insert("NO_PROXY".to_owned(), no_proxy);
    }
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("devin");
    let args = config
        .args_override
        .clone()
        .unwrap_or_else(|| vec!["acp".to_owned()]);
    let pipe = spawn_pipe_for_config(execd, "devin", command, args, config, extra_env)?;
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
    start_req.mcp_servers = servers
        .into_iter()
        .filter_map(|server| match server {
            McpServer::Stdio {
                name,
                command,
                args,
                env,
            } => Some(json!({"name":name, "command":command, "args":args, "env":env})),
            McpServer::Http { .. }
                if init
                    .raw
                    .pointer("/agentCapabilities/mcpCapabilities/http")
                    .and_then(Value::as_bool)
                    == Some(true) =>
            {
                Some(json!(server))
            }
            McpServer::Sse { .. }
                if init
                    .raw
                    .pointer("/agentCapabilities/mcpCapabilities/sse")
                    .and_then(Value::as_bool)
                    == Some(true) =>
            {
                Some(json!(server))
            }
            _ => None,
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

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_sid = session.session_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);
    let launch_policy = config.approval_mode.clone();

    let worker = thread::Builder::new()
        .name(format!("provider-devin-{}", config.thread_id))
        .spawn(move || {
            let mut exit_reason: Option<String> = None;
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt {
                        turn_id,
                        prompt,
                        turn_config,
                        ..
                    } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        if let Some(turn_config) = turn_config
                            && let Err(err) = configure_devin_session(
                                &mut client,
                                &worker_sid,
                                &mut devin_options,
                                Some(&acp_modes::Posture::of_turn(
                                    Some(&turn_config),
                                    launch_policy.as_deref(),
                                )),
                                turn_config["model"].as_str(),
                                turn_config["effort"].as_str(),
                            )
                        {
                            mapper.emit_error(worker_sink.as_ref(), &err);
                            mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, "failed");
                            continue;
                        }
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
                                let name =
                                    tc.title.as_deref().or(tc.kind.as_deref()).unwrap_or("tool");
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
                            DevinEvent::TurnCompleted(_)
                            | DevinEvent::ServerRequest { .. }
                            | DevinEvent::SessionUpdate { .. }
                            | DevinEvent::Notification { .. } => {}
                        };
                        match client.send_prompt(&worker_sid, &prompt, &mut on_event) {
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
        steer_fn: None,
        rollback_fn: None,
        create_anchor_fn: None,
        restore_anchor_fn: None,
        goal_fn: None,
        voice: None,
        active_turn_id: Mutex::new(None),
        cancel_requested: Arc::new(AtomicBool::new(false)),
        acp_dispatch: None,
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
