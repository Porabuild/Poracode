//! Takes back the terminals that outlived the previous host: a running one is
//! attached again where its saved output ends, and the unsaved output of an
//! ended one is added to it. Anything that cannot be matched to its thread is
//! left to the executor, which ends it when its lease runs out.

use super::super::execd_client::Survivor;
use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};

/// What a terminal thread left in the database.
struct Saved {
    thread: Value,
    /// Location and status of a thread whose presentation is a terminal.
    session: Value,
    output_length: usize,
    /// How far into the executor's byte stream the saved output reaches.
    high_water_byte: u64,
    stream_generation_id: Option<String>,
}

impl ThreadSessionService {
    /// Call once at host start, after custody reconciliation and before
    /// requests are served: the executor keeps an orphan for 30 seconds.
    pub fn recover_surviving_terminals(&self) {
        let mut survivors = self.inner.backend.execd().survivors();
        // Running processes first: only they have a deadline.
        survivors.sort_by_key(|survivor| survivor.unsaved_output().is_some());
        for survivor in survivors {
            let result = match survivor.unsaved_output() {
                None => self.reattach_terminal(&survivor),
                Some(range) => self.save_ended_output(&survivor, range),
            };
            if let Err(error) = result {
                eprintln!(
                    "The terminal of thread {} was not recovered: {error}",
                    survivor.scope_key()
                );
            }
        }
        // Structured GUI / ACP orphans cannot be reattached; retire them right
        // away so resuming those threads does not wait out the 30s orphan lease.
        self.inner.backend.execd().retire_non_terminal_orphans();
    }

    /// `None` when the scope is not a terminal thread that still exists and is
    /// not being removed.
    fn saved_terminal(&self, survivor: &Survivor) -> Result<Option<Saved>, String> {
        let thread_id = survivor.scope_key();
        let read = |op: &str, params: Value| {
            self.inner
                .db
                .execute_op(op, &params)
                .map_err(|error| error.message)
        };
        let thread = read("read_thread", json!({ "id": thread_id }))?;
        if thread.is_null()
            || self
                .inner
                .db
                .removals()
                .refused_start(thread_id, thread["projectId"].as_str())
                .is_some()
        {
            return Ok(None);
        }
        let mut recovery = read(
            "read_terminal_recovery",
            json!({"threadId":thread_id,
                "executionGenerationId":survivor.execution_generation_id()}),
        )?;
        if recovery.is_null() {
            return Ok(None);
        }
        let ledger = &recovery["ledger"];
        if !ledger.is_null()
            && ledger["rootId"].as_str() != self.inner.backend.execd().custody_root_id().as_deref()
        {
            return Err("The saved output belongs to another executor root.".into());
        }
        let high_water_byte = ledger["highWaterByte"].as_u64().unwrap_or(0);
        let stream_generation_id = ledger["streamGenerationId"].as_str().map(str::to_owned);
        let session = recovery["session"].take();
        let output_length = session["outputLength"]
            .as_u64()
            .and_then(|length| usize::try_from(length).ok())
            .ok_or("The saved output cursor is invalid.")?;
        Ok(Some(Saved {
            thread,
            session,
            output_length,
            high_water_byte,
            stream_generation_id,
        }))
    }

    /// The saved tail, continued in memory so a client reads one transcript.
    fn restored_scrollback(&self, thread_id: &str) -> Result<(LiveScrollbackRing, u16), String> {
        let baseline = self
            .inner
            .db
            .execute_op("read_terminal_baseline", &json!({ "threadId": thread_id }))
            .map_err(|error| error.message)?;
        let bytes = STANDARD
            .decode(baseline["utf16le"].as_str().unwrap_or_default())
            .map_err(|_| "The saved output is unreadable.")?;
        let units: Vec<u16> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .collect();
        let columns: Vec<TerminalColumnChange> = baseline
            .get("columnChanges")
            .and_then(|changes| serde_json::from_value(changes.clone()).ok())
            .unwrap_or_default();
        let width = columns
            .last()
            .and_then(|change| change.columns)
            .and_then(|width| u16::try_from(width).ok())
            .unwrap_or(80);
        let output_length = baseline["toCursor"]
            .as_u64()
            .and_then(|length| usize::try_from(length).ok())
            .unwrap_or(0);
        Ok((
            LiveScrollbackRing::restored(
                MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS,
                output_length,
                &String::from_utf16_lossy(&units),
                &columns,
            ),
            width,
        ))
    }

    fn reattach_terminal(&self, survivor: &Survivor) -> Result<(), String> {
        let thread_id = survivor.scope_key().to_owned();
        let Some(saved) = self.saved_terminal(survivor)? else {
            return Ok(());
        };
        if saved.thread["archived"] == true {
            return Ok(());
        }
        let thread = &saved.thread;
        let agent_kind = thread["agentKind"]
            .as_str()
            .ok_or("The thread has no agent.")?
            .to_owned();
        let config = thread["config"].clone();
        let location = saved.session["projectLocation"].clone();
        let cwd = resolve_project_cwd(&json!({ "projectLocation": location }))?;
        // Its edits land in this project, which a crew lead may be watching.
        self.inner.crew_edits.located(&thread_id, &location);

        let instance_id = thread["agentInstanceId"]
            .as_str()
            .filter(|id| !id.is_empty());
        let target = match instance_id {
            Some(id) if !agent_kind.contains(':') => format!("{agent_kind}:{id}"),
            _ => agent_kind.clone(),
        };
        let plan = self.inner.backend.dispatcher().resolve(&target).ok();
        let (base_provider, kind_instance) = split_provider_instance_parts(&target);
        let provider_id = plan
            .as_ref()
            .map_or_else(|| base_provider.to_owned(), |plan| plan.provider_id.clone());
        let provider = super::super::providers::terminal_provider(&provider_id);
        let wsl = super::super::wsl_launch::WslTarget::select(&location, &config, &cwd)?;

        let (scrollback, cols) = self.restored_scrollback(&thread_id)?;
        let generation = new_generation();
        let instance = Uuid::new_v4().to_string();
        let session_ref = thread
            .get("sessionRef")
            .filter(|reference| reference.is_object())
            .cloned();
        let status = saved.session["status"]
            .as_str()
            .and_then(parse_thread_status)
            .filter(|status| {
                !matches!(
                    status,
                    ThreadStatus::Inactive | ThreadStatus::Error | ThreadStatus::Launching
                )
            })
            .unwrap_or(ThreadStatus::Idle);
        let attention = saved.session["attention"]
            .as_str()
            .and_then(parse_thread_attention)
            .filter(|_| status != ThreadStatus::Idle)
            .unwrap_or(ThreadAttention::None);

        // The launch's MCP grants and hook address belonged to the old host,
        // so the session holds none.
        let mut record = LiveThreadSession {
            cwd: cwd.clone(),
            skill_location: super::skill_prompts::skill_location(
                &json!({ "projectLocation": location }),
                &cwd,
            ),
            wsl_distro: None,
            wsl_launch: wsl.is_some(),
            agent_wsl: wsl,
            thread_id: thread_id.clone(),
            session_id: Uuid::new_v4().to_string(),
            agent_kind,
            provider_id: provider_id.clone(),
            presentation_mode: PresentationMode::Terminal,
            generation,
            status,
            attention,
            config,
            launch_config: None,
            session_ref: session_ref.clone(),
            can_resume_with_config: thread["canResumeWithConfig"] == true,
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
            mcp_title: None,
            launch_instructions: None,
            launch_instructions_turn: None,
            computer_use_access: None,
            app_controls_access: None,
            crossagent_access: None,
            browser_access: Vec::new(),
            app_routes: None,
            disabled_built_in_mcp_servers: Vec::new(),
            leads_crews: false,
            disabled_built_in_mcp_tools: HashMap::new(),
            active_turn_id: None,
            last_completed_event_turn_id: None,
            open_items: BTreeMap::new(),
            pending_steer: None,
            interrupting: None,
            stopped_turn_id: None,
            structured_handle: None,
            terminal: Some(TerminalRuntimeState {
                initial_submission: None,
                auto_answered: false,
                clock: TerminalClock::new(false),
                session_watch: None,
                resume: None,
                instance_id: instance.clone(),
                cols,
                rows: 24,
                scrollback,
                utf8: Utf8StreamBuffer::default(),
                exited: false,
                handle: None,
                input_serial: Arc::new(Mutex::new(0)),
                goal_pending: Arc::new(AtomicBool::new(false)),
            }),
            pending_requests: BTreeMap::new(),
            voice_connection: None,
            background_tasks: Vec::new(),
            _relay_files: Vec::new(),
            omitted_mcp: Vec::new(),
        };
        record.thread_mention_tools_available = record.cross_host_thread_reads_available();

        // Installed first: the replay starts before the attach call returns.
        {
            let mut guard = lock_unpoisoned(&self.inner.state);
            if guard.sessions.contains_key(&thread_id) {
                return Err("The thread already has a session.".into());
            }
            self.inner
                .sessions_registry
                .register(SupervisorSessionRegistration {
                    thread_id: thread_id.clone(),
                    provider_id,
                    instance_id: plan
                        .as_ref()
                        .and_then(|plan| plan.instance_id.clone())
                        .or_else(|| kind_instance.map(str::to_owned)),
                    runtime_lane: plan.as_ref().map_or(RuntimeLane::Acp, |plan| plan.lane),
                    generation,
                    started_at_ms: now_ms(),
                })
                .map_err(|error| error.to_string())?;
            guard.retained_terminals.remove(&thread_id);
            if let Some(id) = session_ref
                .as_ref()
                .and_then(|reference| reference["providerSessionId"].as_str())
            {
                guard.index_session_ref(&thread_id, None, Some(id));
            }
            guard.sessions.insert(thread_id.clone(), record);
        }
        let callbacks = self.build_terminal_callbacks(
            thread_id.clone(),
            generation,
            instance,
            Vec::new(),
            provider.map(|provider| &provider.status),
        );
        let (reply, handle) = match self.inner.backend.execd().reattach(
            survivor,
            saved.high_water_byte,
            saved.stream_generation_id.as_deref(),
            callbacks,
        ) {
            Ok(attached) => attached,
            Err(error) => {
                self.cleanup_failed_start(&thread_id, generation);
                return Err(error);
            }
        };

        let state_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            guard
                .sessions
                .get_mut(&thread_id)
                .filter(|session| session.generation == generation)
                .and_then(|session| {
                    let term = session.terminal.as_mut()?;
                    term.handle = Some(handle);
                    term.cols = reply.cols;
                    term.rows = reply.rows;
                    let _ = self.inner.sessions_registry.update_state(
                        &thread_id,
                        generation,
                        session.status,
                        session.attention,
                        now_ms(),
                    );
                    Some(session.thread_state_event(false))
                })
        };
        // Gone already when the process ended during the attach.
        let Some(mut state_event) = state_event else {
            return Ok(());
        };
        // The host restart did not end the turn after all.
        state_event["interruptedTurn"] = Value::Null;
        let boundary = crate::scrollback::ScrollbackEvent::ThreadStreamGeneration {
            thread_id: thread_id.clone(),
            from_cursor: saved.output_length,
            generation: reply.stream_generation_id.clone(),
        };
        if let Err(error) = self.inner.scrollback.handle_event(boundary) {
            eprintln!("Failed to mark the reattached output of {thread_id}: {error}");
        }
        self.inner.events.publish(json!({
            "type": "thread-stream-generation", "threadId": thread_id,
            "generation": reply.stream_generation_id, "fromCursor": saved.output_length,
        }));
        self.inner.publish_thread_state(&state_event);
        Ok(())
    }

    /// Adds an ended execution's unsaved output in one commit, which also lets
    /// the executor release it.
    fn save_ended_output(&self, survivor: &Survivor, range: (u64, u64)) -> Result<(), String> {
        let thread_id = survivor.scope_key();
        let Some(saved) = self.saved_terminal(survivor)? else {
            return Ok(());
        };
        let execd = self.inner.backend.execd();
        let to = range.1;
        let from = saved.high_water_byte.clamp(range.0, to);
        let bytes = execd.read_ended_output(survivor, from)?;
        if bytes.is_empty() {
            return execd.send_output_ack(survivor.execution_generation_id(), to);
        }
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let output_length = saved
            .output_length
            .saturating_add(crate::scrollback::utf16_len(&text));
        let root_id = execd
            .custody_root_id()
            .ok_or("Executor custody is unavailable.")?;
        self.inner.scrollback.enqueue_output(
            thread_id,
            text,
            output_length,
            &Uuid::new_v4().to_string(),
            None,
            Some(StreamCommitRef {
                execution_generation_id: survivor.execution_generation_id().to_owned(),
                // Output the executor no longer had cannot continue the
                // saved stream.
                stream_generation_id: saved
                    .stream_generation_id
                    .filter(|_| saved.high_water_byte >= range.0)
                    .unwrap_or_else(|| Uuid::new_v4().to_string()),
                scope_key: thread_id.to_owned(),
                root_id,
                high_water_byte: to,
                committed_at: None,
                cursor: Some(output_length),
                seq: None,
            }),
        );
        // Committed before anything can start in this thread again.
        self.inner.scrollback.drain(Some(thread_id))
    }
}
