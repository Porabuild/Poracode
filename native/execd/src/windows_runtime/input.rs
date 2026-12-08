//! Each execution's budget covers controller-queued, pending, and in-flight pipe writes.
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, mpsc};

pub(super) const MAX_INPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_INPUT_CHUNKS: usize = 4096;

#[derive(Default)]
struct Counts {
    bytes: usize,
    chunks: usize,
}

#[derive(Clone, Default)]
pub(super) struct InputBudget(Arc<Mutex<Counts>>);

impl InputBudget {
    pub(super) fn reserve(&self, bytes: usize) -> Option<InputPermit> {
        let mut counts = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if bytes > MAX_INPUT_BYTES - counts.bytes || counts.chunks == MAX_INPUT_CHUNKS {
            return None;
        }
        counts.bytes += bytes;
        counts.chunks += 1;
        Some(InputPermit {
            budget: self.clone(),
            bytes,
        })
    }
}

pub(super) struct InputPermit {
    budget: InputBudget,
    bytes: usize,
}

impl Drop for InputPermit {
    fn drop(&mut self) {
        let mut counts = self
            .budget
            .0
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        counts.bytes -= self.bytes;
        counts.chunks -= 1;
    }
}

pub(super) struct InputChunk {
    pub(super) bytes: Vec<u8>,
    pub(super) _permit: InputPermit,
    pub(super) connection: u64,
}

#[derive(Default)]
pub(super) struct PendingInput(VecDeque<InputChunk>);

impl PendingInput {
    pub(super) fn push(&mut self, bytes: Vec<u8>, permit: InputPermit, connection: u64) {
        self.0.push_back(InputChunk {
            bytes,
            _permit: permit,
            connection,
        });
    }

    pub(super) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn clear(&mut self) {
        self.0.clear();
    }

    pub(super) fn drain_to(&mut self, tx: &mpsc::SyncSender<InputChunk>) -> Result<(), ()> {
        while let Some(chunk) = self.0.pop_front() {
            match tx.try_send(chunk) {
                Ok(()) => (),
                Err(mpsc::TrySendError::Full(chunk)) => {
                    self.0.push_front(chunk);
                    break;
                }
                Err(mpsc::TrySendError::Disconnected(_)) => return Err(()),
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn full_writer_queue_preserves_order_and_budget_until_consumed() {
        let budget = InputBudget::default();
        let mut pending = PendingInput::default();
        let (tx, rx) = mpsc::sync_channel(1);
        for value in [1, 2, 3] {
            pending.push(vec![value], budget.reserve(1).unwrap(), 1);
        }
        pending.drain_to(&tx).unwrap();
        assert_eq!(budget.0.lock().unwrap().bytes, 3);
        assert!(!pending.is_empty());

        let first = rx.try_recv().unwrap();
        assert_eq!(first.bytes, [1]);
        pending.drain_to(&tx).unwrap();
        assert_eq!(budget.0.lock().unwrap().bytes, 3);
        drop(first);
        assert_eq!(budget.0.lock().unwrap().bytes, 2);
        assert_eq!(rx.try_recv().unwrap().bytes, [2]);
        pending.drain_to(&tx).unwrap();
        assert_eq!(rx.try_recv().unwrap().bytes, [3]);
        assert!(pending.is_empty());
        assert_eq!(budget.0.lock().unwrap().bytes, 0);
    }

    #[test]
    fn aggregate_limits_include_all_outstanding_chunks_and_release_on_drop() {
        let budget = InputBudget::default();
        let full = budget.reserve(MAX_INPUT_BYTES).unwrap();
        assert!(budget.reserve(1).is_none());
        drop(full);
        let chunks: Vec<_> = (0..MAX_INPUT_CHUNKS)
            .map(|_| budget.reserve(0).unwrap())
            .collect();
        assert!(budget.reserve(0).is_none());
        drop(chunks);
        assert!(budget.reserve(MAX_INPUT_BYTES).is_some());
    }

    #[test]
    fn budgets_are_independent_for_multiplexed_executions() {
        let first = InputBudget::default();
        let second = InputBudget::default();
        let _full = first.reserve(MAX_INPUT_BYTES).unwrap();
        assert!(first.reserve(1).is_none());
        assert!(second.reserve(MAX_INPUT_BYTES).is_some());
    }

    #[test]
    fn clearing_and_disconnection_release_pending_input() {
        let budget = InputBudget::default();
        let mut pending = PendingInput::default();
        let (tx, rx) = mpsc::sync_channel(1);
        pending.push(vec![1], budget.reserve(1).unwrap(), 1);
        pending.push(vec![2], budget.reserve(1).unwrap(), 1);
        pending.drain_to(&tx).unwrap();
        pending.clear();
        assert_eq!(budget.0.lock().unwrap().bytes, 1);
        drop(rx);
        assert_eq!(budget.0.lock().unwrap().bytes, 0);
        pending.push(vec![3], budget.reserve(1).unwrap(), 1);
        assert!(pending.drain_to(&tx).is_err());
        assert_eq!(budget.0.lock().unwrap().bytes, 0);
    }
}
