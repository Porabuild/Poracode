//! Controlled CLI runs.

use super::*;

pub(super) struct RunWatch {
    pub(super) events: Arc<EventBus>,
    pub(super) subscription: String,
    pub(super) stop: Arc<AtomicBool>,
    pub(super) worker: Option<thread::JoinHandle<()>>,
}

impl Drop for RunWatch {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.events.unsubscribe(&self.subscription);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[derive(Clone, Debug)]
pub(super) struct PendingRunRequest {
    pub(super) request_token: String,
    pub(super) request_type: String,
    pub(super) payload: Value,
    pub(super) server_request_id: Value,
    pub(super) incarnation: u64,
}

#[derive(Debug)]
pub(super) struct HostRunState {
    pub(super) run_id: String,
    pub(super) thread_id: String,
    pub(super) format_version: u64,
    pub(super) interactive: bool,
    pub(super) tool_events: bool,
    pub(super) started: bool,
    pub(super) finished: bool,
    pub(super) terminal_state: Option<String>,
    pub(super) history_committed: bool,
    pub(super) retirement_confirmed: bool,
    pub(super) error: Option<String>,
    pub(super) prompt: String,
    pub(super) project_id: String,
    pub(super) agent_kind: String,
    pub(super) runtime_variant: Option<String>,
    pub(super) model: String,
    pub(super) effort: Option<String>,
    pub(super) approval_policy: Option<String>,
    pub(super) sandbox_mode: Option<String>,
    pub(super) attachments: Vec<Value>,
    pub(super) resume: bool,
    pub(super) events: Vec<Value>,
    pub(super) buffer_bytes: usize,
    pub(super) pending_request: Option<PendingRunRequest>,
    pub(super) last_access_ms: u128,
}

impl HostAdminService {
    pub(super) fn handle_run_options(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let project_id = req_nonempty_str(command, "projectId", 200)?;
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let runtime_variant = opt_str(command, "runtimeVariant");
        let _project = self.require_active_project(project_id)?;
        let settings = self.read_settings_map()?;
        let models = self.resolve_run_models(agent_kind, runtime_variant, &settings)?;
        let (approval_policies, sandbox_modes) = default_run_policies(agent_kind);
        let mut out = Map::new();
        out.insert("formatVersion".to_owned(), json!(HOST_RUN_FORMAT_VERSION));
        out.insert("scope".to_owned(), json!("controlled-run-options"));
        out.insert("projectId".to_owned(), json!(project_id));
        out.insert("agentKind".to_owned(), json!(agent_kind));
        if let Some(rv) = runtime_variant {
            out.insert("runtimeVariant".to_owned(), json!(rv));
        }
        out.insert("models".to_owned(), Value::Array(models));
        out.insert(
            "approvalPolicies".to_owned(),
            Value::Array(approval_policies),
        );
        out.insert("sandboxModes".to_owned(), Value::Array(sandbox_modes));
        Ok(Value::Object(out))
    }

    pub(super) fn handle_run_prepare(
        &self,
        command: &Map<String, Value>,
        with_files: bool,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        is_active()?;
        let project_id = req_nonempty_str(command, "projectId", 200)?;
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let runtime_variant = opt_str(command, "runtimeVariant").map(ToOwned::to_owned);
        let model = req_nonempty_str(command, "model", 256)?.to_owned();
        let prompt = req_run_prompt(command)?;
        let effort = opt_str(command, "effort").map(ToOwned::to_owned);
        let approval_policy = opt_str(command, "approvalPolicy").map(ToOwned::to_owned);
        let sandbox_mode = opt_str(command, "sandboxMode").map(ToOwned::to_owned);
        let wsl_distro = opt_str(command, "wslDistro").map(ToOwned::to_owned);

        let project = self.require_active_project(project_id)?;
        if project
            .get("location")
            .and_then(|l| l.get("kind"))
            .and_then(Value::as_str)
            == Some("wsl")
            || wsl_distro.is_some()
        {
            return Err(
                "Controlled runs in WSL are not qualified for joined cancellation. Use the selected distro's supported terminal workflow."
                    .to_owned(),
            );
        }

        let attachments = if with_files {
            stage_run_files(command, &self.config.base_dir)?
        } else {
            Vec::new()
        };

        self.sweep_expired_runs();
        let run_id = Uuid::new_v4().to_string();
        let thread_id = Uuid::new_v4().to_string();
        let state = HostRunState {
            run_id: run_id.clone(),
            thread_id: thread_id.clone(),
            format_version: HOST_RUN_FORMAT_VERSION,
            interactive: false,
            tool_events: false,
            started: false,
            finished: false,
            terminal_state: None,
            history_committed: false,
            retirement_confirmed: false,
            error: None,
            prompt,
            project_id: project_id.to_owned(),
            agent_kind: agent_kind.to_owned(),
            runtime_variant,
            model,
            effort,
            approval_policy,
            sandbox_mode,
            attachments,
            resume: false,
            events: Vec::new(),
            buffer_bytes: 0,
            pending_request: None,
            last_access_ms: current_unix_ms(),
        };
        let mut runs = lock_mutex(&self.runs);
        if runs.len() >= HOST_RUN_MAX_CONCURRENT {
            return Err("Too many concurrent controlled runs are active.".to_owned());
        }
        runs.insert(run_id.clone(), Arc::new(Mutex::new(state)));

        Ok(json!({
            "formatVersion": HOST_RUN_FORMAT_VERSION,
            "scope": "controlled-run",
            "runId": run_id,
            "threadId": thread_id,
        }))
    }

    pub(super) fn handle_run_resume_prepare(
        &self,
        command: &Map<String, Value>,
        with_files: bool,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        is_active()?;
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let prompt = req_run_prompt(command)?;
        let thread = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|err| err.message)?;
        if thread.is_null() {
            return Err(
                "Persisted session not found in this profile. Run sessions list.".to_owned(),
            );
        }
        if thread.get("archived").and_then(Value::as_bool) == Some(true)
            || thread.get("done").and_then(Value::as_bool) == Some(true)
        {
            return Err(
                "Cannot resume an archived or done session. Reopen or unarchive it first."
                    .to_owned(),
            );
        }
        let project_id = thread
            .get("projectId")
            .and_then(Value::as_str)
            .ok_or_else(|| "Saved session is missing projectId.".to_owned())?
            .to_owned();
        let agent_kind = thread
            .get("agentKind")
            .and_then(Value::as_str)
            .ok_or_else(|| "Saved session is missing agentKind.".to_owned())?
            .to_owned();
        let model = thread
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("default")
            .to_owned();
        let _project = self.require_active_project(&project_id)?;

        let attachments = if with_files {
            stage_run_files(command, &self.config.base_dir)?
        } else {
            Vec::new()
        };

        self.sweep_expired_runs();
        let run_id = Uuid::new_v4().to_string();
        let state = HostRunState {
            run_id: run_id.clone(),
            thread_id: thread_id.to_owned(),
            format_version: HOST_RUN_FORMAT_VERSION,
            interactive: false,
            tool_events: false,
            started: false,
            finished: false,
            terminal_state: None,
            history_committed: false,
            retirement_confirmed: false,
            error: None,
            prompt,
            project_id,
            agent_kind,
            runtime_variant: thread
                .get("runtimeVariant")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            model,
            effort: thread
                .get("effort")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            approval_policy: thread
                .get("approvalPolicy")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            sandbox_mode: thread
                .get("sandboxMode")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            attachments,
            resume: true,
            events: Vec::new(),
            buffer_bytes: 0,
            pending_request: None,
            last_access_ms: current_unix_ms(),
        };
        let mut runs = lock_mutex(&self.runs);
        if runs.len() >= HOST_RUN_MAX_CONCURRENT {
            return Err("Too many concurrent controlled runs are active.".to_owned());
        }
        runs.insert(run_id.clone(), Arc::new(Mutex::new(state)));

        Ok(json!({
            "formatVersion": HOST_RUN_FORMAT_VERSION,
            "scope": "controlled-run",
            "runId": run_id,
            "threadId": thread_id,
        }))
    }

    pub(super) fn handle_run_directory(
        &self,
        action: &str,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        is_active()?;
        let directory = req_nonempty_str(command, "directory", 32_768)?;
        if derive_location_from_path(directory)
            .get("kind")
            .and_then(Value::as_str)
            == Some("wsl")
        {
            return Err(
                "Controlled directory runs in WSL are not qualified for joined cancellation. Use the selected distro's supported terminal workflow; no project was registered or native fallback attempted."
                    .to_owned(),
            );
        }
        let mut add_cmd = Map::new();
        add_cmd.insert("action".to_owned(), json!("projects-add"));
        add_cmd.insert("path".to_owned(), json!(directory));
        let added = self.handle_projects_add(&add_cmd)?;
        let project = added
            .get("project")
            .cloned()
            .ok_or_else(|| "Failed to register project for directory run.".to_owned())?;
        let created = added
            .get("created")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if project.get("disabled").and_then(Value::as_bool) == Some(true) {
            return Err(
                "The project at this directory is disabled. Enable it explicitly before running."
                    .to_owned(),
            );
        }
        let project_id = project
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "Project missing id.".to_owned())?;
        let mut forwarded = command.clone();
        forwarded.remove("directory");
        forwarded.insert("projectId".to_owned(), json!(project_id));

        if action == "run-directory-options" {
            let options = self.handle_run_options(&forwarded)?;
            return Ok(json!({
                "formatVersion": HOST_RUN_FORMAT_VERSION,
                "scope": "controlled-directory-run",
                "project": project,
                "created": created,
                "options": options,
            }));
        }

        let with_files = action == "run-directory-files-prepare";
        let run = self.handle_run_prepare(&forwarded, with_files, is_active)?;
        Ok(json!({
            "formatVersion": HOST_RUN_FORMAT_VERSION,
            "scope": "controlled-directory-run",
            "project": project,
            "created": created,
            "run": run,
        }))
    }

    pub(super) fn handle_run_interactive_prepare(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let inner = command
            .get("command")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing interactive preparation command.".to_owned())?;
        let inner_action = req_nonempty_str(inner, "action", 64)?;
        let result = match inner_action {
            "run-prepare" => self.handle_run_prepare(inner, false, is_active)?,
            "run-files-prepare" => self.handle_run_prepare(inner, true, is_active)?,
            "run-resume-prepare" => self.handle_run_resume_prepare(inner, false, is_active)?,
            "run-resume-files-prepare" => self.handle_run_resume_prepare(inner, true, is_active)?,
            "run-directory-prepare" | "run-directory-files-prepare" => {
                self.handle_run_directory(inner_action, inner, is_active)?
            }
            other => {
                return Err(format!(
                    "Unsupported run-interactive-prepare inner action '{other}'."
                ));
            }
        };
        let run_id = extract_run_id_from_prepare_result(inner_action, &result)?;
        if let Some(run_arc) = lock_mutex(&self.runs).get(&run_id).cloned() {
            lock_mutex(&run_arc).interactive = true;
        }
        Ok(result)
    }

    pub(super) fn handle_run_tool_events_prepare(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let inner = command
            .get("command")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing tool-events preparation command.".to_owned())?;
        let inner_action = req_nonempty_str(inner, "action", 64)?;
        let mut result = match inner_action {
            "run-interactive-prepare" => self.handle_run_interactive_prepare(inner, is_active)?,
            "run-prepare" => self.handle_run_prepare(inner, false, is_active)?,
            "run-files-prepare" => self.handle_run_prepare(inner, true, is_active)?,
            "run-resume-prepare" => self.handle_run_resume_prepare(inner, false, is_active)?,
            "run-resume-files-prepare" => self.handle_run_resume_prepare(inner, true, is_active)?,
            "run-directory-prepare" | "run-directory-files-prepare" => {
                self.handle_run_directory(inner_action, inner, is_active)?
            }
            other => {
                return Err(format!(
                    "Unsupported run-tool-events-prepare inner action '{other}'."
                ));
            }
        };
        let leaf_action = if inner_action == "run-interactive-prepare" {
            inner
                .get("command")
                .and_then(|c| c.get("action"))
                .and_then(Value::as_str)
                .unwrap_or(inner_action)
        } else {
            inner_action
        };
        let run_id = extract_run_id_from_prepare_result(leaf_action, &result)?;
        if let Some(run_arc) = lock_mutex(&self.runs).get(&run_id).cloned() {
            let mut guard = lock_mutex(&run_arc);
            guard.tool_events = true;
            guard.format_version = HOST_RUN_TOOL_EVENT_FORMAT_VERSION;
        }
        if let Some(obj) = result.as_object_mut() {
            if let Some(run_obj) = obj.get_mut("run").and_then(Value::as_object_mut) {
                run_obj.insert(
                    "formatVersion".to_owned(),
                    json!(HOST_RUN_TOOL_EVENT_FORMAT_VERSION),
                );
            } else {
                obj.insert(
                    "formatVersion".to_owned(),
                    json!(HOST_RUN_TOOL_EVENT_FORMAT_VERSION),
                );
            }
        }
        Ok(result)
    }

    pub(super) fn handle_run_start(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let run_id = req_nonempty_str(command, "runId", 64)?;
        validate_uuid(run_id, "runId")?;
        let run_arc = lock_mutex(&self.runs)
            .get(run_id)
            .cloned()
            .ok_or_else(|| "Controlled run not found or expired.".to_owned())?;

        let (
            thread_id,
            format_version,
            project_id,
            agent_kind,
            runtime_variant,
            model,
            effort,
            approval_policy,
            sandbox_mode,
            prompt,
            attachments,
            resume,
        ) = {
            let mut guard = lock_mutex(&run_arc);
            if guard.started {
                return Err("Controlled run has already been started.".to_owned());
            }
            guard.started = true;
            guard.last_access_ms = current_unix_ms();
            (
                guard.thread_id.clone(),
                guard.format_version,
                guard.project_id.clone(),
                guard.agent_kind.clone(),
                guard.runtime_variant.clone(),
                guard.model.clone(),
                guard.effort.clone(),
                guard.approval_policy.clone(),
                guard.sandbox_mode.clone(),
                guard.prompt.clone(),
                guard.attachments.clone(),
                guard.resume,
            )
        };

        let (subscription, sub_rx) = self.events.subscribe();
        let mut watcher = RunWatch {
            events: Arc::clone(&self.events),
            subscription,
            stop: Arc::new(AtomicBool::new(false)),
            worker: None,
        };
        let bridge_req = json!({
            "threadId": thread_id,
            "projectId": project_id,
            "agentKind": agent_kind,
            "runtimeVariant": runtime_variant,
            "model": model,
            "effort": effort,
            "approvalPolicy": approval_policy,
            "sandboxMode": sandbox_mode,
            "prompt": prompt,
            "attachments": attachments,
            "resume": resume,
        });
        let start_res = self.call_bridge(
            if resume {
                "resumeThreadTurn"
            } else {
                "startControlledRun"
            },
            bridge_req,
        );
        if let Err(err) = start_res {
            let mut guard = lock_mutex(&run_arc);
            guard.finished = true;
            guard.terminal_state = Some("failed".to_owned());
            guard.error = Some(err.clone());
            push_run_event(
                &mut guard,
                json!({
                    "type": "run.finished",
                    "state": "failed",
                    "historyCommitted": false,
                    "retirementConfirmed": false,
                    "error": err,
                }),
            );
            return Ok(json!({
                "formatVersion": format_version,
                "scope": "controlled-run",
                "runId": run_id,
                "threadId": thread_id,
                "result": {
                    "type": "run.finished",
                    "state": "failed",
                    "historyCommitted": false,
                    "retirementConfirmed": false,
                    "error": guard.error,
                }
            }));
        }

        let runs_map_ref = Arc::clone(&run_arc);
        let run_done = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
        let watcher_done = Arc::clone(&run_done);
        let watcher_stop = Arc::clone(&watcher.stop);
        let target_thread = thread_id.clone();
        watcher.worker = Some(thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(600);
            while !watcher_stop.load(Ordering::Acquire)
                && let Some(rem) = deadline.checked_duration_since(Instant::now())
            {
                match sub_rx.recv_timeout(rem) {
                    Ok((_, raw_frame)) => {
                        if watcher_stop.load(Ordering::Acquire) {
                            break;
                        }
                        let Ok(frame) = serde_json::from_str::<Value>(&raw_frame) else {
                            continue;
                        };
                        let Some(event) = frame.get("event") else {
                            continue;
                        };
                        if event.get("threadId").and_then(Value::as_str) != Some(&target_thread) {
                            continue;
                        }
                        let mut guard = lock_mutex(&runs_map_ref);
                        if apply_supervisor_event_to_run(&mut guard, event) {
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => break,
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            {
                let (done_lock, done_cv) = &*watcher_done;
                let mut done = lock_mutex(done_lock);
                *done = true;
                done_cv.notify_all();
            }
        }));

        // Wait until finished or aborted
        loop {
            is_active()?;
            let finished_snapshot = {
                let guard = lock_mutex(&run_arc);
                if guard.finished {
                    Some(json!({
                        "type": "run.finished",
                        "state": guard.terminal_state.as_deref().unwrap_or("completed"),
                        "historyCommitted": guard.history_committed,
                        "retirementConfirmed": guard.retirement_confirmed,
                        "error": guard.error,
                    }))
                } else {
                    None
                }
            };
            if let Some(mut finished_obj) = finished_snapshot {
                if let Some(map) = finished_obj.as_object_mut()
                    && map.get("error").is_some_and(Value::is_null)
                {
                    map.remove("error");
                }
                return Ok(json!({
                    "formatVersion": format_version,
                    "scope": "controlled-run",
                    "runId": run_id,
                    "threadId": thread_id,
                    "result": finished_obj,
                }));
            }
            let (done_lock, done_cv) = &*run_done;
            let guard = lock_mutex(done_lock);
            if *guard {
                drop(guard);
                if !lock_mutex(&run_arc).finished {
                    return Err("Controlled run event stream ended.".to_owned());
                }
            } else {
                let _ = done_cv.wait_timeout(guard, Duration::from_millis(200));
            }
        }
    }

    pub(super) fn handle_run_read(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let run_id = req_nonempty_str(command, "runId", 64)?;
        validate_uuid(run_id, "runId")?;
        let cursor = command
            .get("cursor")
            .and_then(Value::as_u64)
            .ok_or_else(|| "Missing non-negative run cursor.".to_owned())?
            as usize;
        let run_arc = lock_mutex(&self.runs)
            .get(run_id)
            .cloned()
            .ok_or_else(|| "Controlled run not found or expired.".to_owned())?;
        let mut guard = lock_mutex(&run_arc);
        guard.last_access_ms = current_unix_ms();
        let total = guard.events.len();
        let slice: Vec<Value> = if cursor < total {
            guard.events[cursor..total.min(cursor + 128)].to_vec()
        } else {
            Vec::new()
        };
        let next_cursor = cursor.min(total) + slice.len();
        let finished = guard.finished && next_cursor >= total;
        Ok(json!({
            "formatVersion": guard.format_version,
            "scope": "controlled-run",
            "runId": guard.run_id,
            "threadId": guard.thread_id,
            "cursor": cursor,
            "nextCursor": next_cursor,
            "events": slice,
            "finished": finished,
        }))
    }

    pub(super) fn handle_run_cancel(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let run_id = req_nonempty_str(command, "runId", 64)?;
        validate_uuid(run_id, "runId")?;
        let run_arc = lock_mutex(&self.runs)
            .get(run_id)
            .cloned()
            .ok_or_else(|| "Controlled run not found or expired.".to_owned())?;
        let (thread_id, format_version) = {
            let mut guard = lock_mutex(&run_arc);
            guard.finished = true;
            if guard.terminal_state.is_none() {
                guard.terminal_state = Some("cancelled".to_owned());
            }
            guard.retirement_confirmed = true;
            let history_committed = guard.history_committed;
            push_run_event(
                &mut guard,
                json!({
                    "type": "run.finished",
                    "state": "cancelled",
                    "historyCommitted": history_committed,
                    "retirementConfirmed": true,
                }),
            );
            (guard.thread_id.clone(), guard.format_version)
        };
        let _ = self.retire_thread_runtime(&thread_id);
        Ok(json!({
            "formatVersion": format_version,
            "scope": "controlled-run",
            "runId": run_id,
            "threadId": thread_id,
            "retired": true,
        }))
    }

    pub(super) fn handle_run_request_read(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let run_id = req_nonempty_str(command, "runId", 64)?;
        validate_uuid(run_id, "runId")?;
        let run_arc = lock_mutex(&self.runs)
            .get(run_id)
            .cloned()
            .ok_or_else(|| "Controlled run not found or expired.".to_owned())?;
        let mut guard = lock_mutex(&run_arc);
        if !guard.interactive {
            return Err("Interactive requests are not enabled on this run.".to_owned());
        }
        guard.last_access_ms = current_unix_ms();
        let req_val = guard.pending_request.as_ref().map(|pending| {
            json!({
                "requestToken": pending.request_token,
                "requestType": pending.request_type,
                "payload": pending.payload,
            })
        });
        Ok(json!({
            "formatVersion": guard.format_version,
            "scope": "controlled-run",
            "runId": guard.run_id,
            "threadId": guard.thread_id,
            "request": req_val,
        }))
    }

    pub(super) fn handle_run_request_respond(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let run_id = req_nonempty_str(command, "runId", 64)?;
        validate_uuid(run_id, "runId")?;
        let request_token = req_nonempty_str(command, "requestToken", 64)?;
        validate_uuid(request_token, "requestToken")?;
        let response = command
            .get("response")
            .ok_or_else(|| "Missing run response payload.".to_owned())?;
        let encoded_len = serde_json::to_string(response)
            .map(|s| s.len())
            .unwrap_or(usize::MAX);
        if encoded_len > HOST_RUN_REQUEST_BYTES {
            return Err("The run response exceeds 24 KiB.".to_owned());
        }

        let run_arc = lock_mutex(&self.runs)
            .get(run_id)
            .cloned()
            .ok_or_else(|| "Controlled run not found or expired.".to_owned())?;
        let (thread_id, format_version, pending) = {
            let mut guard = lock_mutex(&run_arc);
            if !guard.interactive {
                return Err("Interactive requests are not enabled on this run.".to_owned());
            }
            let pending = guard
                .pending_request
                .take()
                .ok_or_else(|| "No interactive request is pending for this run.".to_owned())?;
            if pending.request_token != request_token {
                guard.pending_request = Some(pending);
                return Err("Request token does not match the active pending request.".to_owned());
            }
            (guard.thread_id.clone(), guard.format_version, pending)
        };

        let _ = self.call_bridge(
            "resolveThreadServerRequest",
            json!({
                "threadId": thread_id,
                "requestId": pending.server_request_id,
                "method": pending.request_type,
                "incarnation": pending.incarnation,
                "response": response,
            }),
        )?;

        Ok(json!({
            "formatVersion": format_version,
            "scope": "controlled-run",
            "runId": run_id,
            "threadId": thread_id,
            "accepted": true,
        }))
    }

    pub(super) fn require_active_project(&self, project_id: &str) -> Result<Value, String> {
        let project = self
            .db
            .execute_op("read_project", &json!({ "id": project_id }))
            .map_err(|err| err.message)?;
        if project.is_null() {
            return Err(
                "Persisted project not found in this profile. Run projects list.".to_owned(),
            );
        }
        if project.get("disabled").and_then(Value::as_bool) == Some(true) {
            return Err(
                "The selected project is disabled. Enable it explicitly before running.".to_owned(),
            );
        }
        Ok(project)
    }

    pub(super) fn resolve_run_models(
        &self,
        agent_kind: &str,
        runtime_variant: Option<&str>,
        settings: &Map<String, Value>,
    ) -> Result<Vec<Value>, String> {
        if let Some(custom_list) = settings.get("customAcpAgents").and_then(Value::as_array)
            && let Some(custom) = custom_list.iter().find(|entry| {
                let id = entry.get("id").and_then(Value::as_str).unwrap_or("");
                format!("acp:{id}") == agent_kind || id == agent_kind
            })
            && let Some(models) = custom
                .get("definition")
                .and_then(|d| d.get("capabilities"))
                .and_then(|c| c.get("models"))
                .and_then(Value::as_array)
        {
            return Ok(models
                .iter()
                .filter_map(Value::as_str)
                .map(|m| json!({ "id": m, "label": m, "efforts": [] }))
                .collect());
        }

        if let Some(bridge) = &self.supervisor_bridge
            && let Ok(resp) = bridge.request(
                "listProviderModels",
                json!({
                    "agentKind": agent_kind,
                    "runtimeVariant": runtime_variant,
                }),
            )
            && let Some(models) = resp.get("models").and_then(Value::as_array)
        {
            return Ok(models.clone());
        }

        Ok(vec![json!({
            "id": "default",
            "label": "Default",
            "efforts": []
        })])
    }

    pub(super) fn sweep_expired_runs(&self) {
        let now_ms = current_unix_ms();
        let mut guard = lock_mutex(&self.runs);
        guard.retain(|_, arc| {
            let run = lock_mutex(arc);
            !run.finished || now_ms.saturating_sub(run.last_access_ms) <= HOST_RUN_IDLE_TTL_MS
        });
    }
}

pub(super) fn req_run_prompt(command: &Map<String, Value>) -> Result<String, String> {
    let prompt = req_nonempty_str(command, "prompt", 16_384)?;
    let trimmed = prompt.trim_start();
    if prompt.trim().is_empty() || trimmed.starts_with('/') {
        return Err(
            "Run requires a plain prompt. Use an interactive client for slash commands.".to_owned(),
        );
    }
    Ok(prompt.to_owned())
}

pub(super) fn stage_run_files(
    command: &Map<String, Value>,
    base_dir: &Path,
) -> Result<Vec<Value>, String> {
    let files = command
        .get("files")
        .and_then(Value::as_array)
        .ok_or_else(|| "Missing files array.".to_owned())?;
    if files.is_empty() || files.len() > HOST_RUN_MAX_FILES {
        return Err(format!(
            "Controlled runs support 1..={HOST_RUN_MAX_FILES} files."
        ));
    }
    let attach_dir = base_dir.join("attachments");
    fs::create_dir_all(&attach_dir)
        .map_err(|err| format!("Failed to prepare CLI attachment storage: {err}"))?;

    let mut staged = Vec::with_capacity(files.len());
    for file_val in files {
        let raw_path = file_val
            .as_str()
            .ok_or_else(|| "File path must be a string.".to_owned())?;
        if raw_path.is_empty() || raw_path.len() > 32_768 || raw_path.contains('\0') {
            return Err("Invalid file path.".to_owned());
        }
        let path = Path::new(raw_path);
        let meta =
            fs::metadata(path).map_err(|_| format!("Attachment file not found: {raw_path}"))?;
        if !meta.is_file() {
            return Err(format!("Attachment path is not a regular file: {raw_path}"));
        }
        if meta.len() > HOST_RUN_MAX_FILE_BYTES {
            return Err(format!("Attachment exceeds 20 MiB limit: {raw_path}"));
        }
        let bytes = fs::read(path)
            .map_err(|err| format!("Failed to read attachment '{raw_path}': {err}"))?;
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let digest = hex_encode(&hasher.finalize());
        let id = format!("att-{digest}");
        let dest = attach_dir.join(&id);
        if !dest.exists() {
            fs::write(&dest, &bytes)
                .map_err(|err| format!("Failed to stage attachment '{raw_path}': {err}"))?;
        }
        let filename = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("attachment");
        staged.push(json!({
            "id": id,
            "name": filename,
            "size": bytes.len(),
            "sha256": digest,
        }));
    }
    Ok(staged)
}

pub(super) fn extract_run_id_from_prepare_result(
    action: &str,
    result: &Value,
) -> Result<String, String> {
    if action == "run-directory-prepare" || action == "run-directory-files-prepare" {
        result
            .get("run")
            .and_then(|r| r.get("runId"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| "Directory run result missing runId.".to_owned())
    } else {
        result
            .get("runId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| "Run result missing runId.".to_owned())
    }
}

pub(super) fn default_run_policies(agent_kind: &str) -> (Vec<Value>, Vec<Value>) {
    let _ = agent_kind;
    let approval = vec![
        json!({ "id": "on-request", "label": "Ask before edits and commands" }),
        json!({ "id": "never", "label": "Full auto" }),
    ];
    let sandbox = vec![
        json!({ "id": "workspace-write", "label": "Workspace write" }),
        json!({ "id": "read-only", "label": "Read-only" }),
    ];
    (approval, sandbox)
}

pub(super) fn push_run_event(run: &mut HostRunState, event: Value) {
    let event_bytes = serde_json::to_string(&event).map(|s| s.len()).unwrap_or(64);
    if run.buffer_bytes.saturating_add(event_bytes) > HOST_RUN_BUFFER_BYTES
        && !run.events.is_empty()
    {
        return;
    }
    run.buffer_bytes = run.buffer_bytes.saturating_add(event_bytes);
    run.events.push(event);
}

pub(super) fn apply_supervisor_event_to_run(run: &mut HostRunState, event: &Value) -> bool {
    let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
    match event_type {
        "item-text-delta" | "item.text.delta" => {
            let item_id = event
                .get("itemId")
                .and_then(Value::as_str)
                .unwrap_or("item");
            let text = event.get("delta").and_then(Value::as_str).unwrap_or("");
            let clipped: String = text.chars().take(4_096).collect();
            let replace = event
                .get("replace")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            push_run_event(
                run,
                json!({
                    "type": "text.delta",
                    "itemId": item_id,
                    "text": clipped,
                    "replace": replace,
                }),
            );
            false
        }
        "tool-started" | "tool-updated" | "tool-completed" if run.tool_events => {
            let mapped_type = match event_type {
                "tool-started" => "tool.started",
                "tool-updated" => "tool.updated",
                _ => "tool.completed",
            };
            let item_id = event
                .get("itemId")
                .and_then(Value::as_str)
                .unwrap_or("tool");
            let item_type = event
                .get("itemType")
                .and_then(Value::as_str)
                .unwrap_or("toolCall");
            let tool_name = event
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("tool");
            let input_summary: String = event
                .get("inputSummary")
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .take(HOST_RUN_TOOL_SUMMARY_BYTES)
                .collect();
            let mut obj = Map::new();
            obj.insert("type".to_owned(), json!(mapped_type));
            obj.insert("itemId".to_owned(), json!(item_id));
            obj.insert("itemType".to_owned(), json!(item_type));
            obj.insert("toolName".to_owned(), json!(tool_name));
            obj.insert("inputSummary".to_owned(), json!(input_summary));
            if let Some(out) = event.get("outputSummary").and_then(Value::as_str) {
                let clipped: String = out.chars().take(HOST_RUN_TOOL_SUMMARY_BYTES).collect();
                obj.insert("outputSummary".to_owned(), json!(clipped));
            }
            push_run_event(run, Value::Object(obj));
            false
        }
        "server-request-opened" if run.interactive => {
            let req_type = event
                .get("requestType")
                .and_then(Value::as_str)
                .unwrap_or("approval");
            let summary: String = event
                .get("summary")
                .and_then(Value::as_str)
                .unwrap_or("Interactive request")
                .chars()
                .take(2_000)
                .collect();
            let token = Uuid::new_v4().to_string();
            let req_id = event
                .get("requestId")
                .cloned()
                .unwrap_or_else(|| json!("0"));
            let incarnation = event
                .get("incarnation")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let payload = event
                .get("payload")
                .cloned()
                .unwrap_or_else(|| json!({ "summary": summary }));
            run.pending_request = Some(PendingRunRequest {
                request_token: token,
                request_type: req_type.to_owned(),
                payload,
                server_request_id: req_id,
                incarnation,
            });
            push_run_event(
                run,
                json!({
                    "type": "request.required",
                    "requestType": req_type,
                    "summary": summary,
                }),
            );
            false
        }
        "turn-completed" | "run.finished" => {
            let state = event
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("completed");
            run.finished = true;
            run.terminal_state = Some(state.to_owned());
            run.history_committed = event
                .get("historyCommitted")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            run.retirement_confirmed = event
                .get("retirementConfirmed")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            run.error = event
                .get("error")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let mut finished_ev = json!({
                "type": "run.finished",
                "state": state,
                "historyCommitted": run.history_committed,
                "retirementConfirmed": run.retirement_confirmed,
            });
            if let Some(err) = &run.error
                && let Some(map) = finished_ev.as_object_mut()
            {
                map.insert("error".to_owned(), json!(err));
            }
            push_run_event(run, finished_ev);
            true
        }
        _ => false,
    }
}
