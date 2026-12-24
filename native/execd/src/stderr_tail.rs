//! The last bytes a `pipe-tail` child wrote to stderr, held until the host takes
//! them. They can carry tokens and paths, so they stay in memory: never stored,
//! replayed or logged.

use base64::Engine as _;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, PoisonError};

pub(crate) const MAX_STDERR_TAIL_BYTES: usize = 4096;

#[derive(Clone, Default)]
pub(crate) struct StderrTail(Arc<Mutex<VecDeque<u8>>>);

impl StderrTail {
    pub(crate) fn push(&self, bytes: &[u8]) {
        let keep = &bytes[bytes.len().saturating_sub(MAX_STDERR_TAIL_BYTES)..];
        let mut tail = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let excess = (tail.len() + keep.len()).saturating_sub(MAX_STDERR_TAIL_BYTES);
        tail.drain(..excess);
        tail.extend(keep);
    }

    /// Returns what is kept and forgets it.
    pub(crate) fn take(&self) -> Vec<u8> {
        std::mem::take(&mut *self.0.lock().unwrap_or_else(PoisonError::into_inner)).into()
    }
}

/// Fields a `stderr` frame adds to the execution's identity.
pub(crate) fn reply_fields(take_id: u64, bytes: &[u8]) -> Value {
    json!({"takeId": take_id, "data": base64::engine::general_purpose::STANDARD.encode(bytes)})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_the_newest_bytes_and_forgets_them_once_taken() {
        let tail = StderrTail::default();
        tail.push(b"old");
        tail.push(&vec![b'x'; MAX_STDERR_TAIL_BYTES * 3]);
        tail.push(b"newest");
        let kept = tail.take();
        assert_eq!(kept.len(), MAX_STDERR_TAIL_BYTES);
        assert!(kept.ends_with(b"xxnewest"));
        assert!(tail.take().is_empty());
    }
}
