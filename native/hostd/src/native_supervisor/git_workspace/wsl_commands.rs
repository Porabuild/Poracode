//! A lasting connection into each WSL distribution for short Git commands.
//!
//! Starting `wsl.exe` takes far longer than the commands themselves, so the
//! `poracode-wslexec` helper takes them over one pipe. It ends with its input.

#![cfg_attr(not(windows), allow(dead_code))]

use super::*;

const OPEN_TIMEOUT: Duration = Duration::from_secs(10);
/// WSL never shuts down a distribution that something is connected to.
const IDLE_CLOSE: Duration = Duration::from_secs(60);
/// Added to a command's own timeout, which the helper enforces.
const REPLY_GRACE: Duration = Duration::from_secs(5);
// The helper's limits.
const MAX_INPUT_BYTES: usize = 1024 * 1024;
const MAX_REQUEST_BYTES: usize = 2 * 1024 * 1024;
const MAX_REPLY_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Debug, PartialEq)]
pub(super) enum Failure {
    /// Git was not started, so the command can still run another way.
    NotRun,
    TimedOut,
    /// Git may have run. The command must not be repeated.
    Lost(String),
}

#[derive(Debug, PartialEq)]
pub(super) struct Finished {
    pub(super) code: i32,
    pub(super) stdout: String,
    pub(super) stderr: String,
}

struct State {
    waiting: HashMap<String, SyncSender<Value>>,
    last_used: Instant,
    closed: bool,
}

pub(super) struct Connection {
    input: Mutex<Option<Box<dyn Write + Send>>>,
    state: Mutex<State>,
    changed: Condvar,
    child: Mutex<Option<Child>>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

fn read_frame(reader: &mut impl BufRead, limit: u64) -> Option<Value> {
    let mut line = Vec::new();
    reader.take(limit).read_until(b'\n', &mut line).ok()?;
    line.ends_with(b"\n")
        .then(|| serde_json::from_slice(&line).ok())?
}

impl Connection {
    /// Waits for the helper's greeting on `output`.
    pub(super) fn open(
        output: impl Read + Send + 'static,
        input: impl Write + Send + 'static,
        child: Option<Child>,
        idle_close: Duration,
    ) -> Result<Arc<Self>, String> {
        let connection = Arc::new(Self {
            input: Mutex::new(Some(Box::new(input))),
            state: Mutex::new(State {
                waiting: HashMap::new(),
                last_used: Instant::now(),
                closed: false,
            }),
            changed: Condvar::new(),
            child: Mutex::new(child),
        });
        let (greeted, greeting) = mpsc::sync_channel(1);
        let reading = Arc::clone(&connection);
        let reader = thread::Builder::new()
            .name("poracode-wsl-commands".into())
            .spawn(move || {
                let mut output = BufReader::new(output);
                let hello = read_frame(&mut output, 4096).unwrap_or_default();
                let valid = hello["mode"] == "commands" && hello["protocolVersion"] == 1;
                let _ = greeted.send(valid);
                while valid && let Some(reply) = read_frame(&mut output, MAX_REPLY_BYTES) {
                    reading.deliver(reply);
                }
                reading.close();
            });
        let valid = reader.is_ok() && greeting.recv_timeout(OPEN_TIMEOUT) == Ok(true);
        let idle = Arc::clone(&connection);
        let closer = move || idle.close_when_idle(idle_close);
        if !valid
            || thread::Builder::new()
                .name("poracode-wsl-idle".into())
                .spawn(closer)
                .is_err()
        {
            connection.close();
            return Err("The WSL command helper did not start.".into());
        }
        Ok(connection)
    }

    fn deliver(&self, reply: Value) {
        let mut state = lock(&self.state);
        state.last_used = Instant::now();
        let waiter = reply["id"].as_str().and_then(|id| state.waiting.remove(id));
        drop(state);
        self.changed.notify_all();
        if let Some(waiter) = waiter {
            let _ = waiter.send(reply);
        }
    }

    fn close_when_idle(&self, idle_close: Duration) {
        let mut state = lock(&self.state);
        while !state.closed {
            let left = idle_close.saturating_sub(state.last_used.elapsed());
            if state.waiting.is_empty() && left.is_zero() {
                // Under the lock, so no command can slip in before the close.
                state.closed = true;
                break;
            }
            let left = left.max(Duration::from_millis(10));
            state = self
                .changed
                .wait_timeout(state, left)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
        drop(state);
        self.close();
    }

    pub(super) fn is_closed(&self) -> bool {
        lock(&self.state).closed
    }

    /// Commands still running end with the helper; their callers get `Lost`.
    pub(super) fn close(&self) {
        let waiting = {
            let mut state = lock(&self.state);
            state.closed = true;
            std::mem::take(&mut state.waiting)
        };
        drop(waiting);
        self.changed.notify_all();
        if let Some(mut child) = lock(&self.child).take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        lock(&self.input).take();
    }

    pub(super) fn git(
        &self,
        cwd: &str,
        args: &[String],
        env: &[(&str, &str)],
        input: Option<&str>,
        timeout: Duration,
    ) -> Result<Finished, Failure> {
        if input.is_some_and(|input| input.len() > MAX_INPUT_BYTES) {
            return Err(Failure::NotRun);
        }
        let env: Map<String, Value> = env
            .iter()
            .map(|(key, value)| ((*key).to_owned(), json!(value)))
            .collect();
        let mut body = json!({
            "cwd": cwd,
            "args": args,
            "env": env,
            "timeoutMs": timeout.as_millis() as u64,
        });
        if let Some(input) = input {
            body["input"] = json!(input);
        }
        let id = Uuid::new_v4().to_string();
        let mut request = json!({ "id": id, "op": "/v1/git/exec", "body": body }).to_string();
        request.push('\n');
        if request.len() > MAX_REQUEST_BYTES {
            return Err(Failure::NotRun);
        }
        let (send, reply) = mpsc::sync_channel(1);
        {
            let mut state = lock(&self.state);
            if state.closed {
                return Err(Failure::NotRun);
            }
            state.waiting.insert(id, send);
        }
        let written = lock(&self.input).as_mut().is_some_and(|input| {
            input
                .write_all(request.as_bytes())
                .and_then(|()| input.flush())
                .is_ok()
        });
        if !written {
            // The helper runs only complete lines.
            self.close();
            return Err(Failure::NotRun);
        }
        match reply.recv_timeout(timeout + REPLY_GRACE) {
            Ok(reply) => finished(reply),
            Err(RecvTimeoutError::Timeout) => {
                self.close();
                Err(Failure::TimedOut)
            }
            Err(RecvTimeoutError::Disconnected) => Err(Failure::Lost(
                "The connection to WSL closed while Git was running.".into(),
            )),
        }
    }
}

fn finished(reply: Value) -> Result<Finished, Failure> {
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    if reply["ok"] != true {
        return Err(if reply["code"] == "EOVERFLOW" {
            Failure::Lost(text(&reply["message"]))
        } else {
            Failure::NotRun
        });
    }
    let result = &reply["data"];
    let finished = Finished {
        code: result["exitCode"]
            .as_i64()
            .and_then(|code| i32::try_from(code).ok())
            .unwrap_or(1),
        stdout: text(&result["stdout"]),
        stderr: text(&result["stderr"]),
    };
    let error = result["error"].as_str().unwrap_or_default();
    if result["timedOut"] == true {
        Err(Failure::TimedOut)
    } else if error.is_empty() || error.starts_with("Command failed with exit code") {
        Ok(finished)
    } else if error == "maxBuffer exceeded" || error.starts_with("failed to observe") {
        Err(Failure::Lost(error.to_owned()))
    } else {
        // Git or its folder is missing: `wsl.exe` words that for the user.
        Err(Failure::NotRun)
    }
}

/// Runs a Git command over the distribution's connection, opening one first if
/// needed. `None` when the command has to start `wsl.exe` itself.
#[cfg(windows)]
pub(super) fn run_git(
    distro: &str,
    cwd: &str,
    args: &[String],
    env: &[(&str, &str)],
    opts: &GitExecOptions<'_>,
) -> Option<Result<(ExitStatus, String, String), GitCommandError>> {
    use std::os::windows::process::ExitStatusExt;

    let error = |message: String| GitCommandError {
        command: args.first().cloned().unwrap_or_default(),
        code: None,
        stdout: String::new(),
        stderr: String::new(),
        message,
    };
    let connection = connections::get(distro)?;
    match connection.git(cwd, args, env, opts.stdin_input, opts.timeout) {
        Ok(done) if done.stdout.len() > opts.max_buffer => Some(Err(error(format!(
            "Git output exceeded the {}-byte limit",
            opts.max_buffer
        )))),
        Ok(done) => Some(Ok((
            ExitStatus::from_raw(done.code.cast_unsigned()),
            done.stdout,
            done.stderr,
        ))),
        Err(Failure::NotRun) => None,
        Err(Failure::TimedOut) => Some(Err(error(format!(
            "git timed out after {}ms",
            opts.timeout.as_millis()
        )))),
        Err(Failure::Lost(message)) => Some(Err(error(message))),
    }
}

#[cfg(windows)]
mod connections {
    use super::*;

    /// A distribution whose helper cannot start is not asked again for a while.
    const RETRY_AFTER: Duration = Duration::from_secs(60);

    #[derive(Default)]
    struct Slot {
        connection: Option<Arc<Connection>>,
        failed_at: Option<Instant>,
    }

    static SLOTS: Mutex<Vec<(String, Arc<Mutex<Slot>>)>> = Mutex::new(Vec::new());

    pub(super) fn get(distro: &str) -> Option<Arc<Connection>> {
        let slot = {
            let mut slots = lock(&SLOTS);
            match slots.iter().find(|(name, _)| name == distro) {
                Some((_, slot)) => Arc::clone(slot),
                None => {
                    let slot = Arc::new(Mutex::new(Slot::default()));
                    slots.push((distro.to_owned(), Arc::clone(&slot)));
                    slot
                }
            }
        };
        let mut slot = lock(&slot);
        if let Some(connection) = slot.connection.as_ref().filter(|open| !open.is_closed()) {
            return Some(Arc::clone(connection));
        }
        slot.connection = None;
        if slot
            .failed_at
            .is_some_and(|failed_at| failed_at.elapsed() < RETRY_AFTER)
        {
            return None;
        }
        match start(distro) {
            Ok(connection) => {
                slot.failed_at = None;
                slot.connection = Some(Arc::clone(&connection));
                Some(connection)
            }
            Err(_) => {
                slot.failed_at = Some(Instant::now());
                None
            }
        }
    }

    fn start(distro: &str) -> Result<Arc<Connection>, String> {
        let began = Instant::now();
        let (command, selected) = wsl_helper_command(distro, "--commands-v1")?;
        let opened = open(command);
        if opened.is_ok() || !selected {
            return opened;
        }
        crate::helper_backend::abandon_wsl(distro);
        if began.elapsed() >= OPEN_TIMEOUT {
            // The caller has waited long enough.
            return opened;
        }
        open(wsl_helper_command(distro, "--commands-v1")?.0)
    }

    fn open(mut command: Command) -> Result<Arc<Connection>, String> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| error.to_string())?;
        match (child.stdout.take(), child.stdin.take()) {
            (Some(output), Some(input)) => Connection::open(output, input, Some(child), IDLE_CLOSE),
            _ => Err("The WSL command helper has no pipes.".into()),
        }
    }
}

#[cfg(test)]
mod tests;
