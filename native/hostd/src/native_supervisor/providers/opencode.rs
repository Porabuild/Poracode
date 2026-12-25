//! OpenCode server sessions.

use super::one_shot::ServerRun;
use super::opencode_commands::{OpenCodeCommands, OpenCodeInput, OpenCodeRequest, agent_command};
use super::opencode_jobs::{self, OpenCodeJobControl, OpenCodeJobs};
use super::opencode_stream::{self, Delivered, OpenCodeEventFeed, Repair};
use super::*;
use crate::host_admin::redact_diagnostic_line;
use crate::native_supervisor::detection::capabilities::strip_ansi;
use crate::native_supervisor::detection::providers::opencode::{OpenCodeApi, legacy};

// ---------------------------------------------------------------------------
// OpenCodeHttpSse lane
// ---------------------------------------------------------------------------

/// How long opening a chat waits for its commands, so that the first turn
/// already knows them.
const COMMANDS_OPEN_WAIT: Duration = Duration::from_secs(5);

pub(super) enum OpenCodeReadyLine {
    Url(String),
    Password(String),
    Eof(String),
}

#[derive(Clone, Copy, Debug)]
pub(super) enum OpenCodePendingRequestKind {
    Permission,
    Form,
}

#[derive(Clone, Debug)]
pub(super) struct OpenCodePendingRequest {
    pub(super) kind: OpenCodePendingRequestKind,
    pub(super) raw_id: String,
    pub(super) session_id: String,
}

pub(super) fn cancel_opencode_pending_requests(
    requests: &Mutex<HashMap<String, OpenCodePendingRequest>>,
    sink: &dyn ProviderEventSink,
    thread_id: &str,
    ids: Vec<String>,
) {
    for id in ids {
        if lock_unpoisoned(requests).remove(&id).is_some() {
            sink.on_runtime_event(json!({
                "type": "request.resolved",
                "threadId": thread_id,
                "requestId": id,
                "outcome": "cancelled",
            }));
        }
    }
}

pub(super) fn resolve_opencode_request(
    requests: &Mutex<HashMap<String, OpenCodePendingRequest>>,
    sink: &dyn ProviderEventSink,
    thread_id: &str,
    id: &str,
    outcome: &str,
) {
    if lock_unpoisoned(requests).remove(id).is_some() {
        sink.on_runtime_event(json!({
            "type": "request.resolved",
            "threadId": thread_id,
            "requestId": id,
            "outcome": outcome,
        }));
    }
}

pub(super) fn opencode_permission_payload(data: &Value) -> (&'static str, Value) {
    let action = data["action"].as_str().unwrap_or("");
    let (kind, reason) = match action {
        "bash" | "shell" => (
            "command_execution_approval",
            "OpenCode wants to run a command.".to_owned(),
        ),
        "read" => (
            "file_read_approval",
            "OpenCode wants to read a file.".to_owned(),
        ),
        "edit" => (
            "file_change_approval",
            "OpenCode wants to edit files.".to_owned(),
        ),
        "task" | "subagent" => (
            "tool_call_approval",
            "OpenCode wants to start a subagent.".to_owned(),
        ),
        _ => (
            "tool_call_approval",
            format!("OpenCode wants to use {action}."),
        ),
    };
    let resources = data["resources"].as_array().cloned().unwrap_or_default();
    let target = resources
        .iter()
        .find_map(|value| value.as_str().filter(|s| !s.is_empty()))
        .or_else(|| data["metadata"]["target"].as_str());
    let mut details = json!({"toolName":action,
        "displayName":if matches!(action, "bash" | "shell") { "command" } else { action },
        "decisionReason":reason});
    if let Some(target) = target {
        let path = matches!(action, "read" | "edit");
        let mut input = json!({});
        input[if path { "path" } else { "command" }] = json!(target);
        if resources.len() > 1 {
            input[if path { "paths" } else { "commands" }] = json!(resources);
        }
        details["input"] = input;
    }
    let mut options = vec![
        json!({"optionId":"reject","label":"Deny"}),
        json!({"optionId":"once","label":"Allow"}),
    ];
    if data["save"].as_array().is_some_and(|save| !save.is_empty()) {
        options.push(json!({"optionId":"always","label":"Allow always"}));
    }
    (
        kind,
        json!({"summary":"Permission required","details":details,"options":options}),
    )
}

pub(super) fn opencode_form_payload(form: &Value) -> Value {
    let mut properties = serde_json::Map::new();
    let mut required = Vec::new();
    let mut links = Vec::new();
    for field in form["fields"].as_array().into_iter().flatten() {
        let Some(key) = field["key"].as_str() else {
            continue;
        };
        let kind = field["type"].as_str().unwrap_or("");
        if kind == "external" {
            if let Some(url) = field["url"].as_str() {
                let mut link = json!({"url":url,"title":field["title"].as_str().unwrap_or(url)});
                if let Some(description) = field.get("description") {
                    link["description"] = description.clone();
                }
                links.push(link);
            }
            continue;
        }
        let mut property = json!({"type":if kind == "multiselect" { "array" } else { kind }});
        for name in ["title", "description", "default"] {
            if let Some(value) = field.get(name) {
                property[name] = value.clone();
            }
        }
        if field["required"].as_bool() != Some(false) {
            required.push(key);
        }
        if let Some(conditions) = field["when"].as_array() {
            let conditions: Vec<_> = conditions
                .iter()
                .filter_map(|condition| {
                    let key = condition["key"].as_str()?;
                    match condition["op"].as_str()? {
                        "eq" => Some(json!({"field":key,"equals":condition["value"]})),
                        "neq" => Some(json!({"field":key,"notEquals":condition["value"]})),
                        _ => None,
                    }
                })
                .collect();
            property["visibleWhen"] = json!(conditions);
        }
        let names: &[&str] = match kind {
            "number" | "integer" => &["minimum", "maximum"],
            "string" => &["minLength", "maxLength", "pattern", "format", "placeholder"],
            "multiselect" => &["minItems", "maxItems"],
            _ => &[],
        };
        for &name in names {
            if let Some(value) = field.get(name) {
                property[name] = value.clone();
            }
        }
        if matches!(kind, "string" | "multiselect") {
            property["allowCustom"] = json!(field["custom"].as_bool().unwrap_or(false));
            if let Some(options) = field["options"].as_array() {
                let choices: Vec<_> = options
                    .iter()
                    .map(|option| json!({"const":option["value"],"title":option["label"]}))
                    .collect();
                if kind == "multiselect" {
                    property["items"] = json!({"oneOf":choices});
                } else {
                    property["oneOf"] = json!(choices);
                }
            }
        }
        properties.insert(key.to_owned(), property);
    }
    let title = form["title"].as_str().unwrap_or("Input requested");
    json!({"summary":title,"details":{"structuredElicitation":{"mode":"form","message":title,
        "sourceText":"OpenCode","links":links,"requestedSchema":{"type":"object","properties":properties,"required":required}}}})
}

pub(super) fn finish_opencode_turn(
    active: &mut Option<String>,
    slot: &Mutex<Option<String>>,
    expected: Option<&str>,
) -> Option<String> {
    let mut slot = lock_unpoisoned(slot);
    let turn = active.as_deref().or(expected)?;
    if expected.is_some_and(|id| id != turn) || slot.as_deref() != Some(turn) {
        return None;
    }
    let finished = slot.take();
    *active = None;
    finished
}

/// Ends the turn that OpenCode reports as interrupted.
///
/// After a Stop, only the stopped turn may end: the report can arrive once a
/// newer turn is active. OpenCode also interrupts a run by itself, for example
/// when the user declines a tool call, and that ends the running turn.
pub(super) fn finish_interrupted_opencode_turn(
    active: &mut Option<String>,
    slot: &Mutex<Option<String>>,
    stopped: &Mutex<VecDeque<String>>,
) -> Option<String> {
    let stopped = lock_unpoisoned(stopped).pop_front();
    finish_opencode_turn(active, slot, stopped.as_deref())
}

pub(super) struct OpenCodeSessionHandle {
    pub(super) provider_id: String,
    pub(super) thread_id: String,
    pub(super) opencode_session_id: String,
    pub(super) goals: Arc<Mutex<OpenCodeGoals>>,
    pub(super) goal_signal: Arc<Condvar>,
    pub(super) goal_stopped: Arc<AtomicBool>,
    pub(super) goal_admitting: AtomicBool,
    pub(super) goal_workers: Arc<AtomicUsize>,
    pub(super) client: Arc<OpenCodeClient>,
    /// Where the server runs; attachment references resolve against it.
    pub(super) cwd: String,
    pub(super) in_wsl: bool,
    pub(super) initial_model: Option<String>,
    pub(super) initial_effort: Option<String>,
    pub(super) applied_model: Mutex<Option<(String, String, Option<String>)>>,
    pub(super) usage_fallback_model: Arc<Mutex<Option<String>>>,
    /// The agent the session had when it opened, which may be the user's own,
    /// or the one `/agent/<id>` chose since.
    pub(super) session_agent: Mutex<Option<String>>,
    pub(super) commands: Arc<OpenCodeCommands>,
    pub(super) commands_thread: Mutex<Option<JoinHandle<()>>>,
    /// The agent that runs the next turn.
    pub(super) applied_agent: Mutex<Option<String>>,
    pub(super) mcp: Mutex<opencode_mcp::OpenCodeMcp>,
    pub(super) pipe_writer: ExecdPipeWriter,
    pub(super) command_gate: Mutex<()>,
    pub(super) active_turn_id: Arc<Mutex<Option<String>>>,
    pub(super) interrupted_turns: Arc<Mutex<VecDeque<String>>>,
    pub(super) children: Arc<Mutex<OpenCodeChildren>>,
    pub(super) context: Arc<OpenCodeContext>,
    pub(super) transcript: Arc<Mutex<OpenCodeTranscript>>,
    pub(super) pending_requests: Arc<Mutex<HashMap<String, OpenCodePendingRequest>>>,
    /// Absent when the server's address cannot take the password.
    pub(super) jobs: Option<Arc<OpenCodeJobControl>>,
    pub(super) sse_thread: Mutex<Option<JoinHandle<()>>>,
    pub(super) stdout_thread: Mutex<Option<JoinHandle<()>>>,
    pub(super) closed: AtomicBool,
    pub(super) exited_emitted: Arc<AtomicBool>,
    pub(super) sink: Arc<dyn ProviderEventSink>,
}

impl OpenCodeSessionHandle {
    pub(super) fn sync_model(&self, config: Option<&Value>) -> Result<(), String> {
        let model = config
            .and_then(|value| value.get("model"))
            .and_then(Value::as_str)
            .or(self.initial_model.as_deref());
        let effort = match config {
            Some(value) => value.get("effort").and_then(Value::as_str),
            None => self.initial_effort.as_deref(),
        };
        let Some((provider, id)) = model.and_then(|model| model.split_once('/')) else {
            return Ok(());
        };
        if provider.is_empty() || id.is_empty() {
            return Ok(());
        }
        self.context.select_model(
            &format!("{provider}/{id}"),
            config
                .and_then(|value| value["contextSize"].as_str())
                .and_then(codex_context_tokens)
                .map(u64::from),
        );
        let variant = effort.filter(|value| !value.is_empty());
        let key = (
            provider.to_owned(),
            id.to_owned(),
            variant.map(str::to_owned),
        );
        let mut applied = lock_unpoisoned(&self.applied_model);
        if applied.as_ref() != Some(&key) {
            self.client
                .switch_model(&self.opencode_session_id, provider, id, variant)
                .map_err(|err| err.to_string())?;
            *applied = Some(key);
        }
        opencode_usage::update_fallback_model(
            &self.usage_fallback_model,
            Some(&format!("{provider}/{id}")),
        );
        Ok(())
    }

    /// Runs the next turn with the agent the thread's mode asks for.
    fn sync_agent(&self, config: &Value) -> Result<(), String> {
        let mut applied = lock_unpoisoned(&self.applied_agent);
        let chosen = lock_unpoisoned(&self.session_agent);
        let agent = opencode_agent(config, chosen.as_deref());
        if applied.as_deref() != Some(agent) {
            self.client
                .switch_agent(&self.opencode_session_id, agent)
                .map_err(|err| err.to_string())?;
            *applied = Some(agent.to_owned());
        }
        Ok(())
    }

    /// Runs `/agent/<id>`, which changes the thread's agent and asks nothing.
    fn choose_agent(&self, agent: &str) -> Result<(), String> {
        let mut applied = lock_unpoisoned(&self.applied_agent);
        self.client
            .switch_agent(&self.opencode_session_id, agent)
            .map_err(|err| err.to_string())?;
        *applied = Some(agent.to_owned());
        *lock_unpoisoned(&self.session_agent) = Some(agent.to_owned());
        let mode = if agent == "plan" { "plan" } else { "agent" };
        self.sink.update_config(&mut |config| {
            config.insert("mode".to_owned(), json!(mode));
        });
        Ok(())
    }
}

/// The agent for a thread's mode, given the one its session had. Outside plan
/// mode that is the user's own agent, or `build` for a session left in `plan`.
pub(super) fn opencode_agent<'a>(config: &Value, current: Option<&'a str>) -> &'a str {
    match current {
        _ if config["mode"] == "plan" => "plan",
        Some("plan") | None => "build",
        Some(agent) => agent,
    }
}

impl ProviderSessionHandle for OpenCodeSessionHandle {
    fn accepts_turn_context(&self, _turn_id: &str, prompt: &str) -> bool {
        !self.commands.runs_as_command(prompt)
    }

    fn start_mcp_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: &Value,
        servers: &[UserMcpServer],
        builtins: &[McpServer],
        segments: Option<&Value>,
    ) -> Result<(), String> {
        {
            let mut mcp = lock_unpoisoned(&self.mcp);
            if self.closed.load(Ordering::Acquire) {
                return Err("OpenCode session is closed".to_owned());
            }
            mcp.sync(
                servers,
                builtins,
                config.get("approvalPolicy").and_then(Value::as_str),
            )?;
        }
        self.start_segmented_turn(turn_id, prompt, Some(config), segments)
    }

    fn start_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
    ) -> Result<(), String> {
        self.start_segmented_turn(turn_id, prompt, config, None)
    }

    fn start_segmented_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("OpenCode session is closed".to_owned());
        }
        let input = OpenCodeInput::new(prompt, segments, &self.cwd, self.in_wsl);
        let catalog = self.commands.catalog_for(&input);
        if let Some(agent) = agent_command(prompt, &catalog) {
            self.choose_agent(agent)?;
            let mut mapper = CanonicalTurnMapper::new(&self.thread_id);
            mapper.emit_turn_started(self.sink.as_ref(), turn_id);
            mapper.emit_turn_completed(self.sink.as_ref(), turn_id, "completed");
            return Ok(());
        }
        self.sync_model(config)?;
        if let Some(config) = config {
            self.sync_agent(config)?;
        }
        let request = input.request(&catalog);
        let gate = lock_unpoisoned(&self.command_gate);
        *lock_unpoisoned(&self.active_turn_id) = Some(turn_id.to_owned());
        // A command's request can stay open while it works, and Stop must not
        // wait for it.
        let _gate = (!matches!(request, OpenCodeRequest::Command { .. })).then_some(gate);
        if let Err(err) = self.commands.send(
            &self.client,
            &self.opencode_session_id,
            &request,
            &input.files,
            false,
        ) {
            let mut turn = lock_unpoisoned(&self.active_turn_id);
            if turn.as_deref() == Some(turn_id) {
                *turn = None;
            }
            return Err(err.to_string());
        }
        Ok(())
    }

    fn session_actions(&self) -> Vec<Value> {
        if self.jobs.is_none() || self.closed.load(Ordering::Acquire) {
            return Vec::new();
        }
        vec![
            json!({ "id": opencode_jobs::STOP_ACTION }),
            json!({ "id": opencode_jobs::OUTPUT_ACTION }),
        ]
    }

    fn invoke_session_action(&self, action_id: &str, payload: &Value) -> Result<Value, String> {
        match &self.jobs {
            Some(jobs) if !self.closed.load(Ordering::Acquire) => jobs.invoke(action_id, payload),
            _ => Err(format!("Unknown session action: {action_id}")),
        }
    }

    fn control_goal(&self, action: &str, objective: Option<&str>) -> Option<Result<(), String>> {
        Some((|| {
            if self.closed.load(Ordering::Acquire) || self.goal_stopped.load(Ordering::Acquire) {
                return Err("OpenCode session is closed".to_owned());
            }
            self.goal_admitting
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .map_err(|_| "An OpenCode goal command is awaiting admission.".to_owned())?;
            let _admission = OpenCodeGoalAdmission(&self.goal_admitting);
            let (source, revision, command, text) = {
                let goals = lock_unpoisoned(&self.goals);
                let (command, text) = goals.command(action, objective)?;
                (
                    goals.source.ok_or("No OpenCode goal is available.")?,
                    goals.revision,
                    command,
                    text,
                )
            };
            self.goal_workers
                .try_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                    (count < 8).then_some(count + 1)
                })
                .map_err(|_| "Too many pending OpenCode goal commands.".to_owned())?;
            let worker = OpenCodeGoalWorker(Arc::clone(&self.goal_workers));
            let client = Arc::clone(&self.client);
            let session_id = self.opencode_session_id.clone();
            let goals = Arc::clone(&self.goals);
            let signal = Arc::clone(&self.goal_signal);
            let sink = Arc::clone(&self.sink);
            let stopped = Arc::clone(&self.goal_stopped);
            let thread_id = self.thread_id.clone();
            let (tx, rx) = mpsc::sync_channel(1);
            thread::Builder::new().name("opencode-goal-command".to_owned()).spawn(move || {
                let _worker = worker;
                let result = if stopped.load(Ordering::Acquire) {
                    None
                } else {
                    Some(client.session_command(&session_id, &command, &text))
                };
                let _guard = lock_unpoisoned(&goals);
                let Some(result) = result else {
                    signal.notify_all();
                    return;
                };
                let sent = tx.send(result);
                signal.notify_all();
                if !stopped.load(Ordering::Acquire)
                    && let Err(mpsc::SendError(Err(error))) = sent
                {
                    let timed_out = matches!(&error, poracode_supervisor::opencode_client::OpenCodeClientError::Io(err)
                        if matches!(err.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock));
                    if !timed_out {
                        sink.on_runtime_event(json!({"type":"error","threadId":thread_id,
                            "message":format!("OpenCode goal command: {error}")}));
                    }
                }
            }).map_err(|err| err.to_string())?;
            let deadline = Instant::now() + Duration::from_secs(31);
            let mut goals = lock_unpoisoned(&self.goals);
            loop {
                if self.goal_stopped.load(Ordering::Acquire) {
                    return Err("OpenCode session is closed".to_owned());
                }
                match rx.try_recv() {
                    Ok(result) => return result.map_err(|err| err.to_string()),
                    Err(mpsc::TryRecvError::Disconnected) => {
                        return Err("OpenCode goal command worker exited.".to_owned());
                    }
                    Err(mpsc::TryRecvError::Empty) => {}
                }
                if goals.reflected(source, revision, action, objective) {
                    return Ok(());
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err("OpenCode goal command timed out.".to_owned());
                }
                goals = self
                    .goal_signal
                    .wait_timeout(goals, remaining)
                    .unwrap_or_else(|err| err.into_inner())
                    .0;
            }
        })())
    }

    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    fn thread_id(&self) -> &str {
        &self.thread_id
    }

    fn session_id(&self) -> Option<String> {
        Some(self.opencode_session_id.clone())
    }

    fn lane(&self) -> RuntimeLane {
        RuntimeLane::OpenCodeHttpSse
    }

    fn send_prompt(&self, turn_id: &str, prompt: &str) -> Result<(), String> {
        self.start_turn(turn_id, prompt, None)
    }

    fn supports_native_steer(&self) -> bool {
        true
    }

    fn steer_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
    ) -> Result<(), String> {
        self.steer_segmented_turn(turn_id, prompt, config, None)
    }

    fn steer_segmented_turn(
        &self,
        _turn_id: &str,
        prompt: &str,
        _config: Option<&Value>,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("OpenCode session is closed".to_owned());
        }
        if prompt.trim().is_empty() {
            return Err("prompt must not be empty".to_owned());
        }
        let input = OpenCodeInput::new(prompt, segments, &self.cwd, self.in_wsl);
        let catalog = self.commands.catalog_for(&input);
        if let Some(agent) = agent_command(prompt, &catalog) {
            return self.choose_agent(agent);
        }
        self.commands
            .send(
                &self.client,
                &self.opencode_session_id,
                &input.request(&catalog),
                &input.files,
                true,
            )
            .map_err(|err| err.to_string())
    }

    fn cancel(&self) -> Result<(), String> {
        let _command = lock_unpoisoned(&self.command_gate);
        let turn = lock_unpoisoned(&self.active_turn_id).clone();
        let Some(turn_id) = turn.as_deref() else {
            // Background subagents can outlive the turn that launched them.
            for child in lock_unpoisoned(&self.children).running() {
                let _ = self.client.interrupt_session(&child);
            }
            return Ok(());
        };
        let ids = lock_unpoisoned(&self.pending_requests)
            .keys()
            .cloned()
            .collect();
        {
            let mut interrupted = lock_unpoisoned(&self.interrupted_turns);
            if !interrupted.iter().any(|id| id == turn_id) {
                interrupted.push_back(turn_id.to_owned());
                if interrupted.len() > 16 {
                    interrupted.pop_front();
                }
            }
        }
        let children = lock_unpoisoned(&self.children).running();
        let interrupted = self.client.interrupt_session(&self.opencode_session_id);
        for child in children {
            // One refusal must not spare the other subagents.
            let _ = self.client.interrupt_session(&child);
        }
        if !matches!(interrupted, Ok(true)) {
            lock_unpoisoned(&self.interrupted_turns).retain(|id| id != turn_id);
        }
        if !interrupted.map_err(|err| err.to_string())? {
            return Ok(());
        }
        cancel_opencode_pending_requests(
            &self.pending_requests,
            self.sink.as_ref(),
            &self.thread_id,
            ids,
        );
        Ok(())
    }

    fn respond_server_request(&self, request_id: &str, response: Value) -> Result<(), String> {
        let entry = lock_unpoisoned(&self.pending_requests)
            .get(request_id)
            .cloned()
            .ok_or_else(|| format!("Unknown or already resolved OpenCode request: {request_id}"))?;
        let outcome = match entry.kind {
            OpenCodePendingRequestKind::Permission => {
                if matches!(
                    response
                        .get("decision")
                        .or_else(|| response.get("optionId"))
                        .and_then(Value::as_str),
                    Some("accept" | "approve" | "allow" | "once" | "acceptForSession" | "always")
                ) {
                    "accepted"
                } else {
                    "declined"
                }
            }
            OpenCodePendingRequestKind::Form => {
                if matches!(
                    response.get("action").and_then(Value::as_str),
                    Some("cancel" | "decline")
                ) {
                    "cancelled"
                } else {
                    "answered"
                }
            }
        };
        let res = match entry.kind {
            OpenCodePendingRequestKind::Permission => {
                self.client
                    .reply_permission(&entry.session_id, &entry.raw_id, &response)
            }
            OpenCodePendingRequestKind::Form => {
                let reject = matches!(
                    response.get("action").and_then(Value::as_str),
                    Some("cancel" | "decline")
                );
                self.client
                    .reply_form(&entry.session_id, &entry.raw_id, &response, reject)
            }
        };
        res.map_err(|err| err.to_string())?;
        resolve_opencode_request(
            &self.pending_requests,
            self.sink.as_ref(),
            &self.thread_id,
            request_id,
            outcome,
        );
        Ok(())
    }

    fn rollback(&self, num_turns: u64) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("OpenCode session is closed".to_owned());
        }
        if num_turns == 0 {
            return Ok(());
        }
        let boundary = self
            .client
            .rollback_boundary(&self.opencode_session_id, num_turns)
            .map_err(|err| err.to_string())?
            .ok_or_else(|| "The rollback count exceeds the conversation history.".to_owned())?;
        self.client
            .revert_session(&self.opencode_session_id, &boundary)
            .map_err(|err| err.to_string())
    }

    fn settle_open_rows(&self) {
        settle_opencode_transcript(&self.transcript, &self.thread_id, self.sink.as_ref());
    }

    fn close(&self) -> Result<(), String> {
        if !self.closed.swap(true, Ordering::AcqRel) {
            let _goals = lock_unpoisoned(&self.goals);
            self.goal_stopped.store(true, Ordering::Release);
            self.goal_signal.notify_all();
        }
        self.commands.stop();
        if !self.pipe_writer.close()? {
            return Err("Provider process retirement was not confirmed.".to_owned());
        }
        self.context.close();
        if let Some(handle) = lock_unpoisoned(&self.commands_thread).take()
            && handle.thread().id() != thread::current().id()
        {
            let _ = handle.join();
        }
        if let Some(handle) = lock_unpoisoned(&self.stdout_thread).take()
            && handle.thread().id() != thread::current().id()
        {
            let _ = handle.join();
        }
        if let Some(handle) = lock_unpoisoned(&self.sse_thread).take()
            && handle.thread().id() != thread::current().id()
        {
            let _ = handle.join();
        }
        emit_session_exited_once(
            &self.exited_emitted,
            self.sink.as_ref(),
            &self.thread_id,
            None,
        );
        Ok(())
    }
}

impl Drop for OpenCodeSessionHandle {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

pub(super) fn parse_opencode_ready_url(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if let Some(idx) = trimmed.find("http://") {
        let rest = &trimmed[idx..];
        let url_part = rest.split_whitespace().next()?;
        return Some(url_part.to_owned());
    }
    if let Some(idx) = trimmed.find("https://") {
        let rest = &trimmed[idx..];
        let url_part = rest.split_whitespace().next()?;
        return Some(url_part.to_owned());
    }
    None
}

pub(super) fn url_to_socket_addr(raw_url: &str) -> Result<SocketAddr, String> {
    let parsed =
        Url::parse(raw_url).map_err(|err| format!("invalid OpenCode URL {raw_url}: {err}"))?;
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| format!("OpenCode URL missing port: {raw_url}"))?;
    let ip: IpAddr = match parsed.host_str() {
        Some("localhost") | None => IpAddr::V4(Ipv4Addr::LOCALHOST),
        Some(host) => host
            .parse::<IpAddr>()
            .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST)),
    };
    Ok(SocketAddr::new(ip, port))
}

/// A running `opencode serve`; closing `writer` stops it.
pub(super) struct OpenCodeServerProcess {
    pub(super) writer: ExecdPipeWriter,
    pub(super) stdout_thread: JoinHandle<()>,
    pub(super) url: String,
    pub(super) address: SocketAddr,
    pub(super) password: Option<String>,
    /// Set once the process's output ends.
    pub(super) exited: Arc<AtomicBool>,
}

/// Start `command args` in the thread's OpenCode scope and wait until it reports
/// where it listens.
pub(super) fn spawn_opencode_server(
    execd: &ExecdClient,
    config: &ProviderSessionConfig,
    command: &str,
    args: Vec<String>,
) -> Result<OpenCodeServerProcess, String> {
    let pipe = spawn_pipe_for_config(execd, "opencode", command, args, config, BTreeMap::new())?;
    let (reader, writer) = pipe.split();

    let (ready_tx, ready_rx) = mpsc::channel::<OpenCodeReadyLine>();
    let exited = Arc::new(AtomicBool::new(false));
    let output_ended = Arc::clone(&exited);
    let stdout_thread = thread::Builder::new()
        .name(format!("provider-opencode-stdout-{}", config.thread_id))
        .spawn(move || {
            let mut buf = BufReader::new(reader);
            let mut line = String::new();
            let mut sent_url = false;
            // What it printed before it was ready says why it stopped.
            let mut tail: VecDeque<String> = VecDeque::new();
            loop {
                line.clear();
                match buf.read_line(&mut line) {
                    Ok(0) => {
                        let mut message =
                            "opencode serve exited before reporting its URL and password"
                                .to_owned();
                        for line in &tail {
                            message.push('\n');
                            message.push_str(line);
                        }
                        let _ = ready_tx.send(OpenCodeReadyLine::Eof(message));
                        break;
                    }
                    Ok(_) => {
                        let trimmed = line.trim();
                        if !sent_url {
                            keep_startup_line(&mut tail, trimmed);
                        }
                        if !sent_url
                            && (trimmed.starts_with("server listening")
                                || trimmed.contains("http://127.0.0.1:"))
                            && let Some(url) = parse_opencode_ready_url(trimmed)
                        {
                            sent_url = true;
                            let _ = ready_tx.send(OpenCodeReadyLine::Url(url));
                        }
                        if let Some(pw) = trimmed.strip_prefix("server password ") {
                            let pw = pw.trim();
                            if !pw.is_empty() {
                                let _ = ready_tx.send(OpenCodeReadyLine::Password(pw.to_owned()));
                            }
                        }
                    }
                    Err(err) => {
                        let _ = ready_tx.send(OpenCodeReadyLine::Eof(format!(
                            "opencode stdout read error: {err}"
                        )));
                        break;
                    }
                }
            }
            output_ended.store(true, Ordering::Release);
        })
        .map_err(|err| {
            let _ = writer.close();
            format!("failed to spawn OpenCode stdout reader: {err}")
        })?;

    let deadline = Instant::now() + OPENCODE_READY_TIMEOUT;
    let mut ready_url: Option<String> = None;
    let mut ready_password: Option<String> = config.env.get("OPENCODE_SERVER_PASSWORD").cloned();

    // The password follows the address; every request without it is refused.
    while ready_url.is_none() || ready_password.is_none() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            let _ = writer.close();
            let _ = stdout_thread.join();
            return Err("timed out waiting for the opencode serve URL and password".to_owned());
        }
        match ready_rx.recv_timeout(remaining) {
            Ok(OpenCodeReadyLine::Url(url)) => ready_url = Some(url),
            Ok(OpenCodeReadyLine::Password(pw)) => ready_password = Some(pw),
            Ok(OpenCodeReadyLine::Eof(msg)) => {
                let _ = writer.close();
                let _ = stdout_thread.join();
                return Err(msg);
            }
            Err(_) => {
                let _ = writer.close();
                let _ = stdout_thread.join();
                return Err("timed out waiting for the opencode serve URL and password".to_owned());
            }
        }
    }

    let Some(url) = ready_url else {
        let _ = writer.close();
        let _ = stdout_thread.join();
        return Err("opencode serve did not report a ready URL".to_owned());
    };
    let address = url_to_socket_addr(&url).inspect_err(|_| {
        let _ = writer.close();
    })?;

    Ok(OpenCodeServerProcess {
        writer,
        stdout_thread,
        url,
        address,
        password: ready_password,
        exited,
    })
}

const STARTUP_TAIL_LINES: usize = 8;
const STARTUP_LINE_CHARS: usize = 300;

/// Adds a line of server output to the tail shown when startup fails.
fn keep_startup_line(tail: &mut VecDeque<String>, line: &str) {
    if line.is_empty() || line.to_ascii_lowercase().contains("password") {
        return;
    }
    let line = redact_diagnostic_line(&strip_ansi(line));
    tail.push_back(line.chars().take(STARTUP_LINE_CHARS).collect());
    if tail.len() > STARTUP_TAIL_LINES {
        tail.pop_front();
    }
}

/// The arguments that start a server of this host's own.
pub(super) fn opencode_serve_args() -> Vec<String> {
    ["serve", "--hostname=127.0.0.1", "--port=0", "--print-logs"]
        .map(str::to_owned)
        .to_vec()
}

/// The client for a server, authenticated with the password it reported.
pub(super) fn opencode_client(address: SocketAddr, password: Option<&str>) -> OpenCodeClient {
    let client = OpenCodeClient::new(address);
    match password {
        Some(password) => client.with_authorization(format!(
            "Basic {}",
            STANDARD.encode(format!("opencode:{password}"))
        )),
        None => client,
    }
}

/// One utility answer from a server started for it: a session that is never
/// prompted, asked to generate, then removed.
pub(super) fn generate_once(run: &ServerRun<'_>) -> Result<String, String> {
    let mut config =
        ProviderSessionConfig::new(run.kind, format!("oneshot-{}", Uuid::new_v4()), run.cwd);
    config.env.clone_from(run.env);
    config.wsl.clone_from(&run.wsl);
    let mut args = run.args.to_vec();
    args.extend(opencode_serve_args());
    let server = spawn_opencode_server(run.execd, &config, run.command, args)?;
    let stop = |server: OpenCodeServerProcess| {
        let _ = server.writer.close();
        let _ = server.stdout_thread.join();
    };
    let client = opencode_client(server.address, server.password.as_deref());
    let session = Mutex::new(None::<String>);
    let outcome = std::thread::scope(|scope| {
        let request = scope.spawn(|| -> Result<String, String> {
            let error = |error: poracode_supervisor::opencode_client::OpenCodeClientError| {
                error.to_string()
            };
            let client = client.clone().with_timeout(run.timeout);
            let deadline = Instant::now() + run.timeout;
            while !client.plugins_ready(run.cwd).map_err(error)? {
                if run.cancel.load(Ordering::Acquire) || Instant::now() >= deadline {
                    return Err("OpenCode did not finish starting.".to_owned());
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            let id = client
                .create_session(&OpenCodeCreateSession::new().with_directory(run.cwd))
                .map_err(error)?
                .id;
            *lock_unpoisoned(&session) = Some(id.clone());
            if let Some((provider, model)) = run.model.split_once('/')
                && !provider.is_empty()
            {
                client
                    .switch_model(&id, provider, model, run.effort)
                    .map_err(error)?;
            }
            client.generate(&id, run.prompt).map_err(error)
        });
        let deadline = Instant::now() + run.timeout;
        while !request.is_finished() {
            if run.cancel.load(Ordering::Acquire) {
                // Stopping the server is what unblocks the pending request.
                return Err("one-shot prompt cancelled".to_owned());
            }
            if Instant::now() >= deadline {
                return Err("Agent timed out".to_owned());
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let answer = request
            .join()
            .map_err(|_| "OpenCode generation stopped unexpectedly.".to_owned())?;
        if let Some(id) = lock_unpoisoned(&session).take()
            && let Err(error) = client
                .clone()
                .with_timeout(Duration::from_secs(5))
                .delete_session(&id)
        {
            eprintln!("could not remove a temporary OpenCode session: {error}");
        }
        answer
    });
    // A scope waits for the request thread, so an abandoned request has to lose
    // its server first.
    stop(server);
    outcome
}

pub(super) fn open_opencode_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("opencode");
    let args = config
        .args_override
        .clone()
        .unwrap_or_else(opencode_serve_args);

    let (server, client, sse_client, sse_stream, session) =
        legacy::attach_where_saved(&config.env, |env| {
            let mut launch = config.clone();
            launch.env.clone_from(env);
            let server = spawn_opencode_server(execd, &launch, command, args.clone())?;
            let client = opencode_client(server.address, server.password.as_deref());
            let sse_client = opencode_client(server.address, server.password.as_deref())
                .with_timeout(OPENCODE_SSE_TIMEOUT);
            let opened = (|| -> Result<_, legacy::AttachError> {
                // The thread is in the earlier database: no sign-out may be
                // pending there when it is used.
                if *env != config.env && config.wsl.is_none() {
                    let password = server.password.as_deref().unwrap_or_default();
                    let api = OpenCodeApi::new(&server.url, password)
                        .ok_or_else(|| "The OpenCode server is not on this machine.".to_owned())?;
                    legacy::finish_sign_outs(Path::new(command), env, &api)?;
                }
                let stream = sse_client
                    .subscribe_events()
                    .map_err(|err| format!("failed to subscribe to OpenCode SSE stream: {err}"))?;
                let session = match config.resume_session_id.as_deref() {
                    Some(sid) => client.get_session(sid).map_err(|err| legacy::AttachError {
                        missing_session: legacy::is_missing_session(&err, sid),
                        message: err.to_string(),
                    })?,
                    None => client
                        .create_session(&OpenCodeCreateSession::new().with_directory(&config.cwd))
                        .map_err(|err| err.to_string())?,
                };
                Ok((stream, session))
            })();
            match opened {
                Ok((stream, session)) => Ok((server, client, sse_client, stream, session)),
                Err(error) => {
                    let _ = server.writer.close();
                    Err(error)
                }
            }
        })?;
    let OpenCodeServerProcess {
        writer,
        stdout_thread,
        url,
        address: addr,
        password: ready_password,
        exited: server_exited,
    } = server;

    let session_agent = session.raw["agent"].as_str().map(str::to_owned);
    let opencode_session_id = session.id;
    let mcp = (|| {
        let mut mcp = opencode_mcp::OpenCodeMcp::new(
            addr,
            ready_password.as_deref(),
            &config.cwd,
            &opencode_session_id,
        )?;
        mcp.sync(
            &config.user_mcp_servers,
            &config.mcp_servers,
            config.approval_mode.as_deref(),
        )?;
        Ok::<_, String>(mcp)
    })()
    .inspect_err(|_| {
        let _ = writer.close();
    })?;
    sink.on_session_ref(&opencode_session_id);
    let client = Arc::new(client);
    let goals = Arc::new(Mutex::new(OpenCodeGoals::default()));
    let sse_goals = Arc::clone(&goals);
    let goal_signal = Arc::new(Condvar::new());
    let sse_goal_signal = Arc::clone(&goal_signal);
    let goal_stopped = Arc::new(AtomicBool::new(false));
    let sse_goal_stopped = Arc::clone(&goal_stopped);
    let goal_client = Arc::clone(&client);
    let mut goal_config =
        ProviderSessionConfig::new(&config.provider_id, &config.thread_id, &config.cwd);
    for key in [
        "OPENCODE_GOAL_STATE_PATH",
        "XDG_DATA_HOME",
        "APPDATA",
        "HOME",
        "USERPROFILE",
    ] {
        if let Some(value) = config.env.get(key) {
            goal_config.env.insert(key.to_owned(), value.clone());
        }
    }
    let active_turn_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let interrupted_turns = Arc::new(Mutex::new(VecDeque::<String>::new()));
    let pending_requests: Arc<Mutex<HashMap<String, OpenCodePendingRequest>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let exited_emitted = Arc::new(AtomicBool::new(false));

    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.emit_session_started(sink.as_ref());

    let commands = Arc::new(OpenCodeCommands::default());
    let sse_commands = Arc::clone(&commands);

    let sse_sink = Arc::clone(&sink);
    let sse_thread_id = config.thread_id.clone();
    let sse_sid = opencode_session_id.clone();
    let usage_fallback_model = Arc::new(Mutex::new(None));
    opencode_usage::update_fallback_model(&usage_fallback_model, config.model.as_deref());
    let mut steps = opencode_usage::Steps::with_fallback_model(
        config.resume_session_id.is_none(),
        Arc::clone(&usage_fallback_model),
    );
    let sse_turn_slot = Arc::clone(&active_turn_id);
    let sse_interrupted_turns = Arc::clone(&interrupted_turns);
    let sse_requests = Arc::clone(&pending_requests);
    let children = Arc::new(Mutex::new(OpenCodeChildren::default()));
    let sse_children = Arc::clone(&children);
    let context = OpenCodeContext::new(&config.thread_id, &config.cwd, &client, Arc::clone(&sink));
    let sse_context = Arc::clone(&context);
    let transcript = Arc::new(Mutex::new(OpenCodeTranscript::new(
        &opencode_session_id,
        &config.thread_id,
    )));
    let sse_transcript = Arc::clone(&transcript);
    let sse_exited = Arc::clone(&exited_emitted);
    let jobs = Arc::new(Mutex::new(OpenCodeJobs::new(&config.thread_id)));
    let sse_jobs = Arc::clone(&jobs);
    let job_control =
        OpenCodeApi::new(&url, ready_password.as_deref().unwrap_or_default()).map(|api| {
            Arc::new(OpenCodeJobControl {
                api: Arc::new(api),
                session_id: opencode_session_id.clone(),
                cwd: config.cwd.clone(),
                jobs,
                sink: Arc::clone(&sink),
            })
        });
    let mut feed = OpenCodeEventFeed {
        client: sse_client,
        stream: sse_stream,
        session: opencode_session_id.clone(),
        delivered: Delivered::default(),
        queued: VecDeque::new(),
        repair: opencode_repair(OpenCodeRepair {
            control: job_control.clone(),
            thread_id: config.thread_id.clone(),
            turn: Arc::clone(&active_turn_id),
            requests: Arc::clone(&pending_requests),
            children: Arc::clone(&children),
            sink: Arc::clone(&sink),
        }),
        stopped: Arc::clone(&goal_stopped),
        server_exited,
    };

    let sse_thread = thread::Builder::new()
        .name(format!("provider-opencode-sse-{}", config.thread_id))
        .spawn(move || {
            let (goal_wake, goal_changes) = mpsc::sync_channel(1);
            let goal_stopped = sse_goal_stopped;
            let monitor_stopped = Arc::clone(&goal_stopped);
            let monitor_wake = goal_wake.clone();
            let monitor_goals = Arc::clone(&sse_goals);
            let monitor_signal = Arc::clone(&sse_goal_signal);
            let monitor_sink = Arc::clone(&sse_sink);
            let monitor_sid = sse_sid.clone();
            let monitor = thread::Builder::new()
                .name("opencode-goal-monitor".to_owned())
                .spawn(move || {
                    opencode_goal_monitor(
                        goal_client,
                        goal_config,
                        monitor_sid,
                        monitor_goals,
                        monitor_signal,
                        monitor_sink,
                        (monitor_stopped, monitor_wake, goal_changes),
                    )
                });
            let mut active_turn: Option<String> = None;
            let mut goal_tools: BTreeSet<String> = BTreeSet::new();
            while let Some((name, envelope)) = feed.next() {
                let event_type = envelope
                    .get("type")
                    .and_then(Value::as_str)
                    .or(name.as_deref())
                    .unwrap_or("");
                let data = envelope.get("data").unwrap_or(&envelope);
                let event = OpenCodeEvent {
                    kind: event_type,
                    id: envelope["id"].as_str(),
                    data,
                };
                lock_unpoisoned(&sse_children).observe(&sse_sid, event_type, data);
                let of_thread = |session: &str| {
                    session == sse_sid || lock_unpoisoned(&sse_children).contains(session)
                };
                if event_type == "experimental.job.updated" {
                    let info = &data["info"];
                    let changed = {
                        let mut jobs = lock_unpoisoned(&sse_jobs);
                        (info["sessionID"].as_str().is_some_and(of_thread)
                            || info["id"].as_str().is_some_and(|id| jobs.tracks(id)))
                        .then(|| jobs.observe(info, envelope["location"]["directory"].as_str()))
                        .flatten()
                    };
                    if let Some(changed) = changed {
                        sse_sink.on_runtime_event(changed);
                    }
                    continue;
                }
                if event_type.starts_with("session.tool.")
                    && data["sessionID"].as_str().is_some_and(of_thread)
                {
                    let changed = lock_unpoisoned(&sse_jobs).observe_tool(event_type, data);
                    if let Some(changed) = changed {
                        sse_sink.on_runtime_event(changed);
                    }
                }
                let mut transcript = lock_unpoisoned(&sse_transcript);
                if transcript.settled {
                    continue;
                }
                if let Some(ev_sid) = data
                    .get("sessionID")
                    .or_else(|| data.get("info").and_then(|i| i.get("sessionID")))
                    .and_then(Value::as_str)
                    && ev_sid != sse_sid
                {
                    let child = lock_unpoisoned(&sse_children).contains(ev_sid);
                    if child {
                        transcript
                            .subagents
                            .child_event(ev_sid, event, sse_sink.as_ref());
                    }
                    if !(child && opencode_child_request_event(event_type)) {
                        continue;
                    }
                }

                if matches!(event_type, "session.step.ended" | "session.step.failed")
                    && let Some(usage) = steps.finish(&sse_sid, data)
                {
                    sse_sink.on_runtime_event(
                        json!({"type":"usage.spent","threadId":sse_thread_id,"usage":usage}),
                    );
                }
                match event_type {
                    "rpc.opencode.goal.changed" => {
                        if data["sessionID"].as_str() == Some(sse_sid.as_str())
                            && let Some(goal) = data.get("goal")
                        {
                            lock_unpoisoned(&sse_goals).project(
                                OpenCodeGoalSource::Native,
                                goal,
                                &sse_sid,
                                &sse_thread_id,
                                sse_sink.as_ref(),
                            );
                            sse_goal_signal.notify_all();
                        }
                    }
                    "session.step.started" => steps.start(data),
                    "session.execution.started" => {
                        steps.begin_execution();
                        transcript.reply.reset();
                        transcript.errors.reset();
                        if let Some(tid) = observe_opencode_output(&mut active_turn, &sse_turn_slot)
                        {
                            mapper.emit_turn_started(sse_sink.as_ref(), &tid);
                        }
                    }
                    "session.text.delta"
                    | "session.reasoning.delta"
                    | "session.text.ended"
                    | "session.reasoning.ended" => {
                        let field = if event_type.ends_with(".delta") {
                            "delta"
                        } else {
                            "text"
                        };
                        if data[field].as_str().is_some_and(|text| !text.is_empty())
                            && let Some(tid) =
                                observe_opencode_output(&mut active_turn, &sse_turn_slot)
                        {
                            mapper.emit_turn_started(sse_sink.as_ref(), &tid);
                        }
                        transcript.handle(&sse_sid, event, &mut mapper, sse_sink.as_ref());
                    }
                    "session.inbox.enqueued" => {
                        sse_commands.inbox_enqueued(data, &mut mapper, sse_sink.as_ref());
                    }
                    "session.tool.input.started" | "session.tool.called" => {
                        if event_type == "session.tool.input.started"
                            && data["sessionID"].as_str() == Some(sse_sid.as_str())
                            && let (Some(id), Some(name)) =
                                (data["id"].as_str(), data["name"].as_str())
                            && matches!(
                                name,
                                "get_goal"
                                    | "create_goal"
                                    | "set_goal"
                                    | "update_goal"
                                    | "update_goal_plan"
                                    | "update_goal_status"
                                    | "update_goal_objective"
                                    | "stop_goal"
                                    | "replace_goal"
                                    | "clear_goal"
                            )
                            && id.len() <= 256
                        {
                            if goal_tools.len() >= 256 {
                                goal_tools.clear();
                            }
                            goal_tools.insert(id.to_owned());
                        }
                        if data["id"].is_string() {
                            if let Some(tid) =
                                observe_opencode_output(&mut active_turn, &sse_turn_slot)
                            {
                                mapper.emit_turn_started(sse_sink.as_ref(), &tid);
                            }
                            transcript.handle(&sse_sid, event, &mut mapper, sse_sink.as_ref());
                        }
                    }
                    "session.tool.success" | "session.tool.failed" => {
                        let tracked = data["id"].as_str().is_some_and(|id| goal_tools.remove(id));
                        if event_type == "session.tool.success"
                            && data["sessionID"].as_str() == Some(sse_sid.as_str())
                            && tracked
                            && let Some(content) = data["content"].as_array()
                            && let Ok(result) = serde_json::from_str::<Value>(
                                &content
                                    .iter()
                                    .filter_map(|part| part["text"].as_str())
                                    .collect::<String>(),
                            )
                            && let Some(goal) = result.get("goal")
                        {
                            lock_unpoisoned(&sse_goals).project(
                                OpenCodeGoalSource::Plugin,
                                goal,
                                &sse_sid,
                                &sse_thread_id,
                                sse_sink.as_ref(),
                            );
                            sse_goal_signal.notify_all();
                        }
                        transcript.handle(&sse_sid, event, &mut mapper, sse_sink.as_ref());
                    }
                    "session.execution.succeeded" | "session.idle" => {
                        if let Some(tid) =
                            finish_opencode_turn(&mut active_turn, &sse_turn_slot, None)
                        {
                            lock_unpoisoned(&sse_interrupted_turns).retain(|id| id != &tid);
                            transcript.end_turn(&mapper, sse_sink.as_ref());
                            mapper.emit_turn_completed(sse_sink.as_ref(), &tid, "completed");
                        }
                    }
                    "session.execution.failed" => {
                        transcript
                            .errors
                            .show(&data["error"], &mapper, sse_sink.as_ref());
                        if let Some(tid) =
                            finish_opencode_turn(&mut active_turn, &sse_turn_slot, None)
                        {
                            lock_unpoisoned(&sse_interrupted_turns).retain(|id| id != &tid);
                            transcript.end_turn(&mapper, sse_sink.as_ref());
                            mapper.emit_turn_completed(sse_sink.as_ref(), &tid, "failed");
                        }
                    }
                    "session.execution.interrupted" => {
                        // An interrupted thread takes its subagents with it.
                        transcript.subagents.close(sse_sink.as_ref());
                        if let Some(tid) = finish_interrupted_opencode_turn(
                            &mut active_turn,
                            &sse_turn_slot,
                            &sse_interrupted_turns,
                        ) {
                            transcript.end_turn(&mapper, sse_sink.as_ref());
                            mapper.emit_turn_completed(sse_sink.as_ref(), &tid, "interrupted");
                        }
                    }
                    "permission.asked" => {
                        if let Some(raw_id) = data.get("id").and_then(Value::as_str) {
                            let req_id = format!("opencode-perm:{raw_id}");
                            let sid = data
                                .get("sessionID")
                                .and_then(Value::as_str)
                                .unwrap_or(&sse_sid)
                                .to_owned();
                            lock_unpoisoned(&sse_requests).insert(
                                req_id.clone(),
                                OpenCodePendingRequest {
                                    kind: OpenCodePendingRequestKind::Permission,
                                    raw_id: raw_id.to_owned(),
                                    session_id: sid,
                                },
                            );
                            let (kind, payload) = opencode_permission_payload(data);
                            sse_sink.on_runtime_event(json!({
                                "type": "request.opened",
                                "threadId": sse_thread_id,
                                "requestId": req_id,
                                "requestType": kind,
                                "payload": payload,
                            }));
                        }
                    }
                    "permission.replied" => {
                        if let Some(raw_id) = data
                            .get("requestID")
                            .or_else(|| data.get("id"))
                            .and_then(Value::as_str)
                        {
                            let req_id = format!("opencode-perm:{raw_id}");
                            resolve_opencode_request(
                                &sse_requests,
                                sse_sink.as_ref(),
                                &sse_thread_id,
                                &req_id,
                                if data["reply"] == "reject" {
                                    "declined"
                                } else {
                                    "accepted"
                                },
                            );
                        }
                    }
                    "form.created" => {
                        let form = &data["form"];
                        if let Some(raw_id) = form["id"].as_str()
                            && let Some(sid) = form["sessionID"].as_str()
                            && (sid == sse_sid || lock_unpoisoned(&sse_children).contains(sid))
                        {
                            let req_id = format!("opencode-form:{raw_id}");
                            lock_unpoisoned(&sse_requests).insert(
                                req_id.clone(),
                                OpenCodePendingRequest {
                                    kind: OpenCodePendingRequestKind::Form,
                                    raw_id: raw_id.to_owned(),
                                    session_id: sid.to_owned(),
                                },
                            );
                            sse_sink.on_runtime_event(json!({
                                "type": "request.opened",
                                "threadId": sse_thread_id,
                                "requestId": req_id,
                                "requestType": "tool_user_input",
                                "payload": opencode_form_payload(form),
                            }));
                        }
                    }
                    "form.replied" | "form.cancelled" => {
                        if let Some(raw_id) = data["id"].as_str() {
                            let req_id = format!("opencode-form:{raw_id}");
                            resolve_opencode_request(
                                &sse_requests,
                                sse_sink.as_ref(),
                                &sse_thread_id,
                                &req_id,
                                if event_type == "form.cancelled" {
                                    "cancelled"
                                } else {
                                    "answered"
                                },
                            );
                        }
                    }
                    "session.step.ended" => {
                        transcript.end_step(data, &sse_thread_id, sse_sink.as_ref());
                        sse_context.step_ended(data);
                    }
                    "session.step.failed" => {
                        // A real failure is output of the turn it ends.
                        if data["error"]["type"] != "aborted"
                            && let Some(tid) =
                                observe_opencode_output(&mut active_turn, &sse_turn_slot)
                        {
                            mapper.emit_turn_started(sse_sink.as_ref(), &tid);
                        }
                        transcript.end_step(data, &sse_thread_id, sse_sink.as_ref());
                        transcript
                            .errors
                            .step_failed(data, &mut mapper, sse_sink.as_ref());
                    }
                    _ => {
                        transcript.handle(&sse_sid, event, &mut mapper, sse_sink.as_ref());
                    }
                }
            }
            lock_unpoisoned(&sse_transcript).close(&mapper, sse_sink.as_ref());
            let cleared = lock_unpoisoned(&sse_jobs).reset();
            if let Some(cleared) = cleared {
                sse_sink.on_runtime_event(cleared);
            }
            {
                let _goals = lock_unpoisoned(&sse_goals);
                goal_stopped.store(true, Ordering::Release);
                sse_goal_signal.notify_all();
            }
            let _ = goal_wake.try_send(());
            if let Ok(monitor) = monitor {
                let _ = monitor.join();
            }
            emit_session_exited_once(&sse_exited, sse_sink.as_ref(), &sse_thread_id, None);
        })
        .map_err(|err| {
            let _ = writer.close();
            format!("failed to spawn OpenCode SSE reader thread: {err}")
        })?;

    // The host skips its own additions for a command it has been told about.
    let commands_thread = commands.discover(&client, &config.cwd, &sink);
    commands.catalog(COMMANDS_OPEN_WAIT);

    Ok(Arc::new(OpenCodeSessionHandle {
        command_gate: Mutex::new(()),
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        opencode_session_id,
        goals,
        goal_signal,
        goal_stopped,
        goal_admitting: AtomicBool::new(false),
        goal_workers: Arc::new(AtomicUsize::new(0)),
        client,
        cwd: config.cwd.clone(),
        in_wsl: config.wsl.is_some(),
        initial_model: config.model.clone(),
        initial_effort: config.reasoning_effort.clone(),
        applied_model: Mutex::new(None),
        usage_fallback_model,
        applied_agent: Mutex::new(session_agent.clone()),
        session_agent: Mutex::new(session_agent),
        commands,
        commands_thread: Mutex::new(commands_thread),
        mcp: Mutex::new(mcp),
        pipe_writer: writer,
        active_turn_id,
        interrupted_turns,
        children,
        context,
        transcript,
        pending_requests,
        jobs: job_control,
        sse_thread: Mutex::new(Some(sse_thread)),
        stdout_thread: Mutex::new(Some(stdout_thread)),
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
    }))
}

/// What reading a thread back after a reconnect needs.
struct OpenCodeRepair {
    control: Option<Arc<OpenCodeJobControl>>,
    thread_id: String,
    turn: Arc<Mutex<Option<String>>>,
    requests: Arc<Mutex<HashMap<String, OpenCodePendingRequest>>>,
    children: Arc<Mutex<OpenCodeChildren>>,
    sink: Arc<dyn ProviderEventSink>,
}

/// Reconcile the thread with its server: its jobs, its open requests and what
/// its turn did meanwhile.
fn opencode_repair(context: OpenCodeRepair) -> Repair {
    Box::new(move |delivered| {
        let Some(control) = &context.control else {
            return Default::default();
        };
        if let Err(error) = control.resync() {
            eprintln!("[opencode] background jobs were not reconciled: {error}");
        }
        let running = lock_unpoisoned(&context.children).running();
        let session = &control.session_id;
        let mut snapshot = match opencode_stream::read_snapshot(&control.api, session, &running) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                eprintln!("[opencode] the thread was not reconciled: {error}");
                return Default::default();
            }
        };
        let request_id = |kind: &str, request: &Value| {
            format!(
                "opencode-{kind}:{}",
                request["id"].as_str().unwrap_or_default()
            )
        };
        let listed: HashSet<String> = snapshot
            .permissions
            .iter()
            .map(|permission| request_id("perm", permission))
            .chain(snapshot.forms.iter().map(|form| request_id("form", form)))
            .collect();
        // What the server no longer holds was settled during the gap, and what
        // the pane already shows is not opened again.
        let (stale, shown): (Vec<String>, HashSet<String>) = {
            let requests = lock_unpoisoned(&context.requests);
            let stale = requests
                .iter()
                .filter(|(id, request)| {
                    (request.session_id == *session || running.contains(&request.session_id))
                        && !listed.contains(*id)
                })
                .map(|(id, _)| id.clone())
                .collect();
            (stale, requests.keys().cloned().collect())
        };
        cancel_opencode_pending_requests(
            &context.requests,
            context.sink.as_ref(),
            &context.thread_id,
            stale,
        );
        snapshot
            .permissions
            .retain(|permission| !shown.contains(&request_id("perm", permission)));
        snapshot
            .forms
            .retain(|form| !shown.contains(&request_id("form", form)));
        let waiting = lock_unpoisoned(&context.turn).is_some();
        opencode_stream::recovery_events(session, &snapshot, delivered, waiting)
    })
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod startup_tests {
    use super::*;
    use crate::native_supervisor::execd_client::ExecdClientConfig;

    #[test]
    fn a_server_that_exits_early_says_what_it_printed_without_secrets() {
        let dir = tempfile::tempdir().expect("dir");
        let script = dir.path().join(if cfg!(windows) {
            "server.cmd"
        } else {
            "server.sh"
        });
        let lines = [
            "Configuration is invalid: unrecognized key",
            "server password hunter2",
            "apiKey=abc123",
        ];
        #[cfg(windows)]
        std::fs::write(
            &script,
            format!(
                "@echo off\r\n{}",
                lines.map(|line| format!("echo {line}\r\n")).concat()
            ),
        )
        .expect("script");
        #[cfg(unix)]
        crate::test_script::write_executable(
            &script,
            &format!(
                "#!/bin/sh\n{}",
                lines.map(|line| format!("echo '{line}'\n")).concat()
            ),
        );
        let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("execd");
        let cwd = dir.path().to_str().expect("path");
        let config = ProviderSessionConfig::new("opencode", "startup", cwd);
        let error =
            spawn_opencode_server(&execd, &config, script.to_str().expect("path"), Vec::new())
                .err()
                .expect("startup fails");
        assert!(
            error.contains("Configuration is invalid: unrecognized key"),
            "{error}"
        );
        assert!(error.contains("apiKey=[redacted]"), "{error}");
        assert!(
            !error.contains("hunter2") && !error.contains("abc123"),
            "{error}"
        );
    }
}
