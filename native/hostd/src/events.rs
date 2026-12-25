//! Bounded in-memory event log for the WebSocket endpoint (`GET /ws`).
//!
//! Every hostd mutation that is visible to remote clients (settings and
//! project-notes writes) is published here exactly once. The bus assigns a
//! monotonic `u64` sequence number, retains the last [`EVENT_LOG_CAPACITY`]
//! events, and fans live frames out to subscribers. A reconnecting client
//! declares the last `seq` it saw (plus the per-process `epoch`); the bus
//! either replays the missed window or reports `resync-required` when the
//! epoch changed, the cursor is ahead of the log, or the missed events were
//! evicted from the retained window.

use std::cell::OnceCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError, sync_channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{Value, json};

use crate::event_size::ClientEvent;

mod git_model;
pub(crate) use git_model::{GitModel, HEAVY_PR_FIELDS, git_key};

/// Stands in, on the client feed, for an event no bounding can deliver.
pub(crate) const OVERSIZED_EVENT: &str = "$oversized";

/// Maximum retained events in the replay ring buffer.
pub const EVENT_LOG_CAPACITY: usize = crate::ws_scoping::DEFAULT_REPLAY_EVENT_LIMIT;
/// Maximum retained serialized bytes in the replay ring buffer (8 MiB).
pub const EVENT_LOG_MAX_BYTES: usize = crate::ws_scoping::DEFAULT_REPLAY_BUFFER_MAX_BYTES;
/// How long a client that went away can still catch up from memory. Events are
/// kept only this long, and only when a client was here within it. A client
/// that returns later reloads.
const REPLAY_RETENTION: Duration = Duration::from_secs(10 * 60);
/// Per-subscriber bounded channel capacity before evicting stalled readers.
pub const SUBSCRIBER_CHANNEL_CAPACITY: usize = 1024;
/// Maximum observed WebSocket session IDs retained for same-process epoch inference.
pub const MAX_OBSERVED_WS_SESSIONS: usize = 1024;
const MAX_REPLAY_THREADS: usize = 256;
const MAX_REPLAY_BATCHES: usize = 512;
const MAX_REPLAY_THREAD_BYTES: usize = 1024 * 1024;
const MAX_REPLAY_TOTAL_BYTES: usize = 8 * 1024 * 1024;

#[derive(Default)]
struct ByteCounter {
    len: usize,
}

impl std::io::Write for ByteCounter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.len = self.len.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub(crate) fn serialized_json_len<T: serde::Serialize + ?Sized>(value: &T) -> usize {
    let mut counter = ByteCounter::default();
    if serde_json::to_writer(&mut counter, value).is_ok() {
        counter.len
    } else {
        0
    }
}

fn log_text(event: &Value) -> Arc<str> {
    serde_json::to_string(event).unwrap_or_default().into()
}

/// A retained event as JSON text. A parsed `Value` takes many times the memory
/// of its text, which would put the log far above [`EVENT_LOG_MAX_BYTES`], and
/// only a reconnecting client reads it back.
struct LogEntry {
    seq: u64,
    at: Instant,
    event: Arc<str>,
}

#[derive(Default)]
struct BoundedEventLog {
    entries: VecDeque<LogEntry>,
    total_bytes: usize,
}

impl BoundedEventLog {
    fn push(&mut self, seq: u64, event: Arc<str>, now: Instant) {
        self.total_bytes = self.total_bytes.saturating_add(event.len());
        self.entries.push_back(LogEntry {
            seq,
            at: now,
            event,
        });
        while self.entries.len() > EVENT_LOG_CAPACITY
            || self.total_bytes > EVENT_LOG_MAX_BYTES
            || self
                .entries
                .front()
                .is_some_and(|entry| now.duration_since(entry.at) > REPLAY_RETENTION)
        {
            let Some(evicted) = self.entries.pop_front() else {
                self.total_bytes = 0;
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(evicted.event.len());
        }
    }

    fn len(&self) -> usize {
        self.entries.len()
    }

    fn oldest_seq(&self, current_seq: u64) -> u64 {
        self.entries
            .front()
            .map(|entry| entry.seq)
            .unwrap_or(current_seq + 1)
    }
}

/// The clients that could ask one feed to replay what they missed.
#[derive(Default)]
struct ReplayClients {
    connected: HashSet<String>,
    last_seen: Option<Instant>,
}

impl ReplayClients {
    fn present(&self, now: Instant) -> bool {
        !self.connected.is_empty()
            || self
                .last_seen
                .is_some_and(|seen| now.duration_since(seen) <= REPLAY_RETENTION)
    }

    fn disconnect(&mut self, connection_id: &str) {
        if self.connected.remove(connection_id) {
            self.last_seen = Some(Instant::now());
        }
    }
}

#[derive(Default)]
struct ObservedWsSessions {
    ids: HashSet<String>,
    lru_order: VecDeque<String>,
}

impl ObservedWsSessions {
    fn observe(&mut self, session_id: &str) -> bool {
        if self.ids.contains(session_id) {
            self.lru_order.retain(|id| id != session_id);
            self.lru_order.push_back(session_id.to_owned());
            return true;
        }
        let owned = session_id.to_owned();
        self.ids.insert(owned.clone());
        self.lru_order.push_back(owned);
        while self.ids.len() > MAX_OBSERVED_WS_SESSIONS {
            let Some(evicted) = self.lru_order.pop_front() else {
                break;
            };
            self.ids.remove(&evicted);
        }
        false
    }
}

fn try_send_or_evict<T>(
    connection_id: &str,
    sender: &SyncSender<T>,
    item: T,
    thread_interests: &mut HashMap<String, Vec<String>>,
    git_interests: &mut HashMap<String, Vec<Value>>,
) -> bool {
    match sender.try_send(item) {
        Ok(()) => true,
        Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => {
            thread_interests.remove(connection_id);
            git_interests.remove(connection_id);
            false
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ThreadReplayBatch {
    pub seq: u64,
    pub events: Box<serde_json::value::RawValue>,
}

#[derive(Debug, Clone)]
pub struct ThreadReplayRead {
    pub cursor: String,
    pub generation: String,
    pub batches: Vec<ThreadReplayBatch>,
}

struct ReplayWindow {
    generation: String,
    floor: u64,
    batches: VecDeque<ThreadReplayBatch>,
    bytes: usize,
}

/// What a reconnecting client should receive after its `ready` frame.
#[derive(Debug, Clone)]
pub enum ReplayPlan {
    /// Replay these `(seq, event)` pairs in order (possibly none).
    Replay(Vec<(u64, Arc<Value>)>),
    /// The cursor cannot be replayed; the client must resync from scratch.
    ResyncRequired { reason: &'static str },
}

/// Event item delivered to a Remote-v3 WebSocket subscriber.
#[derive(Debug, Clone)]
pub enum BusMessage {
    Shared(u64, Arc<Value>),
    Desktop(u64, Arc<Value>),
    TerminalOutput(Arc<Value>),
}

// Replayable events already have a measured payload size. Terminal output
// is measured only by clients that watch that terminal.
pub type V3LiveSink = Arc<dyn Fn(&BusMessage, &OnceCell<usize>) + Send + Sync>;

pub struct V3SubscriptionSnapshot {
    pub connection_id: String,
    pub receiver: Receiver<BusMessage>,
    pub epoch: String,
    pub current_seq: u64,
    pub current_desktop_seq: u64,
    pub replay_plan: ReplayPlan,
    pub desktop_replay_plan: ReplayPlan,
}

pub struct V3SinkSnapshot {
    pub connection_id: String,
    pub epoch: String,
    pub current_seq: u64,
    pub current_desktop_seq: u64,
    pub replay_plan: ReplayPlan,
    pub desktop_replay_plan: ReplayPlan,
}

struct Inner {
    epoch: String,
    seq: u64,
    log: BoundedEventLog,
    remote_epoch: String,
    remote_seq: u64,
    remote_log: BoundedEventLog,
    desktop_seq: u64,
    desktop_log: BoundedEventLog,
    /// Clients of `log` and `desktop_log`.
    local_clients: ReplayClients,
    /// Clients of `remote_log` and the per-thread windows.
    remote_clients: ReplayClients,
    settings_wakes: Vec<std::sync::Weak<dyn Fn() + Send + Sync>>,
    subscribers: HashMap<String, SyncSender<(u64, String)>>,
    thread_states: HashMap<String, tokio::sync::broadcast::Sender<Value>>,
    v3_subscribers: HashMap<String, (bool, SyncSender<BusMessage>)>,
    v3_sinks: Arc<HashMap<String, (bool, bool, V3LiveSink)>>,
    observed_ws_sessions: ObservedWsSessions,
    /// Per-connection declared `thread-item-interests` (`None` = never declared,
    /// `Some(vec)` = explicitly scoped, including empty list `[]`).
    thread_interests: HashMap<String, Vec<String>>,
    /// Per-connection declared `git-state-interests` payloads.
    git_interests: HashMap<String, Vec<Value>>,
    /// Per-thread bounded history-resume replay windows.
    replay_epoch: String,
    replay_windows: HashMap<String, ReplayWindow>,
    replay_lru: VecDeque<String>,
    replay_total_bytes: usize,
}

fn git_target(item: &Value) -> Option<(String, Option<String>)> {
    if item["kind"] != "target" {
        return None;
    }
    Some((
        item["projectId"].as_str()?.to_owned(),
        item["worktreePath"].as_str().map(str::to_owned),
    ))
}

pub(crate) type GitInterestHook = Box<dyn Fn(Vec<Value>) + Send + Sync>;

pub(crate) trait GitObserver: Send + Sync {
    fn reconcile(&self, added: HashSet<(String, Option<String>)>);
    fn changed(&self, event: &Value);
}

pub struct EventBus {
    git: std::sync::OnceLock<std::sync::Weak<dyn GitObserver>>,
    git_model: git_model::SharedGitModel,
    git_interest_hook: std::sync::OnceLock<GitInterestHook>,
    git_change_hook: std::sync::OnceLock<Box<dyn Fn(bool) + Send + Sync>>,
    inner: Mutex<Inner>,
    pub(crate) browser: crate::ws::BrowserWatches,
    pub(crate) relay: crate::cross_host::ReadRelay,
    pub(crate) terminals: Arc<crate::ws::TerminalDeliveries>,
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new()
    }
}

impl EventBus {
    /// A fresh bus with a unique per-process epoch and `seq` starting at 0.
    pub fn new() -> Self {
        EventBus {
            browser: Default::default(),
            relay: Default::default(),
            terminals: Default::default(),
            git: Default::default(),
            git_model: Default::default(),
            git_interest_hook: Default::default(),
            git_change_hook: Default::default(),
            inner: Mutex::new(Inner {
                epoch: uuid::Uuid::new_v4().to_string(),
                seq: 0,
                log: BoundedEventLog::default(),
                remote_epoch: uuid::Uuid::new_v4().to_string(),
                remote_seq: 0,
                remote_log: BoundedEventLog::default(),
                desktop_seq: 0,
                desktop_log: BoundedEventLog::default(),
                local_clients: ReplayClients::default(),
                remote_clients: ReplayClients::default(),
                settings_wakes: Vec::new(),
                subscribers: HashMap::new(),
                thread_states: HashMap::new(),
                v3_subscribers: HashMap::new(),
                v3_sinks: Arc::new(HashMap::new()),
                observed_ws_sessions: ObservedWsSessions::default(),
                thread_interests: HashMap::new(),
                git_interests: HashMap::new(),
                replay_epoch: uuid::Uuid::new_v4().to_string(),
                replay_windows: HashMap::new(),
                replay_lru: VecDeque::new(),
                replay_total_bytes: 0,
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// This process's event-stream epoch (changes on every restart).
    pub fn epoch(&self) -> String {
        self.lock().epoch.clone()
    }

    /// The most recently assigned sequence number (0 before any publish).
    pub fn current_seq(&self) -> u64 {
        self.lock().seq
    }

    pub fn remote_seq(&self) -> u64 {
        self.lock().remote_seq
    }

    pub fn remote_epoch(&self) -> String {
        self.lock().remote_epoch.clone()
    }

    /// The feed position to hand a paired client with a snapshot. The client
    /// connects from there next, so events are kept for it from now on.
    pub(crate) fn remote_client_position(&self) -> (String, u64) {
        let mut inner = self.lock();
        inner.remote_clients.last_seen = Some(Instant::now());
        (inner.remote_epoch.clone(), inner.remote_seq)
    }

    /// Keeps events on both feeds as if a client had just been here.
    #[cfg(test)]
    pub(crate) fn expect_clients(&self) {
        let mut inner = self.lock();
        let now = Some(Instant::now());
        inner.local_clients.last_seen = now;
        inner.remote_clients.last_seen = now;
    }

    /// The most recently assigned desktop-internal sequence number.
    pub fn desktop_seq(&self) -> u64 {
        self.lock().desktop_seq
    }

    /// The oldest retained sequence number, or `current + 1` when empty.
    pub fn oldest_seq(&self) -> u64 {
        let inner = self.lock();
        inner.log.oldest_seq(inner.seq)
    }

    /// Number of retained events.
    pub fn retained(&self) -> usize {
        self.lock().log.len()
    }

    #[cfg(test)]
    pub(crate) fn retained_bytes(&self) -> usize {
        self.lock().log.total_bytes
    }

    pub(crate) fn watch_settings(&self, wake: &Arc<dyn Fn() + Send + Sync>) {
        self.lock().settings_wakes.push(Arc::downgrade(wake));
    }

    /// Publish one event: assign the next monotonic seq, retain it in the
    /// bounded ring, and fan the framed form out to live subscribers.
    /// Returns the assigned seq.
    pub fn publish(&self, event: Value) -> u64 {
        if event["type"] == "cross-host-thread-grants-retired"
            && let Some(id) = event["threadId"].as_str()
        {
            self.relay.cancel_thread(id);
        }
        if matches!(
            event["type"].as_str(),
            Some("browser-frame" | "browser-state" | "browser-mirror-status")
        ) {
            self.browser.publish(&event);
            return 0;
        }
        if matches!(
            event["type"].as_str(),
            Some(
                "remote-projects-changed"
                    | "remote-threads-changed"
                    | "git-changed"
                    | "project-tree-changed"
            )
        ) && let Some(observer) = self.git.get().and_then(std::sync::Weak::upgrade)
        {
            match event["type"].as_str() {
                Some("remote-projects-changed" | "remote-threads-changed") => {
                    observer.reconcile(HashSet::new())
                }
                Some("git-changed" | "project-tree-changed") => observer.changed(&event),
                _ => {}
            }
        }
        if matches!(
            event.get("type").and_then(Value::as_str),
            Some("settings-changed" | "settings-updated")
        ) {
            let wakes: Vec<_> = {
                let mut inner = self.lock();
                inner.settings_wakes.retain(|wake| wake.strong_count() > 0);
                inner
                    .settings_wakes
                    .iter()
                    .filter_map(std::sync::Weak::upgrade)
                    .collect()
            };
            for wake in wakes {
                wake();
            }
        }
        match (event["type"].as_str(), event["threadId"].as_str()) {
            (Some("thread-output"), _) => self.terminals.observe(&event),
            (Some("thread-reset" | "thread-exited"), Some(id)) => self.terminals.forget(id),
            _ => {}
        }
        let mut inner = self.lock();
        let event_type = event.get("type").and_then(Value::as_str);
        if event_type == Some("thread-state") {
            inner.thread_states.retain(|_, sender| {
                // A slow push gateway must neither block publication nor evict
                // the worker for the rest of the host lifetime.
                let state = serde_json::json!({
                    "threadId": event["threadId"],
                    "status": event["status"],
                    "attention": event["attention"],
                    "forceCloseActiveTurn": event["forceCloseActiveTurn"],
                });
                sender.send(state).is_ok()
            });
        }
        if event_type == Some("thread-reset")
            && let Some(thread_id) = event.get("threadId").and_then(Value::as_str)
        {
            replay_invalidate(&mut inner, thread_id);
        }
        if event_type == Some("thread-output") {
            let msg = BusMessage::TerminalOutput(Arc::new(event));
            let Inner {
                v3_subscribers,
                v3_sinks,
                thread_interests,
                git_interests,
                ..
            } = &mut *inner;
            v3_subscribers.retain(|conn_id, (_, sender)| {
                try_send_or_evict(
                    conn_id,
                    sender,
                    msg.clone(),
                    thread_interests,
                    git_interests,
                )
            });
            let sinks = Arc::clone(v3_sinks);
            drop(inner);
            let bytes = OnceCell::new();
            for (_, _, sink) in sinks.values() {
                sink(&msg, &bytes);
            }
            return 0;
        }
        if event_type.is_some_and(crate::ws_scoping::is_desktop_internal_event_type) {
            inner.desktop_seq += 1;
            let dseq = inner.desktop_seq;
            let now = Instant::now();
            let bytes = if inner.local_clients.present(now) {
                let text = log_text(&event);
                let bytes = text.len();
                inner.desktop_log.push(dseq, text, now);
                bytes
            } else {
                inner.desktop_log = BoundedEventLog::default();
                serialized_json_len(&event)
            };
            let msg = BusMessage::Desktop(dseq, Arc::new(event));
            let Inner {
                v3_subscribers,
                v3_sinks,
                thread_interests,
                git_interests,
                ..
            } = &mut *inner;
            v3_subscribers.retain(|conn_id, (desktop_internal, sender)| {
                if *desktop_internal {
                    try_send_or_evict(
                        conn_id,
                        sender,
                        msg.clone(),
                        thread_interests,
                        git_interests,
                    )
                } else {
                    true
                }
            });
            let sinks = Arc::clone(v3_sinks);
            drop(inner);
            let bytes = OnceCell::from(bytes);
            for (desktop_internal, _, sink) in sinks.values() {
                if *desktop_internal {
                    sink(&msg, &bytes);
                }
            }
            return dseq;
        }
        let event = Arc::new(event);
        inner.seq += 1;
        let seq = inner.seq;
        // WebSocket clients and the replay log get a bounded copy of a large
        // runtime event; in-process subscribers keep the original.
        let full_bytes = serialized_json_len(event.as_ref());
        let (client, bytes, omitted) =
            match crate::event_size::for_clients(event.as_ref(), full_bytes) {
                None => (Arc::clone(&event), full_bytes, false),
                Some(ClientEvent::Projected {
                    event,
                    bytes,
                    omitted,
                }) => (Arc::new(event), bytes, omitted),
                Some(ClientEvent::Undeliverable) => {
                    (Arc::new(json!({ "type": OVERSIZED_EVENT })), 0, true)
                }
            };
        let now = Instant::now();
        let keep_local = inner.local_clients.present(now);
        let keep_remote = inner.remote_clients.present(now);
        let is_remote = crate::ws_scoping::is_remotely_consumed_event(&event);
        let text = (keep_local || keep_remote && is_remote).then(|| log_text(&client));
        // A skipped event would leave a gap, so a feed without clients is empty.
        match &text {
            Some(text) if keep_local => inner.log.push(seq, Arc::clone(text), now),
            _ => inner.log = BoundedEventLog::default(),
        }
        // The local administration feed also carries settings, notes and
        // database writes. Those must never consume a remote sequence number.
        let remote = is_remote.then(|| {
            inner.remote_seq += 1;
            let remote_seq = inner.remote_seq;
            match &text {
                Some(text) if keep_remote => {
                    inner.remote_log.push(remote_seq, Arc::clone(text), now);
                }
                _ => {
                    inner.remote_log = BoundedEventLog::default();
                    inner.replay_windows.clear();
                    inner.replay_lru.clear();
                    inner.replay_total_bytes = 0;
                }
            }
            // Withheld fields must not replay as the item's content: observe
            // the original, which is too large to be retained.
            if omitted {
                observe_thread_history(&mut inner, &event, remote_seq, full_bytes);
            } else {
                observe_thread_history(&mut inner, &client, remote_seq, bytes);
            }
            BusMessage::Shared(remote_seq, Arc::clone(&client))
        });
        let Inner {
            subscribers,
            v3_subscribers,
            v3_sinks,
            thread_interests,
            git_interests,
            ..
        } = &mut *inner;
        if !subscribers.is_empty() {
            let frame = serde_json::json!({
                "type": "event",
                "seq": seq,
                "event": event.as_ref(),
            })
            .to_string();
            subscribers.retain(|conn_id, sender| {
                try_send_or_evict(
                    conn_id,
                    sender,
                    (seq, frame.clone()),
                    thread_interests,
                    git_interests,
                )
            });
        }
        let msg = BusMessage::Shared(seq, event);
        v3_subscribers.retain(|conn_id, (_, sender)| {
            try_send_or_evict(
                conn_id,
                sender,
                msg.clone(),
                thread_interests,
                git_interests,
            )
        });
        let sinks = Arc::clone(v3_sinks);
        drop(inner);
        let msg = BusMessage::Shared(seq, client);
        let bytes = OnceCell::from(bytes);
        for (_, paired, sink) in sinks.values() {
            if !paired {
                sink(&msg, &bytes);
            } else if let Some(remote) = &remote {
                sink(remote, &bytes);
            }
        }
        seq
    }

    /// Decide what a reconnecting desktop-internal client receives on the `ipc` space.
    pub fn desktop_replay_plan(
        &self,
        after_desktop_seq: Option<u64>,
        declared_epoch: Option<&str>,
    ) -> ReplayPlan {
        let inner = self.lock();
        compute_log_replay_plan(
            &inner.desktop_log,
            inner.desktop_seq,
            &inner.epoch,
            after_desktop_seq,
            declared_epoch,
        )
    }

    /// Decide what a reconnecting client receives. `after_seq` is the last
    /// seq the client saw; `declared_epoch` is the epoch from that session.
    pub fn replay_plan(&self, after_seq: Option<u64>, declared_epoch: Option<&str>) -> ReplayPlan {
        let inner = self.lock();
        compute_log_replay_plan(
            &inner.log,
            inner.seq,
            &inner.epoch,
            after_seq,
            declared_epoch,
        )
    }

    /// Atomically resolve an observed WS bearer session's epoch when a
    /// reconnecting client omits `epoch` on the same host process.
    pub fn claim_ws_session_epoch(
        &self,
        session_id: &str,
        declared_epoch: Option<String>,
    ) -> Option<String> {
        self.claim_stream_epoch(session_id, declared_epoch, false)
    }

    pub(crate) fn claim_stream_epoch(
        &self,
        session_id: &str,
        declared_epoch: Option<String>,
        paired: bool,
    ) -> Option<String> {
        let mut inner = self.lock();
        let observed = if paired {
            inner
                .observed_ws_sessions
                .observe(&format!("paired:{session_id}"))
        } else {
            inner.observed_ws_sessions.observe(session_id)
        };
        declared_epoch.or_else(|| {
            observed.then(|| {
                if paired {
                    inner.remote_epoch.clone()
                } else {
                    inner.epoch.clone()
                }
            })
        })
    }

    pub fn subscribe_v3_sink_and_plan(
        &self,
        desktop_internal: bool,
        after_seq: Option<u64>,
        declared_epoch: Option<&str>,
        after_desktop_seq: Option<u64>,
        sink: V3LiveSink,
    ) -> V3SinkSnapshot {
        self.add_sink(
            &mut self.lock(),
            desktop_internal,
            false,
            after_seq,
            declared_epoch,
            after_desktop_seq,
            sink,
        )
    }

    /// Subscribe a client that may reconnect and ask for what it missed.
    pub(crate) fn subscribe_sink_and_plan(
        &self,
        desktop_internal: bool,
        paired: bool,
        after_seq: Option<u64>,
        declared_epoch: Option<&str>,
        after_desktop_seq: Option<u64>,
        sink: V3LiveSink,
    ) -> V3SinkSnapshot {
        let mut inner = self.lock();
        let snapshot = self.add_sink(
            &mut inner,
            desktop_internal,
            paired,
            after_seq,
            declared_epoch,
            after_desktop_seq,
            sink,
        );
        let clients = if paired {
            &mut inner.remote_clients
        } else {
            &mut inner.local_clients
        };
        clients.connected.insert(snapshot.connection_id.clone());
        snapshot
    }

    #[allow(clippy::too_many_arguments)]
    fn add_sink(
        &self,
        inner: &mut Inner,
        desktop_internal: bool,
        paired: bool,
        after_seq: Option<u64>,
        declared_epoch: Option<&str>,
        after_desktop_seq: Option<u64>,
        sink: V3LiveSink,
    ) -> V3SinkSnapshot {
        let connection_id = uuid::Uuid::new_v4().to_string();
        let (epoch, current_seq, log) = if paired {
            (
                inner.remote_epoch.clone(),
                inner.remote_seq,
                &inner.remote_log,
            )
        } else {
            (inner.epoch.clone(), inner.seq, &inner.log)
        };
        let current_desktop_seq = inner.desktop_seq;
        let replay_plan =
            compute_log_replay_plan(log, current_seq, &epoch, after_seq, declared_epoch);
        let desktop_replay_plan = if desktop_internal {
            compute_log_replay_plan(
                &inner.desktop_log,
                current_desktop_seq,
                &epoch,
                after_desktop_seq,
                declared_epoch,
            )
        } else {
            ReplayPlan::Replay(Vec::new())
        };
        Arc::make_mut(&mut inner.v3_sinks)
            .insert(connection_id.clone(), (desktop_internal, paired, sink));
        V3SinkSnapshot {
            connection_id,
            epoch,
            current_seq,
            current_desktop_seq,
            replay_plan,
            desktop_replay_plan,
        }
    }

    /// Subscribe to the Remote-v3 stream and compute `ready` + replay plans
    /// under one lock so concurrent publications cannot duplicate or fall
    /// between replay and live fan-out.
    pub fn subscribe_v3_and_plan(
        &self,
        desktop_internal: bool,
        after_seq: Option<u64>,
        declared_epoch: Option<&str>,
        after_desktop_seq: Option<u64>,
    ) -> V3SubscriptionSnapshot {
        let (sender, receiver) = sync_channel(SUBSCRIBER_CHANNEL_CAPACITY);
        let connection_id = uuid::Uuid::new_v4().to_string();
        let mut inner = self.lock();
        let epoch = inner.epoch.clone();
        let current_seq = inner.seq;
        let current_desktop_seq = inner.desktop_seq;
        let replay_plan =
            compute_log_replay_plan(&inner.log, current_seq, &epoch, after_seq, declared_epoch);
        let desktop_replay_plan = if desktop_internal {
            compute_log_replay_plan(
                &inner.desktop_log,
                current_desktop_seq,
                &epoch,
                after_desktop_seq,
                declared_epoch,
            )
        } else {
            ReplayPlan::Replay(Vec::new())
        };
        inner
            .v3_subscribers
            .insert(connection_id.clone(), (desktop_internal, sender));
        V3SubscriptionSnapshot {
            connection_id,
            receiver,
            epoch,
            current_seq,
            current_desktop_seq,
            replay_plan,
            desktop_replay_plan,
        }
    }

    pub(crate) fn subscribe_thread_states(
        &self,
    ) -> (String, tokio::sync::broadcast::Receiver<Value>) {
        let (sender, receiver) = tokio::sync::broadcast::channel(SUBSCRIBER_CHANNEL_CAPACITY);
        let id = uuid::Uuid::new_v4().to_string();
        self.lock().thread_states.insert(id.clone(), sender);
        (id, receiver)
    }

    /// Subscribe a live connection. Returns its connection id and the
    /// receiver the WS handler polls between frames. The id keys the
    /// interest registry and must be passed to [`EventBus::unsubscribe`].
    pub fn subscribe(&self) -> (String, Receiver<(u64, String)>) {
        let (sender, receiver) = sync_channel(SUBSCRIBER_CHANNEL_CAPACITY);
        let id = uuid::Uuid::new_v4().to_string();
        self.lock().subscribers.insert(id.clone(), sender);
        (id, receiver)
    }

    /// Subscribe a Remote-v3 WebSocket connection with explicit `desktop_internal`
    /// eligibility and typed `BusMessage` delivery.
    pub fn subscribe_v3(&self, desktop_internal: bool) -> (String, Receiver<BusMessage>) {
        let (sender, receiver) = sync_channel(SUBSCRIBER_CHANNEL_CAPACITY);
        let id = uuid::Uuid::new_v4().to_string();
        self.lock()
            .v3_subscribers
            .insert(id.clone(), (desktop_internal, sender));
        (id, receiver)
    }

    #[cfg(test)]
    pub(crate) fn retain_v3_sink_for_test(&self) -> Option<V3LiveSink> {
        self.lock()
            .v3_sinks
            .values()
            .next()
            .map(|(_, _, sink)| Arc::clone(sink))
    }

    /// Drop a subscriber and its recorded interests.
    pub fn unsubscribe(&self, connection_id: &str) {
        self.relay.disconnect(connection_id);
        let mut inner = self.lock();
        inner.local_clients.disconnect(connection_id);
        inner.remote_clients.disconnect(connection_id);
        inner.subscribers.remove(connection_id);
        inner.thread_states.remove(connection_id);
        inner.v3_subscribers.remove(connection_id);
        if inner.v3_sinks.contains_key(connection_id) {
            Arc::make_mut(&mut inner.v3_sinks).remove(connection_id);
        }
        inner.thread_interests.remove(connection_id);
        let removed = inner.git_interests.remove(connection_id).is_some();
        drop(inner);
        if removed && let Some(observer) = self.git.get().and_then(std::sync::Weak::upgrade) {
            observer.reconcile(HashSet::new());
        }
    }

    /// Record a `thread-item-interests` frame for a connection.
    pub fn record_thread_interests(&self, connection_id: &str, thread_ids: Vec<String>) {
        let mut inner = self.lock();
        inner
            .thread_interests
            .insert(connection_id.to_owned(), thread_ids);
    }

    /// Record a `git-state-interests` frame for a connection.
    pub fn record_git_interests(&self, connection_id: &str, interests: Vec<Value>) {
        let mut inner = self.lock();
        let mut added: HashSet<_> = interests.iter().filter_map(git_target).collect();
        let old = inner
            .git_interests
            .insert(connection_id.to_owned(), interests.clone());
        if old.as_ref() == Some(&interests) {
            return;
        }
        let mut same_targets = false;
        if let Some(old) = old {
            let previous: HashSet<_> = old.iter().filter_map(git_target).collect();
            same_targets = previous == added;
            added.retain(|key| !previous.contains(key));
        }
        drop(inner);
        if let Some(hook) = self.git_interest_hook.get() {
            hook(interests);
        }
        if !same_targets && let Some(observer) = self.git.get().and_then(std::sync::Weak::upgrade) {
            observer.reconcile(added);
        }
    }

    /// Called with a connection's interests each time they change.
    pub(crate) fn on_git_interests(&self, hook: GitInterestHook) {
        let _ = self.git_interest_hook.set(hook);
    }

    /// The interests of every connection.
    pub(crate) fn all_git_interests(&self) -> Vec<Value> {
        self.lock()
            .git_interests
            .values()
            .flatten()
            .cloned()
            .collect()
    }

    pub(crate) fn watch_git(&self, observer: std::sync::Weak<dyn GitObserver>) {
        let _ = self.git.set(observer);
    }

    pub(crate) fn git_targets(&self) -> HashSet<(String, Option<String>)> {
        self.lock()
            .git_interests
            .values()
            .flatten()
            .filter_map(git_target)
            .collect()
    }

    /// Declared `thread-item-interests`, `None` if the client never declared any.
    pub fn thread_interests_for(&self, connection_id: &str) -> Option<Vec<String>> {
        self.lock().thread_interests.get(connection_id).cloned()
    }

    /// Declared `git-state-interests`, if any.
    pub fn git_interests_for(&self, connection_id: &str) -> Option<Vec<Value>> {
        self.lock().git_interests.get(connection_id).cloned()
    }

    /// The recorded interests for one connection, if any were sent.
    pub fn interests_for(&self, connection_id: &str) -> Option<(Vec<String>, Vec<Value>)> {
        let inner = self.lock();
        let threads = inner.thread_interests.get(connection_id);
        let git = inner.git_interests.get(connection_id);
        if threads.is_none() && git.is_none() {
            None
        } else {
            Some((
                threads.cloned().unwrap_or_default(),
                git.cloned().unwrap_or_default(),
            ))
        }
    }

    /// Number of live subscribers (diagnostics/tests).
    pub fn subscriber_count(&self) -> usize {
        let inner = self.lock();
        inner.subscribers.len()
            + inner.thread_states.len()
            + inner.v3_subscribers.len()
            + inner.v3_sinks.len()
    }

    /// Encode a thread-bound `hr1.` history-resume cursor for `thread_id` at `seq`.
    /// This starts the thread's replay window; no other thread has one.
    pub fn thread_history_cursor(&self, thread_id: &str, seq: u64, stamp: &str) -> String {
        let mut inner = self.lock();
        let epoch = inner.replay_epoch.clone();
        let generation = ensure_replay_window(&mut inner, thread_id)
            .generation
            .clone();
        encode_history_resume_cursor(&epoch, thread_id, &generation, seq, stamp)
    }

    /// True if `thread_id` still has the replay window matching `generation`.
    pub fn is_thread_history_replay_current(&self, thread_id: &str, generation: &str) -> bool {
        let inner = self.lock();
        inner
            .replay_windows
            .get(thread_id)
            .is_some_and(|w| w.generation == generation)
    }

    /// Invalidate a thread's replay window (e.g. after durable replacement or deletion).
    pub fn invalidate_thread_history(&self, thread_id: &str) {
        let mut inner = self.lock();
        replay_invalidate(&mut inner, thread_id);
    }

    /// Attempt to read retained replay batches since `cursor` through `through_seq`.
    pub fn read_thread_history_replay(
        &self,
        thread_id: &str,
        cursor: &str,
        through_seq: u64,
        after_seq: u64,
        stamp: &str,
    ) -> Option<ThreadReplayRead> {
        let encoded = cursor.strip_prefix("hr1.")?;
        if cursor.len() > 4096 {
            return None;
        }
        let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(encoded.as_bytes())
            .ok()?;
        let array: Vec<Value> = serde_json::from_slice(&decoded).ok()?;
        if array.len() != 5 {
            return None;
        }
        let epoch = array.first()?.as_str()?;
        let owner = array.get(1)?.as_str()?;
        let generation = array.get(2)?.as_str()?;
        let seq = array.get(3)?.as_u64()?;
        let cursor_stamp = array.get(4)?.as_str()?;

        let mut inner = self.lock();
        if epoch != inner.replay_epoch || owner != thread_id || cursor_stamp != stamp {
            return None;
        }
        let window = inner.replay_windows.get(thread_id)?;
        if window.generation != generation || seq > through_seq || seq < window.floor {
            return None;
        }
        let cutoff = seq.max(after_seq);
        let batches = window
            .batches
            .iter()
            .filter(|b| b.seq > cutoff && b.seq <= through_seq)
            .cloned()
            .collect();
        let next_cursor = encode_history_resume_cursor(
            &inner.replay_epoch,
            thread_id,
            generation,
            through_seq,
            stamp,
        );
        let generation_owned = generation.to_owned();
        touch_replay_lru(&mut inner.replay_lru, thread_id);
        Some(ThreadReplayRead {
            cursor: next_cursor,
            generation: generation_owned,
            batches,
        })
    }
}

fn encode_history_resume_cursor(
    epoch: &str,
    thread_id: &str,
    generation: &str,
    seq: u64,
    stamp: &str,
) -> String {
    let payload = json!([epoch, thread_id, generation, seq, stamp]).to_string();
    format!(
        "hr1.{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.as_bytes())
    )
}

fn touch_replay_lru(lru: &mut VecDeque<String>, thread_id: &str) {
    if lru.back().is_some_and(|id| id == thread_id) {
        return;
    }
    lru.retain(|id| id != thread_id);
    lru.push_back(thread_id.to_owned());
}

fn replay_invalidate(inner: &mut Inner, thread_id: &str) {
    if let Some(old) = inner.replay_windows.remove(thread_id) {
        inner.replay_total_bytes = inner.replay_total_bytes.saturating_sub(old.bytes);
    }
    inner.replay_lru.retain(|id| id != thread_id);
}

fn prune_replay_windows(inner: &mut Inner) {
    while inner.replay_windows.len() > MAX_REPLAY_THREADS
        || inner.replay_total_bytes > MAX_REPLAY_TOTAL_BYTES
    {
        let Some(oldest_id) = inner.replay_lru.pop_front() else {
            break;
        };
        if let Some(removed) = inner.replay_windows.remove(&oldest_id) {
            inner.replay_total_bytes = inner.replay_total_bytes.saturating_sub(removed.bytes);
        }
    }
}

fn ensure_replay_window<'a>(inner: &'a mut Inner, thread_id: &str) -> &'a mut ReplayWindow {
    touch_replay_lru(&mut inner.replay_lru, thread_id);
    if !inner.replay_windows.contains_key(thread_id)
        && inner.replay_windows.len() >= MAX_REPLAY_THREADS
        && let Some(oldest) = inner.replay_lru.front().cloned()
    {
        replay_invalidate(inner, &oldest);
    }
    // Earlier events were not kept, so an older position cannot resume here.
    let floor = inner.remote_seq;
    inner
        .replay_windows
        .entry(thread_id.to_owned())
        .or_insert_with(|| ReplayWindow {
            generation: uuid::Uuid::new_v4().to_string(),
            floor,
            batches: VecDeque::new(),
            bytes: 0,
        })
}

fn observe_thread_history(inner: &mut Inner, event: &Value, seq: u64, event_bytes: usize) {
    match event.get("type").and_then(Value::as_str) {
        Some("thread-reset") | Some("thread-deleted") => {
            if let Some(tid) = event.get("threadId").and_then(Value::as_str) {
                replay_invalidate(inner, tid);
            }
            return;
        }
        Some("remote-threads-changed")
            if event.get("deleted").and_then(Value::as_bool) == Some(true) =>
        {
            if let Some(ids) = event.get("threadIds").and_then(Value::as_array) {
                for tid in ids.iter().filter_map(Value::as_str) {
                    replay_invalidate(inner, tid);
                }
            }
            return;
        }
        _ => {}
    }

    let mut extracted: Vec<(&str, &[Value])> = Vec::new();
    match event.get("type").and_then(Value::as_str) {
        Some("thread-runtime-event") => {
            if let (Some(tid), Some(rt)) = (
                event.get("threadId").and_then(Value::as_str),
                event.get("event"),
            ) {
                extracted.push((tid, std::slice::from_ref(rt)));
            }
        }
        Some("thread-runtime-events") => {
            if let (Some(tid), Some(evts)) = (
                event.get("threadId").and_then(Value::as_str),
                event.get("events").and_then(Value::as_array),
            ) {
                extracted.push((tid, evts));
            }
        }
        Some("thread-runtime-events-multi") => {
            if let Some(batches) = event.get("batches").and_then(Value::as_array) {
                for batch in batches {
                    if let (Some(tid), Some(evts)) = (
                        batch.get("threadId").and_then(Value::as_str),
                        batch.get("events").and_then(Value::as_array),
                    ) {
                        extracted.push((tid, evts));
                    }
                }
            }
        }
        _ => return,
    }

    for (tid, events) in extracted {
        if events.iter().any(|rt| {
            matches!(
                rt.get("type").and_then(Value::as_str),
                Some("runtime.truncated" | "request.opened" | "request.resolved")
            )
        }) {
            replay_invalidate(inner, tid);
            continue;
        }
        if events.is_empty() || !inner.replay_windows.contains_key(tid) {
            continue;
        }
        // A batch fits whenever its enclosing event fits. Measure individual
        // batches only for larger envelopes, before allocating a serialized copy.
        if event_bytes > MAX_REPLAY_THREAD_BYTES
            && serialized_json_len(events) > MAX_REPLAY_THREAD_BYTES
        {
            replay_invalidate(inner, tid);
            continue;
        }
        let Ok(events) = serde_json::value::to_raw_value(events) else {
            replay_invalidate(inner, tid);
            continue;
        };
        let batch_bytes = events.get().len();
        let mut evicted_bytes = 0usize;
        {
            touch_replay_lru(&mut inner.replay_lru, tid);
            let Some(window) = inner.replay_windows.get_mut(tid) else {
                continue;
            };
            window.batches.push_back(ThreadReplayBatch { seq, events });
            window.bytes = window.bytes.saturating_add(batch_bytes);
            while window.batches.len() > MAX_REPLAY_BATCHES
                || window.bytes > MAX_REPLAY_THREAD_BYTES
            {
                let Some(removed) = window.batches.pop_front() else {
                    break;
                };
                window.floor = removed.seq;
                let bytes = removed.events.get().len();
                window.bytes = window.bytes.saturating_sub(bytes);
                evicted_bytes = evicted_bytes.saturating_add(bytes);
            }
        }
        inner.replay_total_bytes = inner
            .replay_total_bytes
            .saturating_add(batch_bytes)
            .saturating_sub(evicted_bytes);
    }
    prune_replay_windows(inner);
}

fn compute_log_replay_plan(
    log: &BoundedEventLog,
    current_seq: u64,
    epoch: &str,
    after_seq: Option<u64>,
    declared_epoch: Option<&str>,
) -> ReplayPlan {
    let Some(after) = after_seq else {
        return ReplayPlan::Replay(Vec::new());
    };
    if after > 0 && declared_epoch.is_none() {
        return ReplayPlan::ResyncRequired {
            reason: "missing_epoch",
        };
    }
    if let Some(declared) = declared_epoch
        && declared != epoch
    {
        return ReplayPlan::ResyncRequired {
            reason: "epoch_mismatch",
        };
    }
    if after > current_seq {
        return ReplayPlan::ResyncRequired {
            reason: "seq_ahead",
        };
    }
    let oldest = log.oldest_seq(current_seq);
    if after + 1 < oldest {
        return ReplayPlan::ResyncRequired {
            reason: "seq_evicted",
        };
    }
    log.entries
        .iter()
        .filter(|entry| entry.seq > after)
        .map(|entry| {
            Some((
                entry.seq,
                Arc::new(serde_json::from_str(&entry.event).ok()?),
            ))
        })
        .collect::<Option<_>>()
        .map_or(
            ReplayPlan::ResyncRequired {
                reason: "seq_evicted",
            },
            ReplayPlan::Replay,
        )
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn thread_state_worker_skips_unrelated_payloads_and_survives_backpressure() {
        let bus = EventBus::new();
        let (id, mut rx) = bus.subscribe_thread_states();
        bus.publish(serde_json::json!({"type":"thread-runtime-event"}));
        assert!(rx.try_recv().is_err());
        for _ in 0..SUBSCRIBER_CHANNEL_CAPACITY {
            bus.publish(serde_json::json!({"type":"thread-state","threadId":"t","status":"working","config":{"key":"private"}}));
        }
        bus.publish(serde_json::json!({"type":"thread-state","threadId":"t","status":"finished"}));
        assert!(matches!(
            rx.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Lagged(1))
        ));
        for _ in 1..SUBSCRIBER_CHANNEL_CAPACITY {
            assert!(rx.try_recv().expect("working").get("config").is_none());
        }
        assert_eq!(rx.try_recv().expect("latest state")["status"], "finished");
        bus.unsubscribe(&id);
        assert!(matches!(
            rx.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Closed)
        ));
    }

    #[test]
    fn v3_subscribers_share_payload_allocations() {
        let bus = EventBus::new();
        let (_, first) = bus.subscribe_v3(true);
        let (_, second) = bus.subscribe_v3(true);
        for event_type in ["test", "provider-usage-all", "thread-output"] {
            bus.publish(json!({"type": event_type, "data": "x".repeat(32_000)}));
            let first = first.try_recv().expect("first");
            let second = second.try_recv().expect("second");
            match (first, second) {
                (BusMessage::Shared(a, left), BusMessage::Shared(b, right))
                | (BusMessage::Desktop(a, left), BusMessage::Desktop(b, right)) => {
                    assert_eq!(a, b);
                    assert!(Arc::ptr_eq(&left, &right));
                }
                (BusMessage::TerminalOutput(left), BusMessage::TerminalOutput(right)) => {
                    assert!(Arc::ptr_eq(&left, &right));
                }
                _ => panic!("expected matching event kinds"),
            }
        }
    }

    #[test]
    fn live_sink_receives_exact_replay_bytes_only_for_logged_events() {
        let bus = EventBus::new();
        let sizes = Arc::new(Mutex::new(Vec::new()));
        let received = Arc::clone(&sizes);
        let sink: V3LiveSink = Arc::new(move |_, bytes| {
            received.lock().expect("sizes").push(bytes.get().copied());
        });
        bus.subscribe_v3_sink_and_plan(true, None, None, None, sink);
        let mut expected = Vec::new();
        for kind in ["test", "provider-usage-all", "thread-output"] {
            let event = json!({"type":kind, "data": "é🙂\n\""});
            expected.push((kind != "thread-output").then(|| event.to_string().len()));
            bus.publish(event);
        }
        assert_eq!(*sizes.lock().expect("sizes"), expected);
    }

    #[test]
    fn terminal_size_is_computed_once_for_all_interested_sinks() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let bus = EventBus::new();
        let calculations = Arc::new(AtomicUsize::new(0));
        for _ in 0..4 {
            let counter = Arc::clone(&calculations);
            let sink: V3LiveSink = Arc::new(move |_, bytes| {
                assert_eq!(
                    *bytes.get_or_init(|| {
                        counter.fetch_add(1, Ordering::SeqCst);
                        123
                    }),
                    123
                );
            });
            bus.subscribe_v3_sink_and_plan(false, None, None, None, sink);
        }
        bus.publish(json!({"type":"thread-output","data":"test"}));
        assert_eq!(calculations.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn live_sink_changes_apply_after_the_current_publication() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let bus = Arc::new(EventBus::new());
        let id = Arc::new(Mutex::new(None::<String>));
        let calls = Arc::new(AtomicUsize::new(0));
        let weak_bus = Arc::downgrade(&bus);
        let sink_id = Arc::clone(&id);
        let sink_calls = Arc::clone(&calls);
        let sink: V3LiveSink = Arc::new(move |_, _| {
            let bus = weak_bus.upgrade().expect("bus");
            bus.unsubscribe(&sink_id.lock().expect("id").take().expect("subscription"));
            let calls = Arc::clone(&sink_calls);
            let next: V3LiveSink = Arc::new(move |_, _| {
                calls.fetch_add(1, Ordering::SeqCst);
            });
            bus.subscribe_v3_sink_and_plan(false, None, None, None, next);
        });
        let sub = bus.subscribe_v3_sink_and_plan(false, None, None, None, sink);
        *id.lock().expect("id") = Some(sub.connection_id);
        bus.publish(json!({"type": "test"}));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        bus.publish(json!({"type": "test"}));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn publish_assigns_monotonic_seq_and_fans_out_to_subscribers() {
        let bus = EventBus::new();
        let (_id, rx) = bus.subscribe();
        assert_eq!(bus.publish(json!({ "type": "settings-updated" })), 1);
        assert_eq!(bus.publish(json!({ "type": "project-notes-updated" })), 2);
        assert_eq!(bus.current_seq(), 2);
        let first = rx.recv().expect("first live frame");
        let second = rx.recv().expect("second live frame");
        assert_eq!(first.0, 1);
        assert_eq!(second.0, 2);
        let frame: Value = serde_json::from_str(&first.1).expect("frame JSON");
        assert_eq!(frame["type"], json!("event"));
        assert_eq!(frame["event"]["type"], json!("settings-updated"));
    }

    #[test]
    fn ring_buffer_evicts_oldest_beyond_capacity() {
        let bus = EventBus::new();
        bus.expect_clients();
        for index in 0..(EVENT_LOG_CAPACITY as u64 + 5) {
            bus.publish(json!({ "n": index }));
        }
        assert_eq!(bus.retained(), EVENT_LOG_CAPACITY);
        assert_eq!(bus.oldest_seq(), 6);
        assert_eq!(bus.current_seq(), EVENT_LOG_CAPACITY as u64 + 5);
    }

    #[test]
    fn replay_returns_missed_events_in_order() {
        let bus = EventBus::new();
        bus.expect_clients();
        bus.publish(json!({ "n": 1 }));
        bus.publish(json!({ "n": 2 }));
        bus.publish(json!({ "n": 3 }));
        let epoch = bus.epoch();
        match bus.replay_plan(Some(1), Some(&epoch)) {
            ReplayPlan::Replay(events) => {
                let seqs: Vec<u64> = events.iter().map(|(seq, _)| *seq).collect();
                assert_eq!(seqs, vec![2, 3]);
                assert_eq!(*events[0].1, json!({ "n": 2 }));
                assert_eq!(&*bus.lock().log.entries[1].event, r#"{"n":2}"#);
            }
            ReplayPlan::ResyncRequired { reason } => {
                panic!("expected replay, got resync ({reason})")
            }
        }
        // No cursor: live-only, no replay and no resync.
        assert!(matches!(
            bus.replay_plan(None, None),
            ReplayPlan::Replay(ref events) if events.is_empty()
        ));
        // Cursor at the head: nothing missed.
        assert!(matches!(
            bus.replay_plan(Some(3), Some(&epoch)),
            ReplayPlan::Replay(ref events) if events.is_empty()
        ));
    }

    #[test]
    fn replay_requires_resync_on_epoch_mismatch_ahead_and_eviction() {
        let bus = EventBus::new();
        bus.expect_clients();
        let epoch = bus.epoch();
        bus.publish(json!({ "n": 1 }));
        match bus.replay_plan(Some(0), Some("stale-epoch")) {
            ReplayPlan::ResyncRequired { reason } => assert_eq!(reason, "epoch_mismatch"),
            ReplayPlan::Replay(_) => panic!("epoch mismatch must resync"),
        }
        // A positive cursor with no epoch cannot prove stream continuity.
        match bus.replay_plan(Some(1), None) {
            ReplayPlan::ResyncRequired { reason } => assert_eq!(reason, "missing_epoch"),
            ReplayPlan::Replay(_) => panic!("positive seq without epoch must resync"),
        }
        // Zero (nothing seen yet) may replay without an epoch.
        assert!(matches!(
            bus.replay_plan(Some(0), None),
            ReplayPlan::Replay(ref events) if events.len() == 1
        ));
        match bus.replay_plan(Some(99), Some(&epoch)) {
            ReplayPlan::ResyncRequired { reason } => assert_eq!(reason, "seq_ahead"),
            ReplayPlan::Replay(_) => panic!("future seq must resync"),
        }
        for index in 0..=EVENT_LOG_CAPACITY {
            bus.publish(json!({ "n": index }));
        }
        // seq 1 was evicted from the 256-event window.
        match bus.replay_plan(Some(1), Some(&epoch)) {
            ReplayPlan::ResyncRequired { reason } => assert_eq!(reason, "seq_evicted"),
            ReplayPlan::Replay(_) => panic!("evicted seq must resync"),
        }
        // The oldest retained seq-1 boundary still replays.
        let oldest = bus.oldest_seq();
        assert!(matches!(
            bus.replay_plan(Some(oldest - 1), Some(&epoch)),
            ReplayPlan::Replay(_)
        ));
    }

    #[test]
    fn interest_registries_record_and_clear_per_connection() {
        let bus = EventBus::new();
        let (id, _rx) = bus.subscribe();
        bus.record_thread_interests(&id, vec!["t1".to_owned(), "t2".to_owned()]);
        bus.record_git_interests(&id, vec![json!({ "threadId": "t1" })]);
        let (threads, git) = bus.interests_for(&id).expect("interests recorded");
        assert_eq!(threads, vec!["t1".to_owned(), "t2".to_owned()]);
        assert_eq!(git.len(), 1);
        bus.unsubscribe(&id);
        assert!(bus.interests_for(&id).is_none());
        assert_eq!(bus.subscriber_count(), 0);
    }

    #[test]
    fn overflow_eviction_clears_connection_interests() {
        let bus = EventBus::new();
        let (id, _rx) = bus.subscribe();
        let (v3_id, _v3_rx) = bus.subscribe_v3(false);
        bus.record_thread_interests(&id, vec!["t1".to_owned()]);
        bus.record_git_interests(&id, vec![json!({ "threadId": "t1" })]);
        bus.record_thread_interests(&v3_id, vec!["t2".to_owned()]);
        bus.record_git_interests(&v3_id, vec![json!({ "threadId": "t2" })]);

        for i in 0..=SUBSCRIBER_CHANNEL_CAPACITY {
            bus.publish(json!({ "type": "ping", "n": i }));
        }

        assert!(bus.interests_for(&id).is_none());
        assert!(bus.interests_for(&v3_id).is_none());
        assert_eq!(bus.subscriber_count(), 0);
    }

    #[test]
    fn claim_ws_session_epoch_resolves_same_process_reconnect_without_declared_epoch() {
        let bus = EventBus::new();
        assert_eq!(bus.claim_ws_session_epoch("sess-1", None), None);
        assert_eq!(
            bus.claim_ws_session_epoch("sess-1", None),
            Some(bus.epoch())
        );
        assert_eq!(
            bus.claim_ws_session_epoch("sess-1", Some("stale".to_owned())),
            Some("stale".to_owned())
        );
        let snap = bus.subscribe_v3_and_plan(false, None, None, None);
        assert_eq!(snap.epoch, bus.epoch());
        assert_eq!(snap.current_seq, 0);
    }

    #[test]
    fn epochs_are_unique_per_bus() {
        assert_ne!(EventBus::new().epoch(), EventBus::new().epoch());
    }

    #[test]
    fn replay_preserves_json_shapes_and_exact_byte_budget_across_eviction() {
        let bus = EventBus::new();
        bus.expect_clients();
        let cursor = bus.thread_history_cursor("t", 0, "stamp");
        let delta = json!({"type":"content.delta","delta":"\n雪🦀\"","replace":true});
        bus.publish(json!({"type":"thread-runtime-event","threadId":"t","event":delta}));
        bus.publish(json!({"type":"thread-runtime-events-multi","batches":[
            {"threadId":"t","events":[delta,{"type":"item.completed","payload":null}]}
        ]}));
        let read = bus
            .read_thread_history_replay("t", &cursor, 2, 0, "stamp")
            .expect("replay");
        let wire = serde_json::to_string(&read.batches).expect("serialize");
        assert_eq!(
            serde_json::from_str::<Value>(&wire).expect("decode"),
            json!([
                {"seq":1,"events":[delta]},
                {"seq":2,"events":[delta,{"type":"item.completed","payload":null}]}
            ])
        );
        let bytes = read
            .batches
            .iter()
            .map(|b| b.events.get().len())
            .sum::<usize>();
        assert_eq!(bus.lock().replay_total_bytes, bytes);
        let large = json!({"type":"content.delta","delta":"x".repeat(MAX_REPLAY_THREAD_BYTES/2)});
        for _ in 0..2 {
            bus.publish(json!({"type":"thread-runtime-events","threadId":"t","events":[large]}));
        }
        assert!(
            bus.read_thread_history_replay("t", &cursor, 4, 0, "stamp")
                .is_none()
        );
        assert_eq!(bus.lock().replay_total_bytes, serialized_json_len(&[large]));
        let next = bus.thread_history_cursor("t", 4, "stamp");
        let oversized =
            json!({"type":"content.delta","delta":"\n".repeat(MAX_REPLAY_THREAD_BYTES/2)});
        bus.publish(json!({"type":"thread-runtime-event","threadId":"t","event":oversized}));
        assert_eq!(bus.lock().replay_total_bytes, 0);
        assert!(
            bus.read_thread_history_replay("t", &next, 5, 4, "stamp")
                .is_none()
        );
    }

    #[test]
    fn thread_history_replay_retains_per_thread_across_unrelated_traffic_and_invalidates_on_controls()
     {
        let bus = EventBus::new();
        bus.expect_clients();
        let cursor = bus.thread_history_cursor("t-quiet", 0, "1:abc.0");

        // Exhaust the global 256-event log on unrelated threads without exceeding the 256-thread LRU cap.
        for i in 0..(EVENT_LOG_CAPACITY + 20) {
            let other = i % 4;
            bus.publish(json!({
                "type": "thread-runtime-event",
                "threadId": format!("other-{other}"),
                "event": { "type": "item.started", "itemId": format!("i-{i}") },
            }));
        }
        let seq_before = bus.current_seq();
        bus.publish(json!({
            "type": "thread-runtime-events",
            "threadId": "t-quiet",
            "events": [{ "type": "item.started", "itemId": "msg-1" }],
        }));
        let seq_after = bus.current_seq();

        let replay = bus
            .read_thread_history_replay("t-quiet", &cursor, seq_after, 0, "1:abc.0")
            .expect("quiet thread replay window must survive global ring eviction");
        assert_eq!(replay.batches.len(), 1);
        assert_eq!(replay.batches[0].seq, seq_after);
        assert!(
            bus.read_thread_history_replay("t-quiet", &cursor, seq_after, 0, "2:def.0")
                .is_none()
        );
        assert!(
            bus.read_thread_history_replay("t-quiet", &cursor, seq_before, seq_before, "1:abc.0")
                .expect("afterSeq cutoff still valid")
                .batches
                .is_empty()
        );

        // Turn controls invalidate replay so callers fall back to snapshot.
        bus.publish(json!({
            "type": "thread-runtime-event",
            "threadId": "t-quiet",
            "event": { "type": "request.opened", "requestId": "req-1" },
        }));
        assert!(
            bus.read_thread_history_replay("t-quiet", &cursor, bus.current_seq(), 0, "1:abc.0")
                .is_none()
        );

        // Thread reset invalidates window.
        let cursor2 = bus.thread_history_cursor("t-reset", bus.current_seq(), "2:");
        bus.publish(json!({ "type": "thread-reset", "threadId": "t-reset" }));
        assert!(
            bus.read_thread_history_replay("t-reset", &cursor2, bus.current_seq(), 0, "2:")
                .is_none()
        );
    }

    #[test]
    fn events_are_kept_only_for_clients_that_can_still_return() {
        let bus = EventBus::new();
        let state = |n: u64| json!({ "type": "thread-state", "threadId": "t", "n": n });
        bus.publish(state(1));
        // The host's own listeners never replay.
        let own = bus.subscribe_v3_sink_and_plan(false, None, None, None, Arc::new(|_, _| {}));
        bus.publish(state(2));
        assert_eq!(bus.retained(), 0);
        assert_eq!(bus.lock().remote_log.len(), 0);
        bus.unsubscribe(&own.connection_id);

        // A client that read a snapshot can connect from it without a gap.
        let (epoch, position) = bus.remote_client_position();
        bus.publish(state(3));
        assert_eq!(bus.retained(), 0);
        let connect = |after| {
            bus.subscribe_sink_and_plan(
                false,
                true,
                Some(after),
                Some(&epoch),
                None,
                Arc::new(|_, _| {}),
            )
        };
        let client = connect(position);
        assert!(matches!(client.replay_plan, ReplayPlan::Replay(ref events) if events.len() == 1));
        // One from before anything was kept has to reload.
        let stale = connect(position - 1);
        assert!(matches!(
            stale.replay_plan,
            ReplayPlan::ResyncRequired {
                reason: "seq_evicted"
            }
        ));

        // Both leave, and events are kept until neither can return.
        bus.unsubscribe(&client.connection_id);
        bus.unsubscribe(&stale.connection_id);
        bus.publish(state(4));
        assert_eq!(bus.lock().remote_log.len(), 2);
        bus.lock().remote_clients.last_seen = None;
        bus.publish(state(5));
        assert_eq!(bus.lock().remote_log.len(), 0);
        assert!(matches!(
            connect(position + 2).replay_plan,
            ReplayPlan::ResyncRequired { .. }
        ));
    }

    #[test]
    fn a_feed_forgets_clients_and_events_after_the_retention() {
        let start = Instant::now();
        let late = start + REPLAY_RETENTION + Duration::from_secs(1);
        let mut clients = ReplayClients {
            last_seen: Some(start),
            ..Default::default()
        };
        assert!(clients.present(start + REPLAY_RETENTION));
        assert!(!clients.present(late));
        clients.connected.insert("c".to_owned());
        assert!(clients.present(late));

        let mut log = BoundedEventLog::default();
        log.push(1, "{}".into(), start);
        log.push(2, "{}".into(), late);
        assert_eq!(log.oldest_seq(2), 2);
        assert_eq!(log.total_bytes, 2);
    }

    #[test]
    fn only_a_thread_a_client_opened_has_a_history_window() {
        let bus = EventBus::new();
        bus.expect_clients();
        let publish = |id: &str| {
            bus.publish(json!({
                "type": "thread-runtime-event",
                "threadId": id,
                "event": { "type": "item.started", "itemId": "i" },
            }))
        };
        let before = publish("opened");
        publish("opened");
        assert!(bus.lock().replay_windows.is_empty());
        // The event after this position was not kept.
        let old = bus.thread_history_cursor("opened", before, "s");
        let current = bus.thread_history_cursor("opened", bus.remote_seq(), "s");
        publish("opened");
        publish("other");
        assert_eq!(bus.lock().replay_windows.len(), 1);
        let read = |cursor: &str| {
            bus.read_thread_history_replay("opened", cursor, bus.remote_seq(), 0, "s")
        };
        assert!(read(&old).is_none());
        assert_eq!(read(&current).expect("replay").batches.len(), 1);

        bus.lock().remote_clients.last_seen = None;
        publish("opened");
        assert!(bus.lock().replay_windows.is_empty());
        assert_eq!(bus.lock().replay_total_bytes, 0);
    }

    #[test]
    fn byte_counter_matches_serde_json_vec_len_without_heap_allocations() {
        use std::io::Write as _;
        let mut counter = ByteCounter::default();
        counter.write_all(b"hello").expect("write_all");
        counter.flush().expect("flush");
        assert_eq!(counter.len, 5);

        let payload = json!({
            "type": "thread-runtime-events",
            "threadId": "t-1",
            "events": [
                { "type": "item.started", "itemId": "i-1", "text": "unicode 😀 text" },
                { "type": "item.completed", "itemId": "i-1", "n": 42, "ok": true }
            ]
        });
        let expected = serde_json::to_vec(&payload).expect("to_vec").len();
        assert_eq!(serialized_json_len(&payload), expected);
    }

    #[test]
    fn event_log_enforces_its_byte_cap_below_entry_capacity() {
        let bus = EventBus::new();
        bus.expect_clients();
        let epoch = bus.epoch();
        // ~1.1 MiB each; 8 events exceed 8 MiB far below the entry capacity.
        let big_text = "x".repeat(1_100_000);
        for i in 0..8 {
            bus.publish(json!({ "type": "big-event", "idx": i, "blob": &big_text }));
        }
        assert!(bus.retained_bytes() <= EVENT_LOG_MAX_BYTES);
        assert_eq!(bus.retained(), 7);
        assert_eq!(bus.oldest_seq(), 2);
        assert!(matches!(
            bus.replay_plan(Some(0), Some(&epoch)),
            ReplayPlan::ResyncRequired {
                reason: "seq_evicted"
            }
        ));
    }

    #[test]
    fn observed_ws_sessions_evicts_oldest_beyond_cap() {
        let bus = EventBus::new();
        assert_eq!(bus.claim_ws_session_epoch("sess-0", None), None);
        for i in 1..MAX_OBSERVED_WS_SESSIONS {
            assert_eq!(bus.claim_ws_session_epoch(&format!("sess-{i}"), None), None);
        }
        // Re-observing sess-0 refreshes it to MRU, so sess-1 becomes the oldest stale entry.
        assert_eq!(
            bus.claim_ws_session_epoch("sess-0", None),
            Some(bus.epoch())
        );

        // Inserting one more session evicts sess-1 while keeping sess-0.
        assert_eq!(bus.claim_ws_session_epoch("sess-overflow", None), None);
        assert_eq!(
            bus.claim_ws_session_epoch("sess-0", None),
            Some(bus.epoch())
        );
        assert_eq!(bus.claim_ws_session_epoch("sess-1", None), None);
    }

    #[test]
    fn sync_channel_evicts_slow_subscriber_on_overflow_without_blocking() {
        let bus = EventBus::new();
        let (_id, rx) = bus.subscribe();
        let (_v3_id, v3_rx) = bus.subscribe_v3(false);
        assert_eq!(bus.subscriber_count(), 2);

        // Fill past SUBSCRIBER_CHANNEL_CAPACITY without reading from rx / v3_rx.
        for i in 0..(SUBSCRIBER_CHANNEL_CAPACITY + 10) {
            bus.publish(json!({ "type": "ping", "i": i }));
        }
        assert_eq!(bus.subscriber_count(), 0);

        let mut received = 0usize;
        while rx.try_recv().is_ok() {
            received += 1;
        }
        assert_eq!(received, SUBSCRIBER_CHANNEL_CAPACITY);

        let mut v3_received = 0usize;
        while v3_rx.try_recv().is_ok() {
            v3_received += 1;
        }
        assert_eq!(v3_received, SUBSCRIBER_CHANNEL_CAPACITY);
    }

    #[test]
    fn oversized_runtime_events_reach_clients_and_replay_within_budget() {
        let bus = EventBus::new();
        bus.expect_clients();
        let seen: Arc<Mutex<Vec<Arc<Value>>>> = Arc::default();
        let sink = {
            let seen = Arc::clone(&seen);
            Arc::new(move |message: &BusMessage, _: &OnceCell<usize>| {
                let (BusMessage::Shared(_, event)
                | BusMessage::Desktop(_, event)
                | BusMessage::TerminalOutput(event)) = message;
                seen.lock().expect("seen").push(Arc::clone(event));
            })
        };
        bus.subscribe_v3_sink_and_plan(false, None, None, None, sink);
        let (_, internal) = bus.subscribe_v3(true);

        let image = format!("iVBORw0KGgo{}", "A".repeat(3 * 1024 * 1024));
        let log = "y".repeat(3 * 1024 * 1024);
        bus.publish(
            json!({"type":"thread-runtime-events","threadId":"t","events":[
                {"type":"item.completed","itemId":"i",
                 "payload":{"images":[image], "output":log, "name":"shot"}}
            ]}),
        );

        let client = Arc::clone(&seen.lock().expect("seen")[0]);
        let payload = &client["events"][0]["payload"];
        assert_eq!(payload["name"], "shot");
        assert_eq!(
            payload["images"][0]["__poracodeImageRef"],
            json!({"threadId":"t","itemId":"i","path":["images",0],
                   "mime":"image/png","bytes":image.len()})
        );
        assert_eq!(
            payload["output"],
            json!({"__poracodeOmitted":{"bytes":log.len() + 2}})
        );
        let ReplayPlan::Replay(missed) = bus.replay_plan(Some(0), Some(&bus.epoch())) else {
            panic!("capped event must stay replayable");
        };
        assert_eq!(missed[0].1, client);
        // In-process consumers keep the full payload.
        let BusMessage::Shared(_, full) = internal.recv().expect("internal") else {
            panic!("shared event");
        };
        assert_eq!(full["events"][0]["payload"]["output"], log.as_str());
    }
}
