//! Contiguous output retained per execution until the host acknowledges it.
//!
//! v4 model: retention begins at byte zero of every execution and never
//! evicts. The host releases retained bytes exclusively through monotone
//! output acknowledgements, so replay after re-adoption is exact by
//! construction. When a retained buffer reaches its budget, ConPTY reads
//! suspend and the child blocks on its kernel pipe buffer: an honest,
//! visible backpressure state rather than silent loss.
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

pub(super) const EXECUTION_LIMIT: usize = 4 * 1024 * 1024;
pub(super) const ROOT_LIMIT: usize = 64 * 1024 * 1024;

#[derive(Default)]
pub(super) struct RetentionBudget {
    retained_total: usize,
}

#[derive(Default)]
pub(super) struct RetentionState {
    pub(super) orphaned: bool,
    pub(super) retained: Option<RetainedOutput>,
}

pub(super) struct OutputTracking {
    pub(super) active: Arc<AtomicU64>,
    pub(super) owner: Arc<AtomicU64>,
    pub(super) cursor: Arc<AtomicU64>,
    pub(super) state: Arc<Mutex<RetentionState>>,
    pub(super) budget: Arc<Mutex<RetentionBudget>>,
    pub(super) fence: Arc<Mutex<()>>,
}

impl OutputTracking {
    /// Assigns the byte position of the next read and records orphanhood.
    /// Retention itself is append-side in the controller; this only advances
    /// the stream cursor and snapshots the disconnect byte.
    pub(super) fn advance(&self, len: usize) -> Result<u64, ()> {
        let _fence = self.fence.lock().unwrap_or_else(|e| e.into_inner());
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let from = self.cursor.load(Ordering::Acquire);
        let to = from
            .checked_add(len as u64)
            .filter(|to| *to <= crate::protocol::MAX_SAFE_INTEGER)
            .ok_or(())?;
        if self.active.load(Ordering::Acquire) != self.owner.load(Ordering::Acquire)
            && !state.orphaned
        {
            state.orphaned = true;
            if let Some(retained) = state.retained.as_mut() {
                retained.disconnect_byte = from;
            }
        }
        self.cursor.store(to, Ordering::Release);
        Ok(from)
    }

    /// Read gate: the output thread suspends while this execution or the
    /// executor-wide budget holds a full unacknowledged buffer. The check is
    /// conservative: overshoot is bounded by in-flight reads and never loses
    /// bytes, while a full buffer stops further growth until the host
    /// acknowledges.
    pub(super) fn suspended(&self) -> bool {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let Some(retained) = state.retained.as_ref() else {
            return false;
        };
        if retained.bytes.len() >= EXECUTION_LIMIT {
            return true;
        }
        drop(state);
        let budget = self.budget.lock().unwrap_or_else(|e| e.into_inner());
        budget.retained_total >= ROOT_LIMIT
    }
}

pub(super) struct RetainedOutput {
    pub(super) disconnect_byte: u64,
    pub(super) from: u64,
    pub(super) to: u64,
    pub(super) acknowledged: u64,
    bytes: VecDeque<u8>,
}

impl RetainedOutput {
    /// A fresh execution retains from byte zero.
    pub(super) fn new() -> Self {
        RetainedOutput {
            disconnect_byte: 0,
            from: 0,
            to: 0,
            acknowledged: 0,
            bytes: VecDeque::new(),
        }
    }

    /// Contiguous append at the stream end. Never evicts: continuity is
    /// absolute because bytes survive until the host acknowledges them.
    pub(super) fn append(
        &mut self,
        from: u64,
        bytes: &[u8],
        budget: &mut RetentionBudget,
    ) -> Result<(), ()> {
        if from != self.to {
            return Err(());
        }
        let to = self.to.checked_add(bytes.len() as u64).ok_or(())?;
        self.bytes.extend(bytes);
        budget.retained_total = budget.retained_total.saturating_add(bytes.len());
        self.to = to;
        Ok(())
    }

    /// Monotone host acknowledgement: drains every retained byte below the
    /// high-water. A regression or repeat is a no-op, never an error: acks
    /// are loss-tolerant control flow and duplicates are expected.
    pub(super) fn acknowledge(&mut self, high_water: u64, budget: &mut RetentionBudget) {
        if high_water <= self.acknowledged {
            return;
        }
        self.acknowledged = high_water;
        if high_water <= self.from {
            return;
        }
        let drain = (high_water.min(self.to) - self.from) as usize;
        let drained = drain.min(self.bytes.len());
        self.bytes.drain(..drained);
        budget.retained_total = budget.retained_total.saturating_sub(drained);
        self.from += drained as u64;
    }

    /// Release spare storage once the execution has exited and cannot append again.
    pub(super) fn compact(&mut self) {
        self.bytes.shrink_to_fit();
    }

    /// Non-destructive contiguous copy for replay. Bytes stay retained until
    /// the host acknowledges them; replaying never releases anything.
    pub(super) fn copy_chunk(&self, from: u64, limit: usize) -> (u64, Vec<u8>) {
        if from < self.from || from >= self.to {
            return (from.max(self.from).min(self.to), Vec::new());
        }
        let offset = (from - self.from) as usize;
        let end = (offset + limit).min(self.bytes.len());
        (from, self.bytes.range(offset..end).copied().collect())
    }

    pub(super) fn len(&self) -> usize {
        self.bytes.len()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn acknowledgement_drains_exactly_the_committed_prefix() {
        let mut budget = RetentionBudget::default();
        let mut output = RetainedOutput::new();
        output.append(0, b"hello world", &mut budget).unwrap();
        output.acknowledge(5, &mut budget);
        assert_eq!((output.from, output.to, output.acknowledged), (5, 11, 5));
        assert_eq!(budget.retained_total, 6);
        let (_, bytes) = output.copy_chunk(5, 64);
        assert_eq!(bytes, b" world");
    }

    #[test]
    fn replay_is_non_destructive_and_contiguous() {
        let mut budget = RetentionBudget::default();
        let mut output = RetainedOutput::new();
        output.append(0, b"abcdef", &mut budget).unwrap();
        let (from, first) = output.copy_chunk(2, 3);
        assert_eq!((from, first.as_slice()), (2, b"cde".as_slice()));
        let (from, second) = output.copy_chunk(2, 3);
        assert_eq!((from, second.as_slice()), (2, b"cde".as_slice()));
        assert_eq!(output.len(), 6);
    }

    #[test]
    fn acknowledgement_is_monotone_and_idempotent() {
        let mut budget = RetentionBudget::default();
        let mut output = RetainedOutput::new();
        output.append(0, b"abcdef", &mut budget).unwrap();
        output.acknowledge(4, &mut budget);
        output.acknowledge(4, &mut budget);
        output.acknowledge(2, &mut budget);
        assert_eq!((output.from, output.acknowledged), (4, 4));
        assert_eq!(output.len(), 2);
    }

    #[test]
    fn gaps_and_overlaps_are_rejected() {
        let mut budget = RetentionBudget::default();
        let mut output = RetainedOutput::new();
        output.append(0, b"ok", &mut budget).unwrap();
        assert!(output.append(3, b"gap", &mut budget).is_err());
        assert!(output.append(1, b"overlap", &mut budget).is_err());
    }

    #[test]
    fn suspension_engages_at_the_execution_limit() {
        let mut output = RetainedOutput::new();
        let mut budget = RetentionBudget::default();
        let big = vec![0u8; EXECUTION_LIMIT];
        output.append(0, &big, &mut budget).unwrap();
        let state = Arc::new(Mutex::new(RetentionState {
            orphaned: false,
            retained: Some(output),
        }));
        let tracking = OutputTracking {
            active: Arc::new(AtomicU64::new(1)),
            owner: Arc::new(AtomicU64::new(1)),
            cursor: Arc::new(AtomicU64::new(0)),
            state: state.clone(),
            budget: Arc::new(Mutex::new(RetentionBudget::default())),
            fence: Arc::new(Mutex::new(())),
        };
        // The tracking budget is a separate instance here; the execution
        // limit alone must engage suspension.
        assert!(tracking.suspended());
    }

    #[test]
    fn acknowledgement_past_the_end_clamps_to_the_stream_end() {
        let mut budget = RetentionBudget::default();
        let mut output = RetainedOutput::new();
        output.append(0, b"abc", &mut budget).unwrap();
        output.acknowledge(100, &mut budget);
        assert_eq!((output.from, output.to), (3, 3));
        assert_eq!(output.len(), 0);
        assert_eq!(budget.retained_total, 0);
    }

    #[test]
    fn final_compaction_releases_capacity_without_changing_replay() {
        let mut budget = RetentionBudget::default();
        let mut output = RetainedOutput::new();
        let mut bytes = vec![b'x'; EXECUTION_LIMIT];
        bytes.extend_from_slice(b"retained tail");
        output.append(0, &bytes, &mut budget).unwrap();
        let capacity = output.bytes.capacity();
        let prefix = EXECUTION_LIMIT as u64;
        output.acknowledge(prefix, &mut budget);
        assert_eq!(output.bytes.capacity(), capacity);
        output.compact();
        assert!(output.bytes.capacity() < capacity / 4);
        assert_eq!(
            output.copy_chunk(prefix, 64),
            (prefix, b"retained tail".to_vec())
        );
        assert_eq!(budget.retained_total, b"retained tail".len());
        output
            .append(bytes.len() as u64, b"!", &mut budget)
            .unwrap();
        assert_eq!(
            output.copy_chunk(prefix, 64),
            (prefix, b"retained tail!".to_vec())
        );
    }
}
