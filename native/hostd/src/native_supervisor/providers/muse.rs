//! Muse sessions.

use super::muse_commands::{MuseCommandContext, MusePrompt, MuseSession, muse_command};
use super::muse_items::MuseItems;
use super::muse_requests::MuseRequests;
use super::muse_subagent_log::{LogDiscovery, ToolImages};
use super::muse_subagent_monitor::{ChildReader, OpenViewHost};
use super::muse_subagents::{Limits, MuseSubagents};
use super::*;
use poracode_supervisor::muse_client::record_sent_command;

// ---------------------------------------------------------------------------
// MuseMsp lane
// ---------------------------------------------------------------------------

pub(super) fn remember_muse_completion(completed: &mut VecDeque<String>, turn_id: &str) {
    if completed.len() == 256 {
        completed.pop_front();
    }
    if !completed.iter().any(|id| id == turn_id) {
        completed.push_back(turn_id.to_owned());
    }
}

pub(super) fn muse_turn_state(status: &MuseTurnStatus) -> &'static str {
    match status {
        MuseTurnStatus::Completed => "completed",
        MuseTurnStatus::Cancelled => "cancelled",
        MuseTurnStatus::Failed | MuseTurnStatus::Unknown(_) => "failed",
    }
}

/// Shows why a turn failed.
pub(super) fn report_failed_turn(
    turn: &poracode_supervisor::muse_client::MuseTurnCompletion,
    mapper: &CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) {
    if muse_turn_state(&turn.status) == "failed"
        && let Some(error) = &turn.error
    {
        mapper.emit_error(sink, &error.message);
    }
}

/// The approval policy that a mode set outside this session stands for.
fn muse_policy_for_mode(mode: &str, current: Option<&str>) -> Option<String> {
    // Read-only is a permission profile, which no mode change lifts.
    if current == Some(READ_ONLY) {
        return None;
    }
    let policy = match mode {
        "promptUnmatched" => "untrusted",
        "onRequest" | "denyUnmatched" => "on-request",
        "allowAll" => current
            .filter(|policy| matches!(*policy, "yolo" | "bypassPermissions"))
            .unwrap_or("never"),
        _ => return None,
    };
    Some(policy.to_owned())
}

pub(super) fn muse_goal_request(
    session_id: &str,
    action: &str,
    objective: Option<&str>,
) -> Result<(&'static str, Value), String> {
    let method = match action {
        "edit" if objective.is_some_and(|s| !s.trim().is_empty()) => "goal/edit",
        "pause" => "goal/pause",
        "resume" => "goal/resume",
        "clear" => "goal/clear",
        _ => return Err("Unsupported Muse goal control.".to_owned()),
    };
    let mut params = json!({
        "commandId": poracode_supervisor::muse_client::mint_command_id(),
        "sessionId": session_id,
    });
    if action == "edit" {
        params["objective"] = json!(objective);
    }
    Ok((method, params))
}

pub(super) fn muse_user_mcp_config(
    servers: &[UserMcpServer],
    builtins: &[McpServer],
) -> Result<Option<Value>, String> {
    let mut result = serde_json::Map::new();
    for server in builtins {
        let (name, url, token) = builtin_mcp_http(server)?;
        if result
            .insert(
                name.to_owned(),
                json!({
                    "transport":"streamableHttp", "url":url, "mode":"optional",
                    "headers": { "Authorization": format!("Bearer {token}") }
                }),
            )
            .is_some()
        {
            return Err("Conflicting Muse MCP server names.".to_owned());
        }
    }
    for server in servers {
        if matches!(&server.transport, UserMcpTransport::Sse { .. }) {
            continue;
        }
        if !server.disabled_tools.is_empty() {
            return Err(
                "Muse cannot enforce MCP tool restrictions without a filtering proxy.".to_owned(),
            );
        }
        let name = server.settings_name();
        let config = match &server.transport {
            UserMcpTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                if cwd.is_some() {
                    return Err(
                        "Muse cannot apply an MCP stdio working directory without a proxy."
                            .to_owned(),
                    );
                }
                let mut value = json!({"transport":"stdio","command":command,"mode":"optional"});
                if !args.is_empty() {
                    value["args"] = json!(args);
                }
                if !env.is_empty() {
                    value["env"] = json!(env);
                }
                value
            }
            UserMcpTransport::Http { url, headers } => {
                let mut value = json!({"transport":"streamableHttp","url":url,"mode":"optional"});
                if !headers.is_empty() {
                    value["headers"] = json!(headers);
                }
                value
            }
            UserMcpTransport::Sse { .. } => continue,
        };
        if result.insert(name, config).is_some() {
            return Err("Conflicting Muse MCP server names.".to_owned());
        }
    }
    Ok((!result.is_empty()).then_some(Value::Object(result)))
}

/// One tool schema nested past ten levels, or with a pattern Muse cannot
/// compile, fails every request of its sub-agents.
const MCP_SCHEMA_DEPTH: usize = 9;

/// Every server of the session, built-in ones included, behind the schema relay.
pub(super) fn muse_portable_servers(
    users: &[UserMcpServer],
    builtins: &[McpServer],
    relay_path: &str,
) -> Vec<UserMcpServer> {
    let mut servers: Vec<_> = builtins
        .iter()
        .map(UserMcpServer::from_builtin)
        .chain(users.iter().cloned())
        .collect();
    if let Some(limit) = super::super::detection_usage::find_detection_spec("muse")
        .and_then(|spec| spec.app_controls_timeout_ms)
    {
        for server in servers
            .iter_mut()
            .take(builtins.len())
            .filter(|s| s.name == "poracode")
        {
            server.timeout_ms = server.timeout_ms.min(limit);
        }
    }
    for server in &mut servers {
        super::super::user_mcp::wrap_schema_limits(server, relay_path, MCP_SCHEMA_DEPTH);
    }
    servers
}

fn muse_session_mcp(config: &ProviderSessionConfig) -> Result<Option<Value>, String> {
    let users = &config.user_mcp_servers;
    let builtins = &config.mcp_servers;
    // Inside WSL the servers arrive as launch files this relay cannot wrap.
    if config.wsl.is_some() || (users.is_empty() && builtins.is_empty()) {
        return muse_user_mcp_config(users, builtins);
    }
    let relay = super::super::mcp::launch_relay_path()?;
    muse_user_mcp_config(&muse_portable_servers(users, builtins, &relay), &[])
}

pub(super) fn muse_session_env(mode: MuseMode) -> BTreeMap<String, String> {
    BTreeMap::from([(
        MUSE_CONTRIBUTOR_MODE_ENV.to_owned(),
        mode.env_value().to_owned(),
    )])
}

pub(super) fn muse_interrupt_frame(session_id: &str, turn_id: Option<&str>) -> Value {
    let mut params = json!({
        "commandId": poracode_supervisor::muse_client::mint_command_id(),
        "sessionId": session_id,
        "retract": false
    });
    if let Some(turn_id) = turn_id {
        params["turnId"] = json!(turn_id);
    }
    json!({
        "jsonrpc": "2.0",
        "id": format!("poracode-interrupt-{}", Uuid::new_v4()),
        "method": "turn/interrupt",
        "params": params
    })
}

const READ_ONLY: &str = "read-only";

pub(super) fn muse_approval_mode(policy: Option<&str>) -> MuseApprovalMode {
    match policy {
        Some(READ_ONLY | "untrusted" | "promptUnmatched") => MuseApprovalMode::PromptUnmatched,
        Some("never" | "yolo" | "bypassPermissions" | "allowAll") => MuseApprovalMode::AllowAll,
        _ => MuseApprovalMode::OnRequest,
    }
}

/// Muse connects to no MCP server of a session, and says nothing about it,
/// unless the workspace is trusted.
pub(super) fn muse_serve_args(policy: Option<&str>) -> Vec<String> {
    let mut args = vec!["serve".to_owned(), "--trust-workspace".to_owned()];
    if matches!(policy, Some("yolo" | "bypassPermissions")) {
        args.push("--disable-sandbox".to_owned());
    }
    args
}

/// The approval mode to switch to, if the policy changed. Muse fixes the
/// read-only profile when a session opens.
pub(super) fn muse_approval_change(
    current: Option<&str>,
    next: Option<&str>,
) -> Result<Option<MuseApprovalMode>, String> {
    if next.is_none() || next == current {
        return Ok(None);
    }
    if (next == Some(READ_ONLY)) != (current == Some(READ_ONLY)) {
        return Err(
            "Muse read-only permissions are fixed when the session launches. Start a new thread to change them."
                .to_owned(),
        );
    }
    Ok(Some(muse_approval_mode(next)))
}

const CONSENT_REVOKED: &str = "Muse model training was turned off, so this message was not sent to the process running in contributor mode. Send it again to continue in Standard mode.";

fn refuse_muse_turn(mapper: &mut CanonicalTurnMapper, sink: &dyn ProviderEventSink, turn_id: &str) {
    mapper.emit_error(sink, CONSENT_REVOKED);
    mapper.emit_turn_completed(sink, turn_id, "failed");
}

/// Whether the user currently allows Muse model training.
fn muse_consent(config: &ProviderSessionConfig) -> impl Fn() -> bool + Send + Sync + use<> {
    let live = config.live_agent_settings.clone();
    let launched = config.extra["agentSettings"]["allowModelTraining"] == true;
    move || {
        live.as_ref()
            .map_or(launched, |read| read()["allowModelTraining"] == true)
    }
}

/// Contributor mode is fixed for the life of a `muse serve`, so a turn whose
/// model and consent call for the other mode needs a new process.
fn muse_outdated(mode: MuseMode) -> relaunch::Outdated {
    Arc::new(move |launched, turn| {
        let model = turn
            .and_then(|turn| turn["model"].as_str())
            .filter(|model| !model.is_empty());
        let wanted = MuseMode::for_model(
            model.or(launched.model.as_deref()).unwrap_or_default(),
            muse_consent(launched)(),
        );
        (wanted != mode).then(|| {
            let mut next = launched.clone();
            if let Some(model) = model {
                next.model = Some(model.to_owned());
            }
            next
        })
    })
}

/// Why a session could not start. `muse serve` states a remedy in its exit
/// code when it quits instead of answering.
fn muse_start_error(exit: Option<i32>, error: &impl std::fmt::Display) -> String {
    let why = match exit {
        None | Some(0) => return error.to_string(),
        Some(1) => "It stopped on an internal error.",
        Some(2) => "It rejected its launch arguments. Update Muse.",
        Some(3) => {
            "It could not load its configuration or credentials. Check the Muse sign-in and settings."
        }
        Some(4) => "Another Muse process holds this session.",
        Some(5) => "This Muse version cannot serve chats. Update Muse.",
        Some(code) => return format!("Muse exited unexpectedly (code {code})."),
    };
    format!("Muse exited before the session started. {why}")
}

pub(super) fn open_muse_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let typed = MusePrompt::default();
    let process = open_muse_process(execd, config, Arc::clone(&sink), Arc::clone(&typed))?;
    let execd = Arc::clone(execd);
    let relaunched = Arc::clone(&typed);
    let process = relaunch::Relaunching::new(
        process,
        config.clone(),
        Box::new(move |config| {
            open_muse_process(&execd, config, Arc::clone(&sink), Arc::clone(&relaunched))
        }),
    );
    Ok(Arc::new(MuseSession { process, typed }))
}

fn open_muse_process(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
    typed: MusePrompt,
) -> Result<relaunch::Launched, String> {
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("muse");
    let args = config
        .args_override
        .clone()
        .unwrap_or_else(|| muse_serve_args(config.approval_mode.as_deref()));
    // Only the consent setting opts a thread in, never an inherited variable.
    let consent = muse_consent(config);
    let mode = MuseMode::for_model(config.model.as_deref().unwrap_or_default(), consent());
    let extra_env = muse_session_env(mode);

    let pipe = spawn_pipe_for_config(execd, "muse", command, args, config, extra_env)?;
    let (reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();

    let mut client = MuseClient::new(reader, writer, mode);
    let request_timeout = Duration::from_secs(30);
    client.reader_mut().deadline = Some(Instant::now() + request_timeout);
    let request_mcp = !config.mcp_servers.is_empty()
        || config
            .user_mcp_servers
            .iter()
            .any(|server| !matches!(&server.transport, UserMcpTransport::Sse { .. }));
    let requested = if request_mcp {
        &["sessionMcp"][..]
    } else {
        &[][..]
    };
    let read_only = config.approval_mode.as_deref() == Some(READ_ONLY);
    let initialized = client
        .initialize_with_capabilities(
            &config.client_name,
            &config.client_version,
            requested,
            read_only,
        )
        .map_err(|err| {
            // Read before closing, which would end a running host itself.
            let exit = writer_for_handle.exit_code();
            let _ = writer_for_handle.close();
            muse_start_error(exit, &err)
        })?;
    let takes_mcp = initialized
        .granted_capabilities
        .iter()
        .any(|cap| cap == "sessionMcp");
    let mcp_servers = if takes_mcp {
        muse_session_mcp(config).inspect_err(|_| {
            let _ = writer_for_handle.close();
        })?
    } else {
        None
    };

    let permission_profile = if read_only {
        let profile = client
            .read_only_profile()
            .map_err(|error| error.to_string())
            .and_then(|profile| {
                profile.ok_or_else(|| {
                    "This Muse version has no read-only permission profile. Update Muse or choose another permission mode."
                        .to_owned()
                })
            })
            .inspect_err(|_| {
                let _ = writer_for_handle.close();
            })?;
        Some(profile)
    } else {
        None
    };
    let approval = muse_approval_mode(config.approval_mode.as_deref());

    let session = if let Some(resume_id) = &config.resume_session_id {
        let mut req = MuseResumeSession::new(resume_id);
        client.reader_mut().deadline = Some(Instant::now() + request_timeout);
        req.mcp_servers = mcp_servers;
        req.permission_profile = permission_profile;
        if let Some(m) = &config.model {
            req = req.with_model(m);
        }
        // A resumed session keeps the model and approval mode that it was
        // saved with.
        client.resume_session(&req).and_then(|session| {
            if let Some(model) = &config.model {
                client.set_model(&session.session_id, model)?;
            }
            client.set_approval_mode(&session.session_id, approval)?;
            Ok(session)
        })
    } else {
        let model = config.model.as_deref().unwrap_or("default");
        let mut req = MuseStartSession::new(&config.cwd, model).with_approval_mode(approval);
        client.reader_mut().deadline = Some(Instant::now() + Duration::from_secs(10));
        req.provider_id = client.resolve_provider_id(model);
        client.reader_mut().deadline = Some(Instant::now() + request_timeout);
        req.mcp_servers = mcp_servers;
        req.permission_profile = permission_profile;
        client.start_session(&req)
    }
    .map_err(|err| {
        let exit = writer_for_handle.exit_code();
        let _ = writer_for_handle.close();
        muse_start_error(exit, &err)
    })?;

    client.reader_mut().deadline = None;
    let muse_session_id = session.session_id.clone();
    sink.on_session_ref(&muse_session_id);
    let muse_oob_waiters = client.oob_waiters();
    let sent_commands = client.sent_commands();
    let active_muse_turn_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    let broker = PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink));
    let children = MuseSubagents::new(
        &config.thread_id,
        Arc::clone(&sink),
        LogDiscovery::new(muse_log_path(config, session.path.as_deref())),
        Limits::default(),
    );
    let images = ToolImages::start(
        muse_log_path(config, session.path.as_deref()),
        &muse_session_id,
        &config.thread_id,
        Arc::clone(&sink),
    );
    let mut view = MuseView {
        items: MuseItems::new(Arc::clone(&sent_commands), images),
        requests: MuseRequests::new(
            Arc::clone(&broker),
            writer_for_handle.clone(),
            Arc::clone(&muse_oob_waiters),
            &muse_session_id,
            &config.thread_id,
            Arc::clone(&sink),
            config.approval_mode.clone(),
        ),
        usage: MuseUsage {
            scope: usage::Cumulative::new(&muse_session_id, config.resume_session_id.is_none()),
            unsplit_cache: false,
        },
        subagents: Arc::clone(&children),
    };
    mapper.emit_session_started(sink.as_ref());
    if request_mcp && !takes_mcp {
        let names: Vec<&str> = config
            .mcp_servers
            .iter()
            .map(|server| match server {
                McpServer::Stdio { name, .. }
                | McpServer::Http { name, .. }
                | McpServer::Sse { name, .. } => name.as_str(),
            })
            .chain(
                config
                    .user_mcp_servers
                    .iter()
                    .map(|server| server.name.as_str()),
            )
            .collect();
        mcp_delivery::warn_unsupported(sink.as_ref(), &config.thread_id, "Muse", &names);
    }
    if config.resume_session_id.is_some() && !session.history_items.is_empty() {
        children.read_log();
        view.items.restore(
            &session.history_items,
            &mut mapper,
            sink.as_ref(),
            &children,
        );
    }
    children
        .start(ChildReader::new(
            writer_for_handle.clone(),
            Arc::clone(&muse_oob_waiters),
            muse_view_host(execd, config, command),
        ))
        .inspect_err(|_| {
            let _ = writer_for_handle.close();
        })?;
    let stopped_children = Arc::clone(&children);
    if let Some(goal) = &session.goal {
        map_muse_goal(&json!({"goal": goal}), &mut mapper, sink.as_ref());
    }
    if let Some(todos) = &session.todo_list {
        view.items.todos(todos, &mapper, sink.as_ref());
    }

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let cancel_requested = Arc::new(AtomicBool::new(false));
    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_sid = muse_session_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);
    let worker_cancel = Arc::clone(&cancel_requested);
    let worker_muse_turn = Arc::clone(&active_muse_turn_id);
    let withdrawn = Arc::new(AtomicBool::new(false));
    let worker_withdrawn = Arc::clone(&withdrawn);
    let worker_writer = writer_for_handle.clone();
    let consent = Arc::new(consent);
    let worker_consent = Arc::clone(&consent);
    let effort = Arc::new(Mutex::new(config.reasoning_effort.clone()));
    let worker_effort = Arc::clone(&effort);
    let goal_tracking = Arc::new(AtomicBool::new(false));
    let worker_goal_tracking = Arc::clone(&goal_tracking);
    let pipe_core = Arc::clone(&writer_for_handle.core);
    let pipe_tx = tx.clone();
    let pipe_pending = install_pipe_wake(&pipe_core, tx.clone());
    if pipe_has_data(&pipe_core) || client.has_buffered_input() {
        wake_pipe_worker(&tx, &pipe_pending);
    }

    let worker = thread::Builder::new()
        .name(format!("provider-muse-{}", config.thread_id))
        .spawn(move || {
            let mut completed_turns = VecDeque::new();
            // A contributor process takes no turn once consent is off.
            let revoked = || mode.is_contributor() && !worker_consent();
            let mut withdraw = false;
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt {
                        turn_id,
                        prompt,
                        turn_config,
                        ..
                    } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        // Consent went off after the session chose this process.
                        if revoked() {
                            refuse_muse_turn(&mut mapper, worker_sink.as_ref(), &turn_id);
                            withdraw = true;
                            break;
                        }
                        children.resumed();
                        if let Some(turn_config) = turn_config {
                            let model = turn_config["model"].as_str().filter(|v| !v.is_empty());
                            let next = turn_config["approvalPolicy"].as_str();
                            // The mode is fixed for the life of the process.
                            let applied = model
                                .map_or(Ok(()), |model| {
                                    if MuseMode::for_model(model, worker_consent()) != mode {
                                        return Err("Muse contributor mode changed for this model. Restart the thread to apply it.".to_owned());
                                    }
                                    client
                                        .set_model(&worker_sid, model)
                                        .map_err(|err| err.to_string())
                                })
                                .and_then(|()| {
                                    muse_approval_change(view.requests.policy().as_deref(), next)
                                })
                                .and_then(|mode| {
                                    let Some(mode) = mode else { return Ok(()) };
                                    client
                                        .set_approval_mode(&worker_sid, mode)
                                        .map_err(|err| err.to_string())?;
                                    view.requests.set_policy(next.map(str::to_owned));
                                    Ok(())
                                });
                            if let Err(err) = applied {
                                mapper.emit_error(worker_sink.as_ref(), &err);
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                continue;
                            }
                            *lock_unpoisoned(&worker_effort) =
                                turn_config["effort"].as_str().map(str::to_owned);
                        }
                        if let Some(command) = muse_command(&prompt) {
                            worker_goal_tracking.store(true, Ordering::Release);
                            let mut context = MuseCommandContext {
                                client: &mut client,
                                session_id: &worker_sid,
                                mapper: &mut mapper,
                                sink: worker_sink.as_ref(),
                                view: &mut view,
                                cancel: &worker_cancel,
                                muse_turn: &worker_muse_turn,
                            };
                            let outcome = context.run(command);
                            if let Some(woken) = lock_unpoisoned(&worker_muse_turn).take() {
                                remember_muse_completion(&mut completed_turns, &woken);
                            }
                            match outcome {
                                Ok(state) => {
                                    mapper.emit_turn_completed(
                                        worker_sink.as_ref(),
                                        &turn_id,
                                        state,
                                    );
                                }
                                Err(err) => {
                                    mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                    mapper.emit_turn_completed(
                                        worker_sink.as_ref(),
                                        &turn_id,
                                        "failed",
                                    );
                                    break;
                                }
                            }
                        } else {
                            let mut on_event = |event: &MuseEvent| {
                                if let MuseEvent::TurnStarted { turn_id: m_tid, .. } = event {
                                    *lock_unpoisoned(&worker_muse_turn) = Some(m_tid.clone());
                                }
                                map_muse_event(event, &mut mapper, worker_sink.as_ref(), &mut view);
                            };
                            let turn_effort = lock_unpoisoned(&worker_effort).clone();
                            let display = lock_unpoisoned(&typed)
                                .take_if(|(id, _)| *id == turn_id)
                                .map(|(_, text)| text);
                            match client.send_prompt_with_effort(
                                &worker_sid,
                                &prompt,
                                display.as_deref().unwrap_or(&prompt),
                                turn_effort.as_deref(),
                                &mut on_event,
                            ) {
                                Ok(completion) => {
                                    if worker_goal_tracking.load(Ordering::Acquire) {
                                        remember_muse_completion(
                                            &mut completed_turns,
                                            &completion.turn_id,
                                        );
                                    }
                                    *lock_unpoisoned(&worker_muse_turn) = None;
                                    report_failed_turn(
                                        &completion,
                                        &mapper,
                                        worker_sink.as_ref(),
                                    );
                                    let state = muse_turn_state(&completion.status);
                                    mapper.emit_turn_completed(
                                        worker_sink.as_ref(),
                                        &turn_id,
                                        state,
                                    );
                                }
                                Err(MuseClientError::InvalidMessage(_))
                                    if worker_cancel.load(Ordering::Acquire) =>
                                {
                                    let mut settled = "cancelled";
                                    while let Ok(Some(ev)) = client.next_event() {
                                        map_muse_event(
                                            &ev,
                                            &mut mapper,
                                            worker_sink.as_ref(),
                                            &mut view,
                                        );
                                        if let MuseEvent::TurnCompleted(comp) = ev {
                                            if worker_goal_tracking.load(Ordering::Acquire) {
                                                remember_muse_completion(
                                                    &mut completed_turns,
                                                    &comp.turn_id,
                                                );
                                            }
                                            report_failed_turn(
                                                &comp,
                                                &mapper,
                                                worker_sink.as_ref(),
                                            );
                                            settled = muse_turn_state(&comp.status);
                                            break;
                                        }
                                    }
                                    *lock_unpoisoned(&worker_muse_turn) = None;
                                    mapper.emit_turn_completed(
                                        worker_sink.as_ref(),
                                        &turn_id,
                                        settled,
                                    );
                                }
                                Err(err) => {
                                    *lock_unpoisoned(&worker_muse_turn) = None;
                                    mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                    mapper.emit_turn_completed(
                                        worker_sink.as_ref(),
                                        &turn_id,
                                        "failed",
                                    );
                                    break;
                                }
                            }
                        }
                    }
                    WorkerCommand::Rollback { reply, .. } => {
                        let _ = reply.send(Err("Muse rollback is unsupported.".to_owned()));
                    }
                    WorkerCommand::HydrateGoal { .. } => {}
                    WorkerCommand::PipeReady => {
                        pipe_pending.store(false, Ordering::Release);
                        if !client.has_buffered_input() && !pipe_has_data(&pipe_core) {
                            continue;
                        }
                        // Muse can start a turn itself, such as a goal's next one.
                        if revoked() {
                            withdraw = true;
                            break;
                        }
                        let mut started = None;
                        let mut completed = None;
                        let mut on_event = |event: &MuseEvent| match event {
                            MuseEvent::TurnStarted { turn_id, .. } => {
                                mapper.emit_turn_started(worker_sink.as_ref(), turn_id);
                                *lock_unpoisoned(&worker_muse_turn) = Some(turn_id.clone());
                                started = Some(turn_id.clone());
                            }
                            MuseEvent::TurnCompleted(turn) => {
                                report_failed_turn(turn, &mapper, worker_sink.as_ref());
                                let status = muse_turn_state(&turn.status);
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn.turn_id,
                                    status,
                                );
                                completed = Some(turn.turn_id.clone());
                                if worker_goal_tracking.load(Ordering::Acquire) {
                                    remember_muse_completion(&mut completed_turns, &turn.turn_id);
                                }
                                *lock_unpoisoned(&worker_muse_turn) = None;
                            }
                            _ => {
                                map_muse_event(event, &mut mapper, worker_sink.as_ref(), &mut view)
                            }
                        };
                        let result = client.pump_event_batch(&worker_sid, &mut on_event);
                        let value = match result {
                            Ok(value) => value,
                            Err(err) => {
                                mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                break;
                            }
                        };
                        if let Some(turn_id) = value
                            .as_ref()
                            .and_then(|v| v.get("turnId"))
                            .and_then(Value::as_str)
                            && !turn_id.is_empty()
                            && !completed_turns.iter().any(|id| id == turn_id)
                            && completed.as_deref() != Some(turn_id)
                        {
                            if started.as_deref() != Some(turn_id)
                                && lock_unpoisoned(&worker_muse_turn).as_deref() != Some(turn_id)
                            {
                                mapper.emit_turn_started(worker_sink.as_ref(), turn_id);
                            }
                            *lock_unpoisoned(&worker_muse_turn) = Some(turn_id.to_owned());
                            loop {
                                match client.next_event() {
                                    Ok(Some(MuseEvent::TurnCompleted(turn)))
                                        if turn.turn_id == turn_id =>
                                    {
                                        report_failed_turn(&turn, &mapper, worker_sink.as_ref());
                                        let status = muse_turn_state(&turn.status);
                                        mapper.emit_turn_completed(
                                            worker_sink.as_ref(),
                                            turn_id,
                                            status,
                                        );
                                        remember_muse_completion(&mut completed_turns, turn_id);
                                        break;
                                    }
                                    Ok(Some(event)) => map_muse_event(
                                        &event,
                                        &mut mapper,
                                        worker_sink.as_ref(),
                                        &mut view,
                                    ),
                                    Ok(None) => {
                                        mapper.emit_turn_completed(
                                            worker_sink.as_ref(),
                                            turn_id,
                                            "failed",
                                        );
                                        break;
                                    }
                                    Err(err) => {
                                        mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                        mapper.emit_turn_completed(
                                            worker_sink.as_ref(),
                                            turn_id,
                                            "failed",
                                        );
                                        break;
                                    }
                                }
                            }
                            *lock_unpoisoned(&worker_muse_turn) = None;
                        }
                        if client.has_buffered_input() || pipe_has_data(&pipe_core) {
                            wake_pipe_worker(&pipe_tx, &pipe_pending);
                        }
                    }
                    WorkerCommand::Close => break,
                }
                // Turned off during the turn: stop before Muse continues on its own.
                if revoked() {
                    withdraw = true;
                    break;
                }
                if client.has_buffered_input() || pipe_has_data(&pipe_core) {
                    wake_pipe_worker(&pipe_tx, &pipe_pending);
                }
            }
            view.requests.cancel();
            children.close();
            view.items.release_background(&mut mapper);
            mapper.close_open_items(worker_sink.as_ref(), true);
            if withdraw {
                // Not an exit of the session: the next turn starts a new process.
                worker_exited.store(true, Ordering::Release);
                worker_withdrawn.store(true, Ordering::Release);
                let _ = worker_writer.close();
                // A turn queued before this was decided still has to end.
                while let Ok(cmd) = rx.recv() {
                    match cmd {
                        WorkerCommand::Prompt { turn_id, .. } => {
                            mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                            refuse_muse_turn(&mut mapper, worker_sink.as_ref(), &turn_id);
                        }
                        WorkerCommand::Close => break,
                        _ => {}
                    }
                }
            }
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                None,
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn Muse worker thread: {err}")
        })?;

    let goal_writer = writer_for_handle.clone();
    let goal_session_id = muse_session_id.clone();
    let goal_waiters = Arc::clone(&muse_oob_waiters);
    let goal_commands = Arc::clone(&sent_commands);
    let goal_fn: GoalSessionFn = Box::new(move |action, objective| {
        if mode.is_contributor() && !consent() {
            return Err(CONSENT_REVOKED.to_owned());
        }
        let (method, params) = muse_goal_request(&goal_session_id, action, objective)?;
        if let Some(command) = params["commandId"].as_str() {
            record_sent_command(&goal_commands, command);
        }
        goal_tracking.store(true, Ordering::Release);
        let request_id = format!("poracode-goal-{}", Uuid::new_v4());
        let (reply_tx, reply_rx) = mpsc::channel();
        lock_unpoisoned(&goal_waiters).insert(request_id.clone(), reply_tx);
        let line =
            json!({ "jsonrpc": "2.0", "id": request_id, "method": method, "params": params })
                .to_string();
        if let Err(err) = goal_writer.write_line(&line) {
            lock_unpoisoned(&goal_waiters).remove(&request_id);
            return Err(err);
        }
        match reply_rx.recv_timeout(Duration::from_secs(15)) {
            Ok(result) => result.map(|_| ()),
            Err(_) => {
                lock_unpoisoned(&goal_waiters).remove(&request_id);
                let _ = goal_writer.close();
                Err("Muse goal request timed out or session disconnected".to_owned())
            }
        }
    });

    let steer_muse_turn = Arc::clone(&active_muse_turn_id);
    let muse_steer_effort = effort;
    let steer_fn: SteerSessionFn = Box::new(move |writer, session_id, _, prompt, _, _| {
        let Some(sid) = session_id else {
            return Err("no active Muse session id".to_owned());
        };
        let expected_turn_id = lock_unpoisoned(&steer_muse_turn)
            .clone()
            .ok_or_else(|| "Muse has no active turn to steer".to_owned())?;
        let steer_id = format!("poracode-steer-{}", Uuid::new_v4());
        let command_id = poracode_supervisor::muse_client::mint_command_id();
        record_sent_command(&sent_commands, &command_id);
        let mut params = json!({
            "commandId": command_id,
            "sessionId": sid,
            "expectedTurnId": expected_turn_id,
            "input": [{ "type": "text", "text": prompt }],
        });
        if let Some(eff) = &*lock_unpoisoned(&muse_steer_effort) {
            params["reasoningEffort"] = json!(eff);
        }
        let line = json!({
            "jsonrpc": "2.0",
            "id": steer_id,
            "method": "turn/steer",
            "params": params,
        })
        .to_string();
        send_oob_steer_line(writer, &muse_oob_waiters, &steer_id, &line)
    });

    let interrupt_muse_turn = Arc::clone(&active_muse_turn_id);
    let session = Arc::new(StdioSessionHandle {
        codex_turns: None,
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id: Arc::new(Mutex::new(Some(muse_session_id))),
        lane: RuntimeLane::MuseMsp,
        tx: Mutex::new(Some(tx)),
        worker: Mutex::new(Some(worker)),
        broker,
        pipe_writer: writer_for_handle,
        cancel_fn: Box::new(move |writer, session_id, _| {
            let Some(sid) = session_id else {
                return Err("no active Muse session id".to_owned());
            };
            let turn = lock_unpoisoned(&interrupt_muse_turn).clone();
            stopped_children.stopped();
            let line = muse_interrupt_frame(sid, turn.as_deref()).to_string();
            writer.write_line(&line)
        }),
        steer_fn: Some(steer_fn),
        steer_keeps_message: false,
        rollback_fn: None,
        create_anchor_fn: None,
        restore_anchor_fn: None,
        goal_fn: Some(goal_fn),
        voice: None,
        active_turn_id: Mutex::new(None),
        cancel_requested,
        acp_dispatch: None,
        acp_terminals: None,
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook: None,
    });
    Ok(relaunch::Launched {
        session,
        outdated: muse_outdated(mode),
        withdrawn,
    })
}

pub(super) fn map_muse_goal(
    params: &Value,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) {
    let Some(goal) = params.get("goal") else {
        return;
    };
    let (item_id, started, payload) = if goal.is_null() {
        let Some(old) = mapper.goal.take() else {
            return;
        };
        (
            old.item_id,
            false,
            json!({"action":"cleared", "objective":old.objective.unwrap_or_default(), "status":"cancelled", "availableActions":[]}),
        )
    } else {
        if !goal.is_object() {
            return;
        }
        let objective = goal
            .get("objective")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        if objective.is_some_and(|s| s.chars().count() > 4000) {
            return;
        }
        let created_at = goal.get("createdAt").and_then(Value::as_f64);
        let started = mapper.goal.as_ref().is_none_or(|old| {
            created_at
                .zip(old.created_at)
                .is_some_and(|(new, old)| new != old)
        });
        if started {
            mapper.goal = Some(CodexGoalIdentity {
                item_id: format!("goal-{}", Uuid::new_v4()),
                created_at,
                objective: objective.map(str::to_owned),
            });
        } else if let Some(old) = &mut mapper.goal {
            if created_at.is_some() {
                old.created_at = created_at;
            }
            if let Some(objective) = objective {
                old.objective = Some(objective.to_owned());
            }
        }
        let Some(identity) = &mapper.goal else { return };
        let status = goal
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("active")
            .to_ascii_lowercase();
        let (status, actions) = match status.as_str() {
            "paused" | "parked" | "blocked" | "waiting" => {
                ("paused", json!(["edit", "resume", "clear"]))
            }
            "budget_limited" | "budgetlimited" | "usagelimited" | "usage_limited" => {
                ("budget_limited", json!(["edit", "resume", "clear"]))
            }
            "completed" | "complete" | "done" | "finished" | "success" => ("complete", json!([])),
            "failed" | "error" => ("failed", json!([])),
            "cancelled" | "canceled" | "cleared" => ("cancelled", json!([])),
            _ => ("active", json!(["edit", "pause", "clear"])),
        };
        let mut payload = json!({"action":if started { "set" } else { "updated" }, "status":status, "availableActions":actions});
        if let Some(objective) = &identity.objective {
            payload["objective"] = json!(objective);
        }
        for (source, dest) in [("iteration", "iterations"), ("updatedAt", "updatedAt")] {
            if let Some(value) = goal.get(source).filter(|v| v.is_number()) {
                payload[dest] = value.clone();
            }
        }
        if let Some(work) = goal.get("currentWork").and_then(Value::as_str) {
            payload["lastReason"] = json!(work);
        }
        if status == "active" && payload.get("updatedAt").is_none() {
            payload["updatedAt"] = json!(
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0.0, |time| time.as_secs_f64())
            );
        }
        if started && status == "active" {
            payload["timeUsedSeconds"] = json!(0);
        }
        (identity.item_id.clone(), started, payload)
    };
    if started {
        sink.on_runtime_event(json!({"type":"item.started", "threadId":mapper.thread_id, "itemId":item_id, "itemType":"goal", "payload":payload}));
    } else {
        sink.on_runtime_event(json!({"type":"item.updated", "threadId":mapper.thread_id, "itemId":item_id, "payload":payload}));
    }
    sink.on_runtime_event(
        json!({"type":"item.completed", "threadId":mapper.thread_id, "itemId":item_id}),
    );
}

struct MuseUsage {
    scope: usage::Cumulative,
    unsplit_cache: bool,
}

impl MuseUsage {
    fn sample(&mut self, params: &Value) -> Option<Value> {
        let cumulative = &params["cumulative"];
        let total = usage::count(&cumulative["totalTokens"])?;
        let mut sample = self.scope.sample(total, params["modelId"].as_str());
        if let Some(turn) = params["turnId"].as_str().filter(|s| !s.is_empty()) {
            sample["turnId"] = json!(turn);
        }
        let delta = &params["usage"];
        self.unsplit_cache |= usage::count(&delta["cachedTokens"]).is_some_and(|n| n > 0)
            && delta.get("cacheReadTokens").is_none()
            && delta.get("cacheWriteTokens").is_none();
        let optional = |v: &Value| {
            if v.is_null() {
                Some(0)
            } else {
                usage::count(v)
            }
        };
        if !self.unsplit_cache
            && let Some(prompt) = usage::count(&cumulative["promptTokens"])
            && let Some(output) = usage::count(&cumulative["outputTokens"])
            && let Some(read) = optional(&cumulative["cacheReadTokens"])
            && let Some(write) = optional(&cumulative["cacheWriteTokens"])
            && let Some(input) = prompt.checked_sub(read + write)
            && prompt + output == total
        {
            sample["tokens"] =
                json!({"input":input,"output":output,"cacheRead":read,"cacheWrite":write});
        }
        if cumulative["cost"]["partial"] == false {
            usage::add_usd(&mut sample, &cumulative["cost"]["usd"]);
        }
        Some(sample)
    }
}

#[test]
fn muse_does_not_invent_cache_splits_or_report_partial_cost() {
    let mut state = MuseUsage {
        scope: usage::Cumulative::new("s", true),
        unsplit_cache: false,
    };
    let mut sample = json!({"cumulative":{"totalTokens":15,"promptTokens":12,"outputTokens":3,
        "cacheReadTokens":4,"cost":{"partial":true,"usd":0.25}}});
    let first = state.sample(&sample).unwrap_or_default();
    assert_eq!(first["tokens"]["input"], 8);
    assert!(first["cost"].is_null());
    sample["usage"] = json!({"cachedTokens":1});
    sample["cumulative"]["cost"]["partial"] = json!(false);
    let next = state.sample(&sample).unwrap_or_default();
    assert!(next["tokens"].is_null());
    assert_eq!(next["cost"]["amount"], 0.25);
    sample["usage"] = Value::Null;
    assert!(state.sample(&sample).unwrap_or_default()["tokens"].is_null());
}

/// What one Muse session keeps between events.
pub(super) struct MuseView {
    requests: MuseRequests,
    items: MuseItems,
    usage: MuseUsage,
    subagents: Arc<MuseSubagents>,
}

/// The parent session's log, as a path this host can open.
fn muse_log_path(config: &ProviderSessionConfig, path: Option<&str>) -> Option<std::path::PathBuf> {
    path.and_then(|path| match &config.wsl {
        Some(target) => target.host_path(path).ok(),
        None => Some(path.to_owned()),
    })
    .map(std::path::PathBuf::from)
}

/// Starts the read-only `muse serve` for child sessions the session's own host
/// cannot resolve. It always runs in Standard mode.
fn muse_view_host(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    command: &str,
) -> OpenViewHost {
    let execd = Arc::clone(execd);
    let config = config.clone();
    let command = command.to_owned();
    Box::new(move || {
        let args = config
            .args_override
            .clone()
            .unwrap_or_else(|| muse_serve_args(None));
        let env = muse_session_env(MuseMode::Standard);
        let pipe = spawn_pipe_for_config(&execd, "muse-view", &command, args, &config, env)?;
        let (reader, writer) = pipe.split();
        let close = writer.clone();
        let mut client = MuseClient::new(reader, writer, MuseMode::Standard);
        client.reader_mut().deadline = Some(Instant::now() + Duration::from_secs(30));
        client
            .initialize("poracode_subagent_view", "1.0.0")
            .map_err(|error| {
                let _ = close.close();
                error.to_string()
            })?;
        client.reader_mut().deadline = None;
        Ok((client, close))
    })
}

pub(super) fn map_muse_event(
    event: &MuseEvent,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    view: &mut MuseView,
) {
    match event {
        MuseEvent::ContentDelta(delta) => match delta.stream {
            MuseDeltaStream::AssistantText => {
                view.items
                    .say(&delta.item_id, false, &delta.delta, mapper, sink);
            }
            MuseDeltaStream::ReasoningText => {
                view.items
                    .say(&delta.item_id, true, &delta.delta, mapper, sink);
            }
            MuseDeltaStream::CommandOutput => {
                view.items
                    .output(&delta.item_id, &delta.delta, mapper, sink);
            }
        },
        MuseEvent::ToolCall(call) => {
            view.items
                .tool_call(call, mapper, sink, Some(&view.subagents));
        }
        MuseEvent::Item(item) => {
            view.items.item(item, mapper, sink, Some(&view.subagents));
        }
        MuseEvent::Notification { method, params } if method == "session/contextUsage" => {
            if let Some(event) = usage::context(
                &mapper.thread_id,
                &params["usedTokens"],
                &params["windowTokens"],
            ) {
                sink.on_runtime_event(event);
            }
        }
        MuseEvent::Notification { method, params } if method == "session/tokenUsage" => {
            if let Some(sample) = view.usage.sample(params) {
                sink.on_runtime_event(
                    json!({"type":"usage.spent","threadId":mapper.thread_id,"usage":sample}),
                );
            }
        }
        MuseEvent::Notification { method, params } if method == "session/goalChanged" => {
            map_muse_goal(params, mapper, sink);
        }
        MuseEvent::Notification { method, params } if method == "session/todoListChanged" => {
            view.items.todos(params, mapper, sink);
        }
        // Muse or another client changed them; the composer follows.
        MuseEvent::Notification { method, params }
            if method == "session/modelChanged" && view.requests.is_session(params) =>
        {
            if let Some(model) = params["modelId"].as_str().filter(|id| !id.is_empty()) {
                sink.update_config(&mut |config| {
                    config.insert("model".to_owned(), json!(model));
                });
            }
        }
        MuseEvent::Notification { method, params }
            if method == "session/approvalModeChanged" && view.requests.is_session(params) =>
        {
            // The echo of this host's own switch says nothing new.
            if !params["commandId"]
                .as_str()
                .is_some_and(|command| view.items.sent_command(command))
                && let Some(mode) = params["mode"].as_str()
                && let Some(policy) = muse_policy_for_mode(mode, view.requests.policy().as_deref())
            {
                sink.update_config(&mut |config| {
                    config.insert("approvalPolicy".to_owned(), json!(policy));
                });
                view.requests.set_policy(Some(policy));
            }
        }
        MuseEvent::Notification { method, params } => view.requests.observe(method, params),
        MuseEvent::Request(request) => view.requests.open(&request.method, &request.params),
        MuseEvent::TurnStarted { .. } | MuseEvent::TurnCompleted(_) => {}
    }
}
