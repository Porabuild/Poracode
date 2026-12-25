//! Rows for what OpenCode reports outside its assistant content: compaction,
//! the user's shell commands, skill activation and failed or retried steps.

use super::*;

const MAX_OPEN_SHELLS: usize = 64;
/// Streamed parts of a reply that are remembered for their final text.
const MAX_REPLY_PARTS: usize = 256;
const SETTLE_WAIT: Duration = Duration::from_millis(500);

/// The row name the chat pane renders as a context compaction.
const COMPACTION: &str = "ContextCompaction";
/// A compaction that did not finish stays an ordinary failed tool row, because
/// the compaction row cannot show a failure.
const COMPACTION_FAILED: &str = "Compaction failed";

/// What the thread shows beside its own assistant content and tools.
pub(super) struct OpenCodeTranscript {
    rows: OpenCodeRows,
    pub(super) reply: OpenCodeReply,
    pub(super) errors: OpenCodeTurnErrors,
    pub(super) subagents: OpenCodeSubagents,
    /// The session is about to be removed; later events would reopen rows.
    pub(super) settled: bool,
}

impl OpenCodeTranscript {
    pub(super) fn new(session: &str, thread_id: &str) -> Self {
        Self {
            rows: OpenCodeRows::default(),
            reply: OpenCodeReply::default(),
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
            "session.text.delta" | "session.reasoning.delta" => {
                self.reply.delta(event.kind, event.data, mapper, sink);
                true
            }
            "session.text.ended" | "session.reasoning.ended" => {
                self.reply.ended(event.kind, event.data, mapper, sink);
                true
            }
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
        self.reply.reset();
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

/// One text or reasoning part of a reply, or the share of it in one row.
struct ReplyPart {
    key: ReplyKey,
    item: String,
    text: String,
}

/// Whether it is reasoning, the assistant message and the part's ordinal in it.
type ReplyKey = (bool, String, u64);

fn reply_key(kind: &str, data: &Value) -> ReplyKey {
    (
        kind.starts_with("session.reasoning."),
        data["assistantMessageID"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        data["ordinal"].as_u64().unwrap_or_default(),
    )
}

/// What streamed of the running reply, so that each part's final text can
/// correct what the pane shows.
#[derive(Default)]
pub(super) struct OpenCodeReply {
    parts: VecDeque<ReplyPart>,
}

impl OpenCodeReply {
    pub(super) fn reset(&mut self) {
        self.parts.clear();
    }

    pub(super) fn delta(
        &mut self,
        kind: &str,
        data: &Value,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        if let Some(delta) = data["delta"].as_str().filter(|delta| !delta.is_empty()) {
            self.write(reply_key(kind, data), delta, mapper, sink);
        }
    }

    /// Writes into the row the mapper has open for this kind of content.
    fn write(
        &mut self,
        key: ReplyKey,
        text: &str,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let item = if key.0 {
            mapper.emit_reasoning_delta(sink, text);
            mapper.open_reasoning_item_id.clone()
        } else {
            mapper.emit_text_delta(sink, text);
            mapper.open_assistant_item_id.clone()
        };
        if let Some(item) = item {
            self.remember(key, item, text);
        }
    }

    fn remember(&mut self, key: ReplyKey, item: String, text: &str) {
        if let Some(part) = self
            .parts
            .iter_mut()
            .rev()
            .find(|part| part.key == key && part.item == item)
        {
            part.text.push_str(text);
            return;
        }
        if self.parts.len() >= MAX_REPLY_PARTS {
            self.parts.pop_front();
        }
        self.parts.push_back(ReplyPart {
            key,
            item,
            text: text.to_owned(),
        });
    }

    /// Appends the tail the pieces did not bring, or replaces the row's text
    /// where they differ from the final text.
    pub(super) fn ended(
        &mut self,
        kind: &str,
        data: &Value,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let Some(text) = data["text"].as_str() else {
            return;
        };
        let key = reply_key(kind, data);
        let streamed: String = self
            .parts
            .iter()
            .filter(|part| part.key == key)
            .map(|part| part.text.as_str())
            .collect();
        let row = self
            .parts
            .iter()
            .rev()
            .find(|part| part.key == key)
            .map(|part| part.item.clone());
        let stream = if key.0 {
            "reasoning_text"
        } else {
            "assistant_text"
        };
        match row {
            None if text.is_empty() => {}
            None => self.write(key.clone(), text, mapper, sink),
            Some(item) if text.starts_with(&streamed) => {
                let tail = &text[streamed.len()..];
                if !tail.is_empty() {
                    sink.on_runtime_event(json!({
                        "type":"content.delta","threadId":mapper.thread_id,"itemId":item,
                        "stream":stream,"delta":tail,
                    }));
                    self.remember(key.clone(), item, tail);
                }
            }
            Some(item) => {
                // What an earlier row already shows of this part stays there.
                let before: String = self
                    .parts
                    .iter()
                    .filter(|part| part.key == key && part.item != item)
                    .map(|part| part.text.as_str())
                    .collect();
                let rest = text.strip_prefix(&before).unwrap_or(text);
                for part in &mut self.parts {
                    if part.key == key && part.item == item {
                        part.text = rest.to_owned();
                    }
                }
                let row: String = self
                    .parts
                    .iter()
                    .filter(|part| part.item == item)
                    .map(|part| part.text.as_str())
                    .collect();
                sink.on_runtime_event(json!({
                    "type":"content.delta","threadId":mapper.thread_id,"itemId":item,
                    "stream":stream,"delta":row,"replace":true,
                }));
            }
        }
        // Finished reasoning must not stay shown as still thinking.
        if key.0
            && self.parts.iter().any(|part| {
                part.key == key && mapper.open_reasoning_item_id.as_ref() == Some(&part.item)
            })
        {
            mapper.close_reasoning(sink);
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
