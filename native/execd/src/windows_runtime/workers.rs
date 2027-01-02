//! Bounded protocol and pipe workers; the controller owns their shutdown.
use super::POLL;
use super::input::InputChunk;
use crate::protocol::Request;
use crate::stderr_tail::{MAX_STDERR_TAIL_BYTES, StderrTail};
use std::fs::File;
use std::io::{Read, Write};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::Foundation::WAIT_FAILED;
use windows::Win32::System::IO::CancelSynchronousIo;
use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForMultipleObjects};
use windows::core::PCWSTR;

const OUTPUT_CHUNK: usize = 48 * 1024;

// Acknowledgements may free the shared retention budget for any execution.
// Check predicates under the same lock used for notifications.
static OUTPUT_READY: (Mutex<u64>, Condvar) = (Mutex::new(0), Condvar::new());
static OUTPUT_QUEUE: (Mutex<()>, Condvar) = (Mutex::new(()), Condvar::new());

pub(super) fn notify_output_queue() {
    let _guard = OUTPUT_QUEUE.0.lock().unwrap_or_else(|e| e.into_inner());
    OUTPUT_QUEUE.1.notify_all();
}

pub(super) fn notify_output_workers() {
    let mut generation = OUTPUT_READY.0.lock().unwrap_or_else(|e| e.into_inner());
    *generation = generation.wrapping_add(1);
    OUTPUT_READY.1.notify_all();
    drop(generation);
    notify_output_queue();
}

pub(super) struct StopOutputOnDrop(pub Arc<AtomicBool>);

impl Drop for StopOutputOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
        notify_output_workers();
    }
}

#[derive(Default)]
pub(super) struct Wake(Option<OwnedHandle>);

impl Wake {
    pub(super) fn new() -> Self {
        let handle = unsafe { CreateEventW(None, false, false, PCWSTR::null()) }
            .ok()
            .map(|handle| unsafe { OwnedHandle::from_raw_handle(handle.0) });
        Self(handle)
    }

    pub(super) fn signal(&self) {
        if let Some(handle) = &self.0 {
            unsafe {
                let _ = SetEvent(HANDLE(handle.as_raw_handle()));
            }
        }
    }

    pub(super) fn wait(&self, process: Option<HANDLE>) {
        let Some(handle) = &self.0 else {
            thread::sleep(POLL);
            return;
        };
        let handles = [HANDLE(handle.as_raw_handle()), process.unwrap_or_default()];
        let count = if process.is_some() { 2 } else { 1 };
        if unsafe { WaitForMultipleObjects(&handles[..count], false, u32::MAX) } == WAIT_FAILED {
            thread::sleep(POLL);
        }
    }
}

struct WakeOnDrop(Arc<Wake>);

impl Drop for WakeOnDrop {
    fn drop(&mut self) {
        self.0.signal();
    }
}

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
    wake: Arc<Wake>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let _wake_on_exit = WakeOnDrop(wake.clone());
        let mut buffer = vec![0; OUTPUT_CHUNK];
        loop {
            // Reads suspend while the user paused output or the unacknowledged
            // retention budget is full: the child then blocks on its kernel
            // pipe buffer, an honest backpressure state that never loses bytes.
            loop {
                let generation = *OUTPUT_READY.0.lock().unwrap_or_else(|e| e.into_inner());
                if !(paused.load(Ordering::Acquire) || tracking.suspended())
                    || stop.load(Ordering::Acquire)
                {
                    break;
                }
                let guard = OUTPUT_READY.0.lock().unwrap_or_else(|e| e.into_inner());
                if *guard == generation {
                    drop(
                        OUTPUT_READY
                            .1
                            .wait(guard)
                            .unwrap_or_else(|e| e.into_inner()),
                    );
                }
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
                Err(_) if stop.load(Ordering::Acquire) => Output::Eof,
                Err(e) if matches!(e.raw_os_error(), Some(109 | 232)) => Output::Eof,
                Err(_) => Output::Error,
            };
            let terminal = !matches!(item, Output::Data { .. });
            let mut item = item;
            let mut guard = OUTPUT_QUEUE.0.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                match tx.try_send(item) {
                    Ok(()) => {
                        wake.signal();
                        break;
                    }
                    Err(mpsc::TrySendError::Disconnected(_)) => return,
                    Err(mpsc::TrySendError::Full(i)) => {
                        item = i;
                        if stop.load(Ordering::Acquire) {
                            return;
                        }
                        guard = OUTPUT_QUEUE
                            .1
                            .wait(guard)
                            .unwrap_or_else(|e| e.into_inner());
                    }
                }
            }
            drop(guard);
            if terminal {
                break;
            }
        }
    })
}
/// Drains a child's stderr into the tail the host may ask for. Dropping it
/// cancels the read without waiting, so another holder of the pipe delays
/// nothing.
pub(super) struct StderrWorker {
    thread: Option<JoinHandle<()>>,
    stop: Arc<AtomicBool>,
}

impl StderrWorker {
    pub(super) fn spawn(mut input: File, tail: StderrTail) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let thread = thread::spawn(move || {
            let mut buffer = [0; MAX_STDERR_TAIL_BYTES];
            while !stopped.load(Ordering::Acquire) {
                match input.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => tail.push(&buffer[..n]),
                }
            }
        });
        Self {
            thread: Some(thread),
            stop,
        }
    }
}

impl Drop for StderrWorker {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = &self.thread {
            cancel(thread);
        }
    }
}

pub(super) fn input_thread(
    mut output: File,
    rx: mpsc::Receiver<InputChunk>,
    stop: Arc<AtomicBool>,
    failed: Arc<AtomicBool>,
    active_connection: Arc<AtomicU64>,
    wake: Arc<Wake>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let _wake_on_exit = WakeOnDrop(wake.clone());
        while !stop.load(Ordering::Acquire) {
            match rx.recv() {
                Ok(chunk) => {
                    if chunk.connection != active_connection.load(Ordering::Acquire) {
                        continue;
                    }
                    wake.signal();
                    if output.write_all(&chunk.bytes).is_err() {
                        if !stop.load(Ordering::Acquire) {
                            failed.store(true, Ordering::Release);
                        }
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    })
}
pub(super) fn pipe_writer_thread(
    output: super::transport::PipeFile,
    rx: mpsc::Receiver<WriteItem>,
    failed: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    completion_tx: mpsc::Sender<String>,
    events: mpsc::SyncSender<super::transport::PipeEvent>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut output = super::transport::PipeOutput {
            file: output,
            stop: stop.clone(),
        };
        write_loop(&mut output, rx, failed, done, stop, completion_tx);
        let _ = events.try_send(super::transport::PipeEvent::Wake);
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
    fn paused_output_resumes_and_stops_without_polling() {
        let paused = Arc::new(AtomicBool::new(true));
        let stop = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::sync_channel(4);
        let tracking = super::super::retention::OutputTracking {
            active: Arc::new(AtomicU64::new(1)),
            owner: Arc::new(AtomicU64::new(1)),
            cursor: Arc::new(AtomicU64::new(0)),
            state: Arc::new(Mutex::new(Default::default())),
            budget: Arc::new(Mutex::new(Default::default())),
            fence: Arc::new(Mutex::new(())),
        };
        let worker = output_thread(
            File::open(std::env::current_exe().unwrap()).unwrap(),
            tx,
            paused.clone(),
            stop.clone(),
            tracking,
            Arc::new(Wake::new()),
        );
        assert!(rx.try_recv().is_err());
        paused.store(false, Ordering::Release);
        notify_output_workers();
        assert!(rx.recv_timeout(std::time::Duration::from_secs(2)).is_ok());
        stop.store(true, Ordering::Release);
        notify_output_workers();
        worker.join().unwrap();
    }

    #[test]
    fn wake_preserves_a_signal_before_wait_and_wakes_an_idle_waiter() {
        let wake = Arc::new(Wake::new());
        assert!(wake.0.is_some());
        wake.signal();
        let (done_tx, done_rx) = mpsc::channel();
        let worker_wake = wake.clone();
        let worker = thread::spawn(move || {
            worker_wake.wait(None);
            done_tx.send(()).unwrap();
            worker_wake.wait(None);
        });
        done_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        wake.signal();
        worker.join().unwrap();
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
