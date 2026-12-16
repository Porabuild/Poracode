//! Single-PTY bridge (`poracode-execd --pty`): one JSON spawn line on
//! stdin, then NDJSON stdout/data frames and NDJSON stdin control frames.
//! Powers uncontrolled and one-shot PTYs without a custody store.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{self, Write};
use std::sync::mpsc;
use std::thread;
#[cfg(windows)]
use std::time::Duration;

use crate::protocol::{Start, StartMode};

enum BridgeEvent {
    Data(Vec<u8>),
    Eof,
    #[cfg(windows)]
    Exited(u32, Option<i32>),
    #[cfg(unix)]
    LeaderExited(io::Result<()>),
    Input(Vec<u8>),
    Resize(u16, u16),
    #[cfg_attr(windows, allow(dead_code))]
    Kill(i32),
    StdinDone,
}

fn emit(value: Value) -> bool {
    let mut stdout = io::stdout().lock();
    writeln!(stdout, "{value}").is_ok() && stdout.flush().is_ok()
}

fn read_line() -> Option<String> {
    let mut line = String::new();
    match io::stdin().read_line(&mut line) {
        Ok(0) => None,
        Ok(_) => Some(line),
        Err(_) => None,
    }
}

fn parse_start(line: &str) -> Option<Start> {
    let value: Value = serde_json::from_str(line.trim()).ok()?;
    let object = value.as_object()?;
    let command = object.get("command")?.as_str()?.to_owned();
    let args = object
        .get("args")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<String>>()
        })
        .unwrap_or_default();
    let cwd = object
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| ".".to_owned());
    let mut env = BTreeMap::new();
    if let Some(map) = object.get("env").and_then(Value::as_object) {
        for (name, val) in map {
            if let Some(text) = val.as_str() {
                env.insert(name.clone(), text.to_owned());
            }
        }
    }
    let cols = dimension(object.get("cols"), 80);
    let rows = dimension(object.get("rows"), 24);
    Some(Start {
        command,
        args,
        cwd,
        env,
        cols,
        rows,
        mode: StartMode::Pty,
    })
}

fn dimension(value: Option<&Value>, fallback: u16) -> u16 {
    value
        .and_then(Value::as_u64)
        .filter(|n| *n >= 1 && *n <= 32767)
        .map(|n| n as u16)
        .unwrap_or(fallback)
}

fn parse_signal(value: Option<&Value>) -> i32 {
    match value {
        Some(Value::Number(number)) => number.as_i64().unwrap_or(15) as i32,
        Some(Value::String(name)) => signal_number(name),
        _ => 15,
    }
}

#[cfg(unix)]
fn signal_number(name: &str) -> i32 {
    match name.to_ascii_uppercase().as_str() {
        "SIGHUP" | "HUP" => libc::SIGHUP,
        "SIGINT" | "INT" => libc::SIGINT,
        "SIGQUIT" | "QUIT" => libc::SIGQUIT,
        "SIGABRT" | "ABRT" => libc::SIGABRT,
        "SIGKILL" | "KILL" => libc::SIGKILL,
        "SIGTERM" | "TERM" => libc::SIGTERM,
        "SIGUSR1" | "USR1" => libc::SIGUSR1,
        "SIGUSR2" | "USR2" => libc::SIGUSR2,
        "SIGCONT" | "CONT" => libc::SIGCONT,
        "SIGSTOP" | "STOP" => libc::SIGSTOP,
        _ => libc::SIGTERM,
    }
}

#[cfg(windows)]
fn signal_number(name: &str) -> i32 {
    match name.to_ascii_uppercase().as_str() {
        "SIGKILL" | "KILL" => 9,
        _ => 15,
    }
}

#[cfg(not(any(unix, windows)))]
fn signal_number(_name: &str) -> i32 {
    15
}

fn stdin_thread(events: mpsc::Sender<BridgeEvent>) {
    thread::spawn(move || {
        while let Some(line) = read_line() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            let Some(kind) = value.get("type").and_then(Value::as_str) else {
                continue;
            };
            let event = match kind {
                "input" => value
                    .get("data")
                    .and_then(Value::as_str)
                    .and_then(|data| STANDARD.decode(data).ok().map(BridgeEvent::Input)),
                "resize" => {
                    let cols = dimension(value.get("cols"), 80);
                    let rows = dimension(value.get("rows"), 24);
                    Some(BridgeEvent::Resize(cols, rows))
                }
                "kill" if value.get("signal").is_none() => Some(BridgeEvent::StdinDone),
                "kill" => Some(BridgeEvent::Kill(parse_signal(value.get("signal")))),
                _ => None,
            };
            if let Some(event) = event
                && events.send(event).is_err()
            {
                return;
            }
        }
        let _ = events.send(BridgeEvent::StdinDone);
    });
}

fn exit_frame(code: u32, signal: Option<i32>) -> Value {
    match signal {
        Some(signal) => json!({"type":"exit","exitCode":code,"signal":signal}),
        None => json!({"type":"exit","exitCode":code}),
    }
}

// Observe exit without reaping. The event loop owns both signalling and
// reaping, so even a late retirement deadline cannot target a recycled PID.
#[cfg(unix)]
fn observe_exit(pid: u32) -> io::Result<()> {
    let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::uninit();
    loop {
        // SAFETY: waitid writes siginfo_t to the supplied storage. WNOWAIT
        // leaves our child waitable until wait_for_pid in the owner loop.
        if unsafe {
            libc::waitid(
                libc::P_PID,
                pid,
                info.as_mut_ptr(),
                libc::WEXITED | libc::WNOWAIT,
            )
        } == 0
        {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

#[cfg(unix)]
pub fn run() -> bool {
    use crate::posix_runtime::{KILL_ESCALATION, kill_group, wait_for_pid};
    use std::io::Read;
    use std::time::Instant;

    let Some(first) = read_line() else {
        return false;
    };
    let Some(start) = parse_start(&first) else {
        return false;
    };
    let spawned = match crate::posix_runtime::spawn_posix_pty(&start) {
        Ok(spawned) => spawned,
        Err(()) => return false,
    };
    let pid = spawned.pid;
    let Ok(mut reader) = spawned.master.try_clone() else {
        crate::posix_runtime::kill_group(pid, libc::SIGKILL);
        return false;
    };
    let mut master = spawned.master;
    if !emit(json!({"type":"started","pid":pid})) {
        crate::posix_runtime::kill_group(pid, libc::SIGKILL);
        return false;
    }
    let (tx, rx) = mpsc::channel::<BridgeEvent>();
    {
        let events = tx.clone();
        thread::spawn(move || {
            let mut buffer = vec![0u8; 16 * 1024];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(n) => {
                        if events
                            .send(BridgeEvent::Data(buffer[..n].to_vec()))
                            .is_err()
                        {
                            return;
                        }
                    }
                    Err(error) if error.raw_os_error() == Some(libc::EINTR) => continue,
                    Err(_) => break,
                }
            }
            let _ = events.send(BridgeEvent::Eof);
        });
    }
    {
        let events = tx.clone();
        thread::spawn(move || {
            let _ = events.send(BridgeEvent::LeaderExited(observe_exit(pid)));
        });
    }
    stdin_thread(tx);
    let mut pending_exit: Option<(u32, Option<i32>)> = None;
    let mut eof = false;
    let mut retiring = false;
    let mut deadline: Option<Instant> = None;
    loop {
        // Check before polling even with a continuously readable output stream.
        let event = if let Some(at) = deadline {
            let remaining = at.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                kill_group(pid, libc::SIGKILL);
                deadline = None;
                continue;
            }
            match rx.recv_timeout(remaining) {
                Ok(event) => event,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => return false,
            }
        } else {
            match rx.recv() {
                Ok(event) => event,
                Err(_) => return pending_exit.is_some(),
            }
        };
        match event {
            BridgeEvent::Data(data) => {
                if !data.is_empty() && !emit(json!({"type":"data","data":STANDARD.encode(&data)})) {
                    if pending_exit.is_none() {
                        kill_group(pid, libc::SIGKILL);
                        wait_for_pid(pid as i32);
                    }
                    return false;
                }
            }
            BridgeEvent::Input(data) => {
                let _ = master.write_all(&data);
                let _ = master.flush();
            }
            BridgeEvent::Resize(cols, rows) => {
                use std::os::unix::io::AsRawFd;
                crate::posix_runtime::set_winsize(master.as_raw_fd(), cols, rows);
            }
            BridgeEvent::Kill(signal) => {
                // Explicit signals are forwarded exactly as requested.
                if pending_exit.is_none() {
                    kill_group(pid, signal);
                }
            }
            BridgeEvent::StdinDone => {
                if !retiring && pending_exit.is_none() {
                    // Interactive shells ignore TERM. Hang up the terminal so
                    // the shell can save history and notify its own jobs.
                    retiring = true;
                    kill_group(pid, libc::SIGHUP);
                    deadline = Some(Instant::now() + KILL_ESCALATION);
                }
            }
            BridgeEvent::Eof => {
                eof = true;
                if let Some((code, signal)) = pending_exit {
                    return emit(exit_frame(code, signal));
                }
            }
            BridgeEvent::LeaderExited(result) => {
                if result.is_err() {
                    return false;
                }
                deadline = None;
                // The unreaped leader still reserves the process group id.
                // Close any remaining group members holding the slave open.
                kill_group(pid, libc::SIGKILL);
                let (code, signal) = wait_for_pid(pid as i32);
                pending_exit = Some((code, signal));
                if eof {
                    return emit(exit_frame(code, signal));
                }
            }
        }
    }
}

#[cfg(windows)]
pub fn run() -> bool {
    use crate::windows_runtime::execution::LaunchGate;
    use crate::windows_runtime::pty::{coord, create_job, launch, process_exit, terminate_job};
    use std::io::Read;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Console::{ClosePseudoConsole, ResizePseudoConsole};

    struct SendHandle(HANDLE);
    // Safety: Windows process handles are kernel handles valid across threads
    // within the owning process; `run.process` stays alive for the bridge call.
    unsafe impl Send for SendHandle {}

    let Some(first) = read_line() else {
        return false;
    };
    let Some(start) = parse_start(&first) else {
        return false;
    };
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let job_name = format!(
        "Local\\poracode-execd-bridge-{}-{stamp}",
        std::process::id()
    );
    let job = match create_job(&job_name) {
        Ok(job) => job,
        Err(()) => return false,
    };
    let gate = LaunchGate::default();
    let mut run = match launch(start, job, &gate) {
        Ok(run) => run,
        Err(_) => return false,
    };
    let pid = run.pid;
    let process_handle = run.process.0;
    let mut input = run.input.take();
    let mut output = run.output.take();
    if !emit(json!({"type":"started","pid":pid})) {
        let _ = terminate_job(run.job.0, Some((pid, process_handle)));
        return false;
    }
    let (tx, rx) = mpsc::channel::<BridgeEvent>();
    if let Some(mut reader) = output.take() {
        let events = tx.clone();
        thread::spawn(move || {
            let mut buffer = vec![0u8; 16 * 1024];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(n) => {
                        if events
                            .send(BridgeEvent::Data(buffer[..n].to_vec()))
                            .is_err()
                        {
                            return;
                        }
                    }
                    Err(_) => break,
                }
            }
            let _ = events.send(BridgeEvent::Eof);
        });
    }
    {
        let events = tx.clone();
        let watched_handle = SendHandle(process_handle);
        thread::spawn(move || {
            let watched = watched_handle;
            loop {
                match process_exit(watched.0) {
                    Ok(Some(code)) => {
                        let _ = events.send(BridgeEvent::Exited(code, None));
                        break;
                    }
                    Ok(None) => thread::sleep(Duration::from_millis(10)),
                    Err(()) => {
                        let _ = events.send(BridgeEvent::Exited(1, None));
                        break;
                    }
                }
            }
        });
    }
    stdin_thread(tx);
    let mut pending_exit: Option<(u32, Option<i32>)> = None;
    let mut eof = false;
    let mut stdin_done = false;
    loop {
        let event = match rx.recv() {
            Ok(event) => event,
            Err(_) => return pending_exit.is_some(),
        };
        match event {
            BridgeEvent::Data(data) => {
                if !data.is_empty() && !emit(json!({"type":"data","data":STANDARD.encode(&data)})) {
                    let _ = terminate_job(run.job.0, Some((pid, process_handle)));
                    return false;
                }
            }
            BridgeEvent::Input(data) => {
                if let Some(file) = input.as_mut() {
                    let _ = file.write_all(&data);
                }
            }
            BridgeEvent::Resize(cols, rows) => {
                if let Some(handle) = run.pseudo.0 {
                    let _ = unsafe { ResizePseudoConsole(handle, coord(cols, rows)) };
                }
            }
            BridgeEvent::Kill(_) | BridgeEvent::StdinDone => {
                if !stdin_done || matches!(event, BridgeEvent::Kill(_)) {
                    stdin_done = true;
                    let _ = terminate_job(run.job.0, Some((pid, process_handle)));
                }
            }
            BridgeEvent::Eof => {
                eof = true;
                if let Some((code, signal)) = pending_exit {
                    return emit(exit_frame(code, signal));
                }
            }
            BridgeEvent::Exited(code, signal) => {
                pending_exit = Some((code, signal));
                if eof {
                    return emit(exit_frame(code, signal));
                }
                // Output reaches EOF only once the pseudoconsole is closed and
                // no descendant holds the console. ClosePseudoConsole can block
                // until the reader drains the output, so it runs off-thread.
                let _ = terminate_job(run.job.0, Some((pid, process_handle)));
                if let Some(handle) = run.pseudo.0.take() {
                    thread::spawn(move || unsafe {
                        ClosePseudoConsole(handle);
                    });
                }
            }
        }
    }
}

#[cfg(not(any(unix, windows)))]
pub fn run() -> bool {
    false
}
