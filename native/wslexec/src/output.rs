//! Bounded stdout delivery for NDJSON frames.
//!
//! One writer thread owns stdout so frames never interleave. Terminal output is
//! gated by a byte budget: a pty reader acquires budget before queueing a frame
//! and the writer releases it once the frame reaches the pipe. When the host
//! stops draining stdout the budget fills, readers stop consuming ptys, and the
//! children block on full pty buffers exactly as against a slow terminal. No
//! output is dropped while the host is alive.

use std::io::{self, Write as _};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::Duration;

/// Maximum unflushed terminal output admitted to the writer channel.
const MAX_IN_FLIGHT_BYTES: usize = 1024 * 1024;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

#[derive(Debug)]
struct GateState {
    in_flight: usize,
    closed: bool,
}

/// Byte-budget backpressure shared by every pty reader of one daemon.
#[derive(Debug)]
pub struct OutputGate {
    state: Mutex<GateState>,
    ready: Condvar,
}

impl OutputGate {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(GateState {
                in_flight: 0,
                closed: false,
            }),
            ready: Condvar::new(),
        }
    }

    /// Admit `cost` bytes. Returns false once stdout is known dead; readers
    /// must then stop consuming ptys.
    pub fn acquire(&self, cost: usize) -> bool {
        let mut state = lock(&self.state);
        while !state.closed
            && state.in_flight > 0
            && state.in_flight.saturating_add(cost) > MAX_IN_FLIGHT_BYTES
        {
            state = match self.ready.wait(state) {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
        }
        if state.closed {
            return false;
        }
        state.in_flight = state.in_flight.saturating_add(cost);
        true
    }

    pub fn release(&self, cost: usize) {
        let mut state = lock(&self.state);
        state.in_flight = state.in_flight.saturating_sub(cost);
        drop(state);
        self.ready.notify_all();
    }

    /// Unblock every producer; new acquisitions fail.
    pub fn close(&self) {
        let mut state = lock(&self.state);
        state.closed = true;
        drop(state);
        self.ready.notify_all();
    }
}

impl Default for OutputGate {
    fn default() -> Self {
        Self::new()
    }
}

enum Message {
    Line { text: String, cost: usize },
    Flush(SyncSender<()>),
}

/// Handle to the single stdout writer thread.
pub struct OutputWriter {
    tx: Sender<Message>,
    gate: Arc<OutputGate>,
    dead: Arc<AtomicBool>,
}

impl OutputWriter {
    pub fn spawn() -> io::Result<Self> {
        let (tx, rx) = mpsc::channel();
        let gate = Arc::new(OutputGate::new());
        let dead = Arc::new(AtomicBool::new(false));
        let thread_gate = Arc::clone(&gate);
        let thread_dead = Arc::clone(&dead);
        thread::Builder::new()
            .name("wslexec-writer".to_string())
            .spawn(move || writer_loop(rx, thread_gate, thread_dead))?;
        Ok(Self { tx, gate, dead })
    }

    pub fn gate(&self) -> &Arc<OutputGate> {
        &self.gate
    }

    /// Queue one frame. `cost` is released by the writer (or here when the
    /// writer is already gone). Control frames pass `0`.
    pub fn send_line(&self, text: String, cost: usize) -> bool {
        if self.dead.load(Ordering::SeqCst) {
            self.gate.release(cost);
            return false;
        }
        match self.tx.send(Message::Line { text, cost }) {
            Ok(()) => true,
            Err(_) => {
                self.gate.release(cost);
                false
            }
        }
    }

    /// Release budget for a frame that was admitted but not sent.
    pub fn discard(&self, cost: usize) {
        self.gate.release(cost);
    }

    /// Wait until every previously queued frame has been written, or the
    /// timeout expires (a dead/slow host must not wedge shutdown).
    pub fn flush(&self, timeout: Duration) -> bool {
        let (ack, wait) = mpsc::sync_channel(1);
        if self.tx.send(Message::Flush(ack)).is_err() {
            return false;
        }
        wait.recv_timeout(timeout).is_ok()
    }
}

fn writer_loop(rx: Receiver<Message>, gate: Arc<OutputGate>, dead: Arc<AtomicBool>) {
    let mut stdout = io::stdout();
    let mut broken = false;
    while let Ok(message) = rx.recv() {
        match message {
            Message::Line { text, cost } => {
                if !broken {
                    let result = stdout
                        .write_all(text.as_bytes())
                        .and_then(|()| stdout.write_all(b"\n"))
                        .and_then(|()| stdout.flush());
                    if result.is_err() {
                        broken = true;
                        dead.store(true, Ordering::SeqCst);
                        gate.close();
                    }
                }
                gate.release(cost);
            }
            Message::Flush(ack) => {
                let _ = stdout.flush();
                let _ = ack.send(());
            }
        }
    }
    gate.close();
    dead.store(true, Ordering::SeqCst);
}
