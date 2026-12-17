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

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use serde_json::{Value, json};

/// Maximum retained events in the replay ring buffer.
pub const EVENT_LOG_CAPACITY: usize = 256;
const MAX_REPLAY_THREADS: usize = 256;
const MAX_REPLAY_BATCHES: usize = 512;
const MAX_REPLAY_THREAD_BYTES: usize = 1024 * 1024;
const MAX_REPLAY_TOTAL_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct ThreadReplayBatch {
    pub seq: u64,
    pub events: Vec<Value>,
}

#[derive(Debug, Clone)]
pub struct ThreadReplayRead {
    pub cursor: String,
    pub generation: String,
    pub batches: Vec<ThreadReplayBatch>,
}

struct StoredReplayBatch {
    seq: u64,
    events: Vec<Value>,
    bytes: usize,
}

struct ReplayWindow {
    generation: String,
    floor: u64,
    batches: VecDeque<StoredReplayBatch>,
    bytes: usize,
}

/// What a reconnecting client should receive after its `ready` frame.
#[derive(Debug, Clone)]
pub enum ReplayPlan {
    /// Replay these `(seq, event)` pairs in order (possibly none).
    Replay(Vec<(u64, Value)>),
    /// The cursor cannot be replayed; the client must resync from scratch.
    ResyncRequired { reason: &'static str },
}

/// Event item delivered to a Remote-v3 WebSocket subscriber.
#[derive(Debug, Clone)]
pub enum BusMessage {
    Shared(u64, Value),
    Desktop(u64, Value),
    TerminalOutput(Value),
}

pub type V3LiveSink = Arc<dyn Fn(&BusMessage) + Send + Sync>;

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
    log: VecDeque<(u64, Value)>,
    desktop_seq: u64,
    desktop_log: VecDeque<(u64, Value)>,
    subscribers: HashMap<String, Sender<(u64, String)>>,
    v3_subscribers: HashMap<String, (bool, Sender<BusMessage>)>,
    v3_sinks: HashMap<String, (bool, V3LiveSink)>,
    observed_ws_sessions: HashSet<String>,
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

/// The shared event bus: one per process (one per `ServerState`).
pub struct EventBus {
    inner: Mutex<Inner>,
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
            inner: Mutex::new(Inner {
                epoch: uuid::Uuid::new_v4().to_string(),
                seq: 0,
                log: VecDeque::new(),
                desktop_seq: 0,
                desktop_log: VecDeque::new(),
                subscribers: HashMap::new(),
                v3_subscribers: HashMap::new(),
                v3_sinks: HashMap::new(),
                observed_ws_sessions: HashSet::new(),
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

    /// The most recently assigned desktop-internal sequence number.
    pub fn desktop_seq(&self) -> u64 {
        self.lock().desktop_seq
    }

    /// The oldest retained sequence number, or `current + 1` when empty.
    pub fn oldest_seq(&self) -> u64 {
        let inner = self.lock();
        inner
            .log
            .front()
            .map(|(seq, _)| *seq)
            .unwrap_or(inner.seq + 1)
    }

    /// Number of retained events.
    pub fn retained(&self) -> usize {
        self.lock().log.len()
    }

    /// Publish one event: assign the next monotonic seq, retain it in the
    /// bounded ring, and fan the framed form out to live subscribers.
    /// Returns the assigned seq.
    pub fn publish(&self, event: Value) -> u64 {
        let mut inner = self.lock();
        let event_type = event.get("type").and_then(Value::as_str);
        if event_type == Some("thread-reset")
            && let Some(thread_id) = event.get("threadId").and_then(Value::as_str)
        {
            replay_invalidate(&mut inner, thread_id);
        }
        if event_type == Some("thread-output") {
            let msg = BusMessage::TerminalOutput(event);
            inner
                .v3_subscribers
                .retain(|_, (_, sender)| sender.send(msg.clone()).is_ok());
            let sinks: Vec<V3LiveSink> = inner
                .v3_sinks
                .values()
                .map(|(_, sink)| Arc::clone(sink))
                .collect();
            drop(inner);
            for sink in sinks {
                sink(&msg);
            }
            return 0;
        }
        if event_type.is_some_and(crate::ws_scoping::is_desktop_internal_event_type) {
            inner.desktop_seq += 1;
            let dseq = inner.desktop_seq;
            inner.desktop_log.push_back((dseq, event.clone()));
            while inner.desktop_log.len() > EVENT_LOG_CAPACITY {
                inner.desktop_log.pop_front();
            }
            let msg = BusMessage::Desktop(dseq, event);
            inner
                .v3_subscribers
                .retain(|_, (desktop_internal, sender)| {
                    if *desktop_internal {
                        sender.send(msg.clone()).is_ok()
                    } else {
                        true
                    }
                });
            let sinks: Vec<V3LiveSink> = inner
                .v3_sinks
                .values()
                .filter(|(desktop_internal, _)| *desktop_internal)
                .map(|(_, sink)| Arc::clone(sink))
                .collect();
            drop(inner);
            for sink in sinks {
                sink(&msg);
            }
            return dseq;
        }
        inner.seq += 1;
        let seq = inner.seq;
        observe_thread_history(&mut inner, &event, seq);
        let stored = event.clone();
        inner.log.push_back((seq, stored.clone()));
        while inner.log.len() > EVENT_LOG_CAPACITY {
            inner.log.pop_front();
        }
        if !inner.subscribers.is_empty() {
            let frame = serde_json::json!({
                "type": "event",
                "seq": seq,
                "event": event,
            })
            .to_string();
            inner
                .subscribers
                .retain(|_, sender| sender.send((seq, frame.clone())).is_ok());
        }
        let msg = BusMessage::Shared(seq, stored);
        inner
            .v3_subscribers
            .retain(|_, (_, sender)| sender.send(msg.clone()).is_ok());
        let sinks: Vec<V3LiveSink> = inner
            .v3_sinks
            .values()
            .map(|(_, sink)| Arc::clone(sink))
            .collect();
        drop(inner);
        for sink in sinks {
            sink(&msg);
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
        let mut inner = self.lock();
        let observed = !inner.observed_ws_sessions.insert(session_id.to_owned());
        declared_epoch.or_else(|| observed.then(|| inner.epoch.clone()))
    }

    pub fn subscribe_v3_sink_and_plan(
        &self,
        desktop_internal: bool,
        after_seq: Option<u64>,
        declared_epoch: Option<&str>,
        after_desktop_seq: Option<u64>,
        sink: V3LiveSink,
    ) -> V3SinkSnapshot {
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
            .v3_sinks
            .insert(connection_id.clone(), (desktop_internal, sink));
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
        let (sender, receiver) = channel();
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

    /// Subscribe a live connection. Returns its connection id and the
    /// receiver the WS handler polls between frames. The id keys the
    /// interest registry and must be passed to [`EventBus::unsubscribe`].
    pub fn subscribe(&self) -> (String, Receiver<(u64, String)>) {
        let (sender, receiver) = channel();
        let id = uuid::Uuid::new_v4().to_string();
        self.lock().subscribers.insert(id.clone(), sender);
        (id, receiver)
    }

    /// Subscribe a Remote-v3 WebSocket connection with explicit `desktop_internal`
    /// eligibility and typed `BusMessage` delivery.
    pub fn subscribe_v3(&self, desktop_internal: bool) -> (String, Receiver<BusMessage>) {
        let (sender, receiver) = channel();
        let id = uuid::Uuid::new_v4().to_string();
        self.lock()
            .v3_subscribers
            .insert(id.clone(), (desktop_internal, sender));
        (id, receiver)
    }

    /// Drop a subscriber and its recorded interests.
    pub fn unsubscribe(&self, connection_id: &str) {
        let mut inner = self.lock();
        inner.subscribers.remove(connection_id);
        inner.v3_subscribers.remove(connection_id);
        inner.v3_sinks.remove(connection_id);
        inner.thread_interests.remove(connection_id);
        inner.git_interests.remove(connection_id);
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
        inner
            .git_interests
            .insert(connection_id.to_owned(), interests);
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
        inner.subscribers.len() + inner.v3_subscribers.len() + inner.v3_sinks.len()
    }

    /// Encode a thread-bound `hr1.` history-resume cursor for `thread_id` at `seq`.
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
            .map(|b| ThreadReplayBatch {
                seq: b.seq,
                events: b.events.clone(),
            })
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
    if !inner.replay_windows.contains_key(thread_id) {
        inner.replay_windows.insert(
            thread_id.to_owned(),
            ReplayWindow {
                generation: uuid::Uuid::new_v4().to_string(),
                floor: 0,
                batches: VecDeque::new(),
                bytes: 0,
            },
        );
    }
    touch_replay_lru(&mut inner.replay_lru, thread_id);
    prune_replay_windows(inner);
    if !inner.replay_windows.contains_key(thread_id) {
        inner.replay_windows.insert(
            thread_id.to_owned(),
            ReplayWindow {
                generation: uuid::Uuid::new_v4().to_string(),
                floor: 0,
                batches: VecDeque::new(),
                bytes: 0,
            },
        );
        touch_replay_lru(&mut inner.replay_lru, thread_id);
    }
    // Re-lookup unconditionally to satisfy borrow checker without unwrap/expect.
    inner
        .replay_windows
        .entry(thread_id.to_owned())
        .or_insert_with(|| ReplayWindow {
            generation: uuid::Uuid::new_v4().to_string(),
            floor: 0,
            batches: VecDeque::new(),
            bytes: 0,
        })
}

fn observe_thread_history(inner: &mut Inner, event: &Value, seq: u64) {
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

    let mut extracted: Vec<(&str, Vec<Value>)> = Vec::new();
    match event.get("type").and_then(Value::as_str) {
        Some("thread-runtime-event") => {
            if let (Some(tid), Some(rt)) = (
                event.get("threadId").and_then(Value::as_str),
                event.get("event").cloned(),
            ) {
                extracted.push((tid, vec![rt]));
            }
        }
        Some("thread-runtime-events") => {
            if let (Some(tid), Some(evts)) = (
                event.get("threadId").and_then(Value::as_str),
                event.get("events").and_then(Value::as_array),
            ) {
                extracted.push((tid, evts.clone()));
            }
        }
        Some("thread-runtime-events-multi") => {
            if let Some(batches) = event.get("batches").and_then(Value::as_array) {
                for batch in batches {
                    if let (Some(tid), Some(evts)) = (
                        batch.get("threadId").and_then(Value::as_str),
                        batch.get("events").and_then(Value::as_array),
                    ) {
                        extracted.push((tid, evts.clone()));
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
        if events.is_empty() {
            continue;
        }
        let batch_bytes = serde_json::to_vec(&events).map(|b| b.len()).unwrap_or(0);
        if batch_bytes > MAX_REPLAY_THREAD_BYTES {
            replay_invalidate(inner, tid);
            continue;
        }
        let mut evicted_bytes = 0usize;
        {
            let window = ensure_replay_window(inner, tid);
            window.batches.push_back(StoredReplayBatch {
                seq,
                events,
                bytes: batch_bytes,
            });
            window.bytes = window.bytes.saturating_add(batch_bytes);
            while window.batches.len() > MAX_REPLAY_BATCHES
                || window.bytes > MAX_REPLAY_THREAD_BYTES
            {
                let Some(removed) = window.batches.pop_front() else {
                    break;
                };
                window.floor = removed.seq;
                window.bytes = window.bytes.saturating_sub(removed.bytes);
                evicted_bytes = evicted_bytes.saturating_add(removed.bytes);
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
    log: &VecDeque<(u64, Value)>,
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
    let oldest = log.front().map(|(seq, _)| *seq).unwrap_or(current_seq + 1);
    if after + 1 < oldest {
        return ReplayPlan::ResyncRequired {
            reason: "seq_evicted",
        };
    }
    ReplayPlan::Replay(
        log.iter()
            .filter(|(seq, _)| *seq > after)
            .cloned()
            .collect(),
    )
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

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
        bus.publish(json!({ "n": 1 }));
        bus.publish(json!({ "n": 2 }));
        bus.publish(json!({ "n": 3 }));
        let epoch = bus.epoch();
        match bus.replay_plan(Some(1), Some(&epoch)) {
            ReplayPlan::Replay(events) => {
                let seqs: Vec<u64> = events.iter().map(|(seq, _)| *seq).collect();
                assert_eq!(seqs, vec![2, 3]);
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
    fn thread_history_replay_retains_per_thread_across_unrelated_traffic_and_invalidates_on_controls()
     {
        let bus = EventBus::new();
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
}
