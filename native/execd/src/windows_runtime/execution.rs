//! One in-process execution controller; only the service owns stdin/stdout and SQLite.
use super::input::{InputBudget, InputChunk, InputPermit, PendingInput};
use super::pty::{Job, LaunchFailure, coord, launch, process_exit};
use super::workers::{
    Output, StderrWorker, StopOutputOnDrop, Wake, cancel, input_thread, join_finished,
    notify_output_queue, notify_output_workers, output_thread,
};
use super::{DRAIN_LIMIT, POLL};
use crate::protocol::{Action, Execution, MAX_SAFE_INTEGER, Start};
use crate::reconcile_decision::JobCompletion;
use crate::stderr_tail::StderrTail;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use windows::Win32::System::Console::{ClosePseudoConsole, ResizePseudoConsole};

pub(super) enum EventKind {
    Started {
        pid: u32,
        creation: String,
        cols: u16,
        rows: u16,
    },
    Output {
        from: u64,
        data: Vec<u8>,
    },
    Exited(u32),
    Error(&'static str, &'static str),
    Finished {
        retired: bool,
        workers_joined: bool,
        natural_exit: bool,
    },
}
pub(super) struct Event {
    pub execution: Execution,
    pub kind: EventKind,
}
pub(super) struct Controller {
    pub terminal: Option<super::LiveTerminal>,
    pub execution: Execution,
    pub tx: mpsc::SyncSender<(Action, Option<InputPermit>, u64)>,
    pub gate: Arc<LaunchGate>,
    pub input_budget: InputBudget,
    next_input: u64,
    pub thread: Option<JoinHandle<()>>,
    pub finished: Option<(bool, bool, bool)>,
    pub close_deadline: Option<Instant>,
    pub pressure_error: Option<&'static str>,
    pub active_connection: Arc<AtomicU64>,
    pub owner_connection: Arc<AtomicU64>,
    pub output_cursor: Arc<AtomicU64>,
    pub dimensions: Arc<AtomicU32>,
    pub paused: Arc<AtomicBool>,
    /// What a `pipe-tail` child last wrote to stderr.
    pub stderr_tail: StderrTail,
    pub lease_deadline: Instant,
    pub retention: Arc<Mutex<super::retention::RetentionState>>,
    pub orphaned: bool,
    pub skip_before: Option<u64>,
    pub stream_ids: HashSet<String>,
    pub started: bool,
}
struct RuntimeState {
    gate: Arc<LaunchGate>,
    active_connection: Arc<AtomicU64>,
    owner_connection: Arc<AtomicU64>,
    output_cursor: Arc<AtomicU64>,
    dimensions: Arc<AtomicU32>,
    paused: Arc<AtomicBool>,
    retention: Arc<Mutex<super::retention::RetentionState>>,
    retention_budget: Arc<Mutex<super::retention::RetentionBudget>>,
    output_fence: Arc<Mutex<()>>,
    stderr_tail: StderrTail,
}
#[derive(Default)]
pub(crate) struct LaunchGate {
    stopped: AtomicBool,
    connection: Option<(Arc<AtomicU64>, u64)>,
    wake: Arc<Wake>,
}
impl LaunchGate {
    pub fn stop(&self) {
        // The dispatcher must not wait for a potentially blocked CreateProcess.
        // The controller is joined before any retirement proof is published.
        self.stopped.store(true, Ordering::Release);
        self.wake();
    }
    pub fn wake(&self) {
        self.wake.signal();
        notify_output_workers();
    }
    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }
    pub fn create<T>(&self, create: impl FnOnce() -> T) -> Option<T> {
        if !self.can_create() {
            None
        } else {
            Some(create())
        }
    }
    pub fn can_create(&self) -> bool {
        !self.is_stopped()
            && self
                .connection
                .as_ref()
                .is_none_or(|(active, owner)| active.load(Ordering::Acquire) == *owner)
    }
}
impl Controller {
    pub fn spawn(
        execution: Execution,
        launch: (Start, crate::protocol::StartRules),
        job: Job,
        events: super::ControllerEvents,
        active_connection: Arc<AtomicU64>,
        owner_connection: u64,
        retention_sync: (
            Arc<Mutex<super::retention::RetentionBudget>>,
            Arc<Mutex<()>>,
        ),
    ) -> Self {
        let (start, rules) = launch;
        let (retention_budget, output_fence) = retention_sync;
        let (tx, rx) = mpsc::sync_channel(4096);
        let gate = Arc::new(LaunchGate {
            stopped: AtomicBool::new(false),
            connection: Some((active_connection.clone(), owner_connection)),
            wake: Arc::new(Wake::new()),
        });
        let worker_gate = gate.clone();
        let worker_id = execution.clone();
        let output_cursor = Arc::new(AtomicU64::new(0));
        let worker_cursor = output_cursor.clone();
        let retention = Arc::new(Mutex::new(super::retention::RetentionState {
            orphaned: false,
            retained: Some(super::retention::RetainedOutput::new()),
        }));
        let worker_retention = retention.clone();
        let owner = Arc::new(AtomicU64::new(owner_connection));
        let worker_owner = owner.clone();
        let dimensions = Arc::new(AtomicU32::new(
            (u32::from(start.cols) << 16) | u32::from(start.rows),
        ));
        let worker_dimensions = dimensions.clone();
        let paused = Arc::new(AtomicBool::new(false));
        let worker_paused = paused.clone();
        let worker_connection = active_connection.clone();
        let stderr_tail = StderrTail::default();
        let worker_stderr_tail = stderr_tail.clone();
        let thread = thread::spawn(move || {
            let failure_id = worker_id.clone();
            let failure_events = events.clone();
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                run(
                    worker_id,
                    start,
                    job,
                    rx,
                    events,
                    RuntimeState {
                        gate: worker_gate,
                        active_connection: worker_connection,
                        owner_connection: worker_owner,
                        output_cursor: worker_cursor,
                        dimensions: worker_dimensions,
                        paused: worker_paused,
                        retention: worker_retention,
                        retention_budget,
                        output_fence,
                        stderr_tail: worker_stderr_tail,
                    },
                )
            }))
            .is_err()
            {
                let _ = send(
                    &failure_events,
                    &failure_id,
                    EventKind::Finished {
                        retired: false,
                        workers_joined: false,
                        natural_exit: false,
                    },
                );
            }
        });
        let stream_ids = HashSet::from([execution.stream_id.to_ascii_lowercase()]);
        Self {
            terminal: Some(super::LiveTerminal::new(rules)),
            execution,
            tx,
            gate,
            input_budget: InputBudget::default(),
            next_input: 1,
            thread: Some(thread),
            finished: None,
            close_deadline: None,
            pressure_error: None,
            active_connection,
            owner_connection: owner,
            output_cursor,
            dimensions,
            paused,
            stderr_tail,
            lease_deadline: Instant::now() + Duration::from_secs(30),
            retention,
            orphaned: false,
            skip_before: None,
            stream_ids,
            started: false,
        }
    }

    pub fn dispatch(&mut self, action: Action) -> Result<(), ()> {
        let owner = self.owner_connection.load(Ordering::Acquire);
        if self.active_connection.load(Ordering::Acquire) != owner {
            return Err(());
        }
        if let Action::Input { seq, .. } = &action {
            if *seq != self.next_input || self.next_input > MAX_SAFE_INTEGER {
                return Err(());
            }
            self.next_input += 1;
        }
        if self.close_deadline.is_some() {
            return Ok(());
        }
        let permit = match &action {
            Action::Input { bytes, .. } => self.input_budget.reserve(bytes.len()),
            _ => None,
        };
        if matches!(action, Action::Input { .. }) && permit.is_none() {
            self.stop_for_pressure("terminal input budget exhausted");
            return Ok(());
        }
        if matches!(action, Action::Close) {
            self.gate.stop();
            self.close_deadline = Some(Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
        }
        match self.tx.try_send((action, permit, owner)) {
            Ok(()) => self.gate.wake(),
            Err(mpsc::TrySendError::Disconnected(_)) => (),
            Err(mpsc::TrySendError::Full(_)) => {
                self.stop_for_pressure("terminal action queue exhausted");
            }
        }
        Ok(())
    }

    pub fn highest_input_seq(&self) -> u64 {
        self.next_input - 1
    }

    fn stop_for_pressure(&mut self, detail: &'static str) {
        self.gate.stop();
        self.close_deadline
            .get_or_insert_with(|| Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
        self.pressure_error.get_or_insert(detail);
    }
}

// Control events remain strictly ordered and wait for dispatcher room. Output
// never enters this path: its sender retains one unsent frame and retries
// without blocking input handling.
fn send(events: &super::ControllerEvents, id: &Execution, kind: EventKind) -> bool {
    let sent = events
        .queue
        .send(Event {
            execution: id.clone(),
            kind,
        })
        .is_ok();
    events.notify();
    sent
}

fn joined_completion(
    retired: bool,
    exit_sent: bool,
    stop: &AtomicBool,
    input_failed: &AtomicBool,
) -> EventKind {
    EventKind::Finished {
        retired,
        workers_joined: true,
        natural_exit: retired
            && exit_sent
            && !stop.load(Ordering::Acquire)
            && !input_failed.load(Ordering::Acquire),
    }
}

fn run(
    id: Execution,
    start: Start,
    job: Job,
    actions: mpsc::Receiver<(Action, Option<InputPermit>, u64)>,
    events: super::ControllerEvents,
    runtime: RuntimeState,
) {
    let RuntimeState {
        gate,
        active_connection,
        owner_connection,
        output_cursor,
        dimensions,
        paused,
        retention,
        retention_budget,
        output_fence,
        stderr_tail,
    } = runtime;
    let stop = &gate.stopped;
    let mut run = match launch(start, job, &gate) {
        Ok(run) => run,
        Err(failure) => {
            if !stop.load(Ordering::Acquire) {
                let _ = send(
                    &events,
                    &id,
                    EventKind::Error("launch", "terminal launch failed"),
                );
            }
            let _ = send(
                &events,
                &id,
                EventKind::Finished {
                    retired: matches!(failure, LaunchFailure::ConfirmedRetired),
                    workers_joined: true,
                    natural_exit: false,
                },
            );
            return;
        }
    };
    let mut active_job = Some(run.job);
    let Some(creation) = run.creation.clone() else {
        let _ = send(
            &events,
            &id,
            EventKind::Finished {
                retired: false,
                workers_joined: true,
                natural_exit: false,
            },
        );
        return;
    };
    if !send(
        &events,
        &id,
        EventKind::Started {
            pid: run.pid,
            creation,
            cols: run.cols,
            rows: run.rows,
        },
    ) {
        return;
    }
    let input_stop = Arc::new(AtomicBool::new(false));
    let output_stop = Arc::new(AtomicBool::new(false));
    let _stop_output_on_drop = StopOutputOnDrop(output_stop.clone());
    let input_failed = Arc::new(AtomicBool::new(false));
    let (input_tx, input_rx) = mpsc::sync_channel::<InputChunk>(64);
    let (output_tx, output_rx) = mpsc::sync_channel(4);
    let mut input_worker = run.input.take().map(|file| {
        input_thread(
            file,
            input_rx,
            input_stop.clone(),
            input_failed.clone(),
            active_connection.clone(),
            gate.wake.clone(),
        )
    });
    let mut output_worker = run.output.take().map(|file| {
        output_thread(
            file,
            output_tx,
            paused.clone(),
            output_stop.clone(),
            super::retention::OutputTracking {
                active: active_connection.clone(),
                owner: owner_connection.clone(),
                cursor: output_cursor.clone(),
                state: retention.clone(),
                budget: retention_budget.clone(),
                fence: output_fence,
            },
            gate.wake.clone(),
        )
    });
    let _errors = run
        .errors
        .take()
        .map(|file| StderrWorker::spawn(file, stderr_tail));
    let mut input_tx = Some(input_tx);
    let mut pending = PendingInput::default();
    let mut deadline = None;
    let mut closer = None;
    let mut terminated = false;
    let mut termination = None;
    let mut failed = input_worker.is_none() || output_worker.is_none();
    let mut output_eof = false;
    let mut exit_code = None;
    let mut exit_sent = false;
    let mut blocked_output: Option<Event> = None;
    let mut last_connection = active_connection.load(Ordering::Acquire);
    loop {
        let current_connection = active_connection.load(Ordering::Acquire);
        if current_connection != last_connection {
            pending.clear();
            paused.store(false, Ordering::Release);
            notify_output_workers();
            last_connection = current_connection;
        }
        if current_connection != owner_connection.load(Ordering::Acquire) {
            let mut state = retention.lock().unwrap_or_else(|e| e.into_inner());
            if active_connection.load(Ordering::Acquire) != owner_connection.load(Ordering::Acquire)
            {
                if !state.orphaned {
                    let disconnect = output_cursor.load(Ordering::Acquire);
                    if let Some(retained) = state.retained.as_mut() {
                        retained.disconnect_byte = disconnect;
                    }
                    state.orphaned = true;
                }
                blocked_output = None;
            }
        }
        // Natural-exit cleanup starts immediately, but a supervisor that stops
        // reading must still receive every retained frame. Extend only that
        // already-active drain deadline; forced stop and failures stay bounded.
        if deadline.is_some()
            && blocked_output.is_some()
            && exit_code.is_some()
            && !stop.load(Ordering::Acquire)
            && !input_failed.load(Ordering::Acquire)
            && !failed
        {
            deadline = Some(Instant::now() + DRAIN_LIMIT);
        }
        if deadline.is_some_and(|t| Instant::now() >= t) {
            break;
        }
        // A full dispatcher channel must not stop this controller from handling
        // input and controls. Keep at most one output frame and retry it on the
        // next tick; dropping it on stop matches the previous send semantics.
        if let Some(event) = blocked_output.take()
            && !stop.load(Ordering::Acquire)
        {
            match events.queue.try_send(event) {
                Ok(()) => events.notify(),
                Err(mpsc::TrySendError::Full(event)) => blocked_output = Some(event),
                Err(mpsc::TrySendError::Disconnected(_)) => return,
            }
        }
        if stop.load(Ordering::Acquire) || input_failed.load(Ordering::Acquire) || failed {
            deadline.get_or_insert_with(|| Instant::now() + DRAIN_LIMIT);
        }
        if deadline.is_none() {
            match process_exit(run.process.0) {
                Ok(Some(code)) => {
                    exit_code = Some(code);
                    deadline = Some(Instant::now() + DRAIN_LIMIT);
                }
                Ok(None) => (),
                Err(()) => {
                    failed = true;
                    deadline = Some(Instant::now() + DRAIN_LIMIT);
                }
            }
        }
        let mut action_count = 0;
        for _ in 0..32 {
            let Ok((action, permit, connection)) = actions.try_recv() else {
                break;
            };
            action_count += 1;
            if connection != active_connection.load(Ordering::Acquire) {
                continue;
            }
            match action {
                Action::Close => {
                    deadline.get_or_insert_with(|| Instant::now() + DRAIN_LIMIT);
                }
                Action::Input { bytes, .. } if deadline.is_none() => {
                    if permit.is_none() {
                        failed = true;
                        let _ = send(
                            &events,
                            &id,
                            EventKind::Error(
                                "protocol",
                                "invalid terminal input sequence or budget",
                            ),
                        );
                        deadline = Some(Instant::now() + DRAIN_LIMIT);
                    } else if let Some(permit) = permit {
                        pending.push(bytes, permit, connection);
                    }
                }
                Action::Resize { cols, rows } if deadline.is_none() => {
                    if run.pseudo.0.is_some_and(|h| unsafe {
                        ResizePseudoConsole(h, coord(cols, rows)).is_err()
                    }) {
                        failed = true;
                        deadline = Some(Instant::now() + DRAIN_LIMIT);
                    } else {
                        dimensions
                            .store((u32::from(cols) << 16) | u32::from(rows), Ordering::Release);
                    }
                }
                Action::Pause if deadline.is_none() => paused.store(true, Ordering::Release),
                Action::Resume if deadline.is_none() => {
                    paused.store(false, Ordering::Release);
                    notify_output_workers();
                }
                _ => (),
            }
        }
        if deadline.is_none()
            && !pending.is_empty()
            && input_tx
                .as_ref()
                .is_none_or(|tx| pending.drain_to(tx).is_err())
        {
            failed = true;
            deadline = Some(Instant::now() + DRAIN_LIMIT);
        }
        if deadline.is_some() {
            paused.store(false, Ordering::Release);
            notify_output_workers();
            input_stop.store(true, Ordering::Release);
            pending.clear();
            input_tx = None;
            if let Some(t) = &input_worker {
                cancel(t);
            }
            if !terminated {
                terminated = true;
                match active_job
                    .as_ref()
                    .ok_or(())
                    .and_then(|j| j.terminate(Some((run.pid, run.process.0))))
                {
                    Ok(result) => termination = Some(result),
                    Err(()) => failed = true,
                }
                if let Some(hpc) = run.pseudo.0.take() {
                    closer = Some(thread::spawn(move || unsafe {
                        ClosePseudoConsole(hpc);
                    }));
                }
            }
            // On a forced stop (explicit close, retire-orphan, lease expiry, or
            // shutdown), output is already discarded. Unblock `output_worker`
            // even when retention hit its unacknowledged limit so the worker
            // joins cleanly instead of timing out as `unresolved`.
            if stop.load(Ordering::Acquire) {
                output_stop.store(true, Ordering::Release);
                notify_output_workers();
                if let Some(t) = &output_worker {
                    cancel(t);
                }
            }
        }
        let mut output_count = 0;
        if !output_eof && blocked_output.is_none() {
            for _ in 0..4 {
                let item = output_rx.try_recv();
                if item.is_ok() {
                    notify_output_queue();
                }
                match item {
                    Ok(Output::Data { from, bytes: data }) => {
                        output_count += 1;
                        let mut state = retention.lock().unwrap_or_else(|e| e.into_inner());
                        // v4: every byte is retained contiguously from byte
                        // zero, connected or orphaned. Bytes are released
                        // exclusively by host acknowledgement, never by
                        // replay or eviction.
                        if let Some(output) = state.retained.as_mut() {
                            let end = from + data.len() as u64;
                            if end > output.to {
                                if from > output.to {
                                    failed = true;
                                    break;
                                }
                                let skip = (output.to - from) as usize;
                                let mut budget =
                                    retention_budget.lock().unwrap_or_else(|e| e.into_inner());
                                if output
                                    .append(output.to, &data[skip..], &mut budget)
                                    .is_err()
                                {
                                    failed = true;
                                    break;
                                }
                                drop(budget);
                            }
                        }
                        if state.orphaned {
                            continue;
                        }
                        drop(state);
                        // The cursor advances only for frames this controller
                        // owns, so a retained frame stays first in per-execution
                        // order even while its send is deferred.
                        let output = Event {
                            execution: id.clone(),
                            kind: EventKind::Output { from, data },
                        };
                        if stop.load(Ordering::Acquire) {
                            continue;
                        }
                        match events.queue.try_send(output) {
                            Ok(()) => events.notify(),
                            Err(mpsc::TrySendError::Full(output)) => {
                                blocked_output = Some(output);
                                break;
                            }
                            Err(mpsc::TrySendError::Disconnected(_)) => return,
                        }
                    }
                    Ok(Output::Eof) => {
                        output_eof = true;
                        break;
                    }
                    Err(mpsc::TryRecvError::Disconnected)
                        if output_stop.load(Ordering::Acquire) =>
                    {
                        output_eof = true;
                        break;
                    }
                    Ok(Output::Error) | Err(mpsc::TryRecvError::Disconnected) => {
                        output_eof = true;
                        failed = true;
                        break;
                    }
                    Err(mpsc::TryRecvError::Empty) => break,
                }
            }
        }
        if output_eof
            && !exit_sent
            && let Some(code) = exit_code
        {
            if !send(&events, &id, EventKind::Exited(code)) {
                return;
            }
            exit_sent = true;
        }
        failed |= join_finished(&mut input_worker);
        failed |= join_finished(&mut output_worker);
        failed |= join_finished(&mut closer);
        if deadline.is_some()
            && output_eof
            && input_worker.is_none()
            && output_worker.is_none()
            && closer.is_none()
        {
            let status = match (failed, termination.as_ref(), active_job.as_ref()) {
                (true, _, _) => JobCompletion::Failed,
                (false, Some(t), Some(j)) => t.complete_status(j.0),
                _ => JobCompletion::Failed,
            };
            match status {
                JobCompletion::Pending => {}
                JobCompletion::Proven => {
                    let _ = send(
                        &events,
                        &id,
                        joined_completion(true, exit_sent, stop, &input_failed),
                    );
                    return;
                }
                JobCompletion::CaptureMismatchActiveZero => {
                    // All captured handles (including root) signaled and
                    // ActiveProcesses is zero, but job_capture missed a
                    // historic short-lived child. Drop our KILL_ON_JOB_CLOSE
                    // job handle and verify kernel absence instead.
                    let retired = active_job.take().is_some_and(|j| {
                        j.close_and_verify_absent(
                            Some(run.process.0),
                            deadline.unwrap_or_else(Instant::now),
                        )
                    });
                    let _ = send(
                        &events,
                        &id,
                        joined_completion(retired, exit_sent, stop, &input_failed),
                    );
                    return;
                }
                JobCompletion::Failed => {
                    let _ = send(
                        &events,
                        &id,
                        joined_completion(false, exit_sent, stop, &input_failed),
                    );
                    return;
                }
            }
        }
        if deadline.is_some()
            || failed
            || blocked_output.is_some()
            || !pending.is_empty()
            || action_count == 32
            || output_count == 4
        {
            thread::sleep(POLL);
        } else {
            gate.wake.wait(Some(run.process.0));
        }
    }
    output_stop.store(true, Ordering::Release);
    if let Some(t) = &output_worker {
        cancel(t);
    }
    let _ = send(
        &events,
        &id,
        EventKind::Finished {
            retired: false,
            workers_joined: false,
            natural_exit: false,
        },
    );
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::os::windows::io::FromRawHandle;
    use std::time::Duration;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::Pipes::CreatePipe;

    fn test_controller(
        capacity: usize,
    ) -> (
        Controller,
        mpsc::Receiver<(Action, Option<InputPermit>, u64)>,
    ) {
        let (tx, rx) = mpsc::sync_channel(capacity);
        (
            Controller {
                terminal: None,
                execution: Execution {
                    operation_id: "operation".into(),
                    operation_seq: 1,
                    generation_id: "operation".into(),
                    lease_id: "lease".into(),
                    stream_id: "stream".into(),
                },
                tx,
                gate: Arc::new(LaunchGate::default()),
                input_budget: InputBudget::default(),
                next_input: 1,
                thread: None,
                finished: None,
                close_deadline: None,
                pressure_error: None,
                active_connection: Arc::new(AtomicU64::new(1)),
                owner_connection: Arc::new(AtomicU64::new(1)),
                output_cursor: Arc::new(AtomicU64::new(0)),
                dimensions: Arc::new(AtomicU32::new((80 << 16) | 24)),
                paused: Arc::new(AtomicBool::new(false)),
                stderr_tail: StderrTail::default(),
                lease_deadline: Instant::now() + Duration::from_secs(30),
                retention: Arc::new(Mutex::new(
                    super::super::retention::RetentionState::default(),
                )),
                orphaned: false,
                skip_before: None,
                stream_ids: HashSet::from(["stream".into()]),
                started: false,
            },
            rx,
        )
    }

    #[test]
    fn input_failure_after_exit_does_not_count_as_clean_natural_completion() {
        let stop = Arc::new(AtomicBool::new(false));
        let failed = Arc::new(AtomicBool::new(false));
        assert!(matches!(
            joined_completion(true, true, &stop, &failed),
            EventKind::Finished {
                retired: true,
                workers_joined: true,
                natural_exit: true
            }
        ));
        let (mut reader, mut writer) = (HANDLE::default(), HANDLE::default());
        unsafe {
            CreatePipe(&mut reader, &mut writer, None, 0).unwrap();
            CloseHandle(reader).unwrap();
        }
        let pipe = unsafe { File::from_raw_handle(writer.0) };
        let (tx, rx) = mpsc::sync_channel(1);
        let worker = input_thread(
            pipe,
            rx,
            stop.clone(),
            failed.clone(),
            Arc::new(AtomicU64::new(1)),
            Arc::new(Wake::new()),
        );
        let permit = InputBudget::default().reserve(1).unwrap();
        assert!(
            tx.send(InputChunk {
                bytes: vec![1],
                _permit: permit,
                connection: 1,
            })
            .is_ok()
        );
        let deadline = Instant::now() + Duration::from_secs(3);
        while !worker.is_finished() {
            assert!(Instant::now() < deadline, "input worker did not finish");
            thread::sleep(POLL);
        }
        worker.join().unwrap();
        assert!(failed.load(Ordering::Acquire));
        assert!(matches!(
            joined_completion(true, true, &stop, &failed),
            EventKind::Finished {
                retired: true,
                workers_joined: true,
                natural_exit: false
            }
        ));
        assert!(matches!(
            joined_completion(false, true, &stop, &AtomicBool::new(false)),
            EventKind::Finished {
                retired: false,
                workers_joined: true,
                natural_exit: false
            }
        ));
        stop.store(true, Ordering::Release);
        assert!(matches!(
            joined_completion(true, true, &stop, &AtomicBool::new(false)),
            EventKind::Finished {
                retired: true,
                workers_joined: true,
                natural_exit: false
            }
        ));
    }

    #[test]
    fn action_queue_exhaustion_stops_only_its_controller() {
        let (mut first, _rx) = test_controller(1);
        let (mut second, _other_rx) = test_controller(1);
        first.dispatch(Action::Pause).unwrap();
        first.dispatch(Action::Resume).unwrap();
        second.dispatch(Action::Pause).unwrap();
        assert_eq!(
            first.pressure_error,
            Some("terminal action queue exhausted")
        );
        assert!(first.gate.stopped.load(Ordering::Acquire));
        assert!(first.close_deadline.is_some());
        assert!(second.pressure_error.is_none());
        assert!(!second.gate.stopped.load(Ordering::Acquire));
    }

    #[test]
    fn input_budget_exhaustion_releases_queued_permits_when_controller_stops() {
        let (mut controller, rx) = test_controller(128);
        for seq in 1..=64 {
            controller
                .dispatch(Action::Input {
                    seq,
                    bytes: vec![0; 64 * 1024],
                })
                .unwrap();
        }
        assert!(controller.input_budget.reserve(1).is_none());
        assert!(
            controller
                .dispatch(Action::Input {
                    seq: 66,
                    bytes: vec![0]
                })
                .is_err()
        );
        assert!(controller.pressure_error.is_none());
        controller
            .dispatch(Action::Input {
                seq: 65,
                bytes: vec![0],
            })
            .unwrap();
        assert_eq!(
            controller.pressure_error,
            Some("terminal input budget exhausted")
        );
        assert!(controller.gate.stopped.load(Ordering::Acquire));
        drop(rx);
        assert!(controller.input_budget.reserve(4 * 1024 * 1024).is_some());
    }

    #[test]
    fn cancellation_does_not_wait_for_an_inflight_creation() {
        let cancelled = LaunchGate::default();
        cancelled.stop();
        assert!(
            cancelled
                .create(|| panic!("created after cancellation"))
                .is_none()
        );

        let (mut controller, _rx) = test_controller(1);
        let (mut other, _other_rx) = test_controller(1);
        let gate = controller.gate.clone();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let creating = gate.clone();
        let creator = thread::spawn(move || {
            creating.create(|| {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
            })
        });
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let (stopped_tx, stopped_rx) = mpsc::channel();
        let stopper = thread::spawn(move || {
            controller.dispatch(Action::Close).unwrap();
            other.dispatch(Action::Pause).unwrap();
            stopped_tx
                .send(controller.close_deadline.is_some() && !other.gate.is_stopped())
                .unwrap();
        });
        let stopped = stopped_rx.recv_timeout(Duration::from_secs(2));
        release_tx.send(()).unwrap();
        assert!(creator.join().unwrap().is_some());
        stopper.join().unwrap();
        assert!(stopped.unwrap());
        assert!(
            gate.create(|| panic!("created after stop decision"))
                .is_none()
        );
    }
}
