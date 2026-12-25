//! Turn and goal state shared by every provider lane.

use super::*;

// ---------------------------------------------------------------------------
// Shared canonical event mapping & pending server request broker
// ---------------------------------------------------------------------------

pub(super) fn emit_goal_item(
    identity: &mut Option<String>,
    thread: &str,
    sink: &dyn ProviderEventSink,
    mut payload: Value,
) {
    let started = identity.is_none();
    let item = identity.get_or_insert_with(|| format!("goal-{}", Uuid::new_v4()));
    if payload["status"] == "active" {
        if payload.get("updatedAt").is_none() {
            payload["updatedAt"] = json!(
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0.0, |t| t.as_secs_f64())
            );
        }
        if started && payload.get("timeUsedSeconds").is_none() {
            payload["timeUsedSeconds"] = json!(0);
        }
    }
    let clear = payload["action"] == "cleared";
    if started {
        sink.on_runtime_event(json!({"type":"item.started","threadId":thread,"itemId":item,"itemType":"goal","payload":payload}));
    } else {
        sink.on_runtime_event(
            json!({"type":"item.updated","threadId":thread,"itemId":item,"payload":payload}),
        );
    }
    sink.on_runtime_event(json!({"type":"item.completed","threadId":thread,"itemId":item}));
    if clear {
        *identity = None;
    }
}

pub(super) struct CodexGoalIdentity {
    pub(super) item_id: String,
    pub(super) created_at: Option<f64>,
    pub(super) objective: Option<String>,
}

/// What `open_tools` and `acp_tools` hold for one call.
pub(super) type DetachedCall = (
    (String, String),
    Option<(&'static str, serde_json::Map<String, Value>)>,
);

/// How many ended ACP calls are remembered.
const MAX_ENDED_CALLS: usize = 256;

/// The row of an ACP call that ended without a result, kept so that the result
/// lands on it if it arrives before the turn ends.
pub(super) struct EndedRow {
    pub(super) item_id: String,
    pub(super) item_type: &'static str,
    pub(super) payload: serde_json::Map<String, Value>,
}

/// ACP calls that have ended, oldest first, so that a later report about one
/// does not open a second row.
#[derive(Default)]
pub(super) struct EndedCalls(std::collections::VecDeque<(String, Option<EndedRow>)>);

impl EndedCalls {
    fn record(&mut self, call_id: &str, row: Option<EndedRow>) {
        self.forget(call_id);
        self.0.push_back((call_id.to_owned(), row));
        if self.0.len() > MAX_ENDED_CALLS {
            self.0.pop_front();
        }
    }

    /// A call opened again under an ended id starts over.
    pub(super) fn forget(&mut self, call_id: &str) {
        self.0.retain(|(id, _)| id != call_id);
    }

    fn get(&self, call_id: &str) -> Option<&Option<EndedRow>> {
        self.0
            .iter()
            .find(|(id, _)| id == call_id)
            .map(|(_, row)| row)
    }

    /// The row still waiting for a result. The call stays ended.
    pub(super) fn take_row(&mut self, call_id: &str) -> Option<EndedRow> {
        self.0.iter_mut().find(|(id, _)| id == call_id)?.1.take()
    }
}

pub(super) struct CanonicalTurnMapper {
    pub(super) thread_id: String,
    pub(super) codex_usage: Option<codex_usage::CodexUsage>,
    pub(super) open_assistant_item_id: Option<String>,
    /// Images and files of the open reply, sent together: an update replaces
    /// the item's content.
    reply_blocks: Vec<Value>,
    pub(super) open_reasoning_item_id: Option<String>,
    /// The reply text is inside a reasoning tag.
    pub(super) acp_thinking: bool,
    pub(super) open_plan_item_id: Option<String>,
    /// The whole step list last shown, for plans that are sent as lists.
    open_plan_steps: Vec<Value>,
    pub(super) codex_step_item_id: Option<String>,
    pub(super) goal: Option<CodexGoalIdentity>,
    pub(super) goal_seen: bool,
    pub(super) open_tools: HashMap<String, (String, String)>, // provider_tool_id -> (canonical_item_id, name)
    pub(super) acp_tool_terminals: HashMap<String, String>,
    /// Item type and merged payload of the ACP calls in `open_tools`.
    pub(super) acp_tools: HashMap<String, (&'static str, serde_json::Map<String, Value>)>,
    /// ACP calls that are shown some other way, so they get no tool row.
    pub(super) acp_hidden_tools: HashSet<String>,
    pub(super) acp_ended: EndedCalls,
    /// Read by approval cards for the same calls.
    pub(super) acp_call_args: acp_permissions::ReportedArgs,
    /// Steps last shown for each running todo-list call.
    pub(super) acp_todo_calls: HashMap<String, Vec<Value>>,
    pub(super) acp_goal: acp_meta_tools::AcpGoal,
    /// Calls whose row outlives the turn that opened it.
    pub(super) acp_background: HashSet<String>,
    /// Commands still running when their turn ended: their item and payload.
    pub(super) acp_detached: HashMap<String, DetachedCall>,
    /// Open items of each running sub-agent, by the call that runs it.
    pub(super) acp_children: HashMap<String, CanonicalTurnMapper>,
    /// The provider's home folders, readable for images named by path.
    pub(super) acp_agent_dirs: Vec<String>,
    pub(super) codex_typed_items: HashMap<String, (String, &'static str, bool)>,
    pub(super) codex_items: CodexItemState,
}

impl CanonicalTurnMapper {
    pub(super) fn new(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            codex_usage: None,
            open_assistant_item_id: None,
            reply_blocks: Vec::new(),
            open_reasoning_item_id: None,
            acp_thinking: false,
            open_plan_item_id: None,
            open_plan_steps: Vec::new(),
            codex_step_item_id: None,
            goal: None,
            goal_seen: false,
            open_tools: HashMap::new(),
            acp_tool_terminals: HashMap::new(),
            acp_tools: HashMap::new(),
            acp_hidden_tools: HashSet::new(),
            acp_ended: EndedCalls::default(),
            acp_call_args: Default::default(),
            acp_todo_calls: HashMap::new(),
            acp_goal: Default::default(),
            acp_background: HashSet::new(),
            acp_detached: HashMap::new(),
            acp_children: HashMap::new(),
            acp_agent_dirs: Vec::new(),
            codex_typed_items: HashMap::new(),
            codex_items: CodexItemState::default(),
        }
    }

    fn holds_call(&self, call_id: &str) -> bool {
        self.open_tools.contains_key(call_id)
            || self.acp_detached.contains_key(call_id)
            || self.child_holding(call_id).is_some()
    }

    /// The sub-agent whose own work holds the row of `call_id`.
    pub(super) fn child_holding(&self, call_id: &str) -> Option<String> {
        self.acp_children
            .iter()
            .find(|(_, child)| child.holds_call(call_id))
            .map(|(owner, _)| owner.clone())
    }

    /// Whether an update about `call_id` is about a call that has ended, so it
    /// is not new work.
    pub(super) fn reports_ended_call(&self, call_id: &str, is_update: bool) -> bool {
        !self.holds_call(call_id)
            && self
                .acp_ended
                .get(call_id)
                .is_some_and(|row| is_update || row.is_some())
    }

    pub(super) fn remember_ended(&mut self, call_id: &str, row: EndedRow) {
        let waiting = !row.payload.contains_key("result");
        self.acp_ended.record(call_id, waiting.then_some(row));
    }

    pub(super) fn emit_session_started(&self, sink: &dyn ProviderEventSink) {
        sink.on_runtime_event(json!({
            "type": "session.started",
            "threadId": self.thread_id,
        }));
    }

    pub(super) fn emit_turn_started(&self, sink: &dyn ProviderEventSink, turn_id: &str) {
        sink.on_runtime_event(json!({
            "type": "turn.started",
            "threadId": self.thread_id,
            "turnId": turn_id,
        }));
    }

    /// The message replies go into, opened if there is none.
    fn reply_item(&mut self, sink: &dyn ProviderEventSink) -> String {
        self.split_after_user_message(sink);
        self.close_reasoning(sink);
        self.close_plan(sink);
        match &self.open_assistant_item_id {
            Some(id) => id.clone(),
            None => {
                self.reply_blocks.clear();
                let id = format!("asst-{}", Uuid::new_v4());
                sink.on_runtime_event(json!({
                    "type": "item.started",
                    "threadId": self.thread_id,
                    "itemId": id,
                    "itemType": "assistant_message",
                    "payload": { "content": [] },
                }));
                self.open_assistant_item_id = Some(id.clone());
                id
            }
        }
    }

    /// Adds an image or a file to the reply.
    pub(super) fn emit_reply_block(&mut self, sink: &dyn ProviderEventSink, block: Value) {
        let item_id = self.reply_item(sink);
        self.reply_blocks.push(block);
        sink.on_runtime_event(json!({
            "type": "item.updated",
            "threadId": self.thread_id,
            "itemId": item_id,
            "payload": { "content": self.reply_blocks },
        }));
    }

    pub(super) fn emit_text_delta(&mut self, sink: &dyn ProviderEventSink, delta: &str) {
        if delta.is_empty() {
            return;
        }
        let item_id = self.reply_item(sink);
        sink.on_runtime_event(json!({
            "type": "content.delta",
            "threadId": self.thread_id,
            "itemId": item_id,
            "stream": "assistant_text",
            "delta": delta,
        }));
    }

    pub(super) fn emit_reasoning_delta(&mut self, sink: &dyn ProviderEventSink, delta: &str) {
        self.emit_reasoning_update(sink, delta, false);
    }

    pub(super) fn emit_reasoning_update(
        &mut self,
        sink: &dyn ProviderEventSink,
        delta: &str,
        replace: bool,
    ) {
        if delta.is_empty() && !replace {
            return;
        }
        self.split_after_user_message(sink);
        self.close_assistant(sink);
        self.close_plan(sink);
        let item_id = match &self.open_reasoning_item_id {
            Some(id) => id.clone(),
            None => {
                let id = format!("reason-{}", Uuid::new_v4());
                sink.on_runtime_event(json!({
                    "type": "item.started",
                    "threadId": self.thread_id,
                    "itemId": id,
                    "itemType": "reasoning",
                    "payload": {},
                }));
                self.open_reasoning_item_id = Some(id.clone());
                id
            }
        };
        let mut event = json!({
            "type": "content.delta",
            "threadId": self.thread_id,
            "itemId": item_id,
            "stream": "reasoning_text",
            "delta": delta,
        });
        if replace {
            event["replace"] = json!(true);
        }
        sink.on_runtime_event(event);
    }

    pub(super) fn emit_plan_delta(&mut self, sink: &dyn ProviderEventSink, delta: &str) {
        if delta.is_empty() {
            return;
        }
        self.split_after_user_message(sink);
        self.close_assistant(sink);
        self.close_reasoning(sink);
        let item_id = match &self.open_plan_item_id {
            Some(id) => id.clone(),
            None => {
                let id = format!("plan-{}", Uuid::new_v4());
                sink.on_runtime_event(json!({
                    "type": "item.started",
                    "threadId": self.thread_id,
                    "itemId": id,
                    "itemType": "plan",
                    "payload": { "steps": [] },
                }));
                self.open_plan_item_id = Some(id.clone());
                id
            }
        };
        sink.on_runtime_event(json!({
            "type": "content.delta",
            "threadId": self.thread_id,
            "itemId": item_id,
            "stream": "plan_text",
            "delta": delta,
        }));
    }

    fn split_after_user_message(&mut self, sink: &dyn ProviderEventSink) {
        if sink.take_message_boundary() {
            self.close_assistant(sink);
            self.close_reasoning(sink);
            self.close_plan(sink);
        }
    }

    pub(super) fn emit_tool_call(
        &mut self,
        sink: &dyn ProviderEventSink,
        provider_tool_id: &str,
        name: &str,
        status: &str,
        args: Option<Value>,
        result: Option<Value>,
    ) {
        self.close_assistant(sink);
        self.close_reasoning(sink);
        self.close_plan(sink);

        let is_terminal = matches!(status, "success" | "error");
        if let Some((item_id, existing_name)) = self.open_tools.get(provider_tool_id).cloned() {
            let effective_name = if name.is_empty() {
                existing_name
            } else {
                name.to_owned()
            };
            if let Some((_, known)) = self.open_tools.get_mut(provider_tool_id) {
                known.clone_from(&effective_name);
            }
            let mut payload = json!({
                "name": effective_name,
                "status": status,
            });
            if let Some(a) = args {
                payload["args"] = a;
            }
            if let Some(r) = result {
                payload["result"] = r;
            }
            if is_terminal {
                sink.on_runtime_event(json!({
                    "type": "item.completed",
                    "threadId": self.thread_id,
                    "itemId": item_id,
                    "payload": payload,
                }));
                self.open_tools.remove(provider_tool_id);
            } else {
                sink.on_runtime_event(json!({
                    "type": "item.updated",
                    "threadId": self.thread_id,
                    "itemId": item_id,
                    "payload": payload,
                }));
            }
            return;
        }

        let item_id = format!("tool-{}", Uuid::new_v4());
        let effective_name = if name.is_empty() { "tool" } else { name };
        let mut start_payload = json!({
            "name": effective_name,
            "status": if is_terminal { "running" } else { status },
        });
        if let Some(a) = &args {
            start_payload["args"] = a.clone();
        }
        sink.on_runtime_event(json!({
            "type": "item.started",
            "threadId": self.thread_id,
            "itemId": item_id,
            "itemType": "tool_call",
            "payload": start_payload,
        }));

        if is_terminal {
            let mut complete_payload = json!({
                "name": effective_name,
                "status": status,
            });
            if let Some(a) = args {
                complete_payload["args"] = a;
            }
            if let Some(r) = result {
                complete_payload["result"] = r;
            }
            sink.on_runtime_event(json!({
                "type": "item.completed",
                "threadId": self.thread_id,
                "itemId": item_id,
                "payload": complete_payload,
            }));
        } else {
            self.open_tools.insert(
                provider_tool_id.to_owned(),
                (item_id, effective_name.to_owned()),
            );
        }
    }

    /// A row whose type and payload the provider built. It joins the open tool
    /// rows until `done`. `row_id` names a new row when the provider may report
    /// it again in a later process, so that it stays one row.
    pub(super) fn emit_item(
        &mut self,
        sink: &dyn ProviderEventSink,
        provider_id: &str,
        row_id: Option<String>,
        item_type: &str,
        payload: Value,
        done: bool,
    ) {
        self.close_assistant(sink);
        self.close_reasoning(sink);
        self.close_plan(sink);
        let name = payload["name"].as_str().unwrap_or(item_type).to_owned();
        let (item_id, event) = match self.open_tools.remove(provider_id) {
            Some((item_id, _)) => (
                item_id,
                if done {
                    "item.completed"
                } else {
                    "item.updated"
                },
            ),
            None => (
                row_id.unwrap_or_else(|| format!("tool-{}", Uuid::new_v4())),
                "item.started",
            ),
        };
        sink.on_runtime_event(json!({
            "type": event,
            "threadId": self.thread_id,
            "itemId": item_id,
            "itemType": item_type,
            "payload": payload,
        }));
        if !done {
            self.open_tools
                .insert(provider_id.to_owned(), (item_id, name));
        } else if event == "item.started" {
            // A start is ignored for a row that already exists.
            sink.on_runtime_event(json!({
                "type": "item.completed",
                "threadId": self.thread_id,
                "itemId": item_id,
                "payload": payload,
            }));
        }
    }

    /// A finished step shown inside the open tool row `parent`.
    pub(super) fn emit_child_tool(&self, sink: &dyn ProviderEventSink, parent: &str, name: &str) {
        let Some((parent_item_id, _)) = self.open_tools.get(parent) else {
            return;
        };
        let item_id = format!("tool-{}", Uuid::new_v4());
        sink.on_runtime_event(json!({
            "type": "item.started",
            "threadId": self.thread_id,
            "itemId": item_id,
            "itemType": "tool_call",
            "parentItemId": parent_item_id,
            "payload": { "name": name, "kind": "other", "status": "success" },
        }));
        sink.on_runtime_event(json!({
            "type": "item.completed",
            "threadId": self.thread_id,
            "itemId": item_id,
        }));
    }

    /// Closes one running call as succeeded. Returns whether it was running.
    pub(super) fn finish_call(&mut self, call_id: &str, sink: &dyn ProviderEventSink) -> bool {
        let Some((item_id, name)) = self.open_tools.remove(call_id) else {
            return false;
        };
        let (item_type, mut payload) = self
            .acp_tools
            .remove(call_id)
            .unwrap_or(("tool_call", serde_json::Map::new()));
        payload.insert("status".to_owned(), json!("success"));
        payload.insert("name".to_owned(), json!(name));
        sink.on_runtime_event(json!({
            "type": "item.completed",
            "threadId": self.thread_id,
            "itemId": item_id,
            "payload": payload,
        }));
        self.remember_ended(
            call_id,
            EndedRow {
                item_id,
                item_type,
                payload,
            },
        );
        lock_unpoisoned(&self.acp_call_args).remove(call_id);
        true
    }

    /// Keeps every running command's row open past the end of the turn.
    pub(super) fn detach_commands(&mut self) {
        let running: Vec<String> = self
            .acp_tools
            .iter()
            .filter(|(_, (item_type, _))| *item_type == "command_execution")
            .map(|(id, _)| id.clone())
            .collect();
        for id in running {
            self.detach_call(&id);
        }
    }

    pub(super) fn detach_call(&mut self, call_id: &str) {
        if let Some(open) = self.open_tools.remove(call_id) {
            let payload = self.acp_tools.remove(call_id);
            self.acp_detached
                .insert(call_id.to_owned(), (open, payload));
        }
    }

    /// Opens a detached call again for an update about it.
    pub(super) fn attach_call(&mut self, call_id: &str) -> bool {
        let Some((open, payload)) = self.acp_detached.remove(call_id) else {
            return false;
        };
        self.open_tools.insert(call_id.to_owned(), open);
        if let Some(payload) = payload {
            self.acp_tools.insert(call_id.to_owned(), payload);
        }
        true
    }

    pub(super) fn close_assistant(&mut self, sink: &dyn ProviderEventSink) {
        if let Some(item_id) = self.open_assistant_item_id.take() {
            sink.on_runtime_event(json!({
                "type": "item.completed",
                "threadId": self.thread_id,
                "itemId": item_id,
            }));
        }
    }

    pub(super) fn close_reasoning(&mut self, sink: &dyn ProviderEventSink) {
        if let Some(item_id) = self.open_reasoning_item_id.take() {
            sink.on_runtime_event(json!({
                "type": "item.completed",
                "threadId": self.thread_id,
                "itemId": item_id,
            }));
        }
    }

    /// Replaces the open plan with a whole step list. A finished list closes it.
    pub(super) fn emit_plan_steps(&mut self, sink: &dyn ProviderEventSink, steps: Vec<Value>) {
        let done = !steps.is_empty() && steps.iter().all(|step| step["status"] == "completed");
        self.open_plan_steps.clone_from(&steps);
        let payload = json!({ "steps": steps });
        let (item_id, event) = match &self.open_plan_item_id {
            Some(id) => (id.clone(), "item.updated"),
            None => {
                self.split_after_user_message(sink);
                self.close_assistant(sink);
                self.close_reasoning(sink);
                (format!("plan-{}", Uuid::new_v4()), "item.started")
            }
        };
        sink.on_runtime_event(json!({
            "type": event,
            "threadId": self.thread_id,
            "itemId": item_id,
            "itemType": "plan",
            "payload": payload,
        }));
        self.open_plan_item_id = Some(item_id);
        if done {
            self.close_plan(sink);
        }
    }

    pub(super) fn close_plan(&mut self, sink: &dyn ProviderEventSink) {
        if let Some(item_id) = self.open_plan_item_id.take() {
            let mut event = json!({
                "type": "item.completed",
                "threadId": self.thread_id,
                "itemId": item_id,
            });
            // Nothing runs a step of a closed card, which would spin for ever.
            let mut steps = std::mem::take(&mut self.open_plan_steps);
            let mut unfinished = false;
            for step in &mut steps {
                if step["status"] == "in_progress" {
                    step["status"] = json!("pending");
                    unfinished = true;
                }
            }
            if unfinished {
                event["payload"] = json!({ "steps": steps });
            }
            sink.on_runtime_event(event);
        }
    }

    /// Settle what a sub-agent left open, before its own row ends.
    pub(super) fn close_child(
        &mut self,
        call_id: &str,
        sink: &dyn ProviderEventSink,
        failed: bool,
    ) {
        if let Some(mut child) = self.acp_children.remove(call_id)
            && let Some((parent, _)) = self.open_tools.get(call_id)
        {
            let nested = acp_meta_tools::NestedSink { sink, parent };
            child.close_open_items(&nested, failed);
            for (id, _) in &child.acp_ended.0 {
                self.acp_ended.record(id, None);
            }
        }
    }

    pub(super) fn close_open_items(&mut self, sink: &dyn ProviderEventSink, failed: bool) {
        self.acp_thinking = false;
        // A sub-agent whose row outlives the turn keeps what it has open.
        let running: Vec<String> = self
            .acp_children
            .keys()
            .filter(|call_id| !self.acp_detached.contains_key(*call_id))
            .cloned()
            .collect();
        for call_id in running {
            self.close_child(&call_id, sink, failed);
        }
        // No result is waited for once the turn is over, only the ids.
        for (_, row) in &mut self.acp_ended.0 {
            *row = None;
        }
        for id in self
            .acp_tools
            .keys()
            .chain(&self.acp_hidden_tools)
            .chain(self.acp_todo_calls.keys())
        {
            self.acp_ended.record(id, None);
        }
        self.acp_tool_terminals.clear();
        self.acp_hidden_tools.clear();
        self.acp_todo_calls.clear();
        self.acp_tools.clear();
        lock_unpoisoned(&self.acp_call_args).clear();
        self.close_assistant(sink);
        self.close_reasoning(sink);
        self.close_plan(sink);
        let status = if failed { "error" } else { "success" };
        if let Some(item_id) = self.codex_step_item_id.take() {
            sink.on_runtime_event(
                json!({"type":"item.completed","threadId":self.thread_id,"itemId":item_id}),
            );
        }
        self.settle_codex_items(sink, failed);
        for (_, (item_id, name)) in self.open_tools.drain() {
            sink.on_runtime_event(json!({
                "type": "item.completed",
                "threadId": self.thread_id,
                "itemId": item_id,
                "payload": { "name": name, "status": status },
            }));
        }
    }

    pub(super) fn emit_turn_completed(
        &mut self,
        sink: &dyn ProviderEventSink,
        turn_id: &str,
        state: &str,
    ) {
        self.emit_turn_result(sink, turn_id, state);
        sink.on_turn_completed(turn_id, Some(state));
    }

    pub(super) fn emit_turn_result(
        &mut self,
        sink: &dyn ProviderEventSink,
        turn_id: &str,
        state: &str,
    ) {
        let failed = matches!(state, "failed" | "interrupted" | "cancelled");
        if state == "completed" {
            for id in self.acp_background.clone() {
                self.detach_call(&id);
            }
        }
        self.close_open_items(sink, failed);
        sink.on_runtime_event(json!({
            "type": "turn.completed",
            "threadId": self.thread_id,
            "turnId": turn_id,
            "state": state,
        }));
    }

    /// An error the user fixes by signing in to the provider again.
    pub(super) fn emit_auth_error(&self, sink: &dyn ProviderEventSink, message: &str) {
        sink.on_runtime_event(json!({
            "type": "error",
            "threadId": self.thread_id,
            "message": message,
            "reason": "auth_required",
        }));
    }

    pub(super) fn emit_error(&self, sink: &dyn ProviderEventSink, message: &str) {
        sink.on_runtime_event(json!({
            "type": "error",
            "threadId": self.thread_id,
            "message": message,
        }));
    }
}

pub(super) fn emit_session_exited_once(
    emitted: &AtomicBool,
    sink: &dyn ProviderEventSink,
    thread_id: &str,
    reason: Option<&str>,
) {
    if emitted.swap(true, Ordering::AcqRel) {
        return;
    }
    let mut ev = json!({
        "type": "session.exited",
        "threadId": thread_id,
    });
    if let Some(r) = reason {
        ev["reason"] = json!(r);
    }
    sink.on_runtime_event(ev);
    sink.on_exit(None, reason);
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Sink {
        steered: AtomicBool,
        events: Mutex<Vec<Value>>,
    }

    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.events).push(event);
        }

        fn take_message_boundary(&self) -> bool {
            self.steered.swap(false, Ordering::AcqRel)
        }
    }

    #[test]
    fn text_after_a_steer_opens_a_new_item_below_the_message() {
        let sink = Sink::default();
        let mut mapper = CanonicalTurnMapper::new("t");
        mapper.emit_text_delta(&sink, "before");
        sink.steered.store(true, Ordering::Release);
        mapper.emit_text_delta(&sink, "after");
        mapper.emit_text_delta(&sink, " more");
        let events = lock_unpoisoned(&sink.events);
        let kinds: Vec<_> = events
            .iter()
            .filter_map(|event| event["type"].as_str())
            .collect();
        assert_eq!(
            kinds,
            [
                "item.started",
                "content.delta",
                "item.completed",
                "item.started",
                "content.delta",
                "content.delta"
            ]
        );
        assert_ne!(events[0]["itemId"], events[3]["itemId"]);
    }
}
