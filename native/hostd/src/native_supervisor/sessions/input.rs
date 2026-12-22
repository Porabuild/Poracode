//! Turns, prompts and attachments.

use super::super::providers::Composer;
use super::*;

impl ThreadSessionService {
    // -----------------------------------------------------------------------
    // Input, Interrupt, Steer, Follow-Up Queue
    // -----------------------------------------------------------------------

    pub(super) fn send_thread_input(&self, payload: &Value) -> Result<(), ThreadCommandError> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let prompt = payload
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| "prompt must be a string".to_owned())?;
        let segments = payload.get("segments").filter(|v| v.is_array()).cloned();
        validate_sendable_input(prompt, segments.as_ref())?;
        let config = payload
            .get("config")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or_else(|| "config must be an object".to_owned())?;

        let (
            presentation,
            generation,
            status,
            active_turn_id,
            has_pending_steer,
            pty_handle,
            structured_handle,
            provider_id,
        ) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let starting = guard.pending_starts.contains_key(thread_id);
            let Some(session) = guard
                .sessions
                .get_mut(thread_id)
                .filter(|s| s.status != ThreadStatus::Inactive)
            else {
                let message = format!("Unknown thread session: {thread_id}");
                return Err(if starting {
                    ThreadCommandError::Other(message)
                } else {
                    ThreadCommandError::MissingSession(message)
                });
            };
            session.update_config(&config);
            if session.mcp_title.is_none()
                && let Some(title) = first_line_trimmed(prompt)
            {
                session.mcp_title = Some(title);
            }
            (
                session.presentation_mode,
                session.generation,
                session.status,
                session.active_turn_id.clone(),
                session.pending_steer.is_some(),
                session
                    .terminal
                    .as_ref()
                    .and_then(TerminalRuntimeState::input),
                session.structured_handle.clone(),
                session.provider_id.clone(),
            )
        };

        let formatted = format_prompt_from_segments(segments.as_ref(), prompt);

        if presentation == PresentationMode::Terminal {
            let pty = pty_handle
                .ok_or_else(|| format!("Thread {thread_id} has no live terminal PTY."))?;
            let composer = super::super::providers::terminal_provider(&provider_id)
                .map_or(&Composer::DEFAULT, |terminal| &terminal.composer);
            return pty
                .submit(composer, &formatted, attachment_count(segments.as_ref()))
                .map_err(Into::into);
        }

        let handle = structured_handle
            .ok_or_else(|| format!("Thread {thread_id} has no live structured session."))?;
        let formatted = if handle.lane() == RuntimeLane::CodexJsonRpc {
            prompt.to_owned()
        } else {
            formatted
        };

        if status == ThreadStatus::Working {
            if self
                .inner
                .try_codex_command(
                    thread_id,
                    generation,
                    &handle,
                    &formatted,
                    segments.as_ref(),
                    payload.get("userMessageItemId").and_then(Value::as_str),
                    &config,
                    true,
                )
                .is_some()
            {
                return Ok(());
            }
            if let Some(turn_id) = active_turn_id.as_deref()
                && handle
                    .steer_segmented_turn(turn_id, &formatted, Some(&config), segments.as_ref())
                    .is_ok()
            {
                return Ok(());
            }
            let user_item_id = payload
                .get("userMessageItemId")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("user-{}", Uuid::new_v4()));
            self.stage_pending_steer_slot(
                thread_id,
                generation,
                formatted,
                segments,
                config,
                user_item_id,
            )?;
            let _ = handle.interrupt(active_turn_id.as_deref());
            return Ok(());
        }

        if has_pending_steer {
            let user_item_id = payload
                .get("userMessageItemId")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("user-{}", Uuid::new_v4()));
            self.stage_pending_steer_slot(
                thread_id,
                generation,
                formatted,
                segments,
                config,
                user_item_id,
            )?;
            self.inner.maybe_drain_pending_steer(thread_id);
            return Ok(());
        }

        let user_item_id = payload
            .get("userMessageItemId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let automatic = payload
            .get("automaticPrompt")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let turn_id = Uuid::new_v4().to_string();
        self.dispatch_structured_turn(
            thread_id,
            generation,
            &turn_id,
            &formatted,
            segments.as_ref(),
            &config,
            user_item_id.as_deref(),
            automatic,
            false,
        )
        .map_err(Into::into)
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn dispatch_structured_turn(
        &self,
        thread_id: &str,
        generation: ExecutionGeneration,
        turn_id: &str,
        prompt: &str,
        segments: Option<&Value>,
        config: &Value,
        user_item_id: Option<&str>,
        automatic: bool,
        is_steer_drain: bool,
    ) -> Result<(), String> {
        let command_handle = if codex_slash_command(prompt).is_some() {
            let guard = lock_unpoisoned(&self.inner.state);
            guard.sessions.get(thread_id).and_then(|session| {
                (session.generation == generation)
                    .then(|| session.structured_handle.clone())
                    .flatten()
            })
        } else {
            None
        };
        if let Some(handle) = command_handle
            && self
                .inner
                .try_codex_command(
                    thread_id,
                    generation,
                    &handle,
                    prompt,
                    segments,
                    user_item_id,
                    config,
                    false,
                )
                .is_some()
        {
            if is_steer_drain {
                self.inner.events.publish(json!({
                    "type": "thread-pending-steer", "threadId": thread_id, "pending": Value::Null,
                }));
            }
            return Ok(());
        }
        let (handle, state_event) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            if session.generation != generation {
                return Err("Session generation changed before turn dispatch.".to_owned());
            }
            let handle = session
                .structured_handle
                .clone()
                .ok_or_else(|| format!("Thread {thread_id} has no live structured session."))?;
            session.update_config(config);
            session.active_turn_id = Some(turn_id.to_owned());
            session.status = ThreadStatus::Working;
            session.attention = ThreadAttention::Working;
            session.error_message = None;
            let _ = self.inner.sessions_registry.update_state(
                thread_id,
                generation,
                ThreadStatus::Working,
                ThreadAttention::Working,
                now_ms(),
            );
            (handle, session.thread_state_event(false))
        };

        let item_id = user_item_id
            .map(str::to_owned)
            .unwrap_or_else(|| format!("user-{}", Uuid::new_v4()));
        let content_blocks = build_user_message_blocks(prompt, segments);
        let mut msg_payload = Map::new();
        msg_payload.insert("content".to_owned(), Value::Array(content_blocks));
        if let Some(model) = config.get("model").and_then(Value::as_str)
            && !model.is_empty()
        {
            msg_payload.insert("model".to_owned(), json!(model));
        }
        if automatic {
            msg_payload.insert("automatic".to_owned(), json!(true));
        }
        let msg_payload_val = Value::Object(msg_payload);

        self.inner.emit_runtime_event(
            thread_id,
            json!({
                "type": "item.started",
                "threadId": thread_id,
                "itemId": item_id,
                "itemType": "user_message",
                "payload": msg_payload_val,
            }),
        );
        self.inner.emit_runtime_event(
            thread_id,
            json!({
                "type": "item.completed",
                "threadId": thread_id,
                "itemId": item_id,
                "payload": msg_payload_val,
            }),
        );
        self.inner.publish_thread_state(&state_event);

        if is_steer_drain {
            self.inner.events.publish(json!({
                "type": "thread-pending-steer",
                "threadId": thread_id,
                "pending": Value::Null,
            }));
        }

        if let Err(err) = self
            .inner
            .start_structured_turn(&handle, thread_id, turn_id, prompt, config, segments)
        {
            let revert_event = {
                let mut guard = lock_unpoisoned(&self.inner.state);
                if let Some(session) = guard.sessions.get_mut(thread_id)
                    && session.generation == generation
                {
                    if session.active_turn_id.as_deref() == Some(turn_id) {
                        session.active_turn_id = None;
                    }
                    session.status = ThreadStatus::Error;
                    session.attention = ThreadAttention::Error;
                    session.error_message = Some(err.clone());
                    let _ = self.inner.sessions_registry.update_state(
                        thread_id,
                        generation,
                        ThreadStatus::Error,
                        ThreadAttention::Error,
                        now_ms(),
                    );
                    Some(session.thread_state_event(false))
                } else {
                    None
                }
            };
            if let Some(ev) = revert_event {
                self.inner.publish_thread_state(&ev);
            }
            return Err(err);
        }

        Ok(())
    }

    pub(super) fn stage_thread_input(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let prompt = payload
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| "prompt must be a string".to_owned())?;
        let segments = payload.get("segments").filter(|v| v.is_array());

        let pty = {
            let guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            if matches!(
                session.status,
                ThreadStatus::Inactive | ThreadStatus::Launching
            ) {
                return Err("This thread is not ready to receive terminal input yet.".to_owned());
            }
            if session.presentation_mode == PresentationMode::Gui {
                return Err(
                    "stageThreadInput is only supported for terminal-native threads.".to_owned(),
                );
            }
            session
                .terminal
                .as_ref()
                .and_then(TerminalRuntimeState::input)
                .ok_or_else(|| format!("Thread {thread_id} has no live terminal PTY."))?
        };

        let formatted = format_prompt_from_segments(segments, prompt);
        let single_line = collapse_to_single_line(&formatted);
        if single_line.is_empty() {
            return Ok(());
        }
        pty.write_input(single_line.as_bytes())
    }

    pub(super) fn interrupt_thread(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;

        let (
            queue_event,
            clear_steer,
            generation,
            structured_handle,
            active_turn_id,
            pty_handle,
            settled_state_event,
        ) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let queue_ev = if let Some(q) = guard.follow_up_queues.get_mut(thread_id)
                && !q.paused
            {
                q.paused = true;
                Some(json!({
                    "type": "thread-follow-up-queue",
                    "threadId": thread_id,
                    "queue": q.to_wire(),
                }))
            } else {
                None
            };

            let Some(session) = guard.sessions.get_mut(thread_id) else {
                drop(guard);
                if let Some(qev) = queue_ev {
                    self.inner.events.publish(qev);
                }
                self.inner.events.publish(json!({
                    "type": "thread-state",
                    "threadId": thread_id,
                    "status": "inactive",
                    "attention": "none",
                    "canResumeWithConfig": false,
                    "forceCloseActiveTurn": true,
                    "interruptedTurn": Value::Null,
                }));
                return Ok(());
            };

            if let Some(grant) = &session.crossagent_access {
                grant.interrupt_children();
            }
            let had_steer = session.pending_steer.take().is_some();
            let active_turn = session.active_turn_id.take();
            let generation = session.generation;
            let structured = session.structured_handle.clone();
            let pty = session
                .terminal
                .as_ref()
                .and_then(TerminalRuntimeState::input);
            let mut state_ev = None;
            if matches!(
                session.status,
                ThreadStatus::Working | ThreadStatus::NeedsApproval | ThreadStatus::NeedsReply
            ) {
                session.status = ThreadStatus::Idle;
                session.attention = ThreadAttention::None;
                let _ = self.inner.sessions_registry.update_state(
                    thread_id,
                    generation,
                    ThreadStatus::Idle,
                    ThreadAttention::None,
                    now_ms(),
                );
                state_ev = Some(session.thread_state_event(true));
            }
            (
                queue_ev,
                had_steer,
                generation,
                structured,
                active_turn,
                pty,
                state_ev,
            )
        };

        if let Some(qev) = queue_event {
            self.inner.events.publish(qev);
        }
        if clear_steer {
            self.inner.events.publish(json!({
                "type": "thread-pending-steer",
                "threadId": thread_id,
                "pending": Value::Null,
            }));
        }
        if let Some(ev) = settled_state_event {
            self.inner.publish_thread_state(&ev);
        }

        let _ = generation;
        if let Some(handle) = structured_handle {
            handle.interrupt(active_turn_id.as_deref())?;
        } else if let Some(pty) = pty_handle {
            pty.write_input(b"\x03")?;
        }
        Ok(())
    }

    pub(super) fn control_thread_goal(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let action = req_str(payload, "action")?;
        let objective = match action {
            "edit" => {
                let text = payload
                    .get("objective")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "objective is required for edit action".to_owned())?;
                if text.chars().count() > MAX_GOAL_OBJECTIVE_LENGTH {
                    return Err(format!(
                        "objective exceeds maximum length of {MAX_GOAL_OBJECTIVE_LENGTH}"
                    ));
                }
                Some(text.to_owned())
            }
            "pause" | "resume" | "clear" => None,
            other => return Err(format!("Unknown goal control action: {other}")),
        };

        let (presentation, provider, config, handle, terminal_input) = {
            let guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            (
                session.presentation_mode,
                session.provider_id.clone(),
                session.config.clone(),
                session.structured_handle.clone(),
                session
                    .terminal
                    .as_ref()
                    .filter(|terminal| !terminal.exited)
                    .and_then(TerminalRuntimeState::input),
            )
        };

        if presentation == PresentationMode::Gui
            && let Some(handle) = handle
            && let Some(result) = handle.control_goal(action, objective.as_deref())
        {
            return result;
        }

        if provider == "devin" && action == "pause" {
            return self.interrupt_thread(payload);
        }

        let prompt = goal_control_prompt(&provider, action)
            .ok_or_else(|| "This provider does not support this goal control.".to_owned())?;
        if presentation == PresentationMode::Terminal {
            let input = terminal_input
                .ok_or_else(|| format!("Thread {thread_id} has no live terminal PTY."))?;
            return self.submit_terminal_goal(thread_id, &provider, prompt, input);
        }
        self.send_thread_input(&json!({
            "threadId": thread_id, "prompt": prompt, "config": config
        }))
        .map_err(ThreadCommandError::into_message)
    }

    pub(super) fn submit_terminal_goal(
        &self,
        thread_id: &str,
        provider: &str,
        prompt: &str,
        input: TerminalInput,
    ) -> Result<(), String> {
        if input.goal_pending.swap(true, Ordering::AcqRel) {
            return Err("A terminal goal submission is already pending.".to_owned());
        }
        let result = (|| {
            let revision = if provider == "devin" {
                let mut bytes = b"\x1b[200~".to_vec();
                bytes.extend_from_slice(prompt.as_bytes());
                bytes.extend_from_slice(b"\x1b[201~");
                input.write_and_revision(&bytes)?
            } else {
                input.write_and_revision(prompt.as_bytes())?
            };
            std::thread::sleep(std::time::Duration::from_millis(if provider == "devin" {
                500
            } else {
                120
            }));
            let mut serial = lock_unpoisoned(&input.serial);
            if *serial != revision {
                return Err("Terminal input changed before goal submission.".to_owned());
            }
            {
                let guard = lock_unpoisoned(&self.inner.state);
                let current = guard
                    .sessions
                    .get(thread_id)
                    .and_then(|session| session.terminal.as_ref())
                    .filter(|terminal| !terminal.exited)
                    .and_then(|terminal| terminal.handle.as_ref())
                    .is_some_and(|handle| Arc::ptr_eq(handle, &input.handle));
                if !current {
                    return Err("Terminal session changed before goal submission.".to_owned());
                }
            }
            *serial = serial.wrapping_add(1);
            input.handle.write_input(b"\r")
        })();
        input.goal_pending.store(false, Ordering::Release);
        result
    }
}

impl ThreadSessionInner {
    pub(super) fn submit_structured_turn(
        &self,
        handle: &Arc<dyn ProviderSessionHandle>,
        thread_id: &str,
        turn_id: &str,
        prompt: &str,
        config: &Value,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        if matches!(
            handle.lane(),
            RuntimeLane::OpenCodeHttpSse | RuntimeLane::ClaudeStreamJson | RuntimeLane::NodeSidecar
        ) {
            let (settings, _) = crate::settings_authority::read_compat_shared_object(
                self.settings.as_deref(),
                Some(&self.db),
            )
            .map_err(|_| "Failed to read MCP settings.".to_owned())?;
            let current = |session: &&mut LiveThreadSession| {
                session
                    .structured_handle
                    .as_ref()
                    .is_some_and(|h| Arc::ptr_eq(h, handle))
                    && session.active_turn_id.as_deref() == Some(turn_id)
                    && session.config == *config
            };
            let stale = || "Session changed before MCP refresh.".to_owned();
            let mut mcp = LaunchMcp::default();
            let (scope, title, policies) = {
                let mut state = lock_unpoisoned(&self.state);
                let session = state
                    .sessions
                    .get_mut(thread_id)
                    .filter(current)
                    .ok_or_else(stale)?;
                let execution = &config["executionEnvironment"];
                let scope = if let Some(distro) = &session.wsl_distro {
                    if (execution["kind"] == "wsl"
                        && !execution["distro"]
                            .as_str()
                            .is_some_and(|next| next.eq_ignore_ascii_case(distro)))
                        || (execution["kind"] != "wsl"
                            && session.launch_config.as_ref().is_some_and(|launch| {
                                launch["executionEnvironment"]["kind"] == "wsl"
                            }))
                    {
                        return Err("WSL execution environment changed before MCP refresh.".into());
                    }
                    McpScope::WslRelay
                } else if session.wsl_launch || execution["kind"] == "wsl" {
                    McpScope::WslUnsupported
                } else {
                    McpScope::Local
                };
                let unsupported = scope == McpScope::WslUnsupported;
                let mut disabled = session.disabled_built_in_mcp_servers.clone();
                for name in ["browser", "chrome", "computer-use", "crossagents"] {
                    if settings["disabledBuiltInMcpServers"][name] == true {
                        disabled.push(name.to_owned());
                    }
                }
                if let Some(access) = &session.crossagent_access {
                    if unsupported
                        || access.is_revoked()
                        || disabled.iter().any(|id| id == "crossagents")
                        || config["crossagentMcp"] != true
                    {
                        session.crossagent_access = None;
                    } else {
                        mcp.builtins.push(access.server());
                    }
                }
                if let Some(access) = &session.app_controls_access {
                    if unsupported
                        || access.is_revoked()
                        || disabled.iter().any(|id| id == "app-controls")
                    {
                        session.app_controls_access = None;
                    } else {
                        mcp.builtins.push(access.server());
                    }
                }
                session.browser_access.retain(|(_, access)| {
                    !unsupported && matches!(&access.server, McpServer::Http {name, ..} if !disabled.contains(name))
                });
                mcp.builtins.extend(
                    session
                        .browser_access
                        .iter()
                        .map(|(_, access)| access.server.clone()),
                );
                if let Some(access) = &session.computer_use_access {
                    if scope != McpScope::Local
                        || access.is_revoked()
                        || disabled.iter().any(|id| id == "computer-use")
                    {
                        session.computer_use_access = None;
                    } else {
                        mcp.builtins.push(computer_use_server(access));
                    }
                }
                (
                    scope,
                    session.mcp_title.clone(),
                    (disabled, session.disabled_built_in_mcp_tools.clone()),
                )
            };
            let mut servers = self.resolve_mcp_servers(&settings, thread_id, config, scope)?;
            if scope == McpScope::Local {
                super::super::user_mcp::prepare_relays(&mut servers, handle.lane())?;
            }
            if scope != McpScope::WslUnsupported {
                self.add_missing_builtins(
                    &mut mcp,
                    thread_id,
                    title.as_deref(),
                    config,
                    &policies,
                    scope == McpScope::WslRelay,
                )?;
            }
            {
                let mut state = lock_unpoisoned(&self.state);
                let session = state
                    .sessions
                    .get_mut(thread_id)
                    .filter(current)
                    .ok_or_else(stale)?;
                if mcp.crossagent_access.is_some() {
                    session.crossagent_access = mcp.crossagent_access;
                }
                if mcp.app_controls_access.is_some() {
                    session.app_controls_access = mcp.app_controls_access;
                }
                session.browser_access.extend(mcp.browser_access);
                if mcp.access.is_some() {
                    session.computer_use_access = mcp.access;
                }
            }
            return handle.start_mcp_turn(turn_id, prompt, config, &servers, &mcp.builtins);
        }
        handle.start_segmented_turn(turn_id, prompt, Some(config), segments)
    }
}

impl ThreadSessionInner {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn try_codex_command(
        &self,
        thread_id: &str,
        generation: ExecutionGeneration,
        handle: &Arc<dyn ProviderSessionHandle>,
        prompt: &str,
        segments: Option<&Value>,
        user_item_id: Option<&str>,
        config: &Value,
        active: bool,
    ) -> Option<bool> {
        if handle.lane() != RuntimeLane::CodexJsonRpc {
            return None;
        }
        let (action, objective) = codex_slash_command(prompt)?;
        if lock_unpoisoned(&self.state)
            .sessions
            .get(thread_id)
            .is_none_or(|session| session.generation != generation)
        {
            return Some(false);
        }
        let item_id = user_item_id
            .map(str::to_owned)
            .unwrap_or_else(|| format!("user-{}", Uuid::new_v4()));
        let mut payload = json!({"content": build_user_message_blocks(prompt, segments)});
        if let Some(model) = config.get("model").and_then(Value::as_str)
            && !model.is_empty()
        {
            payload["model"] = json!(model);
        }
        self.emit_runtime_event(
            thread_id,
            json!({
                "type": "item.started", "threadId": thread_id, "itemId": item_id,
                "itemType": "user_message", "payload": payload,
            }),
        );
        self.emit_runtime_event(thread_id, json!({
            "type": "item.completed", "threadId": thread_id, "itemId": item_id, "payload": payload,
        }));
        let error = if action == "compact" && active {
            Some("Codex can't compact the conversation while a turn is running. Send /compact again once it finishes.".to_owned())
        } else if action == "view" {
            None
        } else {
            handle.control_goal(action, objective).and_then(Result::err)
        };
        let wait_for_turn = error.is_none()
            && (action == "compact"
                || (matches!(action, "replace" | "resume") && config["mode"] != "plan"));
        if let Some(error) = error
            && lock_unpoisoned(&self.state)
                .sessions
                .get(thread_id)
                .is_some_and(|session| session.generation == generation)
        {
            self.emit_runtime_event(
                thread_id,
                json!({
                    "type": "error", "threadId": thread_id, "message": error,
                }),
            );
        }
        Some(wait_for_turn)
    }
}

pub(super) fn first_line_trimmed(text: &str) -> Option<String> {
    let first = text.lines().next()?.trim();
    if first.is_empty() {
        None
    } else {
        Some(first.to_owned())
    }
}

pub(super) fn has_attachment_segment(segments: Option<&Value>) -> bool {
    segments.and_then(Value::as_array).is_some_and(|arr| {
        arr.iter()
            .any(|seg| seg.get("kind").and_then(Value::as_str) == Some("attachment"))
    })
}

pub(super) fn attachment_count(segments: Option<&Value>) -> usize {
    segments.and_then(Value::as_array).map_or(0, |arr| {
        arr.iter()
            .filter(|seg| seg.get("kind").and_then(Value::as_str) == Some("attachment"))
            .count()
    })
}

pub(super) fn validate_sendable_input(
    prompt: &str,
    segments: Option<&Value>,
) -> Result<(), String> {
    if !prompt.is_empty() || has_attachment_segment(segments) {
        return Ok(());
    }
    Err("prompt or an attachment is required".to_owned())
}

pub(crate) fn format_prompt_from_segments(
    segments: Option<&Value>,
    fallback_prompt: &str,
) -> String {
    let Some(arr) = segments.and_then(Value::as_array) else {
        return fallback_prompt.to_owned();
    };
    if arr.is_empty() {
        return fallback_prompt.to_owned();
    }
    let mut out = String::new();
    for seg in arr {
        let kind = seg.get("kind").and_then(Value::as_str).unwrap_or("");
        match kind {
            "text" => {
                if let Some(content) = seg.get("content").and_then(Value::as_str) {
                    out.push_str(content);
                }
            }
            "file" | "attachment" => {
                if let Some(path) = seg.get("path").and_then(Value::as_str) {
                    if !out.is_empty() && !out.ends_with(char::is_whitespace) {
                        out.push(' ');
                    }
                    out.push('@');
                    out.push_str(path);
                }
            }
            "skill" => {
                if let Some(invocation) = seg.get("invocation").and_then(Value::as_str) {
                    if !out.is_empty() && !out.ends_with(char::is_whitespace) {
                        out.push(' ');
                    }
                    out.push_str(invocation);
                }
            }
            "mcp" => {
                if let Some(name) = seg.get("name").and_then(Value::as_str) {
                    if !out.is_empty() && !out.ends_with(char::is_whitespace) {
                        out.push(' ');
                    }
                    out.push('@');
                    out.push_str(name);
                }
            }
            "thread" => {
                if let Some(tid) = seg.get("threadId").and_then(Value::as_str) {
                    if !out.is_empty() && !out.ends_with(char::is_whitespace) {
                        out.push(' ');
                    }
                    out.push_str(&format!("@thread:{tid}"));
                }
            }
            "diff_comment" => {
                let path = seg.get("path").and_then(Value::as_str).unwrap_or("");
                let line = seg.get("lineNumber").and_then(Value::as_u64).unwrap_or(1);
                let body = seg.get("body").and_then(Value::as_str).unwrap_or("");
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push('\n');
                }
                out.push_str(&format!("{path}:{line}: {body}"));
            }
            _ => {}
        }
    }
    if out.is_empty() {
        fallback_prompt.to_owned()
    } else {
        out
    }
}

pub(super) fn build_user_message_blocks(prompt: &str, segments: Option<&Value>) -> Vec<Value> {
    if let Some(arr) = segments.and_then(Value::as_array)
        && !arr.is_empty()
    {
        let mut blocks = Vec::with_capacity(arr.len());
        for seg in arr {
            let kind = seg.get("kind").and_then(Value::as_str).unwrap_or("");
            match kind {
                "text" => {
                    let text = seg.get("content").and_then(Value::as_str).unwrap_or("");
                    blocks.push(json!({ "kind": "text", "text": text }));
                }
                "file" | "attachment" => {
                    let path = seg.get("path").and_then(Value::as_str).unwrap_or("");
                    let mut block = Map::new();
                    block.insert("kind".to_owned(), json!("file"));
                    block.insert("path".to_owned(), json!(path));
                    if let Some(mime) = seg.get("mimeType").and_then(Value::as_str) {
                        block.insert("mimeType".to_owned(), json!(mime));
                    }
                    blocks.push(Value::Object(block));
                }
                "skill" => {
                    let name = seg.get("name").and_then(Value::as_str).unwrap_or("");
                    let invocation = seg.get("invocation").and_then(Value::as_str).unwrap_or("");
                    blocks.push(json!({
                        "kind": "skill",
                        "name": name,
                        "invocation": invocation,
                    }));
                }
                "mcp" => {
                    let name = seg.get("name").and_then(Value::as_str).unwrap_or("");
                    blocks.push(json!({ "kind": "mcp", "name": name }));
                }
                "thread" => {
                    let tid = seg.get("threadId").and_then(Value::as_str).unwrap_or("");
                    let title = seg.get("title").and_then(Value::as_str).unwrap_or("");
                    blocks.push(json!({
                        "kind": "thread",
                        "threadId": tid,
                        "title": title,
                    }));
                }
                "diff_comment" => {
                    blocks.push(seg.clone());
                }
                _ => {}
            }
        }
        if !blocks.is_empty() {
            return blocks;
        }
    }
    vec![json!({ "kind": "text", "text": prompt })]
}

pub(super) fn collapse_to_single_line(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for part in text.split(&['\r', '\n'][..]) {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(trimmed);
    }
    out
}
