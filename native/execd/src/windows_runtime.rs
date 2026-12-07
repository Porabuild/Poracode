//! Windows ConPTY lifecycle and bounded retirement.
mod input;
mod pty;
mod workers;

use crate::protocol::{Identity, Machine, Request, State};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use input::{InputBudget, InputChunk, PendingInput};
use pty::{LaunchFailure, Running, coord, job_empty, launch, process_exit};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use uuid::Uuid;
use windows::Win32::System::Console::{ClosePseudoConsole, ResizePseudoConsole};
use windows::Win32::System::JobObjects::TerminateJobObject;
use workers::{
    Control, Output, WriteItem, cancel, control_thread, input_thread, join_finished, output_thread,
    writer_thread,
};

const DRAIN_LIMIT: Duration = Duration::from_secs(5);
const POLL: Duration = Duration::from_millis(5);

fn queue(pending: &mut VecDeque<WriteItem>, identity: &Identity, kind: &str, fields: Value) {
    let mut bytes = identity.frame(kind, fields).to_string().into_bytes();
    bytes.push(b'\n');
    pending.push_back(WriteItem::Frame(bytes));
}

pub fn serve(identity: Identity) -> bool {
    let stop_control = Arc::new(AtomicBool::new(false));
    let stop_input = Arc::new(AtomicBool::new(false));
    let stop_output = Arc::new(AtomicBool::new(false));
    let paused = Arc::new(AtomicBool::new(false));
    let input_failed = Arc::new(AtomicBool::new(false));
    let writer_failed = Arc::new(AtomicBool::new(false));
    let writer_done = Arc::new(AtomicBool::new(false));
    let (control_tx, control_rx) = mpsc::sync_channel(8);
    let mut control = Some(control_thread(
        identity.clone(),
        control_tx,
        stop_control.clone(),
        InputBudget::default(),
    ));
    let (write_tx, write_rx) = mpsc::sync_channel(8);
    let mut writer = Some(writer_thread(
        write_rx,
        writer_failed.clone(),
        writer_done.clone(),
    ));
    let mut pending = VecDeque::new();
    queue(
        &mut pending,
        &identity,
        "ready",
        json!({"executorVersion":env!("CARGO_PKG_VERSION"), "protocolVersion":1, "platform":crate::platform(), "arch":crate::arch(), "pid":std::process::id(), "bootId":Uuid::new_v4().to_string(), "capabilities":["windows-conpty-v1"]}),
    );
    let mut machine = Machine::new();
    let mut startup: Option<mpsc::Receiver<Result<Running, LaunchFailure>>> = None;
    let mut startup_worker: Option<JoinHandle<()>> = None;
    let mut running: Option<Running> = None;
    let mut input_tx: Option<mpsc::SyncSender<InputChunk>> = None;
    let mut pending_input = PendingInput::default();
    let mut input_worker: Option<JoinHandle<()>> = None;
    let mut output_worker: Option<JoinHandle<()>> = None;
    let mut output_rx: Option<mpsc::Receiver<Output>> = None;
    let mut closer: Option<JoinHandle<()>> = None;
    let mut deadline: Option<Instant> = None;
    let mut output_eof = true;
    let mut exit_code: Option<u32> = None;
    let mut exit_sent = false;
    let mut cursor = 0u64;
    let mut fatal = false;
    let mut retirement_failed = false;
    let mut retired_queued = false;
    let mut terminated = false;

    loop {
        if let Some(limit) = deadline
            && Instant::now() >= limit
        {
            return false;
        }
        if writer_failed.load(Ordering::Acquire) && deadline.is_none() {
            fatal = true;
            machine.state = State::Retiring;
            deadline = Some(Instant::now() + DRAIN_LIMIT);
        }
        if let Some(run) = &running
            && machine.state == State::Running
        {
            match process_exit(run.process.0) {
                Ok(Some(code)) => {
                    exit_code = Some(code);
                    machine.natural_exit();
                    deadline = Some(Instant::now() + DRAIN_LIMIT);
                }
                Ok(None) => (),
                Err(()) => {
                    fatal = true;
                    queue(
                        &mut pending,
                        &identity,
                        "error",
                        json!({"code":"control","detail":"process observation failed"}),
                    );
                    machine.state = State::Retiring;
                    deadline = Some(Instant::now() + DRAIN_LIMIT);
                }
            }
        }
        if input_failed.load(Ordering::Acquire) && machine.state == State::Running {
            fatal = true;
            queue(
                &mut pending,
                &identity,
                "error",
                json!({"code":"control","detail":"terminal input failed"}),
            );
            machine.state = State::Retiring;
            deadline = Some(Instant::now() + DRAIN_LIMIT);
        }
        for _ in 0..16 {
            let event = match control_rx.try_recv() {
                Ok(e) => e,
                Err(_) => break,
            };
            match event {
                Control::Eof => {
                    if deadline.is_none() {
                        machine.state = State::Retiring;
                        deadline = Some(Instant::now() + DRAIN_LIMIT);
                    }
                }
                Control::Protocol | Control::Transport => {
                    if !fatal {
                        queue(
                            &mut pending,
                            &identity,
                            "error",
                            json!({"code":if matches!(event, Control::Protocol) { "protocol" } else { "transport" },"detail":"invalid or unavailable control stream"}),
                        );
                    }
                    fatal = true;
                    machine.state = State::Retiring;
                    deadline.get_or_insert_with(|| Instant::now() + DRAIN_LIMIT);
                }
                Control::Request(req, permit) => {
                    if machine.accept(&req).is_err() {
                        if !fatal {
                            queue(
                                &mut pending,
                                &identity,
                                "error",
                                json!({"code":"protocol","detail":"invalid request or state"}),
                            );
                        }
                        fatal = true;
                        machine.state = State::Retiring;
                        deadline.get_or_insert_with(|| Instant::now() + DRAIN_LIMIT);
                        continue;
                    }
                    match req {
                        Request::Start(start) => {
                            let (tx, rx) = mpsc::sync_channel(1);
                            startup = Some(rx);
                            startup_worker = Some(thread::spawn(move || {
                                let _ = tx.send(launch(start));
                            }));
                        }
                        Request::Close => {
                            deadline.get_or_insert_with(|| Instant::now() + DRAIN_LIMIT);
                        }
                        Request::Input { bytes, .. } if machine.state == State::Running => {
                            if let Some(permit) = permit {
                                pending_input.push(bytes, permit);
                            } else {
                                if !fatal {
                                    queue(
                                        &mut pending,
                                        &identity,
                                        "error",
                                        json!({"code":"protocol","detail":"terminal input limit exceeded"}),
                                    );
                                }
                                fatal = true;
                                machine.state = State::Retiring;
                                deadline.get_or_insert_with(|| Instant::now() + DRAIN_LIMIT);
                            }
                        }
                        Request::Resize { cols, rows } if machine.state == State::Running => {
                            let result = running
                                .as_ref()
                                .and_then(|r| r.pseudo.0)
                                .ok_or(())
                                .and_then(|h| unsafe {
                                    ResizePseudoConsole(h, coord(cols, rows)).map_err(|_| ())
                                });
                            if result.is_err() {
                                if !fatal {
                                    queue(
                                        &mut pending,
                                        &identity,
                                        "error",
                                        json!({"code":"control","detail":"terminal resize failed"}),
                                    );
                                }
                                fatal = true;
                                machine.state = State::Retiring;
                                deadline.get_or_insert_with(|| Instant::now() + DRAIN_LIMIT);
                            }
                        }
                        Request::Pause if machine.state == State::Running => {
                            paused.store(true, Ordering::Release)
                        }
                        Request::Resume if machine.state == State::Running => {
                            paused.store(false, Ordering::Release)
                        }
                        _ => (),
                    }
                }
            }
        }
        if machine.state == State::Running
            && !pending_input.is_empty()
            && input_tx
                .as_ref()
                .is_none_or(|tx| pending_input.drain_to(tx).is_err())
        {
            if !fatal {
                queue(
                    &mut pending,
                    &identity,
                    "error",
                    json!({"code":"control","detail":"terminal input unavailable"}),
                );
            }
            fatal = true;
            machine.state = State::Retiring;
            deadline.get_or_insert_with(|| Instant::now() + DRAIN_LIMIT);
        }
        if let Some(rx) = &startup {
            match rx.try_recv() {
                Ok(Ok(mut run)) => {
                    startup = None;
                    let (tx, rx) = mpsc::sync_channel(4);
                    if let Some(output) = run.output.take() {
                        output_worker = Some(output_thread(
                            output,
                            tx,
                            paused.clone(),
                            stop_output.clone(),
                        ));
                        output_rx = Some(rx);
                        output_eof = false;
                    }
                    let (tx, rx) = mpsc::sync_channel(64);
                    if let Some(input) = run.input.take() {
                        input_worker = Some(input_thread(
                            input,
                            rx,
                            stop_input.clone(),
                            input_failed.clone(),
                        ));
                        input_tx = Some(tx);
                    }
                    if machine.state == State::Starting {
                        machine.state = State::Running;
                    }
                    let mut started = json!({"pid":run.pid, "cols":run.cols, "rows":run.rows, "outputByteCursor":0});
                    if let Some(ticks) = &run.creation {
                        started["creationTicks"] = json!(ticks);
                    }
                    queue(&mut pending, &identity, "started", started);
                    running = Some(run);
                }
                Ok(Err(failure)) => {
                    startup = None;
                    retirement_failed |= matches!(failure, LaunchFailure::Unconfirmed);
                    if !fatal {
                        queue(
                            &mut pending,
                            &identity,
                            "error",
                            json!({"code":"launch","detail":"terminal launch failed"}),
                        );
                    }
                    fatal = true;
                    machine.state = State::Retiring;
                    deadline.get_or_insert_with(|| Instant::now() + DRAIN_LIMIT);
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    startup = None;
                    retirement_failed = true;
                    if !fatal {
                        queue(
                            &mut pending,
                            &identity,
                            "error",
                            json!({"code":"launch", "detail":"terminal launch failed"}),
                        );
                    }
                    fatal = true;
                    machine.state = State::Retiring;
                    deadline.get_or_insert_with(|| Instant::now() + DRAIN_LIMIT);
                }
                Err(mpsc::TryRecvError::Empty) => (),
            }
        }
        if matches!(machine.state, State::Exited | State::Retiring) {
            paused.store(false, Ordering::Release);
            stop_input.store(true, Ordering::Release);
            pending_input.clear();
            input_tx = None;
            if let Some(t) = &input_worker {
                cancel(t);
            }
            if let Some(run) = &mut running
                && !terminated
            {
                terminated = true;
                if unsafe { TerminateJobObject(run.job.0, 1) }.is_err() {
                    retirement_failed = true;
                }
                if let Some(hpc) = run.pseudo.0.take() {
                    closer = Some(thread::spawn(move || unsafe {
                        ClosePseudoConsole(hpc);
                    }));
                }
            }
        }
        while pending.len() < 8 {
            let Some(rx) = &output_rx else {
                break;
            };
            match rx.try_recv() {
                Ok(Output::Data(data)) => {
                    let Some(to) = cursor
                        .checked_add(data.len() as u64)
                        .filter(|n| *n <= 9_007_199_254_740_991)
                    else {
                        fatal = true;
                        machine.state = State::Retiring;
                        deadline.get_or_insert_with(|| Instant::now() + DRAIN_LIMIT);
                        break;
                    };
                    queue(
                        &mut pending,
                        &identity,
                        "output",
                        json!({"fromByte":cursor,"toByte":to,"data":STANDARD.encode(data)}),
                    );
                    cursor = to;
                }
                Ok(Output::Eof) => {
                    output_eof = true;
                    output_rx = None;
                }
                Ok(Output::Error) | Err(mpsc::TryRecvError::Disconnected) => {
                    output_rx = None;
                    output_eof = true;
                    if !fatal {
                        queue(
                            &mut pending,
                            &identity,
                            "error",
                            json!({"code":"transport","detail":"terminal output failed"}),
                        );
                    }
                    fatal = true;
                    machine.state = State::Retiring;
                    deadline.get_or_insert_with(|| Instant::now() + DRAIN_LIMIT);
                }
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }
        if output_eof
            && !exit_sent
            && let Some(code) = exit_code
        {
            queue(&mut pending, &identity, "exited", json!({"exitCode":code}));
            exit_sent = true;
        }
        retirement_failed |= join_finished(&mut startup_worker);
        retirement_failed |= join_finished(&mut input_worker);
        retirement_failed |= join_finished(&mut output_worker);
        retirement_failed |= join_finished(&mut closer);
        if deadline.is_some()
            && startup.is_none()
            && startup_worker.is_none()
            && output_eof
            && output_worker.is_none()
            && input_worker.is_none()
            && closer.is_none()
        {
            stop_control.store(true, Ordering::Release);
            if let Some(t) = &control {
                cancel(t);
            }
            retirement_failed |= join_finished(&mut control);
            let empty = match &running {
                Some(run) => match job_empty(run.job.0) {
                    Ok(value) => value,
                    Err(()) => {
                        retirement_failed = true;
                        false
                    }
                },
                None => true,
            };
            if empty && control.is_none() && !retired_queued {
                if retirement_failed {
                    return false;
                }
                machine.state = State::Retired;
                queue(&mut pending, &identity, "retired", json!({}));
                pending.push_back(WriteItem::Finish);
                retired_queued = true;
            }
        }
        while let Some(item) = pending.pop_front() {
            match write_tx.try_send(item) {
                Ok(()) => (),
                Err(mpsc::TrySendError::Full(item)) => {
                    pending.push_front(item);
                    break;
                }
                Err(mpsc::TrySendError::Disconnected(_)) => {
                    writer_failed.store(true, Ordering::Release);
                    break;
                }
            }
        }
        if retired_queued && writer_done.load(Ordering::Acquire) {
            if let Some(t) = writer.take()
                && t.join().is_err()
            {
                return false;
            }
            return !fatal;
        }
        thread::sleep(POLL);
    }
}
