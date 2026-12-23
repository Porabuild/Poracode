//! Tells clients that an agent changed forge state, so they re-read the pull
//! request; the source host stays the source of truth. It reads the normalized
//! runtime events, whichever agent produced them. Terminal threads are not
//! covered: nothing there reports command text.

use std::collections::HashMap;
use std::sync::mpsc::RecvTimeoutError;
use std::time::Instant;

use serde_json::Map;

use crate::db::HOME_PROJECT_ID;
use crate::events::{BusMessage, V3LiveSink};

use super::*;

mod classify;
#[cfg(test)]
mod tests;

use classify::{Activity, classify_command, classify_tool_call};

/// A burst of forge commands reaches clients as one event.
const DEBOUNCE: Duration = Duration::from_millis(750);
/// An agent that never completes its items cannot grow the host forever.
const MAX_PENDING_ITEMS: usize = 1000;
/// The payload fields a completed item is judged on.
const PAYLOAD_KEYS: [&str; 6] = ["status", "exitCode", "command", "kind", "name", "args"];

struct PendingItem {
    order: u64,
    command_item: bool,
    payload: Map<String, Value>,
}

impl PendingItem {
    /// Later events of an item replace the fields they carry.
    fn merge(&mut self, payload: &Value) {
        for key in PAYLOAD_KEYS {
            if let Some(value) = payload.get(key) {
                self.payload.insert(key.to_owned(), value.clone());
            }
        }
    }

    fn activities(&self) -> Vec<Activity> {
        let field = |key: &str| self.payload.get(key).unwrap_or(&Value::Null);
        if field("status") == "error" || field("exitCode").as_i64().is_some_and(|code| code != 0) {
            return Vec::new();
        }
        if self.command_item {
            return field("command")
                .as_str()
                .map_or_else(Vec::new, classify_command);
        }
        if field("kind") == "execute"
            && let Some(command) = field("args")["command"].as_str()
        {
            return classify_command(command);
        }
        field("name")
            .as_str()
            .and_then(|name| classify_tool_call(name, field("args")))
            .into_iter()
            .collect()
    }
}

/// Commands and tool calls in progress, by thread and item. A tool's name and
/// kind can arrive after it started, so every one is followed to completion.
#[derive(Default)]
struct PendingItems {
    items: HashMap<(String, String), PendingItem>,
    started: u64,
}

impl PendingItems {
    /// The forge changes completed by one bus event, by thread.
    fn observe(&mut self, event: &Value) -> Vec<(String, Vec<Activity>)> {
        let mut found = Vec::new();
        match event["type"].as_str() {
            Some("thread-runtime-event") => {
                self.observe_item(&event["threadId"], &event["event"], &mut found);
            }
            Some("thread-runtime-events") => self.observe_batch(event, &mut found),
            Some("thread-runtime-events-multi") => {
                for batch in event["batches"].as_array().into_iter().flatten() {
                    self.observe_batch(batch, &mut found);
                }
            }
            Some("thread-reset" | "thread-exited") => {
                let thread_id = event["threadId"].as_str().unwrap_or_default();
                self.items.retain(|(thread, _), _| thread != thread_id);
            }
            _ => {}
        }
        found
    }

    fn observe_batch(&mut self, batch: &Value, found: &mut Vec<(String, Vec<Activity>)>) {
        for event in batch["events"].as_array().into_iter().flatten() {
            self.observe_item(&batch["threadId"], event, found);
        }
    }

    fn observe_item(
        &mut self,
        thread_id: &Value,
        event: &Value,
        found: &mut Vec<(String, Vec<Activity>)>,
    ) {
        let kind = event["type"].as_str().unwrap_or_default();
        if !matches!(kind, "item.started" | "item.updated" | "item.completed") {
            return;
        }
        let (Some(thread_id), Some(item_id)) = (thread_id.as_str(), event["itemId"].as_str())
        else {
            return;
        };
        let key = (thread_id.to_owned(), item_id.to_owned());
        if kind == "item.started" {
            let item_type = event["itemType"].as_str().unwrap_or_default();
            if matches!(
                item_type,
                "command_execution" | "tool_call" | "mcp_tool_call" | "dynamic_tool_call"
            ) {
                self.insert(key, item_type == "command_execution", &event["payload"]);
            }
            return;
        }
        let Some(item) = self.items.get_mut(&key) else {
            return;
        };
        item.merge(&event["payload"]);
        if kind == "item.completed" {
            let activities = item.activities();
            self.items.remove(&key);
            if !activities.is_empty() {
                found.push((thread_id.to_owned(), activities));
            }
        }
    }

    fn insert(&mut self, key: (String, String), command_item: bool, payload: &Value) {
        if self.items.len() >= MAX_PENDING_ITEMS
            && !self.items.contains_key(&key)
            && let Some(oldest) = self
                .items
                .iter()
                .min_by_key(|(_, item)| item.order)
                .map(|(key, _)| key.clone())
        {
            self.items.remove(&oldest);
        }
        self.started += 1;
        let mut item = PendingItem {
            order: self.started,
            command_item,
            payload: Map::new(),
        };
        item.merge(payload);
        self.items.insert(key, item);
    }
}

/// What one checkout's burst of forge commands will report.
struct Batch {
    due: Instant,
    thread_id: String,
    /// The thread's checked-out branch when the burst opened.
    thread_branch: Option<String>,
    /// The first branch a command in the burst named.
    named_branch: Option<String>,
    action: &'static str,
}

/// Open bursts by project and worktree.
#[derive(Default)]
struct Batches(HashMap<(String, Option<String>), Batch>);

impl Batches {
    fn add(&mut self, thread: &Value, activities: Vec<Activity>, now: Instant) {
        let text = |key: &str| {
            thread[key]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        };
        let (Some(thread_id), Some(project_id)) = (text("id"), text("projectId")) else {
            return;
        };
        if project_id == HOME_PROJECT_ID {
            return;
        }
        for activity in activities {
            // Later activities join the window without extending it.
            let batch = self
                .0
                .entry((project_id.clone(), text("worktreePath")))
                .or_insert_with(|| Batch {
                    due: now + DEBOUNCE,
                    thread_id: thread_id.clone(),
                    thread_branch: text("worktreeBranch"),
                    named_branch: None,
                    action: activity.action,
                });
            batch.thread_id.clone_from(&thread_id);
            batch.action = activity.action;
            batch.named_branch = batch.named_branch.take().or(activity.branch);
        }
    }

    fn next_due(&self) -> Option<Instant> {
        self.0.values().map(|batch| batch.due).min()
    }

    /// The events whose window has closed.
    fn take_due(&mut self, now: Instant) -> Vec<Value> {
        self.0
            .extract_if(|_, batch| batch.due <= now)
            .map(|((project_id, worktree_path), batch)| {
                let mut event = json!({
                    "type": "remote-forge-activity",
                    "projectId": project_id,
                    "threadId": batch.thread_id,
                    "action": batch.action,
                });
                if let Some(path) = worktree_path {
                    event["worktreePath"] = json!(path);
                }
                // `--head other` names a branch the thread has not checked out.
                if let Some(branch) = batch.named_branch.or(batch.thread_branch) {
                    event["branch"] = json!(branch);
                }
                event
            })
            .collect()
    }
}

pub(super) fn spawn_forge_activity_observer(
    svc: Arc<DurableServices>,
) -> Result<JoinHandle<()>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let pending = Mutex::new(PendingItems::default());
    let sink: V3LiveSink = Arc::new(move |message, _| {
        let BusMessage::Shared(_, event) = message else {
            return;
        };
        for completed in lock_unpoisoned(&pending).observe(event) {
            let _ = tx.send(completed);
        }
    });
    let sub_id = {
        let mut subscription = lock_unpoisoned(&svc.forge_activity_subscription);
        if svc.shutdown.is_triggered() {
            return Err("durable services are shutting down".to_owned());
        }
        let id = svc
            .events
            .subscribe_v3_sink_and_plan(false, None, None, None, sink)
            .connection_id;
        *subscription = Some(id.clone());
        id
    };
    let events = Arc::clone(&svc.events);
    // Unsubscribing drops the sink, which closes the channel and ends this.
    let result = thread::Builder::new()
        .name("hostd-forge-activity".to_owned())
        .spawn(move || {
            let mut batches = Batches::default();
            loop {
                let received = match batches.next_due() {
                    Some(due) => rx.recv_timeout(due.saturating_duration_since(Instant::now())),
                    None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
                };
                match received {
                    Ok((thread_id, activities)) => {
                        match svc
                            .db
                            .execute_op("read_thread", &json!({ "id": thread_id }))
                        {
                            Ok(thread) => batches.add(&thread, activities, Instant::now()),
                            Err(error) => eprintln!(
                                "poracode-hostd: could not read a thread's forge activity: {}",
                                error.message
                            ),
                        }
                    }
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => break,
                }
                for event in batches.take_due(Instant::now()) {
                    svc.events.publish(event);
                }
            }
        });
    result.map_err(|error| {
        events.unsubscribe(&sub_id);
        format!("failed to spawn hostd-forge-activity: {error}")
    })
}
