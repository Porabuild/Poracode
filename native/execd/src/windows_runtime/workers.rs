//! Bounded protocol and pipe workers; the controller owns their shutdown.
use super::POLL;
use super::input::InputChunk;
use crate::protocol::{self, Identity, Request};
use std::fs::File;
use std::io::{self, BufReader, Read, Write};
use std::os::windows::io::{AsHandle, AsRawHandle};
use std::sync::atomic::{AtomicBool, Ordering};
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
    Eof,
    Protocol,
    Transport,
}
pub(super) enum Output {
    Data(Vec<u8>),
    Eof,
    Error,
}
pub(super) enum WriteItem {
    Frame(Vec<u8>),
    Completion(Vec<u8>, String),
    Finish,
}
fn send_control(tx: &mpsc::SyncSender<Control>, stop: &AtomicBool, mut event: Control) {
    loop {
        match tx.try_send(event) {
            Ok(()) | Err(mpsc::TrySendError::Disconnected(_)) => return,
            Err(mpsc::TrySendError::Full(e)) => {
                event = e;
                if stop.load(Ordering::Acquire) {
                    return;
                }
                thread::sleep(POLL);
            }
        }
    }
}
pub(super) fn control_thread(
    identity: Identity,
    tx: mpsc::SyncSender<Control>,
    stop: Arc<AtomicBool>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut input = BufReader::new(io::stdin().lock());
        while !stop.load(Ordering::Acquire) {
            let event = match protocol::read_frame(&mut input) {
                Ok(Some(bytes)) => match protocol::parse(&bytes, &identity) {
                    Ok(req) => Control::Request(Box::new(req)),
                    Err(()) => Control::Protocol,
                },
                Ok(None) => Control::Eof,
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof
                    ) =>
                {
                    Control::Protocol
                }
                Err(_) => Control::Transport,
            };
            if stop.load(Ordering::Acquire) {
                break;
            }
            let terminal = !matches!(event, Control::Request(_));
            send_control(&tx, &stop, event);
            if terminal {
                break;
            }
        }
    })
}
pub(super) fn output_thread(
    mut input: File,
    tx: mpsc::SyncSender<Output>,
    paused: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut buffer = vec![0; OUTPUT_CHUNK];
        loop {
            while paused.load(Ordering::Acquire) && !stop.load(Ordering::Acquire) {
                thread::sleep(POLL);
            }
            if stop.load(Ordering::Acquire) {
                break;
            }
            let item = match input.read(&mut buffer) {
                Ok(0) => Output::Eof,
                Ok(n) => Output::Data(buffer[..n].to_vec()),
                Err(e) if matches!(e.raw_os_error(), Some(109 | 232)) => Output::Eof,
                Err(_) => Output::Error,
            };
            let terminal = !matches!(item, Output::Data(_));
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
) -> JoinHandle<()> {
    thread::spawn(move || {
        while !stop.load(Ordering::Acquire) {
            match rx.recv_timeout(POLL) {
                Ok(chunk) => {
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
pub(super) fn writer_thread(
    rx: mpsc::Receiver<WriteItem>,
    failed: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    completion_tx: mpsc::Sender<String>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        // A cancelled buffered stdout write must not be retried by stdio cleanup.
        let stdout = io::stdout();
        let Ok(handle) = stdout.as_handle().try_clone_to_owned() else {
            failed.store(true, Ordering::Release);
            return;
        };
        let mut output = File::from(handle);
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
