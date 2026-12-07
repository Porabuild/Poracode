//! Bounded protocol and pipe workers; the controller owns their shutdown.
use super::POLL;
use super::input::{InputBudget, InputChunk, InputPermit};
use crate::protocol::{self, Identity, Request};
use std::fs::File;
use std::io::{self, BufReader, Read, Write};
use std::os::windows::io::AsRawHandle;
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
    Request(Request, Option<InputPermit>),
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
    input_budget: InputBudget,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut input = BufReader::new(io::stdin().lock());
        while !stop.load(Ordering::Acquire) {
            let event = match protocol::read_frame(&mut input) {
                Ok(Some(bytes)) => match protocol::parse(&bytes, &identity) {
                    Ok(Request::Input { seq, bytes }) => {
                        if let Some(permit) = input_budget.reserve(bytes.len()) {
                            Control::Request(Request::Input { seq, bytes }, Some(permit))
                        } else {
                            // Keep the sequence for state/fencing checks, but discard
                            // the payload before reporting an over-limit request.
                            Control::Request(
                                Request::Input {
                                    seq,
                                    bytes: Vec::new(),
                                },
                                None,
                            )
                        }
                    }
                    Ok(req) => Control::Request(req, None),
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
            let terminal = !matches!(event, Control::Request(_, _));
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
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut stdout = io::stdout().lock();
        for item in rx {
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
                WriteItem::Finish => {
                    done.store(true, Ordering::Release);
                    return;
                }
            }
        }
    })
}
