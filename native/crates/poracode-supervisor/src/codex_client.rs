//! Codex `app-server` JSON-RPC 2.0 client (performance-plan Phase 6.5).
//!
//! The first Class 2 open-protocol runtime: one JSON-RPC 2.0 message per line
//! (NDJSON) over any [`Read`]/[`Write`] pair. Only `serde`, `serde_json`, and
//! `std` are used, so supporting the vendor protocol adds no dependency.
//!
//! Scope: `initialize` plus `initialized`, `thread/start`, `turn/start` with
//! streaming `item/agentMessage/delta`, `item/started`/`item/completed` tool
//! calls, and `turn/completed`, and `turn/interrupt`. A notification this
//! client does not model still reaches the caller as
//! [`CodexNotification::Other`]. A server-initiated request (an approval or a
//! user-input elicitation) is dispatched to a [`CodexServerRequestHandler`];
//! [`CodexClient::turn_start`] delegates to a noop handler that answers
//! `method not found`, and [`CodexClient::turn_start_with_handler`] serves it.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::io::{self, BufReader, Read, Write};

/// Maximum size of a JSONL frame on the provider transport.
pub const MAX_IDLE_JSON_LINE_BYTES: usize = crate::json_lines::MAX_JSON_LINE_BYTES;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// JSON-RPC `method not found`, returned for app-server requests this client
/// does not serve yet.
const METHOD_NOT_FOUND: i64 = -32601;

/// The app-server refused a request because it is busy; it took no action.
const SERVER_OVERLOADED: i64 = -32001;
const OVERLOAD_RETRIES: u32 = 2;

/// Maximum number of notifications buffered while waiting for a unary RPC reply.
const MAX_PENDING_NOTIFICATIONS: usize = 16_384;

/// Client identity sent in the `initialize` request.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexClientInfo {
    /// Stable client name.
    pub name: String,
    /// Client version string.
    pub version: String,
    /// Optional human-readable title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

impl CodexClientInfo {
    /// Client identity with no title.
    pub fn new(name: impl Into<String>, version: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            version: version.into(),
            title: None,
        }
    }
}

/// Client capabilities negotiated during `initialize`.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexClientCapabilities {
    /// Opt into experimental API methods and fields.
    #[serde(default)]
    pub experimental_api: bool,
    /// Opt into `attestation/generate` requests.
    #[serde(default)]
    pub request_attestation: bool,
}

/// The app-server identity and platform returned by `initialize`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodexInitializeResponse {
    /// Server `userAgent` string.
    #[serde(default)]
    pub user_agent: String,
    /// Absolute path to the server's `CODEX_HOME` directory.
    #[serde(default)]
    pub codex_home: String,
    /// Platform family, for example `unix` or `windows`.
    #[serde(default)]
    pub platform_family: String,
    /// Operating system, for example `macos`, `linux`, or `windows`.
    #[serde(default)]
    pub platform_os: String,
}

/// One `thread/start` request.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CodexThreadStartParams {
    /// Working directory captured for the thread. Required.
    pub cwd: String,
    /// Model override for the thread.
    pub model: Option<String>,
    /// Approval policy override (`never`, `on-request`, ...).
    pub approval_policy: Option<String>,
    /// Approval reviewer override.
    pub approvals_reviewer: Option<String>,
    /// Sandbox mode override (`read-only`, `workspace-write`, ...).
    pub sandbox: Option<String>,
    /// Free-form app-server config overrides (reasoning effort, MCP, ...).
    pub config: Option<Value>,
    /// Replacement base instructions for the thread.
    pub base_instructions: Option<String>,
}

impl CodexThreadStartParams {
    /// Thread parameters rooted at `cwd`.
    pub fn new(cwd: impl Into<String>) -> Self {
        Self {
            cwd: cwd.into(),
            ..Self::default()
        }
    }

    /// Set the model override.
    pub fn with_model(mut self, model: impl Into<String>) -> Self {
        self.model = Some(model.into());
        self
    }

    /// Set the approval policy override.
    pub fn with_approval_policy(mut self, approval_policy: impl Into<String>) -> Self {
        self.approval_policy = Some(approval_policy.into());
        self
    }

    /// Set the approval reviewer override.
    pub fn with_approvals_reviewer(mut self, reviewer: impl Into<String>) -> Self {
        self.approvals_reviewer = Some(reviewer.into());
        self
    }

    /// Set the sandbox mode override.
    pub fn with_sandbox(mut self, sandbox: impl Into<String>) -> Self {
        self.sandbox = Some(sandbox.into());
        self
    }

    /// Set the app-server config overrides.
    pub fn with_config(mut self, config: Value) -> Self {
        self.config = Some(config);
        self
    }

    /// Set the base instructions.
    pub fn with_base_instructions(mut self, base_instructions: impl Into<String>) -> Self {
        self.base_instructions = Some(base_instructions.into());
        self
    }

    fn to_params(&self) -> Result<Value, CodexClientError> {
        if self.cwd.trim().is_empty() {
            return Err(invalid("thread cwd must not be empty"));
        }
        let mut params = json!({ "cwd": self.cwd });
        if let Some(model) = &self.model {
            params["model"] = json!(model);
        }
        if let Some(approval_policy) = &self.approval_policy {
            params["approvalPolicy"] = json!(approval_policy);
        }
        if let Some(reviewer) = &self.approvals_reviewer {
            params["approvalsReviewer"] = json!(reviewer);
        }
        if let Some(sandbox) = &self.sandbox {
            params["sandbox"] = json!(sandbox);
        }
        if let Some(config) = &self.config {
            params["config"] = config.clone();
        }
        if let Some(base_instructions) = &self.base_instructions {
            params["baseInstructions"] = json!(base_instructions);
        }
        Ok(params)
    }
}

/// A validated `thread/start` response.
#[derive(Clone, Debug, PartialEq)]
pub struct CodexThreadStartOutcome {
    /// App-server thread id used by later `turn/start` calls.
    pub thread_id: String,
    /// Model selected for the thread, when reported.
    pub model: Option<String>,
    /// Model provider selected for the thread, when reported.
    pub model_provider: Option<String>,
    /// The raw `thread/start` result, so callers can read vendor fields.
    pub raw: Value,
}

/// One `thread/resume` request.
#[derive(Clone, Debug, PartialEq)]
pub struct CodexThreadResumeParams {
    /// Existing Codex thread id to resume. Required.
    pub thread_id: String,
    /// Optional working directory override.
    pub cwd: Option<String>,
    /// Model override for the resumed thread.
    pub model: Option<String>,
    /// Approval policy override (`never`, `on-request`, ...).
    pub approval_policy: Option<String>,
    /// Approval reviewer override.
    pub approvals_reviewer: Option<String>,
    /// Sandbox mode override (`read-only`, `workspace-write`, ...).
    pub sandbox: Option<String>,
    /// Free-form app-server config overrides.
    pub config: Option<Value>,
    /// Replacement base instructions for the thread.
    pub base_instructions: Option<String>,
    /// Omit historical turns (`excludeTurns: true`), falling back when an older
    /// server rejects the field.
    pub exclude_turns: bool,
}

impl Default for CodexThreadResumeParams {
    fn default() -> Self {
        Self {
            thread_id: String::new(),
            cwd: None,
            model: None,
            approval_policy: None,
            approvals_reviewer: None,
            sandbox: None,
            config: None,
            base_instructions: None,
            exclude_turns: true,
        }
    }
}

impl CodexThreadResumeParams {
    /// Resume parameters for `thread_id`, omitting historical turns by default.
    pub fn new(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            ..Self::default()
        }
    }

    /// Set the working directory override.
    pub fn with_cwd(mut self, cwd: impl Into<String>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }

    /// Set the model override.
    pub fn with_model(mut self, model: impl Into<String>) -> Self {
        self.model = Some(model.into());
        self
    }

    /// Set the approval policy override.
    pub fn with_approval_policy(mut self, approval_policy: impl Into<String>) -> Self {
        self.approval_policy = Some(approval_policy.into());
        self
    }

    /// Set the approval reviewer override.
    pub fn with_approvals_reviewer(mut self, reviewer: impl Into<String>) -> Self {
        self.approvals_reviewer = Some(reviewer.into());
        self
    }

    /// Set the sandbox mode override.
    pub fn with_sandbox(mut self, sandbox: impl Into<String>) -> Self {
        self.sandbox = Some(sandbox.into());
        self
    }

    /// Set the app-server config overrides.
    pub fn with_config(mut self, config: Value) -> Self {
        self.config = Some(config);
        self
    }

    /// Set the base instructions.
    pub fn with_base_instructions(mut self, base_instructions: impl Into<String>) -> Self {
        self.base_instructions = Some(base_instructions.into());
        self
    }

    /// Control whether `excludeTurns` is sent.
    pub fn with_exclude_turns(mut self, exclude_turns: bool) -> Self {
        self.exclude_turns = exclude_turns;
        self
    }

    fn to_params(&self, include_exclude_turns: bool) -> Result<Value, CodexClientError> {
        ensure_non_empty(&self.thread_id, "thread id")?;
        let mut params = json!({ "threadId": self.thread_id });
        if let Some(cwd) = &self.cwd {
            if cwd.trim().is_empty() {
                return Err(invalid("thread cwd must not be empty"));
            }
            params["cwd"] = json!(cwd);
        }
        if let Some(model) = &self.model {
            params["model"] = json!(model);
        }
        if let Some(approval_policy) = &self.approval_policy {
            params["approvalPolicy"] = json!(approval_policy);
        }
        if let Some(reviewer) = &self.approvals_reviewer {
            params["approvalsReviewer"] = json!(reviewer);
        }
        if let Some(sandbox) = &self.sandbox {
            params["sandbox"] = json!(sandbox);
        }
        if let Some(config) = &self.config {
            params["config"] = config.clone();
        }
        if let Some(base_instructions) = &self.base_instructions {
            params["baseInstructions"] = json!(base_instructions);
        }
        if include_exclude_turns && self.exclude_turns {
            params["excludeTurns"] = json!(true);
        }
        Ok(params)
    }
}

/// One turn input.
#[derive(Clone, Debug, PartialEq)]
pub enum CodexInput {
    /// A text input; `text_elements` is sent as an empty list.
    Text(String),
    /// Any other `UserInput` object, forwarded verbatim.
    Raw(Value),
}

impl CodexInput {
    /// A text input.
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text(text.into())
    }

    fn to_value(&self) -> Value {
        match self {
            Self::Text(text) => json!({
                "type": "text",
                "text": text,
                "text_elements": []
            }),
            Self::Raw(value) => value.clone(),
        }
    }
}

/// One `turn/start` request.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CodexTurnStartParams {
    /// Thread the turn belongs to. Required.
    pub thread_id: String,
    /// Turn input. At least one item is required.
    pub input: Vec<CodexInput>,
    /// Settings overrides for the turn and subsequent turns.
    pub settings: Value,
}

impl CodexTurnStartParams {
    /// A single-text turn on `thread_id`.
    pub fn text(thread_id: impl Into<String>, text: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            input: vec![CodexInput::text(text)],
            settings: Value::Null,
        }
    }

    fn to_params(&self) -> Result<Value, CodexClientError> {
        ensure_non_empty(&self.thread_id, "thread id")?;
        if self.input.is_empty() {
            return Err(invalid("turn input must not be empty"));
        }
        let input = self
            .input
            .iter()
            .map(CodexInput::to_value)
            .collect::<Vec<_>>();
        let mut params = json!({
            "threadId": self.thread_id,
            "input": input
        });
        for key in [
            "model",
            "effort",
            "summary",
            "approvalPolicy",
            "approvalsReviewer",
            "sandboxPolicy",
            "collaborationMode",
            "serviceTier",
        ] {
            if let Some(value) = self.settings.get(key) {
                params[key] = value.clone();
            }
        }
        Ok(params)
    }
}

/// A Codex turn object.
#[derive(Clone, Debug, PartialEq)]
pub struct CodexTurn {
    /// Turn id.
    pub id: String,
    /// `inProgress`, `completed`, `interrupted`, or `failed`.
    pub status: String,
    /// Error message for a failed or interrupted turn.
    pub error: Option<String>,
    /// The raw turn object, so callers can reach vendor fields.
    pub raw: Value,
}

/// The completed turn a `turn/start` call streamed to.
#[derive(Clone, Debug, PartialEq)]
pub struct CodexTurnOutcome {
    /// Thread the turn belongs to.
    pub thread_id: String,
    /// The turn as of `turn/completed`.
    pub turn: CodexTurn,
}

/// One item reported by `item/started` or `item/completed`.
#[derive(Clone, Debug, PartialEq)]
pub struct CodexItem {
    /// Item id.
    pub id: String,
    /// Normalized item kind.
    pub kind: CodexItemKind,
    /// The raw item object, so callers can reach vendor fields.
    pub raw: Value,
}

/// Normalized thread item kinds.
#[derive(Clone, Debug, PartialEq)]
pub enum CodexItemKind {
    /// A chunk of the agent's visible message.
    AgentMessage {
        /// Message text as of this item lifecycle event.
        text: String,
    },
    /// A reasoning item.
    Reasoning,
    /// A tool-call item.
    ToolCall {
        /// App-server item type (`commandExecution`, `fileChange`, ...).
        tool: String,
        /// Item status, when reported.
        status: Option<String>,
    },
    /// An item type this client does not model yet.
    Other {
        /// App-server item type.
        item_type: String,
    },
}

/// One parsed `app-server` notification.
#[derive(Clone, Debug, PartialEq)]
pub enum CodexNotification {
    /// `thread/started`.
    ThreadStarted {
        /// App-server thread id.
        thread_id: String,
        /// The raw thread object, which names a sub-agent's parent.
        thread: Value,
    },
    /// `turn/started`.
    TurnStarted {
        /// App-server thread id.
        thread_id: String,
        /// App-server turn id.
        turn_id: String,
    },
    /// `item/agentMessage/delta`.
    AgentMessageDelta {
        /// App-server thread id.
        thread_id: String,
        /// App-server turn id.
        turn_id: String,
        /// Item the delta belongs to.
        item_id: String,
        /// Text appended to the item.
        delta: String,
    },
    /// `item/started`.
    ItemStarted {
        /// App-server thread id.
        thread_id: String,
        /// App-server turn id.
        turn_id: String,
        /// The started item.
        item: CodexItem,
    },
    /// `item/completed`.
    ItemCompleted {
        /// App-server thread id.
        thread_id: String,
        /// App-server turn id.
        turn_id: String,
        /// The completed item.
        item: CodexItem,
    },
    /// `turn/completed`.
    TurnCompleted {
        /// App-server thread id.
        thread_id: String,
        /// The completed turn.
        turn: CodexTurn,
    },
    /// The app-server `error` notification.
    Error {
        /// App-server thread id.
        thread_id: String,
        /// App-server turn id.
        turn_id: String,
        /// Human-readable error message.
        message: String,
        /// The raw error object, so callers can reach vendor fields.
        error: Value,
        /// Whether the server will retry the turn.
        will_retry: bool,
    },
    /// A notification this client does not model yet.
    Other {
        /// App-server method name.
        method: String,
        /// Raw notification params.
        params: Value,
    },
}

fn interrupt_retry_id(attempted: &str, message: &str) -> Option<String> {
    let lower = message.to_ascii_lowercase();
    let start = lower.find("expected active turn id ")? + "expected active turn id ".len();
    let mut parts = message[start..].split_whitespace();
    let clean = |token: &str| {
        token
            .trim_end_matches(['.', ',', ';', ':', '\'', '"', ')', ']'])
            .to_owned()
    };
    let expected = clean(parts.next()?);
    if !parts.next()?.eq_ignore_ascii_case("but") || !parts.next()?.eq_ignore_ascii_case("found") {
        return None;
    }
    let found = clean(parts.next()?);
    match (expected == attempted, found == attempted) {
        (true, false) if !found.is_empty() => Some(found),
        (false, true) if !expected.is_empty() => Some(expected),
        _ => None,
    }
}

/// Why a Codex `app-server` call failed.
#[derive(Debug)]
pub enum CodexClientError {
    /// The transport failed.
    Io(io::Error),
    /// A line on the stream was not valid JSON.
    MalformedJson {
        /// The offending line.
        line: String,
        /// JSON parser message.
        message: String,
    },
    /// The JSON was valid but not the message the protocol requires.
    InvalidMessage(String),
    /// The server answered a request with a JSON-RPC error.
    Rpc {
        /// JSON-RPC error code.
        code: i64,
        /// JSON-RPC error message.
        message: String,
        /// Optional structured error data.
        data: Option<Value>,
    },
    /// The stream ended before the response arrived.
    Closed,
    /// The app-server did not answer this method in time.
    TimedOut(String),
}

impl CodexClientError {
    /// Whether the server does not know the method or one of its fields.
    pub fn is_unsupported_request(&self) -> bool {
        let Self::Rpc { code, message, .. } = self else {
            return false;
        };
        let message = message.to_ascii_lowercase();
        *code == METHOD_NOT_FOUND
            || *code == -32602
                && (message.contains("unknown field") || message.contains("unknown parameter"))
    }
}

impl fmt::Display for CodexClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "Codex app-server transport error: {error}"),
            Self::MalformedJson { message, .. } => {
                write!(f, "malformed JSON-RPC line: {message}")
            }
            Self::InvalidMessage(message) => {
                write!(f, "invalid Codex app-server message: {message}")
            }
            Self::Rpc { code, message, .. } => {
                write!(f, "app-server JSON-RPC error {code}: {message}")
            }
            Self::Closed => write!(f, "app-server closed the Codex stream"),
            Self::TimedOut(method) => {
                write!(
                    f,
                    "Timed out waiting for Codex app-server response to {method}."
                )
            }
        }
    }
}

fn is_overloaded(error: &CodexClientError) -> bool {
    matches!(error, CodexClientError::Rpc { code, .. } if *code == SERVER_OVERLOADED)
}

fn back_off(attempt: u32) {
    std::thread::sleep(Duration::from_millis(100 << attempt));
}

/// The app-server's own words, from a JSON-RPC error shown as text. Other
/// errors are returned whole.
pub fn server_error_text(error: &str) -> &str {
    error
        .strip_prefix("app-server JSON-RPC error ")
        .and_then(|rest| rest.split_once(": "))
        .map_or(error, |(_, message)| message)
}

impl std::error::Error for CodexClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for CodexClientError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// One JSON-RPC error returned by a [`CodexServerRequestHandler`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodexServerRequestError {
    /// JSON-RPC error code.
    pub code: i64,
    /// Human-readable error message.
    pub message: String,
    /// Optional structured error data.
    pub data: Option<Value>,
}

impl CodexServerRequestError {
    /// An error with the given code and message.
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    /// The standard JSON-RPC `method not found` error for `method`.
    pub fn method_not_found(method: &str) -> Self {
        Self::new(METHOD_NOT_FOUND, format!("method not found: {method}"))
    }

    /// Attach structured error data.
    pub fn with_data(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }
}

impl fmt::Display for CodexServerRequestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "JSON-RPC error {}: {}", self.code, self.message)
    }
}

impl std::error::Error for CodexServerRequestError {}

/// Handler for server-initiated `app-server` requests that arrive mid-turn.
///
/// Codex asks the client to decide command/file approvals and to collect
/// free-form user input (`item/tool/requestUserInput`). Every method defaults
/// to a JSON-RPC `method not found` error, so a handler implements only the
/// requests it can answer and an unhandled request cannot stall the turn.
pub trait CodexServerRequestHandler {
    /// Answer one server request. The returned value becomes the JSON-RPC
    /// `result`, for example `{"decision": "approved"}` for a command
    /// approval or `{"answers": {...}}` for a user-input elicitation.
    fn handle_request(
        &mut self,
        method: &str,
        _params: Value,
    ) -> Result<Value, CodexServerRequestError> {
        Err(CodexServerRequestError::method_not_found(method))
    }

    /// Answer now, or return `None` to take over request `id` and write its
    /// [`server_reply`] later. A request that waits for a person must be
    /// deferred, because the client cannot read anything while this runs.
    fn handle_or_defer(
        &mut self,
        _id: &Value,
        method: &str,
        params: Value,
    ) -> Option<Result<Value, CodexServerRequestError>> {
        Some(self.handle_request(method, params))
    }
}

/// The JSON-RPC reply to the server request `id`.
pub fn server_reply(id: Value, outcome: Result<Value, CodexServerRequestError>) -> Value {
    match outcome {
        Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
        Err(error) => {
            let mut payload = json!({"code": error.code, "message": error.message});
            if let Some(data) = error.data {
                payload["data"] = data;
            }
            json!({"jsonrpc": "2.0", "id": id, "error": payload})
        }
    }
}

/// A [`CodexServerRequestHandler`] that reports every request as not found.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopServerRequestHandler;

impl CodexServerRequestHandler for NoopServerRequestHandler {}

/// A blocking Codex `app-server` client over a [`Read`]/[`Write`] pair.
///
/// Reads are line-framed. The client serializes its own request ids and
/// returns the first JSON-RPC response whose id matches the request it sent;
/// notifications are dispatched to the turn callback. Notifications that
/// arrive while waiting for a plain response (such as the `turn/completed`
/// settling a pending interrupt) are buffered for
/// [`CodexClient::next_notification`] instead of being dropped.
pub struct CodexClient<R, W> {
    reader: BufReader<R>,
    writer: W,
    next_id: u64,
    pending_notifications: VecDeque<CodexNotification>,
    oob_waiters: crate::json_lines::OobResponseWaiters,
    read_deadline: Option<ReadDeadline<R>>,
    /// While a request is deadlined, the deadline to put back afterwards.
    armed: Option<Option<Instant>>,
    /// Requests given up on, whose replies may still arrive.
    abandoned: HashSet<u64>,
}

/// Sets the reader's deadline and returns the one it replaced.
pub type ReadDeadline<R> = fn(&mut R, Option<Instant>) -> Option<Instant>;

/// How long the app-server may take to answer a request.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// A cold resume restores model context and starts MCP servers.
const RESUME_TIMEOUT: Duration = Duration::from_secs(120);

fn request_timeout(method: &str) -> Duration {
    match method {
        "thread/resume" => RESUME_TIMEOUT,
        _ => REQUEST_TIMEOUT,
    }
}

impl<R: Read, W: Write> CodexClient<R, W> {
    /// Build a client over an app-server's stdout/stdin (or any test pipe).
    pub fn new(reader: R, writer: W) -> Self {
        Self {
            reader: BufReader::new(reader),
            writer,
            next_id: 1,
            pending_notifications: VecDeque::new(),
            oob_waiters: Arc::new(Mutex::new(HashMap::new())),
            read_deadline: None,
            armed: None,
            abandoned: HashSet::new(),
        }
    }

    /// Stop waiting for a request the app-server does not answer. Turns and
    /// idle reads stay unbounded.
    pub fn bound_requests(&mut self, set: ReadDeadline<R>) {
        self.read_deadline = Some(set);
    }

    /// An earlier deadline the caller holds stays in force.
    fn arm(&mut self, method: &str) {
        let Some(set) = self.read_deadline else {
            return;
        };
        let deadline = Instant::now() + request_timeout(method);
        let previous = set(self.reader.get_mut(), Some(deadline));
        if let Some(earlier) = previous.filter(|earlier| *earlier < deadline) {
            set(self.reader.get_mut(), Some(earlier));
        }
        self.armed = Some(previous);
    }

    fn disarm(&mut self) {
        if let (Some(set), Some(previous)) = (self.read_deadline, self.armed.take()) {
            set(self.reader.get_mut(), previous);
        }
    }

    /// Name the request a deadline cut short, and remember to drop its reply.
    fn settle<T>(
        &mut self,
        id: u64,
        method: &str,
        result: Result<T, CodexClientError>,
    ) -> Result<T, CodexClientError> {
        match result {
            Err(CodexClientError::Io(error)) if error.kind() == io::ErrorKind::TimedOut => {
                self.abandoned.insert(id);
                Err(CodexClientError::TimedOut(method.to_owned()))
            }
            other => other,
        }
    }

    fn is_abandoned_reply(&mut self, id: &Value) -> bool {
        id.as_u64().is_some_and(|id| self.abandoned.remove(&id))
    }

    /// Borrow the out-of-band response waiter map for async `turn/steer` delivery.
    pub fn oob_waiters(&self) -> crate::json_lines::OobResponseWaiters {
        Arc::clone(&self.oob_waiters)
    }

    /// The writer side, for tests and diagnostics.
    pub fn writer(&self) -> &W {
        &self.writer
    }

    /// Access the underlying reader to adjust a bounded request deadline.
    pub fn reader_mut(&mut self) -> &mut R {
        self.reader.get_mut()
    }

    /// Read the effective configuration for the given working directory.
    pub fn read_config(&mut self, cwd: &str) -> Result<Value, CodexClientError> {
        self.request("config/read", json!({"cwd": cwd, "includeLayers": false}))
    }

    /// Run the app-server handshake: `initialize`, then the `initialized`
    /// notification.
    pub fn initialize(
        &mut self,
        client_info: &CodexClientInfo,
        capabilities: CodexClientCapabilities,
    ) -> Result<CodexInitializeResponse, CodexClientError> {
        let result = self.request(
            "initialize",
            json!({
                "clientInfo": client_info,
                "capabilities": capabilities
            }),
        )?;
        let response: CodexInitializeResponse = serde_json::from_value(result)
            .map_err(|error| invalid(format!("invalid initialize response: {error}")))?;
        self.send_notification("initialized", None)?;
        Ok(response)
    }

    /// Start a thread and return its id.
    pub fn thread_start(
        &mut self,
        params: &CodexThreadStartParams,
    ) -> Result<CodexThreadStartOutcome, CodexClientError> {
        let result = self.request("thread/start", params.to_params()?)?;
        parse_thread_start_result(result)
    }

    /// Resume an existing thread (`thread/resume`) without rebuilding its full
    /// transcript, falling back once if an older server rejects `excludeTurns`.
    pub fn thread_resume(
        &mut self,
        params: &CodexThreadResumeParams,
    ) -> Result<CodexThreadStartOutcome, CodexClientError> {
        let outcome = self.open_without_turns("thread/resume", params, None)?;
        if outcome.thread_id != params.thread_id {
            return Err(invalid("thread/resume returned a different thread id"));
        }
        Ok(outcome)
    }

    /// Fork a thread (`thread/fork`) so the copy ends with `last_turn_id`.
    pub fn thread_fork(
        &mut self,
        params: &CodexThreadResumeParams,
        last_turn_id: &str,
    ) -> Result<CodexThreadStartOutcome, CodexClientError> {
        ensure_non_empty(last_turn_id, "last turn id")?;
        self.open_without_turns("thread/fork", params, Some(last_turn_id))
    }

    fn open_without_turns(
        &mut self,
        method: &str,
        params: &CodexThreadResumeParams,
        last_turn_id: Option<&str>,
    ) -> Result<CodexThreadStartOutcome, CodexClientError> {
        let with_turn = |mut request: Value| {
            if let Some(turn) = last_turn_id {
                request["lastTurnId"] = json!(turn);
            }
            request
        };
        let result = match self.request(method, with_turn(params.to_params(true)?)) {
            Ok(result) => result,
            Err(CodexClientError::Rpc {
                code: -32602,
                ref message,
                ..
            }) if params.exclude_turns && is_unknown_exclude_turns_error(message) => {
                self.request(method, with_turn(params.to_params(false)?))?
            }
            Err(error) => return Err(error),
        };
        parse_thread_start_result(result)
    }

    /// Ids of the newest `count` turns, newest first, without their items.
    pub fn recent_turn_ids(
        &mut self,
        thread_id: &str,
        count: u64,
    ) -> Result<Vec<String>, CodexClientError> {
        ensure_non_empty(thread_id, "thread id")?;
        let count = usize::try_from(count).unwrap_or(usize::MAX);
        let mut ids = Vec::new();
        let mut seen = HashSet::new();
        let mut cursor = Value::Null;
        while ids.len() < count {
            let page = match self.request(
                "thread/turns/list",
                json!({
                    "threadId": thread_id,
                    "cursor": cursor,
                    "limit": (count - ids.len()).min(100),
                    "sortDirection": "desc",
                    "itemsView": "notLoaded",
                }),
            ) {
                Ok(page) => page,
                // Servers older than pagination only read whole threads.
                Err(CodexClientError::Rpc { code, .. })
                    if code == METHOD_NOT_FOUND && cursor.is_null() =>
                {
                    let read = self.request(
                        "thread/read",
                        json!({"threadId": thread_id, "includeTurns": true}),
                    )?;
                    let turns = read["thread"]["turns"].as_array();
                    for turn in turns.into_iter().flatten().rev().take(count) {
                        ids.push(required_string_field(turn, "id", "thread/read turn")?);
                    }
                    return Ok(ids);
                }
                Err(error) => return Err(error),
            };
            let turns = page["data"]
                .as_array()
                .ok_or_else(|| invalid("thread/turns/list omitted the turn page"))?;
            for turn in turns {
                ids.push(required_string_field(turn, "id", "thread/turns/list turn")?);
            }
            match &page["nextCursor"] {
                Value::Null => break,
                Value::String(next) if seen.insert(next.clone()) => cursor = json!(next),
                _ => return Err(invalid("thread/turns/list returned an invalid cursor")),
            }
        }
        Ok(ids)
    }

    /// Stop receiving a thread's notifications (`thread/unsubscribe`).
    pub fn thread_unsubscribe(&mut self, thread_id: &str) -> Result<(), CodexClientError> {
        self.request("thread/unsubscribe", json!({"threadId": thread_id}))?;
        Ok(())
    }

    /// Reload an idle thread with a new context window, restoring the previous
    /// subscription if the new configuration cannot be applied.
    pub fn reload_context_window(
        &mut self,
        current: &CodexThreadResumeParams,
        previous: &CodexThreadResumeParams,
    ) -> Result<bool, CodexClientError> {
        ensure_non_empty(&current.thread_id, "thread id")?;
        if current.thread_id != previous.thread_id {
            return Err(invalid("context reload requires the same thread id"));
        }
        let queued = self.pending_notifications.len();
        if self
            .request(
                "thread/unsubscribe",
                json!({ "threadId": current.thread_id }),
            )
            .is_err()
        {
            return Ok(false);
        }
        let result = match self.thread_resume(current) {
            Ok(_) => Ok(true),
            Err(_) => self.thread_resume(previous).map(|_| false),
        };
        // The read response follows the resume's trailing replay notifications.
        let _ = self.request(
            "thread/read",
            json!({ "threadId": current.thread_id, "includeTurns": false }),
        );
        let replay = self.pending_notifications.split_off(queued);
        self.pending_notifications
            .extend(replay.into_iter().filter(|notification| {
                let thread = match notification {
                    CodexNotification::ThreadStarted { thread_id, .. }
                    | CodexNotification::TurnStarted { thread_id, .. }
                    | CodexNotification::AgentMessageDelta { thread_id, .. }
                    | CodexNotification::ItemStarted { thread_id, .. }
                    | CodexNotification::ItemCompleted { thread_id, .. }
                    | CodexNotification::TurnCompleted { thread_id, .. }
                    | CodexNotification::Error { thread_id, .. } => Some(thread_id.as_str()),
                    CodexNotification::Other { params, .. } => params
                        .get("threadId")
                        .and_then(Value::as_str)
                        .or_else(|| params.get("thread")?.get("id")?.as_str()),
                };
                thread.is_some_and(|id| id != current.thread_id)
            }));
        result
    }

    /// Start one turn, dispatching its streaming notifications to
    /// `on_notification` until `turn/completed` for the started turn arrives.
    ///
    /// Notifications for another thread (such as a subagent thread) are still
    /// passed to the callback but never settle this call's turn. Server-initiated
    /// requests are answered `method not found` by a
    /// [`NoopServerRequestHandler`]; use [`Self::turn_start_with_handler`] to
    /// answer approvals or elicitations.
    pub fn turn_start(
        &mut self,
        params: &CodexTurnStartParams,
        on_notification: &mut dyn FnMut(&CodexNotification),
    ) -> Result<CodexTurnOutcome, CodexClientError> {
        let mut handler = NoopServerRequestHandler;
        self.turn_start_with_handler(params, on_notification, &mut handler)
    }

    /// Start one turn, dispatching streaming notifications to
    /// `on_notification` and server-initiated requests to `handler` until
    /// `turn/completed` for the started turn arrives.
    ///
    /// The handler answers an approval request mid-turn, so the turn keeps
    /// streaming instead of waiting for a decision.
    pub fn turn_start_with_handler(
        &mut self,
        params: &CodexTurnStartParams,
        on_notification: &mut dyn FnMut(&CodexNotification),
        handler: &mut dyn CodexServerRequestHandler,
    ) -> Result<CodexTurnOutcome, CodexClientError> {
        self.turn_start_with_handler_on_started(params, on_notification, handler, &mut |_| {})
    }

    /// Also report the remote turn ID when the start response arrives before a notification.
    pub fn turn_start_with_handler_on_started(
        &mut self,
        params: &CodexTurnStartParams,
        on_notification: &mut dyn FnMut(&CodexNotification),
        handler: &mut dyn CodexServerRequestHandler,
        on_started: &mut dyn FnMut(&str),
    ) -> Result<CodexTurnOutcome, CodexClientError> {
        self.turn_start_with_interrupt_retry(
            params,
            on_notification,
            handler,
            on_started,
            &mut |_, _| false,
        )
    }

    /// Retarget a rejected interrupt only when the caller confirms ownership.
    pub fn turn_start_with_interrupt_retry(
        &mut self,
        params: &CodexTurnStartParams,
        on_notification: &mut dyn FnMut(&CodexNotification),
        handler: &mut dyn CodexServerRequestHandler,
        on_started: &mut dyn FnMut(&str),
        can_retarget: &mut dyn FnMut(&str, &str) -> bool,
    ) -> Result<CodexTurnOutcome, CodexClientError> {
        while let Some(notification) = self.pending_notifications.pop_front() {
            on_notification(&notification);
        }
        let mut attempt = 0;
        loop {
            let request_params = params.to_params()?;
            let request_id = self.reserve_id()?;
            self.send_request(request_id, "turn/start", request_params)?;
            self.arm("turn/start");
            // A turn that started is never asked for a second time.
            let mut started = false;
            let outcome = self.follow_turn(
                params,
                request_id,
                on_notification,
                handler,
                &mut |turn_id| {
                    started = true;
                    on_started(turn_id);
                },
                can_retarget,
            );
            self.disarm();
            match self.settle(request_id, "turn/start", outcome) {
                Err(error) if !started && is_overloaded(&error) && attempt < OVERLOAD_RETRIES => {
                    back_off(attempt);
                    attempt += 1;
                }
                result => return result,
            }
        }
    }

    /// Read until the turn `request_id` asked for completes.
    fn follow_turn(
        &mut self,
        params: &CodexTurnStartParams,
        request_id: u64,
        on_notification: &mut dyn FnMut(&CodexNotification),
        handler: &mut dyn CodexServerRequestHandler,
        on_started: &mut dyn FnMut(&str),
        can_retarget: &mut dyn FnMut(&str, &str) -> bool,
    ) -> Result<CodexTurnOutcome, CodexClientError> {
        let mut expected_turn_id: Option<String> = None;
        let mut completion: Option<CodexTurn> = None;
        let mut notified_turn_id = None;
        let mut pending_retry = None;
        let mut retry_request: Option<String> = None;
        let mut retried = false;

        loop {
            let message = self.read_message()?;
            match classify_message(message)? {
                CodexMessage::ServerRequest { id, method, params } => {
                    self.answer_server_request(id, &method, params, handler)?;
                }
                CodexMessage::Notification {
                    method,
                    params: notification_params,
                } => {
                    let notification = parse_notification(&method, &notification_params)?;
                    if let CodexNotification::TurnStarted { thread_id, turn_id } = &notification
                        && thread_id == &params.thread_id
                        && expected_turn_id.is_none()
                    {
                        notified_turn_id = Some(turn_id.clone());
                        on_started(turn_id);
                    }
                    if let CodexNotification::TurnCompleted { thread_id, turn } = &notification
                        && thread_id == &params.thread_id
                        && expected_turn_id
                            .as_deref()
                            .is_none_or(|expected| expected == turn.id)
                    {
                        completion = Some(turn.clone());
                    }
                    on_notification(&notification);
                }
                CodexMessage::Response { id, outcome } => {
                    if retry_request
                        .as_deref()
                        .is_some_and(|retry| id.as_str() == Some(retry))
                    {
                        outcome?;
                        retry_request = None;
                        continue;
                    }
                    if let Some(attempted) = id
                        .as_str()
                        .and_then(|id| id.strip_prefix("poracode-interrupt-"))
                        && let Err(CodexClientError::Rpc { message, .. }) = &outcome
                        && !retried
                        && expected_turn_id.as_deref().or(notified_turn_id.as_deref())
                            == Some(attempted)
                        && let Some(next) = interrupt_retry_id(attempted, message)
                    {
                        // A turn/started notification can trigger Stop before turn/start replies.
                        pending_retry = Some((attempted.to_owned(), next));
                    } else if id
                        .as_str()
                        .is_some_and(|id| id.starts_with("poracode-interrupt-"))
                    {
                        continue;
                    } else if id.as_u64() != Some(request_id) {
                        if self.is_abandoned_reply(&id) {
                            continue;
                        }
                        let oob_outcome = outcome.map_err(|e| e.to_string());
                        if crate::json_lines::try_deliver_oob_response(
                            &self.oob_waiters,
                            &id,
                            oob_outcome,
                        ) {
                            continue;
                        }
                        return Err(invalid(format!(
                            "unexpected JSON-RPC response id {id}, expected {request_id}"
                        )));
                    } else {
                        // The turn itself may run for as long as it needs.
                        self.disarm();
                        let started = parse_turn_start_result(&outcome?)?;
                        if completion
                            .as_ref()
                            .is_none_or(|completed| completed.id != started.id)
                        {
                            on_started(&started.id);
                        }
                        expected_turn_id = Some(started.id);
                    }
                    if let Some(expected) = &expected_turn_id {
                        if let Some((attempted, next)) = pending_retry.take()
                            && expected == &attempted
                            && completion.as_ref().is_none_or(|turn| turn.id != *expected)
                            && can_retarget(&attempted, &next)
                        {
                            let retry_id = format!("poracode-interrupt-retry-{next}");
                            self.send_message(&json!({
                                "jsonrpc": "2.0", "id": retry_id, "method": "turn/interrupt",
                                "params": { "threadId": params.thread_id, "turnId": next }
                            }))?;
                            expected_turn_id = Some(next);
                            retry_request = Some(retry_id);
                            retried = true;
                        }
                        completion =
                            completion.filter(|turn| expected_turn_id.as_ref() == Some(&turn.id));
                    }
                }
            }

            let completion_matches = completion
                .as_ref()
                .is_some_and(|turn| expected_turn_id.as_deref() == Some(turn.id.as_str()));
            if completion_matches && let Some(turn) = completion {
                return Ok(CodexTurnOutcome {
                    thread_id: params.thread_id.clone(),
                    turn,
                });
            }
        }
    }

    /// Interrupt the in-flight turn for a thread.
    ///
    /// The settlement arrives later as a `turn/completed` notification; read
    /// it with [`Self::next_notification`].
    pub fn turn_interrupt(
        &mut self,
        thread_id: &str,
        turn_id: &str,
    ) -> Result<(), CodexClientError> {
        ensure_non_empty(thread_id, "thread id")?;
        ensure_non_empty(turn_id, "turn id")?;
        self.request(
            "turn/interrupt",
            json!({
                "threadId": thread_id,
                "turnId": turn_id
            }),
        )?;
        Ok(())
    }

    /// Steer the currently active turn (`turn/steer`) without interrupting it.
    pub fn turn_steer(
        &mut self,
        thread_id: &str,
        expected_turn_id: &str,
        prompt: &str,
    ) -> Result<Value, CodexClientError> {
        ensure_non_empty(thread_id, "thread id")?;
        ensure_non_empty(expected_turn_id, "expected turn id")?;
        if prompt.trim().is_empty() {
            return Err(invalid("steer prompt must not be empty"));
        }
        self.request(
            "turn/steer",
            json!({
                "threadId": thread_id,
                "expectedTurnId": expected_turn_id,
                "input": [{ "type": "text", "text": prompt }]
            }),
        )
    }

    /// Roll back `num_turns` completed turns on a Codex thread (`thread/rollback`).
    pub fn thread_rollback(
        &mut self,
        thread_id: &str,
        num_turns: u64,
    ) -> Result<Value, CodexClientError> {
        ensure_non_empty(thread_id, "thread id")?;
        if num_turns == 0 {
            return Err(invalid("numTurns must be >= 1"));
        }
        self.request(
            "thread/rollback",
            json!({
                "threadId": thread_id,
                "numTurns": num_turns
            }),
        )
    }

    /// Read and parse the next notification, answering server-initiated
    /// requests with `method not found`.
    ///
    /// Returns `None` when the app-server closes the stream.
    pub fn next_notification(&mut self) -> Result<Option<CodexNotification>, CodexClientError> {
        if let Some(notification) = self.pending_notifications.pop_front() {
            return Ok(Some(notification));
        }
        let mut handler = NoopServerRequestHandler;
        loop {
            let message = match self.read_message() {
                Ok(message) => message,
                Err(CodexClientError::Closed) => return Ok(None),
                Err(error) => return Err(error),
            };
            match classify_message(message)? {
                CodexMessage::ServerRequest { id, method, params } => {
                    self.answer_server_request(id, &method, params, &mut handler)?;
                }
                CodexMessage::Notification { method, params } => {
                    return parse_notification(&method, &params).map(Some);
                }
                CodexMessage::Response { id, outcome } => {
                    if self.is_abandoned_reply(&id)
                        || crate::json_lines::try_deliver_oob_response(
                            &self.oob_waiters,
                            &id,
                            outcome.map_err(|error| error.to_string()),
                        )
                    {
                        continue;
                    }
                    return Err(invalid(format!(
                        "unexpected JSON-RPC response id {id} with no pending request"
                    )));
                }
            }
        }
    }

    /// Whether a previous read already buffered messages for the idle reader.
    pub fn has_buffered_input(&self) -> bool {
        !self.pending_notifications.is_empty() || self.reader.buffer().contains(&b'\n')
    }

    /// Process one idle message, preserving ownership of the transport in the caller.
    pub fn pump_idle_message(
        &mut self,
        on_notification: &mut dyn FnMut(&CodexNotification),
        handler: &mut dyn CodexServerRequestHandler,
    ) -> Result<bool, CodexClientError> {
        if let Some(notification) = self.pending_notifications.pop_front() {
            on_notification(&notification);
            return Ok(true);
        }
        let message = match crate::json_lines::read_single_message(
            &mut self.reader,
            CodexClientError::Closed,
            |line, message| CodexClientError::MalformedJson { line, message },
        ) {
            Ok(Some(message)) if is_codex_log(&message) => return Ok(true),
            Ok(Some(message)) => message,
            Ok(None) => return Ok(true),
            Err(CodexClientError::Closed) => return Ok(false),
            Err(error) => return Err(error),
        };
        match classify_message(message)? {
            CodexMessage::ServerRequest { id, method, params } => {
                self.answer_server_request(id, &method, params, handler)?;
            }
            CodexMessage::Notification { method, params } => {
                on_notification(&parse_notification(&method, &params)?);
            }
            CodexMessage::Response { id, outcome } => {
                if !self.is_abandoned_reply(&id)
                    && !crate::json_lines::try_deliver_oob_response(
                        &self.oob_waiters,
                        &id,
                        outcome.map_err(|error| error.to_string()),
                    )
                {
                    return Err(invalid(format!("unexpected JSON-RPC response id {id}")));
                }
            }
        }
        Ok(true)
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, CodexClientError> {
        let mut attempt = 0;
        loop {
            match self.request_once(method, params.clone()) {
                Err(error) if is_overloaded(&error) && attempt < OVERLOAD_RETRIES => {
                    back_off(attempt);
                    attempt += 1;
                }
                result => return result,
            }
        }
    }

    fn request_once(&mut self, method: &str, params: Value) -> Result<Value, CodexClientError> {
        let id = self.reserve_id()?;
        self.send_request(id, method, params)?;
        self.arm(method);
        let response = self.await_response(id, method);
        self.disarm();
        self.settle(id, method, response)
    }

    fn await_response(&mut self, id: u64, method: &str) -> Result<Value, CodexClientError> {
        let mut handler = NoopServerRequestHandler;
        loop {
            let message = self.read_message()?;
            match classify_message(message)
                .map_err(|err| invalid(format!("{method} failed: {err}")))?
            {
                CodexMessage::ServerRequest {
                    id: request_id,
                    method: request_method,
                    params: request_params,
                } => {
                    self.answer_server_request(
                        request_id,
                        &request_method,
                        request_params,
                        &mut handler,
                    )?;
                }
                CodexMessage::Notification { method, params } => {
                    if self.pending_notifications.len() >= MAX_PENDING_NOTIFICATIONS {
                        return Err(invalid("Codex pending notification buffer exceeded limit"));
                    }
                    let notification = parse_notification(&method, &params)?;
                    self.pending_notifications.push_back(notification);
                }
                CodexMessage::Response {
                    id: response_id,
                    outcome,
                } => {
                    if response_id.as_u64() != Some(id) {
                        if self.is_abandoned_reply(&response_id) {
                            continue;
                        }
                        if crate::json_lines::try_deliver_oob_response(
                            &self.oob_waiters,
                            &response_id,
                            outcome.map_err(|error| error.to_string()),
                        ) {
                            continue;
                        }
                        return Err(invalid(format!(
                            "unexpected JSON-RPC response id {response_id}, expected {id}"
                        )));
                    }
                    return outcome;
                }
            }
        }
    }

    fn read_message(&mut self) -> Result<Value, CodexClientError> {
        loop {
            let message = crate::json_lines::read_message(
                &mut self.reader,
                CodexClientError::Closed,
                |line, message| CodexClientError::MalformedJson { line, message },
            )?;
            if !is_codex_log(&message) {
                return Ok(message);
            }
        }
    }

    fn reserve_id(&mut self) -> Result<u64, CodexClientError> {
        let id = self.next_id;
        self.next_id = self
            .next_id
            .checked_add(1)
            .ok_or_else(|| invalid("JSON-RPC request id overflow"))?;
        Ok(id)
    }

    fn send_request(
        &mut self,
        id: u64,
        method: &str,
        params: Value,
    ) -> Result<(), CodexClientError> {
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }))
    }

    fn send_notification(
        &mut self,
        method: &str,
        params: Option<Value>,
    ) -> Result<(), CodexClientError> {
        let mut message = json!({
            "jsonrpc": "2.0",
            "method": method
        });
        if let Some(params) = params {
            message["params"] = params;
        }
        self.send_message(&message)
    }

    fn send_message(&mut self, message: &Value) -> Result<(), CodexClientError> {
        let mut line = serde_json::to_vec(message)
            .map_err(|error| invalid(format!("could not encode JSON-RPC message: {error}")))?;
        line.push(b'\n');
        self.writer.write_all(&line)?;
        self.writer.flush()?;
        Ok(())
    }

    fn answer_server_request(
        &mut self,
        id: Value,
        method: &str,
        params: Value,
        handler: &mut dyn CodexServerRequestHandler,
    ) -> Result<(), CodexClientError> {
        // Every client of this protocol can tell the time, whatever it handles.
        if method == "currentTime/read" {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |since| since.as_secs());
            return self.send_message(&server_reply(id, Ok(json!({ "currentTimeAt": now }))));
        }
        match handler.handle_or_defer(&id, method, params) {
            Some(outcome) => self.send_message(&server_reply(id, outcome)),
            None => Ok(()),
        }
    }
}

/// One classified inbound JSON-RPC message.
enum CodexMessage {
    /// A JSON-RPC response to one of this client's requests.
    Response {
        /// Response id.
        id: Value,
        /// The response result or its JSON-RPC error.
        outcome: Result<Value, CodexClientError>,
    },
    /// A JSON-RPC notification.
    Notification {
        /// App-server method name.
        method: String,
        /// Notification params, or `null` when absent.
        params: Value,
    },
    /// A server-initiated JSON-RPC request.
    ServerRequest {
        /// Request id to answer.
        id: Value,
        /// App-server method name.
        method: String,
        /// Request params, or `null` when absent.
        params: Value,
    },
}

/// The app-server protocol also accepts envelopes without the optional
/// jsonrpc marker. Preserve opaque IDs and future method names.
pub fn validate_transport_message(message: &Value) -> Result<(), String> {
    let envelope = message.as_object().ok_or("Expected a JSON-RPC object")?;
    if envelope.get("jsonrpc").is_some_and(|v| v != "2.0") {
        return Err("Invalid JSON-RPC version".into());
    }
    if let Some(method) = envelope.get("method") {
        if method.as_str().is_some_and(|v| !v.is_empty()) {
            return Ok(());
        }
        return Err("Invalid JSON-RPC method".into());
    }
    if !envelope.contains_key("id")
        || envelope.contains_key("result") == envelope.contains_key("error")
    {
        return Err("Invalid JSON-RPC response".into());
    }
    Ok(())
}

/// Classify one validated app-server envelope for the shared native provider
/// relay. The protocol permits versionless envelopes and opaque future fields.
pub fn classify_transport_message(message: &Value) -> Result<&'static str, String> {
    validate_transport_message(message)?;
    let envelope = message.as_object().ok_or("Expected a JSON-RPC object")?;
    if envelope.contains_key("method") {
        if envelope.contains_key("id") {
            Ok("request")
        } else {
            Ok("notification")
        }
    } else {
        Ok("response")
    }
}

#[test]
fn accepts_versionless_app_server_messages_and_checks_response_shape() {
    assert!(validate_transport_message(&json!({"method":"thread/started","params":{}})).is_ok());
    assert!(validate_transport_message(&json!({"id":"opaque","result":null})).is_ok());
    assert!(validate_transport_message(&json!({"id":2,"result":null,"error":{}})).is_err());
    assert!(validate_transport_message(&json!({"jsonrpc":"1.0","method":"test"})).is_err());
    assert_eq!(
        classify_transport_message(&json!({"method":"thread/started"})),
        Ok("notification")
    );
    assert_eq!(
        classify_transport_message(&json!({"id":2,"method":"approval/request","params":{}})),
        Ok("request")
    );
    assert_eq!(
        classify_transport_message(&json!({"id":"opaque","result":null})),
        Ok("response")
    );
}

// Some app-server builds interleave structured tracing records with RPC on stdout.
fn is_codex_log(message: &Value) -> bool {
    message["timestamp"].is_string()
        && message["level"].is_string()
        && (message["fields"].is_object() || message["target"].is_string())
        && !["jsonrpc", "method", "id", "params", "result", "error"]
            .iter()
            .any(|key| message.get(*key).is_some())
}

fn classify_message(message: Value) -> Result<CodexMessage, CodexClientError> {
    let object = message
        .as_object()
        .ok_or_else(|| invalid("JSON-RPC message must be an object"))?;
    if object
        .get("jsonrpc")
        .is_some_and(|v| v.as_str() != Some("2.0"))
    {
        return Err(invalid("JSON-RPC message has invalid jsonrpc version"));
    }
    if let Some(raw_method) = object.get("method") {
        let method = raw_method
            .as_str()
            .ok_or_else(|| invalid("JSON-RPC method must be a string"))?
            .to_owned();
        let params = object.get("params").cloned().unwrap_or(Value::Null);
        if let Some(id) = object.get("id") {
            return Ok(CodexMessage::ServerRequest {
                id: id.clone(),
                method,
                params,
            });
        }
        return Ok(CodexMessage::Notification { method, params });
    }
    let id = object.get("id").cloned().ok_or_else(|| {
        let shape = [
            "error",
            "result",
            "type",
            "event",
            "data",
            "message",
            "level",
            "timestamp",
            "params",
        ]
        .into_iter()
        .filter(|key| object.contains_key(*key))
        .collect::<Vec<_>>();
        invalid(format!(
            "JSON-RPC response is missing an id ({} fields, known fields {shape:?})",
            object.len()
        ))
    })?;
    if let Some(error) = object.get("error") {
        return Ok(CodexMessage::Response {
            id,
            outcome: Err(parse_rpc_error(error)),
        });
    }
    let result = object
        .get("result")
        .cloned()
        .ok_or_else(|| invalid("JSON-RPC response carries neither result nor error"))?;
    Ok(CodexMessage::Response {
        id,
        outcome: Ok(result),
    })
}

fn parse_thread_start_result(result: Value) -> Result<CodexThreadStartOutcome, CodexClientError> {
    let thread = required_object(&result, "thread", "thread/start response")?;
    let thread_id = required_string_field(thread, "id", "thread/start response thread")?;
    let model = result
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let model_provider = result
        .get("modelProvider")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Ok(CodexThreadStartOutcome {
        thread_id,
        model,
        model_provider,
        raw: result,
    })
}

fn parse_turn_start_result(result: &Value) -> Result<CodexTurn, CodexClientError> {
    let turn = required_object(result, "turn", "turn/start response")?;
    parse_turn(turn)
}

fn parse_turn(value: &Value) -> Result<CodexTurn, CodexClientError> {
    Ok(CodexTurn {
        id: required_string_field(value, "id", "turn")?,
        status: value
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_owned(),
        error: value.get("error").and_then(turn_error_message),
        raw: value.clone(),
    })
}

/// A blocked turn can give its reason only as the misalignment explanation.
fn turn_error_message(error: &Value) -> Option<String> {
    [
        error.get("message"),
        error.pointer("/misalignment/detailedExplanation"),
    ]
    .into_iter()
    .find_map(|text| text.and_then(Value::as_str).filter(|text| !text.is_empty()))
    .map(str::to_owned)
}

fn parse_notification(method: &str, params: &Value) -> Result<CodexNotification, CodexClientError> {
    match method {
        "thread/started" => {
            let thread = required_object(params, "thread", method)?;
            Ok(CodexNotification::ThreadStarted {
                thread_id: required_string_field(thread, "id", "thread/started thread")?,
                thread: thread.clone(),
            })
        }
        "turn/started" => {
            let thread_id = required_string_field(params, "threadId", method)?;
            let turn = required_object(params, "turn", method)?;
            Ok(CodexNotification::TurnStarted {
                thread_id,
                turn_id: required_string_field(turn, "id", "turn/started turn")?,
            })
        }
        "item/agentMessage/delta" => Ok(CodexNotification::AgentMessageDelta {
            thread_id: required_string_field(params, "threadId", method)?,
            turn_id: required_string_field(params, "turnId", method)?,
            item_id: required_string_field(params, "itemId", method)?,
            delta: string_field(params, "delta", method)?,
        }),
        "item/started" => {
            let (thread_id, turn_id, item) = parse_item_notification(params, method)?;
            Ok(CodexNotification::ItemStarted {
                thread_id,
                turn_id,
                item,
            })
        }
        "item/completed" => {
            let (thread_id, turn_id, item) = parse_item_notification(params, method)?;
            Ok(CodexNotification::ItemCompleted {
                thread_id,
                turn_id,
                item,
            })
        }
        "turn/completed" => {
            let thread_id = required_string_field(params, "threadId", method)?;
            let turn = required_object(params, "turn", method)?;
            Ok(CodexNotification::TurnCompleted {
                thread_id,
                turn: parse_turn(turn)?,
            })
        }
        "error" => {
            let thread_id = required_string_field(params, "threadId", method)?;
            let turn_id = required_string_field(params, "turnId", method)?;
            let error = required_object(params, "error", method)?;
            Ok(CodexNotification::Error {
                thread_id,
                turn_id,
                message: turn_error_message(error).map_or_else(
                    || required_string_field(error, "message", "error notification"),
                    Ok,
                )?,
                error: error.clone(),
                will_retry: params
                    .get("willRetry")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            })
        }
        _ => Ok(CodexNotification::Other {
            method: method.to_owned(),
            params: params.clone(),
        }),
    }
}

fn parse_item_notification(
    params: &Value,
    method: &str,
) -> Result<(String, String, CodexItem), CodexClientError> {
    let thread_id = required_string_field(params, "threadId", method)?;
    let turn_id = required_string_field(params, "turnId", method)?;
    let item = required_object(params, "item", method)?;
    Ok((thread_id, turn_id, parse_item(item, method)?))
}

fn parse_item(value: &Value, context: &str) -> Result<CodexItem, CodexClientError> {
    let id = required_string_field(value, "id", context)?;
    let item_type = required_string_field(value, "type", context)?;
    let kind = match item_type.as_str() {
        "agentMessage" => CodexItemKind::AgentMessage {
            text: value
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        },
        "reasoning" => CodexItemKind::Reasoning,
        "commandExecution"
        | "fileChange"
        | "mcpToolCall"
        | "webSearch"
        | "dynamicToolCall"
        | "collabAgentToolCall" => CodexItemKind::ToolCall {
            tool: item_type.clone(),
            status: value
                .get("status")
                .and_then(Value::as_str)
                .map(str::to_owned),
        },
        _ => CodexItemKind::Other { item_type },
    };
    Ok(CodexItem {
        id,
        kind,
        raw: value.clone(),
    })
}

fn required_object<'a>(
    value: &'a Value,
    field: &str,
    context: &str,
) -> Result<&'a Value, CodexClientError> {
    value
        .get(field)
        .filter(|field_value| field_value.is_object())
        .ok_or_else(|| invalid(format!("{context} is missing the {field} object")))
}

fn required_string_field(
    value: &Value,
    field: &str,
    context: &str,
) -> Result<String, CodexClientError> {
    let field_value = value
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(format!("{context} is missing a string {field}")))?;
    if field_value.is_empty() {
        return Err(invalid(format!("{context} has an empty {field}")));
    }
    Ok(field_value.to_owned())
}

fn string_field(value: &Value, field: &str, context: &str) -> Result<String, CodexClientError> {
    value
        .get(field)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| invalid(format!("{context} is missing a string {field}")))
}

fn ensure_non_empty(value: &str, label: &str) -> Result<(), CodexClientError> {
    if value.trim().is_empty() {
        return Err(invalid(format!("{label} must not be empty")));
    }
    Ok(())
}

fn parse_rpc_error(value: &Value) -> CodexClientError {
    let code = value.get("code").and_then(Value::as_i64).unwrap_or(-32603);
    let message = value
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("unknown JSON-RPC error")
        .to_owned();
    CodexClientError::Rpc {
        code,
        message,
        data: value.get("data").cloned(),
    }
}

fn invalid(message: impl Into<String>) -> CodexClientError {
    CodexClientError::InvalidMessage(message.into())
}

fn is_unknown_exclude_turns_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    (lower.contains("unknown field") || lower.contains("unknown parameter"))
        && lower.contains("excludeturns")
}

/// Run the native Codex provider transport selected by `poracode-hostd
/// --codex-transport`. The provider supervisor owns process lifecycle and the
/// framing protocol while `CodexAppServerConnection` remains the RPC authority.
pub fn serve_codex_transport() -> io::Result<()> {
    crate::provider_transport::serve_provider_transport("codex")
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use std::io::Cursor;

    /// An app-server that says nothing more once its script runs out: a read
    /// under a deadline times out, as the host's pipe does.
    #[derive(Default)]
    struct Stalling {
        /// `None` is a wait that outlives the deadline.
        script: VecDeque<Option<Value>>,
        deadline: Option<Instant>,
        /// The deadline in force at each message handed out, in seconds.
        allowed: Vec<Option<u64>>,
    }

    impl Read for Stalling {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            match self.script.pop_front() {
                Some(Some(message)) => {
                    let line = format!("{message}\n");
                    assert!(line.len() <= out.len());
                    out[..line.len()].copy_from_slice(line.as_bytes());
                    self.allowed.push(self.deadline.map(|deadline| {
                        deadline
                            .duration_since(Instant::now())
                            .as_secs_f64()
                            .round() as u64
                    }));
                    Ok(line.len())
                }
                _ if self.deadline.is_some() => Err(io::ErrorKind::TimedOut.into()),
                _ => Ok(0),
            }
        }
    }

    fn stalling(script: Vec<Option<Value>>) -> CodexClient<Stalling, Vec<u8>> {
        let server = Stalling {
            script: script.into(),
            ..Stalling::default()
        };
        let mut client = CodexClient::new(server, Vec::new());
        client.bound_requests(|server, deadline| std::mem::replace(&mut server.deadline, deadline));
        client
    }

    #[test]
    fn a_request_left_unanswered_times_out_and_its_late_reply_is_dropped() {
        let mut client = stalling(vec![
            None,
            Some(json!({"id":1, "result":{}})),
            Some(json!({"id":2, "result":{}})),
        ]);
        let error = client.thread_unsubscribe("t1").expect_err("no reply");
        assert_eq!(
            error.to_string(),
            "Timed out waiting for Codex app-server response to thread/unsubscribe."
        );
        assert_eq!(client.reader_mut().deadline, None);
        client.thread_unsubscribe("t1").expect("the next request");
    }

    #[test]
    fn a_resume_is_given_longer_and_a_started_turn_has_no_limit() {
        let mut client = stalling(vec![Some(json!({"id":1, "result":{}}))]);
        client.request("thread/resume", json!({})).expect("resumed");
        assert_eq!(client.reader_mut().allowed, [Some(120)]);

        let turn = |status| json!({"threadId":"t1", "turn":{"id":"u1", "status":status}});
        let mut client = stalling(vec![
            Some(json!({"id":1, "result":{"turn":{"id":"u1", "status":"inProgress"}}})),
            Some(json!({"method":"turn/completed", "params":turn("completed")})),
        ]);
        client
            .turn_start(&CodexTurnStartParams::text("t1", "hello"), &mut |_| {})
            .expect("completed");
        assert_eq!(client.reader_mut().allowed, [Some(30), None]);

        let mut client = stalling(vec![None]);
        let error = client
            .turn_start(&CodexTurnStartParams::text("t1", "hello"), &mut |_| {})
            .expect_err("never started");
        assert!(matches!(error, CodexClientError::TimedOut(method) if method == "turn/start"));
    }

    fn scripted(lines: &[Value]) -> CodexClient<Cursor<Vec<u8>>, Vec<u8>> {
        let mut input = Vec::new();
        for line in lines {
            input.extend_from_slice(line.to_string().as_bytes());
            input.push(b'\n');
        }
        CodexClient::new(Cursor::new(input), Vec::new())
    }

    fn client_with_raw_input(input: &str) -> CodexClient<Cursor<Vec<u8>>, Vec<u8>> {
        CodexClient::new(Cursor::new(input.as_bytes().to_vec()), Vec::new())
    }

    #[test]
    fn resume_rejects_a_different_thread() {
        let mut client = scripted(&[json!({"id":1,"result":{"thread":{"id":"other"}}})]);
        let error = client
            .thread_resume(&CodexThreadResumeParams::new("expected"))
            .expect_err("mismatch");
        assert!(error.to_string().contains("different thread id"));
    }

    #[test]
    fn writes_each_rpc_frame_in_one_call() {
        #[derive(Default)]
        struct FrameWrites(Vec<Vec<u8>>);

        impl Write for FrameWrites {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                self.0.push(bytes.to_vec());
                Ok(bytes.len())
            }

            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let input = format!("{}\n", initialize_response(1));
        let mut client = CodexClient::new(Cursor::new(input.into_bytes()), FrameWrites::default());
        client
            .initialize(
                &CodexClientInfo::new("test", "1"),
                CodexClientCapabilities::default(),
            )
            .expect("initialize");
        let writes = &client.writer().0;
        assert_eq!(writes.len(), 2);
        for (frame, method) in writes.iter().zip(["initialize", "initialized"]) {
            assert_eq!(frame.last(), Some(&b'\n'));
            let message: Value = serde_json::from_slice(frame).expect("complete JSON frame");
            assert_eq!(message["method"], method);
        }
    }

    #[test]
    fn tracing_output_does_not_consume_or_mask_rpc_responses() {
        let log = json!({"timestamp":"2026-01-01T00:00:00Z","level":"WARN","fields":{"message":"fixture"},"target":"codex_core"});
        let mut client = scripted(&[
            log.clone(),
            log.clone(),
            json!({"id":1,"result":{"thread":{"id":"owned"}}}),
        ]);
        assert!(
            client
                .pump_idle_message(
                    &mut |_| panic!("unexpected notification"),
                    &mut NoopServerRequestHandler
                )
                .expect("idle log")
        );
        assert_eq!(
            client
                .thread_start(&CodexThreadStartParams::new("/work"))
                .expect("thread")
                .thread_id,
            "owned"
        );
        let mut malformed = log;
        malformed["result"] = json!({});
        let mut client = scripted(&[malformed]);
        assert!(
            client
                .request("test", json!({}))
                .expect_err("missing id")
                .to_string()
                .contains("missing an id")
        );
    }

    #[test]
    fn idle_oob_response_is_delivered_without_consuming_the_next_response() {
        let mut client = scripted(&[
            json!({"jsonrpc":"2.0", "id":"goal-1", "result":{"ok":true}}),
            json!({"jsonrpc":"2.0", "id":1, "result":{}}),
        ]);
        let (tx, rx) = std::sync::mpsc::channel();
        client
            .oob_waiters()
            .lock()
            .expect("waiters")
            .insert("goal-1".into(), tx);
        assert!(
            client
                .pump_idle_message(&mut |_| {}, &mut NoopServerRequestHandler)
                .expect("pump")
        );
        assert_eq!(
            rx.recv().expect("reply").expect("success"),
            json!({"ok":true})
        );
        assert!(client.request("test", json!({})).is_ok());
    }

    #[test]
    fn idle_notification_after_goal_ack_is_pumped() {
        let mut client = scripted(&[
            json!({"jsonrpc":"2.0", "id":"goal-1", "result":{}}),
            notify(
                "thread/goal/updated",
                json!({"threadId":"remote", "goal":{"status":"paused"}}),
            ),
        ]);
        let (tx, rx) = std::sync::mpsc::channel();
        client
            .oob_waiters()
            .lock()
            .expect("waiters")
            .insert("goal-1".into(), tx);
        assert!(
            client
                .pump_idle_message(&mut |_| {}, &mut NoopServerRequestHandler)
                .expect("ack")
        );
        assert!(rx.recv().expect("reply").is_ok());
        assert!(client.has_buffered_input());
        let mut received = false;
        assert!(client.pump_idle_message(&mut |notification| {
            received = matches!(notification, CodexNotification::Other { method, .. } if method == "thread/goal/updated");
        }, &mut NoopServerRequestHandler).expect("notification"));
        assert!(received);
    }

    #[test]
    fn idle_reader_does_not_report_partial_lines_as_ready() {
        let mut client = client_with_raw_input(
            "{\"jsonrpc\":\"2.0\",\"id\":\"goal-1\",\"result\":{}}\n{\"partial\":",
        );
        let (tx, rx) = std::sync::mpsc::channel();
        client
            .oob_waiters()
            .lock()
            .expect("waiters")
            .insert("goal-1".into(), tx);
        assert!(
            client
                .pump_idle_message(&mut |_| {}, &mut NoopServerRequestHandler)
                .expect("ack")
        );
        assert!(rx.recv().expect("reply").is_ok());
        assert!(!client.has_buffered_input());
    }

    #[test]
    fn idle_blank_line_does_not_read_the_following_frame() {
        let mut client =
            client_with_raw_input("\n{\"jsonrpc\":\"2.0\",\"id\":\"goal-1\",\"result\":{}}\n");
        let (tx, rx) = std::sync::mpsc::channel();
        client
            .oob_waiters()
            .lock()
            .expect("waiters")
            .insert("goal-1".into(), tx);
        assert!(
            client
                .pump_idle_message(&mut |_| {}, &mut NoopServerRequestHandler)
                .expect("blank")
        );
        assert!(rx.try_recv().is_err());
        assert!(client.has_buffered_input());
        assert!(
            client
                .pump_idle_message(&mut |_| {}, &mut NoopServerRequestHandler)
                .expect("ack")
        );
        assert!(rx.recv().expect("reply").is_ok());
    }

    fn written_messages(writer: &[u8]) -> Vec<Value> {
        writer
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).expect("written JSON"))
            .collect()
    }

    fn notify(method: &str, params: Value) -> Value {
        json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        })
    }

    fn initialize_response(id: u64) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "userAgent": "codex-app-server/0.1.0",
                "codexHome": "/home/test/.codex",
                "platformFamily": "unix",
                "platformOs": "linux"
            }
        })
    }

    fn turn(id: &str, status: &str) -> Value {
        json!({
            "id": id,
            "status": status,
            "items": [],
            "error": null
        })
    }

    #[test]
    fn initialize_sends_client_info_capabilities_and_the_initialized_notification() {
        let mut client = scripted(&[initialize_response(1)]);
        let response = client
            .initialize(
                &CodexClientInfo::new("poracode", "0.1.0"),
                CodexClientCapabilities {
                    experimental_api: true,
                    request_attestation: false,
                },
            )
            .expect("initialize");

        assert_eq!(response.user_agent, "codex-app-server/0.1.0");
        assert_eq!(response.codex_home, "/home/test/.codex");
        assert_eq!(response.platform_family, "unix");
        assert_eq!(response.platform_os, "linux");

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["jsonrpc"], "2.0");
        assert_eq!(messages[0]["id"], 1);
        assert_eq!(messages[0]["method"], "initialize");
        assert_eq!(messages[0]["params"]["clientInfo"]["name"], "poracode");
        assert_eq!(messages[0]["params"]["clientInfo"]["version"], "0.1.0");
        assert_eq!(
            messages[0]["params"]["capabilities"]["experimentalApi"],
            true
        );
        assert_eq!(
            messages[0]["params"]["capabilities"]["requestAttestation"],
            false
        );
        assert_eq!(messages[1]["method"], "initialized");
        assert!(messages[1].get("id").is_none());
        assert!(messages[1].get("params").is_none());
    }

    #[test]
    fn initialize_reports_a_json_rpc_error() {
        let mut client = scripted(&[json!({
            "jsonrpc": "2.0",
            "id": 1,
            "error": {
                "code": -32602,
                "message": "Invalid params",
                "data": { "field": "clientInfo" }
            }
        })]);
        match client.initialize(
            &CodexClientInfo::new("poracode", "0.1.0"),
            CodexClientCapabilities::default(),
        ) {
            Err(CodexClientError::Rpc {
                code,
                message,
                data,
            }) => {
                assert_eq!(code, -32602);
                assert_eq!(message, "Invalid params");
                assert_eq!(data.expect("error data")["field"], "clientInfo");
            }
            other => panic!("expected an RPC error, got {other:?}"),
        }
        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["method"], "initialize");
    }

    #[test]
    fn thread_start_returns_the_thread_id_and_sends_the_thread_params() {
        let mut client = scripted(&[
            notify("thread/started", json!({ "thread": { "id": "thread-1" } })),
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": {
                    "thread": { "id": "thread-1" },
                    "model": "gpt-5",
                    "modelProvider": "openai",
                    "cwd": "/work/project"
                }
            }),
        ]);
        let params = CodexThreadStartParams::new("/work/project")
            .with_model("gpt-5")
            .with_approval_policy("on-request")
            .with_approvals_reviewer("user")
            .with_sandbox("workspace-write")
            .with_config(json!({ "model_reasoning_effort": "high" }))
            .with_base_instructions("Be brief.");

        let outcome = client.thread_start(&params).expect("thread/start");

        assert_eq!(outcome.thread_id, "thread-1");
        assert_eq!(outcome.model.as_deref(), Some("gpt-5"));
        assert_eq!(outcome.model_provider.as_deref(), Some("openai"));
        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["method"], "thread/start");
        assert_eq!(messages[0]["params"]["cwd"], "/work/project");
        assert_eq!(messages[0]["params"]["model"], "gpt-5");
        assert_eq!(messages[0]["params"]["approvalPolicy"], "on-request");
        assert_eq!(messages[0]["params"]["approvalsReviewer"], "user");
        assert_eq!(messages[0]["params"]["sandbox"], "workspace-write");
        assert_eq!(
            messages[0]["params"]["config"]["model_reasoning_effort"],
            "high"
        );
        assert_eq!(messages[0]["params"]["baseInstructions"], "Be brief.");
    }

    #[test]
    fn thread_start_notifications_are_delivered_before_the_next_turn() {
        let mut client = scripted(&[
            notify("thread/started", json!({ "thread": { "id": "thread-1" } })),
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": { "thread": { "id": "thread-1" } }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "result": { "turn": turn("turn-1", "inProgress") }
            }),
            notify(
                "turn/completed",
                json!({ "threadId": "thread-1", "turn": turn("turn-1", "completed") }),
            ),
        ]);
        client
            .thread_start(&CodexThreadStartParams::new("/work"))
            .expect("thread/start");
        let mut seen = Vec::new();

        client
            .turn_start(
                &CodexTurnStartParams::text("thread-1", "Ping"),
                &mut |notification| seen.push(notification.clone()),
            )
            .expect("turn/start");

        assert_eq!(seen.len(), 2);
        assert_eq!(
            seen[0],
            CodexNotification::ThreadStarted {
                thread_id: "thread-1".to_owned(),
                thread: json!({"id":"thread-1"}),
            }
        );
        assert!(matches!(seen[1], CodexNotification::TurnCompleted { .. }));
    }

    #[test]
    fn turn_settings_only_send_supported_keys_and_preserve_null_tier() {
        let mut turn = CodexTurnStartParams::text("thread-1", "Ping");
        assert!(
            turn.to_params()
                .expect("valid turn")
                .get("effort")
                .is_none()
        );
        turn.settings = json!({
            "model": "gpt-5.6-terra", "effort": "low", "summary": "auto",
            "approvalPolicy": "on-request", "approvalsReviewer": "user",
            "sandboxPolicy": { "type": "readOnly" },
            "collaborationMode": { "mode": "plan" }, "serviceTier": null,
            "threadId": "other", "input": []
        });
        let params = turn.to_params().expect("valid turn");
        assert_eq!(params["model"], "gpt-5.6-terra");
        assert_eq!(params["effort"], "low");
        assert_eq!(params["summary"], "auto");
        assert_eq!(params["approvalPolicy"], "on-request");
        assert_eq!(params["approvalsReviewer"], "user");
        assert_eq!(params["sandboxPolicy"]["type"], "readOnly");
        assert_eq!(params["collaborationMode"]["mode"], "plan");
        assert!(params.get("serviceTier").is_some_and(Value::is_null));
        assert_eq!(params["threadId"], "thread-1");
        assert_eq!(params["input"][0]["text"], "Ping");
    }

    #[test]
    fn thread_start_rejects_an_empty_cwd_without_writing() {
        let mut client = scripted(&[]);
        match client.thread_start(&CodexThreadStartParams::new(" ")) {
            Err(CodexClientError::InvalidMessage(message)) => {
                assert!(message.contains("cwd"), "{message}");
            }
            other => panic!("expected an empty-cwd rejection, got {other:?}"),
        }
        assert!(written_messages(client.writer()).is_empty());
    }

    #[test]
    fn thread_start_rejects_a_response_without_a_thread_id() {
        let mut client = scripted(&[json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": { "thread": {} }
        })]);
        match client.thread_start(&CodexThreadStartParams::new("/work")) {
            Err(CodexClientError::InvalidMessage(message)) => {
                assert!(message.contains("thread"), "{message}");
            }
            other => panic!("expected a missing-thread-id rejection, got {other:?}"),
        }
    }

    #[test]
    fn turn_start_streams_deltas_tool_calls_and_turn_completion() {
        let mut client = scripted(&[
            notify(
                "turn/started",
                json!({ "threadId": "thread-1", "turn": turn("turn-1", "inProgress") }),
            ),
            notify(
                "item/started",
                json!({
                    "threadId": "thread-1",
                    "turnId": "turn-1",
                    "item": { "id": "msg-1", "type": "agentMessage", "text": "" }
                }),
            ),
            notify(
                "item/agentMessage/delta",
                json!({
                    "threadId": "thread-1",
                    "turnId": "turn-1",
                    "itemId": "msg-1",
                    "delta": "Hel"
                }),
            ),
            notify(
                "item/agentMessage/delta",
                json!({
                    "threadId": "thread-1",
                    "turnId": "turn-1",
                    "itemId": "msg-1",
                    "delta": "lo"
                }),
            ),
            notify(
                "item/started",
                json!({
                    "threadId": "thread-1",
                    "turnId": "turn-1",
                    "item": {
                        "id": "cmd-1",
                        "type": "commandExecution",
                        "command": "ls",
                        "status": "inProgress"
                    }
                }),
            ),
            notify(
                "item/completed",
                json!({
                    "threadId": "thread-1",
                    "turnId": "turn-1",
                    "item": {
                        "id": "cmd-1",
                        "type": "commandExecution",
                        "command": "ls",
                        "status": "completed",
                        "exitCode": 0
                    }
                }),
            ),
            notify(
                "thread/tokenUsage/updated",
                json!({ "threadId": "thread-1", "tokenUsage": { "total": 3 } }),
            ),
            notify(
                "item/completed",
                json!({
                    "threadId": "thread-1",
                    "turnId": "turn-1",
                    "item": { "id": "msg-1", "type": "agentMessage", "text": "Hello" }
                }),
            ),
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": { "turn": turn("turn-1", "inProgress") }
            }),
            notify(
                "turn/completed",
                json!({ "threadId": "thread-1", "turn": turn("turn-1", "completed") }),
            ),
        ]);
        let mut seen = Vec::new();

        let outcome = client
            .turn_start(
                &CodexTurnStartParams::text("thread-1", "List the files"),
                &mut |notification| seen.push(notification.clone()),
            )
            .expect("turn/start");

        assert_eq!(outcome.thread_id, "thread-1");
        assert_eq!(outcome.turn.id, "turn-1");
        assert_eq!(outcome.turn.status, "completed");
        assert_eq!(seen.len(), 9);
        assert_eq!(
            seen[0],
            CodexNotification::TurnStarted {
                thread_id: "thread-1".to_owned(),
                turn_id: "turn-1".to_owned(),
            }
        );
        assert_eq!(
            seen[1],
            CodexNotification::ItemStarted {
                thread_id: "thread-1".to_owned(),
                turn_id: "turn-1".to_owned(),
                item: CodexItem {
                    id: "msg-1".to_owned(),
                    kind: CodexItemKind::AgentMessage {
                        text: String::new()
                    },
                    raw: json!({ "id": "msg-1", "type": "agentMessage", "text": "" }),
                },
            }
        );
        assert_eq!(
            seen[2],
            CodexNotification::AgentMessageDelta {
                thread_id: "thread-1".to_owned(),
                turn_id: "turn-1".to_owned(),
                item_id: "msg-1".to_owned(),
                delta: "Hel".to_owned(),
            }
        );
        assert_eq!(
            seen[3],
            CodexNotification::AgentMessageDelta {
                thread_id: "thread-1".to_owned(),
                turn_id: "turn-1".to_owned(),
                item_id: "msg-1".to_owned(),
                delta: "lo".to_owned(),
            }
        );
        assert!(matches!(
            &seen[4],
            CodexNotification::ItemStarted {
                item: CodexItem {
                    kind: CodexItemKind::ToolCall { tool, status },
                    ..
                },
                ..
            } if tool == "commandExecution" && status.as_deref() == Some("inProgress")
        ));
        assert!(matches!(
            &seen[5],
            CodexNotification::ItemCompleted {
                item: CodexItem {
                    kind: CodexItemKind::ToolCall { tool, status },
                    ..
                },
                ..
            } if tool == "commandExecution" && status.as_deref() == Some("completed")
        ));
        assert_eq!(
            seen[6],
            CodexNotification::Other {
                method: "thread/tokenUsage/updated".to_owned(),
                params: json!({ "threadId": "thread-1", "tokenUsage": { "total": 3 } }),
            }
        );
        assert!(matches!(
            &seen[7],
            CodexNotification::ItemCompleted {
                item: CodexItem {
                    kind: CodexItemKind::AgentMessage { text },
                    ..
                },
                ..
            } if text == "Hello"
        ));
        assert!(matches!(
            &seen[8],
            CodexNotification::TurnCompleted { thread_id, turn }
                if thread_id == "thread-1" && turn.status == "completed"
        ));

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["method"], "turn/start");
        assert_eq!(messages[0]["params"]["threadId"], "thread-1");
        assert_eq!(messages[0]["params"]["input"][0]["type"], "text");
        assert_eq!(messages[0]["params"]["input"][0]["text"], "List the files");
        assert_eq!(
            messages[0]["params"]["input"][0]["text_elements"],
            json!([])
        );
    }

    #[test]
    fn turn_start_retargets_a_rejected_interrupt_before_settlement() {
        let mut client = scripted(&[
            json!({"jsonrpc":"2.0","id":1,"result":{"turn":turn("stale","inProgress")}}),
            json!({"jsonrpc":"2.0","id":"poracode-interrupt-stale","error":{
                "code":-32602,"message":"expected active turn id live but found stale"
            }}),
            notify(
                "turn/completed",
                json!({"threadId":"thread-1","turn":turn("live","interrupted")}),
            ),
            json!({"jsonrpc":"2.0","id":"poracode-interrupt-retry-live","result":{}}),
            json!({"jsonrpc":"2.0","id":2,"result":{"turn":turn("next","inProgress")}}),
            notify(
                "turn/completed",
                json!({"threadId":"thread-1","turn":turn("next","completed")}),
            ),
        ]);
        let mut retargets = Vec::new();
        let outcome = client
            .turn_start_with_interrupt_retry(
                &CodexTurnStartParams::text("thread-1", "Ping"),
                &mut |_| {},
                &mut NoopServerRequestHandler,
                &mut |_| {},
                &mut |old, next| {
                    retargets.push((old.to_owned(), next.to_owned()));
                    true
                },
            )
            .expect("retargeted turn");
        assert_eq!(outcome.turn.id, "live");
        assert_eq!(retargets, [("stale".to_owned(), "live".to_owned())]);
        let messages = written_messages(client.writer());
        assert_eq!(messages[1]["method"], "turn/interrupt");
        assert_eq!(messages[1]["params"]["turnId"], "live");
        let next = client
            .turn_start(&CodexTurnStartParams::text("thread-1", "Next"), &mut |_| {})
            .expect("next turn after late interrupt acknowledgement");
        assert_eq!(next.turn.id, "next");
    }

    #[test]
    fn turn_start_handles_interrupt_rejection_before_start_response() {
        let mut client = scripted(&[
            notify(
                "turn/started",
                json!({"threadId":"thread-1","turn":turn("stale","inProgress")}),
            ),
            json!({"jsonrpc":"2.0","id":"poracode-interrupt-stale","error":{
                "code":-32602,"message":"expected active turn id live but found stale"
            }}),
            json!({"jsonrpc":"2.0","id":1,"result":{"turn":turn("stale","inProgress")}}),
            notify(
                "turn/completed",
                json!({"threadId":"thread-1","turn":turn("live","interrupted")}),
            ),
        ]);
        let outcome = client
            .turn_start_with_interrupt_retry(
                &CodexTurnStartParams::text("thread-1", "Ping"),
                &mut |_| {},
                &mut NoopServerRequestHandler,
                &mut |_| {},
                &mut |old, next| old == "stale" && next == "live",
            )
            .expect("retargeted turn");
        assert_eq!(outcome.turn.id, "live");
        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1]["params"]["turnId"], "live");
    }

    #[test]
    fn early_interrupt_rejection_cannot_override_a_different_start_response() {
        let mut client = scripted(&[
            notify(
                "turn/started",
                json!({"threadId":"thread-1","turn":turn("stale","inProgress")}),
            ),
            json!({"jsonrpc":"2.0","id":"poracode-interrupt-stale","error":{
                "code":-32602,"message":"expected active turn id sibling but found stale"
            }}),
            json!({"jsonrpc":"2.0","id":1,"result":{"turn":turn("current","inProgress")}}),
            notify(
                "turn/completed",
                json!({"threadId":"thread-1","turn":turn("current","completed")}),
            ),
        ]);
        let outcome = client
            .turn_start_with_interrupt_retry(
                &CodexTurnStartParams::text("thread-1", "Ping"),
                &mut |_| {},
                &mut NoopServerRequestHandler,
                &mut |_| {},
                &mut |_, _| true,
            )
            .expect("authoritative start response");
        assert_eq!(outcome.turn.id, "current");
        assert_eq!(written_messages(client.writer()).len(), 1);
    }

    #[test]
    fn turn_start_does_not_retarget_an_unowned_interrupt() {
        let mut client = scripted(&[
            json!({"jsonrpc":"2.0","id":1,"result":{"turn":turn("stale","inProgress")}}),
            json!({"jsonrpc":"2.0","id":"poracode-interrupt-stale","error":{
                "code":-32602,"message":"expected active turn id sibling but found stale"
            }}),
            notify(
                "turn/completed",
                json!({"threadId":"thread-1","turn":turn("stale","interrupted")}),
            ),
        ]);
        let outcome = client
            .turn_start_with_interrupt_retry(
                &CodexTurnStartParams::text("thread-1", "Ping"),
                &mut |_| {},
                &mut NoopServerRequestHandler,
                &mut |_| {},
                &mut |_, _| false,
            )
            .expect("original turn");
        assert_eq!(outcome.turn.id, "stale");
        assert_eq!(written_messages(client.writer()).len(), 1);
    }

    #[test]
    fn turn_start_ignores_completions_for_another_thread() {
        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": { "turn": turn("turn-1", "inProgress") }
            }),
            notify(
                "turn/completed",
                json!({ "threadId": "child-thread", "turn": turn("child-turn", "completed") }),
            ),
            notify(
                "item/agentMessage/delta",
                json!({
                    "threadId": "thread-1",
                    "turnId": "turn-1",
                    "itemId": "msg-1",
                    "delta": "parent"
                }),
            ),
            notify(
                "turn/completed",
                json!({ "threadId": "thread-1", "turn": turn("turn-1", "completed") }),
            ),
        ]);
        let mut seen = Vec::new();

        let outcome = client
            .turn_start(
                &CodexTurnStartParams::text("thread-1", "Ping"),
                &mut |notification| seen.push(notification.clone()),
            )
            .expect("turn/start");

        assert_eq!(outcome.turn.id, "turn-1");
        assert_eq!(outcome.turn.status, "completed");
        assert_eq!(seen.len(), 3);
        assert_eq!(
            seen[0],
            CodexNotification::TurnCompleted {
                thread_id: "child-thread".to_owned(),
                turn: CodexTurn {
                    id: "child-turn".to_owned(),
                    status: "completed".to_owned(),
                    error: None,
                    raw: turn("child-turn", "completed"),
                },
            }
        );
    }

    #[test]
    fn turn_start_reports_remote_id_before_processing_interrupt_response() {
        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0", "id": 1,
                "result": { "turn": turn("remote-turn", "inProgress") }
            }),
            notify(
                "turn/started",
                json!({"threadId":"thread-1","turn":turn("unrelated","inProgress")}),
            ),
            json!({ "jsonrpc": "2.0", "id": "poracode-interrupt-1", "result": {} }),
            notify(
                "turn/completed",
                json!({ "threadId": "thread-1", "turn": turn("remote-turn", "interrupted") }),
            ),
        ]);
        client
            .pending_notifications
            .push_back(CodexNotification::TurnStarted {
                thread_id: "thread-1".into(),
                turn_id: "previous".into(),
            });
        let waiters = client.oob_waiters();
        let mut started = Vec::new();
        let outcome = client
            .turn_start_with_handler_on_started(
                &CodexTurnStartParams::text("thread-1", "Ping"),
                &mut |_| {},
                &mut NoopServerRequestHandler,
                &mut |id| {
                    started.push(id.to_owned());
                },
            )
            .expect("turn/start with interrupt response");
        assert_eq!(started, ["remote-turn"]);
        assert_eq!(outcome.turn.status, "interrupted");
        assert!(waiters.lock().expect("waiters").is_empty());
    }

    #[test]
    fn turn_start_answers_server_requests_and_keeps_streaming() {
        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "id": "approval-1",
                "method": "item/commandExecution/requestApproval",
                "params": { "threadId": "thread-1", "turnId": "turn-1" }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": { "turn": turn("turn-1", "inProgress") }
            }),
            notify(
                "turn/completed",
                json!({ "threadId": "thread-1", "turn": turn("turn-1", "completed") }),
            ),
        ]);

        let outcome = client
            .turn_start(
                &CodexTurnStartParams::text("thread-1", "Run it"),
                &mut |_| {},
            )
            .expect("turn/start");

        assert_eq!(outcome.turn.status, "completed");
        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1]["id"], "approval-1");
        assert_eq!(messages[1]["error"]["code"], -32601);
        assert!(
            messages[1]["error"]["message"]
                .as_str()
                .expect("message")
                .contains("item/commandExecution/requestApproval")
        );
    }

    #[test]
    fn turn_start_with_handler_answers_an_approval_request_mid_turn() {
        #[derive(Default)]
        struct ApprovalHandler {
            requests: Vec<(String, Value)>,
        }

        impl CodexServerRequestHandler for ApprovalHandler {
            fn handle_request(
                &mut self,
                method: &str,
                params: Value,
            ) -> Result<Value, CodexServerRequestError> {
                self.requests.push((method.to_owned(), params));
                Ok(json!({ "decision": "approved" }))
            }
        }

        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "id": "approval-1",
                "method": "item/commandExecution/requestApproval",
                "params": {
                    "threadId": "thread-1",
                    "turnId": "turn-1",
                    "command": ["rm", "-rf", "build"]
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": { "turn": turn("turn-1", "inProgress") }
            }),
            notify(
                "turn/completed",
                json!({ "threadId": "thread-1", "turn": turn("turn-1", "completed") }),
            ),
        ]);
        let mut handler = ApprovalHandler::default();

        let outcome = client
            .turn_start_with_handler(
                &CodexTurnStartParams::text("thread-1", "Clean the build"),
                &mut |_| {},
                &mut handler,
            )
            .expect("turn/start with handler");

        assert_eq!(outcome.turn.status, "completed");
        assert_eq!(handler.requests.len(), 1);
        assert_eq!(
            handler.requests[0].0,
            "item/commandExecution/requestApproval"
        );
        assert_eq!(
            handler.requests[0].1["command"],
            json!(["rm", "-rf", "build"])
        );
        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1]["jsonrpc"], "2.0");
        assert_eq!(messages[1]["id"], "approval-1");
        assert_eq!(messages[1]["result"], json!({ "decision": "approved" }));
    }

    #[test]
    fn turn_start_with_handler_sends_handler_errors_as_json_rpc_errors() {
        #[derive(Default)]
        struct DenyingHandler;

        impl CodexServerRequestHandler for DenyingHandler {
            fn handle_request(
                &mut self,
                _method: &str,
                _params: Value,
            ) -> Result<Value, CodexServerRequestError> {
                Err(
                    CodexServerRequestError::new(-32000, "user denied the command")
                        .with_data(json!({ "reason": "denied" })),
                )
            }
        }

        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "id": 7,
                "method": "item/tool/requestUserInput",
                "params": { "questions": [] }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": { "turn": turn("turn-1", "inProgress") }
            }),
            notify(
                "turn/completed",
                json!({ "threadId": "thread-1", "turn": turn("turn-1", "completed") }),
            ),
        ]);
        let mut handler = DenyingHandler;

        client
            .turn_start_with_handler(
                &CodexTurnStartParams::text("thread-1", "Ask me"),
                &mut |_| {},
                &mut handler,
            )
            .expect("turn/start with handler");

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1]["id"], 7);
        assert_eq!(messages[1]["error"]["code"], -32000);
        assert_eq!(messages[1]["error"]["message"], "user denied the command");
        assert_eq!(messages[1]["error"]["data"]["reason"], "denied");
    }

    #[test]
    fn turn_start_rejects_an_unexpected_response_id() {
        let mut client = scripted(&[json!({
            "jsonrpc": "2.0",
            "id": 9,
            "result": { "turn": turn("turn-1", "inProgress") }
        })]);
        match client.turn_start(&CodexTurnStartParams::text("thread-1", "Ping"), &mut |_| {}) {
            Err(CodexClientError::InvalidMessage(message)) => {
                assert!(
                    message.contains("unexpected JSON-RPC response id"),
                    "{message}"
                );
            }
            other => panic!("expected an unexpected-id rejection, got {other:?}"),
        }
    }

    #[test]
    fn server_error_text_is_what_the_app_server_said() {
        let refused = CodexClientError::Rpc {
            code: -32000,
            message: "busy: try later".to_owned(),
            data: None,
        };
        assert_eq!(server_error_text(&refused.to_string()), "busy: try later");
        assert_eq!(server_error_text("session closed"), "session closed");
    }

    #[test]
    fn a_busy_server_is_asked_again_and_the_time_is_told() {
        let busy = |id| json!({"id":id,"error":{"code":-32001,"message":"Server overloaded"}});
        let mut client = scripted(&[
            busy(1),
            json!({"id":"t","method":"currentTime/read","params":{}}),
            json!({"id":2,"result":{}}),
        ]);
        client
            .request("thread/start", json!({}))
            .expect("second try");
        let written = String::from_utf8(client.writer().clone()).expect("utf8");
        assert_eq!(written.matches("thread/start").count(), 2);
        assert!(written.contains("\"currentTimeAt\":"), "{written}");

        let mut client = scripted(&[busy(1), busy(2), busy(3)]);
        let error = client
            .turn_start(&CodexTurnStartParams::text("thread-1", "Ping"), &mut |_| {})
            .expect_err("still busy");
        assert!(is_overloaded(&error), "{error}");
    }

    #[test]
    fn turn_start_reports_a_json_rpc_error() {
        let mut client = scripted(&[json!({
            "jsonrpc": "2.0",
            "id": 1,
            "error": {
                "code": -32000,
                "message": "Server overloaded",
                "data": { "retryAfterMs": 100 }
            }
        })]);
        match client.turn_start(&CodexTurnStartParams::text("thread-1", "Ping"), &mut |_| {}) {
            Err(CodexClientError::Rpc {
                code,
                message,
                data,
            }) => {
                assert_eq!(code, -32000);
                assert_eq!(message, "Server overloaded");
                assert_eq!(data.expect("error data")["retryAfterMs"], 100);
            }
            other => panic!("expected an RPC error, got {other:?}"),
        }
    }

    #[test]
    fn turn_start_rejects_empty_thread_ids_and_empty_input() {
        let mut client = scripted(&[]);
        match client.turn_start(&CodexTurnStartParams::text(" ", "Ping"), &mut |_| {}) {
            Err(CodexClientError::InvalidMessage(message)) => {
                assert!(message.contains("thread id"), "{message}");
            }
            other => panic!("expected an empty-thread rejection, got {other:?}"),
        }
        let empty_input = CodexTurnStartParams {
            thread_id: "thread-1".to_owned(),
            input: Vec::new(),
            settings: Value::Null,
        };
        match client.turn_start(&empty_input, &mut |_| {}) {
            Err(CodexClientError::InvalidMessage(message)) => {
                assert!(message.contains("input"), "{message}");
            }
            other => panic!("expected an empty-input rejection, got {other:?}"),
        }
        assert!(written_messages(client.writer()).is_empty());
    }

    #[test]
    fn turn_interrupt_sends_ids_and_next_notification_reports_completion() {
        let mut client = scripted(&[
            notify(
                "turn/completed",
                json!({ "threadId": "thread-1", "turn": turn("turn-1", "interrupted") }),
            ),
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": {}
            }),
        ]);

        client
            .turn_interrupt("thread-1", "turn-1")
            .expect("turn/interrupt");

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["method"], "turn/interrupt");
        assert_eq!(messages[0]["params"]["threadId"], "thread-1");
        assert_eq!(messages[0]["params"]["turnId"], "turn-1");

        let notification = client
            .next_notification()
            .expect("next notification")
            .expect("turn/completed notification");
        assert!(matches!(
            notification,
            CodexNotification::TurnCompleted { thread_id, turn }
                if thread_id == "thread-1"
                    && turn.id == "turn-1"
                    && turn.status == "interrupted"
        ));
        assert!(client.next_notification().expect("closed stream").is_none());
    }

    #[test]
    fn turn_interrupt_rejects_empty_ids_without_writing() {
        let mut client = scripted(&[]);
        assert!(matches!(
            client.turn_interrupt("", "turn-1"),
            Err(CodexClientError::InvalidMessage(_))
        ));
        assert!(matches!(
            client.turn_interrupt("thread-1", " "),
            Err(CodexClientError::InvalidMessage(_))
        ));
        assert!(written_messages(client.writer()).is_empty());
    }

    #[test]
    fn malformed_json_lines_are_reported_with_the_offending_line() {
        let mut client = client_with_raw_input("not json\n");
        match client.initialize(
            &CodexClientInfo::new("poracode", "0.1.0"),
            CodexClientCapabilities::default(),
        ) {
            Err(CodexClientError::MalformedJson { line, .. }) => assert_eq!(line, "not json"),
            other => panic!("expected a malformed JSON error, got {other:?}"),
        }
    }

    #[test]
    fn invalid_json_rpc_envelopes_are_protocol_errors() {
        let mut client = client_with_raw_input("{\"jsonrpc\":\"1.0\",\"id\":1,\"result\":{}}\n");
        match client.initialize(
            &CodexClientInfo::new("poracode", "0.1.0"),
            CodexClientCapabilities::default(),
        ) {
            Err(CodexClientError::InvalidMessage(message)) => {
                assert!(message.contains("jsonrpc"), "{message}");
            }
            other => panic!("expected an invalid-envelope error, got {other:?}"),
        }

        let mut client = client_with_raw_input("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":5}\n");
        match client.initialize(
            &CodexClientInfo::new("poracode", "0.1.0"),
            CodexClientCapabilities::default(),
        ) {
            Err(CodexClientError::InvalidMessage(message)) => {
                assert!(message.contains("method"), "{message}");
            }
            other => panic!("expected an invalid-method error, got {other:?}"),
        }

        let mut client = client_with_raw_input("{\"jsonrpc\":\"2.0\",\"id\":1}\n");
        match client.initialize(
            &CodexClientInfo::new("poracode", "0.1.0"),
            CodexClientCapabilities::default(),
        ) {
            Err(CodexClientError::InvalidMessage(message)) => {
                assert!(message.contains("neither"), "{message}");
            }
            other => panic!("expected a missing-result error, got {other:?}"),
        }
    }

    #[test]
    fn thread_resume_sends_exclude_turns_and_falls_back_on_legacy_servers() {
        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "error": {
                    "code": -32602,
                    "message": "unknown field `excludeTurns`"
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "result": {
                    "thread": { "id": "thread-resumed" },
                    "model": "gpt-5"
                }
            }),
        ]);
        let outcome = client
            .thread_resume(
                &CodexThreadResumeParams::new("thread-resumed")
                    .with_cwd("/work/project")
                    .with_approvals_reviewer("user")
                    .with_model("gpt-5"),
            )
            .expect("thread/resume fallback");
        assert_eq!(outcome.thread_id, "thread-resumed");
        assert_eq!(outcome.model.as_deref(), Some("gpt-5"));

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["method"], "thread/resume");
        assert_eq!(messages[0]["params"]["excludeTurns"], true);
        assert_eq!(messages[0]["params"]["approvalsReviewer"], "user");
        assert_eq!(messages[1]["params"]["approvalsReviewer"], "user");
        assert_eq!(messages[1]["method"], "thread/resume");
        assert!(messages[1]["params"].get("excludeTurns").is_none());
    }

    #[test]
    fn context_reload_discards_only_its_replay_and_restores_on_failure() {
        let mut client = scripted(&[
            json!({"id":1,"result":{}}),
            notify("thread/started", json!({"thread":{"id":"target"}})),
            notify("thread/started", json!({"thread":{"id":"other"}})),
            json!({"id":2,"error":{"code":-32603,"message":"resume failed"}}),
            json!({"id":3,"result":{"thread":{"id":"target"}}}),
            notify("thread/started", json!({"thread":{"id":"target"}})),
            json!({"id":4,"result":{}}),
        ]);
        client
            .pending_notifications
            .push_back(CodexNotification::ThreadStarted {
                thread_id: "target".into(),
                thread: json!({"id":"target"}),
            });
        let current = CodexThreadResumeParams::new("target");
        assert!(
            !client
                .reload_context_window(&current, &current)
                .expect("restore")
        );
        assert_eq!(client.pending_notifications.len(), 2);
        assert_eq!(
            client.next_notification().expect("existing"),
            Some(CodexNotification::ThreadStarted {
                thread_id: "target".into(),
                thread: json!({"id":"target"}),
            })
        );
        assert_eq!(
            client.next_notification().expect("other"),
            Some(CodexNotification::ThreadStarted {
                thread_id: "other".into(),
                thread: json!({"id":"other"}),
            })
        );
        let messages = written_messages(client.writer());
        assert_eq!(
            messages
                .iter()
                .map(|message| message["method"].as_str().expect("method"))
                .collect::<Vec<_>>(),
            [
                "thread/unsubscribe",
                "thread/resume",
                "thread/resume",
                "thread/read"
            ]
        );
        assert_eq!(messages[3]["params"]["includeTurns"], false);
    }

    #[test]
    fn pending_notifications_are_bounded_during_requests() {
        let mut lines = Vec::with_capacity(MAX_PENDING_NOTIFICATIONS + 1);
        for index in 0..=MAX_PENDING_NOTIFICATIONS {
            lines.push(notify(
                "thread/started",
                json!({ "thread": { "id": format!("thread-{index}") } }),
            ));
        }
        let mut client = scripted(&lines);
        match client.thread_start(&CodexThreadStartParams::new("/work/project")) {
            Err(CodexClientError::InvalidMessage(message)) => {
                assert!(message.contains("notification buffer"), "{message}");
            }
            other => panic!("expected notification buffer limit error, got {other:?}"),
        }
    }

    #[test]
    fn a_closed_stream_is_reported_before_a_response_arrives() {
        let mut client = scripted(&[]);
        assert!(matches!(
            client.initialize(
                &CodexClientInfo::new("poracode", "0.1.0"),
                CodexClientCapabilities::default()
            ),
            Err(CodexClientError::Closed)
        ));
    }

    #[test]
    fn accepts_versionless_codex_app_server_responses_notifications_and_requests() {
        let mut client = scripted(&[
            json!({
                "id": 1,
                "result": { "userAgent": "codex-cli/0.178.0" }
            }),
            json!({
                "id": 2,
                "result": {
                    "thread": { "id": "codex-thread-1" },
                    "model": "gpt-6.3-astra"
                }
            }),
            json!({
                "id": "srv-1",
                "method": "item/commandExecution/requestApproval",
                "params": { "itemId": "cmd-1" }
            }),
            json!({
                "method": "turn/started",
                "params": { "threadId": "codex-thread-1", "turn": { "id": "turn-1" } }
            }),
            json!({
                "method": "item/agentMessage/delta",
                "params": {
                    "threadId": "codex-thread-1",
                    "turnId": "turn-1",
                    "itemId": "msg-1",
                    "delta": "PHASE8_SMOKE_OK"
                }
            }),
            json!({
                "id": 3,
                "result": { "turn": { "id": "turn-1", "status": "completed" } }
            }),
            json!({
                "method": "turn/completed",
                "params": {
                    "threadId": "codex-thread-1",
                    "turn": { "id": "turn-1", "status": "completed" }
                }
            }),
        ]);

        let init = client
            .initialize(
                &CodexClientInfo::new("poracode", "0.1.0"),
                CodexClientCapabilities::default(),
            )
            .expect("versionless initialize");
        assert_eq!(init.user_agent, "codex-cli/0.178.0");

        let thread = client
            .thread_start(&CodexThreadStartParams::new("/work/project"))
            .expect("versionless thread/start");
        assert_eq!(thread.thread_id, "codex-thread-1");

        let mut deltas = Vec::new();
        let outcome = client
            .turn_start(
                &CodexTurnStartParams::text("codex-thread-1", "hi"),
                &mut |notif| {
                    if let CodexNotification::AgentMessageDelta { delta, .. } = notif {
                        deltas.push(delta.clone());
                    }
                },
            )
            .expect("versionless turn/start");
        assert_eq!(outcome.turn.status, "completed");
        assert_eq!(deltas, vec!["PHASE8_SMOKE_OK"]);
    }

    #[test]
    fn a_blocked_turn_without_a_message_gives_its_misalignment_explanation() {
        let error = json!({"message":"", "misalignment":{"detailedExplanation":"Why it stopped."}});
        let turn =
            parse_turn(&json!({"id":"turn-1", "status":"failed", "error":error})).expect("turn");
        assert_eq!(turn.error.as_deref(), Some("Why it stopped."));
        let params = json!({"threadId":"t", "turnId":"turn-1",
            "error":{"misalignment":{"detailedExplanation":"Why it stopped."}}});
        let CodexNotification::Error { message, .. } =
            parse_notification("error", &params).expect("notification")
        else {
            panic!("not an error notification");
        };
        assert_eq!(message, "Why it stopped.");
    }
}
