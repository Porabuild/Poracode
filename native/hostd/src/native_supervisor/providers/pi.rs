//! Pi sessions.

use super::*;

// ---------------------------------------------------------------------------
// PiJsonl lane
// ---------------------------------------------------------------------------

const PI_THINKING_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

fn thinking_level(effort: &str) -> Option<&str> {
    PI_THINKING_LEVELS.contains(&effort).then_some(effort)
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

fn images(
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
    acp_content::prompt_blocks("", Some(segments), cwd, wsl, &capabilities)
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

fn extension_reply(method: &str, id: &str, answer: &Value) -> Value {
    let mut reply = json!({"type":"extension_ui_response","id":id});
    let value = if answer["cancelled"] == true || answer["action"] == "cancel" {
        &Value::Null
    } else {
        answer
            .get("optionId")
            .or_else(|| answer["optionIds"].get(0))
            .or_else(|| answer["answers"].get(id))
            .or_else(|| answer["answers"].as_object()?.values().next())
            .unwrap_or(answer)
    };
    let value = value["answers"]
        .get(0)
        .or_else(|| value.get(0))
        .unwrap_or(value);
    if method == "confirm" {
        reply["confirmed"] =
            json!(value == true || matches!(value.as_str(), Some("yes" | "accept" | "allow")));
    } else if let Some(text) = value.as_str() {
        reply["value"] = json!(text);
    } else {
        reply["cancelled"] = json!(true);
    }
    reply
}

fn extension_request(
    event: &Value,
    broker: &PendingRequestBroker,
    cancelled: &AtomicBool,
) -> Option<Value> {
    let method = event["method"].as_str()?;
    if method == "notify" {
        let kind = if event["notifyType"] == "error" {
            "error"
        } else {
            "warning"
        };
        broker.sink.on_runtime_event(
            json!({"type":kind,"threadId":broker.thread_id,"message":event["message"].as_str()?}),
        );
        return None;
    }
    if !matches!(method, "confirm" | "select" | "input" | "editor") {
        return None;
    }
    let id = event["id"].as_str()?;
    let title = event["title"].as_str().unwrap_or(method);
    let message = event["message"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(title);
    let mut question = json!({"id":id,"header":title,"question":message});
    let choices = if method == "confirm" {
        vec!["yes", "no"]
    } else {
        event["options"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect()
    };
    let options = (!choices.is_empty()).then(|| {
        Value::Array(
            choices
                .into_iter()
                .map(|option| json!({"optionId":option,"label":option}))
                .collect(),
        )
    });
    if let Some(choices) = &options {
        question["options"] = choices.clone();
    }
    let answer = broker.ask_with_limits(
        "tool_user_input",
        title,
        Some(json!({"userInputForm":{"questions":[question]}})),
        options,
        event["timeout"]
            .as_u64()
            .filter(|limit| *limit > 0)
            .map(Duration::from_millis),
        Some(cancelled),
    );
    Some(extension_reply(
        method,
        id,
        answer.as_ref().unwrap_or(&Value::Null),
    ))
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

    let mut client = PiClient::new(reader, writer);
    let pi_oob_waiters = client.oob_waiters();
    let broker = PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink));
    let cancel_requested = Arc::new(AtomicBool::new(false));
    let dialogs = Arc::clone(&broker);
    let cancelled = Arc::clone(&cancel_requested);
    // No session handle can answer an extension dialog during the startup query.
    broker.pause(false);
    client.set_extension_handler(move |event| extension_request(event, &dialogs, &cancelled));
    // Recorded so the thread can resume this conversation.
    let session_id = client.get_session_id().map_err(|err| {
        let _ = writer_for_handle.close();
        format!("Pi did not report its session identity: {err}")
    })?;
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
                        let mut streamed_error = None;
                        let mut aborted = false;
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
                                        streamed_error = Some(message.clone());
                                    }
                                    PiAssistantMessageEvent::Other { .. } => {}
                                }
                            }
                            PiEvent::ToolExecutionStart(start) => {
                                mapper.emit_tool_call(
                                    worker_sink.as_ref(),
                                    &start.tool_call_id,
                                    &start.tool_name,
                                    "running",
                                    start.args.clone(),
                                    None,
                                );
                            }
                            PiEvent::ToolExecutionEnd(end) => {
                                let status = if end.is_error { "error" } else { "success" };
                                mapper.emit_tool_call(
                                    worker_sink.as_ref(),
                                    &end.tool_call_id,
                                    &end.tool_name,
                                    status,
                                    None,
                                    end.result.clone(),
                                );
                            }
                            PiEvent::Other { event_type, raw } => match event_type.as_str() {
                                "extension_ui_request" if raw["method"] == "setStatus" => extensions.status(raw, &worker_thread_id, worker_sink.as_ref()),
                                "entry_appended" => extensions.entry(&raw["entry"], &worker_thread_id, worker_sink.as_ref()),
                                "agent_settled" => aborted = raw["aborted"] == true,
                                "auto_retry_end" if raw["success"] == false => {
                                    if let Some(reason) = raw["finalError"].as_str() {
                                        streamed_error = Some(reason.to_owned());
                                    }
                                }
                                "message_end" if raw["message"]["role"] == "assistant" => {
                                    let message = &raw["message"];
                                    match message["stopReason"].as_str() {
                                        Some("stop" | "length" | "toolUse") => streamed_error = None,
                                        Some("error") => {
                                            streamed_error = Some(message["errorMessage"].as_str().filter(|s| !s.is_empty())
                                                .or(streamed_error.as_deref()).unwrap_or("Pi model request failed").to_owned());
                                        }
                                        _=>{}
                                    }
                                }
                                _ => {}
                            },
                            PiEvent::AgentEnd(_) => {}
                        };
                        let result = selection
                            .apply(&mut client, turn_config.as_deref())
                            .and_then(|()| client.prompt_with_images(&prompt, images(segments.as_ref(), &worker_cwd,worker_wsl.as_ref()), &mut on_event));
                        match result {
                            Ok(end) => {
                                let state = if aborted || worker_cancel.load(Ordering::Acquire) {
                                    "cancelled"
                                } else if let Some(reason) =
                                    end.final_error().or(streamed_error.as_deref())
                                {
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
        let attachments = images(segments, &cwd, wsl.as_ref());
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
        rollback_fn: None,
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
    fn dialogs_distinguish_answers_from_cancellations() {
        for answer in [
            json!({"optionId":"yes"}),
            json!({"answers":{"d":{"answers":["yes"]}}}),
            json!(true),
        ] {
            assert_eq!(
                extension_reply("confirm", "d", &answer),
                json!({"type":"extension_ui_response","id":"d","confirmed":true})
            );
        }
        assert_eq!(
            extension_reply("select", "d", &json!({"optionIds":["chosen"]}))["value"],
            "chosen"
        );
        assert_eq!(
            extension_reply("input", "d", &json!({"answers":{"d":"typed"}}))["value"],
            "typed"
        );
        assert_eq!(
            extension_reply("confirm", "d", &Value::Null)["confirmed"],
            false
        );
        assert_eq!(
            extension_reply("editor", "d", &json!({"action":"cancel","optionId":"yes"}))["cancelled"],
            true
        );
    }

    #[test]
    fn extension_timeouts_release_the_pending_question() {
        #[derive(Default)]
        struct Events(Mutex<Vec<Value>>);
        impl ProviderEventSink for Events {
            fn on_runtime_event(&self, event: Value) {
                lock_unpoisoned(&self.0).push(event);
            }
        }
        let sink = Arc::new(Events::default());
        let broker = PendingRequestBroker::new("thread", sink.clone());
        let event = json!({"id":"d","method":"input","title":"Name","timeout":1});
        let reply = extension_request(&event, &broker, &AtomicBool::new(false)).unwrap_or_default();
        assert_eq!(reply["cancelled"], true);
        assert!(lock_unpoisoned(&broker.state).waiters.is_empty());
        let events = lock_unpoisoned(&sink.0);
        assert_eq!(events[0]["requestType"], "tool_user_input");
        assert_eq!(events[1]["outcome"], "cancelled");
        assert_eq!(events[0]["requestId"], events[1]["requestId"]);
    }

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
