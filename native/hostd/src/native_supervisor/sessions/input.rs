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
        let mut config = payload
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
            interrupting,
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
            session.require_mention_tools(payload.get("segments"))?;
            config = crew_mcp::with_crew_tools(config, session.leads_crews);
            session.update_config(&config);
            if session.mcp_title.is_none()
                && let Some(title) = first_line_trimmed(prompt)
            {
                session.mcp_title = Some(title);
            }
            (
                session.presentation_mode,
                session.generation,
                session.send_status(),
                session.active_turn_id.clone(),
                session.pending_steer.is_some(),
                session
                    .terminal
                    .as_ref()
                    .and_then(TerminalRuntimeState::input),
                session.structured_handle.clone(),
                session.provider_id.clone(),
                session.interrupting.is_some(),
            )
        };

        let segments = self.inner.skill_segments(thread_id, segments);
        let formatted = if presentation == PresentationMode::Terminal {
            turn_prep::terminal_prompt(prompt, segments.as_ref(), true)
        } else {
            format_prompt_from_segments(segments.as_ref(), prompt)
        };
        let client_context = payload.get("clientContext").filter(|v| v.is_object());

        if presentation == PresentationMode::Terminal {
            let pty = pty_handle
                .ok_or_else(|| format!("Thread {thread_id} has no live terminal PTY."))?;
            let composer = super::super::providers::terminal_provider(&provider_id)
                .map_or(&Composer::DEFAULT, |terminal| &terminal.composer);
            let (formatted, _) =
                self.inner
                    .agent_input(thread_id, &formatted, segments.as_ref())?;
            return pty
                .submit(composer, &formatted, attachment_count(segments.as_ref()))
                .map_err(Into::into);
        }
        self.inner.expect_model_switch(thread_id, payload);
        let user_item_id = self.inner.expect_message(thread_id, payload);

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
                    Some(&user_item_id),
                    &config,
                    true,
                )
                .is_some()
            {
                return Ok(());
            }
            if let Some(turn_id) = active_turn_id.as_deref()
                && self.inner.try_native_steer(
                    thread_id,
                    &handle,
                    turn_id,
                    &formatted,
                    segments.as_ref(),
                    &config,
                    self.inner.turn_client_context(
                        thread_id,
                        &handle,
                        turn_id,
                        &formatted,
                        client_context,
                    ),
                    &user_item_id,
                )
            {
                return Ok(());
            }
            self.stage_pending_steer_slot(
                thread_id,
                generation,
                formatted,
                segments,
                config,
                client_context.cloned(),
                user_item_id,
            )?;
            self.inner
                .interrupt_for_steer(thread_id, &handle, active_turn_id.as_deref());
            return Ok(());
        }

        if has_pending_steer || interrupting {
            self.stage_pending_steer_slot(
                thread_id,
                generation,
                formatted,
                segments,
                config,
                client_context.cloned(),
                user_item_id,
            )?;
            self.inner.maybe_drain_pending_steer(thread_id);
            return Ok(());
        }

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
            client_context,
            Some(&user_item_id),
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
        client_context: Option<&Value>,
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
        self.inner.emit_user_message(
            thread_id,
            &item_id,
            prompt,
            segments,
            config.get("model").and_then(Value::as_str),
            automatic,
        );
        self.inner.publish_thread_state(&state_event);

        if is_steer_drain {
            self.inner.events.publish(json!({
                "type": "thread-pending-steer",
                "threadId": thread_id,
                "pending": Value::Null,
            }));
        }

        let (handoff, readable) = lock_unpoisoned(&self.inner.state)
            .sessions
            .get_mut(thread_id)
            .map_or((None, true), |session| {
                (
                    session.handoff_note.take(),
                    session.thread_mention_tools_available,
                )
            });
        let client_context =
            self.inner
                .turn_client_context(thread_id, &handle, turn_id, prompt, client_context);
        // Only a fork gets here with a mention it cannot follow; it starts on
        // the rest of what it was asked.
        let unreadable = (!readable)
            .then(|| turn_prep::mention_segments(segments, false))
            .flatten();
        let mut input = match &unreadable {
            Some(left) => turn_prep::prepare(
                &format_prompt_from_segments(Some(left), prompt),
                Some(left),
                client_context,
            ),
            None => turn_prep::prepare(prompt, segments, client_context),
        };
        if let Some(note) = handoff {
            // It goes with a skill or `/word` too: a later message would leave
            // the new agent answering this one blind. A command the session
            // answers itself takes no text, so the note waits for the next.
            if handle.accepts_turn_context(turn_id, &input.prompt) {
                input.append(&note);
            } else if let Some(session) = lock_unpoisoned(&self.inner.state)
                .sessions
                .get_mut(thread_id)
            {
                session.handoff_note = Some(note);
            }
        }
        if self
            .inner
            .takes_host_text(thread_id, &handle, turn_id, prompt)
            && let Some(note) = self.inner.take_repository_note(thread_id)
        {
            input.append(&note);
        }
        if let Err(err) = self.inner.start_structured_turn(
            &handle,
            thread_id,
            turn_id,
            &input.prompt,
            config,
            input.segments.as_ref(),
        ) {
            self.inner
                .mark_turn_dispatch_failed(thread_id, generation, turn_id, &err);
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
            session.require_mention_tools(segments)?;
            session
                .terminal
                .as_ref()
                .and_then(TerminalRuntimeState::input)
                .ok_or_else(|| format!("Thread {thread_id} has no live terminal PTY."))?
        };

        let segments = self.inner.skill_segments(thread_id, segments.cloned());
        let formatted = turn_prep::terminal_prompt(prompt, segments.as_ref(), true);
        let (formatted, _) = self
            .inner
            .agent_input(thread_id, &formatted, segments.as_ref())?;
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
            let queue_ev = guard.pause_follow_ups(thread_id);
            if (guard.pending_starts.contains_key(thread_id)
                || guard.rejected_resumes.contains_key(thread_id))
                && guard.sessions.get(thread_id).is_none_or(|session| {
                    session.presentation_mode == PresentationMode::Gui
                        && session.active_turn_id.is_none()
                })
            {
                guard.stopped_starts.insert(thread_id.to_owned());
                self.inner.agent_started.notify_all();
                drop(guard);
                if let Some(qev) = queue_ev {
                    self.inner.events.publish(qev);
                }
                return Ok(());
            }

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
            if active_turn.is_some() {
                session.stopped_turn_id.clone_from(&active_turn);
            }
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
                if structured.is_some() {
                    session.interrupting = Some(stop::PendingInterrupt::new(active_turn.clone()));
                }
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

        if let Some(handle) = structured_handle {
            if handle.stop_retires_session() {
                self.inner.close_stopped_session(thread_id, generation);
                return Ok(());
            }
            self.inner.watch_interrupt(thread_id);
            if let Err(error) = handle.interrupt(active_turn_id.as_deref()) {
                self.inner.forget_interrupt(thread_id);
                return Err(error);
            }
        } else if let Some(pty) = pty_handle {
            pty.write_input(b"\x03")?;
            self.inner.watch_terminal_interrupt(thread_id);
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
        let (prompt, segments) = self.with_inline_skills(thread_id, prompt, segments);
        let (prompt, segments) = self.agent_input(thread_id, &prompt, segments.as_ref())?;
        let (prompt, segments) = (prompt.as_str(), segments.as_ref());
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
            let (scope, title, policies, launched_in_wsl, provider_id, wsl_distro, app_routes) = {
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
                    session.wsl_launch,
                    session.provider_id.clone(),
                    session.wsl_distro.clone(),
                    session.app_routes.as_ref().map(|routes| routes.share()),
                )
            };
            // A chat in a distribution runs on without servers it cannot be
            // given, and says so when that set changes.
            let mut servers = if scope == McpScope::WslUnsupported && launched_in_wsl {
                let names = self.saved_mcp_names(&settings, thread_id, config)?;
                let unreported = lock_unpoisoned(&self.state)
                    .sessions
                    .get_mut(thread_id)
                    .filter(current)
                    .map(|session| {
                        let changed = session.omitted_mcp != names;
                        session.omitted_mcp.clone_from(&names);
                        (changed && !names.is_empty()).then(|| session.agent_kind.clone())
                    })
                    .ok_or_else(stale)?;
                if let Some(agent) = unreported {
                    let message =
                        super::super::providers::unreachable_in_wsl(&agent, "chat", &names, "");
                    self.emit_runtime_event(
                        thread_id,
                        super::launch_mcp::notice_warning(thread_id, &message),
                    );
                }
                Vec::new()
            } else {
                let mut locked = Vec::new();
                let agent = McpAgent {
                    provider_id: &provider_id,
                    wsl_distro: wsl_distro.as_deref(),
                };
                let servers = self.resolve_mcp_servers(
                    &settings,
                    thread_id,
                    config,
                    scope,
                    agent,
                    &mut locked,
                )?;
                let unreported = {
                    let mut state = lock_unpoisoned(&self.state);
                    let session = state
                        .sessions
                        .get_mut(thread_id)
                        .filter(current)
                        .ok_or_else(stale)?;
                    let changed = session.omitted_mcp != locked;
                    session.omitted_mcp.clone_from(&locked);
                    changed && !locked.is_empty()
                };
                if unreported {
                    let message = super::launch_mcp::locked_secret_warning("chat", &locked);
                    self.emit_runtime_event(
                        thread_id,
                        super::launch_mcp::notice_warning(thread_id, &message),
                    );
                }
                servers
            };
            if scope == McpScope::Local {
                if let Some(routes) = &app_routes {
                    routes.sync(&mut servers);
                }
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
            return handle.start_mcp_turn(
                turn_id,
                prompt,
                config,
                &servers,
                &mcp.builtins,
                segments,
            );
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
        self.emit_user_message(
            thread_id,
            &item_id,
            prompt,
            segments,
            config.get("model").and_then(Value::as_str),
            false,
        );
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
            self.pause_follow_ups(thread_id);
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
    let mut after_attachment = false;
    for seg in arr {
        let kind = seg.get("kind").and_then(Value::as_str).unwrap_or("");
        let follows_attachment = std::mem::replace(&mut after_attachment, kind == "attachment");
        match kind {
            "text" => {
                if let Some(content) = seg.get("content").and_then(Value::as_str) {
                    // Without a space the text would become part of the path.
                    if follows_attachment && !content.starts_with(char::is_whitespace) {
                        out.push(' ');
                    }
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
                    let source = if kind == "attachment" {
                        "attachment"
                    } else {
                        "mention"
                    };
                    let mut block = Map::new();
                    block.insert("kind".to_owned(), json!("file"));
                    block.insert("path".to_owned(), json!(path));
                    block.insert("source".to_owned(), json!(source));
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
