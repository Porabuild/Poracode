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

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, Sender, channel};

use serde_json::Value;

/// Maximum retained events in the replay ring buffer.
pub const EVENT_LOG_CAPACITY: usize = 256;

/// What a reconnecting client should receive after its `ready` frame.
#[derive(Debug, Clone)]
pub enum ReplayPlan {
    /// Replay these `(seq, event)` pairs in order (possibly none).
    Replay(Vec<(u64, Value)>),
    /// The cursor cannot be replayed; the client must resync from scratch.
    ResyncRequired { reason: &'static str },
}

struct Inner {
    epoch: String,
    seq: u64,
    log: VecDeque<(u64, Value)>,
    subscribers: HashMap<String, Sender<(u64, String)>>,
    /// Per-connection client interest registries: connection id ->
    /// (`thread-item-interests` thread ids, `git-state-interests` payloads).
    interests: HashMap<String, (Vec<String>, Vec<Value>)>,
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
                subscribers: HashMap::new(),
                interests: HashMap::new(),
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
        inner.seq += 1;
        let seq = inner.seq;
        let stored = event.clone();
        let frame = serde_json::json!({
            "type": "event",
            "seq": seq,
            "event": event,
        })
        .to_string();
        inner.log.push_back((seq, stored));
        while inner.log.len() > EVENT_LOG_CAPACITY {
            inner.log.pop_front();
        }
        inner
            .subscribers
            .retain(|_, sender| sender.send((seq, frame.clone())).is_ok());
        seq
    }

    /// Decide what a reconnecting client receives. `after_seq` is the last
    /// seq the client saw; `declared_epoch` is the epoch from that session.
    pub fn replay_plan(&self, after_seq: Option<u64>, declared_epoch: Option<&str>) -> ReplayPlan {
        let inner = self.lock();
        let Some(after) = after_seq else {
            return ReplayPlan::Replay(Vec::new());
        };
        // A positive cursor without its epoch cannot prove continuity with
        // this process's stream (seq spaces restart per process), so the
        // client must resync even if the numbers happen to line up.
        if after > 0 && declared_epoch.is_none() {
            return ReplayPlan::ResyncRequired {
                reason: "missing_epoch",
            };
        }
        if let Some(declared) = declared_epoch
            && declared != inner.epoch
        {
            return ReplayPlan::ResyncRequired {
                reason: "epoch_mismatch",
            };
        }
        if after > inner.seq {
            return ReplayPlan::ResyncRequired {
                reason: "seq_ahead",
            };
        }
        let oldest = inner
            .log
            .front()
            .map(|(seq, _)| *seq)
            .unwrap_or(inner.seq + 1);
        if after + 1 < oldest {
            return ReplayPlan::ResyncRequired {
                reason: "seq_evicted",
            };
        }
        ReplayPlan::Replay(
            inner
                .log
                .iter()
                .filter(|(seq, _)| *seq > after)
                .cloned()
                .collect(),
        )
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

    /// Drop a subscriber and its recorded interests.
    pub fn unsubscribe(&self, connection_id: &str) {
        let mut inner = self.lock();
        inner.subscribers.remove(connection_id);
        inner.interests.remove(connection_id);
    }

    /// Record a `thread-item-interests` frame for a connection.
    pub fn record_thread_interests(&self, connection_id: &str, thread_ids: Vec<String>) {
        let mut inner = self.lock();
        let entry = inner.interests.entry(connection_id.to_owned()).or_default();
        entry.0 = thread_ids;
    }

    /// Record a `git-state-interests` frame for a connection.
    pub fn record_git_interests(&self, connection_id: &str, interests: Vec<Value>) {
        let mut inner = self.lock();
        let entry = inner.interests.entry(connection_id.to_owned()).or_default();
        entry.1 = interests;
    }

    /// The recorded interests for one connection, if any were sent.
    pub fn interests_for(&self, connection_id: &str) -> Option<(Vec<String>, Vec<Value>)> {
        self.lock().interests.get(connection_id).cloned()
    }

    /// Number of live subscribers (diagnostics/tests).
    pub fn subscriber_count(&self) -> usize {
        self.lock().subscribers.len()
    }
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
    fn epochs_are_unique_per_bus() {
        assert_ne!(EventBus::new().epoch(), EventBus::new().epoch());
    }
}
