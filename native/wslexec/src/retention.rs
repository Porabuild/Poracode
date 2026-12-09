//! Output retention and acknowledgement-driven release for protocol v2.
//!
//! Continuity requires that the daemon keeps every byte the host has not
//! durably acknowledged, from the first byte of an execution onward, without
//! ever overwriting. Retention is therefore split in two:
//!
//! - [`RetainedOutput`] holds the contiguous byte window `[from, to)` and the
//!   highest acknowledged absolute position. `acknowledge` releases only the
//!   acknowledged prefix; nothing is ever dropped for capacity.
//! - [`RetentionGate`] is the daemon-wide admission gate. A pty reader reserves
//!   capacity before reading/appending; when the per-execution cap (4 MiB) or
//!   the per-daemon cap (64 MiB) is exhausted it blocks, which suspends the
//!   pty read, fills the kernel pty buffer, and blocks the child exactly like
//!   a slow terminal. Acknowledgements release gate capacity and wake readers.
//!
//! The gate is deliberately not merged with storage: output appends must be
//! ordered with re-adoption replay under the daemon routing lock, while a
//! blocked reader must not hold that lock (acknowledgements would deadlock).
//! Reserve on the gate first, then append under the routing lock.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Condvar, Mutex, MutexGuard};

/// Per-execution unacknowledged output cap.
pub const EXECUTION_RETENTION_LIMIT: usize = 4 * 1024 * 1024;
/// Per-daemon unacknowledged output cap across every execution.
pub const DAEMON_RETENTION_LIMIT: usize = 64 * 1024 * 1024;
/// Replay frame chunk size. Live pty reads are smaller; chunking bounds the
/// base64 line size of a full ring replay.
pub const REPLAY_CHUNK_BYTES: usize = 64 * 1024;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

#[derive(Debug, Default)]
struct GateState {
    total: usize,
    per_execution: HashMap<String, usize>,
    draining: HashSet<String>,
    closed_executions: HashSet<String>,
    closed: bool,
}

/// Admission gate for unacknowledged retained output.
#[derive(Debug)]
pub struct RetentionGate {
    state: Mutex<GateState>,
    ready: Condvar,
}

impl RetentionGate {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(GateState::default()),
            ready: Condvar::new(),
        }
    }

    /// Reserve `bytes` of retention capacity for one execution, blocking while
    /// either cap would be exceeded. Returns false once the gate is closed
    /// (daemon shutdown); the caller must then stop reading its pty.
    pub fn reserve(&self, execution_id: &str, bytes: usize) -> bool {
        let mut state = lock(&self.state);
        loop {
            if state.closed || state.closed_executions.contains(execution_id) {
                return false;
            }
            let held = state.per_execution.get(execution_id).copied().unwrap_or(0);
            // A retiring execution is draining the final kernel-buffer tail.
            // Custody proof must not depend on a host acknowledgement, so this
            // bounded tail bypasses the caps; it is the pty's own buffer, not
            // unbounded output.
            if state.draining.contains(execution_id)
                || (held.saturating_add(bytes) <= EXECUTION_RETENTION_LIMIT
                    && state.total.saturating_add(bytes) <= DAEMON_RETENTION_LIMIT)
            {
                state
                    .per_execution
                    .insert(execution_id.to_string(), held + bytes);
                state.total = state.total.saturating_add(bytes);
                return true;
            }
            state = match self.ready.wait(state) {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
        }
    }

    /// Admit the bounded final pty drain for a retiring execution even when
    /// its ring is full, so retirement never deadlocks on acknowledgement.
    pub fn begin_draining(&self, execution_id: &str) {
        let mut state = lock(&self.state);
        state.draining.insert(execution_id.to_string());
        drop(state);
        self.ready.notify_all();
    }

    /// Mark an execution terminal for pty readers. A reader blocked on the
    /// retention gate wakes and stops instead of resuming into a removed
    /// execution. Retained bytes stay accounted until their acknowledgement.
    pub fn close_execution(&self, execution_id: &str) {
        let mut state = lock(&self.state);
        state.closed_executions.insert(execution_id.to_string());
        drop(state);
        self.ready.notify_all();
    }

    /// Forget a released execution's bookkeeping (it must already hold no
    /// capacity).
    pub fn forget(&self, execution_id: &str) {
        let mut state = lock(&self.state);
        state.draining.remove(execution_id);
        state.closed_executions.remove(execution_id);
        if state.per_execution.get(execution_id).copied().unwrap_or(0) == 0 {
            state.per_execution.remove(execution_id);
        }
    }

    /// Release `bytes` of previously reserved capacity (acknowledged prefix or
    /// discarded reservation).
    pub fn release(&self, execution_id: &str, bytes: usize) {
        if bytes == 0 {
            return;
        }
        let mut state = lock(&self.state);
        if let Some(held) = state.per_execution.get_mut(execution_id) {
            *held = held.saturating_sub(bytes);
            if *held == 0 {
                state.per_execution.remove(execution_id);
            }
        }
        state.total = state.total.saturating_sub(bytes);
        drop(state);
        self.ready.notify_all();
    }

    /// Unblock every waiter; new reservations fail.
    pub fn close(&self) {
        let mut state = lock(&self.state);
        state.closed = true;
        drop(state);
        self.ready.notify_all();
    }
}

impl Default for RetentionGate {
    fn default() -> Self {
        Self::new()
    }
}

/// The contiguous retained output window for one execution.
#[derive(Debug)]
pub struct RetainedOutput {
    /// Absolute position of the first byte still retained.
    from: u64,
    /// Absolute position one past the last byte ever appended.
    to: u64,
    /// Highest absolute position the host reported as durably committed.
    acknowledged: u64,
    bytes: VecDeque<u8>,
}

impl Default for RetainedOutput {
    fn default() -> Self {
        Self::new()
    }
}

impl RetainedOutput {
    pub fn new() -> Self {
        Self {
            from: 0,
            to: 0,
            acknowledged: 0,
            bytes: VecDeque::new(),
        }
    }

    pub fn range(&self) -> (u64, u64) {
        (self.from, self.to)
    }

    pub fn len(&self) -> usize {
        self.bytes.len()
    }

    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    /// Append one pty chunk, assigning it its absolute byte positions.
    pub fn append(&mut self, data: &[u8]) -> (u64, u64) {
        let from = self.to;
        self.bytes.extend(data.iter().copied());
        self.to = self.to.saturating_add(data.len() as u64);
        (from, self.to)
    }

    /// Release the acknowledged prefix up to `high_water` (clamped to `to`).
    /// Returns the number of bytes physically released so the gate can return
    /// the same capacity.
    pub fn acknowledge(&mut self, high_water: u64) -> usize {
        let target = high_water.min(self.to);
        if target <= self.from {
            return 0;
        }
        let release = usize::try_from(target - self.from).unwrap_or(usize::MAX);
        let release = release.min(self.bytes.len());
        self.bytes.drain(..release);
        self.from = self.from.saturating_add(release as u64);
        self.acknowledged = self.acknowledged.max(target);
        release
    }

    /// Chunked, position-bearing iteration over `[position, to)`.
    pub fn chunks_from(&self, position: u64) -> Vec<(u64, u64, Vec<u8>)> {
        let start = position.clamp(self.from, self.to);
        if start >= self.to {
            return Vec::new();
        }
        let mut chunks = Vec::new();
        let mut cursor = start;
        let mut skip = usize::try_from(start - self.from).unwrap_or(usize::MAX);
        let (first, second) = self.bytes.as_slices();
        for slice in [first, second] {
            let mut slice = slice;
            if skip >= slice.len() {
                skip -= slice.len();
                continue;
            }
            slice = slice.get(skip..).unwrap_or(&[]);
            skip = 0;
            for chunk in slice.chunks(REPLAY_CHUNK_BYTES) {
                let from = cursor;
                let to = from.saturating_add(chunk.len() as u64);
                chunks.push((from, to, chunk.to_vec()));
                cursor = to;
            }
        }
        chunks
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_and_acknowledge_release_only_the_prefix() {
        let mut output = RetainedOutput::new();
        assert_eq!(output.append(b"hello"), (0, 5));
        assert_eq!(output.append(b" world"), (5, 11));
        assert_eq!(output.range(), (0, 11));
        assert_eq!(output.acknowledge(5), 5);
        assert_eq!(output.range(), (5, 11));
        // Duplicate/lower acknowledgements are inert.
        assert_eq!(output.acknowledge(3), 0);
        assert_eq!(output.acknowledge(100), 6);
        assert_eq!(output.range(), (11, 11));
        assert!(output.is_empty());
    }

    #[test]
    fn chunks_from_reports_absolute_positions_and_respects_seams() {
        let mut output = RetainedOutput::new();
        output.append(b"0123456789");
        output.acknowledge(2);
        let chunks = output.chunks_from(4);
        let bytes: Vec<u8> = chunks
            .iter()
            .flat_map(|(_, _, chunk)| chunk.iter().copied())
            .collect();
        assert_eq!(bytes, b"456789");
        assert_eq!(
            chunks.first().map(|(from, to, _)| (*from, *to)),
            Some((4, 10))
        );
    }

    #[test]
    fn gate_blocks_at_the_per_execution_cap_and_resumes_on_release() {
        let gate = RetentionGate::new();
        assert!(gate.reserve("a", EXECUTION_RETENTION_LIMIT));
        let blocked = std::thread::scope(|scope| {
            let handle = scope.spawn(|| gate.reserve("a", 1));
            std::thread::sleep(std::time::Duration::from_millis(30));
            gate.release("a", 1);
            handle.join()
        });
        assert!(matches!(blocked, Ok(true)));
    }

    #[test]
    fn gate_enforces_the_daemon_cap() {
        let gate = RetentionGate::new();
        let per = DAEMON_RETENTION_LIMIT / 16;
        for index in 0..16 {
            assert!(gate.reserve(&format!("e{index}"), per));
        }
        let blocked = std::thread::scope(|scope| {
            let handle = scope.spawn(|| gate.reserve("overflow", 1));
            std::thread::sleep(std::time::Duration::from_millis(30));
            gate.release("e0", per);
            handle.join()
        });
        assert!(matches!(blocked, Ok(true)));
    }
}
