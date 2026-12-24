//! Terminals that an ACP agent asks the host to run.

use super::*;

// ---------------------------------------------------------------------------
// ACP lanes (Class 1 ACP, AntigravityAcp, GrokAcp) + HostAcpHandler
// ---------------------------------------------------------------------------

pub(super) struct AcpTerminalState {
    pub(super) output: VecDeque<u8>,
    pub(super) released: bool,
    pub(super) truncated: bool,
    pub(super) exit_code: Option<i32>,
    pub(super) exited: bool,
    /// Released or stopped: nothing will ask for its exit status again.
    pub(super) disposed: bool,
    pub(super) killed_at: Option<Instant>,
}

/// How long a killed command has to report how it ended.
const KILL_EXIT_GRACE: Duration = Duration::from_secs(5);
const MAX_PENDING_WAITS: usize = 64;

/// Writes one response line to the agent.
type Replies = Arc<dyn Fn(&str) + Send + Sync>;

impl AcpManagedTerminal {
    fn dispose(&self) {
        lock_unpoisoned(&self.state).disposed = true;
        self.cv.notify_all();
    }

    fn await_exit(&self) -> Value {
        let mut guard = lock_unpoisoned(&self.state);
        loop {
            if guard.exited {
                return json!({
                    "exitCode": guard.exit_code.unwrap_or(0),
                    "signal": Value::Null,
                });
            }
            let remaining = guard
                .killed_at
                .map(|at| KILL_EXIT_GRACE.saturating_sub(at.elapsed()));
            if guard.disposed || remaining.is_some_and(|left| left.is_zero()) {
                return json!({ "exitCode": Value::Null, "signal": "SIGTERM" });
            }
            guard = match remaining {
                Some(left) => {
                    self.cv
                        .wait_timeout(guard, left)
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .0
                }
                None => self
                    .cv
                    .wait(guard)
                    .unwrap_or_else(std::sync::PoisonError::into_inner),
            };
        }
    }
}

impl AcpTerminalState {
    pub(super) fn release(&mut self, limit: usize) {
        self.released = true;
        self.append_output(&[], limit);
        if self.output.capacity() > DEFAULT_ACP_TERMINAL_OUTPUT_LIMIT {
            self.output.shrink_to_fit();
        }
    }

    pub(super) fn append_output(&mut self, data: &[u8], limit: usize) {
        let limit = if self.released {
            limit.min(DEFAULT_ACP_TERMINAL_OUTPUT_LIMIT)
        } else {
            limit
        };
        let tail = &data[data.len().saturating_sub(limit)..];
        let discard = self.output.len().saturating_sub(limit - tail.len());
        self.truncated |= discard > 0 || tail.len() != data.len();
        self.output.drain(..discard);
        self.output.extend(tail);
        if self.truncated {
            while self.output.front().is_some_and(|byte| byte & 0xc0 == 0x80) {
                self.output.pop_front();
            }
        }
    }
}

pub(super) struct AcpManagedTerminal {
    pub(super) state: Mutex<AcpTerminalState>,
    pub(super) cv: Condvar,
    pub(super) handle: Mutex<Option<Arc<ExecdExecutionHandle>>>,
    pub(super) output_limit: usize,
}

pub(super) struct AcpTerminalRegistry {
    pub(super) execd: Arc<ExecdClient>,
    pub(super) default_cwd: String,
    /// Set when the agent, and so the commands it asks for, run in WSL.
    pub(super) wsl: Option<super::super::wsl_launch::WslTarget>,
    pub(super) state: Mutex<AcpTerminalRegistryState>,
    replies: OnceLock<Replies>,
    pending_waits: Arc<AtomicUsize>,
}

#[derive(Default)]
pub(super) struct AcpTerminalRegistryState {
    pub(super) terminals: HashMap<String, Arc<AcpManagedTerminal>>,
    pub(super) released: VecDeque<(String, Arc<AcpManagedTerminal>)>,
    pub(super) generation: u64,
    pub(super) creating: usize,
    pub(super) interrupted: bool,
    pub(super) closed: bool,
}

impl AcpTerminalRegistryState {
    pub(super) fn reserve(&mut self) -> Result<u64, RpcError> {
        if self.interrupted || self.closed {
            return Err(RpcError::new(
                -32602,
                "ACP terminal session is interrupted.",
            ));
        }
        if self.terminals.len() + self.creating >= MAX_ACP_TERMINALS_PER_SESSION {
            return Err(RpcError::new(
                -32602,
                "ACP terminal limit reached; release existing terminals before creating more.",
            ));
        }
        self.creating += 1;
        Ok(self.generation)
    }

    pub(super) fn accepts(&self, generation: u64) -> bool {
        !self.closed && !self.interrupted && self.generation == generation
    }

    pub(super) fn interrupt(&mut self) {
        self.interrupted = true;
        self.generation = self.generation.wrapping_add(1);
    }
}

pub(super) struct AcpTerminalCreation<'a> {
    pub(super) registry: &'a AcpTerminalRegistry,
    pub(super) generation: u64,
}

impl Drop for AcpTerminalCreation<'_> {
    fn drop(&mut self) {
        lock_unpoisoned(&self.registry.state).creating -= 1;
    }
}

impl AcpTerminalRegistry {
    pub(super) fn new(
        execd: Arc<ExecdClient>,
        default_cwd: impl Into<String>,
        wsl: Option<super::super::wsl_launch::WslTarget>,
    ) -> Arc<Self> {
        Arc::new(Self {
            execd,
            default_cwd: default_cwd.into(),
            wsl,
            state: Mutex::new(AcpTerminalRegistryState::default()),
            replies: OnceLock::new(),
            pending_waits: Arc::default(),
        })
    }

    pub(super) fn begin_create(&self) -> Result<AcpTerminalCreation<'_>, RpcError> {
        let mut state = lock_unpoisoned(&self.state);
        Ok(AcpTerminalCreation {
            registry: self,
            generation: state.reserve()?,
        })
    }

    pub(super) fn create(&self, params: &Value) -> Result<Value, RpcError> {
        let command = params
            .get("command")
            .and_then(Value::as_str)
            .filter(|c| !c.trim().is_empty())
            .ok_or_else(|| RpcError::new(-32602, "terminal/create requires non-empty command"))?;
        let args: Vec<String> = params
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let cwd = params
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|c| !c.trim().is_empty())
            .unwrap_or(&self.default_cwd);
        let output_limit = params
            .get("outputByteLimit")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
            .unwrap_or(DEFAULT_ACP_TERMINAL_OUTPUT_LIMIT);

        let mut env = match &self.wsl {
            Some(_) => BTreeMap::new(),
            None => super::super::binary_exec::collect_sanitized_env_with_merged_path(),
        };
        if self.wsl.is_none() {
            super::super::detection::binary::project_env::apply(&mut env, &self.default_cwd);
        }
        if let Some(arr) = params.get("env").and_then(Value::as_array) {
            for item in arr {
                if let (Some(k), Some(v)) = (
                    item.get("name").and_then(Value::as_str),
                    item.get("value").and_then(Value::as_str),
                ) {
                    env.insert(k.to_owned(), v.to_owned());
                }
            }
        }

        let terminal_id = format!("term-{}", Uuid::new_v4());
        let term = Arc::new(AcpManagedTerminal {
            state: Mutex::new(AcpTerminalState {
                output: VecDeque::new(),
                released: false,
                truncated: false,
                exit_code: None,
                exited: false,
                disposed: false,
                killed_at: None,
            }),
            cv: Condvar::new(),
            handle: Mutex::new(None),
            output_limit,
        });

        let out_term = Arc::clone(&term);
        let exit_term = Arc::clone(&term);
        let callbacks = ExecutionCallbacks::new(
            move |chunk| {
                let mut guard = lock_unpoisoned(&out_term.state);
                guard.append_output(chunk.data, out_term.output_limit);
            },
            move |code| {
                let mut guard = lock_unpoisoned(&exit_term.state);
                guard.exited = true;
                guard.exit_code = code;
                exit_term.cv.notify_all();
            },
        );

        let (resolved_cmd, resolved_args, cwd, env) = match &self.wsl {
            Some(target) => {
                let mut target = target.clone();
                target.cwd = target
                    .linux_path(cwd)
                    .map_err(|err| RpcError::new(-32602, err))?;
                let launch = if args.is_empty() {
                    let line = ["-c".to_owned(), command.to_owned()];
                    target.process("/bin/bash", &line, &env)
                } else {
                    target.process(command, &args, &env)
                }
                .map_err(|err| RpcError::new(-32000, err))?;
                (launch.program, launch.args, launch.cwd, launch.env)
            }
            None => {
                let (program, args) = super::super::binary_exec::resolve_shell_line(command, &args);
                (program, args, cwd.to_owned(), env)
            }
        };
        let mut start_params =
            ExecdStartParams::new(format!("acp:{terminal_id}"), resolved_cmd, cwd);
        start_params.mode = StartMode::Pipe;
        start_params.merge_stderr = true;
        start_params.args = resolved_args;
        start_params.env = env;

        let creation = self.begin_create()?;
        let exec_handle = self
            .execd
            .open_execution(start_params, callbacks)
            .map_err(|err| RpcError::new(-32000, err))?;
        {
            let mut state = lock_unpoisoned(&self.state);
            if !state.accepts(creation.generation) {
                drop(state);
                let _ = exec_handle.close();
                return Err(RpcError::new(
                    -32602,
                    "ACP terminal request was interrupted.",
                ));
            }
            *lock_unpoisoned(&term.handle) = Some(exec_handle);
            state.terminals.insert(terminal_id.clone(), term);
        }
        Ok(json!({ "terminalId": terminal_id }))
    }

    pub(super) fn get(&self, params: &Value) -> Result<Arc<AcpManagedTerminal>, RpcError> {
        let id = params
            .get("terminalId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::new(-32602, "missing terminalId"))?;
        lock_unpoisoned(&self.state)
            .terminals
            .get(id)
            .cloned()
            .ok_or_else(|| RpcError::new(-32000, format!("unknown terminalId: {id}")))
    }

    pub(super) fn output(&self, params: &Value) -> Result<Value, RpcError> {
        let term = self.get(params)?;
        let mut guard = lock_unpoisoned(&term.state);
        let mut out = json!({
            "output": String::from_utf8_lossy(guard.output.make_contiguous()),
            "truncated": guard.truncated,
        });
        if guard.exited {
            out["exitStatus"] = json!({
                "exitCode": guard.exit_code.unwrap_or(0),
                "signal": Value::Null,
            });
        }
        Ok(out)
    }

    pub(super) fn wait_for_exit(&self, params: &Value) -> Result<Value, RpcError> {
        Ok(self.get(params)?.await_exit())
    }

    /// Where deferred responses are written. Without it waits are answered
    /// in place.
    pub(super) fn set_replies(&self, write: impl Fn(&str) + Send + Sync + 'static) {
        let _ = self.replies.set(Arc::new(write));
    }

    /// Answer a `terminal/wait_for_exit` once the command ends. A command can
    /// run for any length of time, and meanwhile the agent polls, kills it and
    /// keeps streaming. False leaves the request to be answered in place.
    pub(super) fn defer_wait(&self, id: &Value, params: &Value) -> bool {
        let (Some(replies), Ok(term)) = (self.replies.get(), self.get(params)) else {
            return false;
        };
        let pending = Arc::clone(&self.pending_waits);
        if pending.fetch_add(1, Ordering::AcqRel) >= MAX_PENDING_WAITS {
            pending.fetch_sub(1, Ordering::AcqRel);
            return false;
        }
        let (replies, id) = (Arc::clone(replies), id.clone());
        let spawned = thread::Builder::new()
            .name("acp-terminal-wait".to_owned())
            .spawn(move || {
                let result = term.await_exit();
                pending.fetch_sub(1, Ordering::AcqRel);
                replies(&json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string());
            });
        if spawned.is_err() {
            self.pending_waits.fetch_sub(1, Ordering::AcqRel);
        }
        spawned.is_ok()
    }

    pub(super) fn kill(&self, params: &Value) -> Result<Value, RpcError> {
        let term = self.get(params)?;
        let handle = lock_unpoisoned(&term.handle).clone();
        if let Some(handle) = handle {
            let _ = handle.close();
            lock_unpoisoned(&term.state).killed_at = Some(Instant::now());
            term.cv.notify_all();
        }
        Ok(json!({}))
    }

    pub(super) fn release(&self, params: &Value) -> Result<Value, RpcError> {
        let id = params
            .get("terminalId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::new(-32602, "missing terminalId"))?;
        let term = {
            let mut state = lock_unpoisoned(&self.state);
            let term = state.terminals.remove(id);
            if let Some(term) = &term {
                let mut terminal = lock_unpoisoned(&term.state);
                terminal.release(term.output_limit);
                drop(terminal);
                if state.released.len() >= MAX_ACP_TERMINALS_PER_SESSION {
                    state.released.pop_front();
                }
                state.released.push_back((id.to_owned(), Arc::clone(term)));
            }
            term
        };
        if let Some(term) = term {
            term.dispose();
            let handle = lock_unpoisoned(&term.handle).take();
            if let Some(handle) = handle {
                let _ = handle.close();
            }
        }
        Ok(json!({}))
    }

    pub(super) fn terminal_text(&self, id: &str) -> Option<String> {
        let term = {
            let state = lock_unpoisoned(&self.state);
            state.terminals.get(id).cloned().or_else(|| {
                state
                    .released
                    .iter()
                    .rev()
                    .find(|(key, _)| key == id)
                    .map(|(_, term)| Arc::clone(term))
            })?
        };
        let mut state = lock_unpoisoned(&term.state);
        if state.output.is_empty() {
            return None;
        }
        Some(String::from_utf8_lossy(state.output.make_contiguous()).into_owned())
    }

    pub(super) fn clear_released(&self) {
        lock_unpoisoned(&self.state).released.clear();
    }

    /// Whether the session is being closed by the host.
    pub(super) fn is_closed(&self) -> bool {
        lock_unpoisoned(&self.state).closed
    }

    pub(super) fn close_all(&self) {
        let drained: Vec<_> = {
            let mut state = lock_unpoisoned(&self.state);
            state.closed = true;
            state.generation = state.generation.wrapping_add(1);
            state.released.clear();
            state.terminals.drain().map(|(_, term)| term).collect()
        };
        Self::stop_terminals(drained);
    }

    pub(super) fn interrupt(&self) -> Vec<Arc<AcpManagedTerminal>> {
        let mut state = lock_unpoisoned(&self.state);
        state.interrupt();
        state.terminals.values().cloned().collect()
    }

    pub(super) fn resume(&self) {
        let mut state = lock_unpoisoned(&self.state);
        if !state.closed {
            state.interrupted = false;
        }
    }

    pub(super) fn stop_terminals(terminals: Vec<Arc<AcpManagedTerminal>>) {
        for term in terminals {
            term.dispose();
            let handle = lock_unpoisoned(&term.handle).take();
            if let Some(handle) = handle {
                let _ = handle.close();
            }
        }
    }
}

pub(super) fn acp_terminal_result(
    content: Option<&Value>,
    hint: Option<&str>,
    resolve: impl Fn(&str) -> Option<String>,
) -> Option<String> {
    let mut parts = Vec::new();
    let mut seen = BTreeSet::new();
    let mut resolved = false;
    if let Some(entries) = content.and_then(Value::as_array) {
        for entry in entries {
            if entry["type"] == "terminal"
                && let Some(id) = entry["terminalId"].as_str()
            {
                if !seen.insert(id) {
                    continue;
                }
                if let Some(output) = resolve(id)
                    && !output.is_empty()
                {
                    parts.push(output);
                    resolved = true;
                }
            } else if entry["type"] == "content"
                && entry["content"]["type"] == "text"
                && let Some(text) = entry["content"]["text"].as_str()
                && !text.is_empty()
            {
                parts.push(text.to_owned());
            }
        }
    }
    if let Some(id) = hint
        && seen.insert(id)
        && let Some(output) = resolve(id)
        && !output.is_empty()
    {
        parts.push(output);
        resolved = true;
    }
    resolved.then(|| parts.join("\n"))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod shell_env_tests {
    use super::*;
    use crate::native_supervisor::detection::binary::project_env::with_test_shell_env;
    use crate::native_supervisor::execd_client::{ExecdClient, ExecdClientConfig};

    #[test]
    fn a_terminal_an_agent_asks_for_gets_the_project_shell_environment() {
        let dir = tempfile::tempdir().expect("fixture");
        let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd");
        let cwd = dir.path().to_string_lossy().into_owned();
        let terminals = AcpTerminalRegistry::new(Arc::new(execd), cwd, None);
        let command = if cfg!(windows) {
            "Write-Output \"[$env:SHELL_MARKER]\""
        } else {
            "echo \"[$SHELL_MARKER]\""
        };
        let created = with_test_shell_env(&[("SHELL_MARKER", "from-the-shell")], || {
            terminals.create(&json!({"command": command}))
        })
        .expect("terminal");
        terminals.wait_for_exit(&created).expect("exit");
        let output = terminals.output(&created).expect("output");
        let text = output["output"].as_str().expect("text");
        assert!(text.contains("[from-the-shell]"), "{text}");
        terminals.close_all();
    }

    #[test]
    fn a_command_an_agent_runs_returns_its_error_output() {
        let dir = tempfile::tempdir().expect("fixture");
        let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd");
        let cwd = dir.path().to_string_lossy().into_owned();
        let terminals = AcpTerminalRegistry::new(Arc::new(execd), cwd, None);
        let command = if cfg!(windows) {
            "[Console]::Out.WriteLine('built'); [Console]::Error.WriteLine('broken')"
        } else {
            "echo built; echo broken >&2"
        };
        let created = terminals
            .create(&json!({"command": command}))
            .expect("terminal");
        terminals.wait_for_exit(&created).expect("exit");
        let output = terminals.output(&created).expect("output");
        let text = output["output"].as_str().expect("text");
        assert!(text.contains("built") && text.contains("broken"), "{text}");
        terminals.close_all();
    }
}
