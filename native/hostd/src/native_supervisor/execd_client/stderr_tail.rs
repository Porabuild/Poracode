//! The host's side of the stderr an execution keeps. It can carry tokens and
//! paths: callers match it against known patterns and never show, forward or
//! log it.

use super::{
    Arc, AtomicU64, Duration, ExecdExecutionHandle, ExecdManagedExecution, ExecutionBackend, Mutex,
    Ordering, STANDARD, Value, json, lock_unpoisoned, mpsc,
};
use base64::Engine as _;
use std::collections::VecDeque;
use std::io::Read;

pub(super) const MAX_STDERR_TAIL_BYTES: usize = 4096;
/// How long a turn's end waits for the executor. Without an answer the provider
/// shows its general message.
const REPLY_TIMEOUT: Duration = Duration::from_secs(2);

/// The newest bytes of a direct child's stderr.
#[derive(Clone, Default)]
pub(super) struct StderrRing(Arc<Mutex<VecDeque<u8>>>);

impl StderrRing {
    fn push(&self, bytes: &[u8]) {
        let keep = &bytes[bytes.len().saturating_sub(MAX_STDERR_TAIL_BYTES)..];
        let mut tail = lock_unpoisoned(&self.0);
        let excess = (tail.len() + keep.len()).saturating_sub(MAX_STDERR_TAIL_BYTES);
        tail.drain(..excess);
        tail.extend(keep);
    }

    pub(super) fn take(&self) -> Vec<u8> {
        std::mem::take(&mut *lock_unpoisoned(&self.0)).into()
    }

    /// Reads until the pipe closes. Nothing waits for this thread, so another
    /// holder of the pipe delays no exit.
    pub(super) fn drain(&self, mut errors: impl Read + Send + 'static) {
        let ring = self.clone();
        let spawned = std::thread::Builder::new()
            .name("direct-stderr-tail".to_owned())
            .spawn(move || {
                let mut buffer = [0u8; MAX_STDERR_TAIL_BYTES];
                loop {
                    match errors.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(n) => ring.push(&buffer[..n]),
                        Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                        Err(_) => break,
                    }
                }
            });
        if let Err(error) = spawned {
            eprintln!("Failed to drain an agent's stderr: {error}");
        }
    }
}

type Waiter = (u64, mpsc::Sender<Vec<u8>>);

/// The `stderr` replies of one executor-owned execution.
#[derive(Default)]
pub(super) struct StderrReplies {
    last_id: AtomicU64,
    waiter: Mutex<Option<Waiter>>,
}

impl StderrReplies {
    fn next_id(&self) -> u64 {
        self.last_id.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// Hands a reply to whoever asked for it. Any other is dropped, which is how
    /// a turn's first take discards the earlier text.
    pub(super) fn deliver(&self, reply: &Value) {
        let mut waiter = lock_unpoisoned(&self.waiter);
        if waiter
            .as_ref()
            .is_none_or(|(id, _)| reply["takeId"].as_u64() != Some(*id))
        {
            return;
        }
        let bytes = reply["data"]
            .as_str()
            .filter(|data| data.len() <= MAX_STDERR_TAIL_BYTES.div_ceil(3) * 4)
            .and_then(|data| STANDARD.decode(data).ok());
        if let (Some((_, sender)), Some(bytes)) = (waiter.take(), bytes) {
            let _ = sender.send(bytes);
        }
    }

    /// Releases a waiter whose answer can no longer come.
    pub(super) fn cancel(&self) {
        lock_unpoisoned(&self.waiter).take();
    }
}

impl ExecdManagedExecution {
    fn send_stderr_take(&self, take_id: u64) -> Result<(), String> {
        let mut frame = self.execution_fields();
        frame["type"] = json!("stderr-take");
        frame["takeId"] = json!(take_id);
        self.client.send_json_line(&frame)
    }

    fn take_stderr_tail(&self) -> Option<Vec<u8>> {
        let replies = self.stderr.as_ref()?;
        let take_id = replies.next_id();
        let (sender, reply) = mpsc::channel();
        *lock_unpoisoned(&replies.waiter) = Some((take_id, sender));
        let answer = (self.send_stderr_take(take_id).is_ok())
            .then(|| reply.recv_timeout(REPLY_TIMEOUT).ok())
            .flatten();
        replies.cancel();
        answer
    }
}

impl ExecdExecutionHandle {
    /// Forgets the stderr written so far, without waiting, so that a later take
    /// covers only what follows.
    pub fn clear_stderr_tail(&self) {
        match &self.backend {
            ExecutionBackend::Execd(execution) => {
                if let Some(replies) = &execution.stderr {
                    let _ = execution.send_stderr_take(replies.next_id());
                }
            }
            ExecutionBackend::Direct(direct) => {
                if let Some(ring) = &direct.stderr {
                    ring.take();
                }
            }
        }
    }

    /// Returns and forgets the newest stderr text. `None` when this execution
    /// keeps none (an older executor, or a readopted execution) or the executor
    /// does not answer in time.
    pub fn take_stderr_tail(&self) -> Option<String> {
        let bytes = match &self.backend {
            ExecutionBackend::Execd(execution) => execution.take_stderr_tail(),
            ExecutionBackend::Direct(direct) => direct.stderr.as_ref().map(StderrRing::take),
        }?;
        Some(String::from_utf8_lossy(&bytes).into_owned())
    }
}
