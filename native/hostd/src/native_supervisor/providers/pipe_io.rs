//! Bounded byte streams over the executor's process pipes.

use super::*;

// ---------------------------------------------------------------------------
// ExecdPipeIo: synchronized Read + Write adapter over ExecdClient StartMode::Pipe
// ---------------------------------------------------------------------------

pub(super) const PIPE_ACK_BATCH_BYTES: u64 = 64 * 1024;

pub(super) struct PipeBufferState {
    pub(super) buf: VecDeque<u8>,
    pub(super) newlines: usize,
    pub(super) eof: bool,
    pub(super) reader_dropped: bool,
    pub(super) exit_code: Option<i32>,
    pub(super) error: Option<String>,
    pub(super) latest_to_byte: u64,
    pub(super) acked_bytes: u64,
}

pub(super) struct PipeStreamCore {
    pub(super) input_lock: Mutex<()>,
    pub(super) state: Mutex<PipeBufferState>,
    pub(super) data_cv: Condvar,
    pub(super) space_cv: Condvar,
    pub(super) eof_flag: AtomicBool,
    pub(super) reader_count: AtomicUsize,
    pub(super) max_buffer_bytes: usize,
    pub(super) wake: OnceLock<Box<dyn Fn() + Send + Sync>>,
    pub(super) handle: OnceLock<Weak<ExecdExecutionHandle>>,
}

pub(super) fn mark_pipe_eof(core: &PipeStreamCore) {
    core.eof_flag.store(true, Ordering::Release);
    let mut guard = lock_unpoisoned(&core.state);
    guard.eof = true;
    core.data_cv.notify_all();
    core.space_cv.notify_all();
    drop(guard);
    if let Some(wake) = core.wake.get() {
        wake();
    }
}

/// Adapts an [`ExecdClient`] `StartMode::Pipe` execution into synchronized
/// [`ExecdPipeReader`] (`std::io::Read`) and [`ExecdPipeWriter`] (`std::io::Write`)
/// halves.
pub struct ExecdPipeIo {
    pub(super) core: Arc<PipeStreamCore>,
    pub(super) handle: Arc<ExecdExecutionHandle>,
}

impl ExecdPipeIo {
    /// Open a pipe-mode execution under `execd` and return its [`ExecdPipeIo`]
    /// adapter. Forces `params.mode = StartMode::Pipe`.
    pub fn open(execd: &ExecdClient, mut params: ExecdStartParams) -> Result<Self, String> {
        params.mode = StartMode::Pipe;
        let core = Arc::new(PipeStreamCore {
            input_lock: Mutex::new(()),
            state: Mutex::new(PipeBufferState {
                buf: VecDeque::new(),
                newlines: 0,
                eof: false,
                reader_dropped: false,
                exit_code: None,
                error: None,
                latest_to_byte: 0,
                acked_bytes: 0,
            }),
            data_cv: Condvar::new(),
            space_cv: Condvar::new(),
            eof_flag: AtomicBool::new(false),
            reader_count: AtomicUsize::new(0),
            max_buffer_bytes: DEFAULT_PIPE_BUFFER_BYTES,
            wake: OnceLock::new(),
            handle: OnceLock::new(),
        });

        let out_core = Arc::clone(&core);
        let exit_core = Arc::clone(&core);
        let err_core = Arc::clone(&core);

        let mut callbacks = ExecutionCallbacks::new(
            move |chunk| {
                if chunk.data.is_empty() {
                    return;
                }
                let mut guard = lock_unpoisoned(&out_core.state);
                if guard.reader_dropped || guard.eof {
                    return;
                }
                let incomplete_frame = out_core.wake.get().is_some() && guard.newlines == 0;
                if incomplete_frame
                    && guard.buf.len().saturating_add(
                        chunk
                            .data
                            .iter()
                            .position(|byte| *byte == b'\n')
                            .map_or(chunk.data.len(), |index| index + 1),
                    ) > poracode_supervisor::codex_client::MAX_IDLE_JSON_LINE_BYTES
                {
                    guard.buf.clear();
                    guard.error = Some("JSONL line exceeds size limit".to_owned());
                    guard.eof = true;
                    out_core.data_cv.notify_all();
                    drop(guard);
                    if let Some(wake) = out_core.wake.get() {
                        wake();
                    }
                    return;
                }
                if !incomplete_frame
                    && guard.buf.len().saturating_add(chunk.data.len()) > out_core.max_buffer_bytes
                {
                    let (next, _) = out_core
                        .space_cv
                        .wait_timeout(guard, PIPE_BACKPRESSURE_WAIT)
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    guard = next;
                    if guard.reader_dropped || guard.eof {
                        return;
                    }
                }
                let newlines = chunk.data.iter().filter(|byte| **byte == b'\n').count();
                guard.newlines += newlines;
                guard.buf.extend(chunk.data);
                guard.latest_to_byte = guard.latest_to_byte.max(chunk.to_byte);
                // An idle JSONL reader waits for a complete line. Acknowledge
                // bytes retained in its bounded buffer so the executor can
                // produce frames larger than its unacknowledged output window.
                let ack = (out_core.wake.get().is_some()
                    && guard.newlines == 0
                    && guard.latest_to_byte.saturating_sub(guard.acked_bytes)
                        >= PIPE_ACK_BATCH_BYTES)
                    .then_some(guard.latest_to_byte);
                if let Some(target) = ack {
                    guard.acked_bytes = target;
                }
                out_core.data_cv.notify_all();
                drop(guard);
                if let Some(target) = ack
                    && let Some(handle) = out_core.handle.get().and_then(Weak::upgrade)
                {
                    let _ = handle.send_output_ack(target);
                }
                if newlines > 0
                    && let Some(wake) = out_core.wake.get()
                {
                    wake();
                }
            },
            move |code| {
                exit_core.eof_flag.store(true, Ordering::Release);
                let mut guard = lock_unpoisoned(&exit_core.state);
                guard.eof = true;
                guard.exit_code = code;
                exit_core.data_cv.notify_all();
                exit_core.space_cv.notify_all();
                drop(guard);
                if let Some(wake) = exit_core.wake.get() {
                    wake();
                }
            },
        );
        callbacks.on_error = Some(Arc::new(move |msg| {
            let mut guard = lock_unpoisoned(&err_core.state);
            guard.error = Some(msg.to_owned());
            err_core.data_cv.notify_all();
            drop(guard);
            if let Some(wake) = err_core.wake.get() {
                wake();
            }
        }));

        let handle = execd.open_execution(params, callbacks)?;
        let _ = core.handle.set(Arc::downgrade(&handle));
        Ok(Self { core, handle })
    }

    /// Split into synchronized [`ExecdPipeReader`] and [`ExecdPipeWriter`] halves.
    #[must_use]
    pub fn split(self) -> (ExecdPipeReader, ExecdPipeWriter) {
        (self.reader(), self.writer())
    }

    /// Create a synchronized [`ExecdPipeReader`] reading from this execution's stdout.
    #[must_use]
    pub fn reader(&self) -> ExecdPipeReader {
        self.core.reader_count.fetch_add(1, Ordering::AcqRel);
        let mut guard = lock_unpoisoned(&self.core.state);
        guard.reader_dropped = false;
        drop(guard);
        ExecdPipeReader {
            deadline: None,
            wake: None,
            mid_line: false,
            core: Arc::clone(&self.core),
            handle: Arc::clone(&self.handle),
        }
    }

    /// Create a cloneable [`ExecdPipeWriter`] writing to this execution's stdin.
    #[must_use]
    pub fn writer(&self) -> ExecdPipeWriter {
        ExecdPipeWriter {
            core: Arc::clone(&self.core),
            handle: Arc::clone(&self.handle),
        }
    }

    /// Write raw bytes to the child's stdin.
    pub fn write_input(&self, data: &[u8]) -> Result<(), String> {
        let _input = lock_unpoisoned(&self.core.input_lock);
        self.handle.write_input(data)
    }

    /// Send an OS signal (or close on execd) to the child process.
    pub fn signal(&self, sig: i32) -> Result<(), String> {
        self.handle.signal(sig)
    }

    /// Terminate and close the child execution.
    pub fn close(&self) -> Result<bool, String> {
        let res = self.handle.close();
        mark_pipe_eof(&self.core);
        res
    }

    /// Process id of the child, when known.
    #[must_use]
    pub fn pid(&self) -> Option<u32> {
        self.handle.pid()
    }

    /// Whether the execution has exited and reached EOF.
    #[must_use]
    pub fn is_eof(&self) -> bool {
        self.core.eof_flag.load(Ordering::Acquire)
    }

    /// Child exit code, once exited.
    #[must_use]
    pub fn exit_code(&self) -> Option<i32> {
        lock_unpoisoned(&self.core.state).exit_code
    }
}

/// Synchronized `std::io::Read` half of an [`ExecdPipeIo`].
pub struct ExecdPipeReader {
    pub(super) deadline: Option<Instant>,
    /// Report `WouldBlock` after this long without output, between lines only,
    /// so a waiting reader can look elsewhere without losing input.
    pub(super) wake: Option<Duration>,
    /// The last byte handed out did not end a line.
    pub(super) mid_line: bool,
    pub(super) core: Arc<PipeStreamCore>,
    pub(super) handle: Arc<ExecdExecutionHandle>,
}

impl Read for ExecdPipeReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        let mut guard = lock_unpoisoned(&self.core.state);
        if self
            .deadline
            .is_some_and(|deadline| Instant::now() >= deadline)
        {
            return Err(io::ErrorKind::TimedOut.into());
        }
        while guard.buf.is_empty() && !guard.eof && guard.error.is_none() {
            guard = if let Some(deadline) = self.deadline {
                let remaining = deadline
                    .checked_duration_since(Instant::now())
                    .ok_or_else(|| io::Error::from(io::ErrorKind::TimedOut))?;
                self.core
                    .data_cv
                    .wait_timeout(guard, remaining)
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .0
            } else if let Some(wake) = self.wake.filter(|_| !self.mid_line) {
                let (guard, waited) = self
                    .core
                    .data_cv
                    .wait_timeout(guard, wake)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if waited.timed_out() && guard.buf.is_empty() && !guard.eof && guard.error.is_none()
                {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                guard
            } else {
                self.core
                    .data_cv
                    .wait(guard)
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
            };
        }
        if !guard.buf.is_empty() {
            let count = out.len().min(guard.buf.len());
            let mut newlines = 0;
            for (dst, src) in out[..count].iter_mut().zip(guard.buf.drain(..count)) {
                *dst = src;
                newlines += usize::from(src == b'\n');
            }
            guard.newlines -= newlines;
            self.mid_line = out[count - 1] != b'\n';
            if guard.buf.is_empty() && guard.buf.capacity() > 1024 * 1024 {
                guard.buf.shrink_to(PIPE_ACK_BATCH_BYTES as usize);
            }
            self.core.space_cv.notify_all();
            let target_ack = guard.latest_to_byte.saturating_sub(guard.buf.len() as u64);
            let pending_ack = target_ack.saturating_sub(guard.acked_bytes);
            let should_ack =
                pending_ack > 0 && (guard.buf.is_empty() || pending_ack >= PIPE_ACK_BATCH_BYTES);
            if should_ack {
                guard.acked_bytes = target_ack;
            }
            drop(guard);
            if should_ack {
                let _ = self.handle.send_output_ack(target_ack);
            }
            return Ok(count);
        }
        if let Some(err) = guard.error.as_ref() {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, err.clone()));
        }
        Ok(0)
    }
}

impl Drop for ExecdPipeReader {
    fn drop(&mut self) {
        if self.core.reader_count.fetch_sub(1, Ordering::AcqRel) == 1 {
            let mut guard = lock_unpoisoned(&self.core.state);
            guard.reader_dropped = true;
            let target = (guard.latest_to_byte > guard.acked_bytes).then(|| {
                guard.acked_bytes = guard.latest_to_byte;
                guard.latest_to_byte
            });
            self.core.space_cv.notify_all();
            drop(guard);
            if let Some(target) = target {
                let _ = self.handle.send_output_ack(target);
            }
        }
    }
}

/// Synchronized, cloneable `std::io::Write` half of an [`ExecdPipeIo`].
#[derive(Clone)]
pub struct ExecdPipeWriter {
    pub(super) core: Arc<PipeStreamCore>,
    pub(super) handle: Arc<ExecdExecutionHandle>,
}

impl ExecdPipeWriter {
    /// See [`ExecdExecutionHandle::clear_stderr_tail`].
    pub fn clear_stderr_tail(&self) {
        self.handle.clear_stderr_tail();
    }

    /// See [`ExecdExecutionHandle::take_stderr_tail`].
    pub fn take_stderr_tail(&self) -> Option<String> {
        self.handle.take_stderr_tail()
    }

    /// Write raw bytes to the child's stdin.
    pub fn write_input(&self, data: &[u8]) -> Result<(), String> {
        let _input = lock_unpoisoned(&self.core.input_lock);
        self.handle.write_input(data)
    }

    /// Atomically write one NDJSON line (appending `\n`).
    pub fn write_line(&self, line: &str) -> Result<(), String> {
        let mut bytes = Vec::with_capacity(line.len().saturating_add(1));
        bytes.extend_from_slice(line.as_bytes());
        bytes.push(b'\n');
        self.write_input(&bytes)
    }

    /// Send an OS signal (or close on execd) to the child process.
    pub fn signal(&self, sig: i32) -> Result<(), String> {
        self.handle.signal(sig)
    }

    /// Terminate and close the child execution and wake any blocked readers.
    pub fn close(&self) -> Result<bool, String> {
        let res = self.handle.close();
        mark_pipe_eof(&self.core);
        res
    }

    /// Process id of the child, when known.
    #[must_use]
    pub fn pid(&self) -> Option<u32> {
        self.handle.pid()
    }

    /// Whether the execution has exited and reached EOF.
    #[must_use]
    pub fn is_eof(&self) -> bool {
        self.core.eof_flag.load(Ordering::Acquire)
    }

    /// Child exit code, once exited.
    #[must_use]
    pub fn exit_code(&self) -> Option<i32> {
        lock_unpoisoned(&self.core.state).exit_code
    }
}

impl Write for ExecdPipeWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.write_input(buf)
            .map(|()| buf.len())
            .map_err(|err| io::Error::new(io::ErrorKind::BrokenPipe, err))
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
