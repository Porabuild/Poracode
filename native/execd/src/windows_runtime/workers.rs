//! Bounded protocol and pipe workers; the controller owns their shutdown.
use super::POLL;
use super::input::InputChunk;
use crate::protocol::Request;
use std::fs::File;
use std::io::{Read, Write};
use std::os::windows::io::AsRawHandle;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, mpsc};
use std::thread::{self, JoinHandle};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::IO::CancelSynchronousIo;

const OUTPUT_CHUNK: usize = 48 * 1024;

pub(super) fn cancel<T>(thread: &JoinHandle<T>) {
    // Cancels the thread's synchronous ReadFile/WriteFile without closing a
    // handle that another thread owns. Repeated polls cover start races.
    unsafe {
        let _ = CancelSynchronousIo(HANDLE(thread.as_raw_handle()));
    }
}

pub(super) fn join_finished<T>(handle: &mut Option<JoinHandle<T>>) -> bool {
    if handle.as_ref().is_some_and(JoinHandle::is_finished) {
        return handle.take().is_some_and(|thread| thread.join().is_err());
    }
    false
}

pub(super) enum Control {
    Request(Box<Request>),
    Protocol,
}
pub(super) enum Output {
    Data { from: u64, bytes: Vec<u8> },
    Eof,
    Error,
}
pub(super) enum WriteItem {
    Frame(Vec<u8>),
    Completion(Vec<u8>, String),
    Finish,
}
pub(super) fn output_thread(
    mut input: File,
    tx: mpsc::SyncSender<Output>,
    paused: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    tracking: super::retention::OutputTracking,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut buffer = vec![0; OUTPUT_CHUNK];
        loop {
            // Reads suspend while the user paused output or the unacknowledged
            // retention budget is full: the child then blocks on its kernel
            // pipe buffer, an honest backpressure state that never loses bytes.
            while (paused.load(Ordering::Acquire) || tracking.suspended())
                && !stop.load(Ordering::Acquire)
            {
                thread::sleep(POLL);
            }
            if stop.load(Ordering::Acquire) {
                break;
            }
            let item = match input.read(&mut buffer) {
                Ok(0) => Output::Eof,
                Ok(n) => match tracking.advance(n) {
                    Ok(from) => Output::Data {
                        from,
                        bytes: buffer[..n].to_vec(),
                    },
                    Err(_) => Output::Error,
                },
                Err(e) if matches!(e.raw_os_error(), Some(109 | 232)) => Output::Eof,
                Err(_) => Output::Error,
            };
            let terminal = !matches!(item, Output::Data { .. });
            let mut item = item;
            loop {
                match tx.try_send(item) {
                    Ok(()) => break,
                    Err(mpsc::TrySendError::Disconnected(_)) => return,
                    Err(mpsc::TrySendError::Full(i)) => {
                        item = i;
                        if stop.load(Ordering::Acquire) {
                            return;
                        }
                        thread::sleep(POLL);
                    }
                }
            }
            if terminal {
                break;
            }
        }
    })
}
pub(super) fn input_thread(
    mut output: File,
    rx: mpsc::Receiver<InputChunk>,
    stop: Arc<AtomicBool>,
    failed: Arc<AtomicBool>,
    active_connection: Arc<AtomicU64>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        while !stop.load(Ordering::Acquire) {
            match rx.recv_timeout(POLL) {
                Ok(chunk) => {
                    if chunk.connection != active_connection.load(Ordering::Acquire) {
                        continue;
                    }
                    if output.write_all(&chunk.bytes).is_err() {
                        if !stop.load(Ordering::Acquire) {
                            failed.store(true, Ordering::Release);
                        }
                        break;
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => (),
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    })
}
pub(super) fn pipe_writer_thread(
    output: File,
    rx: mpsc::Receiver<WriteItem>,
    failed: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    completion_tx: mpsc::Sender<String>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut output = super::transport::PipeOutput {
            file: output,
            stop: stop.clone(),
        };
        write_loop(&mut output, rx, failed, done, stop, completion_tx);
    })
}

fn write_loop(
    stdout: &mut impl Write,
    rx: mpsc::Receiver<WriteItem>,
    failed: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    completion_tx: mpsc::Sender<String>,
) {
    for item in rx {
        if stop.load(Ordering::Acquire) {
            return;
        }
        match item {
            WriteItem::Frame(frame) => {
                if stdout
                    .write_all(&frame)
                    .and_then(|()| stdout.flush())
                    .is_err()
                {
                    failed.store(true, Ordering::Release);
                    return;
                }
            }
            WriteItem::Completion(frame, id) => {
                if stdout
                    .write_all(&frame)
                    .and_then(|()| stdout.flush())
                    .is_err()
                {
                    failed.store(true, Ordering::Release);
                    return;
                }
                let _ = completion_tx.send(id);
            }
            WriteItem::Finish => {
                done.store(true, Ordering::Release);
                return;
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use std::io;
    use std::time::Duration;

    struct BlockingFlush {
        entered: mpsc::Sender<()>,
        release: mpsc::Receiver<()>,
    }

    impl Write for BlockingFlush {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            self.entered.send(()).unwrap();
            self.release.recv().unwrap();
            Ok(())
        }
    }

    #[test]
    fn completion_is_acknowledged_only_after_flush() {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (write_tx, write_rx) = mpsc::channel();
        let (completion_tx, completion_rx) = mpsc::channel();
        let failed = Arc::new(AtomicBool::new(false));
        let done = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let worker_failed = failed.clone();
        let worker_done = done.clone();
        let worker = thread::spawn(move || {
            let mut output = BlockingFlush {
                entered: entered_tx,
                release: release_rx,
            };
            write_loop(
                &mut output,
                write_rx,
                worker_failed,
                worker_done,
                stop,
                completion_tx,
            );
        });
        write_tx
            .send(WriteItem::Completion(b"retired\n".to_vec(), "id".into()))
            .unwrap();
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(matches!(
            completion_rx.try_recv(),
            Err(mpsc::TryRecvError::Empty)
        ));
        release_tx.send(()).unwrap();
        assert_eq!(
            completion_rx.recv_timeout(Duration::from_secs(2)).unwrap(),
            "id"
        );
        write_tx.send(WriteItem::Finish).unwrap();
        worker.join().unwrap();
        assert!(done.load(Ordering::Acquire));
        assert!(!failed.load(Ordering::Acquire));
    }
}
