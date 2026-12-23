//! Sub-agent rows: the `subagent` tool row and its child session's activity.
//!
//! The launch call returns as soon as the child session has started, so the row
//! stays running until the child reports the end of its run. Rows of the child
//! carry the launch row as their parent item.

use std::sync::atomic::AtomicU64;

use super::*;

const MAX_LAUNCHES: usize = 512;
const MAX_CHILDREN: usize = 256;
const MAX_PENDING_EVENTS: usize = 512;
const MAX_PENDING_BYTES: usize = 1024 * 1024;
const MAX_REPORT_BYTES: usize = 64 * 1024;
const INTERRUPTED: &str = "Interrupted: agent session ended before completion.";
const UNFINISHED: &str = "Tool execution ended without a result.";

/// Session, assistant message and tool call id of a launch.
type LaunchKey = (String, String, String);

/// One server event of a session.
#[derive(Clone, Copy)]
pub(super) struct OpenCodeEvent<'a> {
    pub(super) kind: &'a str,
    pub(super) id: Option<&'a str>,
    pub(super) data: &'a Value,
}

struct Launch {
    item_id: String,
    input: Option<Value>,
    result: Option<Value>,
    /// The call has returned and the child is still working.
    held: bool,
    steps: u64,
    last_tool: Option<String>,
}

#[derive(Clone, Copy)]
enum Outcome<'a> {
    /// The call ended, with no run of the child to report on.
    Call,
    Completed,
    Failed(&'a str),
    Cancelled,
}

struct ChildSession {
    mapper: CanonicalTurnMapper,
    rows: OpenCodeRows,
    /// The launch that runs this child now.
    launch: Option<LaunchKey>,
    /// The row this child's rows belong under. It outlives the launch.
    parent_item_id: Option<String>,
    /// The launch row held open for this child's run.
    held: Option<LaunchKey>,
    /// Rows reported before the launch named this child.
    pending: Vec<(String, Option<String>, Value)>,
    pending_bytes: usize,
    /// Text parts of the latest message, by ordinal.
    report: Option<(String, BTreeMap<u64, String>)>,
    ended: bool,
    last_tool: Option<String>,
}

/// Puts a child's new rows under its launch row.
struct ChildSink<'a> {
    inner: &'a dyn ProviderEventSink,
    parent: &'a str,
    started: AtomicU64,
}

impl ProviderEventSink for ChildSink<'_> {
    fn on_runtime_event(&self, mut event: Value) {
        if event["type"] == "item.started" && event.get("parentItemId").is_none() {
            event["parentItemId"] = json!(self.parent);
            self.started.fetch_add(1, Ordering::Relaxed);
        }
        self.inner.on_runtime_event(event);
    }
}

/// The launch rows and child sessions of one thread.
pub(super) struct OpenCodeSubagents {
    root: String,
    thread_id: String,
    launches: BTreeMap<LaunchKey, Launch>,
    children: BTreeMap<String, ChildSession>,
}

impl OpenCodeSubagents {
    pub(super) fn new(root: &str, thread_id: &str) -> Self {
        Self {
            root: root.to_owned(),
            thread_id: thread_id.to_owned(),
            launches: BTreeMap::new(),
            children: BTreeMap::new(),
        }
    }

    /// Handles a tool event of `session` that belongs to a launch. Returns
    /// `false` for every other tool, which is then shown as an ordinary row.
    pub(super) fn tool_event(
        &mut self,
        session: &str,
        event: OpenCodeEvent<'_>,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) -> bool {
        let data = event.data;
        let Some(tool_id) = data["id"].as_str() else {
            return false;
        };
        let key = (
            session.to_owned(),
            data["assistantMessageID"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            tool_id.to_owned(),
        );
        if event.kind == "session.tool.input.started" {
            if !data["name"].as_str().is_some_and(is_launch_tool) {
                return false;
            }
            if !self.launches.contains_key(&key) && self.launches.len() < MAX_LAUNCHES {
                mapper.close_assistant(sink);
                mapper.close_reasoning(sink);
                let launch = Launch {
                    item_id: format!("tool-{}", Uuid::new_v4()),
                    input: None,
                    result: None,
                    held: false,
                    steps: 0,
                    last_tool: None,
                };
                sink.on_runtime_event(json!({
                    "type":"item.started","threadId":self.thread_id,"itemId":launch.item_id,
                    "itemType":"tool_call","payload":launch.payload("running", Outcome::Call),
                }));
                self.launches.insert(key.clone(), launch);
            }
            return self.launches.contains_key(&key);
        }
        let Some(launch) = self.launches.get_mut(&key) else {
            return false;
        };
        let child = data["metadata"]["sessionID"]
            .as_str()
            .filter(|child| *child != session && *child != self.root)
            .map(str::to_owned);
        match event.kind {
            "session.tool.input.ended" | "session.tool.called" => {
                let input = if event.kind == "session.tool.called" {
                    data.get("input").filter(|input| input.is_object()).cloned()
                } else {
                    data["text"]
                        .as_str()
                        .and_then(|text| serde_json::from_str::<Value>(text).ok())
                        .filter(Value::is_object)
                };
                if input.is_some() {
                    launch.input = input;
                    self.update(&key, sink);
                }
            }
            "session.tool.progress" => {
                if let Some(child) = child {
                    self.link(&key, &child, sink);
                }
            }
            "session.tool.success" => {
                launch.result = content_result(&data["content"]);
                let Some(child) = child.filter(|child| self.ensure(child)) else {
                    self.complete(&key, Outcome::Call, sink);
                    return true;
                };
                let waited = data["metadata"]["status"] == "completed";
                // A run that ended under an earlier launch says nothing about
                // this call, which starts a new one.
                let ran = self.children.get(&child).is_some_and(|state| {
                    state.ended && state.launch.as_ref().is_none_or(|current| *current == key)
                });
                self.link(&key, &child, sink);
                if waited {
                    self.complete(&key, Outcome::Call, sink);
                } else if ran {
                    self.take_report(&child, &key);
                    self.complete(&key, Outcome::Completed, sink);
                } else {
                    self.hold(&key, &child, sink);
                }
            }
            "session.tool.failed" => {
                launch.result = content_result(&data["content"]);
                if let Some(child) = child {
                    self.link(&key, &child, sink);
                }
                let error = opencode_error_text(&data["error"]);
                self.complete(&key, Outcome::Failed(error), sink);
            }
            _ => {}
        }
        true
    }

    /// Follows one event of a child session of this thread.
    pub(super) fn child_event(
        &mut self,
        session: &str,
        event: OpenCodeEvent<'_>,
        sink: &dyn ProviderEventSink,
    ) {
        if session == self.root {
            return;
        }
        // A child is followed from its creation or its launch. What it still
        // reports after an interrupt settled it is dropped.
        if event.kind == "session.created" {
            self.ensure(session);
            return;
        }
        let Some(child) = self.children.get_mut(session) else {
            return;
        };
        let data = event.data;
        match event.kind {
            "session.execution.started" => {
                child.ended = false;
                child.report = None;
            }
            "session.execution.succeeded" => {
                self.end_run(session, Outcome::Completed, sink);
            }
            "session.execution.failed" => {
                let error = opencode_error_text(&data["error"]);
                self.end_run(session, Outcome::Failed(error), sink);
            }
            "session.execution.interrupted" => {
                self.end_run(session, Outcome::Cancelled, sink);
            }
            "session.text.ended" => child.add_report(data),
            kind if is_child_row_event(kind) => {
                if kind == "session.tool.input.started"
                    && let Some(name) = data["name"].as_str().filter(|name| !name.is_empty())
                {
                    child.last_tool = Some(name.to_owned());
                }
                if child.parent_item_id.is_some() {
                    self.show_child_rows(session, std::iter::once(event), sink);
                } else {
                    child.buffer(event);
                }
            }
            _ => {}
        }
    }

    /// Fails the launch calls of the thread's own session that never returned.
    pub(super) fn end_turn(&mut self, sink: &dyn ProviderEventSink) {
        let root = self.root.clone();
        self.fail_open_calls(&root, sink);
    }

    fn fail_open_calls(&mut self, session: &str, sink: &dyn ProviderEventSink) {
        let open: Vec<_> = self
            .launches
            .iter()
            .filter(|(key, launch)| key.0 == session && !launch.held)
            .map(|(key, _)| key.clone())
            .collect();
        for key in open {
            self.complete(&key, Outcome::Failed(UNFINISHED), sink);
        }
    }

    /// Settles everything, when the thread is interrupted or its session ends.
    /// A child's rows close before the row that holds them.
    pub(super) fn close(&mut self, sink: &dyn ProviderEventSink) {
        let sessions: Vec<_> = self.children.keys().cloned().collect();
        for session in sessions {
            self.end_run(&session, Outcome::Cancelled, sink);
        }
        let open: Vec<_> = self.launches.keys().cloned().collect();
        for key in open {
            self.complete(&key, Outcome::Failed(UNFINISHED), sink);
        }
        self.children.clear();
    }

    fn ensure(&mut self, session: &str) -> bool {
        if !self.children.contains_key(session) {
            if self.children.len() >= MAX_CHILDREN {
                return false;
            }
            self.children.insert(
                session.to_owned(),
                ChildSession {
                    mapper: CanonicalTurnMapper::new(&self.thread_id),
                    rows: OpenCodeRows::default(),
                    launch: None,
                    parent_item_id: None,
                    held: None,
                    pending: Vec::new(),
                    pending_bytes: 0,
                    report: None,
                    ended: false,
                    last_tool: None,
                },
            );
        }
        true
    }

    /// Ties a child to its launch and shows the rows it reported before.
    fn link(&mut self, key: &LaunchKey, session: &str, sink: &dyn ProviderEventSink) {
        let Some(item_id) = self.launches.get(key).map(|launch| launch.item_id.clone()) else {
            return;
        };
        if !self.ensure(session) {
            return;
        }
        let Some(child) = self.children.get_mut(session) else {
            return;
        };
        if child.launch.as_ref().is_some_and(|current| current != key) {
            child.ended = false;
        }
        child.launch = Some(key.clone());
        child.parent_item_id = Some(item_id);
        child.pending_bytes = 0;
        let pending = std::mem::take(&mut child.pending);
        let ended = child.ended;
        self.show_child_rows(
            session,
            pending.iter().map(|(kind, id, data)| OpenCodeEvent {
                kind,
                id: id.as_deref(),
                data,
            }),
            sink,
        );
        if ended {
            self.close_child_rows(session, false, sink);
        }
    }

    fn show_child_rows<'a>(
        &mut self,
        session: &str,
        events: impl Iterator<Item = OpenCodeEvent<'a>>,
        sink: &dyn ProviderEventSink,
    ) {
        // Taken out so that a launch inside this child can use the other state.
        let Some(mut child) = self.children.remove(session) else {
            return;
        };
        let parent = child.parent_item_id.clone().unwrap_or_default();
        let tagged = ChildSink {
            inner: sink,
            parent: &parent,
            started: AtomicU64::new(0),
        };
        for event in events {
            let data = event.data;
            match event.kind {
                "session.text.delta" => {
                    if let Some(delta) = data["delta"].as_str() {
                        child.mapper.emit_text_delta(&tagged, delta);
                    }
                }
                "session.reasoning.delta" => {
                    if let Some(delta) = data["delta"].as_str() {
                        child.mapper.emit_reasoning_delta(&tagged, delta);
                    }
                }
                "session.step.ended" => {
                    child.mapper.close_assistant(&tagged);
                    child.mapper.close_reasoning(&tagged);
                }
                "session.step.failed" => child.mapper.close_open_items(&tagged, true),
                kind if kind.starts_with("session.tool.") => {
                    if !self.tool_event(session, event, &mut child.mapper, &tagged) {
                        child_tool_row(event, &mut child.mapper, &tagged);
                    }
                }
                _ => {
                    child
                        .rows
                        .handle(event.kind, event.id, data, &mut child.mapper, &tagged);
                }
            }
        }
        // The panel of a child is closed most of the time, so the launch row
        // itself carries the progress.
        let started = tagged.started.load(Ordering::Relaxed);
        if let Some(key) = &child.launch
            && let Some(launch) = self.launches.get_mut(key)
        {
            let new_tool = child.last_tool.is_some() && child.last_tool != launch.last_tool;
            if started > 0 || new_tool {
                launch.steps += started;
                launch.last_tool.clone_from(&child.last_tool);
                self.update(key, sink);
            }
        }
        self.children.insert(session.to_owned(), child);
    }

    fn close_child_rows(&mut self, session: &str, failed: bool, sink: &dyn ProviderEventSink) {
        if let Some(child) = self.children.get_mut(session) {
            child.mapper.close_open_items(sink, failed);
            child.rows.close(&child.mapper, sink);
        }
    }

    fn end_run(&mut self, session: &str, outcome: Outcome<'_>, sink: &dyn ProviderEventSink) {
        if let Some(child) = self.children.get_mut(session) {
            child.ended = true;
        }
        self.close_child_rows(session, !matches!(outcome, Outcome::Completed), sink);
        self.fail_open_calls(session, sink);
        self.finish(session, outcome, sink);
    }

    fn hold(&mut self, key: &LaunchKey, session: &str, sink: &dyn ProviderEventSink) {
        let Some(child) = self.children.get_mut(session) else {
            return;
        };
        // A later call that continues the same child supersedes the row of the
        // run it joined.
        if child.held.as_ref().is_some_and(|held| held != key) {
            self.finish(session, Outcome::Completed, sink);
        }
        if let Some(child) = self.children.get_mut(session)
            && let Some(launch) = self.launches.get_mut(key)
        {
            child.held = Some(key.clone());
            launch.held = true;
            self.update(key, sink);
        }
    }

    /// Settles the launch row held for a child's run.
    fn finish(&mut self, session: &str, outcome: Outcome<'_>, sink: &dyn ProviderEventSink) {
        if let Some(key) = self
            .children
            .get_mut(session)
            .and_then(|child| child.held.take())
        {
            if matches!(outcome, Outcome::Completed) {
                self.take_report(session, &key);
            }
            self.complete(&key, outcome, sink);
        }
    }

    /// Makes the child's final text the result of its launch row.
    fn take_report(&mut self, session: &str, key: &LaunchKey) {
        if let Some(report) = self.children.get(session).and_then(ChildSession::report)
            && let Some(launch) = self.launches.get_mut(key)
        {
            launch.result = Some(json!(report));
        }
    }

    fn update(&self, key: &LaunchKey, sink: &dyn ProviderEventSink) {
        if let Some(launch) = self.launches.get(key) {
            sink.on_runtime_event(json!({
                "type":"item.updated","threadId":self.thread_id,"itemId":launch.item_id,
                "payload":launch.payload("running", Outcome::Call),
            }));
        }
    }

    fn complete(&mut self, key: &LaunchKey, outcome: Outcome<'_>, sink: &dyn ProviderEventSink) {
        if let Some(launch) = self.launches.remove(key) {
            let status = match outcome {
                Outcome::Call | Outcome::Completed => "success",
                Outcome::Failed(_) | Outcome::Cancelled => "error",
            };
            sink.on_runtime_event(json!({
                "type":"item.completed","threadId":self.thread_id,"itemId":launch.item_id,
                "payload":launch.payload(status, outcome),
            }));
        }
    }
}

impl Launch {
    fn payload(&self, status: &str, outcome: Outcome<'_>) -> Value {
        let mut payload = json!({"name":"Agent","status":status,"isSubAgent":true});
        if let Some(input) = &self.input {
            payload["args"] = input.clone();
            if let Some(title) = ["description", "prompt"]
                .into_iter()
                .find_map(|key| input[key].as_str().filter(|text| !text.is_empty()))
            {
                payload["title"] = json!(title);
            }
        }
        if self.steps > 0 {
            payload["progress"]["stepCount"] = json!(self.steps);
        }
        if let Some(tool) = &self.last_tool {
            payload["progress"]["lastToolName"] = json!(tool);
        }
        // The host settles a held row itself, after the turn that launched it.
        if self.held {
            payload["subAgentBackground"] = json!(true);
        }
        // A running row has no result: the call's text is meant for the model.
        if status == "running" {
            return payload;
        }
        if let Some(result) = &self.result {
            payload["result"] = result.clone();
        }
        match outcome {
            Outcome::Call => {}
            Outcome::Completed => payload["subAgentStatus"] = json!("completed"),
            Outcome::Failed(error) if self.held => {
                payload["subAgentStatus"] = json!("failed");
                payload["result"] = json!(error);
            }
            Outcome::Failed(error) => payload["errorMessage"] = json!(error),
            Outcome::Cancelled => {
                payload["subAgentStatus"] = json!("cancelled");
                payload["result"] = json!({"error":INTERRUPTED});
            }
        }
        payload
    }
}

impl ChildSession {
    fn buffer(&mut self, event: OpenCodeEvent<'_>) {
        let bytes = crate::events::serialized_json_len(event.data);
        if self.pending.len() < MAX_PENDING_EVENTS
            && bytes <= MAX_PENDING_BYTES.saturating_sub(self.pending_bytes)
        {
            self.pending_bytes += bytes;
            self.pending.push((
                event.kind.to_owned(),
                event.id.map(str::to_owned),
                event.data.clone(),
            ));
        }
    }

    fn add_report(&mut self, data: &Value) {
        let Some(text) = data["text"].as_str().filter(|text| !text.trim().is_empty()) else {
            return;
        };
        let message = data["assistantMessageID"].as_str().unwrap_or_default();
        if self.report.as_ref().is_none_or(|(id, _)| id != message) {
            self.report = Some((message.to_owned(), BTreeMap::new()));
        }
        if let Some((_, parts)) = &mut self.report {
            let used: usize = parts.values().map(String::len).sum();
            if text.len() <= MAX_REPORT_BYTES.saturating_sub(used) {
                parts.insert(data["ordinal"].as_u64().unwrap_or(0), text.to_owned());
            }
        }
    }

    fn report(&self) -> Option<String> {
        let (_, parts) = self.report.as_ref()?;
        let text = parts.values().cloned().collect::<Vec<_>>().join("\n\n");
        Some(text.trim().to_owned()).filter(|text| !text.is_empty())
    }
}

/// `task` is the older spelling of `subagent`.
fn is_launch_tool(name: &str) -> bool {
    matches!(name, "subagent" | "task")
}

fn is_child_row_event(kind: &str) -> bool {
    matches!(
        kind,
        "session.text.delta" | "session.reasoning.delta" | "session.skill.activated"
    ) || [
        "session.tool.",
        "session.step.",
        "session.shell.",
        "session.compaction.",
    ]
    .iter()
    .any(|prefix| kind.starts_with(prefix))
}

/// The text of a finished call, or its content as sent when it is not all text.
fn content_result(content: &Value) -> Option<Value> {
    let parts = content.as_array().filter(|parts| !parts.is_empty())?;
    let text: Option<Vec<_>> = parts.iter().map(|part| part["text"].as_str()).collect();
    Some(match text {
        Some(text) => json!(text.join("\n")),
        None => content.clone(),
    })
}

fn child_tool_row(
    event: OpenCodeEvent<'_>,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) {
    let data = event.data;
    let Some(id) = data["id"].as_str() else {
        return;
    };
    let name = data["name"].as_str().unwrap_or_default();
    let (status, args, result) = match event.kind {
        "session.tool.input.started" | "session.tool.called" => {
            ("running", data.get("input").cloned(), None)
        }
        "session.tool.success" => ("success", None, data.get("content").cloned()),
        "session.tool.failed" => ("error", None, data.get("error").cloned()),
        _ => return,
    };
    mapper.emit_tool_call(sink, id, name, status, args, result);
}
