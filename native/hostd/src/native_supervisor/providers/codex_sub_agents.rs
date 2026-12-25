//! Shows what Codex child threads do inside the row of the call that spawned
//! them.

use super::*;

/// The sub-agents of one session's root thread, and of their sub-agents.
#[derive(Default)]
pub(super) struct CodexSubAgents {
    /// What a child runs on until its own settings arrive.
    defaults: serde_json::Map<String, Value>,
    /// In spawn order.
    children: Vec<Child>,
    /// Rows by host item id.
    rows: HashMap<String, Row>,
    /// Spawn call or activity item id to its row.
    calls: HashMap<String, String>,
    /// Notifications of announced children whose row is not known yet.
    pending: HashMap<String, Vec<CodexNotification>>,
}

struct Row {
    payload: Value,
    completed: bool,
}

struct Child {
    thread: String,
    row: String,
    mapper: CanonicalTurnMapper,
    items: HashSet<String>,
    active: bool,
    failed: bool,
    result: String,
}

/// Holds the events a child's notification maps to until they are re-parented.
#[derive(Default)]
struct Captured(Mutex<Vec<Value>>);

impl ProviderEventSink for Captured {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.0).push(event);
    }
}

impl Captured {
    fn take(self) -> Vec<Value> {
        std::mem::take(&mut *lock_unpoisoned(&self.0))
    }
}

impl CodexSubAgents {
    pub(super) fn set_defaults(&mut self, model: Option<&str>, effort: Option<&str>) {
        self.defaults.clear();
        if let Some(model) = model {
            self.defaults.insert("model".into(), json!(model));
        }
        self.defaults
            .insert("effort".into(), json!(effort.unwrap_or("medium")));
    }

    /// Maps one notification of the app-server connection: the root thread's
    /// into the transcript, a child's under its row. Other loaded threads' are
    /// dropped.
    pub(super) fn notification(
        &mut self,
        notif: &CodexNotification,
        root: &str,
        host_turn_id: &str,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        if let CodexNotification::ThreadStarted { thread_id, thread } = notif
            && thread_id != root
            && let Some(parent) = thread["parentThreadId"].as_str()
            && (parent == root || self.child(parent).is_some())
            && self.child(thread_id).is_none()
        {
            self.pending
                .entry(thread_id.clone())
                .or_default()
                .push(notif.clone());
            return;
        }
        match thread_of(notif) {
            Some(thread) if thread != root => {
                if self.child(thread).is_some() {
                    self.child_notification(thread, notif, sink);
                } else if let Some(pending) = self.pending.get_mut(thread) {
                    pending.push(notif.clone());
                }
            }
            _ => {
                if !self.spawn_notification(notif, mapper, sink) {
                    map_codex_notification(notif, root, host_turn_id, mapper, sink);
                }
            }
        }
    }

    /// Closes what the sub-agents left open, their background commands included.
    pub(super) fn end_session(&mut self, sink: &dyn ProviderEventSink) {
        for child in &mut self.children {
            let captured = Captured::default();
            child.mapper.end_codex_session(&captured);
            for event in captured.take() {
                sink.on_runtime_event(event);
            }
        }
    }

    fn child(&self, thread: &str) -> Option<usize> {
        self.children.iter().position(|c| c.thread == thread)
    }

    /// Takes the items that report a spawn or an agent's activity.
    fn spawn_notification(
        &mut self,
        notif: &CodexNotification,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) -> bool {
        let (item, completed) = match notif {
            CodexNotification::ItemStarted { item, .. } => (item, false),
            CodexNotification::ItemCompleted { item, .. } => (item, true),
            _ => return false,
        };
        match item.raw["type"].as_str() {
            Some("subAgentActivity") => self.activity(&item.id, &item.raw, mapper, sink),
            // Waiting on, messaging and closing an agent get no row of their own.
            Some("collabAgentToolCall") => {
                if item.raw["tool"] == "spawnAgent" {
                    self.spawn(&item.id, &item.raw, completed, mapper, sink);
                }
            }
            _ => return false,
        }
        true
    }

    fn spawn(
        &mut self,
        call: &str,
        item: &Value,
        completed: bool,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let threads: Vec<&str> = item["receiverThreadIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let states = &item["agentsStates"];
        let row = match self.calls.get(call) {
            Some(row) => row.clone(),
            // A failed spawn can report a call that never got a child.
            None if threads.is_empty() && states.as_object().is_none_or(|s| s.is_empty()) => {
                return;
            }
            None => {
                let mut progress = self.defaults.clone();
                progress.extend(spawn_progress(item));
                let payload = json!({"name":"spawnAgent", "status":"running", "isSubAgent":true,
                    "args":spawn_args(item), "progress":progress});
                self.start_row(call, payload, mapper, sink)
            }
        };
        for thread in &threads {
            let active = matches!(
                states[*thread]["status"].as_str(),
                None | Some("pendingInit" | "running")
            );
            let prompt = item["prompt"].as_str().filter(|p| !p.is_empty());
            self.register(thread, &row, active, prompt, mapper, sink);
        }
        if !completed {
            return;
        }
        let host = &mapper.thread_id;
        if threads
            .iter()
            .any(|t| self.child(t).is_some_and(|i| self.children[i].active))
        {
            self.update_row(&row, Some("running"), None, host, sink);
            return;
        }
        let failed = matches!(
            item["status"].as_str(),
            Some("failed" | "declined" | "error" | "interrupted" | "incomplete")
        );
        let mut payload = json!({"status": if failed { "error" } else { "success" }});
        let messages = agent_messages(states);
        if !messages.is_empty() {
            payload["result"] = json!(messages.join("\n\n"));
        }
        let progress = spawn_progress(item);
        if !progress.is_empty() {
            payload["progress"] = Value::Object(progress);
        }
        self.complete_row(&row, payload, host, sink);
    }

    fn activity(
        &mut self,
        call: &str,
        item: &Value,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let Some(thread) = item["agentThreadId"].as_str().filter(|t| !t.is_empty()) else {
            return;
        };
        let kind = item["kind"].as_str();
        if let Some(index) = self.child(thread) {
            let row = self.children[index].row.clone();
            if kind == Some("interrupted") {
                self.children[index].active = false;
                if !self.any_active(&row) {
                    let payload = json!({"status":"error"});
                    self.complete_row(&row, payload, &mapper.thread_id, sink);
                }
            } else if matches!(kind, Some("started" | "interacted"))
                && self.rows.get(&row).is_some_and(|row| !row.completed)
            {
                self.children[index].active = true;
                self.update_row(&row, Some("running"), None, &mapper.thread_id, sink);
            }
            return;
        }
        if kind != Some("started") || self.calls.contains_key(call) {
            return;
        }
        let path = item["agentPath"].as_str().filter(|p| !p.is_empty());
        let description = path
            .and_then(|path| path.split('/').rfind(|part| !part.is_empty()))
            .map(|name| {
                name.split(['_', '-'])
                    .filter(|word| !word.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .filter(|name| !name.is_empty());
        let mut args = json!({"receiverThreadIds":[thread]});
        let mut progress = self.defaults.clone();
        progress.extend(spawn_progress(item));
        progress.insert("stepCount".into(), json!(0));
        if let Some(description) = description {
            args["description"] = json!(description);
            progress.insert("description".into(), json!(description));
        }
        if let Some(path) = path {
            args["agentPath"] = json!(path);
        }
        let payload = json!({"name":"spawnAgent", "status":"running", "isSubAgent":true,
            "args":args, "progress":progress});
        let row = self.start_row(call, payload, mapper, sink);
        self.register(thread, &row, true, None, mapper, sink);
    }

    fn start_row(
        &mut self,
        call: &str,
        payload: Value,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) -> String {
        mapper.close_assistant(sink);
        mapper.close_reasoning(sink);
        mapper.close_plan(sink);
        let row = format!("codex-item-{}", Uuid::new_v4());
        sink.on_runtime_event(json!({"type":"item.started", "threadId":mapper.thread_id,
            "itemId":row, "itemType":"tool_call", "payload":payload}));
        self.rows.insert(
            row.clone(),
            Row {
                payload,
                completed: false,
            },
        );
        self.calls.insert(call.to_owned(), row.clone());
        row
    }

    fn register(
        &mut self,
        thread: &str,
        row: &str,
        active: bool,
        prompt: Option<&str>,
        parent: &CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        if let Some(index) = self.child(thread) {
            self.children[index].active = active;
            return;
        }
        let host = parent.thread_id.as_str();
        let wsl_distro = parent.codex_items.wsl_distro.clone();
        let mut mapper = CanonicalTurnMapper::new(host);
        mapper.codex_items.wsl_distro = wsl_distro;
        let mut codex_usage = codex_usage::CodexUsage::new(thread, true);
        let child_model = self
            .rows
            .get(row)
            .and_then(|entry| entry.payload["progress"]["model"].as_str())
            .or_else(|| self.defaults.get("model").and_then(Value::as_str));
        codex_usage.set_model(child_model);
        mapper.codex_usage = Some(codex_usage);
        self.children.push(Child {
            thread: thread.to_owned(),
            row: row.to_owned(),
            mapper,
            items: HashSet::new(),
            active,
            failed: false,
            result: String::new(),
        });
        if let Some(prompt) = prompt {
            emit_user_message(prompt, row, host, sink);
        }
        for notif in self.pending.remove(thread).unwrap_or_default() {
            self.child_notification(thread, &notif, sink);
        }
    }

    fn child_notification(
        &mut self,
        thread: &str,
        notif: &CodexNotification,
        sink: &dyn ProviderEventSink,
    ) {
        let Some(index) = self.child(thread) else {
            return;
        };
        let child = &mut self.children[index];
        let row = child.row.clone();
        let host = child.mapper.thread_id.clone();
        match notif {
            CodexNotification::ThreadStarted { thread, .. } => {
                child.active = !matches!(
                    thread["status"]["type"].as_str(),
                    Some("notLoaded" | "systemError")
                );
                if child.active {
                    self.update_row(&row, Some("running"), None, &host, sink);
                }
            }
            CodexNotification::TurnStarted { .. } => {
                child.active = true;
                child.failed = false;
                self.update_row(&row, Some("running"), None, &host, sink);
            }
            CodexNotification::TurnCompleted { turn, .. } => {
                child.active = false;
                let failed = matches!(turn.status.as_str(), "failed" | "interrupted");
                child.failed |= failed;
                let captured = Captured::default();
                child.mapper.close_open_items(&captured, child.failed);
                for event in captured.take() {
                    sink.on_runtime_event(event);
                }
                if !self.any_active(&row) {
                    let of_row = || self.children.iter().filter(|c| c.row == row);
                    let status = if of_row().any(|c| c.failed) {
                        "error"
                    } else {
                        "success"
                    };
                    let mut payload = json!({"status":status});
                    let result = of_row()
                        .map(|c| c.result.trim())
                        .filter(|result| !result.is_empty())
                        .collect::<Vec<_>>()
                        .join("\n\n");
                    if !result.is_empty() {
                        payload["result"] = json!(result);
                    }
                    self.complete_row(&row, payload, &host, sink);
                }
            }
            // A retried request is not the end of the child.
            CodexNotification::Error {
                message,
                will_retry,
                ..
            } => {
                if !will_retry {
                    child.active = false;
                    child.failed = true;
                    if !self.any_active(&row) {
                        let payload = json!({"status":"error", "result":message});
                        self.complete_row(&row, payload, &host, sink);
                    }
                }
            }
            CodexNotification::Other { method, params } if method == "thread/settings/updated" => {
                if let Some(usage) = &mut child.mapper.codex_usage {
                    usage.update_model(params);
                }
                let progress: serde_json::Map<String, Value> = ["model", "effort"]
                    .into_iter()
                    .filter_map(|key| {
                        let value = params["threadSettings"][key].as_str()?;
                        (!value.is_empty()).then(|| (key.to_owned(), json!(value)))
                    })
                    .collect();
                if !progress.is_empty() {
                    self.update_row(&row, None, Some(progress), &host, sink);
                }
            }
            CodexNotification::ItemStarted { item, .. } if item.raw["type"] == "userMessage" => {
                let text: String = item.raw["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|block| block["type"] == "text")
                    .filter_map(|block| block["text"].as_str())
                    .collect();
                emit_user_message(&text, &row, &host, sink);
            }
            _ => self.child_item(index, notif, sink),
        }
    }

    /// Maps a child's output like the root thread's and nests it under the row.
    fn child_item(
        &mut self,
        index: usize,
        notif: &CodexNotification,
        sink: &dyn ProviderEventSink,
    ) {
        let child = &mut self.children[index];
        let item_id = match notif {
            CodexNotification::AgentMessageDelta { item_id, delta, .. } => {
                child.result.push_str(delta);
                Some(item_id.clone())
            }
            CodexNotification::ItemStarted { item, .. }
            | CodexNotification::ItemCompleted { item, .. } => {
                if item.raw["type"] == "agentMessage"
                    && let Some(text) = item.raw["text"].as_str().filter(|t| !t.is_empty())
                {
                    text.clone_into(&mut child.result);
                }
                Some(item.id.clone())
            }
            CodexNotification::Other { params, .. } => params["itemId"].as_str().map(str::to_owned),
            _ => None,
        };
        let thread = child.thread.clone();
        let row = child.row.clone();
        let host = child.mapper.thread_id.clone();
        // A child can spawn too, so its mapper is lent out while `self` maps.
        let mut mapper = std::mem::replace(&mut child.mapper, CanonicalTurnMapper::new(""));
        let captured = Captured::default();
        if !self.spawn_notification(notif, &mut mapper, &captured) {
            map_codex_notification(notif, &thread, "", &mut mapper, &captured);
        }
        self.children[index].mapper = mapper;

        let mut events = captured.take();
        // A child's context window is not the one the thread shows.
        events.retain(|event| {
            matches!(
                event["type"].as_str(),
                Some(
                    "item.started"
                        | "item.updated"
                        | "item.completed"
                        | "content.delta"
                        | "usage.spent"
                )
            )
        });
        let mut new_step = false;
        let mut tool = None;
        for event in &mut events {
            if event["type"] != "item.started" {
                continue;
            }
            if event["parentItemId"].is_null() {
                event["parentItemId"] = json!(row);
            }
            if let Some(id) = &item_id {
                new_step |= self.children[index].items.insert(id.clone());
            }
            tool = tool.or_else(|| event["payload"]["name"].as_str().map(str::to_owned));
        }
        if new_step {
            let mut progress = serde_json::Map::new();
            progress.insert("stepCount".into(), json!(self.children[index].items.len()));
            if let Some(tool) = tool {
                progress.insert("lastToolName".into(), json!(tool));
            }
            self.update_row(&row, None, Some(progress), &host, sink);
        }
        for event in events {
            sink.on_runtime_event(event);
        }
    }

    fn any_active(&self, row: &str) -> bool {
        self.children.iter().any(|c| c.row == row && c.active)
    }

    /// A finished row keeps its outcome; only its progress still changes.
    fn update_row(
        &mut self,
        row: &str,
        status: Option<&str>,
        progress: Option<serde_json::Map<String, Value>>,
        host: &str,
        sink: &dyn ProviderEventSink,
    ) {
        let Some(entry) = self.rows.get_mut(row) else {
            return;
        };
        if let Some(status) = status
            && !entry.completed
        {
            entry.payload["status"] = json!(status);
        }
        if let Some(progress) = progress
            && let Some(current) = entry.payload["progress"].as_object_mut()
        {
            current.extend(progress);
        }
        sink.on_runtime_event(json!({"type":"item.updated", "threadId":host, "itemId":row,
            "payload":entry.payload}));
    }

    fn complete_row(
        &mut self,
        row: &str,
        payload: Value,
        host: &str,
        sink: &dyn ProviderEventSink,
    ) {
        if let Some(entry) = self.rows.get_mut(row) {
            entry.completed = true;
            if let (Some(current), Some(patch)) =
                (entry.payload.as_object_mut(), payload.as_object())
            {
                current.extend(patch.clone());
            }
        }
        sink.on_runtime_event(
            json!({"type":"item.completed", "threadId":host, "itemId":row,
            "payload":payload}),
        );
    }
}

fn thread_of(notif: &CodexNotification) -> Option<&str> {
    match notif {
        CodexNotification::ThreadStarted { thread_id, .. }
        | CodexNotification::TurnStarted { thread_id, .. }
        | CodexNotification::AgentMessageDelta { thread_id, .. }
        | CodexNotification::ItemStarted { thread_id, .. }
        | CodexNotification::ItemCompleted { thread_id, .. }
        | CodexNotification::TurnCompleted { thread_id, .. }
        | CodexNotification::Error { thread_id, .. } => Some(thread_id),
        CodexNotification::Other { params, .. } => params["threadId"]
            .as_str()
            .or_else(|| params["thread"]["id"].as_str())
            .or_else(|| params["turn"]["threadId"].as_str()),
    }
}

fn emit_user_message(text: &str, row: &str, host: &str, sink: &dyn ProviderEventSink) {
    let id = format!("codex-item-{}", Uuid::new_v4());
    let content = if text.is_empty() {
        json!([])
    } else {
        json!([{"kind":"text", "text":text}])
    };
    sink.on_runtime_event(json!({"type":"item.started", "threadId":host, "itemId":id,
        "itemType":"user_message", "parentItemId":row, "payload":{"content":content}}));
    sink.on_runtime_event(json!({"type":"item.completed", "threadId":host, "itemId":id}));
}

fn spawn_args(item: &Value) -> Value {
    let mut args = serde_json::Map::new();
    for key in ["prompt", "senderThreadId", "model", "reasoningEffort"] {
        if let Some(value) = item[key].as_str().filter(|v| !v.is_empty()) {
            args.insert(key.into(), json!(value));
        }
    }
    if let Some(prompt) = args.get("prompt").cloned() {
        args.insert("description".into(), prompt);
    }
    if item["receiverThreadIds"]
        .as_array()
        .is_some_and(|t| !t.is_empty())
    {
        args.insert(
            "receiverThreadIds".into(),
            item["receiverThreadIds"].clone(),
        );
    }
    if item["agentsStates"].is_object() {
        args.insert("agentsStates".into(), item["agentsStates"].clone());
    }
    Value::Object(args)
}

fn agent_messages(states: &Value) -> Vec<&str> {
    states
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(_, state)| state["message"].as_str())
        .filter(|message| !message.is_empty())
        .collect()
}

fn spawn_progress(item: &Value) -> serde_json::Map<String, Value> {
    let states = &item["agentsStates"];
    let text = |key: &str| item[key].as_str().filter(|v| !v.is_empty());
    let mut progress = serde_json::Map::new();
    if let Some(description) = agent_messages(states)
        .first()
        .copied()
        .or_else(|| text("prompt"))
    {
        progress.insert("description".into(), json!(description));
    }
    if let Some(model) = text("model") {
        progress.insert("model".into(), json!(model));
    }
    if let Some(effort) = text("reasoningEffort") {
        progress.insert("effort".into(), json!(effort));
    }
    let receivers = item["receiverThreadIds"].as_array().map_or(0, Vec::len);
    let count = if receivers > 0 {
        Some(receivers)
    } else {
        states.as_object().map(|states| states.len())
    };
    if let Some(count) = count {
        progress.insert("stepCount".into(), json!(count));
    }
    progress
}
