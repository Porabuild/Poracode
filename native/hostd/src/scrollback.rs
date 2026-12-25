//! Native O(1) chunked terminal scrollback persistence for `poracode-hostd`.
//!
//! Mirrors the TypeScript B7 fix in
//! `src/host/remote/server/terminalScrollbackPersistence.ts`:
//! - Per-thread pending queue backed by `VecDeque<String>` with per-chunk
//!   UTF-8 byte and UTF-16 code-unit accounting plus a `head_offset` byte
//!   cursor into the front chunk.
//! - O(1) append (no flat string concatenation on append) and O(dropped)
//!   front-trimming to [`MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS`] UTF-16 code
//!   units without ever splitting a UTF-16 surrogate pair.
//! - Coalesced flush worker as well as explicit [`TerminalScrollbackPersistence::flush_thread`]
//!   and [`TerminalScrollbackPersistence::flush_all`] draining bounded batches
//!   into [`EmbeddedDb`] (`append_thread_terminal_output_v2` /
//!   `clear_thread_terminal_scrollback_v2` / `mark_thread_terminal_generation`).
//! - Tracks durable stream-commit acknowledgements (`cursor` / `seq` /
//!   `high_water_byte`) without emitting spurious `resync-required` broadcasts.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::db::EmbeddedDb;

/// Maximum persisted terminal scrollback retained per thread (UTF-16 code units).
pub const MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS: usize = 200_000;
/// Default coalescing interval for the background flush worker.
pub const FLUSH_INTERVAL_MS: u64 = 250;
/// Immediate-flush threshold (UTF-8 bytes / char threshold matching TS `FLUSH_BATCH_CHARS`).
pub const FLUSH_BATCH_CHARS: usize = 64 * 1024;
/// Default global pending byte ceiling across all threads (8 MiB).
pub const DEFAULT_MAX_PENDING_BYTES: usize = 8 * 1024 * 1024;
/// Default per-thread pending byte ceiling (2 MiB).
pub const DEFAULT_MAX_PENDING_BYTES_PER_THREAD: usize = 2 * 1024 * 1024;
/// Retry backoff interval after a transient SQLite failure.
pub const RETRY_BACKOFF_MS: u64 = 250;

/// Minimum valid PTY width recorded in `columnChanges`.
pub const MIN_TERMINAL_COLS: u32 = 20;
/// Maximum valid PTY width recorded in `columnChanges`.
pub const MAX_TERMINAL_COLS: u32 = 400;
const MAX_RETAINED_COLUMN_SPANS: usize = 1024;
const BURST_FLUSH_TRIM_BYTES: usize = 256 * 1024;
const MIN_CHUNK_COMPACTION_BYTES: usize = 4096;

/// Stream ledger commit position carried by a terminal output event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamCommitRef {
    pub execution_generation_id: String,
    pub stream_generation_id: String,
    pub scope_key: String,
    pub root_id: String,
    pub high_water_byte: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub committed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
}

/// Durable acknowledgement recorded after `append_thread_terminal_output_v2` commits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamCommitAck {
    pub thread_id: String,
    pub execution_generation_id: String,
    pub stream_generation_id: String,
    pub high_water_byte: u64,
    pub cursor: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
}

/// Generation boundary marker (`thread-stream-generation`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalGenerationBoundary {
    pub from_cursor: usize,
    pub generation: String,
}

/// One column-width marker in `TerminalColumnHistory`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalColumnChange {
    pub from_cursor: usize,
    pub columns: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ColumnSpan {
    from_cursor: usize,
    to_cursor: usize,
    columns: Option<u32>,
}

/// Coalesced PTY width history for one pending scrollback batch.
#[derive(Debug, Clone, Default)]
struct TerminalColumnHistory {
    spans: VecDeque<ColumnSpan>,
}

impl TerminalColumnHistory {
    fn known_columns(value: Option<u32>) -> Option<u32> {
        value.filter(|cols| (MIN_TERMINAL_COLS..=MAX_TERMINAL_COLS).contains(cols))
    }

    fn record(&mut self, from_cursor: usize, to_cursor: usize, columns: Option<u32>) {
        if to_cursor <= from_cursor {
            return;
        }
        if let Some(prev) = self.spans.back_mut() {
            if from_cursor < prev.to_cursor {
                return;
            }
            if prev.to_cursor == from_cursor && prev.columns == columns {
                prev.to_cursor = to_cursor;
                return;
            }
        }
        self.spans.push_back(ColumnSpan {
            from_cursor,
            to_cursor,
            columns,
        });
        while self.spans.len() > MAX_RETAINED_COLUMN_SPANS {
            self.spans.pop_front();
        }
    }

    fn snapshot(&self, from_cursor: usize, to_cursor: usize) -> Vec<TerminalColumnChange> {
        if to_cursor <= from_cursor {
            return Vec::new();
        }
        let mut changes: Vec<TerminalColumnChange> = Vec::new();
        let mut covered_through = from_cursor;
        let push = |out: &mut Vec<TerminalColumnChange>, cursor: usize, cols: Option<u32>| {
            if out.last().is_some_and(|last| last.columns == cols) {
                return;
            }
            out.push(TerminalColumnChange {
                from_cursor: cursor,
                columns: cols,
            });
        };
        for span in &self.spans {
            if span.to_cursor <= from_cursor {
                continue;
            }
            if span.from_cursor >= to_cursor {
                break;
            }
            let start = from_cursor.max(span.from_cursor);
            if start > covered_through {
                push(&mut changes, covered_through, None);
            }
            push(&mut changes, start, span.columns);
            covered_through = to_cursor.min(span.to_cursor);
        }
        if covered_through < to_cursor {
            push(&mut changes, covered_through, None);
        }
        changes
    }
}

/// Input events routed to [`TerminalScrollbackPersistence::handle_event`].
#[derive(Debug, Clone)]
pub enum ScrollbackEvent {
    ThreadOutput {
        thread_id: String,
        data: String,
        output_length: usize,
        terminal_instance_id: String,
        terminal_columns: Option<u32>,
        stream_commit: Option<StreamCommitRef>,
    },
    ThreadStreamGeneration {
        thread_id: String,
        from_cursor: usize,
        generation: String,
    },
    ThreadReset {
        thread_id: String,
    },
    ThreadExited {
        thread_id: String,
    },
}

/// Storage backend seam implemented by [`EmbeddedDb`] (and testable fakes).
pub trait ScrollbackStore: Send + Sync {
    fn append_output_v2(&self, params: &Value) -> Result<bool, String>;
    fn clear_scrollback_v2(&self, thread_id: &str) -> Result<bool, String>;
    fn mark_generation(&self, thread_id: &str, boundary: &Value) -> Result<(), String>;
}

impl ScrollbackStore for EmbeddedDb {
    fn append_output_v2(&self, params: &Value) -> Result<bool, String> {
        let result = self
            .execute_op("append_thread_terminal_output_v2", params)
            .map_err(|error| error.message)?;
        result
            .as_bool()
            .ok_or_else(|| "Invalid terminal append receipt.".to_owned())
    }

    fn clear_scrollback_v2(&self, thread_id: &str) -> Result<bool, String> {
        let result = self
            .execute_op(
                "clear_thread_terminal_scrollback_v2",
                &json!({ "threadId": thread_id }),
            )
            .map_err(|error| error.message)?;
        result
            .as_bool()
            .ok_or_else(|| "Invalid terminal reset receipt.".to_owned())
    }

    fn mark_generation(&self, thread_id: &str, boundary: &Value) -> Result<(), String> {
        self.execute_op(
            "mark_thread_terminal_generation",
            &json!({ "threadId": thread_id, "boundary": boundary }),
        )
        .map(|_| ())
        .map_err(|error| error.message)
    }
}

/// Configuration for [`TerminalScrollbackPersistence`].
#[derive(Clone)]
pub struct TerminalScrollbackOptions {
    pub flush_interval: Duration,
    pub max_pending_bytes: usize,
    pub max_pending_bytes_per_thread: usize,
    pub on_stream_committed: Option<Arc<dyn Fn(StreamCommitAck) + Send + Sync>>,
    pub on_overflow: Option<Arc<dyn Fn(Vec<String>) + Send + Sync>>,
}

impl Default for TerminalScrollbackOptions {
    fn default() -> Self {
        Self {
            flush_interval: Duration::from_millis(FLUSH_INTERVAL_MS),
            max_pending_bytes: DEFAULT_MAX_PENDING_BYTES,
            max_pending_bytes_per_thread: DEFAULT_MAX_PENDING_BYTES_PER_THREAD,
            on_stream_committed: None,
            on_overflow: None,
        }
    }
}

/// Outcome of flushing a single thread's queue.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FlushOutcome {
    NothingPending,
    Committed {
        output_length: usize,
        acked: Option<StreamCommitAck>,
    },
    RetriedAndQueuedForBackoff,
    DroppedOverflow,
}

#[derive(Debug, Clone)]
struct PendingOutput {
    chunks: VecDeque<String>,
    chunk_bytes: VecDeque<usize>,
    chunk_utf16_units: VecDeque<usize>,
    /// Byte offset inside `chunks.front()` (always on a valid UTF-8 char boundary).
    head_offset: usize,
    /// Retained UTF-16 code units across all chunks from `head_offset`.
    chars: usize,
    /// Retained UTF-8 bytes across all chunks from `head_offset`.
    bytes: usize,
    output_length: usize,
    terminal_instance_id: String,
    stream_commit: Option<StreamCommitRef>,
    start_cursor: usize,
    column_history: Option<TerminalColumnHistory>,
    geometry_contiguous: bool,
}

impl PendingOutput {
    fn new(
        data: String,
        chars: usize,
        output_length: usize,
        terminal_instance_id: String,
        from_cursor: usize,
        terminal_columns: Option<u32>,
        stream_commit: Option<StreamCommitRef>,
    ) -> Self {
        let bytes = data.len();
        let mut chunks = VecDeque::new();
        let mut chunk_bytes = VecDeque::new();
        let mut chunk_utf16_units = VecDeque::new();
        if !data.is_empty() {
            chunks.push_back(data);
            chunk_bytes.push_back(bytes);
            chunk_utf16_units.push_back(chars);
        }
        let mut pending = Self {
            chunks,
            chunk_bytes,
            chunk_utf16_units,
            head_offset: 0,
            chars,
            bytes,
            output_length,
            terminal_instance_id,
            stream_commit,
            start_cursor: from_cursor,
            column_history: None,
            geometry_contiguous: true,
        };
        pending.record_columns(from_cursor, output_length, chars, terminal_columns);
        pending
    }

    fn append_chunk(
        &mut self,
        data: String,
        chunk_chars: usize,
        output_length: usize,
        terminal_columns: Option<u32>,
        stream_commit: Option<StreamCommitRef>,
    ) -> usize {
        let event_from_cursor = output_length.saturating_sub(chunk_chars);
        if event_from_cursor != self.output_length {
            self.geometry_contiguous = false;
        }
        if self.geometry_contiguous {
            self.record_columns(
                event_from_cursor,
                output_length,
                chunk_chars,
                terminal_columns,
            );
        }
        let added_bytes = data.len();
        if !data.is_empty() {
            self.chunks.push_back(data);
            self.chunk_bytes.push_back(added_bytes);
            self.chunk_utf16_units.push_back(chunk_chars);
            self.chars += chunk_chars;
            self.bytes += added_bytes;
        }
        self.output_length = output_length;
        if stream_commit.is_some() {
            self.stream_commit = stream_commit;
        }
        added_bytes
    }

    fn record_columns(
        &mut self,
        from_cursor: usize,
        to_cursor: usize,
        length_utf16: usize,
        terminal_columns: Option<u32>,
    ) {
        let Some(columns) = TerminalColumnHistory::known_columns(terminal_columns) else {
            return;
        };
        if length_utf16 == 0 || to_cursor <= from_cursor {
            return;
        }
        self.column_history
            .get_or_insert_with(TerminalColumnHistory::default)
            .record(from_cursor, to_cursor, Some(columns));
    }

    fn column_changes(&self) -> Option<Vec<TerminalColumnChange>> {
        if !self.geometry_contiguous || self.start_cursor > self.output_length {
            return None;
        }
        let history = self.column_history.as_ref()?;
        let changes = history.snapshot(self.start_cursor, self.output_length);
        if changes.iter().any(|change| change.columns.is_some()) {
            Some(changes)
        } else {
            None
        }
    }

    /// Trim front chunks in O(dropped) until retained UTF-16 code units are at
    /// most [`MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS`], without splitting a
    /// UTF-16 surrogate pair. Returns total UTF-8 bytes dropped.
    fn trim_to_retention(&mut self) -> usize {
        if self.chars <= MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS {
            return 0;
        }
        let mut excess = self.chars - MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS;
        let mut total_dropped_bytes = 0usize;

        while excess > 0 {
            let Some(avail_utf16) = self.chunk_utf16_units.front().copied() else {
                break;
            };
            let Some(head_bytes) = self.chunk_bytes.front().copied() else {
                break;
            };
            if avail_utf16 <= excess {
                self.chunks.pop_front();
                self.chunk_bytes.pop_front();
                self.chunk_utf16_units.pop_front();
                self.head_offset = 0;
                self.bytes = self.bytes.saturating_sub(head_bytes);
                self.chars = self.chars.saturating_sub(avail_utf16);
                self.start_cursor += avail_utf16;
                total_dropped_bytes += head_bytes;
                excess -= avail_utf16;
                continue;
            }

            let Some(head) = self.chunks.front() else {
                break;
            };
            let remaining = &head[self.head_offset..];
            let mut dropped_utf16 = 0usize;
            let mut cut_rel_byte = remaining.len();
            for (byte_idx, ch) in remaining.char_indices() {
                if dropped_utf16 >= excess {
                    cut_rel_byte = byte_idx;
                    break;
                }
                dropped_utf16 += ch.len_utf16();
            }
            if cut_rel_byte >= remaining.len() {
                // Entire front chunk consumed (e.g. final 2-unit char crossed `excess`).
                self.chunks.pop_front();
                self.chunk_bytes.pop_front();
                self.chunk_utf16_units.pop_front();
                self.head_offset = 0;
                self.bytes = self.bytes.saturating_sub(head_bytes);
                self.chars = self.chars.saturating_sub(avail_utf16);
                self.start_cursor += avail_utf16;
                total_dropped_bytes += head_bytes;
                excess = 0;
                continue;
            }

            self.head_offset += cut_rel_byte;
            if let Some(front_bytes) = self.chunk_bytes.front_mut() {
                *front_bytes = front_bytes.saturating_sub(cut_rel_byte);
            }
            if let Some(front_units) = self.chunk_utf16_units.front_mut() {
                *front_units = front_units.saturating_sub(dropped_utf16);
            }
            self.bytes = self.bytes.saturating_sub(cut_rel_byte);
            self.chars = self.chars.saturating_sub(dropped_utf16);
            self.start_cursor += dropped_utf16;
            total_dropped_bytes += cut_rel_byte;
            excess = 0;
        }

        if self.chunks.is_empty() {
            self.head_offset = 0;
        } else if self.head_offset >= MIN_CHUNK_COMPACTION_BYTES
            && let Some(head) = self.chunks.front_mut()
            && self.head_offset >= head.len() / 2
        {
            // Release the discarded prefix of a large chunk without copying on every trim.
            *head = head[self.head_offset..].to_owned();
            self.head_offset = 0;
        }
        total_dropped_bytes
    }

    fn materialize(&self) -> String {
        if self.chunks.is_empty() {
            return String::new();
        }
        let mut out = String::with_capacity(self.bytes);
        for (idx, chunk) in self.chunks.iter().enumerate() {
            if idx == 0 {
                if self.head_offset < chunk.len() {
                    out.push_str(&chunk[self.head_offset..]);
                }
            } else {
                out.push_str(chunk);
            }
        }
        out
    }
}

struct ScrollbackState {
    pending: HashMap<String, PendingOutput>,
    pending_order: VecDeque<String>,
    retrying: HashMap<String, PendingOutput>,
    in_flight: HashSet<String>,
    pending_boundaries: HashMap<String, VecDeque<TerminalGenerationBoundary>>,
    latest_stream_generations: HashMap<String, (String, String)>,
    persisted_through: HashMap<String, usize>,
    last_commit_acks: HashMap<String, StreamCommitAck>,
    clear_epochs: HashMap<String, u64>,
    pending_clears: HashSet<String>,
    exited_threads: HashSet<String>,
    pending_bytes: usize,
    dropped_bytes: usize,
}

impl ScrollbackState {
    fn new() -> Self {
        Self {
            pending: HashMap::new(),
            pending_order: VecDeque::new(),
            retrying: HashMap::new(),
            in_flight: HashSet::new(),
            pending_boundaries: HashMap::new(),
            latest_stream_generations: HashMap::new(),
            persisted_through: HashMap::new(),
            last_commit_acks: HashMap::new(),
            clear_epochs: HashMap::new(),
            pending_clears: HashSet::new(),
            exited_threads: HashSet::new(),
            pending_bytes: 0,
            dropped_bytes: 0,
        }
    }

    fn drop_pending(&mut self, thread_id: &str) {
        if let Some(removed) = self.pending.remove(thread_id) {
            self.pending_bytes = self.pending_bytes.saturating_sub(removed.bytes);
            self.pending_order.retain(|id| id != thread_id);
        }
    }

    fn active_stream_commit(&self, output: &PendingOutput) -> Option<StreamCommitRef> {
        let commit = output.stream_commit.as_ref()?;
        let (_, latest) = self
            .latest_stream_generations
            .get(&commit.execution_generation_id)?;
        if latest == &commit.stream_generation_id {
            Some(commit.clone())
        } else {
            None
        }
    }

    fn prune_thread_metadata(&mut self, thread_id: &str) {
        self.latest_stream_generations
            .retain(|_, (tid, _)| tid != thread_id);
        self.persisted_through.remove(thread_id);
        self.last_commit_acks.remove(thread_id);
        if !self.in_flight.contains(thread_id)
            && !self.pending_clears.contains(thread_id)
            && !self.pending.contains_key(thread_id)
            && !self.retrying.contains_key(thread_id)
            && !self.pending_boundaries.contains_key(thread_id)
        {
            self.clear_epochs.remove(thread_id);
        }
    }

    fn maybe_prune_exited_thread(&mut self, thread_id: &str) {
        if !self.pending.contains_key(thread_id)
            && !self.retrying.contains_key(thread_id)
            && !self.in_flight.contains(thread_id)
            && !self.pending_clears.contains(thread_id)
            && self.exited_threads.remove(thread_id)
        {
            self.pending_boundaries.remove(thread_id);
            self.prune_thread_metadata(thread_id);
        }
    }

    fn boundary_may_flush(&self, thread_id: &str, boundary: &TerminalGenerationBoundary) -> bool {
        if !self.pending.contains_key(thread_id) {
            return true;
        }
        self.persisted_through
            .get(thread_id)
            .is_some_and(|persisted| boundary.from_cursor <= *persisted)
    }
}

/// Thread-safe, O(1) chunked terminal scrollback coalescer and flush coordinator.
pub struct TerminalScrollbackPersistence<S: ScrollbackStore = EmbeddedDb> {
    store: Arc<S>,
    options: TerminalScrollbackOptions,
    state: Mutex<ScrollbackState>,
    store_lock: Mutex<()>,
    completed: Condvar,
    wake: Condvar,
}

/// Guard for the background coalescing flush thread. Stops and joins cleanly on drop.
pub struct FlushWorkerHandle {
    shutdown: Arc<AtomicBool>,
    wake_target: Arc<dyn Fn() + Send + Sync>,
    handle: Option<JoinHandle<()>>,
}

impl FlushWorkerHandle {
    /// Stop the worker thread and wait for it to finish any in-flight flush.
    pub fn stop(mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        (self.wake_target)();
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for FlushWorkerHandle {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        (self.wake_target)();
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl<S: ScrollbackStore + 'static> TerminalScrollbackPersistence<S> {
    /// Spawn a background coalesced flush worker that drains bounded batches
    /// every `options.flush_interval` or immediately when notified.
    pub fn spawn_flush_worker(self: &Arc<Self>) -> FlushWorkerHandle {
        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_worker = Arc::clone(&shutdown);
        let this = Arc::clone(self);
        let handle = thread::spawn(move || {
            let interval = this.options.flush_interval;
            loop {
                let mut guard = this.lock_state();
                while !shutdown_worker.load(Ordering::SeqCst)
                    && guard.pending.is_empty()
                    && guard.retrying.is_empty()
                    && guard.pending_boundaries.is_empty()
                    && guard.pending_clears.is_empty()
                {
                    guard = match this.wake.wait(guard) {
                        Ok(next_guard) => next_guard,
                        Err(poisoned) => poisoned.into_inner(),
                    };
                }
                if shutdown_worker.load(Ordering::SeqCst) {
                    drop(guard);
                    let _ = this.flush_all();
                    break;
                }
                // A failed store operation leaves the batch queued. New writes
                // must not turn a persistent failure into an immediate retry loop.
                let retry = !guard.retrying.is_empty() || !guard.pending_clears.is_empty();
                let (next_guard, _) = this
                    .wake
                    .wait_timeout_while(guard, interval, |state| {
                        !shutdown_worker.load(Ordering::SeqCst)
                            && (retry
                                || !state.pending.iter().any(|(id, p)| {
                                    !state.in_flight.contains(id)
                                        && (p.bytes >= FLUSH_BATCH_CHARS
                                            || p.bytes >= this.options.max_pending_bytes_per_thread)
                                }))
                    })
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard = next_guard;
                drop(guard);
                let _ = this.flush_all();
            }
        });
        let wake_self = Arc::clone(self);
        FlushWorkerHandle {
            shutdown,
            wake_target: Arc::new(move || {
                let _guard = wake_self.lock_state();
                wake_self.wake.notify_all();
            }),
            handle: Some(handle),
        }
    }
}

impl<S: ScrollbackStore> TerminalScrollbackPersistence<S> {
    pub fn new(store: Arc<S>, options: TerminalScrollbackOptions) -> Self {
        Self {
            store,
            options,
            state: Mutex::new(ScrollbackState::new()),
            store_lock: Mutex::new(()),
            completed: Condvar::new(),
            wake: Condvar::new(),
        }
    }

    pub fn with_defaults(store: Arc<S>) -> Self {
        Self::new(store, TerminalScrollbackOptions::default())
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, ScrollbackState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Total pending UTF-8 bytes currently retained in memory (pending + retrying).
    pub fn pending_bytes(&self) -> usize {
        self.lock_state().pending_bytes
    }

    /// Total bytes dropped due to overflow caps.
    pub fn dropped_bytes(&self) -> usize {
        self.lock_state().dropped_bytes
    }

    /// Current retained UTF-16 code units pending for `thread_id`.
    pub fn pending_chars(&self, thread_id: &str) -> usize {
        self.lock_state()
            .pending
            .get(thread_id)
            .map_or(0, |p| p.chars)
    }

    /// Number of queued chunks for `thread_id`.
    pub fn pending_chunk_count(&self, thread_id: &str) -> usize {
        self.lock_state()
            .pending
            .get(thread_id)
            .map_or(0, |p| p.chunks.len())
    }

    /// Highest UTF-16 `outputLength` cursor confirmed persisted for `thread_id`.
    pub fn persisted_through(&self, thread_id: &str) -> Option<usize> {
        self.lock_state().persisted_through.get(thread_id).copied()
    }

    /// Most recent durable stream-commit acknowledgement for `thread_id`.
    pub fn last_commit_ack(&self, thread_id: &str) -> Option<StreamCommitAck> {
        self.lock_state().last_commit_acks.get(thread_id).cloned()
    }

    /// Materialize the currently pending output for `thread_id` (diagnostics/tests).
    pub fn materialize_pending(&self, thread_id: &str) -> Option<String> {
        self.lock_state()
            .pending
            .get(thread_id)
            .map(PendingOutput::materialize)
    }

    /// Dispatch a [`ScrollbackEvent`], matching `TerminalScrollbackPersistence.handle`.
    pub fn handle_event(&self, event: ScrollbackEvent) -> Result<(), String> {
        match event {
            ScrollbackEvent::ThreadOutput {
                thread_id,
                data,
                output_length,
                terminal_instance_id,
                terminal_columns,
                stream_commit,
            } => {
                if thread_id.starts_with("shell:") {
                    return Ok(());
                }
                self.append_output(
                    &thread_id,
                    data,
                    output_length,
                    &terminal_instance_id,
                    terminal_columns,
                    stream_commit,
                );
                Ok(())
            }
            ScrollbackEvent::ThreadStreamGeneration {
                thread_id,
                from_cursor,
                generation,
            } => {
                let _ = self.flush_thread(&thread_id)?;
                {
                    let mut state = self.lock_state();
                    state
                        .pending_boundaries
                        .entry(thread_id.clone())
                        .or_default()
                        .push_back(TerminalGenerationBoundary {
                            from_cursor,
                            generation,
                        });
                }
                self.flush_boundaries(&thread_id)
            }
            ScrollbackEvent::ThreadReset { thread_id } => {
                let _ = self.clear_thread(&thread_id)?;
                Ok(())
            }
            ScrollbackEvent::ThreadExited { thread_id } => {
                let _ = self.flush_thread(&thread_id)?;
                let _ = self.flush_boundaries(&thread_id);
                let mut notify_worker = false;
                {
                    let mut state = self.lock_state();
                    if !state.pending.contains_key(&thread_id)
                        && !state.retrying.contains_key(&thread_id)
                        && !state.in_flight.contains(&thread_id)
                        && !state.pending_clears.contains(&thread_id)
                    {
                        state.exited_threads.remove(&thread_id);
                        state.pending_boundaries.remove(&thread_id);
                        state.prune_thread_metadata(&thread_id);
                    } else {
                        state.exited_threads.insert(thread_id);
                        notify_worker = true;
                    }
                }
                if notify_worker {
                    self.wake.notify_one();
                }
                Ok(())
            }
        }
    }

    /// Append one PTY output chunk to `thread_id`'s O(1) `VecDeque<String>` queue.
    pub fn append_output(
        &self,
        thread_id: &str,
        data: String,
        output_length: usize,
        terminal_instance_id: &str,
        terminal_columns: Option<u32>,
        stream_commit: Option<StreamCommitRef>,
    ) {
        self.enqueue_output(
            thread_id,
            data,
            output_length,
            terminal_instance_id,
            terminal_columns,
            stream_commit,
        );
    }

    /// Drop all queued scrollback and metadata for a deleted/removed thread
    /// without issuing a store reset.
    pub fn remove_thread(&self, thread_id: &str) {
        let mut state = self.lock_state();
        state.drop_pending(thread_id);
        if let Some(retrying) = state.retrying.remove(thread_id) {
            state.pending_bytes = state.pending_bytes.saturating_sub(retrying.bytes);
        }
        state.pending_boundaries.remove(thread_id);
        state.pending_clears.remove(thread_id);
        state.exited_threads.remove(thread_id);
        let next_epoch = state.clear_epochs.get(thread_id).copied().unwrap_or(0) + 1;
        state.clear_epochs.insert(thread_id.to_owned(), next_epoch);
        state.prune_thread_metadata(thread_id);
    }

    /// Clear all pending/retrying scrollback for `thread_id` and reset SQLite store.
    pub fn clear_thread(&self, thread_id: &str) -> Result<bool, String> {
        {
            let mut state = self.lock_state();
            state.drop_pending(thread_id);
            if let Some(retrying) = state.retrying.remove(thread_id) {
                state.pending_bytes = state.pending_bytes.saturating_sub(retrying.bytes);
            }
            state.pending_boundaries.remove(thread_id);
            state.exited_threads.remove(thread_id);
            state.persisted_through.remove(thread_id);
            state.last_commit_acks.remove(thread_id);
            state
                .latest_stream_generations
                .retain(|_, (tid, _)| tid != thread_id);
            let next_epoch = state.clear_epochs.get(thread_id).copied().unwrap_or(0) + 1;
            state.clear_epochs.insert(thread_id.to_owned(), next_epoch);
            state.pending_clears.insert(thread_id.to_owned());
        }
        let result = self.flush_pending_clear(thread_id);
        if result.is_err() {
            self.wake.notify_one();
        }
        result
    }

    fn flush_pending_clear(&self, thread_id: &str) -> Result<bool, String> {
        // Retrying a reset must preserve output enqueued after that reset.
        // Serialize the store operation with a concurrent explicit clear.
        let _store = self.store_lock.lock().unwrap_or_else(|p| p.into_inner());
        let epoch = {
            let state = self.lock_state();
            if !state.pending_clears.contains(thread_id) {
                return Ok(true);
            }
            state.clear_epochs.get(thread_id).copied().unwrap_or(0)
        };
        let mut last_err = None;
        for attempt in 0..2 {
            match self.store.clear_scrollback_v2(thread_id) {
                Ok(true) => {
                    let mut state = self.lock_state();
                    if state.clear_epochs.get(thread_id).copied().unwrap_or(0) == epoch {
                        state.pending_clears.remove(thread_id);
                        if !state.in_flight.contains(thread_id) {
                            state.clear_epochs.remove(thread_id);
                        }
                    }
                    return Ok(true);
                }
                Ok(false) => {
                    last_err = Some("Invalid terminal reset receipt.".to_owned());
                }
                Err(error) => {
                    last_err = Some(error);
                }
            }
            if self
                .lock_state()
                .clear_epochs
                .get(thread_id)
                .copied()
                .unwrap_or(0)
                != epoch
            {
                return Ok(false);
            }
            if attempt == 0 {
                continue;
            }
        }
        Err(last_err.unwrap_or_else(|| "Terminal scrollback clear failed.".to_owned()))
    }

    /// Flush bounded pending/retrying batches for `thread_id` into the store.
    pub fn flush_thread(&self, thread_id: &str) -> Result<FlushOutcome, String> {
        let (result, flushed_bytes) = self.flush_thread_inner(thread_id);
        if flushed_bytes >= BURST_FLUSH_TRIM_BYTES {
            crate::allocator::trim_memory();
        }
        result
    }

    fn flush_thread_inner(&self, thread_id: &str) -> (Result<FlushOutcome, String>, usize) {
        let mut last_outcome = FlushOutcome::NothingPending;
        let mut flushed_bytes = 0usize;
        loop {
            let extracted = {
                let mut state = self.lock_state();
                if state.pending_clears.contains(thread_id) || state.in_flight.contains(thread_id) {
                    break;
                }
                let output = if let Some(retry) = state.retrying.remove(thread_id) {
                    retry
                } else if let Some(pending) = state.pending.remove(thread_id) {
                    state.pending_order.retain(|id| id != thread_id);
                    pending
                } else {
                    state.maybe_prune_exited_thread(thread_id);
                    break;
                };
                state.in_flight.insert(thread_id.to_owned());
                let commit = state.active_stream_commit(&output);
                let clear_epoch = state.clear_epochs.get(thread_id).copied().unwrap_or(0);
                (output, commit, clear_epoch)
            };

            let (output, commit, clear_epoch) = extracted;
            let column_changes = output.column_changes();
            let data = output.materialize();
            let mut params = json!({
                "threadId": thread_id,
                "outputLength": output.output_length,
            });
            if let Some(obj) = params.as_object_mut() {
                obj.insert("data".to_owned(), Value::String(data));
                if let Some(changes) = column_changes {
                    obj.insert(
                        "columnChanges".to_owned(),
                        serde_json::to_value(changes).unwrap_or(Value::Null),
                    );
                }
                if let Some(ref c) = commit {
                    obj.insert(
                        "streamCommit".to_owned(),
                        serde_json::to_value(c).unwrap_or(Value::Null),
                    );
                }
            }

            let store_res = {
                // A reset may have been requested after extraction. Serialize
                // store writes with resets and discard an obsolete batch before
                // it can reach the store.
                let _store = self.store_lock.lock().unwrap_or_else(|p| p.into_inner());
                let current_epoch = self
                    .lock_state()
                    .clear_epochs
                    .get(thread_id)
                    .copied()
                    .unwrap_or(0);
                if current_epoch == clear_epoch {
                    self.store.append_output_v2(&params)
                } else {
                    Err("Terminal scrollback was cleared.".to_owned())
                }
            };
            let mut ack_to_notify: Option<StreamCommitAck> = None;
            let mut overflow_to_notify: Option<Vec<String>> = None;

            {
                let mut state = self.lock_state();
                state.in_flight.remove(thread_id);
                self.completed.notify_all();
                let current_epoch = state.clear_epochs.get(thread_id).copied().unwrap_or(0);
                match store_res {
                    Ok(committed) => {
                        state.pending_bytes = state.pending_bytes.saturating_sub(output.bytes);
                        flushed_bytes = flushed_bytes.saturating_add(output.bytes);
                        if committed && current_epoch == clear_epoch {
                            let prev = state.persisted_through.get(thread_id).copied().unwrap_or(0);
                            if output.output_length > prev {
                                state
                                    .persisted_through
                                    .insert(thread_id.to_owned(), output.output_length);
                            }
                            if let Some(c) = commit
                                && state
                                    .latest_stream_generations
                                    .get(&c.execution_generation_id)
                                    .map(|(_, sg)| sg)
                                    == Some(&c.stream_generation_id)
                            {
                                let ack = StreamCommitAck {
                                    thread_id: thread_id.to_owned(),
                                    execution_generation_id: c.execution_generation_id,
                                    stream_generation_id: c.stream_generation_id,
                                    high_water_byte: c.high_water_byte,
                                    cursor: c.cursor.unwrap_or(output.output_length),
                                    seq: c.seq,
                                };
                                state
                                    .last_commit_acks
                                    .insert(thread_id.to_owned(), ack.clone());
                                ack_to_notify = Some(ack);
                            }
                            last_outcome = FlushOutcome::Committed {
                                output_length: output.output_length,
                                acked: ack_to_notify.clone(),
                            };
                        } else if current_epoch != clear_epoch {
                            if !state.pending.contains_key(thread_id)
                                && !state.retrying.contains_key(thread_id)
                                && !state.pending_clears.contains(thread_id)
                            {
                                state.prune_thread_metadata(thread_id);
                            }
                            last_outcome = FlushOutcome::NothingPending;
                        } else {
                            last_outcome = FlushOutcome::Committed {
                                output_length: output.output_length,
                                acked: None,
                            };
                        }
                    }
                    Err(err) => {
                        if current_epoch != clear_epoch {
                            state.pending_bytes = state.pending_bytes.saturating_sub(output.bytes);
                            if !state.pending.contains_key(thread_id)
                                && !state.retrying.contains_key(thread_id)
                                && !state.pending_clears.contains(thread_id)
                            {
                                state.prune_thread_metadata(thread_id);
                            }
                            last_outcome = FlushOutcome::NothingPending;
                        } else if output.bytes > self.options.max_pending_bytes_per_thread {
                            state.pending_bytes = state.pending_bytes.saturating_sub(output.bytes);
                            state.dropped_bytes += output.bytes;
                            overflow_to_notify = Some(vec![thread_id.to_owned()]);
                            last_outcome = FlushOutcome::DroppedOverflow;
                        } else {
                            state.retrying.insert(thread_id.to_owned(), output);
                            drop(state);
                            self.wake.notify_one();
                            return (Err(err), flushed_bytes);
                        }
                    }
                }
            }

            if let Some(ack) = ack_to_notify
                && let Some(cb) = &self.options.on_stream_committed
            {
                cb(ack);
            }
            if let Some(threads) = overflow_to_notify {
                if let Some(cb) = &self.options.on_overflow {
                    cb(threads);
                }
                self.lock_state().maybe_prune_exited_thread(thread_id);
                return (Ok(last_outcome), flushed_bytes);
            }
            let _ = self.flush_boundaries(thread_id);
        }
        (Ok(last_outcome), flushed_bytes)
    }

    /// Flush all pending clears, pending output batches, retry queues, and boundaries.
    pub fn flush_all(&self) -> Vec<(String, Result<FlushOutcome, String>)> {
        let (clear_ids, thread_ids, boundary_ids) = {
            let state = self.lock_state();
            let clears: Vec<String> = state.pending_clears.iter().cloned().collect();
            let mut threads: Vec<String> = state.retrying.keys().cloned().collect();
            for key in state.pending.keys() {
                if !state.retrying.contains_key(key) {
                    threads.push(key.clone());
                }
            }
            let boundaries: Vec<String> = state.pending_boundaries.keys().cloned().collect();
            (clears, threads, boundaries)
        };

        for thread_id in clear_ids {
            let _ = self.flush_pending_clear(&thread_id);
        }
        let mut results = Vec::with_capacity(thread_ids.len());
        let mut total_flushed_bytes = 0usize;
        for thread_id in thread_ids {
            let (res, flushed_bytes) = self.flush_thread_inner(&thread_id);
            total_flushed_bytes = total_flushed_bytes.saturating_add(flushed_bytes);
            results.push((thread_id, res));
        }
        for thread_id in boundary_ids {
            let _ = self.flush_boundaries(&thread_id);
        }
        {
            let mut state = self.lock_state();
            let ready_exited: Vec<String> = state
                .exited_threads
                .iter()
                .filter(|id| {
                    !state.pending.contains_key(*id)
                        && !state.retrying.contains_key(*id)
                        && !state.in_flight.contains(*id)
                        && !state.pending_clears.contains(*id)
                })
                .cloned()
                .collect();
            for id in ready_exited {
                state.maybe_prune_exited_thread(&id);
            }
        }
        if total_flushed_bytes >= BURST_FLUSH_TRIM_BYTES {
            crate::allocator::trim_memory();
        }
        results
    }

    /// Flush eligible generation boundaries for `thread_id`.
    pub fn flush_boundaries(&self, thread_id: &str) -> Result<(), String> {
        loop {
            let boundary = {
                let state = self.lock_state();
                if state.pending_clears.contains(thread_id)
                    || state.in_flight.contains(thread_id)
                    || state.retrying.contains_key(thread_id)
                {
                    return Ok(());
                }
                let Some(queue) = state.pending_boundaries.get(thread_id) else {
                    return Ok(());
                };
                let Some(front) = queue.front() else {
                    return Ok(());
                };
                if !state.boundary_may_flush(thread_id, front) {
                    return Ok(());
                }
                front.clone()
            };

            let boundary_val =
                serde_json::to_value(&boundary).map_err(|error| error.to_string())?;
            self.store.mark_generation(thread_id, &boundary_val)?;

            let mut state = self.lock_state();
            if let Some(queue) = state.pending_boundaries.get_mut(thread_id) {
                if queue.front() == Some(&boundary) {
                    queue.pop_front();
                }
                if queue.is_empty() {
                    state.pending_boundaries.remove(thread_id);
                }
            }
        }
    }

    /// Drain all pending writes (or one specific thread) synchronously.
    pub fn drain(&self, thread_id: Option<&str>) -> Result<(), String> {
        for _ in 0..3 {
            {
                let state = self.lock_state();
                let (state, timeout) = self
                    .completed
                    .wait_timeout_while(state, Duration::from_secs(5), |state| match thread_id {
                        None => !state.in_flight.is_empty(),
                        Some(id) => state.in_flight.contains(id),
                    })
                    .unwrap_or_else(|p| p.into_inner());
                let in_flight = match thread_id {
                    None => !state.in_flight.is_empty(),
                    Some(id) => state.in_flight.contains(id),
                };
                if timeout.timed_out() && in_flight {
                    return Err("Terminal scrollback still has in-flight writes.".to_owned());
                }
            }
            match thread_id {
                None => {
                    for (_, res) in self.flush_all() {
                        res?;
                    }
                }
                Some(id) => {
                    if self.lock_state().pending_clears.contains(id) {
                        let _ = self.flush_pending_clear(id)?;
                    }
                    let _ = self.flush_thread(id)?;
                    self.flush_boundaries(id)?;
                }
            }
            let done = {
                let state = self.lock_state();
                match thread_id {
                    None => {
                        state.in_flight.is_empty()
                            && state.pending_clears.is_empty()
                            && state.pending.is_empty()
                            && state.retrying.is_empty()
                            && state.pending_boundaries.is_empty()
                    }
                    Some(id) => {
                        !state.in_flight.contains(id)
                            && !state.pending_clears.contains(id)
                            && !state.pending.contains_key(id)
                            && !state.retrying.contains_key(id)
                            && !state.pending_boundaries.contains_key(id)
                    }
                }
            };
            if done {
                return Ok(());
            }
        }
        Err("Terminal scrollback still has uncommitted output.".to_owned())
    }
}

// Re-implement `append_output` cleanly without placeholder branches.
impl<S: ScrollbackStore> TerminalScrollbackPersistence<S> {
    /// Enqueue one PTY output chunk into `thread_id`'s O(1) `VecDeque<String>`
    /// queue, trimming to [`MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS`] UTF-16
    /// units without splitting surrogate pairs.
    pub fn enqueue_output(
        &self,
        thread_id: &str,
        data: String,
        output_length: usize,
        terminal_instance_id: &str,
        terminal_columns: Option<u32>,
        stream_commit: Option<StreamCommitRef>,
    ) {
        let need_flush_first = {
            let state = self.lock_state();
            state.pending.get(thread_id).is_some_and(|existing| {
                let generation_changed = existing
                    .stream_commit
                    .as_ref()
                    .zip(stream_commit.as_ref())
                    .is_some_and(|(a, b)| {
                        a.stream_generation_id != b.stream_generation_id
                            || a.execution_generation_id != b.execution_generation_id
                    });
                existing.terminal_instance_id != terminal_instance_id || generation_changed
            })
        };
        if need_flush_first {
            let _ = self.flush_thread(thread_id);
        }

        let chunk_chars = utf16_len(&data);
        let mut overflowed: Vec<String> = Vec::new();
        let mut notify_worker;

        {
            let mut state = self.lock_state();
            notify_worker = state.pending.is_empty();
            state.exited_threads.remove(thread_id);
            let event_from_cursor = output_length.saturating_sub(chunk_chars);

            let should_replace_existing = state.pending.get(thread_id).is_some_and(|existing| {
                existing.terminal_instance_id != terminal_instance_id
                    && event_from_cursor != existing.output_length
            });
            if should_replace_existing {
                state.drop_pending(thread_id);
            }

            if let Some(existing) = state.pending.get_mut(thread_id) {
                if existing.terminal_instance_id != terminal_instance_id {
                    existing.terminal_instance_id = terminal_instance_id.to_owned();
                }
                let added = existing.append_chunk(
                    data,
                    chunk_chars,
                    output_length,
                    terminal_columns,
                    stream_commit.clone(),
                );
                state.pending_bytes += added;
            } else {
                let entry = PendingOutput::new(
                    data,
                    chunk_chars,
                    output_length,
                    terminal_instance_id.to_owned(),
                    event_from_cursor,
                    terminal_columns,
                    stream_commit.clone(),
                );
                let added = entry.bytes;
                state.pending.insert(thread_id.to_owned(), entry);
                state.pending_order.push_back(thread_id.to_owned());
                state.pending_bytes += added;
            }

            if let Some(commit) = &stream_commit {
                let key = &commit.execution_generation_id;
                if state.latest_stream_generations.get(key).map(|(_, sg)| sg)
                    != Some(&commit.stream_generation_id)
                {
                    state.latest_stream_generations.insert(
                        key.clone(),
                        (thread_id.to_owned(), commit.stream_generation_id.clone()),
                    );
                }
            }

            let trimmed_bytes = state
                .pending
                .get_mut(thread_id)
                .map_or(0, |pending| pending.trim_to_retention());
            state.pending_bytes = state.pending_bytes.saturating_sub(trimmed_bytes);

            let outstanding_bytes = state
                .retrying
                .get(thread_id)
                .map_or(0, |retrying| retrying.bytes);
            let pending_bytes_for_thread = state
                .pending
                .get(thread_id)
                .map_or(0, |pending| pending.bytes);
            if pending_bytes_for_thread > 0 {
                if pending_bytes_for_thread + outstanding_bytes
                    > self.options.max_pending_bytes_per_thread
                {
                    let dropped = pending_bytes_for_thread;
                    state.dropped_bytes += dropped;
                    state.drop_pending(thread_id);
                    overflowed.push(thread_id.to_owned());
                } else if state.pending_bytes >= self.options.max_pending_bytes {
                    while state.pending_bytes > self.options.max_pending_bytes {
                        let Some(victim_id) = state.pending_order.pop_front() else {
                            break;
                        };
                        if let Some(removed) = state.pending.remove(&victim_id) {
                            state.dropped_bytes += removed.bytes;
                            state.pending_bytes = state.pending_bytes.saturating_sub(removed.bytes);
                            overflowed.push(victim_id);
                        }
                    }
                    notify_worker = true;
                } else if pending_bytes_for_thread >= FLUSH_BATCH_CHARS
                    || pending_bytes_for_thread >= self.options.max_pending_bytes_per_thread
                {
                    notify_worker = true;
                }
            }
        }

        if !overflowed.is_empty()
            && let Some(cb) = &self.options.on_overflow
        {
            cb(overflowed);
        }
        if notify_worker {
            self.wake.notify_one();
        }
    }
}

/// Count UTF-16 code units in `text` (O(1) fast path when ASCII).
#[inline]
pub fn utf16_len(text: &str) -> usize {
    if text.is_ascii() {
        text.len()
    } else {
        text.encode_utf16().count()
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::time::Instant;

    struct RecordingStore {
        appends: Mutex<Vec<Value>>,
        clears: Mutex<Vec<String>>,
        fail_next_append: AtomicBool,
        fail_clear: AtomicBool,
        append_count: AtomicUsize,
    }

    impl RecordingStore {
        fn new() -> Self {
            Self {
                appends: Mutex::new(Vec::new()),
                clears: Mutex::new(Vec::new()),
                fail_next_append: AtomicBool::new(false),
                fail_clear: AtomicBool::new(false),
                append_count: AtomicUsize::new(0),
            }
        }
    }

    impl ScrollbackStore for RecordingStore {
        fn append_output_v2(&self, params: &Value) -> Result<bool, String> {
            if self.fail_next_append.swap(false, Ordering::SeqCst) {
                return Err("transient sqlite busy".to_owned());
            }
            self.append_count.fetch_add(1, Ordering::SeqCst);
            self.appends
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(params.clone());
            Ok(true)
        }

        fn clear_scrollback_v2(&self, thread_id: &str) -> Result<bool, String> {
            self.clears
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(thread_id.to_owned());
            if self.fail_clear.load(Ordering::SeqCst) {
                return Err("sqlite busy".to_owned());
            }
            Ok(true)
        }

        fn mark_generation(&self, _thread_id: &str, _boundary: &Value) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn handles_38k_small_chunks_in_o1_and_trims_to_retention() {
        let store = Arc::new(RecordingStore::new());
        let persistence = TerminalScrollbackPersistence::with_defaults(Arc::clone(&store));

        let start = Instant::now();
        let mut cursor = 0usize;
        for i in 0..40_000usize {
            let chunk = format!("{:08x}\n", i); // 9 ASCII bytes/chars each -> 360k total > 200k retention
            cursor += chunk.len();
            persistence.enqueue_output("t1", chunk, cursor, "inst-1", Some(120), None);
        }
        let elapsed = start.elapsed();
        assert!(
            elapsed < Duration::from_secs(2),
            "40k small chunks took too long: {elapsed:?}"
        );
        assert_eq!(
            persistence.pending_chars("t1"),
            MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS
        );

        let materialized = persistence.materialize_pending("t1").expect("pending");
        assert_eq!(
            utf16_len(&materialized),
            MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS
        );
        // Must retain the exact suffix of the stream.
        assert!(materialized.ends_with(&format!("{:08x}\n", 39_999)));

        let outcome = persistence.flush_thread("t1").expect("flush");
        assert!(matches!(outcome, FlushOutcome::Committed { .. }));
        assert_eq!(persistence.pending_bytes(), 0);
        assert_eq!(persistence.persisted_through("t1"), Some(cursor));
        let appends = store.appends.lock().unwrap();
        assert_eq!(appends.len(), 1);
        assert_eq!(
            appends[0]["data"].as_str().unwrap().len(),
            MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS
        );
    }

    #[test]
    fn queued_mixed_unicode_uses_cached_chunk_counts_when_flushed() {
        let store = Arc::new(RecordingStore::new());
        let persistence = TerminalScrollbackPersistence::with_defaults(Arc::clone(&store));
        persistence.enqueue_output("unicode", "a😀".to_owned(), 3, "inst", Some(80), None);
        persistence.enqueue_output("unicode", "é🦀".to_owned(), 6, "inst", Some(90), None);
        assert_eq!(persistence.pending_chars("unicode"), 6);
        persistence.flush_thread("unicode").expect("flush");
        let appends = store.appends.lock().expect("appends");
        assert_eq!(appends[0]["data"], "a😀é🦀");
        assert_eq!(appends[0]["outputLength"], 6);
        assert_eq!(appends[0]["columnChanges"][1]["fromCursor"], 3);
    }

    #[test]
    fn trimming_a_large_chunk_releases_its_discarded_prefix() {
        let data = "x".repeat(MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS * 4);
        let length = data.len();
        let mut pending = PendingOutput::new(data, length, length, "inst".into(), 0, None, None);
        assert_eq!(
            pending.trim_to_retention(),
            length - MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS
        );
        assert_eq!(pending.head_offset, 0);
        assert_eq!(
            pending.start_cursor,
            length - MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS
        );
        assert_eq!(
            pending.materialize(),
            "x".repeat(MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS)
        );
        assert_eq!(
            pending.chunks.front().expect("retained chunk").capacity(),
            MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS
        );
    }

    #[test]
    fn compacting_a_unicode_chunk_preserves_utf16_cursors() {
        let data = "😀".repeat(MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS * 2);
        let length = utf16_len(&data);
        let mut pending = PendingOutput::new(data, length, length, "inst".into(), 0, None, None);
        let dropped = pending.trim_to_retention();
        assert_eq!(
            dropped,
            (length - MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS) * 2
        );
        assert_eq!(pending.head_offset, 0);
        assert_eq!(
            pending.start_cursor,
            length - MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS
        );
        assert_eq!(
            utf16_len(&pending.materialize()),
            MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS
        );
        assert!(pending.materialize().chars().all(|ch| ch == '😀'));
    }

    #[test]
    fn surrogate_pairs_are_never_split_on_retention_trim() {
        let store = Arc::new(RecordingStore::new());
        let persistence = TerminalScrollbackPersistence::with_defaults(Arc::clone(&store));

        // 100,000 emojis = 200,000 UTF-16 units; then add 1 ASCII 'x' (200,001 units -> excess = 1).
        // Trimming excess = 1 must drop the ENTIRE leading 2-unit emoji, leaving 199,999 UTF-16 units!
        let emojis = "😀".repeat(50_000);
        persistence.enqueue_output("t-surrogate", emojis.clone(), 100_000, "inst-1", None, None);
        persistence.enqueue_output("t-surrogate", emojis, 200_000, "inst-1", None, None);
        persistence.enqueue_output("t-surrogate", "x".to_owned(), 200_001, "inst-1", None, None);

        let retained = persistence
            .materialize_pending("t-surrogate")
            .expect("pending");
        assert_eq!(
            utf16_len(&retained),
            MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS - 1
        );
        assert!(retained.starts_with('😀'));
        assert!(retained.ends_with('x'));
        // And every character is intact valid UTF-8.
        assert_eq!(retained.chars().filter(|c| *c == '😀').count(), 99_999);
    }

    #[test]
    fn flushes_to_real_embedded_db_and_tracks_stream_commit_acks() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db"));
        let bus = crate::events::EventBus::new();

        db.upsert_project(
            &json!({
                "id": "p1",
                "name": "Proj",
                "location": { "kind": "posix", "path": "/tmp/p1" },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &bus,
        )
        .expect("project");
        db.upsert_thread(
            &json!({
                "id": "t1",
                "projectId": "p1",
                "name": "Thread 1",
                "agentKind": "claude",
                "presentationMode": "terminal",
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &bus,
        )
        .expect("thread");

        let seq_before = bus.current_seq();
        let acked_events = Arc::new(Mutex::new(Vec::new()));
        let acked_clone = Arc::clone(&acked_events);

        let persistence = Arc::new(TerminalScrollbackPersistence::new(
            Arc::clone(&db),
            TerminalScrollbackOptions {
                on_stream_committed: Some(Arc::new(move |ack| {
                    acked_clone.lock().unwrap().push(ack);
                })),
                ..Default::default()
            },
        ));

        persistence.enqueue_output(
            "t1",
            "hello ".to_owned(),
            6,
            "inst-1",
            Some(80),
            Some(StreamCommitRef {
                execution_generation_id: "exec-1".to_owned(),
                stream_generation_id: "stream-1".to_owned(),
                scope_key: "t1".to_owned(),
                root_id: "root-1".to_owned(),
                high_water_byte: 6,
                committed_at: Some("2026-01-01T00:00:00.000Z".to_owned()),
                cursor: Some(6),
                seq: Some(1),
            }),
        );
        persistence.enqueue_output(
            "t1",
            "world\n".to_owned(),
            12,
            "inst-1",
            Some(100),
            Some(StreamCommitRef {
                execution_generation_id: "exec-1".to_owned(),
                stream_generation_id: "stream-1".to_owned(),
                scope_key: "t1".to_owned(),
                root_id: "root-1".to_owned(),
                high_water_byte: 12,
                committed_at: Some("2026-01-01T00:00:00.000Z".to_owned()),
                cursor: Some(12),
                seq: Some(2),
            }),
        );

        let outcome = persistence.flush_thread("t1").expect("flush_thread");
        assert!(matches!(
            outcome,
            FlushOutcome::Committed {
                output_length: 12,
                acked: Some(_)
            }
        ));
        assert_eq!(persistence.persisted_through("t1"), Some(12));
        let ack = persistence.last_commit_ack("t1").expect("ack");
        assert_eq!(ack.cursor, 12);
        assert_eq!(ack.seq, Some(2));
        assert_eq!(ack.high_water_byte, 12);
        assert_eq!(acked_events.lock().unwrap().len(), 1);
        // No spurious resync-required broadcasts on the bus.
        assert_eq!(bus.current_seq(), seq_before);

        // Verify persisted chunks in SQLite via reader op.
        let read_back = db
            .execute_op("read_terminal_baseline", &json!({ "threadId": "t1" }))
            .expect("read scrollback");
        assert_eq!(read_back["toCursor"], json!(12));
        let raw_b64 = read_back["utf16le"].as_str().expect("utf16le base64");
        use base64::Engine as _;
        let decoded_bytes = base64::engine::general_purpose::STANDARD
            .decode(raw_b64)
            .expect("decode base64");
        let units: Vec<u16> = decoded_bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        let text = String::from_utf16(&units).expect("utf16");
        assert_eq!(text, "hello world\n");

        // Clear scrollback resets queue & SQLite state.
        assert!(persistence.clear_thread("t1").expect("clear_thread"));
        assert_eq!(persistence.persisted_through("t1"), None);
        assert_eq!(persistence.last_commit_ack("t1"), None);
    }

    #[test]
    fn idle_worker_flushes_a_single_short_write() {
        let store = Arc::new(RecordingStore::new());
        let persistence = Arc::new(TerminalScrollbackPersistence::new(
            Arc::clone(&store),
            TerminalScrollbackOptions {
                flush_interval: Duration::from_millis(20),
                ..Default::default()
            },
        ));
        let worker = persistence.spawn_flush_worker();
        for index in 1..=2 {
            persistence.enqueue_output("short", "x".to_owned(), index, "inst", None, None);
            let deadline = Instant::now() + Duration::from_secs(2);
            while store.append_count.load(Ordering::SeqCst) < index && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(10));
            }
            assert_eq!(store.append_count.load(Ordering::SeqCst), index);
        }
        worker.stop();
    }

    #[test]
    fn failed_clear_waits_before_retry_and_preserves_new_output() {
        let store = Arc::new(RecordingStore::new());
        store.fail_clear.store(true, Ordering::SeqCst);
        let persistence = Arc::new(TerminalScrollbackPersistence::new(
            Arc::clone(&store),
            TerminalScrollbackOptions {
                flush_interval: Duration::from_secs(30),
                ..Default::default()
            },
        ));
        persistence.enqueue_output("t", "old".to_owned(), 3, "old", None, None);
        assert!(persistence.clear_thread("t").is_err());
        let worker = persistence.spawn_flush_worker();
        persistence.enqueue_output("t", "new".to_owned(), 3, "new", None, None);
        thread::sleep(Duration::from_millis(50));
        assert_eq!(store.clears.lock().unwrap().len(), 2);
        store.fail_clear.store(false, Ordering::SeqCst);
        worker.stop();
        assert_eq!(store.clears.lock().unwrap().len(), 3);
        assert_eq!(store.appends.lock().unwrap()[0]["data"], "new");
        assert_eq!(persistence.pending_bytes(), 0);
    }

    #[test]
    fn flush_all_handles_retrying_and_pending_for_the_same_thread_once() {
        let store = Arc::new(RecordingStore::new());
        let persistence = TerminalScrollbackPersistence::new(
            Arc::clone(&store),
            TerminalScrollbackOptions::default(),
        );
        persistence.enqueue_output("t1", "first-".to_owned(), 6, "inst", None, None);
        store.fail_next_append.store(true, Ordering::SeqCst);
        assert!(persistence.flush_thread("t1").is_err());
        persistence.enqueue_output("t1", "second".to_owned(), 12, "inst", None, None);
        persistence.enqueue_output("t2", "other".to_owned(), 5, "inst", None, None);

        let results = persistence.flush_all();
        assert_eq!(results.len(), 2);
        assert!(results.iter().all(|(_, result)| result.is_ok()));
        assert_eq!(store.append_count.load(Ordering::SeqCst), 3);
        assert_eq!(persistence.pending_bytes(), 0);
    }

    #[test]
    fn failed_append_retries_ahead_of_newer_output_and_worker_flushes() {
        let store = Arc::new(RecordingStore::new());
        store.fail_next_append.store(true, Ordering::SeqCst);
        let persistence = Arc::new(TerminalScrollbackPersistence::new(
            Arc::clone(&store),
            TerminalScrollbackOptions {
                flush_interval: Duration::from_millis(20),
                ..Default::default()
            },
        ));

        persistence.enqueue_output("t1", "first-".to_owned(), 6, "inst-1", None, None);
        assert!(persistence.flush_thread("t1").is_err());

        // Newer output arrives after the failed flush.
        persistence.enqueue_output("t1", "second".to_owned(), 12, "inst-1", None, None);

        // Background worker drains retry first, then pending.
        let worker = persistence.spawn_flush_worker();
        let deadline = Instant::now() + Duration::from_secs(2);
        while store.append_count.load(Ordering::SeqCst) < 2 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        worker.stop();

        let appends = store.appends.lock().unwrap();
        assert_eq!(appends.len(), 2);
        assert_eq!(appends[0]["data"], json!("first-"));
        assert_eq!(appends[1]["data"], json!("second"));
    }

    #[test]
    fn flush_worker_repeated_immediate_stop_never_deadlocks() {
        let flush_interval = Duration::from_secs(60);
        let store = Arc::new(RecordingStore::new());
        let persistence = Arc::new(TerminalScrollbackPersistence::new(
            store,
            TerminalScrollbackOptions {
                flush_interval,
                ..Default::default()
            },
        ));
        let started = Instant::now();
        for _ in 0..50 {
            let worker = persistence.spawn_flush_worker();
            worker.stop();
        }
        // A stop that missed its wakeup would wait out the interval.
        assert!(started.elapsed() < flush_interval);
    }

    #[test]
    fn metadata_maps_are_pruned_on_clear_exit_and_remove() {
        let store = Arc::new(RecordingStore::new());
        let persistence = TerminalScrollbackPersistence::with_defaults(Arc::clone(&store));

        persistence.enqueue_output(
            "t-exit",
            "hello".to_owned(),
            5,
            "inst-1",
            None,
            Some(make_commit("exec-exit", "stream-1")),
        );
        persistence.enqueue_output(
            "t-keep",
            "world".to_owned(),
            5,
            "inst-2",
            None,
            Some(make_commit("exec-keep", "stream-2")),
        );
        persistence.flush_all();

        assert_eq!(persistence.persisted_through("t-exit"), Some(5));
        assert!(persistence.last_commit_ack("t-exit").is_some());
        assert!(
            persistence
                .lock_state()
                .latest_stream_generations
                .contains_key("exec-exit")
        );

        // ThreadExited flushes and prunes metadata for t-exit while keeping t-keep intact.
        persistence
            .handle_event(ScrollbackEvent::ThreadExited {
                thread_id: "t-exit".to_owned(),
            })
            .expect("ThreadExited");
        {
            let state = persistence.lock_state();
            assert!(!state.persisted_through.contains_key("t-exit"));
            assert!(!state.last_commit_acks.contains_key("t-exit"));
            assert!(!state.latest_stream_generations.contains_key("exec-exit"));
            assert!(!state.clear_epochs.contains_key("t-exit"));
            assert!(!state.pending_boundaries.contains_key("t-exit"));
            assert!(state.persisted_through.contains_key("t-keep"));
            assert!(state.last_commit_acks.contains_key("t-keep"));
            assert!(state.latest_stream_generations.contains_key("exec-keep"));
        }

        // clear_thread prunes metadata including clear_epochs once clear succeeds.
        assert!(persistence.clear_thread("t-keep").expect("clear_thread"));
        {
            let state = persistence.lock_state();
            assert!(!state.persisted_through.contains_key("t-keep"));
            assert!(!state.last_commit_acks.contains_key("t-keep"));
            assert!(!state.latest_stream_generations.contains_key("exec-keep"));
            assert!(!state.clear_epochs.contains_key("t-keep"));
        }

        // remove_thread prunes pending output and metadata without touching the store.
        persistence.enqueue_output(
            "t-del",
            "abc".to_owned(),
            3,
            "inst-3",
            None,
            Some(make_commit("exec-del", "stream-3")),
        );
        persistence.remove_thread("t-del");
        {
            let state = persistence.lock_state();
            assert!(!state.pending.contains_key("t-del"));
            assert!(!state.latest_stream_generations.contains_key("exec-del"));
            assert!(!state.persisted_through.contains_key("t-del"));
            assert!(!state.last_commit_acks.contains_key("t-del"));
            assert!(!state.clear_epochs.contains_key("t-del"));
        }
    }

    #[test]
    fn burst_flush_above_threshold_trims_memory_and_commits() {
        let store = Arc::new(RecordingStore::new());
        let persistence = TerminalScrollbackPersistence::with_defaults(Arc::clone(&store));

        // 300 KiB > BURST_FLUSH_TRIM_BYTES (256 KiB), within retention (200k? Wait: 300k chars > 200k,
        // so use 190k 2-byte UTF-8 chars or 150k 3-byte chars -> ~450 KiB UTF-8 bytes & <= 150k UTF-16 units).
        let burst = "€".repeat(150_000); // 450,000 UTF-8 bytes, 150,000 UTF-16 units
        persistence.enqueue_output("t-burst", burst, 150_000, "inst-burst", None, None);
        let outcome = persistence.flush_thread("t-burst").expect("burst flush");
        assert!(matches!(
            outcome,
            FlushOutcome::Committed {
                output_length: 150_000,
                ..
            }
        ));
        assert_eq!(persistence.pending_bytes(), 0);
    }

    fn make_commit(exec_id: &str, stream_id: &str) -> StreamCommitRef {
        StreamCommitRef {
            execution_generation_id: exec_id.to_owned(),
            stream_generation_id: stream_id.to_owned(),
            scope_key: "scope".to_owned(),
            root_id: "root".to_owned(),
            high_water_byte: 5,
            committed_at: None,
            cursor: Some(5),
            seq: Some(1),
        }
    }

    struct BlockingStore {
        started_tx: Mutex<Option<std::sync::mpsc::Sender<()>>>,
        release_rx: Mutex<Option<std::sync::mpsc::Receiver<Result<bool, String>>>>,
        appends: Mutex<Vec<Value>>,
        operations: Mutex<Vec<&'static str>>,
    }

    impl BlockingStore {
        fn new() -> (
            Self,
            std::sync::mpsc::Receiver<()>,
            std::sync::mpsc::Sender<Result<bool, String>>,
        ) {
            let (started_tx, started_rx) = std::sync::mpsc::channel();
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            (
                Self {
                    started_tx: Mutex::new(Some(started_tx)),
                    release_rx: Mutex::new(Some(release_rx)),
                    appends: Mutex::new(Vec::new()),
                    operations: Mutex::new(Vec::new()),
                },
                started_rx,
                release_tx,
            )
        }
    }

    impl ScrollbackStore for BlockingStore {
        fn append_output_v2(&self, params: &Value) -> Result<bool, String> {
            if let Some(tx) = self
                .started_tx
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .take()
            {
                let _ = tx.send(());
            }
            let rx = self
                .release_rx
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .take();
            let outcome = match rx {
                Some(rx) => rx.recv().unwrap_or(Ok(true)),
                None => Ok(true),
            };
            if matches!(outcome, Ok(true)) {
                self.operations.lock().unwrap().push("append");
                self.appends
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push(params.clone());
            }
            outcome
        }

        fn clear_scrollback_v2(&self, _thread_id: &str) -> Result<bool, String> {
            self.operations.lock().unwrap().push("clear");
            Ok(true)
        }

        fn mark_generation(&self, _thread_id: &str, _boundary: &Value) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn clear_waits_for_an_in_flight_append_before_resetting_the_store() {
        let (store, started_rx, release_tx) = BlockingStore::new();
        let store = Arc::new(store);
        let persistence = Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::clone(
            &store,
        )));
        persistence.enqueue_output("t", "old".to_owned(), 3, "inst", None, None);
        let flushing = Arc::clone(&persistence);
        let flush = thread::spawn(move || flushing.flush_thread("t"));
        started_rx.recv().unwrap();

        let clearing = Arc::clone(&persistence);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let clear = thread::spawn(move || done_tx.send(clearing.clear_thread("t")).unwrap());
        let deadline = Instant::now() + Duration::from_secs(2);
        while !persistence.lock_state().pending_clears.contains("t") {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(1));
        }
        assert!(done_rx.recv_timeout(Duration::from_millis(30)).is_err());
        release_tx.send(Ok(true)).unwrap();
        flush.join().unwrap().unwrap();
        assert!(
            done_rx
                .recv_timeout(Duration::from_secs(2))
                .unwrap()
                .unwrap()
        );
        clear.join().unwrap();
        assert_eq!(*store.operations.lock().unwrap(), ["append", "clear"]);
    }

    #[test]
    fn drain_waits_for_an_in_flight_append() {
        let (store, started_rx, release_tx) = BlockingStore::new();
        let persistence = Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::new(
            store,
        )));
        persistence.enqueue_output("t", "output".to_owned(), 6, "inst", None, None);
        let flushing = Arc::clone(&persistence);
        let flush = thread::spawn(move || flushing.flush_thread("t"));
        started_rx.recv().unwrap();

        let draining = Arc::clone(&persistence);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let drain = thread::spawn(move || done_tx.send(draining.drain(None)).unwrap());
        assert!(done_rx.recv_timeout(Duration::from_millis(30)).is_err());
        release_tx.send(Ok(true)).unwrap();
        flush.join().unwrap().unwrap();
        done_rx
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .unwrap();
        drain.join().unwrap();
    }

    #[test]
    fn remove_thread_during_in_flight_flush_does_not_resurrect_metadata_or_retry() {
        for store_result in [Ok(true), Err("transient sqlite busy".to_owned())] {
            let (store, started_rx, release_tx) = BlockingStore::new();
            let store = Arc::new(store);
            let persistence = Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::clone(
                &store,
            )));

            persistence.enqueue_output(
                "t-rm-inflight",
                "hello".to_owned(),
                5,
                "inst-1",
                None,
                Some(make_commit("exec-rm-if", "stream-1")),
            );

            let p_bg = Arc::clone(&persistence);
            let handle = thread::spawn(move || p_bg.flush_thread("t-rm-inflight"));
            started_rx.recv().expect("flush started");

            persistence.remove_thread("t-rm-inflight");
            release_tx.send(store_result).expect("release flush");

            let flush_res = handle.join().expect("join");
            assert!(
                matches!(flush_res, Ok(FlushOutcome::NothingPending)),
                "stale flush after remove_thread must be discarded, got {flush_res:?}"
            );
            let state = persistence.lock_state();
            assert!(!state.persisted_through.contains_key("t-rm-inflight"));
            assert!(!state.last_commit_acks.contains_key("t-rm-inflight"));
            assert!(!state.latest_stream_generations.contains_key("exec-rm-if"));
            assert!(!state.retrying.contains_key("t-rm-inflight"));
            assert!(!state.pending.contains_key("t-rm-inflight"));
            assert!(!state.clear_epochs.contains_key("t-rm-inflight"));
            assert_eq!(state.pending_bytes, 0);
        }
    }

    #[test]
    fn thread_exited_during_in_flight_flush_prunes_metadata_when_flush_completes() {
        let (store, started_rx, release_tx) = BlockingStore::new();
        let store = Arc::new(store);
        let persistence = Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::clone(
            &store,
        )));

        persistence.enqueue_output(
            "t-exit-inflight",
            "hello".to_owned(),
            5,
            "inst-1",
            None,
            Some(make_commit("exec-exit-if", "stream-1")),
        );

        let p_bg = Arc::clone(&persistence);
        let handle = thread::spawn(move || p_bg.flush_thread("t-exit-inflight"));
        started_rx.recv().expect("flush started");

        // Enqueue a second chunk while the first is in flight, then emit ThreadExited.
        persistence.enqueue_output(
            "t-exit-inflight",
            " world".to_owned(),
            11,
            "inst-1",
            None,
            Some(make_commit("exec-exit-if", "stream-1")),
        );
        persistence
            .handle_event(ScrollbackEvent::ThreadExited {
                thread_id: "t-exit-inflight".to_owned(),
            })
            .expect("ThreadExited while in flight");
        assert!(
            persistence
                .lock_state()
                .exited_threads
                .contains("t-exit-inflight")
        );

        release_tx.send(Ok(true)).expect("release flush");
        let flush_res = handle.join().expect("join");
        assert!(flush_res.is_ok(), "flush failed: {flush_res:?}");

        assert_eq!(store.appends.lock().unwrap().len(), 2);
        let state = persistence.lock_state();
        assert!(!state.persisted_through.contains_key("t-exit-inflight"));
        assert!(!state.last_commit_acks.contains_key("t-exit-inflight"));
        assert!(!state.latest_stream_generations.contains_key("exec-exit-if"));
        assert!(!state.clear_epochs.contains_key("t-exit-inflight"));
        assert!(!state.pending_boundaries.contains_key("t-exit-inflight"));
        assert!(!state.exited_threads.contains("t-exit-inflight"));
        assert!(!state.pending.contains_key("t-exit-inflight"));
        assert!(!state.retrying.contains_key("t-exit-inflight"));
    }
}
