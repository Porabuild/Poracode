//! Starting and restoring thread sessions.

use super::super::mcp::RoutePlace;
use super::super::providers::{
    Composer, Distro, SessionIds, SessionScope, TerminalLaunchRequest, TerminalPreparation,
    TerminalSession,
};
use super::instance_launch::{InstanceLaunch, InstanceRequest, apply_instance};
use super::*;

/// One delegated child's place under the agent session limit.
pub(crate) struct DelegatedSlot(Arc<ThreadSessionInner>, String);

impl Drop for DelegatedSlot {
    fn drop(&mut self) {
        lock_unpoisoned(&self.0.state).delegated.remove(&self.1);
    }
}

/// Refuse one more agent session when the host's `limit` is taken. `thread_id`
/// is the session being started, which may replace its own.
fn admit_one(state: &SessionsState, thread_id: &str, limit: u64) -> Result<(), String> {
    let pending = state
        .pending_starts
        .keys()
        .filter(|id| !state.sessions.contains_key(*id))
        .count();
    let active = state
        .sessions
        .keys()
        .filter(|id| id.as_str() != thread_id)
        .count();
    let taken = active + pending + state.delegated.len();
    if limit != 0 && u64::try_from(taken).unwrap_or(u64::MAX) >= limit {
        return Err(format!(
            "host_resource_busy: Active agent session limit ({limit}) reached."
        ));
    }
    Ok(())
}

impl ThreadSessionService {
    pub(super) fn ensure_thread_running(
        &self,
        payload: &Value,
    ) -> Result<Value, ThreadCommandError> {
        let thread_id = req_str(payload, "threadId")?;
        if has_reopen_input_or_switch(payload) {
            return Err(
                "Thread reopen requires an existing id and no new input or provider switch."
                    .to_owned()
                    .into(),
            );
        }

        let already_live = {
            let guard = lock_unpoisoned(&self.inner.state);
            guard
                .sessions
                .get(thread_id)
                .is_some_and(|s| s.status != ThreadStatus::Inactive)
        };
        if already_live {
            return Ok(json!({ "threadId": thread_id }));
        }

        let needs_hydration = !payload.get("agentKind").is_some_and(|v| v.is_string())
            || !payload.get("config").is_some_and(|v| v.is_object())
            || !payload
                .get("projectLocation")
                .is_some_and(|v| v.is_object());
        if !needs_hydration {
            return self.start_thread(payload, false);
        }

        let persisted = self
            .inner
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|e| e.message)?;
        if persisted.is_null() {
            return Err(format!("Thread \"{thread_id}\" not found.").into());
        }
        let project_id = persisted
            .get("projectId")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("Thread \"{thread_id}\" is missing projectId."))?;
        let project = self
            .inner
            .db
            .execute_op("read_project", &json!({ "id": project_id }))
            .map_err(|e| e.message)?;
        if project.is_null() {
            return Err(format!("Project \"{project_id}\" not found.").into());
        }

        let mut hydrated = payload.as_object().cloned().unwrap_or_default();
        hydrated
            .entry("projectLocation".to_owned())
            .or_insert_with(|| {
                match persisted
                    .get("worktreePath")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    Some(wp) => apply_reopen_worktree_location(&project["location"], wp),
                    None => project["location"].clone(),
                }
            });
        hydrated.entry("agentKind".to_owned()).or_insert_with(|| {
            persisted
                .get("agentKind")
                .cloned()
                .unwrap_or_else(|| json!("claude"))
        });
        hydrated.entry("config".to_owned()).or_insert_with(|| {
            persisted
                .get("config")
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| json!({}))
        });
        if !hydrated.contains_key("agentInstanceId")
            && let Some(inst) = persisted.get("agentInstanceId").filter(|v| !v.is_null())
        {
            hydrated.insert("agentInstanceId".to_owned(), inst.clone());
        }
        if !hydrated.contains_key("sessionRef")
            && let Some(sref) = persisted.get("sessionRef").filter(|v| v.is_object())
        {
            hydrated.insert("sessionRef".to_owned(), sref.clone());
        }
        if !hydrated.contains_key("presentationMode")
            && let Some(mode) = persisted.get("presentationMode").and_then(Value::as_str)
        {
            hydrated.insert("presentationMode".to_owned(), json!(mode));
        }
        if !hydrated.contains_key("canResumeWithConfig")
            && let Some(can_resume) = persisted
                .get("canResumeWithConfig")
                .and_then(Value::as_bool)
        {
            hydrated.insert("canResumeWithConfig".to_owned(), json!(can_resume));
        }
        self.start_thread(&Value::Object(hydrated), false)
    }

    /// Refuses a start in a thread or project that is being removed.
    pub(super) fn refuse_removed(&self, thread_id: &str, payload: &Value) -> Result<(), String> {
        let stored;
        let project = match payload["projectId"].as_str() {
            Some(id) => Some(id),
            None => {
                stored = self
                    .inner
                    .db
                    .execute_op("read_thread", &json!({ "id": thread_id }))
                    .map_err(|error| error.message)?;
                stored["projectId"].as_str()
            }
        };
        match self.inner.db.removals().refused_start(thread_id, project) {
            Some((_, message)) => Err(message.to_owned()),
            None => Ok(()),
        }
    }

    /// Shows a chat as working while the agent that answers it still opens.
    fn publish_starting_turn(&self, thread_id: &str, generation: ExecutionGeneration) {
        let state = lock_unpoisoned(&self.inner.state)
            .sessions
            .get_mut(thread_id)
            .filter(|session| session.generation == generation)
            .map(|session| {
                session.attention = ThreadAttention::Working;
                session.thread_state_event(false)
            });
        if let Some(mut state) = state {
            state["status"] = json!(ThreadStatus::Working.as_str());
            self.inner.publish_thread_state(&state);
        }
    }

    /// The developer switch that turns off what a CLI's own tools report.
    fn tool_reports_disabled(&self) -> bool {
        crate::settings_authority::read_compat_shared_object(
            self.inner.settings.as_deref(),
            Some(&self.inner.db),
        )
        .is_ok_and(|(document, _)| document["disableCliHookPlugin"] == true)
    }

    #[cfg(test)]
    pub(super) fn admit_agent_start(
        &self,
        thread_id: &str,
        cwd: &str,
    ) -> Result<(AgentStartGuard<'_>, Value), String> {
        self.admit_launch(thread_id, cwd, None)
    }

    fn admit_launch(
        &self,
        thread_id: &str,
        cwd: &str,
        retry: Option<ExecutionGeneration>,
    ) -> Result<(AgentStartGuard<'_>, Value), String> {
        let (document, limit) = self.session_limit()?;
        let mut state = lock_unpoisoned(&self.inner.state);
        if state.pending_starts.contains_key(thread_id) {
            return Err(failed_start::ALREADY_STARTING.to_owned());
        }
        if let Some(generation) = retry {
            if state.rejected_resumes.get(thread_id) != Some(&generation)
                || state.sessions.contains_key(thread_id)
                || self.inner.disposed.load(Ordering::Acquire)
            {
                return Err(failed_start::SESSION_REPLACED.to_owned());
            }
            if state.stopped_starts.contains(thread_id) {
                return Err(failed_start::STOPPED_BEFORE_OPEN.to_owned());
            }
        }
        admit_one(&state, thread_id, limit)?;
        if retry.is_none() {
            state.rejected_resumes.remove(thread_id);
            state.stopped_starts.remove(thread_id);
        }
        state
            .pending_starts
            .insert(thread_id.to_owned(), cwd.to_owned());
        Ok((AgentStartGuard(&self.inner, thread_id.to_owned()), document))
    }

    /// A delegated child's place under the same limit, held until dropped.
    pub(crate) fn admit_delegated(&self, child_id: &str) -> Result<DelegatedSlot, String> {
        let (_, limit) = self.session_limit()?;
        let mut state = lock_unpoisoned(&self.inner.state);
        admit_one(&state, child_id, limit)?;
        state.delegated.insert(child_id.to_owned());
        Ok(DelegatedSlot(Arc::clone(&self.inner), child_id.to_owned()))
    }

    /// The shared settings and their agent session limit, 0 for none.
    fn session_limit(&self) -> Result<(Value, u64), String> {
        let (document, _) = crate::settings_authority::read_compat_shared_object(
            self.inner.settings.as_deref(),
            Some(&self.inner.db),
        )
        .map_err(|_| "host_resource_policy_unavailable".to_owned())?;
        let limit = super::super::generation::admission_limit(&document, "maxActiveAgentSessions")?;
        Ok((document, limit))
    }

    pub(crate) fn dispatch_thread_command(
        &self,
        method: &str,
        payload: &Value,
    ) -> Result<Value, ThreadCommandError> {
        if self.inner.disposed.load(Ordering::Acquire) {
            return Err("Thread session service has shut down.".to_owned().into());
        }
        self.with_mention_grant(payload, || match method {
            "startThread" => self.start_thread(payload, false),
            "ensureThreadRunning" => self.ensure_thread_running(payload),
            "sendThreadInput" => self
                .with_activity(payload, || self.send_thread_input(payload))
                .map(|()| Value::Null),
            _ => Err(format!("Unknown thread command: {method}").into()),
        })
    }

    /// Lets the agent read the other hosts' threads this message mentions.
    pub(super) fn with_mention_grant<T, E: From<String>>(
        &self,
        payload: &Value,
        run: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        let grant = self.inner.events.relay.stage(&self.inner.db, payload)?;
        let result = run();
        if let Some(grant_id) = grant {
            let action = if result.is_ok() { "activate" } else { "revoke" };
            self.inner
                .db
                .execute_op(
                    "cross_host_grants",
                    &json!({
                        "action":action,"receivingThreadId":payload["threadId"],"grantId":grant_id
                    }),
                )
                .map_err(|e| e.message)?;
        }
        result
    }

    pub(super) fn start_thread(
        &self,
        payload: &Value,
        controlled: bool,
    ) -> Result<Value, ThreadCommandError> {
        self.start_if_current(payload, controlled, None)
    }

    pub(super) fn start_if_current(
        &self,
        payload: &Value,
        controlled: bool,
        retry: Option<ExecutionGeneration>,
    ) -> Result<Value, ThreadCommandError> {
        let requested = payload["threadId"].as_str();
        if !controlled && let Some(thread_id) = requested {
            self.assert_unowned(thread_id)?;
        }
        let replacing = requested.is_some_and(|id| self.has_session(id));
        // One id for the message, whether the start delivers it or fails.
        let mut payload = payload.clone();
        if starts_with_message(&payload) {
            payload["userMessageItemId"] = json!(message_item_id(&payload));
        }
        self.launch_thread(&payload, retry)
            .map_err(|error| self.settle_failed_start(&payload, replacing, error))
    }

    fn launch_thread(
        &self,
        payload: &Value,
        retry: Option<ExecutionGeneration>,
    ) -> Result<Value, ThreadCommandError> {
        let thread_id = payload
            .get("threadId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        let agent_kind = req_str(payload, "agentKind")?.trim().to_owned();
        if agent_kind.is_empty() {
            return Err("agentKind is required".to_owned().into());
        }
        let agent_instance_id = payload
            .get("agentInstanceId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned);

        let presentation_mode = PresentationMode::parse(payload.get("presentationMode"))?;
        let has_provider_switch = payload.get("providerSwitch").is_some_and(|v| !v.is_null());
        let has_session_ref = payload.get("sessionRef").is_some_and(|v| !v.is_null());
        if has_provider_switch {
            if has_session_ref {
                return Err(
                    "A provider switch cannot resume the previous provider's session."
                        .to_owned()
                        .into(),
                );
            }
            if presentation_mode != PresentationMode::Gui {
                return Err("An in-place provider switch requires GUI presentation."
                    .to_owned()
                    .into());
            }
        }

        let config = payload
            .get("config")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or_else(|| "config must be an object".to_owned())?;
        let prompt = payload
            .get("prompt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let segments = payload.get("segments").filter(|v| v.is_array()).cloned();
        let cwd = resolve_project_cwd(payload)?;
        let (cols, rows) = parse_initial_size(payload.get("initialSize"))?;
        let resume_session_id = payload
            .pointer("/sessionRef/providerSessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let initial_session_ref = payload.get("sessionRef").filter(|v| v.is_object()).cloned();

        let resolve_target = match agent_instance_id.as_deref() {
            Some(instance_id) if !agent_kind.contains(':') => {
                format!("{agent_kind}:{instance_id}")
            }
            _ => agent_kind.clone(),
        };
        let launch_plan = self
            .inner
            .backend
            .dispatcher()
            .resolve(&resolve_target)
            .map(|plan| match presentation_mode {
                PresentationMode::Gui => super::super::providers::structured_session_plan(
                    plan,
                    config["runtimeVariant"].as_str(),
                    resume_session_id.as_deref(),
                ),
                PresentationMode::Terminal => plan,
            })
            .map_err(|err| err.to_string());
        if launch_plan
            .as_ref()
            .is_ok_and(|plan| plan.provider_id == "codex")
            && (payload["projectLocation"]["kind"] == "wsl"
                || config["executionEnvironment"]["kind"] == "wsl")
        {
            validate_codex_wsl_overrides(&parse_env_map(payload.get("env")))?;
        }
        if presentation_mode == PresentationMode::Gui
            && let Err(err) = &launch_plan
        {
            return Err(ThreadCommandError::LaunchFailed(err.clone()));
        }

        // Validate the launch before retiring the incumbent session.
        let (_admission, settings) = self.admit_launch(&thread_id, &cwd, retry)?;
        // Checked once admitted: a removal registers first, then waits for
        // admitted starts before it closes the thread.
        self.refuse_removed(&thread_id, payload)?;
        self.record_thread_started(&thread_id, payload);
        let (driver, instance_id) = split_provider_instance_parts(&resolve_target);
        let instance = if let Some(id) = instance_id {
            if (matches!(driver, "codex" | "claude")
                || super::super::providers::profile_launch::profile_provider(driver).is_some())
                && (agent_instance_id
                    .as_deref()
                    .is_some_and(|explicit| explicit != id)
                    || launch_plan.is_err())
            {
                return Err(ThreadCommandError::LaunchFailed(
                    "The selected provider profile could not be resolved.".into(),
                ));
            }
            if let Ok(plan) = &launch_plan {
                super::launch_profile::sidecar_runs_in_wsl(
                    plan,
                    &payload["projectLocation"],
                    &config,
                    &cwd,
                )?;
            }
            self.resolve_profile_launch(
                driver,
                id,
                &settings,
                &payload["projectLocation"],
                &config,
                !parse_string_array(payload.get("argsOverride")).is_empty(),
            )?
        } else {
            None
        };
        let policies = extract_mcp_policies(payload, &settings);
        let leads_crews = self.inner.leads_crews(
            &agent_kind,
            driver,
            &payload["projectLocation"],
            presentation_mode,
            &policies.0,
        );
        let config = super::crew_mcp::with_crew_tools(config, leads_crews);
        self.inner
            .crew_edits
            .located(&thread_id, &payload["projectLocation"]);
        let mut mcp = LaunchMcp::default();
        let terminal = launch_plan
            .as_ref()
            .ok()
            .and_then(|plan| super::super::providers::terminal_provider(&plan.provider_id));
        let prepared = terminal.is_some_and(|terminal| terminal.prepare.is_some());
        if let Ok(plan) = &launch_plan
            && (presentation_mode == PresentationMode::Gui
                || prepared
                || terminal.is_some_and(|terminal| terminal.attach.is_some()))
        {
            let wsl = payload["projectLocation"]["kind"] == "wsl"
                || config["executionEnvironment"]["kind"] == "wsl";
            let takes = terminal
                .filter(|_| !presentation_mode.is_gui())
                .map(|terminal| terminal.wsl_mcp);
            let scope = launch_scope(
                wsl,
                super::super::subagent_runs::wsl_distro(&payload["projectLocation"], &config)
                    .is_some(),
                takes,
                plan.lane,
                &plan.provider_id,
            );
            let surface = if presentation_mode.is_gui() {
                "chat"
            } else {
                "terminal session"
            };
            // A session starts without the servers it cannot be given.
            if scope == McpScope::WslUnsupported {
                mcp.omitted = self.inner.saved_mcp_names(&settings, &thread_id, &config)?;
                if !mcp.omitted.is_empty() {
                    mcp.warning = Some(super::super::providers::unreachable_in_wsl(
                        &agent_kind,
                        surface,
                        &mcp.omitted,
                        "",
                    ));
                }
            } else {
                mcp.users = self.inner.resolve_mcp_servers(
                    &settings,
                    &thread_id,
                    &config,
                    scope,
                    McpAgent {
                        provider_id: &plan.provider_id,
                        wsl_distro: (scope == McpScope::WslRelay)
                            .then(|| {
                                super::super::subagent_runs::wsl_distro(
                                    &payload["projectLocation"],
                                    &config,
                                )
                            })
                            .flatten()
                            .as_deref(),
                    },
                    &mut mcp.omitted,
                )?;
                if !mcp.omitted.is_empty() {
                    mcp.warning = Some(locked_secret_warning(surface, &mcp.omitted));
                }
            }
            let relayed_target = if scope == McpScope::WslRelay
                && (takes.is_some() || takes_stdio_at_open(plan.lane))
            {
                super::super::wsl_launch::WslTarget::select(
                    &payload["projectLocation"],
                    &config,
                    &cwd,
                )?
            } else {
                None
            };
            // A chat's saved servers, and those of an agent that shares its
            // connections, are reached through the host where it can be.
            if (presentation_mode.is_gui() || shares_mcp_connections(plan.lane))
                && (scope == McpScope::Local || relayed_target.is_some())
            {
                let place = match &relayed_target {
                    Some(target) => RoutePlace {
                        cwd: target.cwd.clone(),
                        wsl_distro: Some(target.distro.clone()),
                    },
                    None => RoutePlace {
                        cwd: cwd.clone(),
                        wsl_distro: None,
                    },
                };
                self.inner
                    .route_apps(&mut mcp, &thread_id, plan.lane, place);
            }
            if !wsl && (presentation_mode.is_gui() || plan.provider_id != "codex") {
                super::super::user_mcp::prepare_relays(&mut mcp.users, plan.lane)?;
            }
            if scope != McpScope::WslUnsupported {
                self.inner.add_missing_builtins(
                    &mut mcp,
                    &thread_id,
                    first_line_trimmed(&prompt).as_deref(),
                    &config,
                    &policies,
                    wsl,
                )?;
            }
            if let Some(access) = &mcp.app_controls_access
                && let Some(limit) =
                    super::super::detection_usage::find_detection_spec(&plan.provider_id)
                        .and_then(|spec| spec.app_controls_timeout_ms)
            {
                access.limit_blocking_call(limit);
            }
            if let Some(target) = relayed_target {
                mcp.relay_into_wsl(
                    &target.distro,
                    &target.cwd,
                    takes == Some(super::super::providers::WslMcp::AllRelayed),
                    &agent_kind,
                    surface,
                );
                mcp.wsl = takes.map(|_| target);
            }
        }
        // Refused before the earlier session is given up. A fork reads its
        // source through a mention it did not type, so it starts without it.
        if launch_plan.is_ok()
            && turn_prep::has_thread_mention(segments.as_ref())
            && payload["mentionHandoff"] != true
            && !offers_read_thread(mcp.app_controls_access.is_some(), &policies.1)
        {
            if has_provider_switch || self.has_session(&thread_id) {
                return Err(turn_prep::MENTION_TOOLS_UNAVAILABLE.to_owned().into());
            }
            return Err(ThreadCommandError::ReadUnavailable);
        }
        let agent_settings = super::launch_profile::effective_agent_settings(
            &settings,
            &agent_kind,
            super::super::subagent_runs::wsl_distro(&payload["projectLocation"], &config)
                .as_deref(),
        );
        let sdk_sign_in = match &launch_plan {
            Ok(plan) => self.sdk_sign_in(
                plan,
                instance.as_ref(),
                &settings,
                &payload["projectLocation"],
                &config,
                &cwd,
            )?,
            Err(_) => None,
        };
        let repositories = self.launch_repositories(&thread_id, payload);
        // Provider switches never carry a `resume_session_id`, so a fresh
        // session (including after a provider switch) gets memory while a true
        // resume avoids duplicate `<poracode_memory>` re-injection.
        let include_memory = resume_session_id.is_none();
        let launch_instructions = (presentation_mode == PresentationMode::Gui)
            .then(|| {
                super::launch_instructions::LaunchInstructions::prepare(
                    &self.inner.db,
                    &settings,
                    &thread_id,
                    payload,
                    repositories,
                    include_memory,
                )
            })
            .transpose()?
            .flatten();
        drop(settings);

        let generation = new_generation();
        let session_id = Uuid::new_v4().to_string();
        let started_at_ms = now_ms();

        let skill_location = super::skill_prompts::skill_location(payload, &cwd);
        self.prepare_skills(&agent_kind, &skill_location, payload, instance.as_ref());
        let segments = self.launch_skill_segments(
            &thread_id,
            &agent_kind,
            &skill_location,
            &config,
            presentation_mode == PresentationMode::Terminal,
            segments,
        );

        match presentation_mode {
            PresentationMode::Gui => {
                let replacing = self.has_session(&thread_id) || has_provider_switch;
                if !self.retire_for_replacement(&thread_id, has_provider_switch)? {
                    return Err(ThreadCommandError::RetirementUnconfirmed(
                        failed_start::RETIREMENT_UNCONFIRMED.to_owned(),
                    ));
                }
                self.start_gui_session(
                    replacing,
                    thread_id,
                    session_id,
                    agent_kind,
                    config,
                    prompt,
                    segments,
                    cwd,
                    resume_session_id,
                    initial_session_ref,
                    launch_plan?,
                    instance,
                    generation,
                    started_at_ms,
                    payload,
                    agent_settings,
                    sdk_sign_in,
                    policies,
                    leads_crews,
                    mcp,
                    launch_instructions,
                )
            }
            PresentationMode::Terminal => {
                // Before anything below can run the CLI or end a live session.
                self.inner.backend.launch_guard().check("thread-pty")?;
                let resolved_plan = launch_plan.ok();
                let provider = resolved_plan
                    .as_ref()
                    .map_or("", |plan| plan.provider_id.as_str());
                let command = terminal_command(resolved_plan.as_ref(), provider, payload);
                let wsl = payload["projectLocation"]["kind"] == "wsl"
                    || config["executionEnvironment"]["kind"] == "wsl";
                let hooks = super::super::providers::terminal_provider(provider)
                    .filter(|_| !wsl && payload["commandOverride"].as_str().is_none())
                    .filter(|terminal| {
                        terminal.takes_hooks
                            || self.inner.hook_plugins().installed_for_launch(provider)
                    })
                    .and_then(|_| self.inner.hook_launch(provider, &thread_id));
                let mcp_warning = mcp.warning.take();
                // Attaching can run the CLI, so it gets the install the terminal
                // will run. The launch itself reports a refused one.
                let command = if wsl {
                    command
                } else {
                    super::super::detection::providers::launch_command(provider, &command, None)
                        .unwrap_or(command)
                };
                let mut own_env = instance
                    .as_ref()
                    .map(|instance| instance.env.clone())
                    .unwrap_or_default();
                own_env.extend(parse_env_map(payload.get("env")));
                let place = (cwd.as_str(), &own_env);
                let terminal_mcp =
                    TerminalMcpLaunch::prepare(provider, &command, place, &config, hooks, mcp)?;
                if !self.retire_thread_runtime(&thread_id)? {
                    return Err(ThreadCommandError::RetirementUnconfirmed(
                        failed_start::RETIREMENT_UNCONFIRMED.to_owned(),
                    ));
                }
                let started = self.start_terminal_session(
                    thread_id.clone(),
                    session_id,
                    agent_kind,
                    config,
                    prompt,
                    segments,
                    cwd,
                    cols,
                    rows,
                    initial_session_ref,
                    resolved_plan,
                    instance,
                    generation,
                    started_at_ms,
                    payload,
                    policies,
                    leads_crews,
                    terminal_mcp,
                    &agent_settings,
                )?;
                // After the launch, so a failed start reports only its error.
                if let Some(message) = mcp_warning {
                    self.inner
                        .emit_runtime_event(&thread_id, notice_warning(&thread_id, &message));
                }
                Ok(started)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn start_gui_session(
        &self,
        replacing: bool,
        thread_id: String,
        session_id: String,
        agent_kind: String,
        mut config: Value,
        prompt: String,
        segments: Option<Value>,
        cwd: String,
        resume_session_id: Option<String>,
        initial_session_ref: Option<Value>,
        launch_plan: RuntimeLaunchPlan,
        instance: Option<AgentInstanceLaunch>,
        generation: ExecutionGeneration,
        started_at_ms: u64,
        payload: &Value,
        agent_settings: Value,
        sdk_sign_in: Option<BTreeMap<String, String>>,
        policies: ExtractedMcpPolicies,
        leads_crews: bool,
        mcp: LaunchMcp,
        launch_instructions: Option<super::launch_instructions::LaunchInstructions>,
    ) -> Result<Value, ThreadCommandError> {
        let (disabled_servers, disabled_tools) = policies;
        let LaunchMcp {
            access: computer_use_access,
            app_controls_access,
            crossagent_access,
            browser_access,
            builtins: mcp_servers,
            users: user_mcp_servers,
            app_routes,
            files: relay_files,
            warning: mcp_warning,
            omitted: omitted_mcp,
            wsl: _,
        } = mcp;
        let agent_process_cwd = instance.as_ref().and_then(|i| i.fixed_cwd.clone());
        let InstanceLaunch {
            model,
            command_override,
            args_override,
            args_prefix,
            args_suffix,
            env,
            sidecar_profile_env,
            local_profile,
            local_claude,
        } = apply_instance(
            &mut config,
            InstanceRequest {
                instance,
                plan: &launch_plan,
                thread_id: &thread_id,
                command_override: payload
                    .get("commandOverride")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
                args_override: parse_string_array(payload.get("argsOverride")),
                collected_env: self.inner.collect_host_env(&payload["projectLocation"]),
                payload_env: parse_env_map(payload.get("env")),
                sdk_sign_in,
            },
        )?;
        let approval_policy = config
            .get("approvalPolicy")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let sandbox_mode = config
            .get("sandboxMode")
            .and_then(Value::as_str)
            .map(str::to_owned);

        let provider_id = launch_plan.provider_id.clone();
        let instance_id = launch_plan.instance_id.clone();

        let registration = SupervisorSessionRegistration {
            thread_id: thread_id.clone(),
            provider_id: provider_id.clone(),
            instance_id,
            runtime_lane: launch_plan.lane,
            generation,
            started_at_ms,
        };
        self.inner
            .sessions_registry
            .register(registration)
            .map_err(|err| err.to_string())?;

        let mcp_title = first_line_trimmed(&prompt);
        let can_resume = initial_session_ref.is_some()
            || payload
                .get("canResumeWithConfig")
                .and_then(Value::as_bool)
                .unwrap_or(false);
        let initial_provider_sid = initial_session_ref
            .as_ref()
            .and_then(|sr| sr.get("providerSessionId"))
            .and_then(Value::as_str)
            .map(str::to_owned);

        let mut record = LiveThreadSession {
            cwd: cwd.clone(),
            skill_location: super::skill_prompts::skill_location(payload, &cwd),
            wsl_distro: (cfg!(windows) && supports_wsl_relay(launch_plan.lane, &provider_id))
                .then(|| {
                    super::super::subagent_runs::wsl_distro(&payload["projectLocation"], &config)
                })
                .flatten(),
            wsl_launch: payload["projectLocation"]["kind"] == "wsl"
                || config["executionEnvironment"]["kind"] == "wsl",
            // The sidecar reads turn files on the host.
            agent_wsl: (launch_plan.lane != RuntimeLane::NodeSidecar)
                .then(|| {
                    super::super::wsl_launch::WslTarget::select(
                        &payload["projectLocation"],
                        &config,
                        &cwd,
                    )
                })
                .transpose()?
                .flatten(),
            thread_id: thread_id.clone(),
            session_id: session_id.clone(),
            agent_kind: agent_kind.clone(),
            provider_id: provider_id.clone(),
            presentation_mode: PresentationMode::Gui,
            generation,
            status: ThreadStatus::Launching,
            attention: ThreadAttention::None,
            config: config.clone(),
            launch_config: Some(config.clone()),
            session_ref: initial_session_ref,
            can_resume_with_config: can_resume,
            error_message: None,
            persistence_failed: false,
            thread_status_source: "server",
            has_cli_hook_plugin_activity: false,
            terminal_interrupt: Default::default(),
            slash_commands: None,
            session_config_options: Some(Value::Null),
            thread_mention_tools_available: false,
            handoff_note: None,
            repository_note: None,
            mcp_title,
            launch_instructions,
            launch_instructions_turn: None,
            computer_use_access,
            app_controls_access,
            crossagent_access,
            browser_access,
            app_routes,
            disabled_built_in_mcp_servers: disabled_servers,
            leads_crews,
            disabled_built_in_mcp_tools: disabled_tools,
            active_turn_id: None,
            last_completed_event_turn_id: None,
            open_items: BTreeMap::new(),
            pending_steer: None,
            interrupting: None,
            stopped_turn_id: None,
            structured_handle: None,
            terminal: None,
            pending_requests: BTreeMap::new(),
            voice_connection: None,
            background_tasks: Vec::new(),
            _relay_files: relay_files,
            omitted_mcp,
        };

        record.thread_mention_tools_available = record.cross_host_thread_reads_available();
        // A switch within a chat keeps the transcript; the new provider reads it.
        let handoff_from = payload["providerSwitch"]
            .as_object()
            .filter(|switch| switch.get("contextStrategy") == Some(&json!("thread-transcript")))
            .and_then(|switch| switch.get("fromAgentKind"))
            .and_then(Value::as_str);
        let transcript_unreadable =
            handoff_from.is_some() && !record.thread_mention_tools_available;
        record.handoff_note = handoff_from
            .filter(|_| record.thread_mention_tools_available)
            .map(|from| turn_prep::provider_handoff_note(&thread_id, from));
        let agent_label = record.agent_kind.clone();

        {
            let mut guard = lock_unpoisoned(&self.inner.state);
            guard.sessions.insert(thread_id.clone(), record);
            if let Some(sid) = initial_provider_sid.as_deref() {
                guard.index_session_ref(&thread_id, None, Some(sid));
            }
        }

        let lane = launch_plan.lane;
        let live_agent_settings = self.live_agent_settings(
            &agent_label,
            super::super::subagent_runs::wsl_distro(&payload["projectLocation"], &config),
        );
        let mut extra = build_provider_extra(payload, &config);
        extra["localClaude"] = json!(local_claude);
        if let Some(cwd) = agent_process_cwd {
            extra["agentProcessCwd"] = json!(cwd);
        }
        extra["agentSettings"] = super::launch_profile::without_secrets(agent_settings);
        if let Some(profile) = local_profile {
            extra["codexLocalProfile"] = profile;
        }
        let session_config = ProviderSessionConfig {
            restricted_mcp: false,
            provider_id,
            thread_id: thread_id.clone(),
            session_id,
            launch_plan: Some(launch_plan),
            cwd,
            wsl: None,
            model,
            resume_session_id,
            command_override,
            args_override: (!args_override.is_empty()).then_some(args_override),
            args_prefix,
            args_suffix,
            env,
            sidecar_profile_env,
            approval_mode: approval_policy,
            sandbox_mode,
            reasoning_effort: config
                .get("effort")
                .or_else(|| config.get("reasoningEffort"))
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .map(str::to_owned),
            mcp_servers,
            user_mcp_servers,
            live_agent_settings: Some(live_agent_settings),
            extra,
            client_name: "poracode".to_owned(),
            client_version: env!("CARGO_PKG_VERSION").to_owned(),
        };

        let sink: Arc<dyn ProviderEventSink> = Arc::new(SessionProviderSink {
            inner: Arc::downgrade(&self.inner),
            thread_id: thread_id.clone(),
            generation,
        });

        let formatted = format_prompt_from_segments(segments.as_ref(), &prompt);
        let has_sendable = !formatted.is_empty() || has_attachment_segment(segments.as_ref());
        let runs_turn = lane != RuntimeLane::CodexJsonRpc || codex_slash_command(&prompt).is_none();
        let user_item_id = has_sendable.then(|| self.inner.expect_message(&thread_id, payload));
        let automatic = payload["automaticPrompt"] == true;
        let switch = &payload["providerSwitch"];
        // Opening can take a while or fail, so the message is recorded first and
        // its turn counts from here. A new provider's divider goes above it and
        // has to wait.
        if !switch.is_object() {
            self.inner.expect_model_switch(&thread_id, payload);
            if let Some(item_id) = &user_item_id {
                self.inner.emit_user_message(
                    &thread_id,
                    item_id,
                    &formatted,
                    segments.as_ref(),
                    config["model"].as_str(),
                    automatic,
                );
                if runs_turn {
                    self.publish_starting_turn(&thread_id, generation);
                }
            }
        }

        let handle = match self.inner.backend.open_session(session_config, sink) {
            Ok(h) => h,
            Err(err) => {
                if !self.cleanup_failed_start(&thread_id, generation) {
                    return Err(failed_start::SESSION_REPLACED.to_owned().into());
                }
                // A switch gives up the chat's previous provider, even a stopped one.
                if replacing {
                    return Err(err.into());
                }
                if self.inner.backend.execd().thread_scopes_clear(&thread_id) {
                    return Err(ThreadCommandError::LaunchFailed(err));
                }
                return Err(err.into());
            }
        };

        let mut initial_state_event: Option<Value> = None;
        let mut handle_to_close_if_stale: Option<Arc<dyn ProviderSessionHandle>> = None;
        {
            let mut guard = lock_unpoisoned(&self.inner.state);
            if let Some(session) = guard.sessions.get_mut(&thread_id)
                && session.generation == generation
            {
                session.structured_handle = Some(Arc::clone(&handle));
                if session.status == ThreadStatus::Launching {
                    session.status = ThreadStatus::Idle;
                    session.attention = ThreadAttention::None;
                    let _ = self.inner.sessions_registry.update_state(
                        &thread_id,
                        generation,
                        ThreadStatus::Idle,
                        ThreadAttention::None,
                        now_ms(),
                    );
                }
                initial_state_event = Some(session.thread_state_event(false));
            } else {
                handle_to_close_if_stale = Some(handle.clone());
            }
        }
        if let Some(stale) = handle_to_close_if_stale {
            let _ = stale.close();
            return Err(failed_start::SESSION_REPLACED.to_owned().into());
        }

        if switch.is_object() {
            self.inner
                .emit_provider_handoff(&thread_id, switch, &agent_label);
        }

        let fork_unreadable = payload["mentionHandoff"] == true
            && turn_prep::has_thread_mention(segments.as_ref())
            && !lock_unpoisoned(&self.inner.state)
                .sessions
                .get(&thread_id)
                .is_some_and(|session| session.thread_mention_tools_available);
        let delivered = if !has_sendable {
            Ok(())
        } else if lock_unpoisoned(&self.inner.state)
            .stopped_starts
            .remove(&thread_id)
        {
            Err("Thread was stopped before the prompt was delivered.".to_owned())
        } else {
            let turn_id = Uuid::new_v4().to_string();
            self.dispatch_structured_turn(
                &thread_id,
                generation,
                &turn_id,
                &formatted,
                segments.as_ref(),
                &config,
                payload.get("clientContext").filter(|v| v.is_object()),
                user_item_id.as_deref(),
                automatic,
                false,
            )
        };
        // The first turn starts with the launch: announced before its message
        // went out, this idle state would record a turn nobody asked for. A
        // delivered message has published a newer state, which drops this one.
        if let Some(ev) = initial_state_event {
            self.inner.publish_thread_state(&ev);
        }
        delivered?;

        if let Some(message) = mcp_warning {
            self.inner
                .emit_runtime_event(&thread_id, notice_warning(&thread_id, &message));
        }

        if fork_unreadable {
            self.inner.emit_runtime_event(
                &thread_id,
                json!({
                    "type": "warning",
                    "threadId": thread_id,
                    "message": format!("This thread was forked without transferring context: {agent_label} started without Poracode's read_thread tool, so it cannot read the original conversation. Re-enable the app-controls MCP tool, or summarize what it needs."),
                }),
            );
        }

        if transcript_unreadable {
            self.inner.emit_runtime_event(
                &thread_id,
                json!({
                    "type": "warning",
                    "threadId": thread_id,
                    "message": format!("This thread switched provider without transferring context: {agent_label} started without Poracode's read_thread tool, so it cannot read the earlier conversation. Re-enable the app-controls MCP tool, or summarize what it needs."),
                }),
            );
        }

        Ok(json!({ "threadId": thread_id }))
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn start_terminal_session(
        &self,
        thread_id: String,
        session_id: String,
        agent_kind: String,
        config: Value,
        prompt: String,
        segments: Option<Value>,
        cwd: String,
        cols: u16,
        rows: u16,
        initial_session_ref: Option<Value>,
        resolved_plan: Option<RuntimeLaunchPlan>,
        instance: Option<AgentInstanceLaunch>,
        generation: ExecutionGeneration,
        started_at_ms: u64,
        payload: &Value,
        policies: ExtractedMcpPolicies,
        leads_crews: bool,
        terminal_mcp: TerminalMcpLaunch,
        agent_settings: &Value,
    ) -> Result<Value, String> {
        let (base_provider, instance_id) = split_provider_instance_parts(&agent_kind);
        let provider_id = resolved_plan
            .as_ref()
            .map(|p| p.provider_id.clone())
            .unwrap_or_else(|| base_provider.to_owned());
        let resolved_instance = resolved_plan
            .as_ref()
            .and_then(|p| p.instance_id.clone())
            .or_else(|| instance_id.map(str::to_owned));
        let lane = resolved_plan
            .as_ref()
            .map(|p| p.lane)
            .unwrap_or(RuntimeLane::Acp);

        let mut command = terminal_command(resolved_plan.as_ref(), &provider_id, payload);
        let mut profile_env = BTreeMap::new();
        let mut profile_args = Vec::new();
        let mut instance_args = Vec::new();
        let mut instance_env = BTreeMap::new();
        let mut support_args = Vec::new();
        let mut config = config;
        if let Some(instance) = instance {
            let support = instance.profile;
            if let Some(refusal) = support.terminal_refusal {
                return Err(refusal);
            }
            support_args = support.args;
            if let Some(model) = &support.model {
                pin_model(&mut config, model);
            }
            if let Some(profile) = &instance.claude {
                profile_env.clone_from(&profile.env);
                if let Some(model) = &profile.model {
                    profile_args.extend(["--model".into(), model.clone()]);
                }
            }
            let codex = instance.codex.is_some();
            if let Some(CodexProfileLaunch { env, args, model }) = instance.codex {
                profile_env = env;
                profile_args = args;
                if let Some(model) = model {
                    profile_args.extend(["--model".into(), model]);
                }
            }
            profile_env.extend(support.env);
            if payload
                .get("commandOverride")
                .and_then(Value::as_str)
                .is_none_or(str::is_empty)
                && let Some(binary) = instance.binary
            {
                command = binary;
            }
            instance_args = instance.args;
            instance_env.extend(instance.env.into_iter().filter(|(key, _)| {
                !codex
                    || !matches!(
                        key.to_ascii_uppercase().as_str(),
                        "CODEX_HOME"
                            | "OPENAI_API_KEY"
                            | "CODEX_API_KEY"
                            | "CODEX_ACCESS_TOKEN"
                            | "CODEX_OAUTH_TOKEN"
                    )
            }));
        }
        let TerminalMcpLaunch {
            access: computer_use_access,
            app_controls_access,
            crossagent_access,
            browser_access,
            mut args,
            env: mut mcp_env,
            files,
            builtins: mcp_builtins,
            users: mcp_users,
            app_routes,
            hooked,
        } = terminal_mcp;
        let wsl = super::super::wsl_launch::WslTarget::select(
            &payload["projectLocation"],
            &config,
            &cwd,
        )?;
        let wsl_env = wsl.as_ref().and_then(|_| {
            super::super::providers::terminal_provider(&provider_id)
                .and_then(|terminal| terminal.wsl_env)
        });
        // Relayed servers need arguments and files only; the narrowed
        // environment would drop anything else.
        if wsl_env.is_some() && !mcp_env.is_empty() {
            return Err("MCP descriptors are not supported in WSL".into());
        }
        command = super::super::detection::providers::launch_command(
            &provider_id,
            &command,
            wsl.as_ref(),
        )?;
        let (disabled_servers, disabled_tools) = policies;
        let term = super::terminal_term::terminal_term(wsl.as_ref().map(|wsl| wsl.distro.as_str()));
        // A distribution gets only what the launch adds, not the host environment.
        let mut env = if wsl.is_some() {
            BTreeMap::new()
        } else {
            let mut env = super::super::binary_exec::collect_sanitized_env_with_merged_path();
            super::super::detection::binary::project_env::apply(&mut env, &cwd);
            // The launch's own variables may still choose otherwise.
            super::super::binary_exec::set_terminal_type(&mut env);
            env.insert("TERM".to_owned(), term.to_owned());
            env
        };
        // One that Poracode itself was started with names another project.
        env.remove(super::super::terminal::project_root::PROJECT_ROOT);
        env.extend(self.inner.collect_host_env(&payload["projectLocation"]));
        env.extend(instance_env);
        env.extend(parse_env_map(payload.get("env")));
        let hook_secret = mcp_env.remove("PORACODE_HOOK_SECRET");
        env.extend(mcp_env);
        super::super::detection_usage::apply_base_spawn_env(&provider_id, &mut env);

        let wsl_launch = wsl.is_some();
        let terminal = if payload
            .get("commandOverride")
            .and_then(Value::as_str)
            .is_none()
        {
            super::super::providers::terminal_provider(&provider_id)
        } else {
            None
        };
        let saved_session_id = initial_session_ref
            .as_ref()
            .and_then(|sr| sr.get("providerSessionId"))
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
        if terminal.is_some()
            && saved_session_id
                .as_deref()
                .is_some_and(|id| !super::super::providers::is_session_id(id))
        {
            return Err("The saved session id is not valid.".into());
        }
        let stored_ids = matches!(
            terminal.map(|terminal| &terminal.session_ids),
            Some(SessionIds::Stored(_))
        );
        let mut scope = SessionScope {
            cwd: wsl
                .as_ref()
                .map_or_else(|| cwd.clone(), |wsl| wsl.cwd.clone()),
            command: command.clone(),
            env: env.clone(),
            wsl: wsl_launch,
            distro: wsl
                .as_ref()
                .filter(|_| stored_ids)
                .and_then(|wsl| Distro::resolve(&wsl.distro)),
        };
        scope.env.extend(profile_env.clone());
        let mut prepared = terminal
            .and_then(|terminal| terminal.prepare)
            .map(|prepare| {
                prepare(TerminalPreparation {
                    execd: self.inner.backend.execd(),
                    thread_id: &thread_id,
                    command: &command,
                    cwd: &cwd,
                    wsl: wsl.clone(),
                    env: scope.env.clone(),
                    config: &config,
                    mcp_builtins: &mcp_builtins,
                    mcp_users: &mcp_users,
                    session_id: saved_session_id.as_deref(),
                })
            })
            .transpose()?;
        // A prepared launch names its new session the way an assigned id does.
        let assigned_session_id =
            terminal
                .filter(|_| saved_session_id.is_none())
                .and_then(|terminal| match &prepared {
                    Some(prepared) => Some(prepared.session_id.clone()),
                    None => matches!(terminal.session_ids, SessionIds::Assigned)
                        .then(|| Uuid::new_v4().to_string()),
                });
        let probed = std::cell::OnceCell::new();
        let cli_version = || {
            probed
                .get_or_init(|| {
                    super::super::providers::launch_cli_version(&command, &scope.env, wsl.as_ref())
                })
                .clone()
        };
        let provider_launch = terminal
            .map(|terminal| {
                (terminal.argv)(&TerminalLaunchRequest {
                    config: &config,
                    agent_settings,
                    cli_version: &cli_version,
                    browser_tools: browser_access.iter().any(|(flag, _)| *flag == "browserMcp"),
                    user_servers: &mcp_users,
                    model_pinned: profile_args.iter().any(|arg| arg == "--model"),
                    session: match (&saved_session_id, &assigned_session_id) {
                        (Some(id), _) => TerminalSession::Resume(id),
                        (None, Some(id)) => TerminalSession::Assigned(id),
                        (None, None) => TerminalSession::Fresh,
                    },
                    scope: &scope,
                    hooked,
                })
            })
            .unwrap_or_default();
        let override_args = parse_string_array(payload.get("argsOverride"));
        let prepared_args = prepared
            .as_mut()
            .map(|prepared| std::mem::take(&mut prepared.args))
            .unwrap_or_default();
        let mut profile_args = [
            support_args,
            prepared_args,
            provider_launch.options,
            profile_args,
        ]
        .concat();
        profile_args.append(&mut args);
        profile_args.extend(if override_args.is_empty() {
            instance_args
        } else {
            override_args
        });
        profile_args.extend(provider_launch.trailing);
        // Substitutes and shell shims are host executables.
        if let Some(substitute) = terminal
            .filter(|_| !wsl_launch)
            .and_then(|terminal| terminal.executable)
        {
            let resolved = super::super::binary_exec::resolve_binary(&command)
                .unwrap_or_else(|| command.clone().into());
            command = substitute(resolved).to_string_lossy().into_owned();
        }
        let readable = offers_read_thread(app_controls_access.is_some(), &disabled_tools);
        let mut formatted = turn_prep::terminal_prompt(&prompt, segments.as_ref(), readable);
        if let Some(target) = &wsl {
            formatted = super::wsl_input::localize(target, &formatted, segments.as_ref())?.0;
        }
        // A setup command has to run first, and a shell shim would re-parse
        // the text.
        let prompt_args = terminal
            .filter(|_| !formatted.is_empty())
            .filter(|terminal| terminal.composer.setup.and_then(|f| f(&config)).is_none())
            .filter(|_| wsl_launch || !super::super::binary_exec::launches_through_shell(&command))
            .and_then(|terminal| terminal.launch_prompt.arguments(&formatted));
        let prompt_on_command_line = prompt_args.is_some();
        profile_args.extend(prompt_args.into_iter().flatten());
        env.extend(provider_launch.env);
        if let Some(prepared) = &mut prepared {
            env.append(&mut prepared.env);
        }
        for (key, value) in profile_env {
            env.retain(|existing, _| !existing.eq_ignore_ascii_case(&key));
            env.insert(key, value);
        }
        env.insert("PORACODE_THREAD_ID".to_owned(), thread_id.clone());
        if terminal.is_some_and(|terminal| terminal.status.announce_iterm2) {
            env.insert("TERM_PROGRAM".to_owned(), "iTerm.app".to_owned());
            env.insert("TERM_PROGRAM_VERSION".to_owned(), "3.6.6".to_owned());
        }
        env.entry("TERM".to_owned())
            .or_insert_with(|| term.to_owned());
        env.entry("COLORTERM".to_owned())
            .or_insert_with(|| "truecolor".to_owned());
        super::super::binary_exec::bypass_proxy_for_loopback(&mut env);
        let (resolved_cmd, resolved_args, launch_cwd, env) = match &wsl {
            Some(target) => {
                if let Some(restrict) = wsl_env {
                    env = restrict(&env)?;
                }
                if let Some(provider) = super::super::providers::terminal_provider(&provider_id) {
                    provider.add_wsl_defaults(&mut env);
                }
                let launch = target.process(&command, &profile_args, &env)?;
                (launch.program, launch.args, launch.cwd, launch.env)
            }
            None => {
                let (program, args) =
                    super::super::binary_exec::resolve_launch_command(&command, &profile_args);
                (program, args, cwd.clone(), env)
            }
        };

        let registration = SupervisorSessionRegistration {
            thread_id: thread_id.clone(),
            provider_id: provider_id.clone(),
            instance_id: resolved_instance,
            runtime_lane: lane,
            generation,
            started_at_ms,
        };
        self.inner
            .sessions_registry
            .register(registration)
            .map_err(|err| err.to_string())?;

        self.inner
            .events
            .publish(json!({ "type": "thread-reset", "threadId": thread_id }));
        let _ = self.inner.scrollback.clear_thread(&thread_id);

        let term_instance_id = Uuid::new_v4().to_string();
        let input_serial = Arc::new(Mutex::new(0));
        let goal_pending = Arc::new(AtomicBool::new(false));
        let resume = terminal
            .filter(|_| saved_session_id.is_some())
            .map(|provider| ResumeAttempt {
                provider,
                payload: payload.clone(),
            });
        let session_watch = match terminal.map(|terminal| &terminal.session_ids) {
            Some(SessionIds::Stored(store)) if saved_session_id.is_none() => watch_for_session_id(
                &self.inner,
                thread_id.clone(),
                agent_kind.clone(),
                generation,
                store,
                scope,
            ),
            _ => None,
        };
        let session_ref = assigned_session_id
            .as_ref()
            .map(|id| json!({ "providerSessionId": id, "discoveredAt": now_iso() }))
            .or(initial_session_ref);
        let provider_sid = assigned_session_id.clone().or(saved_session_id);

        let composer = terminal.map_or(&Composer::DEFAULT, |terminal| &terminal.composer);
        let typed = if prompt_on_command_line {
            String::new()
        } else {
            formatted
        };
        let setup = composer.setup.and_then(|setup| setup(&config));
        let initial_prompt = (!typed.is_empty() || setup.is_some()).then(|| TerminalPrompt {
            composer,
            setup,
            text: typed,
            attachments: attachment_count(segments.as_ref()),
        });
        let (initial_submission, immediate_prompt) = match initial_prompt {
            Some(prompt) if composer.ready.is_some() => (
                Some(PendingTerminalSubmission {
                    composer,
                    output: String::new(),
                    prompt,
                    ready: false,
                }),
                None,
            ),
            prompt => (None, prompt),
        };
        let mut record = LiveThreadSession {
            cwd: cwd.clone(),
            skill_location: super::skill_prompts::skill_location(payload, &cwd),
            wsl_distro: None,
            wsl_launch,
            agent_wsl: wsl.clone(),
            thread_id: thread_id.clone(),
            session_id,
            agent_kind,
            provider_id,
            presentation_mode: PresentationMode::Terminal,
            generation,
            status: ThreadStatus::Launching,
            attention: ThreadAttention::None,
            config,
            launch_config: None,
            session_ref,
            can_resume_with_config: provider_sid.is_some(),
            error_message: None,
            persistence_failed: false,
            thread_status_source: "terminal_parse",
            has_cli_hook_plugin_activity: false,
            terminal_interrupt: Default::default(),
            slash_commands: None,
            session_config_options: Some(Value::Null),
            thread_mention_tools_available: false,
            handoff_note: None,
            repository_note: None,
            mcp_title: first_line_trimmed(&prompt),
            launch_instructions: None,
            launch_instructions_turn: None,
            computer_use_access,
            app_controls_access,
            crossagent_access,
            browser_access,
            app_routes,
            disabled_built_in_mcp_servers: disabled_servers,
            leads_crews,
            disabled_built_in_mcp_tools: disabled_tools,
            active_turn_id: None,
            last_completed_event_turn_id: None,
            open_items: BTreeMap::new(),
            pending_steer: None,
            interrupting: None,
            stopped_turn_id: None,
            structured_handle: None,
            terminal: Some(TerminalRuntimeState {
                initial_submission,
                auto_answered: false,
                clock: TerminalClock::new(!prompt.trim().is_empty()),
                session_watch,
                resume,
                instance_id: term_instance_id.clone(),
                cols,
                rows,
                scrollback: LiveScrollbackRing::new(MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS),
                utf8: Utf8StreamBuffer::default(),
                exited: false,
                handle: None,
                input_serial: Arc::clone(&input_serial),
                goal_pending: Arc::clone(&goal_pending),
            }),
            pending_requests: BTreeMap::new(),
            voice_connection: None,
            background_tasks: Vec::new(),
            _relay_files: Vec::new(),
            omitted_mcp: Vec::new(),
        };
        record.thread_mention_tools_available = record.cross_host_thread_reads_available();

        let watch = prepared
            .as_mut()
            .and_then(|prepared| prepared.watch.take())
            .filter(|_| !self.tool_reports_disabled());
        {
            let mut guard = lock_unpoisoned(&self.inner.state);
            // Setting a session up takes seconds. Dropping it stops its service.
            if guard.stopped_starts.remove(&thread_id) {
                drop(guard);
                let _ = self.inner.sessions_registry.remove(&thread_id, generation);
                return Err(failed_start::STOPPED_BEFORE_OPEN.to_owned());
            }
            guard.retained_terminals.remove(&thread_id);
            guard.sessions.insert(thread_id.clone(), record);
            if let Some(prepared) = prepared {
                guard.companions.insert(
                    thread_id.clone(),
                    (generation, Arc::new(prepared.companion)),
                );
            }
            if let Some(sid) = provider_sid.as_deref() {
                guard.index_session_ref(&thread_id, None, Some(sid));
            }
        }

        // Followed before the CLI opens, so no state it announces is missed.
        if let Some(watch) = watch {
            let inner = Arc::downgrade(&self.inner);
            let thread_id = thread_id.clone();
            watch(Box::new(move |state| {
                if let Some(inner) = inner.upgrade() {
                    apply_reported_state(&inner, &thread_id, generation, state);
                }
            }));
        }

        let mut params = ExecdStartParams::new(thread_id.clone(), resolved_cmd, launch_cwd);
        params.args = resolved_args;
        params.env = env;
        params.hook_secret = hook_secret;
        params.cols = cols;
        params.rows = rows;
        params.mode = StartMode::Pty;
        params.status_rules = terminal.and_then(|terminal| terminal.status.rule_specs());
        params.auto_response_rules =
            terminal.and_then(|terminal| terminal.status.auto_response_specs());

        let callbacks = self.build_terminal_callbacks(
            thread_id.clone(),
            generation,
            term_instance_id.clone(),
            files,
            terminal.map(|terminal| &terminal.status),
        );
        let handle = match self.inner.backend.execd().open_execution(params, callbacks) {
            Ok(h) => h,
            Err(err) => {
                // No CLI ran, so an id chosen for it names nothing.
                if assigned_session_id.is_some()
                    && let Some(session) = lock_unpoisoned(&self.inner.state)
                        .sessions
                        .get_mut(&thread_id)
                        .filter(|session| session.generation == generation)
                {
                    session.session_ref = None;
                    session.can_resume_with_config = false;
                }
                if !self.cleanup_failed_start(&thread_id, generation) {
                    return Err(failed_start::SESSION_REPLACED.to_owned());
                }
                return Err(err);
            }
        };

        let mut state_event: Option<Value> = None;
        let mut stale_handle: Option<Arc<ExecdExecutionHandle>> = None;
        let mut submission = None;
        {
            let mut guard = lock_unpoisoned(&self.inner.state);
            if let Some(session) = guard.sessions.get_mut(&thread_id)
                && session.generation == generation
                && let Some(term) = session.terminal.as_mut()
            {
                term.handle = Some(Arc::clone(&handle));
                submission = take_ready_terminal_input(term);
                if session.status == ThreadStatus::Launching {
                    session.status = ThreadStatus::Idle;
                    session.attention = ThreadAttention::None;
                    let _ = self.inner.sessions_registry.update_state(
                        &thread_id,
                        generation,
                        ThreadStatus::Idle,
                        ThreadAttention::None,
                        now_ms(),
                    );
                }
                state_event = Some(session.thread_state_event(false));
            } else if (guard.rejected_resumes.get(&thread_id) == Some(&generation)
                || (prompt.trim().is_empty() && immediate_prompt.is_none()))
                && guard
                    .retained_terminals
                    .get(&thread_id)
                    .is_some_and(|snapshot| snapshot.generation == term_instance_id)
            {
                // The CLI exited before execd returned its handle. The exit
                // callback owns completion; do not submit the prompt twice.
                return Ok(json!({ "threadId": thread_id }));
            } else {
                stale_handle = Some(handle.clone());
            }
        }
        if let Some(stale) = stale_handle {
            let _ = stale.close();
            return Err(failed_start::SESSION_REPLACED.to_owned());
        }
        dispatch_terminal_input(
            &self.inner,
            &thread_id,
            generation,
            &term_instance_id,
            submission,
            TerminalInput::type_launch_prompt,
        );
        if let Some(ev) = state_event {
            self.inner.publish_thread_state(&ev);
        }

        // Typed here so a failed write fails the start.
        if let Some(prompt) = immediate_prompt {
            TerminalInput {
                handle,
                serial: input_serial,
                goal_pending,
            }
            .type_prompt(&prompt)?;
        }

        Ok(json!({ "threadId": thread_id }))
    }

    pub(super) fn build_terminal_callbacks(
        &self,
        thread_id: String,
        generation: ExecutionGeneration,
        term_instance_id: String,
        files: Vec<super::super::private_mcp::PrivateMcpFile>,
        reads: Option<&'static super::super::providers::TerminalStatus>,
    ) -> ExecutionCallbacks {
        let read_osc = reads.and_then(|status| status.osc);
        let working_silence = reads.and_then(|status| status.working_silence);
        let screen_config = reads.and_then(|status| status.screen_config);
        let catalog = std::sync::OnceLock::new();
        let inner_out = Arc::downgrade(&self.inner);
        let tid_out = thread_id.clone();
        let inst_out = term_instance_id.clone();
        // The commit covering a character the latest output left unfinished.
        let held = Arc::new(Mutex::new(None::<StreamCommitRef>));
        let held_out = Arc::clone(&held);
        let on_output = Arc::new(move |chunk: ExecdOutputChunk<'_>| {
            let Some(inner) = inner_out.upgrade() else {
                return;
            };
            let (decoded, output_length, from_cursor, cols, state_event, submission, unfinished) = {
                let mut guard = lock_unpoisoned(&inner.state);
                let Some(session) = guard.sessions.get_mut(&tid_out) else {
                    return;
                };
                if session.generation != generation {
                    return;
                }
                let Some(term) = session.terminal.as_mut() else {
                    return;
                };
                if term.instance_id != inst_out || term.exited {
                    return;
                }
                let text = term.utf8.push(chunk.data);
                let unfinished = term.utf8.pending_len();
                let mut held = lock_unpoisoned(&held_out);
                *held = chunk
                    .stream_commit
                    .filter(|_| unfinished > 0)
                    .map(|c| StreamCommitRef {
                        execution_generation_id: c.execution_generation_id.to_owned(),
                        stream_generation_id: c.stream_generation_id.to_owned(),
                        scope_key: c.scope_key.to_owned(),
                        root_id: c.root_id.to_owned(),
                        high_water_byte: c.high_water_byte,
                        committed_at: None,
                        cursor: None,
                        seq: None,
                    });
                drop(held);
                if text.is_empty() {
                    return;
                }
                if let Some(pending) = term.initial_submission.as_mut() {
                    pending.observe(&text);
                }
                if let Some(watch) = &term.session_watch {
                    // A full channel already holds the signal.
                    let _ = watch.try_send(());
                }
                let submission = take_ready_terminal_input(term);
                let cols_val = u32::from(term.cols);
                let col_opt = (MIN_TERMINAL_COLS..=MAX_TERMINAL_COLS)
                    .contains(&cols_val)
                    .then_some(cols_val);
                let (from, to) = term.scrollback.append(&text, col_opt);
                let mut state_ev = None;
                if session.status == ThreadStatus::Launching {
                    session.status = ThreadStatus::Idle;
                    session.attention = ThreadAttention::None;
                    let _ = inner.sessions_registry.update_state(
                        &tid_out,
                        generation,
                        ThreadStatus::Idle,
                        ThreadAttention::None,
                        now_ms(),
                    );
                    state_ev = Some(session.thread_state_event(false));
                }
                note_terminal_output(&inner, session, working_silence);
                (text, to, from, col_opt, state_ev, submission, unfinished)
            };
            dispatch_terminal_input(
                &inner,
                &tid_out,
                generation,
                &inst_out,
                submission,
                TerminalInput::type_launch_prompt,
            );
            if let Some(ev) = state_event {
                inner.publish_thread_state(&ev);
            }
            if let Some(read) = screen_config {
                apply_screen_config(&inner, &tid_out, generation, read, &decoded, &catalog);
            }
            let ack_target = if tid_out.starts_with("shell:") {
                chunk
                    .stream_commit
                    .map(|c| (c.execution_generation_id.to_owned(), c.high_water_byte))
            } else {
                None
            };
            publish_terminal_output_chunk(
                &inner.events,
                Some(inner.scrollback.as_ref()),
                &tid_out,
                &inst_out,
                &decoded,
                from_cursor,
                output_length,
                cols,
                chunk.stream_commit.map(|c| StreamCommitRef {
                    execution_generation_id: c.execution_generation_id.to_owned(),
                    stream_generation_id: c.stream_generation_id.to_owned(),
                    scope_key: c.scope_key.to_owned(),
                    root_id: c.root_id.to_owned(),
                    // Only what was decoded is saved, so a later host replays
                    // the unfinished character whole.
                    high_water_byte: c.high_water_byte.saturating_sub(unfinished),
                    committed_at: None,
                    cursor: Some(output_length),
                    seq: None,
                }),
            );
            if let Some((exec_gen_id, high_water_byte)) = ack_target {
                let _ = inner
                    .backend
                    .execd()
                    .send_output_ack(&exec_gen_id, high_water_byte);
            }
        });

        let inner_osc = Arc::downgrade(&self.inner);
        let tid_osc = thread_id.clone();
        let on_osc = Arc::new(move |frame: &Value| {
            let Some(inner) = inner_osc.upgrade() else {
                return;
            };
            let current = {
                let guard = lock_unpoisoned(&inner.state);
                guard
                    .sessions
                    .get(&tid_osc)
                    .is_some_and(|s| s.generation == generation)
            };
            if !current {
                return;
            }
            let mut event = Map::new();
            event.insert("type".to_owned(), json!("terminal-osc"));
            event.insert("threadId".to_owned(), json!(tid_osc));
            for key in ["events", "latestTitle", "latestCwd"] {
                if let Some(val) = frame.get(key) {
                    event.insert(key.to_owned(), val.clone());
                }
            }
            inner.events.publish(Value::Object(event));
            if let Some(read) = read_osc {
                apply_terminal_osc(&inner, &tid_osc, generation, read, frame);
            }
        });

        let inner_status = Arc::downgrade(&self.inner);
        let tid_status = thread_id.clone();
        let on_status = Arc::new(move |frame: &Value| {
            let Some(inner) = inner_status.upgrade() else {
                return;
            };
            let parsed_status = frame
                .get("status")
                .and_then(Value::as_str)
                .and_then(parse_thread_status);
            let parsed_attention = frame
                .get("attention")
                .and_then(Value::as_str)
                .and_then(parse_thread_attention);

            let current = lock_unpoisoned(&inner.state)
                .sessions
                .get_mut(&tid_status)
                .filter(|session| session.generation == generation)
                .map(|session| {
                    if let (Some(state), Some(term)) = (
                        parsed_status.zip(parsed_attention),
                        session.terminal.as_mut(),
                    ) && frame["corroborated"] != false
                    {
                        term.clock.note_screen_state(state);
                    }
                })
                .is_some();
            if !current {
                return;
            }
            if let (Some(status), Some(attention)) = (parsed_status, parsed_attention) {
                let corroborated = frame["corroborated"] != false;
                apply_screen_state(
                    &inner,
                    &tid_status,
                    generation,
                    (status, attention),
                    corroborated,
                );
            }
            let mut event = Map::new();
            event.insert("type".to_owned(), json!("terminal-status"));
            event.insert("threadId".to_owned(), json!(tid_status));
            for key in [
                "ruleId",
                "status",
                "attention",
                "line",
                "planMode",
                "approvalPolicy",
                "model",
                "effort",
                "corroborated",
            ] {
                if let Some(v) = frame.get(key) {
                    event.insert(key.to_owned(), v.clone());
                }
            }
            inner.events.publish(Value::Object(event));
        });

        let inner_answer = Arc::downgrade(&self.inner);
        let tid_answer = thread_id.clone();
        let on_auto_response = Arc::new(move |frame: &Value| {
            if let Some(inner) = inner_answer.upgrade() {
                answer_terminal_prompt(&inner, &tid_answer, generation, frame);
            }
        });

        let inner_exit = Arc::downgrade(&self.inner);
        let tid_exit = thread_id;
        let inst_exit = term_instance_id;
        let files = Mutex::new(files);
        let on_exit = Arc::new(move |exit_code: Option<i32>| {
            drop(std::mem::take(&mut *lock_unpoisoned(&files)));
            let Some(inner) = inner_exit.upgrade() else {
                return;
            };
            inner.request_companion_stop(&tid_exit, generation);
            let (tail, tail_from, tail_to, tail_cols, state_event, session_watch, replacement) = {
                let mut guard = lock_unpoisoned(&inner.state);
                let Some(mut session) = guard.sessions.remove(&tid_exit) else {
                    return;
                };
                if session.generation != generation {
                    guard.sessions.insert(tid_exit.clone(), session);
                    return;
                }
                if let Some(sid) = session.provider_session_id().map(str::to_owned) {
                    guard.index_session_ref(&tid_exit, Some(&sid), None);
                }
                let mut tail_out = (String::new(), 0usize, 0usize, None);
                let mut session_watch = None;
                let mut replacement = None;
                if let Some(term) = session.terminal.as_mut() {
                    let tail = term.utf8.finish();
                    let col_opt = (MIN_TERMINAL_COLS..=MAX_TERMINAL_COLS)
                        .contains(&u32::from(term.cols))
                        .then_some(u32::from(term.cols));
                    let (from, to) = if tail.is_empty() {
                        (term.scrollback.output_length, term.scrollback.output_length)
                    } else {
                        term.scrollback.append(&tail, col_opt)
                    };
                    term.exited = true;
                    term.handle = None;
                    session_watch = term.session_watch.take();
                    replacement = term
                        .resume
                        .take()
                        .and_then(|resume| resume.replacement(term));
                    if replacement.is_some() {
                        guard.rejected_resumes.insert(tid_exit.clone(), generation);
                    }
                    let (r_from, r_to, r_data, r_changes) = term
                        .scrollback
                        .read_tail(MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS);
                    guard.retained_terminals.insert(
                        tid_exit.clone(),
                        RetainedTerminalSnapshot {
                            generation: term.instance_id.clone(),
                            from_cursor: r_from,
                            to_cursor: r_to,
                            data: r_data,
                            cols: term.cols,
                            rows: term.rows,
                            column_changes: r_changes,
                        },
                    );
                    tail_out = (tail, from, to, col_opt);
                }
                session.status = ThreadStatus::Inactive;
                session.attention = ThreadAttention::None;
                let state_ev = session.thread_state_event(true);
                (
                    tail_out.0,
                    tail_out.1,
                    tail_out.2,
                    tail_out.3,
                    state_ev,
                    session_watch,
                    replacement,
                )
            };

            let _ = inner.sessions_registry.remove(&tid_exit, generation);
            if !tail.is_empty() {
                publish_terminal_output_chunk(
                    &inner.events,
                    Some(inner.scrollback.as_ref()),
                    &tid_exit,
                    &inst_exit,
                    &tail,
                    tail_from,
                    tail_to,
                    tail_cols,
                    lock_unpoisoned(&held).take().map(|mut commit| {
                        commit.cursor = Some(tail_to);
                        commit
                    }),
                );
            }
            let _ =
                inner
                    .scrollback
                    .handle_event(crate::scrollback::ScrollbackEvent::ThreadExited {
                        thread_id: tid_exit.clone(),
                    });
            let exited = tid_exit.clone();
            let report_exit = move |inner: &ThreadSessionInner| {
                inner.publish_thread_state(&state_event);
                for kind in ["terminal-exited", "thread-exited"] {
                    inner.events.publish(json!({
                        "type": kind,
                        "threadId": exited,
                        "exitCode": exit_code,
                    }));
                }
            };
            match replacement {
                Some(launch) => ThreadSessionService::relaunch_terminal(
                    inner,
                    tid_exit.clone(),
                    generation,
                    launch,
                    report_exit,
                ),
                None => report_exit(&inner),
            }
            // Closed after the exit is reported, so a last-moment id follows it.
            drop(session_watch);
        });

        ExecutionCallbacks {
            on_output,
            on_osc: Some(on_osc),
            on_status: Some(on_status),
            on_auto_response: Some(on_auto_response),
            on_exit,
            on_start_unconfirmed: None,
            on_retired: None,
            on_error: None,
        }
    }
}

/// The CLI a terminal runs, unless a provider profile names another.
impl ThreadSessionService {
    /// The launch `kind:id` asks for, with its account home prepared.
    /// `custom_args` says the caller adds launch arguments of its own.
    pub(super) fn resolve_profile_launch(
        &self,
        driver: &str,
        id: &str,
        settings: &Value,
        location: &Value,
        config: &Value,
        custom_args: bool,
    ) -> Result<Option<AgentInstanceLaunch>, String> {
        let distro = super::super::subagent_runs::wsl_distro(location, config);
        let Some(mut instance) =
            self.resolve_agent_instance_launch(driver, id, settings, distro.as_deref())?
        else {
            return Ok(None);
        };
        let wsl = location["kind"] == "wsl" || config["executionEnvironment"]["kind"] == "wsl";
        if matches!(driver, "codex" | "claude")
            && instance.codex_local.is_some()
            && (custom_args || !instance.args.is_empty())
        {
            return Err("Local profiles cannot override their launch arguments.".to_owned());
        }
        if driver == "codex" {
            if wsl {
                validate_codex_wsl_overrides(&instance.env)?;
            }
            instance.codex = Some(self.prepare_codex_profile(id, &instance, location, config)?);
        }
        if driver == "claude" {
            instance.claude = Some(super::super::claude_profile::claude_profile_launch(
                &self.inner.base_dir,
                id,
                &instance.claude_config,
                &instance.env,
                wsl,
            )?);
        }
        Ok(Some(instance))
    }
}

/// A single-model profile takes no model controls of the thread's.
pub(super) fn pin_model(config: &mut Value, model: &str) {
    if let Some(fields) = config.as_object_mut() {
        for key in ["effort", "reasoningEffort", "fast"] {
            fields.remove(key);
        }
        fields.insert("model".to_owned(), json!(model));
    }
}

fn terminal_command(
    plan: Option<&RuntimeLaunchPlan>,
    provider_id: &str,
    payload: &Value,
) -> String {
    payload
        .get("commandOverride")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            plan.and_then(|p| p.manifest.as_ref())
                .map(|m| m.binary.clone())
                .filter(|b| !b.is_empty())
        })
        .or_else(|| {
            super::super::detection_usage::find_detection_spec(provider_id)
                .and_then(|spec| spec.binaries.first().copied())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| provider_id.to_owned())
}
