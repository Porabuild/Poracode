//! Bounded, post-disconnect output retained for a surviving execution.
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

const EXECUTION_LIMIT: usize = 4 * 1024 * 1024;
const ROOT_LIMIT: usize = 64 * 1024 * 1024;

#[derive(Default)]
pub(super) struct RetentionBudget {
    claimed: usize,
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
            state.retained = Some(
                self.budget
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .claim(from),
            );
            state.orphaned = true;
        }
        self.cursor.store(to, Ordering::Release);
        Ok(from)
    }
}

impl RetentionBudget {
    pub(super) fn claim(&mut self, disconnect_byte: u64) -> RetainedOutput {
        let capacity = EXECUTION_LIMIT.min(ROOT_LIMIT - self.claimed);
        self.claimed += capacity;
        RetainedOutput {
            capacity,
            disconnect_byte,
            from: disconnect_byte,
            to: disconnect_byte,
            bytes: VecDeque::with_capacity(capacity),
        }
    }

    pub(super) fn release(&mut self, output: &RetainedOutput) {
        self.claimed -= output.capacity;
    }
}

pub(super) struct RetainedOutput {
    capacity: usize,
    pub(super) disconnect_byte: u64,
    pub(super) from: u64,
    pub(super) to: u64,
    bytes: VecDeque<u8>,
}

impl RetainedOutput {
    pub(super) fn append(&mut self, from: u64, bytes: &[u8]) -> Result<(), ()> {
        if from != self.to {
            return Err(());
        }
        let to = self.to.checked_add(bytes.len() as u64).ok_or(())?;
        if bytes.len() >= self.capacity {
            self.bytes.clear();
            self.bytes.extend(&bytes[bytes.len() - self.capacity..]);
        } else {
            let overflow = (self.bytes.len() + bytes.len()).saturating_sub(self.capacity);
            self.bytes.drain(..overflow);
            self.bytes.extend(bytes);
        }
        self.to = to;
        self.from = to - self.bytes.len() as u64;
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn into_bytes(self) -> Vec<u8> {
        self.bytes.into()
    }

    pub(super) fn take_chunk(&mut self, limit: usize) -> (u64, Vec<u8>) {
        let from = self.from;
        let bytes: Vec<_> = self.bytes.drain(..limit.min(self.bytes.len())).collect();
        self.from += bytes.len() as u64;
        (from, bytes)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn overflow_keeps_the_contiguous_tail_after_disconnect() {
        let mut budget = RetentionBudget::default();
        let mut output = budget.claim(27);
        output.append(27, &vec![b'a'; EXECUTION_LIMIT - 1]).unwrap();
        output
            .append(27 + EXECUTION_LIMIT as u64 - 1, b"xyz")
            .unwrap();
        assert_eq!(output.disconnect_byte, 27);
        assert_eq!(output.from, 29);
        assert_eq!(output.to, 29 + EXECUTION_LIMIT as u64);
        let bytes = output.into_bytes();
        assert_eq!(bytes.len(), EXECUTION_LIMIT);
        assert_eq!(&bytes[bytes.len() - 3..], b"xyz");
    }

    #[test]
    fn claims_are_first_come_and_released_without_restricting_admission() {
        let mut budget = RetentionBudget::default();
        let outputs: Vec<_> = (0..ROOT_LIMIT / EXECUTION_LIMIT)
            .map(|_| budget.claim(100))
            .collect();
        let mut no_room = budget.claim(200);
        no_room.append(200, b"discarded").unwrap();
        assert_eq!((no_room.from, no_room.to), (209, 209));
        assert!(no_room.into_bytes().is_empty());
        budget.release(&outputs[0]);
        let mut replacement = budget.claim(300);
        replacement.append(300, b"kept").unwrap();
        assert_eq!((replacement.from, replacement.to), (300, 304));
        assert_eq!(replacement.into_bytes(), b"kept");
    }

    #[test]
    fn gaps_and_overlaps_are_not_silently_reported_as_contiguous() {
        let mut budget = RetentionBudget::default();
        let mut output = budget.claim(10);
        assert!(output.append(11, b"gap").is_err());
        output.append(10, b"ok").unwrap();
        assert!(output.append(10, b"overlap").is_err());
        assert_eq!((output.from, output.to), (10, 12));
    }

    #[test]
    fn fenced_output_snapshots_the_cursor_before_new_bytes() {
        let tracking = OutputTracking {
            active: Arc::new(AtomicU64::new(1)),
            owner: Arc::new(AtomicU64::new(1)),
            cursor: Arc::new(AtomicU64::new(0)),
            state: Arc::new(Mutex::new(RetentionState::default())),
            budget: Arc::new(Mutex::new(RetentionBudget::default())),
            fence: Arc::new(Mutex::new(())),
        };
        assert_eq!(tracking.advance(3), Ok(0));
        {
            let _fence = tracking.fence.lock().unwrap();
            tracking.active.store(0, Ordering::Release);
        }
        assert_eq!(tracking.advance(4), Ok(3));
        let mut state = tracking.state.lock().unwrap();
        let output = state.retained.as_mut().unwrap();
        assert_eq!((output.disconnect_byte, output.from, output.to), (3, 3, 3));
        output.append(3, b"tail").unwrap();
        assert_eq!((output.from, output.to), (3, 7));
    }
}
