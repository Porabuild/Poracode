//! Muse sub-agents and workflow children: the rows of their own sessions, and
//! the parent row that stays running while they work.
//!
//! Muse reports a launch as finished once the child has started. The child's
//! transcript is read on a timer from a thread of its own, because the session
//! worker blocks on the parent's stream while a turn runs.

use super::muse_child_rows::ChildView;
use super::muse_subagent_log::LogDiscovery;
use super::muse_subagent_monitor::{ChildReader, Monitor};
use super::*;

pub(super) const MAX_CHILDREN: usize = 64;
const MAX_LAUNCHES: usize = 16;
pub(super) const MAX_CHILD_ITEMS: usize = 512;
/// Reads of one child that may fail in a row before it is left alone.
pub(super) const READ_ATTEMPTS: u32 = 3;
const MAX_RESULT_BYTES: usize = 64 * 1024;
const INTERRUPTED: &str = "Interrupted: agent session ended before completion.";

/// How often the children are read, and when a silent one is given up on.
#[derive(Clone, Copy)]
pub(super) struct Limits {
    pub(super) interval: Duration,
    pub(super) max_interval: Duration,
    pub(super) give_up: Duration,
    /// Once the user has stopped the turn.
    pub(super) stopped_give_up: Duration,
    pub(super) retry: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            interval: Duration::from_secs(1),
            max_interval: Duration::from_secs(8),
            give_up: Duration::from_secs(30 * 60),
            stopped_give_up: Duration::from_secs(30),
            retry: Duration::from_secs(1),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ChildStatus {
    InProgress,
    Completed,
    Failed,
    Cancelled,
}

impl ChildStatus {
    fn of(status: &str) -> Self {
        match status {
            "inProgress" => Self::InProgress,
            "completed" => Self::Completed,
            "cancelled" => Self::Cancelled,
            _ => Self::Failed,
        }
    }

    pub(super) fn of_error(error_kind: Option<&str>) -> Self {
        match error_kind {
            Some("cancelled") => Self::Cancelled,
            Some(kind) if !kind.is_empty() => Self::Failed,
            _ => Self::Completed,
        }
    }

    fn row(self) -> (&'static str, &'static str) {
        match self {
            Self::InProgress => ("running", "running"),
            Self::Completed => ("success", "completed"),
            Self::Failed => ("error", "failed"),
            Self::Cancelled => ("error", "cancelled"),
        }
    }
}

/// One call that runs or continues a child, or a workflow that has it.
pub(super) struct Launch {
    item_id: String,
    pub(super) row: String,
    /// Absent for a workflow, whose row reports the children itself.
    payload: Option<Value>,
    /// The row is held open by this state and settled from here.
    open: bool,
    /// Restored from a resumed transcript, so the stored row may carry the
    /// bare item id that the Node host gave it.
    restored: bool,
    published: Option<(ChildStatus, Option<String>, bool)>,
    pub(super) view: ChildView,
}

impl Launch {
    fn emit(&self, sink: &dyn ProviderEventSink, mut event: Value) {
        if self.restored {
            let mut former = event.clone();
            former["itemId"] = json!(self.item_id);
            sink.on_runtime_event(former);
        }
        event["itemId"] = json!(self.row);
        sink.on_runtime_event(event);
    }
}

#[derive(Default)]
pub(super) struct Child {
    pub(super) session: Option<String>,
    /// The parent stream named the session, which the log may not replace.
    native_binding: bool,
    /// The parent stream reports the status, which the log may not replace.
    native_state: bool,
    pub(super) status: Option<ChildStatus>,
    pub(super) result: Option<String>,
    /// Bumped when the session or run changes, to drop stale reads.
    pub(super) generation: u64,
    pub(super) ready: bool,
    pub(super) final_read: bool,
    pub(super) failures: u32,
    pub(super) retry_at: Option<Instant>,
    /// Raw transcript items in the order they were first seen.
    pub(super) items: Vec<(String, Value)>,
    pub(super) launches: Vec<Launch>,
    pub(super) changed_at: Option<Instant>,
}

impl Child {
    pub(super) fn terminal(&self) -> bool {
        self.status
            .is_some_and(|status| status != ChildStatus::InProgress)
    }

    pub(super) fn complete(&self) -> bool {
        self.final_read || self.failures >= READ_ATTEMPTS || self.session.is_none()
    }

    pub(super) fn set_session(&mut self, session: &str, sink: &dyn ProviderEventSink) {
        if self.session.as_deref() == Some(session) {
            return;
        }
        self.generation += 1;
        self.session = Some(session.to_owned());
        self.ready = false;
        self.final_read = false;
        self.failures = 0;
        self.retry_at = None;
        self.items.clear();
        self.result = None;
        for launch in &mut self.launches {
            launch.view.close(sink, &launch.row);
        }
    }

    pub(super) fn set_status(&mut self, status: ChildStatus) {
        if self.status != Some(status) {
            self.final_read = false;
            self.failures = 0;
            self.retry_at = None;
            if status == ChildStatus::InProgress {
                self.generation += 1;
                self.result = None;
            }
            self.changed_at = Some(Instant::now());
        }
        self.status = Some(status);
    }

    pub(super) fn set_result(&mut self, result: &str) {
        let mut end = result.len().min(MAX_RESULT_BYTES);
        while !result.is_char_boundary(end) {
            end -= 1;
        }
        if end > 0 {
            self.result = Some(result[..end].to_owned());
        }
    }

    /// Whether the child is still worth reading.
    pub(super) fn pending(&self, now: Instant, give_up: Duration) -> bool {
        if self
            .changed_at
            .is_some_and(|at| now.saturating_duration_since(at) > give_up)
        {
            return false;
        }
        if self.session.is_some() && self.failures >= READ_ATTEMPTS {
            return false;
        }
        match self.status {
            Some(ChildStatus::InProgress) => true,
            Some(_) => self.session.is_some() && !self.final_read,
            None => self.launches.iter().any(|launch| launch.open) || self.session.is_some(),
        }
    }

    /// The parent rows that no longer match the child.
    pub(super) fn publish(&mut self, thread_id: &str, sink: &dyn ProviderEventSink) {
        let Some(status) = self.status else {
            return;
        };
        let complete = status != ChildStatus::InProgress && self.complete();
        for launch in &mut self.launches {
            let Some(base) = &launch.payload else {
                continue;
            };
            let next = (status, self.result.clone(), complete);
            if launch.published.as_ref() == Some(&next) {
                continue;
            }
            launch.published = Some(next);
            let mut payload = base.clone();
            let (row, agent) = status.row();
            payload["status"] = json!(row);
            payload["subAgentStatus"] = json!(agent);
            if let Some(result) = &self.result {
                payload["result"] = json!(result);
            }
            if status == ChildStatus::InProgress {
                payload["subAgentBackground"] = json!(true);
                launch.open = true;
            }
            launch.emit(
                sink,
                json!({"type":"item.updated", "threadId":thread_id, "payload":payload}),
            );
            if complete && launch.open {
                launch.open = false;
                launch.emit(
                    sink,
                    json!({"type":"item.completed", "threadId":thread_id, "payload":payload}),
                );
            }
        }
    }
}

pub(super) struct State {
    pub(super) children: BTreeMap<String, Child>,
    pub(super) log: LogDiscovery,
    /// The user stopped the turn, so silent children are given up sooner.
    pub(super) stopped: bool,
    /// Bumped by anything that gives the monitor new work.
    pub(super) revision: u64,
    closed: bool,
}

impl State {
    fn child(&mut self, id: &str) -> Option<&mut Child> {
        if !self.children.contains_key(id) && self.children.len() >= MAX_CHILDREN {
            return None;
        }
        Some(self.children.entry(id.to_owned()).or_insert_with(|| Child {
            changed_at: Some(Instant::now()),
            ..Child::default()
        }))
    }

    /// Takes what only the parent's log knows about the children.
    pub(super) fn apply_log(&mut self, sink: &dyn ProviderEventSink) {
        for (id, found) in self.log.children() {
            let Some(child) = self.children.get_mut(id) else {
                continue;
            };
            // Explicit native facts win over the older durable records.
            if let Some(session) = &found.session
                && !child.native_binding
                && child.session.as_ref() != Some(session)
            {
                let result = child.native_state.then(|| child.result.clone()).flatten();
                child.set_session(session, sink);
                child.result = result;
                child.changed_at = Some(Instant::now());
            }
            if !child.native_state
                && let Some(status) = found.status
            {
                child.set_status(status);
                child.result = None;
                if let Some(result) = &found.result {
                    child.set_result(result);
                }
            }
        }
    }
}

pub(super) struct Shared {
    pub(super) thread_id: String,
    pub(super) sink: Arc<dyn ProviderEventSink>,
    pub(super) state: Mutex<State>,
    pub(super) wake: Condvar,
    pub(super) closing: AtomicBool,
    pub(super) limits: Limits,
}

/// The children of one Muse session.
pub(super) struct MuseSubagents {
    shared: Arc<Shared>,
    monitor: Mutex<Option<Monitor>>,
}

impl MuseSubagents {
    pub(super) fn new(
        thread_id: &str,
        sink: Arc<dyn ProviderEventSink>,
        log: LogDiscovery,
        limits: Limits,
    ) -> Arc<Self> {
        Arc::new(Self {
            shared: Arc::new(Shared {
                thread_id: thread_id.to_owned(),
                sink,
                state: Mutex::new(State {
                    children: BTreeMap::new(),
                    log,
                    stopped: false,
                    revision: 0,
                    closed: false,
                }),
                wake: Condvar::new(),
                closing: AtomicBool::new(false),
                limits,
            }),
            monitor: Mutex::new(None),
        })
    }

    /// Starts the thread that reads the children. It sleeps until there is one.
    pub(super) fn start(&self, reader: ChildReader) -> Result<(), String> {
        let monitor = Monitor::start(Arc::clone(&self.shared), reader)?;
        *lock_unpoisoned(&self.monitor) = Some(monitor);
        Ok(())
    }

    fn change(&self, apply: impl FnOnce(&mut State, &Shared)) {
        let mut state = lock_unpoisoned(&self.shared.state);
        if state.closed {
            return;
        }
        apply(&mut state, &self.shared);
        state.revision += 1;
        drop(state);
        self.shared.wake.notify_all();
    }

    /// Reads the parent log at once, so that restored rows start out right.
    pub(super) fn read_log(&self) {
        self.change(|state, shared| {
            state.log.read();
            state.apply_log(shared.sink.as_ref());
        });
    }

    /// Records what a launch call says about its child. Returns whether the
    /// call's row has to stay open, with `payload` then describing it running.
    pub(super) fn prepare(&self, agent: &str, accepted: bool, payload: &mut Value) -> bool {
        let mut held = false;
        self.change(|state, _| {
            let Some(child) = state.child(agent) else {
                return;
            };
            if accepted && child.status.is_none() {
                child.set_status(ChildStatus::InProgress);
            }
            if payload["status"] == "error" {
                return;
            }
            if child.status == Some(ChildStatus::InProgress) {
                payload["status"] = json!("running");
                payload["subAgentStatus"] = json!("running");
                payload["subAgentBackground"] = json!(true);
                held = true;
            } else if let Some(result) = &child.result {
                payload["result"] = json!(result);
            }
        });
        held
    }

    /// Ties a launch row, once shown, to its child.
    pub(super) fn attach(&self, agent: &str, item_id: &str, payload: Value, open: bool) {
        self.change(|state, shared| {
            state.stopped = false;
            let Some(child) = state.child(agent) else {
                return;
            };
            child.changed_at = Some(Instant::now());
            child.failures = 0;
            child.retry_at = None;
            let result = child.result.clone();
            let room = child.launches.len() < MAX_LAUNCHES;
            match child
                .launches
                .iter_mut()
                .find(|launch| launch.item_id == item_id)
            {
                Some(launch) => {
                    launch.open = open;
                    launch.payload = Some(payload);
                    launch.published = None;
                }
                None if room => child.launches.push(Launch {
                    item_id: item_id.to_owned(),
                    row: format!("tool-{item_id}"),
                    payload: Some(payload),
                    open,
                    restored: false,
                    // A row that already says running needs no second event.
                    published: open.then_some((ChildStatus::InProgress, result, false)),
                    view: ChildView::new(&shared.thread_id),
                }),
                None => {}
            }
        });
    }

    /// Marks the launch rows of `item_id` as rows of a resumed transcript.
    pub(super) fn restored(&self, item_id: &str) {
        self.change(|state, _| {
            let launches = state.children.values_mut().flat_map(|c| &mut c.launches);
            for launch in launches.filter(|launch| launch.item_id == item_id) {
                launch.restored = true;
            }
        });
    }

    /// A native `subagent` item: the parent's own account of a child. Returns
    /// whether it named one.
    pub(super) fn native(&self, item: &Value) -> bool {
        let Some(id) = item["subagentId"].as_str().filter(|id| !id.is_empty()) else {
            return false;
        };
        self.change(|state, shared| {
            let Some(child) = state.child(id) else {
                return;
            };
            child.native_state = true;
            child.changed_at = Some(Instant::now());
            if let Some(session) = item["childSessionId"].as_str().filter(|id| !id.is_empty()) {
                child.native_binding = true;
                child.set_session(session, shared.sink.as_ref());
            }
            let result = &item["result"];
            // The result owns the outcome: a closing owner can make the task
            // status read as a crash after the child has reported success.
            let status = if item["controlStatus"] == "resultReady" {
                Some(ChildStatus::of_error(result["errorKind"].as_str()))
            } else {
                item["status"].as_str().map(ChildStatus::of)
            };
            if let Some(status) = status {
                child.set_status(status);
            }
            if status == Some(ChildStatus::InProgress) {
                child.result = None;
            }
            if let Some(text) = [&result["text"], &result["summary"], &item["failureReason"]]
                .into_iter()
                .find_map(Value::as_str)
            {
                child.set_result(text);
            }
            child.publish(&shared.thread_id, shared.sink.as_ref());
        });
        true
    }

    /// The children of a workflow, shown under its row.
    pub(super) fn workflow(&self, item_id: &str, item: &Value) {
        let Some(entries) = item["children"].as_array() else {
            return;
        };
        self.change(|state, shared| {
            for entry in entries {
                let Some(id) = entry["childId"].as_str().filter(|id| !id.is_empty()) else {
                    continue;
                };
                let Some(child) = state.child(id) else {
                    continue;
                };
                child.native_state = true;
                let ended = [&entry["terminal"], &entry["status"]]
                    .into_iter()
                    .filter_map(Value::as_str)
                    .find(|status| matches!(*status, "completed" | "cancelled" | "failed"));
                let status = match (ended, item["status"].as_str()) {
                    (Some(status), _) => ChildStatus::of(status),
                    (None, Some("inProgress")) => ChildStatus::InProgress,
                    (None, Some(status)) => ChildStatus::of(status),
                    (None, None) => ChildStatus::InProgress,
                };
                child.set_status(status);
                if !child
                    .launches
                    .iter()
                    .any(|launch| launch.item_id == item_id)
                    && child.launches.len() < MAX_LAUNCHES
                {
                    child.launches.push(Launch {
                        item_id: item_id.to_owned(),
                        row: format!("tool-{item_id}"),
                        payload: None,
                        open: false,
                        restored: false,
                        published: None,
                        view: ChildView::new(&shared.thread_id),
                    });
                }
            }
        });
    }

    /// Writes the launch rows out again, over what an earlier process stored.
    pub(super) fn republish(&self) {
        self.change(|state, shared| {
            for child in state.children.values_mut() {
                for launch in &mut child.launches {
                    launch.published = None;
                }
                child.publish(&shared.thread_id, shared.sink.as_ref());
            }
        });
    }

    /// The user stopped the running turn.
    pub(super) fn stopped(&self) {
        self.change(|state, _| state.stopped = true);
    }

    pub(super) fn resumed(&self) {
        self.change(|state, _| state.stopped = false);
    }

    /// Stops reading and settles every row still open.
    pub(super) fn close(&self) {
        self.shared.closing.store(true, Ordering::Release);
        let monitor = lock_unpoisoned(&self.monitor).take();
        self.shared.wake.notify_all();
        if let Some(monitor) = monitor {
            monitor.stop();
        }
        let mut state = lock_unpoisoned(&self.shared.state);
        if state.closed {
            return;
        }
        state.closed = true;
        let sink = self.shared.sink.as_ref();
        for child in state.children.values_mut() {
            for launch in &mut child.launches {
                launch.view.close(sink, &launch.row);
                if launch.open
                    && let Some(payload) = &launch.payload
                {
                    let mut payload = payload.clone();
                    payload["status"] = json!("error");
                    payload["subAgentStatus"] = json!("failed");
                    payload["result"] = json!(INTERRUPTED);
                    launch.open = false;
                    launch.emit(
                        sink,
                        json!({"type":"item.completed", "threadId":self.shared.thread_id,
                            "payload":payload}),
                    );
                }
            }
        }
    }
}
