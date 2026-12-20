//! Bounded per-thread runtime-event queues (performance-plan S6).
//!
//! The producer serializes each event **once** at admission and carries the
//! resulting byte length with the queued event. Every later capacity check,
//! batch accounting step, and drain decision reuses that precomputed size
//! instead of re-serializing the payload. Queues are bounded per thread and
//! globally; a producer that hits a bound gets an explicit
//! [`EventBufferError::Backpressure`] (or `Oversized` for one indivisible
//! event) instead of unbounded memory growth.
//!
//! Drains return [`RuntimeEventBatch`] values whose `estimated_bytes` is the
//! sum of the precomputed event sizes, so the consumer forwards the same
//! number it was admitted under.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::sync::Mutex;

use serde_json::Value;

/// Per-thread pending event cap (matches the TypeScript supervisor).
pub const DEFAULT_MAX_PENDING_EVENTS_PER_THREAD: usize = 2_000;
/// Per-thread pending byte cap (2 MiB).
pub const DEFAULT_MAX_PENDING_BYTES_PER_THREAD: usize = 2 * 1024 * 1024;
/// Global pending event cap across all threads.
pub const DEFAULT_MAX_PENDING_EVENTS_GLOBAL: usize = 20_000;
/// Global pending byte cap across all threads (8 MiB).
pub const DEFAULT_MAX_PENDING_BYTES_GLOBAL: usize = 8 * 1024 * 1024;

/// Which bound refused an admission.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BackpressureScope {
    /// The per-thread queue is full.
    Thread,
    /// The aggregate queue is full.
    Global,
}

impl fmt::Display for BackpressureScope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Thread => write!(f, "thread"),
            Self::Global => write!(f, "global"),
        }
    }
}

/// Queue bounds for one [`RuntimeEventBuffer`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RuntimeEventBufferLimits {
    /// Maximum queued events for one thread.
    pub max_pending_events_per_thread: usize,
    /// Maximum queued bytes for one thread.
    pub max_pending_bytes_per_thread: usize,
    /// Maximum queued events across every thread.
    pub max_pending_events_global: usize,
    /// Maximum queued bytes across every thread.
    pub max_pending_bytes_global: usize,
}

impl RuntimeEventBufferLimits {
    /// Explicit bounds.
    pub const fn new(
        max_pending_events_per_thread: usize,
        max_pending_bytes_per_thread: usize,
        max_pending_events_global: usize,
        max_pending_bytes_global: usize,
    ) -> Self {
        Self {
            max_pending_events_per_thread,
            max_pending_bytes_per_thread,
            max_pending_events_global,
            max_pending_bytes_global,
        }
    }
}

impl Default for RuntimeEventBufferLimits {
    fn default() -> Self {
        Self {
            max_pending_events_per_thread: DEFAULT_MAX_PENDING_EVENTS_PER_THREAD,
            max_pending_bytes_per_thread: DEFAULT_MAX_PENDING_BYTES_PER_THREAD,
            max_pending_events_global: DEFAULT_MAX_PENDING_EVENTS_GLOBAL,
            max_pending_bytes_global: DEFAULT_MAX_PENDING_BYTES_GLOBAL,
        }
    }
}

/// Why an event could not be queued.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum EventBufferError {
    /// The thread id is empty or whitespace-only.
    EmptyThreadId,
    /// The event could not be serialized to compute its size.
    Unserializable(String),
    /// One indivisible event exceeds the per-thread byte budget.
    Oversized {
        /// Thread the event belongs to.
        thread_id: String,
        /// Precomputed serialized size.
        bytes: usize,
        /// Per-thread byte bound.
        max_bytes: usize,
    },
    /// The producer must wait for a drain before appending more.
    Backpressure {
        /// Thread the event belongs to.
        thread_id: String,
        /// Which bound was hit.
        scope: BackpressureScope,
        /// Events already queued for this thread (or globally for `Global`).
        pending_events: usize,
        /// Bytes already queued for this thread (or globally for `Global`).
        pending_bytes: usize,
        /// Event bound that was hit.
        max_events: usize,
        /// Byte bound that was hit.
        max_bytes: usize,
    },
}

impl fmt::Display for EventBufferError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyThreadId => write!(f, "thread id must not be empty"),
            Self::Unserializable(message) => write!(f, "event is not serializable: {message}"),
            Self::Oversized {
                thread_id,
                bytes,
                max_bytes,
            } => write!(
                f,
                "event for thread {thread_id} is {bytes} bytes, above the {max_bytes}-byte limit"
            ),
            Self::Backpressure {
                thread_id,
                scope,
                pending_events,
                pending_bytes,
                max_events,
                max_bytes,
            } => write!(
                f,
                "{scope} backpressure for thread {thread_id}: \
                 {pending_events}/{max_events} events, {pending_bytes}/{max_bytes} bytes"
            ),
        }
    }
}

impl std::error::Error for EventBufferError {}

/// One event with the byte size computed at admission.
#[derive(Clone, Debug, PartialEq)]
pub struct QueuedRuntimeEvent {
    seq: u64,
    bytes: usize,
    event: Value,
}

impl QueuedRuntimeEvent {
    /// Buffer-local monotonic admission sequence (starts at 1).
    pub const fn seq(&self) -> u64 {
        self.seq
    }

    /// Serialized byte size computed once at admission.
    pub const fn estimated_bytes(&self) -> usize {
        self.bytes
    }

    /// Move the admitted payload out without cloning the JSON tree.
    pub fn into_event(self) -> Value {
        self.event
    }

    /// The queued event payload.
    pub const fn event(&self) -> &Value {
        &self.event
    }
}

/// One batch drained from one thread.
#[derive(Clone, Debug, PartialEq)]
pub struct RuntimeEventBatch {
    thread_id: String,
    events: Vec<QueuedRuntimeEvent>,
    estimated_bytes: usize,
}

impl RuntimeEventBatch {
    /// The thread these events belong to.
    pub fn thread_id(&self) -> &str {
        &self.thread_id
    }

    /// The drained events, in admission order.
    pub fn events(&self) -> &[QueuedRuntimeEvent] {
        &self.events
    }

    /// Sum of the events' precomputed byte sizes.
    pub const fn estimated_bytes(&self) -> usize {
        self.estimated_bytes
    }

    /// Number of events in the batch.
    pub fn len(&self) -> usize {
        self.events.len()
    }

    /// Whether the batch carries no events.
    pub fn is_empty(&self) -> bool {
        self.events.is_empty()
    }

    /// Take ownership of the drained events.
    pub fn into_events(self) -> Vec<QueuedRuntimeEvent> {
        self.events
    }
}

struct ThreadQueue {
    events: VecDeque<QueuedRuntimeEvent>,
    bytes: usize,
}

struct BufferState {
    threads: HashMap<String, ThreadQueue>,
    pending_events: usize,
    pending_bytes: usize,
    next_seq: u64,
}

/// Bounded, per-thread ordered runtime-event queues.
pub struct RuntimeEventBuffer {
    state: Mutex<BufferState>,
    limits: RuntimeEventBufferLimits,
}

impl Default for RuntimeEventBuffer {
    fn default() -> Self {
        Self::new(RuntimeEventBufferLimits::default())
    }
}

impl RuntimeEventBuffer {
    /// A buffer with explicit bounds.
    pub fn new(limits: RuntimeEventBufferLimits) -> Self {
        Self {
            state: Mutex::new(BufferState {
                threads: HashMap::new(),
                pending_events: 0,
                pending_bytes: 0,
                next_seq: 0,
            }),
            limits,
        }
    }

    /// The configured bounds.
    pub const fn limits(&self) -> RuntimeEventBufferLimits {
        self.limits
    }

    /// Enqueue one event after precomputing its serialized size.
    ///
    /// Returns the queued event (including its admission `seq` and cached
    /// byte size). Nothing is queued when this returns an error.
    pub fn append(
        &self,
        thread_id: &str,
        mut event: Value,
    ) -> Result<QueuedRuntimeEvent, EventBufferError> {
        self.admit(thread_id, &mut event, Clone::clone)
    }

    /// Move the event into the queue on success, leaving it untouched on refusal.
    pub fn enqueue(&self, thread_id: &str, event: &mut Value) -> Result<(), EventBufferError> {
        self.admit(thread_id, event, |_| ())
    }

    fn admit<T>(
        &self,
        thread_id: &str,
        event: &mut Value,
        accepted: impl FnOnce(&QueuedRuntimeEvent) -> T,
    ) -> Result<T, EventBufferError> {
        if thread_id.trim().is_empty() {
            return Err(EventBufferError::EmptyThreadId);
        }
        let bytes = serde_json::to_vec(event)
            .map_err(|error| EventBufferError::Unserializable(error.to_string()))?
            .len();
        if bytes > self.limits.max_pending_bytes_per_thread {
            return Err(EventBufferError::Oversized {
                thread_id: thread_id.to_owned(),
                bytes,
                max_bytes: self.limits.max_pending_bytes_per_thread,
            });
        }
        let mut state = self.lock();
        let (thread_events, thread_bytes) = state
            .threads
            .get(thread_id)
            .map(|queue| (queue.events.len(), queue.bytes))
            .unwrap_or((0, 0));
        if thread_events + 1 > self.limits.max_pending_events_per_thread {
            return Err(EventBufferError::Backpressure {
                thread_id: thread_id.to_owned(),
                scope: BackpressureScope::Thread,
                pending_events: thread_events,
                pending_bytes: thread_bytes,
                max_events: self.limits.max_pending_events_per_thread,
                max_bytes: self.limits.max_pending_bytes_per_thread,
            });
        }
        if thread_bytes + bytes > self.limits.max_pending_bytes_per_thread {
            return Err(EventBufferError::Backpressure {
                thread_id: thread_id.to_owned(),
                scope: BackpressureScope::Thread,
                pending_events: thread_events,
                pending_bytes: thread_bytes,
                max_events: self.limits.max_pending_events_per_thread,
                max_bytes: self.limits.max_pending_bytes_per_thread,
            });
        }
        if state.pending_events + 1 > self.limits.max_pending_events_global {
            return Err(EventBufferError::Backpressure {
                thread_id: thread_id.to_owned(),
                scope: BackpressureScope::Global,
                pending_events: state.pending_events,
                pending_bytes: state.pending_bytes,
                max_events: self.limits.max_pending_events_global,
                max_bytes: self.limits.max_pending_bytes_global,
            });
        }
        if state.pending_bytes + bytes > self.limits.max_pending_bytes_global {
            return Err(EventBufferError::Backpressure {
                thread_id: thread_id.to_owned(),
                scope: BackpressureScope::Global,
                pending_events: state.pending_events,
                pending_bytes: state.pending_bytes,
                max_events: self.limits.max_pending_events_global,
                max_bytes: self.limits.max_pending_bytes_global,
            });
        }
        state.next_seq += 1;
        let queued = QueuedRuntimeEvent {
            seq: state.next_seq,
            bytes,
            event: event.take(),
        };
        let queue = state
            .threads
            .entry(thread_id.to_owned())
            .or_insert_with(|| ThreadQueue {
                events: VecDeque::new(),
                bytes: 0,
            });
        let result = accepted(&queued);
        queue.events.push_back(queued);
        queue.bytes += bytes;
        state.pending_events += 1;
        state.pending_bytes += bytes;
        Ok(result)
    }

    /// Drain every queued event for `thread_id` in admission order.
    pub fn drain_thread(&self, thread_id: &str) -> Option<RuntimeEventBatch> {
        self.drain_thread_limited(thread_id, usize::MAX, usize::MAX)
    }

    /// Drain at most `max_events` / `max_bytes` for `thread_id`.
    ///
    /// The first event is admitted even when its precomputed size exceeds
    /// `max_bytes`, so a caller always makes progress once a queue is
    /// non-empty. Returns an empty batch when nothing is queued.
    pub fn drain_thread_limited(
        &self,
        thread_id: &str,
        max_events: usize,
        max_bytes: usize,
    ) -> Option<RuntimeEventBatch> {
        if max_events == 0 {
            return None;
        }
        let mut state = self.lock();
        let queue = state.threads.get_mut(thread_id)?;
        let mut events = Vec::new();
        let mut estimated_bytes = 0usize;
        while let Some(front) = queue.events.front() {
            if events.len() >= max_events {
                break;
            }
            if !events.is_empty() && estimated_bytes + front.bytes > max_bytes {
                break;
            }
            let Some(event) = queue.events.pop_front() else {
                break;
            };
            estimated_bytes += event.bytes;
            queue.bytes -= event.bytes;
            events.push(event);
        }
        let remaining = queue.events.len();
        if remaining == 0 {
            state.threads.remove(thread_id);
        }
        state.pending_events -= events.len();
        state.pending_bytes -= estimated_bytes;
        Some(RuntimeEventBatch {
            thread_id: thread_id.to_owned(),
            events,
            estimated_bytes,
        })
    }

    /// Drain across every non-empty thread in stable thread-id order until
    /// `max_events` / `max_bytes` are reached. The first event of a batch is
    /// always admitted (see [`Self::drain_thread_limited`]).
    pub fn drain_ready(&self, max_events: usize, max_bytes: usize) -> Vec<RuntimeEventBatch> {
        let mut batches = Vec::new();
        if max_events == 0 {
            return batches;
        }
        let mut thread_ids: Vec<String> = {
            let state = self.lock();
            state.threads.keys().cloned().collect()
        };
        thread_ids.sort();
        let mut remaining_events = max_events;
        let mut remaining_bytes = max_bytes;
        for thread_id in thread_ids {
            if remaining_events == 0 {
                break;
            }
            let Some(batch) =
                self.drain_thread_limited(&thread_id, remaining_events, remaining_bytes)
            else {
                continue;
            };
            if batch.is_empty() {
                continue;
            }
            remaining_events = remaining_events.saturating_sub(batch.len());
            remaining_bytes = remaining_bytes.saturating_sub(batch.estimated_bytes);
            batches.push(batch);
        }
        batches
    }

    /// Pending event count for one thread.
    pub fn pending_for_thread(&self, thread_id: &str) -> usize {
        self.lock()
            .threads
            .get(thread_id)
            .map(|queue| queue.events.len())
            .unwrap_or(0)
    }

    /// Pending byte total for one thread.
    pub fn pending_bytes_for_thread(&self, thread_id: &str) -> usize {
        self.lock()
            .threads
            .get(thread_id)
            .map(|queue| queue.bytes)
            .unwrap_or(0)
    }

    /// Total pending events across every thread.
    pub fn pending_events(&self) -> usize {
        self.lock().pending_events
    }

    /// Total pending bytes across every thread.
    pub fn pending_bytes(&self) -> usize {
        self.lock().pending_bytes
    }

    /// Number of threads with a non-empty queue.
    pub fn thread_count(&self) -> usize {
        self.lock().threads.len()
    }

    /// Whether no events are queued.
    pub fn is_empty(&self) -> bool {
        self.lock().pending_events == 0
    }

    /// Discard every queued event for `thread_id`, returning how many were
    /// dropped.
    pub fn discard_thread(&self, thread_id: &str) -> usize {
        let mut state = self.lock();
        let Some(queue) = state.threads.remove(thread_id) else {
            return 0;
        };
        let dropped = queue.events.len();
        state.pending_events -= dropped;
        state.pending_bytes -= queue.bytes;
        dropped
    }

    /// Discard every queued event.
    pub fn clear(&self) {
        let mut state = self.lock();
        state.threads.clear();
        state.pending_events = 0;
        state.pending_bytes = 0;
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BufferState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    fn small_limits() -> RuntimeEventBufferLimits {
        RuntimeEventBufferLimits::new(3, 1_000, 4, 2_000)
    }

    fn delta(text: &str) -> Value {
        json!({"type": "content.delta", "threadId": "t1", "delta": text})
    }

    #[test]
    fn admitted_size_is_the_serialized_size_computed_once() {
        let buffer = RuntimeEventBuffer::default();
        let event = delta("hello");
        let queued = buffer.append("t1", event.clone()).expect("append");
        let serialized = serde_json::to_vec(&event).expect("serialize");
        assert_eq!(queued.estimated_bytes(), serialized.len());
        assert_eq!(queued.seq(), 1);
        assert_eq!(queued.event(), &event);
        let batch = buffer.drain_thread("t1").expect("batch");
        assert_eq!(batch.estimated_bytes(), serialized.len());
    }

    #[test]
    fn per_thread_count_cap_refuses_without_queueing() {
        let buffer = RuntimeEventBuffer::new(small_limits());
        for index in 0..3 {
            buffer
                .append("t1", delta(&format!("event-{index}")))
                .expect("append within cap");
        }
        match buffer.append("t1", delta("overflow")) {
            Err(EventBufferError::Backpressure {
                scope: BackpressureScope::Thread,
                pending_events: 3,
                ..
            }) => {}
            other => panic!("expected thread backpressure, got {other:?}"),
        }
        assert_eq!(buffer.pending_events(), 3);
        assert_eq!(buffer.pending_for_thread("t1"), 3);
    }

    #[test]
    fn per_thread_byte_cap_refuses_and_oversized_events_are_explicit() {
        let limits = RuntimeEventBufferLimits::new(100, 128, 100, 1_000);
        let buffer = RuntimeEventBuffer::new(limits);
        buffer.append("t1", delta("ok")).expect("small event");
        match buffer.append("t1", delta(&"x".repeat(64))) {
            Err(EventBufferError::Backpressure {
                scope: BackpressureScope::Thread,
                pending_bytes,
                max_bytes: 128,
                ..
            }) => assert_eq!(pending_bytes, buffer.pending_bytes_for_thread("t1")),
            other => panic!("expected byte backpressure, got {other:?}"),
        }
        assert_eq!(
            buffer.append("t1", delta(&"x".repeat(128))),
            Err(EventBufferError::Oversized {
                thread_id: "t1".to_owned(),
                bytes: serde_json::to_vec(&delta(&"x".repeat(128)))
                    .expect("serialize")
                    .len(),
                max_bytes: 128,
            })
        );
        assert_eq!(buffer.pending_events(), 1);
    }

    #[test]
    fn global_caps_refuse_across_threads() {
        let limits = RuntimeEventBufferLimits::new(10, 1_000, 4, 2_000);
        let buffer = RuntimeEventBuffer::new(limits);
        buffer.append("a", delta("1")).expect("a");
        buffer.append("b", delta("2")).expect("b");
        buffer.append("c", delta("3")).expect("c");
        buffer.append("d", delta("4")).expect("d");
        match buffer.append("e", delta("5")) {
            Err(EventBufferError::Backpressure {
                scope: BackpressureScope::Global,
                pending_events: 4,
                max_events: 4,
                ..
            }) => {}
            other => panic!("expected global backpressure, got {other:?}"),
        }
        assert_eq!(buffer.thread_count(), 4);
        assert_eq!(buffer.pending_events(), 4);
    }

    #[test]
    fn batch_drain_preserves_order_and_resets_accounting() {
        let buffer = RuntimeEventBuffer::default();
        let first = buffer.append("t1", delta("one")).expect("one");
        let second = buffer.append("t1", delta("two")).expect("two");
        assert_eq!(buffer.append("t2", delta("other")).expect("other").seq(), 3);
        let batch = buffer.drain_thread("t1").expect("batch");
        assert_eq!(batch.thread_id(), "t1");
        assert_eq!(batch.len(), 2);
        assert_eq!(
            batch
                .events()
                .iter()
                .map(|event| event.seq())
                .collect::<Vec<_>>(),
            vec![first.seq(), second.seq()]
        );
        assert_eq!(
            batch.estimated_bytes(),
            first.estimated_bytes() + second.estimated_bytes()
        );
        assert_eq!(buffer.pending_events(), 1);
        assert_eq!(buffer.pending_for_thread("t1"), 0);
        assert_eq!(buffer.thread_count(), 1);
        assert!(buffer.drain_thread("t1").is_none());
        buffer.clear();
        assert!(buffer.is_empty());
    }

    #[test]
    fn limited_drain_makes_progress_on_one_oversize_batch_budget() {
        let buffer = RuntimeEventBuffer::default();
        buffer.append("t1", delta("first")).expect("first");
        buffer.append("t1", delta("second")).expect("second");
        let batch = buffer.drain_thread_limited("t1", 10, 1).expect("batch");
        assert_eq!(batch.len(), 1, "the first event is always admitted");
        assert_eq!(buffer.pending_for_thread("t1"), 1);
        let batch = buffer.drain_thread_limited("t1", 10, 1_000).expect("batch");
        assert_eq!(batch.len(), 1);
        assert_eq!(buffer.pending_events(), 0);
        assert!(buffer.drain_thread_limited("t1", 0, 1).is_none());
    }

    #[test]
    fn drain_ready_is_stable_and_bounded() {
        let buffer = RuntimeEventBuffer::default();
        for thread in ["b", "a", "c"] {
            buffer
                .append(thread, json!({"type": "status", "threadId": thread}))
                .expect("append");
        }
        let batches = buffer.drain_ready(2, usize::MAX);
        assert_eq!(
            batches
                .iter()
                .map(RuntimeEventBatch::thread_id)
                .collect::<Vec<_>>(),
            vec!["a", "b"]
        );
        assert_eq!(buffer.pending_events(), 1);
        assert_eq!(buffer.pending_for_thread("c"), 1);
    }

    #[test]
    fn empty_thread_ids_and_discard_are_handled() {
        let buffer = RuntimeEventBuffer::default();
        assert_eq!(
            buffer.append("  ", delta("x")),
            Err(EventBufferError::EmptyThreadId)
        );
        buffer.append("t1", delta("one")).expect("one");
        buffer.append("t1", delta("two")).expect("two");
        assert_eq!(buffer.discard_thread("t1"), 2);
        assert_eq!(buffer.pending_events(), 0);
        assert_eq!(buffer.pending_bytes(), 0);
        assert_eq!(buffer.discard_thread("t1"), 0);
    }
}
