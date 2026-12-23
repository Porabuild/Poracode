//! Rows for what OpenCode reports outside its assistant content: compaction,
//! the user's shell commands, skill activation and failed or retried steps.

use super::*;

const MAX_OPEN_SHELLS: usize = 64;
const SETTLE_WAIT: Duration = Duration::from_millis(500);

/// The row name the chat pane renders as a context compaction.
const COMPACTION: &str = "ContextCompaction";
/// A compaction that did not finish stays an ordinary failed tool row, because
/// the compaction row cannot show a failure.
const COMPACTION_FAILED: &str = "Compaction failed";

/// What the thread shows beside its own assistant content and tools.
pub(super) struct OpenCodeTranscript {
    rows: OpenCodeRows,
    pub(super) errors: OpenCodeTurnErrors,
    pub(super) subagents: OpenCodeSubagents,
    /// The session is about to be removed; later events would reopen rows.
    pub(super) settled: bool,
}

impl OpenCodeTranscript {
    pub(super) fn new(session: &str, thread_id: &str) -> Self {
        Self {
            rows: OpenCodeRows::default(),
            errors: OpenCodeTurnErrors::default(),
            subagents: OpenCodeSubagents::new(session, thread_id),
            settled: false,
        }
    }

    /// Shows an event of the thread's own session that needs no turn
    /// bookkeeping. Returns `false` for any other.
    pub(super) fn handle(
        &mut self,
        session: &str,
        event: OpenCodeEvent<'_>,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) -> bool {
        match event.kind {
            kind if kind.starts_with("session.tool.") => {
                if !self.subagents.tool_event(session, event, mapper, sink) {
                    self.rows.tools.event(kind, event.data, mapper, sink);
                }
                true
            }
            "session.retry.scheduled" => {
                opencode_retry_scheduled(event.data, &mapper.thread_id, sink);
                true
            }
            _ => self
                .rows
                .handle(event.kind, event.id, event.data, mapper, sink),
        }
    }

    /// Settles the calls of a finished step that never returned.
    pub(super) fn end_step(&mut self, data: &Value, thread_id: &str, sink: &dyn ProviderEventSink) {
        self.rows.end_step(data, thread_id, sink);
    }

    /// Closes what belongs to the turn that is ending.
    pub(super) fn end_turn(&mut self, mapper: &CanonicalTurnMapper, sink: &dyn ProviderEventSink) {
        self.rows.tools.close(None, &mapper.thread_id, sink);
        self.rows.close_compaction(mapper, sink);
        self.subagents.end_turn(sink);
        self.errors.reset();
    }

    /// Closes everything, when the session ends.
    pub(super) fn close(&mut self, mapper: &CanonicalTurnMapper, sink: &dyn ProviderEventSink) {
        self.subagents.close(sink);
        self.rows.close(mapper, sink);
        self.errors.reset();
    }
}

/// Closes the transcript for good from outside the event reader. The reader holds the
/// lock while the host handles an event, which can itself wait for the caller,
/// so a busy transcript is given up on.
pub(super) fn settle_opencode_transcript(
    transcript: &Mutex<OpenCodeTranscript>,
    thread_id: &str,
    sink: &dyn ProviderEventSink,
) {
    let deadline = Instant::now() + SETTLE_WAIT;
    let mut transcript = loop {
        match transcript.try_lock() {
            Ok(transcript) => break transcript,
            Err(std::sync::TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(5));
            }
            Err(std::sync::TryLockError::WouldBlock) => return,
        }
    };
    transcript.settled = true;
    transcript.close(&CanonicalTurnMapper::new(thread_id), sink);
}

/// The open operation rows of one session.
#[derive(Default)]
pub(super) struct OpenCodeRows {
    pub(super) tools: OpenCodeTools,
    compaction: Option<(String, Option<String>)>,
    shells: BTreeSet<String>,
}

impl OpenCodeRows {
    /// Shows a compaction, shell or skill event. Returns `false` for any other.
    pub(super) fn handle(
        &mut self,
        event_type: &str,
        event_id: Option<&str>,
        data: &Value,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) -> bool {
        match event_type {
            "session.compaction.started" => {
                self.close_compaction(mapper, sink);
                let item_id = format!("compact-{}", Uuid::new_v4());
                let reason = data["reason"].as_str().map(str::to_owned);
                let mut payload = json!({"name":COMPACTION,"status":"running"});
                if let Some(reason) = &reason {
                    payload["args"] = json!({"trigger":reason});
                }
                open_item(mapper, sink, &item_id, payload);
                self.compaction = Some((item_id, reason));
            }
            "session.compaction.ended" => {
                self.finish_compaction(mapper, sink, true, data["text"].as_str());
            }
            "session.compaction.failed" => {
                let message = data["error"]["message"].as_str();
                self.finish_compaction(mapper, sink, false, message);
            }
            "session.shell.started" | "session.shell.ended" => {
                self.shell(event_type == "session.shell.ended", data, mapper, sink);
            }
            "session.skill.activated" => skill(event_id, data, mapper, sink),
            _ => return false,
        }
        true
    }

    /// Settles the calls of a finished step that never returned.
    pub(super) fn end_step(&mut self, data: &Value, thread_id: &str, sink: &dyn ProviderEventSink) {
        if let Some(message) = data["assistantMessageID"].as_str() {
            self.tools.close(Some(message), thread_id, sink);
        }
    }

    /// A turn that ends leaves no compaction behind. A shell command is not part
    /// of a turn and keeps running.
    pub(super) fn close_compaction(
        &mut self,
        mapper: &CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        self.finish_compaction(mapper, sink, false, None);
    }

    /// Fails every row that is still open, when the session ends.
    pub(super) fn close(&mut self, mapper: &CanonicalTurnMapper, sink: &dyn ProviderEventSink) {
        self.tools.close(None, &mapper.thread_id, sink);
        self.close_compaction(mapper, sink);
        for item_id in std::mem::take(&mut self.shells) {
            sink.on_runtime_event(json!({
                "type":"item.completed","threadId":mapper.thread_id,"itemId":item_id,
                "payload":{"name":"bash","status":"error"},
            }));
        }
    }

    fn finish_compaction(
        &mut self,
        mapper: &CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
        succeeded: bool,
        result: Option<&str>,
    ) {
        let Some((item_id, reason)) = self.compaction.take() else {
            return;
        };
        let mut payload = json!({
            "name": if succeeded { COMPACTION } else { COMPACTION_FAILED },
            "status": if succeeded { "success" } else { "error" },
        });
        if let Some(reason) = reason {
            payload["args"] = json!({"trigger":reason});
        }
        if let Some(result) = result.filter(|text| !text.is_empty()) {
            payload["result"] = json!(result);
        }
        sink.on_runtime_event(json!({
            "type":"item.completed","threadId":mapper.thread_id,"itemId":item_id,
            "payload":payload,
        }));
    }

    fn shell(
        &mut self,
        ended: bool,
        data: &Value,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let shell = &data["shell"];
        let Some(id) = shell["id"].as_str().filter(|id| !id.is_empty()) else {
            return;
        };
        let item_id = format!("opencode-shell-{id}");
        let succeeded = shell["status"] == "exited" && shell["exit"].as_i64() == Some(0);
        let mut payload = json!({
            "name":"bash",
            "args":{"command":shell["command"].as_str().unwrap_or_default()},
            "status": match (ended, succeeded) {
                (false, _) => "running",
                (true, true) => "success",
                (true, false) => "error",
            },
        });
        if ended && let Some(output) = data["output"]["output"].as_str() {
            payload["result"] = json!(output);
        }
        if !self.shells.contains(&item_id) {
            open_item(mapper, sink, &item_id, payload.clone());
        }
        if ended {
            self.shells.remove(&item_id);
            sink.on_runtime_event(json!({
                "type":"item.completed","threadId":mapper.thread_id,"itemId":item_id,
                "payload":payload,
            }));
        } else if self.shells.len() < MAX_OPEN_SHELLS {
            self.shells.insert(item_id);
        }
    }
}

/// Starts a tool row below the text written so far.
fn open_item(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    item_id: &str,
    payload: Value,
) {
    mapper.close_assistant(sink);
    mapper.close_reasoning(sink);
    sink.on_runtime_event(json!({
        "type":"item.started","threadId":mapper.thread_id,"itemId":item_id,
        "itemType":"tool_call","payload":payload,
    }));
}

fn skill(
    event_id: Option<&str>,
    data: &Value,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) {
    let Some(name) = data["name"]
        .as_str()
        .or_else(|| data["id"].as_str())
        .filter(|name| !name.is_empty())
    else {
        return;
    };
    let id = event_id.map_or_else(|| Uuid::new_v4().to_string(), str::to_owned);
    let item_id = format!("opencode-skill-{id}");
    let mut payload = json!({"name":"Skill","args":{"skill":name},"status":"success"});
    if let Some(text) = data["text"].as_str() {
        payload["result"] = json!(text);
    }
    open_item(mapper, sink, &item_id, payload.clone());
    sink.on_runtime_event(json!({
        "type":"item.completed","threadId":mapper.thread_id,"itemId":item_id,
        "payload":payload,
    }));
}

/// The readable text of an OpenCode structured error.
pub(super) fn opencode_error_text(error: &Value) -> &str {
    [error, &error["message"], &error["type"]]
        .into_iter()
        .find_map(|value| value.as_str().filter(|text| !text.is_empty()))
        .unwrap_or("OpenCode session error")
}

/// The failure a turn has already shown. OpenCode reports one crash both for
/// the step and for the execution.
#[derive(Default)]
pub(super) struct OpenCodeTurnErrors {
    shown: Option<String>,
}

impl OpenCodeTurnErrors {
    pub(super) fn show(
        &mut self,
        error: &Value,
        mapper: &CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let message = opencode_error_text(error);
        if self.shown.as_deref() != Some(message) {
            self.shown = Some(message.to_owned());
            mapper.emit_error(sink, message);
        }
    }

    /// Closes the rows of a failed step. An aborted step was cut short on
    /// purpose (Stop, a declined tool call), so it shows no error.
    pub(super) fn step_failed(
        &mut self,
        data: &Value,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        mapper.close_open_items(sink, true);
        if data["error"]["type"] != "aborted" {
            self.show(&data["error"], mapper, sink);
        }
    }

    /// The same message in another turn is a new failure.
    pub(super) fn reset(&mut self) {
        self.shown = None;
    }
}

/// A scheduled retry is still active work, so it is only a transient warning.
pub(super) fn opencode_retry_scheduled(
    data: &Value,
    thread_id: &str,
    sink: &dyn ProviderEventSink,
) {
    sink.on_runtime_event(json!({
        "type":"warning","threadId":thread_id,
        "message":opencode_error_text(&data["error"]),
    }));
}
