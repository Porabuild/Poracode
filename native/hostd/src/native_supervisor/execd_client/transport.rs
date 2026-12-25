use super::{CONTROL_REQUEST_TIMEOUT, ExecdConnection, MAX_EXECD_FRAME_BYTES, lock_unpoisoned};
use serde_json::Value;
use std::sync::{Arc, atomic::Ordering};
use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};
use tokio::time::timeout;

// A stalled writer retains its permits until the write finishes or is cancelled.
pub(super) struct IoCommand {
    pub(super) bytes: Box<[u8]>,
    _total: OwnedSemaphorePermit,
    _input: Option<OwnedSemaphorePermit>,
}

const CONTROL_SLOTS: usize = 64;
const FULL: &str = "Executor command queue is full.";

impl ExecdConnection {
    pub(super) fn send_json_line(&self, value: &Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(value)
            .map_err(|e| format!("Failed to serialize execd request: {e}"))?;
        bytes.push(b'\n');
        if bytes.len() > MAX_EXECD_FRAME_BYTES {
            return Err("Executor control frame exceeds maximum size.".to_owned());
        }
        self.enqueue(bytes, None)
    }

    pub(super) fn enqueue(
        &self,
        bytes: Vec<u8>,
        // The execution's budget and the bytes its process will read, which is
        // what the executor counts, not the larger encoded frames.
        input: Option<(&Arc<Semaphore>, usize)>,
    ) -> Result<(), String> {
        let guard = lock_unpoisoned(&self.cmd_tx);
        if self.failed.load(Ordering::Acquire) {
            return Err("Executor service connection is closed.".to_owned());
        }
        let tx = guard
            .as_ref()
            .ok_or("Executor service transport is not connected.")?;
        // Serialize admission so concurrent input cannot consume the control reserve.
        if input.is_some()
            && (tx.capacity() <= CONTROL_SLOTS
                || self.queue_budget.available_permits() < bytes.len() + MAX_EXECD_FRAME_BYTES)
        {
            return Err(FULL.to_owned());
        }
        let reserve = |(budget, size): (&Arc<Semaphore>, usize)| {
            let size = u32::try_from(size).map_err(|_| FULL)?;
            Arc::clone(budget)
                .try_acquire_many_owned(size)
                .map_err(|_| FULL)
        };
        let command = IoCommand {
            _input: input.map(reserve).transpose()?,
            _total: reserve((&self.queue_budget, bytes.len()))?,
            bytes: bytes.into_boxed_slice(),
        };
        tx.try_send(command).map_err(|error| match error {
            mpsc::error::TrySendError::Full(_) => FULL.to_owned(),
            mpsc::error::TrySendError::Closed(_) => "Executor service transport closed.".to_owned(),
        })
    }

    pub(super) async fn write_commands(
        &self,
        mut rx: mpsc::Receiver<IoCommand>,
        mut writer: impl AsyncWrite + Unpin,
    ) -> Result<(), String> {
        let write = async {
            let mut pending = 0;
            while let Some(command) = rx.recv().await {
                timeout(CONTROL_REQUEST_TIMEOUT, async {
                    writer.write_all(&command.bytes).await?;
                    pending += 1;
                    if pending >= 32 || rx.is_empty() {
                        pending = 0;
                        writer.flush().await?;
                    }
                    Ok::<_, std::io::Error>(())
                })
                .await
                .map_err(|_| "Executor service write timed out.")?
                .map_err(|e| format!("Failed to write execd request: {e}"))?;
            }
            Ok(())
        };
        tokio::select! {
            biased;
            _ = self.stop_writer.notified() => Ok(()),
            result = write => result,
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic, clippy::unwrap_used)]
mod tests {
    use super::super::{
        MAX_EXECD_COMMANDS, MAX_EXECD_EXECUTION_INPUT_BYTES, MAX_EXECD_INPUT_CHUNK_BYTES,
        MAX_EXECD_QUEUED_BYTES,
        tests::{managed_test_connection, managed_test_execution},
    };
    use super::*;
    use tokio::io::AsyncReadExt;

    #[test]
    fn concurrent_input_preserves_sequence_and_whole_batches() {
        let (conn, mut rx) = managed_test_connection();
        let execution = managed_test_execution(&conn, 1);
        let start = std::sync::Barrier::new(16);
        std::thread::scope(|scope| {
            for _ in 0..16 {
                scope.spawn(|| {
                    start.wait();
                    execution
                        .write_input(&vec![0; MAX_EXECD_INPUT_CHUNK_BYTES + 1])
                        .unwrap();
                    for _ in 0..20 {
                        execution.write_input(b"x").unwrap();
                    }
                });
            }
        });
        let mut next = 1;
        let mut pairs = 0;
        while let Ok(command) = rx.try_recv() {
            let frames = serde_json::Deserializer::from_slice(&command.bytes).into_iter::<Value>();
            let mut count = 0;
            for frame in frames {
                assert_eq!(frame.unwrap()["inputSeq"], next);
                next += 1;
                count += 1;
            }
            pairs += usize::from(count == 2);
        }
        assert_eq!(pairs, 16);
        assert_eq!(next, 1 + 16 * 22);
    }

    #[test]
    fn one_write_can_fill_the_whole_input_limit() {
        let (conn, mut rx) = managed_test_connection();
        let execution = managed_test_execution(&conn, 1);
        execution
            .write_input(&vec![0; MAX_EXECD_EXECUTION_INPUT_BYTES])
            .unwrap();
        assert!(execution.write_input(b"x").is_err());
        drop(rx.try_recv().unwrap());
        execution.write_input(b"x").unwrap();
    }

    #[test]
    fn rejected_input_leaves_no_partial_batch_or_sequence_gap() {
        let (conn, mut rx) = managed_test_connection();
        let execution = managed_test_execution(&conn, 1);
        let held = execution
            .input_budget
            .try_acquire_many((MAX_EXECD_EXECUTION_INPUT_BYTES - 80_000) as u32)
            .unwrap();
        assert!(
            execution
                .write_input(&vec![0; 2 * MAX_EXECD_INPUT_CHUNK_BYTES])
                .is_err()
        );
        assert!(rx.try_recv().is_err());
        managed_test_execution(&conn, 2)
            .write_input(b"other")
            .unwrap();
        rx.try_recv().unwrap();
        drop(held);
        let held = conn
            .queue_budget
            .try_acquire_many((MAX_EXECD_QUEUED_BYTES - MAX_EXECD_FRAME_BYTES) as u32)
            .unwrap();
        assert!(execution.write_input(b"x").is_err());
        conn.send_json_line(&serde_json::json!({"type":"renew"}))
            .unwrap();
        rx.try_recv().unwrap();
        drop(held);
        execution.write_input(b"y").unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&rx.try_recv().unwrap().bytes).unwrap()["inputSeq"],
            1
        );
        drop(rx);
        assert!(execution.write_input(b"closed").is_err());
        assert_eq!(
            execution.input_budget.available_permits(),
            MAX_EXECD_EXECUTION_INPUT_BYTES
        );
        assert_eq!(
            conn.queue_budget.available_permits(),
            MAX_EXECD_QUEUED_BYTES
        );
    }

    #[tokio::test]
    async fn stalled_writer_can_be_cancelled_with_a_full_input_queue() {
        let (conn, rx) = managed_test_connection();
        let execution = managed_test_execution(&conn, 1);
        for _ in 0..MAX_EXECD_COMMANDS - CONTROL_SLOTS {
            execution.write_input(b"x").unwrap();
        }
        assert!(execution.write_input(b"x").is_err());
        execution.request_close().unwrap();
        let (writer, mut peer) = tokio::io::duplex(1);
        let writing = conn.write_commands(rx, writer);
        tokio::pin!(writing);
        tokio::select! {
            result = &mut writing => panic!("writer stopped early: {result:?}"),
            byte = peer.read_u8() => assert_eq!(byte.unwrap(), b'{'),
        }
        conn.stop_writer.notify_one();
        timeout(std::time::Duration::from_secs(2), writing)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            conn.queue_budget.available_permits(),
            MAX_EXECD_QUEUED_BYTES
        );
        assert_eq!(
            execution.input_budget.available_permits(),
            MAX_EXECD_EXECUTION_INPUT_BYTES
        );
    }
}
