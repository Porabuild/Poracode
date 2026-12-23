//! The editor's language servers: one process per project and language,
//! spoken to in JSON-RPC over stdio. The host performs the LSP handshake, so
//! the renderer only sends document and feature messages.

use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

pub(crate) mod diagnostics;

use super::binary_exec::command_for_binary;
use super::detection::binary::resolve_binary;
use super::wsl_launch::WslTarget;
use crate::events::EventBus;

const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const MAX_HEADER_BYTES: u64 = 8 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const EXIT_WAIT: Duration = Duration::from_secs(2);
const MAX_RESTARTS: u32 = 3;
const UNAVAILABLE: &str = "Language server is unavailable.";

struct ServerSpec {
    language_id: &'static str,
    /// Candidates in preference order. `node_modules/…` is the project's own.
    commands: &'static [(&'static str, &'static [&'static str])],
}

const SERVERS: &[ServerSpec] = &[
    ServerSpec {
        language_id: "typescript",
        commands: &[
            ("node_modules/.bin/typescript-language-server", &["--stdio"]),
            ("typescript-language-server", &["--stdio"]),
        ],
    },
    ServerSpec {
        language_id: "python",
        commands: &[("pyright-langserver", &["--stdio"]), ("pylsp", &[])],
    },
    ServerSpec {
        language_id: "go",
        commands: &[("gopls", &["serve"])],
    },
    ServerSpec {
        language_id: "css",
        commands: &[
            ("node_modules/.bin/vscode-css-language-server", &["--stdio"]),
            ("vscode-css-language-server", &["--stdio"]),
            ("css-languageserver", &["--stdio"]),
        ],
    },
    ServerSpec {
        language_id: "html",
        commands: &[
            (
                "node_modules/.bin/vscode-html-language-server",
                &["--stdio"],
            ),
            ("vscode-html-language-server", &["--stdio"]),
            ("html-languageserver", &["--stdio"]),
        ],
    },
    ServerSpec {
        language_id: "json",
        commands: &[
            (
                "node_modules/.bin/vscode-json-language-server",
                &["--stdio"],
            ),
            ("vscode-json-language-server", &["--stdio"]),
        ],
    },
    ServerSpec {
        language_id: "rust",
        commands: &[("rust-analyzer", &[])],
    },
];

/// Where a project's files are, and so where its server runs.
struct Project {
    /// The path as the server sees it.
    root: String,
    wsl: Option<WslTarget>,
}

impl Project {
    fn from_location(location: &Value) -> Result<Self, String> {
        let wsl = location["kind"] == "wsl";
        let root = location[if wsl { "linuxPath" } else { "path" }]
            .as_str()
            .filter(|root| !root.is_empty())
            .ok_or_else(|| "projectLocation is required".to_owned())?;
        Ok(Self {
            root: root.to_owned(),
            wsl: if wsl {
                WslTarget::select(location, &Value::Null, root)?
            } else {
                None
            },
        })
    }

    fn command(&self, name: &str, args: &[&str]) -> Option<Command> {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        if let Some(wsl) = &self.wsl {
            let name = if name.starts_with("node_modules/") {
                format!("{}/{name}", self.root.trim_end_matches('/'))
            } else {
                name.to_owned()
            };
            let launch = wsl.process(&name, &args, &BTreeMap::new()).ok()?;
            let mut command = super::binary_exec::hidden_command(&launch.program);
            command
                .args(&launch.args)
                .current_dir(&launch.cwd)
                .envs(&launch.env);
            return Some(command);
        }
        let root = Path::new(&self.root);
        let binary = local_binary(root, name).or_else(|| resolve_binary(name))?;
        let mut command = command_for_binary(&binary, &args);
        #[cfg(not(windows))]
        if let Some(path) = super::detection::binary::posix_login_shell_env()
            .and_then(|env| env.get("PATH").cloned())
        {
            command.env("PATH", path);
        }
        if root.is_dir() {
            command.current_dir(root);
        }
        Some(command)
    }

    /// `createLspRootUri`, which the renderer scopes its documents by.
    fn root_uri(&self) -> String {
        let path = self.root.replace('\\', "/");
        let path = path.trim_end_matches('/');
        let mut uri = String::from("file://");
        if !path.starts_with('/') {
            uri.push('/');
        }
        for byte in path.bytes() {
            if byte.is_ascii_alphanumeric() || b"-_.!~*'()/:".contains(&byte) {
                uri.push(char::from(byte));
            } else {
                uri.push_str(&format!("%{byte:02X}"));
            }
        }
        uri
    }

    fn initialize_params(&self) -> Value {
        let folder = json!({ "uri": self.root_uri(), "name": self.root });
        json!({
            "processId": std::process::id(),
            "rootUri": folder["uri"],
            "workspaceFolders": [folder],
            "capabilities": {
                "textDocument": {
                    "synchronization": {
                        "dynamicRegistration": false,
                        "willSave": false,
                        "willSaveWaitUntil": false,
                        "didSave": true,
                    },
                    "completion": {
                        "dynamicRegistration": false,
                        "completionItem": {
                            "snippetSupport": true,
                            "commitCharactersSupport": true,
                            "documentationFormat": ["markdown", "plaintext"],
                            "deprecatedSupport": true,
                            "preselectSupport": true,
                            "labelDetailsSupport": true,
                        },
                        "contextSupport": true,
                    },
                    "hover": {
                        "dynamicRegistration": false,
                        "contentFormat": ["markdown", "plaintext"],
                    },
                    "signatureHelp": {
                        "dynamicRegistration": false,
                        "signatureInformation": {
                            "documentationFormat": ["markdown", "plaintext"],
                            "parameterInformation": { "labelOffsetSupport": true },
                        },
                    },
                    "definition": { "dynamicRegistration": false },
                    "references": { "dynamicRegistration": false },
                    "publishDiagnostics": {
                        "relatedInformation": true,
                        "tagSupport": { "valueSet": [1, 2] },
                    },
                },
                "workspace": { "workspaceFolders": true },
            },
        })
    }
}

fn local_binary(root: &Path, name: &str) -> Option<PathBuf> {
    if !name.starts_with("node_modules/") {
        return None;
    }
    let local = root.join(name);
    #[cfg(windows)]
    let candidates = ["cmd", "exe", "bat"]
        .map(|extension| local.with_extension(extension))
        .into_iter()
        .chain([local.clone()]);
    #[cfg(not(windows))]
    let candidates = [local.clone()].into_iter();
    let mut candidates = candidates;
    candidates.find(|candidate| candidate.is_file())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

enum RequestError {
    /// The server went away before it answered.
    Closed,
    Failed(String),
}

struct Process {
    child: Child,
    #[cfg(windows)]
    job: super::binary_exec::probe_job::Job,
}

impl Process {
    fn spawn(mut command: Command) -> Result<Self, String> {
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            let job = super::binary_exec::probe_job::Job::new()?;
            let child = job.spawn(command)?;
            Ok(Self { child, job })
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
            let child = command.spawn().map_err(|error| error.to_string())?;
            Ok(Self { child })
        }
    }

    /// Ends the server and everything it started.
    fn kill(&mut self) {
        #[cfg(windows)]
        self.job.terminate();
        #[cfg(unix)]
        {
            if let Ok(group) = libc::pid_t::try_from(self.child.id())
                && matches!(self.child.try_wait(), Ok(None))
            {
                // SAFETY: the child leads its own process group and is
                // unreaped, so the group id still names it.
                unsafe {
                    libc::killpg(group, libc::SIGKILL);
                }
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Connection {
    stdin: Mutex<ChildStdin>,
    process: Mutex<Process>,
    /// `None` once the server's output has ended.
    pending: Mutex<Option<HashMap<u64, mpsc::Sender<Value>>>>,
    next_id: AtomicU64,
}

impl Connection {
    fn spawn(command: Command) -> Result<(Arc<Self>, ChildStdout), String> {
        let mut process = Process::spawn(command)?;
        let (Some(stdin), Some(stdout)) = (process.child.stdin.take(), process.child.stdout.take())
        else {
            process.kill();
            return Err("Language server pipes are missing.".to_owned());
        };
        let connection = Self {
            stdin: Mutex::new(stdin),
            process: Mutex::new(process),
            pending: Mutex::new(Some(HashMap::new())),
            next_id: AtomicU64::new(1),
        };
        Ok((Arc::new(connection), stdout))
    }

    fn write(&self, message: &Value) -> Result<(), String> {
        let frame = encode_frame(message)?;
        let mut stdin = lock(&self.stdin);
        stdin
            .write_all(&frame)
            .and_then(|()| stdin.flush())
            .map_err(|error| format!("Failed writing LSP message: {error}"))
    }

    fn notify(&self, method: &str, params: &Value) -> Result<(), String> {
        self.write(&json!({ "jsonrpc": "2.0", "method": method, "params": params }))
    }

    /// The `result` of one request. Ids are the host's own: a caller's ids
    /// need not be unique.
    fn request(&self, method: &str, params: &Value) -> Result<Value, RequestError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (reply, answer) = mpsc::channel();
        lock(&self.pending)
            .as_mut()
            .ok_or(RequestError::Closed)?
            .insert(id, reply);
        let request = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let response = match self.write(&request) {
            Ok(()) => answer
                .recv_timeout(REQUEST_TIMEOUT)
                .map_err(|error| match error {
                    RecvTimeoutError::Disconnected => RequestError::Closed,
                    RecvTimeoutError::Timeout => {
                        RequestError::Failed(format!("Language server did not answer {method}."))
                    }
                }),
            Err(_) => Err(RequestError::Closed),
        };
        if let Some(pending) = lock(&self.pending).as_mut() {
            pending.remove(&id);
        }
        let mut response = response?;
        if let Some(error) = response.get("error").filter(|error| !error.is_null()) {
            let message = error["message"]
                .as_str()
                .unwrap_or("Language server error.");
            return Err(RequestError::Failed(message.to_owned()));
        }
        Ok(response["result"].take())
    }

    fn deliver(&self, id: u64, response: Value) {
        if let Some(reply) = lock(&self.pending)
            .as_mut()
            .and_then(|pending| pending.remove(&id))
        {
            let _ = reply.send(response);
        }
    }

    fn is_closed(&self) -> bool {
        lock(&self.pending).is_none()
    }

    fn kill(&self) {
        lock(&self.process).kill();
    }

    /// The exit code of a server whose output ended; one that lingers is killed.
    fn exit_code(&self) -> Option<i32> {
        let deadline = Instant::now() + EXIT_WAIT;
        while Instant::now() < deadline {
            match lock(&self.process).child.try_wait() {
                Ok(Some(status)) => return status.code(),
                Ok(None) => thread::sleep(Duration::from_millis(20)),
                Err(_) => break,
            }
        }
        None
    }
}

enum Phase {
    /// The first start, or a restart after a crash.
    Launching {
        connection: Option<Arc<Connection>>,
        restart: bool,
    },
    Ready(Arc<Connection>),
    Retired,
}

struct Session {
    id: String,
    spec: &'static ServerSpec,
    project: Project,
    phase: Mutex<Phase>,
    changed: Condvar,
    restarts: AtomicU32,
    diagnostics: Mutex<diagnostics::Store>,
}

impl Session {
    fn retired(&self) -> bool {
        matches!(*lock(&self.phase), Phase::Retired)
    }

    /// Waits for a launch to finish. A restart is waited for only on request:
    /// document state is rebuilt from the editor once the server is back.
    fn connection(&self, through_restart: bool) -> Option<Arc<Connection>> {
        let mut phase = lock(&self.phase);
        loop {
            match &*phase {
                Phase::Ready(connection) => return Some(Arc::clone(connection)),
                Phase::Launching { restart, .. } if through_restart || !restart => {
                    phase = self
                        .changed
                        .wait(phase)
                        .unwrap_or_else(PoisonError::into_inner);
                }
                _ => return None,
            }
        }
    }
}

struct Shared {
    events: Arc<EventBus>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
}

impl Shared {
    fn status(&self, session: &Session, status: &str, error: Option<&str>) {
        self.publish_status(&session.id, session.spec.language_id, status, error);
    }

    fn publish_status(&self, id: &str, language_id: &str, status: &str, error: Option<&str>) {
        let mut event = json!({
            "type": "lsp-status",
            "sessionId": id,
            "languageId": language_id,
            "status": status,
        });
        if let Some(error) = error {
            event["error"] = json!(error);
        }
        self.events.publish(event);
    }

    fn diagnostics(&self, location: &Value) -> Option<diagnostics::Snapshot> {
        let project = Project::from_location(location).ok()?;
        let wanted = diagnostics::Scope::new(location, project.root_uri());
        let mut sessions: Vec<_> = lock(&self.sessions).values().cloned().collect();
        sessions.sort_by(|a, b| a.id.cmp(&b.id));
        let snapshots: Vec<_> = sessions
            .iter()
            .filter(|session| matches!(*lock(&session.phase), Phase::Ready(_)))
            .filter_map(|session| {
                let store = lock(&session.diagnostics);
                store
                    .scope()
                    .same_project(&wanted)
                    .then(|| store.snapshot())
            })
            .collect();
        (!snapshots.is_empty()).then(|| diagnostics::bound(snapshots))
    }

    /// Ends a session once, publishing `status` if it was still live.
    fn retire(&self, session: &Arc<Session>, status: &str, error: Option<&str>) {
        let previous = std::mem::replace(&mut *lock(&session.phase), Phase::Retired);
        if matches!(previous, Phase::Retired) {
            return;
        }
        session.changed.notify_all();
        {
            let mut sessions = lock(&self.sessions);
            if sessions
                .get(&session.id)
                .is_some_and(|current| Arc::ptr_eq(current, session))
            {
                sessions.remove(&session.id);
            }
        }
        if let Phase::Ready(connection)
        | Phase::Launching {
            connection: Some(connection),
            ..
        } = previous
        {
            connection.kill();
        }
        self.status(session, status, error);
    }

    /// Starts the first candidate that completes the handshake.
    fn launch(self: &Arc<Self>, session: &Arc<Session>, restart: bool) -> Result<(), String> {
        for (name, args) in session.spec.commands {
            if session.retired() {
                return Ok(());
            }
            let Some(command) = session.project.command(name, args) else {
                continue;
            };
            let Ok((connection, stdout)) = Connection::spawn(command) else {
                continue;
            };
            {
                let mut phase = lock(&session.phase);
                if matches!(*phase, Phase::Retired) {
                    connection.kill();
                    return Ok(());
                }
                *phase = Phase::Launching {
                    connection: Some(Arc::clone(&connection)),
                    restart,
                };
            }
            let reader = (
                Arc::clone(self),
                Arc::clone(session),
                Arc::clone(&connection),
            );
            thread::spawn(move || {
                let (shared, session, connection) = reader;
                shared.read(&session, &connection, stdout);
            });
            let started = connection
                .request("initialize", &session.project.initialize_params())
                .and_then(|_| {
                    connection
                        .notify("initialized", &json!({}))
                        .map_err(|_| RequestError::Closed)
                });
            match started {
                Ok(()) => {
                    let mut phase = lock(&session.phase);
                    if matches!(*phase, Phase::Retired) {
                        return Ok(());
                    }
                    // Under the phase lock, so an exit is seen either here or
                    // by the reader.
                    if !connection.is_closed() {
                        *phase = Phase::Ready(connection);
                        drop(phase);
                        session.changed.notify_all();
                        self.status(session, "ready", None);
                        return Ok(());
                    }
                }
                Err(RequestError::Failed(error)) => {
                    eprintln!("[hostd] language server {}: {error}", session.id);
                    return Err("Language server failed to initialize.".to_owned());
                }
                Err(RequestError::Closed) => {}
            }
            // It exited instead of answering, so the next candidate gets a turn.
            connection.kill();
        }
        if session.retired() {
            return Ok(());
        }
        let commands: Vec<&str> = session
            .spec
            .commands
            .iter()
            .map(|(name, _)| *name)
            .collect();
        Err(format!(
            "No language server found for \"{}\". Install one of: {}",
            session.spec.language_id,
            commands.join(", ")
        ))
    }

    fn read(
        self: &Arc<Self>,
        session: &Arc<Session>,
        connection: &Arc<Connection>,
        stdout: ChildStdout,
    ) {
        let mut reader = BufReader::new(stdout);
        while let Ok(Some(mut message)) = read_frame(&mut reader) {
            let id = message.get("id").filter(|id| !id.is_null()).cloned();
            match (id, message["method"].as_str()) {
                (Some(id), Some(method)) => {
                    let result = match method {
                        "workspace/configuration" => json!([]),
                        "workspace/workspaceFolders" => json!([{
                            "uri": session.project.root_uri(),
                            "name": session.project.root,
                        }]),
                        _ => Value::Null,
                    };
                    let _ =
                        connection.write(&json!({ "jsonrpc": "2.0", "id": id, "result": result }));
                }
                (Some(id), None) => {
                    if let Some(id) = id.as_u64() {
                        connection.deliver(id, message);
                    }
                }
                (None, Some(method)) if !session.retired() => {
                    if method == "textDocument/publishDiagnostics" {
                        lock(&session.diagnostics).publish(&message["params"]);
                    }
                    let params = message["params"].take();
                    self.events.publish(json!({
                        "type": "lsp-message",
                        "sessionId": session.id,
                        "message": {
                            "jsonrpc": "2.0",
                            "method": message["method"],
                            "params": params,
                        },
                    }));
                }
                _ => {}
            }
        }
        // Drops the senders, which releases every waiting request.
        lock(&connection.pending).take();
        self.exited(session, connection);
    }

    /// A ready server ended: restart it a few times, backing off.
    fn exited(self: &Arc<Self>, session: &Arc<Session>, connection: &Arc<Connection>) {
        {
            let mut phase = lock(&session.phase);
            if !matches!(&*phase, Phase::Ready(current) if Arc::ptr_eq(current, connection)) {
                return;
            }
            *phase = Phase::Launching {
                connection: None,
                restart: true,
            };
        }
        let code = connection.exit_code();
        connection.kill();
        if code == Some(0) {
            self.retire(session, "stopped", None);
            return;
        }
        eprintln!(
            "[hostd] language server {} exited with {code:?}",
            session.id
        );
        let restarts = session.restarts.fetch_add(1, Ordering::SeqCst) + 1;
        if restarts > MAX_RESTARTS {
            self.retire(
                session,
                "error",
                Some("Language server crashed too many times"),
            );
            return;
        }
        lock(&session.diagnostics).clear();
        self.status(session, "starting", None);
        let delay = Duration::from_millis((1000 << restarts).min(10_000));
        let (phase, _) = session
            .changed
            .wait_timeout_while(lock(&session.phase), delay, |phase| {
                !matches!(phase, Phase::Retired)
            })
            .unwrap_or_else(PoisonError::into_inner);
        drop(phase);
        if let Err(error) = self.launch(session, true) {
            self.retire(session, "error", Some(&error));
        }
    }
}

pub(crate) struct LanguageServers {
    shared: Arc<Shared>,
}

impl LanguageServers {
    pub(crate) fn new(events: Arc<EventBus>) -> Self {
        Self {
            shared: Arc::new(Shared {
                events,
                sessions: Mutex::default(),
            }),
        }
    }

    /// What the ready servers of a project last published, for the agents
    /// that ask for it. It must not keep the servers alive.
    pub(crate) fn diagnostics_source(&self) -> diagnostics::Source {
        let shared = Arc::downgrade(&self.shared);
        Arc::new(move |location| shared.upgrade()?.diagnostics(location))
    }

    /// Returns once the server answered the handshake.
    pub(crate) fn start(&self, params: &Value) -> Result<Value, String> {
        let language_id = text(params, "languageId")?;
        let Some(spec) = SERVERS.iter().find(|spec| spec.language_id == language_id) else {
            self.shared.publish_status(
                text(params, "sessionId")?,
                language_id,
                "error",
                Some(&format!(
                    "No language server configured for \"{language_id}\""
                )),
            );
            return Err(UNAVAILABLE.to_owned());
        };
        self.start_server(spec, params)
    }

    fn start_server(&self, spec: &'static ServerSpec, params: &Value) -> Result<Value, String> {
        let id = text(params, "sessionId")?;
        let project = Project::from_location(&params["projectLocation"])?;
        let (session, existing) = {
            let mut sessions = lock(&self.shared.sessions);
            match sessions.get(id) {
                Some(session) => (Arc::clone(session), true),
                None => {
                    let scope =
                        diagnostics::Scope::new(&params["projectLocation"], project.root_uri());
                    let session = Arc::new(Session {
                        id: id.to_owned(),
                        spec,
                        project,
                        phase: Mutex::new(Phase::Launching {
                            connection: None,
                            restart: false,
                        }),
                        changed: Condvar::new(),
                        restarts: AtomicU32::new(0),
                        diagnostics: Mutex::new(diagnostics::Store::new(scope, spec.language_id)),
                    });
                    sessions.insert(id.to_owned(), Arc::clone(&session));
                    (session, false)
                }
            }
        };
        if existing {
            return session
                .connection(true)
                .map(|_| Value::Null)
                .ok_or_else(|| UNAVAILABLE.to_owned());
        }
        self.shared.status(&session, "starting", None);
        if let Err(error) = self.shared.launch(&session, false) {
            self.shared.retire(&session, "error", Some(&error));
            return Err(error);
        }
        Ok(Value::Null)
    }

    pub(crate) fn stop(&self, params: &Value) -> Result<Value, String> {
        let session = lock(&self.shared.sessions)
            .get(text(params, "sessionId")?)
            .cloned();
        if let Some(session) = session {
            self.shared.retire(&session, "stopped", None);
        }
        Ok(Value::Null)
    }

    /// A request's `result`, or nothing for a notification or without a server.
    pub(crate) fn send(&self, params: &Value) -> Result<Value, String> {
        let message = params
            .get("message")
            .ok_or_else(|| "message is required".to_owned())?;
        let session = lock(&self.shared.sessions)
            .get(text(params, "sessionId")?)
            .cloned();
        let Some((session, connection)) = session.and_then(|session| {
            let connection = session.connection(false)?;
            Some((session, connection))
        }) else {
            return Ok(Value::Null);
        };
        let Some(method) = message["method"].as_str() else {
            return Ok(Value::Null);
        };
        lock(&session.diagnostics).observe_client_message(message);
        if message["id"].is_null() {
            return match connection.notify(method, &message["params"]) {
                Err(error) if !connection.is_closed() => Err(error),
                _ => Ok(Value::Null),
            };
        }
        match connection.request(method, &message["params"]) {
            Ok(result) => Ok(result),
            Err(RequestError::Closed) => Ok(Value::Null),
            Err(RequestError::Failed(error)) => Err(error),
        }
    }

    pub(crate) fn shutdown(&self) {
        let sessions: Vec<_> = lock(&self.shared.sessions).values().cloned().collect();
        for session in sessions {
            self.shared.retire(&session, "stopped", None);
        }
    }
}

impl Drop for LanguageServers {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn text<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    params[key]
        .as_str()
        .ok_or_else(|| format!("{key} is required"))
}

fn encode_frame(message: &Value) -> Result<Vec<u8>, String> {
    let body = serde_json::to_vec(message).map_err(|e| e.to_string())?;
    let header = format!("Content-Length: {}\r\n\r\n", body.len());
    let mut frame = Vec::with_capacity(header.len() + body.len());
    frame.extend_from_slice(header.as_bytes());
    frame.extend_from_slice(&body);
    Ok(frame)
}

fn read_frame<R: BufRead>(reader: &mut R) -> Result<Option<Value>, String> {
    let mut content_length: Option<usize> = None;
    let mut line = String::new();
    loop {
        line.clear();
        let bytes = reader
            .by_ref()
            .take(MAX_HEADER_BYTES)
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
        if bytes == 0 {
            return Ok(None);
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':')
            && name.trim().eq_ignore_ascii_case("content-length")
            && let Ok(len) = value.trim().parse::<usize>()
        {
            content_length = Some(len);
        }
    }
    let len =
        content_length.ok_or_else(|| "Missing Content-Length header in LSP frame".to_owned())?;
    if len > MAX_FRAME_BYTES {
        return Err("LSP frame exceeds maximum size".to_owned());
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body).map_err(|e| e.to_string())?;
    serde_json::from_slice(&body)
        .map(Some)
        .map_err(|e| format!("Invalid LSP JSON body: {e}"))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests;
