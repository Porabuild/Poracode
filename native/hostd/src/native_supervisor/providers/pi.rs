//! Pi sessions.

use super::pi_dialogs::PiDialogs;
use super::*;

/// How long an accepted prompt may take to start an agent run, or a finished
/// one to go on. An extension command starts none, and older versions do not
/// report either as settled.
const NO_RUN_GRACE: Duration = Duration::from_millis(1500);

// ---------------------------------------------------------------------------
// PiJsonl lane
// ---------------------------------------------------------------------------

const PI_THINKING_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

fn thinking_level(effort: &str) -> Option<&str> {
    PI_THINKING_LEVELS.contains(&effort).then_some(effort)
}

/// Why the running attempt failed. A later successful attempt clears it, so it
/// is shown only once the run has settled.
#[derive(Default)]
struct PiFailure {
    message: Option<String>,
}

impl PiFailure {
    fn observe(&mut self, event_type: &str, event: &Value) {
        match event_type {
            "message_end" if event["message"]["role"] == "assistant" => {
                let message = &event["message"];
                match message["stopReason"].as_str() {
                    // Failures before the stream starts arrive only here.
                    Some("error") => {
                        let reason = message["errorMessage"]
                            .as_str()
                            .filter(|reason| !reason.is_empty());
                        if let Some(reason) = reason {
                            self.message = Some(reason.to_owned());
                        } else {
                            self.message
                                .get_or_insert_with(|| "Pi model request failed.".to_owned());
                        }
                    }
                    Some("stop" | "length" | "toolUse") => *self = Self::default(),
                    _ => {}
                }
            }
            "auto_retry_end" if event["success"] == false => {
                if let Some(reason) = event["finalError"].as_str() {
                    self.message.get_or_insert_with(|| reason.to_owned());
                }
            }
            _ => {}
        }
    }
}

/// The model and thinking level the running agent was last told to use.
struct PiSelection {
    model: Option<String>,
    effort: Option<String>,
}

impl PiSelection {
    fn apply<R: Read, W: Write>(
        &mut self,
        client: &mut PiClient<R, W>,
        turn: Option<&Value>,
    ) -> Result<(), PiClientError> {
        let get = |key: &str| turn.and_then(|turn| turn[key].as_str());
        if let Some(model) = get("model").filter(|model| self.model.as_deref() != Some(model))
            && let Some((provider, id)) = model.split_once('/')
            && !provider.is_empty()
            && !id.is_empty()
        {
            client.request("set_model", json!({"provider": provider, "modelId": id}))?;
            self.model = Some(model.to_owned());
        }
        let effort = get("effort").or_else(|| get("reasoningEffort"));
        if let Some(level) = effort
            .and_then(thinking_level)
            .filter(|level| self.effort.as_deref() != Some(level))
        {
            match client.request("set_thinking_level", json!({"level": level})) {
                Ok(_) => self.effort = Some(level.to_owned()),
                // A model without that level still answers at its own.
                Err(error @ PiClientError::Rejected { .. }) => {
                    eprintln!("Pi kept its thinking level: {error}");
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }
}

/// Custom arguments leave out the conversation, model and thinking level, which
/// a resumed thread needs.
fn launch_args(config: &ProviderSessionConfig) -> Vec<String> {
    let model = config.model.as_deref().filter(|id| !id.trim().is_empty());
    let level = config.reasoning_effort.as_deref().and_then(thinking_level);
    let mut args = config
        .args_override
        .clone()
        .unwrap_or_else(|| ["--mode", "rpc", "--approve"].map(str::to_owned).to_vec());
    for (flag, value) in [
        ("--session", config.resume_session_id.as_deref()),
        ("--model", model),
        ("--thinking", level),
    ] {
        if let Some(value) = value {
            args.extend([flag.to_owned(), value.to_owned()]);
        }
    }
    args
}

fn spent(stats: &Value, scope: &mut usage::Cumulative, model: Option<&str>) -> Option<Value> {
    let tokens = &stats["tokens"];
    let total = usage::count(&tokens["total"])?;
    let mut sample = scope.sample(total, model);
    if let [Some(input), Some(output), Some(read), Some(write)] =
        ["input", "output", "cacheRead", "cacheWrite"].map(|key| usage::count(&tokens[key]))
        && input + output + read + write == total
    {
        sample["tokens"] =
            json!({"input":input,"output":output,"cacheRead":read,"cacheWrite":write});
    }
    usage::add_usd(&mut sample, &stats["cost"]);
    Some(sample)
}

/// Publishes Pi's own commands (extensions, prompt templates and skills), so a
/// turn that starts with one goes without the host's text. An extension can add
/// one during a run, so this is asked again after each.
fn publish_commands<R: Read, W: Write>(client: &mut PiClient<R, W>, sink: &dyn ProviderEventSink) {
    let data = client.request("get_commands", Value::Null).ok().flatten();
    let commands = data
        .as_ref()
        .and_then(|data| data["commands"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let name = entry["name"].as_str().filter(|name| !name.is_empty())?;
            let description = entry["description"]
                .as_str()
                .filter(|text| !text.is_empty());
            Some(match description {
                Some(description) => json!({"id":name,
                    "label":format!("{name} \u{2014} {description}"),"description":description}),
                None => json!({"id":name,"label":name}),
            })
        })
        .collect();
    sink.on_slash_commands(Value::Array(commands));
}

/// An image too large to send is left out; the message still names its path.
fn images(
    prompt: &str,
    segments: Option<&Value>,
    cwd: &str,
    wsl: Option<&super::super::wsl_launch::WslTarget>,
) -> Vec<Value> {
    let Some(segments) = segments else {
        return Vec::new();
    };
    let capabilities = poracode_supervisor::PromptCapabilities {
        image: true,
        ..Default::default()
    };
    acp_content::prompt_blocks(prompt, Some(segments), cwd, wsl, &capabilities)
        .into_iter()
        .filter_map(|block| {
            if let ContentBlock::Image {
                data, mime_type, ..
            } = block
            {
                Some(json!({"type":"image","data":data,"mimeType":mime_type}))
            } else {
                None
            }
        })
        .collect()
}

pub(super) fn open_pi_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("pi");
    let mut args = launch_args(config);
    let mut mcp_files = Vec::new();
    let (mcp_args, mcp_env) = super::super::pi_mcp::pi_mcp_launch(
        &config.mcp_servers,
        &config.user_mcp_servers,
        &mut mcp_files,
    )?;
    args.extend(mcp_args);

    let pipe = spawn_pipe_for_config(execd, "pi", command, args, config, mcp_env)?;
    let (reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();
    let broker = PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink));
    let cancel_requested = Arc::new(AtomicBool::new(false));
    let dialogs = PiDialogs::new(
        Arc::clone(&broker),
        writer_for_handle.clone(),
        &config.thread_id,
        Arc::clone(&sink),
        Arc::clone(&cancel_requested),
    );
    let pipe_core = Arc::clone(&writer_for_handle.core);

    let mut client = PiClient::new(reader, writer);
    let pi_oob_waiters = client.oob_waiters();
    // No session handle can answer an extension dialog during the startup query.
    broker.pause(false);
    let handled = dialogs.clone();
    client.set_extension_handler(move |request| {
        handled.handle(request);
        None
    });
    // Recorded so the thread can resume this conversation.
    let session_id = client.get_session_id().map_err(|err| {
        let _ = writer_for_handle.close();
        format!("Pi did not report its session identity: {err}")
    })?;
    publish_commands(&mut client, sink.as_ref());
    broker.resume();
    sink.on_session_ref(&session_id);
    let mut scope = usage::Cumulative::new(&session_id, config.resume_session_id.is_none());
    let session_id = Arc::new(Mutex::new(Some(session_id)));
    let worker_session = Arc::clone(&session_id);
    let mut selection = PiSelection {
        model: config.model.clone(),
        effort: config.reasoning_effort.clone(),
    };

    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.emit_session_started(sink.as_ref());

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let worker_cwd = config.cwd.clone();
    let worker_wsl = config.wsl.clone();
    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);
    let worker_cancel = Arc::clone(&cancel_requested);

    let worker = thread::Builder::new()
        .name(format!("provider-pi-{}", config.thread_id))
        .spawn(move || {
            let _mcp_files = mcp_files;
            let mut extensions = pi_extensions::Extensions::default();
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
                        let mut failure = PiFailure::default();
                        let mut aborted = false;
                        let mut tools = pi_tools::Tools::default();
                        let mut on_event = |event: &PiEvent| match event {
                            PiEvent::MessageUpdate(update) => {
                                match &update.assistant_message_event {
                                    PiAssistantMessageEvent::TextDelta { delta } => {
                                        mapper.emit_text_delta(worker_sink.as_ref(), delta);
                                    }
                                    PiAssistantMessageEvent::ThinkingDelta { delta } => {
                                        mapper.emit_reasoning_delta(worker_sink.as_ref(), delta);
                                    }
                                    PiAssistantMessageEvent::Error { message, .. } => {
                                        failure.message = Some(message.clone());
                                    }
                                    PiAssistantMessageEvent::Other { .. } => {}
                                }
                            }
                            PiEvent::ToolExecutionStart(start) => {
                                tools.started(&mut mapper, worker_sink.as_ref(), start);
                            }
                            PiEvent::ToolExecutionEnd(end) => {
                                tools.ended(&mut mapper, worker_sink.as_ref(), end);
                            }
                            PiEvent::AgentEnd(end) => {
                                if let Some(reason) = end.final_error() {
                                    failure.message.get_or_insert_with(|| reason.to_owned());
                                }
                            }
                            PiEvent::Other { event_type, raw } => match event_type.as_str() {
                                "extension_ui_request" if raw["method"] == "setStatus" => {
                                    extensions.status(raw, &worker_thread_id, worker_sink.as_ref());
                                }
                                "entry_appended" => extensions.entry(
                                    &raw["entry"],
                                    &worker_thread_id,
                                    worker_sink.as_ref(),
                                ),
                                "tool_execution_update" => {
                                    tools.progressed(&mut mapper, worker_sink.as_ref(), raw);
                                }
                                "agent_settled" => aborted = raw["aborted"] == true,
                                _ => failure.observe(event_type, raw),
                            },
                        };
                        let mut answering = None;
                        let mut no_more = |quiet_since: Instant| {
                            while !pipe_has_data(&pipe_core) {
                                // A command waiting on a dialog is still running.
                                if dialogs.open() {
                                    answering = Some(Instant::now());
                                } else if answering
                                    .map_or(quiet_since, |at: Instant| at.max(quiet_since))
                                    .elapsed()
                                    >= NO_RUN_GRACE
                                {
                                    return true;
                                }
                                thread::sleep(Duration::from_millis(20));
                            }
                            false
                        };
                        let result = selection
                            .apply(&mut client, turn_config.as_deref())
                            .and_then(|()| {
                                client.prompt_until(
                                    &prompt,
                                    images(&prompt, segments.as_ref(), &worker_cwd, worker_wsl.as_ref()),
                                    &mut on_event,
                                    &mut no_more,
                                )
                            });
                        // Published before the turn ends, so a queued message sees them.
                        if !matches!(result, Err(PiClientError::Io(_) | PiClientError::Closed)) {
                            publish_commands(&mut client, worker_sink.as_ref());
                        }
                        match result {
                            Ok(_) => {
                                let state = if aborted || worker_cancel.load(Ordering::Acquire) {
                                    "cancelled"
                                } else if let Some(reason) = &failure.message {
                                    mapper.emit_error(worker_sink.as_ref(), reason);
                                    "failed"
                                } else {
                                    "completed"
                                };
                                if let Ok(Some(stats)) = client.request("get_session_stats", Value::Null) {
                                    if let Some(id) = stats["sessionId"].as_str().filter(|id| !id.is_empty()) {
                                        if id != scope.session {
                                            scope.switch(id);
                                            extensions = pi_extensions::Extensions::default();
                                            *lock_unpoisoned(&worker_session) = Some(id.to_owned());
                                            worker_sink.on_session_ref(id);
                                        }
                                        if let Some(usage) = spent(&stats, &mut scope, selection.model.as_deref()) {
                                            worker_sink.on_runtime_event(json!({"type":"usage.spent","threadId":worker_thread_id,"usage":usage}));
                                        }
                                    }
                                    let context = &stats["contextUsage"];
                                    if let Some(event) = usage::context(&worker_thread_id, &context["tokens"], &context["contextWindow"]) {
                                        worker_sink.on_runtime_event(event);
                                    }
                                }
                                mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, state);
                            }
                            Err(err) => {
                                mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                if matches!(err, PiClientError::Io(_) | PiClientError::Closed) {
                                    exit_reason = Some(err.to_string());
                                    break;
                                }
                            }
                        }
                    }
                    WorkerCommand::Rollback { reply, .. } => {
                        let _ = reply.send(Err("Pi rollback is unsupported.".to_owned()));
                    }
                    WorkerCommand::PipeReady => {}
                    WorkerCommand::HydrateGoal { .. } | WorkerCommand::Close => break,
                }
            }
            dialogs.cancel();
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                exit_reason.as_deref(),
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn Pi worker thread: {err}")
        })?;

    let cwd = config.cwd.clone();
    let wsl = config.wsl.clone();
    let steer_fn: SteerSessionFn = Box::new(move |writer, _, _, prompt, _, segments| {
        let steer_id = format!("poracode-steer-{}", Uuid::new_v4());
        let mut line = json!({
            "id": steer_id,
            "type": "steer",
            "message": prompt,
        });
        let attachments = images(prompt, segments, &cwd, wsl.as_ref());
        if !attachments.is_empty() {
            line["images"] = Value::Array(attachments);
        }
        send_oob_steer_line(writer, &pi_oob_waiters, &steer_id, &line.to_string())
    });

    Ok(Arc::new(StdioSessionHandle {
        codex_turns: None,
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id,
        lane: RuntimeLane::PiJsonl,
        tx: Mutex::new(Some(tx)),
        worker: Mutex::new(Some(worker)),
        broker,
        pipe_writer: writer_for_handle,
        cancel_fn: Box::new(|writer, _, _| writer.write_line(r#"{"type":"abort"}"#)),
        steer_fn: Some(steer_fn),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_totals_are_independent_of_context_and_resume() {
        let mut scope = usage::Cumulative::new("one", true);
        let stats = json!({"tokens":{"total":23,"input":10,"output":3,"cacheRead":8,"cacheWrite":2},
            "cost":0.1,"contextUsage":{"tokens":4}});
        let first = spent(&stats, &mut scope, None).unwrap_or_default();
        assert_eq!(first["counter"], 23);
        assert_eq!(first["tokens"]["cacheRead"], 8);
        assert_eq!(first["fresh"], true);
        assert!(spent(&stats, &mut scope, None).unwrap_or_default()["fresh"].is_null());
        scope.switch("two");
        let next = spent(&stats, &mut scope, None).unwrap_or_default();
        assert_eq!(next["sampleId"], "two:1:23");
        assert!(next["fresh"].is_null());
        let mut resumed = usage::Cumulative::new("one", false);
        assert!(spent(&stats, &mut resumed, None).unwrap_or_default()["fresh"].is_null());
    }

    #[test]
    fn an_image_that_does_not_fit_beside_the_message_is_left_out() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        std::fs::write(dir.path().join("shot.png"), vec![0xff; 2_000_000])?;
        let segments = json!([{"kind":"attachment", "path":"shot.png"}]);
        let cwd = dir.path().to_string_lossy();

        assert_eq!(images("look", Some(&segments), &cwd, None).len(), 1);
        let long = "a".repeat(2_000_000);
        assert!(images(&long, Some(&segments), &cwd, None).is_empty());
        Ok(())
    }

    #[test]
    fn custom_arguments_keep_the_conversation() {
        let config = ProviderSessionConfig::new("pi", "thread", ".")
            .with_args_override(vec!["--mode".into(), "rpc".into()])
            .with_resume_session_id("saved")
            .with_model("anthropic/one");
        assert_eq!(
            launch_args(&config),
            [
                "--mode",
                "rpc",
                "--session",
                "saved",
                "--model",
                "anthropic/one"
            ]
        );
    }
}
