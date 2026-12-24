//! Muse `serve` MSP client (performance-plan Phase 6.5).
//!
//! Muse speaks the Muse Session Protocol (MSP): newline-delimited JSON-RPC 2.0
//! over the `muse serve` stdio pipes. This client owns the handshake
//! (`initialize` then the bare `initialized` notification), id-correlated
//! requests, and the normalized turn stream the supervisor needs. It works
//! over any [`Read`]/[`Write`] pair and uses only `serde_json` and `std` — no
//! additional dependency.
//!
//! Contributor mode is fixed for a host process at launch through the
//! `MUSE_CONTRIBUTOR_MODE` environment variable, so this client carries the
//! launch [`MuseMode`] and downgrades a `-contributor` model alias to its
//! Standard base before any outbound model id leaves the client. A failed turn
//! whose settled error is Meta's model-access sentence is classified as a
//! [`MuseModelAccessFailure`] so a caller can retry the request once in
//! Standard mode.
//!
//! The schema is additive-open: unknown notification methods reach the caller
//! as [`MuseEvent::Notification`], unknown item kinds stay item events, and
//! unknown terminal values are preserved. Server-initiated requests are
//! answered (an empty receipt for approval/user-input requests, `-32601`
//! otherwise) and surfaced as [`MuseEvent::Request`].

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::io::{self, BufReader, Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

/// Run the hostd-owned Muse process transport.
///
/// Session policy remains in the supervisor. This entry point gives the
/// provider's MSP JSONL stream a Rust-owned child lifetime and private framed
/// control channel.
pub fn serve_muse_transport() -> io::Result<()> {
    crate::provider_transport::serve_provider_transport("muse")
}

/// Validate one Muse MSP JSON-RPC frame without altering its wire payload.
pub fn validate_transport_message(message: &Value) -> Result<(), String> {
    classify_transport_message(message).map(|_| ())
}

/// Classify a validated MSP JSON-RPC envelope for native provider transport.
///
/// The raw `Value` is preserved by the caller. The application can dispatch
/// by this classification without repeating JSON-RPC envelope inference.
pub fn classify_transport_message(message: &Value) -> Result<&'static str, String> {
    classify_frame(message)
        .map(|frame| match frame {
            MuseFrame::Response { .. } => "response",
            MuseFrame::Notification { .. } => "notification",
            MuseFrame::ServerRequest { .. } => "request",
            MuseFrame::Unknown => "unknown",
        })
        .map_err(|error| error.to_string())
}

/// MSP schema version this client implements.
pub const MSP_SCHEMA_VERSION: u32 = 1;

/// Pinned MSP schema fingerprint from the Muse Code 1.4.23 export.
pub const MSP_SCHEMA_FINGERPRINT: &str =
    "sha256:b7fb9137267aa35c92424df37a5ac56287006a0e546b197bf0930d593fecbdb1";

/// Per-process contributor-mode variable read by `muse serve`.
pub const MUSE_CONTRIBUTOR_MODE_ENV: &str = "MUSE_CONTRIBUTOR_MODE";

/// Ids of the commands this host sent. Muse repeats them on the messages they
/// submit, which the chat already shows.
pub type MuseSentCommands = Arc<Mutex<VecDeque<String>>>;

/// Remembers one sent command.
pub fn record_sent_command(sent: &MuseSentCommands, command_id: &str) {
    let mut sent = sent
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if sent.len() == 256 {
        sent.pop_front();
    }
    sent.push_back(command_id.to_owned());
}

/// Official models with a verified contributor (training-data) variant.
pub const MUSE_CONTRIBUTOR_MODELS: [&str; 4] = [
    "muse-spark-1.3",
    "muse-spark-1.2",
    "muse-wonder-1.0",
    "muse-wonder-full-1.0",
];

/// Contributor posture a Muse host process was launched with.
///
/// Muse fixes the posture per process, so a client never switches modes on a
/// live host: changing the effective mode requires a new process.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MuseMode {
    /// Standard models only; `-contributor` aliases are downgraded.
    Standard,
    /// Contributor-designated models may be selected with their alias.
    Contributor,
}

impl MuseMode {
    /// The mode for a model under the user's training consent. A model without
    /// a verified contributor variant stays Standard.
    pub fn for_model(model: &str, opted_in: bool) -> Self {
        let base = muse_standard_base_model_id(model);
        if opted_in && MUSE_CONTRIBUTOR_MODELS.contains(&base.as_str()) {
            Self::Contributor
        } else {
            Self::Standard
        }
    }

    /// Value the host reads from [`MUSE_CONTRIBUTOR_MODE_ENV`].
    pub const fn env_value(self) -> &'static str {
        match self {
            Self::Standard => "0",
            Self::Contributor => "1",
        }
    }

    /// Whether this posture permits contributor model aliases.
    pub const fn is_contributor(self) -> bool {
        matches!(self, Self::Contributor)
    }

    /// Model id this posture may send to the host.
    pub fn outbound_model_id(self, model: &str) -> String {
        match self {
            Self::Standard => muse_standard_base_model_id(model),
            Self::Contributor => model.to_owned(),
        }
    }
}

/// Strip the `-contributor` alias suffix from an official Muse id.
///
/// Only ids under the official `muse-` prefix are downgraded; other ids are
/// returned unchanged.
pub fn muse_standard_base_model_id(model: &str) -> String {
    const PREFIX: &str = "muse-";
    const SUFFIX: &str = "-contributor";
    match model.strip_suffix(SUFFIX) {
        Some(base) if base.starts_with(PREFIX) => base.to_owned(),
        _ => model.to_owned(),
    }
}

fn catalog_provider_id<'a>(catalog: &'a Value, model: &str) -> Option<&'a str> {
    let entry = catalog["models"].as_array().and_then(|models| {
        models
            .iter()
            .find(|entry| entry["modelId"] == model && entry["displayLabel"].is_string())
    });
    entry
        .and_then(|entry| entry["providerId"].as_str())
        .filter(|provider| !provider.is_empty())
        .or_else(|| {
            catalog["providerId"]
                .as_str()
                .filter(|provider| !provider.is_empty())
        })
}

/// MSP `ApprovalMode` selected for a new session.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum MuseApprovalMode {
    /// Ask only for actions no permission rule covers.
    PromptUnmatched,
    /// Ask for every action the approval backend considers unmatched.
    #[default]
    OnRequest,
    /// Allow everything; the sandbox flag is a launch concern.
    AllowAll,
}

impl MuseApprovalMode {
    /// Wire name used by `session/start`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PromptUnmatched => "promptUnmatched",
            Self::OnRequest => "onRequest",
            Self::AllowAll => "allowAll",
        }
    }
}

/// Inputs for one `session/start`.
#[derive(Clone, Debug)]
pub struct MuseStartSession {
    /// Absolute workspace root the session may read and write.
    pub workspace_root: String,
    /// Requested model id; normalized through [`MuseClient::mode`] on send.
    pub model: String,
    /// Starting approval mode.
    pub approval_mode: MuseApprovalMode,
    /// Model catalog provider route, when known.
    pub provider_id: Option<String>,
    /// Native permission profile, when the caller pinned one.
    pub permission_profile: Option<String>,
    /// `/new` predecessor link.
    pub previous_session_id: Option<String>,
    /// Optional per-session MCP configuration, sent after negotiation.
    pub mcp_servers: Option<Value>,
    /// Idempotency handle; minted when absent.
    pub command_id: Option<String>,
}

impl MuseStartSession {
    /// A session on `workspace_root` requesting `model`.
    pub fn new(workspace_root: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            workspace_root: workspace_root.into(),
            model: model.into(),
            approval_mode: MuseApprovalMode::default(),
            provider_id: None,
            permission_profile: None,
            previous_session_id: None,
            mcp_servers: None,
            command_id: None,
        }
    }

    /// Select a starting approval mode.
    pub fn with_approval_mode(mut self, mode: MuseApprovalMode) -> Self {
        self.approval_mode = mode;
        self
    }

    /// Pin the idempotency handle (tests, retries).
    pub fn with_command_id(mut self, command_id: impl Into<String>) -> Self {
        self.command_id = Some(command_id.into());
        self
    }
}

/// Inputs for one `session/resume`.
#[derive(Clone, Debug)]
pub struct MuseResumeSession {
    /// Existing session id to resume.
    pub session_id: String,
    /// Optional model id; normalized through [`MuseClient::mode`] on send.
    pub model: Option<String>,
    /// History mode requested from the host (`snapshot` by default).
    pub history: String,
    /// Native permission profile, when the caller pinned one.
    pub permission_profile: Option<String>,
    /// Optional per-session MCP configuration, sent after negotiation.
    pub mcp_servers: Option<Value>,
    /// Idempotency handle; minted when absent.
    pub command_id: Option<String>,
}

impl MuseResumeSession {
    /// Resume `session_id` with the default `"snapshot"` history view.
    pub fn new(session_id: impl Into<String>) -> Self {
        Self {
            session_id: session_id.into(),
            model: None,
            history: "snapshot".to_owned(),
            permission_profile: None,
            mcp_servers: None,
            command_id: None,
        }
    }

    /// Set the model override.
    pub fn with_model(mut self, model: impl Into<String>) -> Self {
        self.model = Some(model.into());
        self
    }

    /// Pin the idempotency handle (tests, retries).
    pub fn with_command_id(mut self, command_id: impl Into<String>) -> Self {
        self.command_id = Some(command_id.into());
        self
    }
}

/// Validated `initialize` result.
#[derive(Clone, Debug, PartialEq)]
pub struct MuseInitialize {
    /// Host name.
    pub server_name: String,
    /// Host version.
    pub server_version: String,
    /// MSP schema version.
    pub schema_version: u32,
    /// MSP schema fingerprint.
    pub schema_fingerprint: String,
    /// Session durability posture (`durable` or `ephemeral`).
    pub session_durability: String,
    /// Capabilities the host granted for this connection.
    pub granted_capabilities: Vec<String>,
    /// Host Muse home directory.
    pub muse_home: String,
    /// Host user agent.
    pub user_agent: String,
    /// Whether experimental methods are enabled.
    pub experimental_api: bool,
    /// Raw result object.
    pub raw: Value,
}

/// One `session/start` result.
#[derive(Clone, Debug, PartialEq)]
pub struct MuseSession {
    /// Host session id.
    pub session_id: String,
    /// Model the host reports for the session.
    pub model_id: Option<String>,
    /// Durable session path, when reported.
    pub path: Option<String>,
    /// Host active turn at start, when one was in flight.
    pub active_turn_id: Option<String>,
    /// Raw session object.
    pub raw: Value,
    /// Goal from the session or its resume snapshot.
    pub goal: Option<Value>,
    /// Todo list from the resume snapshot or the session.
    pub todo_list: Option<Value>,
    /// Transcript items of the resume snapshot, oldest first.
    pub history_items: Vec<Value>,
}

/// Phase of an MSP item lifecycle notification.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MuseItemPhase {
    /// `item/started`.
    Started,
    /// `item/updated`.
    Updated,
    /// `item/completed`.
    Completed,
}

/// Normalized MSP transcript item.
#[derive(Clone, Debug, PartialEq)]
pub struct MuseItem {
    /// Stable item id.
    pub item_id: String,
    /// Provider item kind (`agentMessage`, `toolCall`, ...).
    pub kind: String,
    /// Provider status word, verbatim.
    pub status: Option<String>,
    /// Lifecycle phase of the notification that carried the item.
    pub phase: MuseItemPhase,
    /// Visible text for message and reasoning items.
    pub text: Option<String>,
    /// Raw item object.
    pub raw: Value,
}

/// Canonical tool-call status.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MuseToolStatus {
    /// The call is still running.
    Running,
    /// The call finished successfully.
    Success,
    /// The call failed or was rejected.
    Error,
}

/// One `toolCall` item lifecycle step.
#[derive(Clone, Debug, PartialEq)]
pub struct MuseToolCallUpdate {
    /// Lifecycle phase.
    pub phase: MuseItemPhase,
    /// Stable item id.
    pub item_id: String,
    /// Provider call id, when reported.
    pub call_id: Option<String>,
    /// Tool name.
    pub name: String,
    /// Human-readable title for the current status.
    pub title: Option<String>,
    /// Normalized status.
    pub status: MuseToolStatus,
    /// Model-authored arguments, parsed when the host delivered JSON text.
    pub args: Option<Value>,
    /// Bounded visible result text.
    pub result: Option<String>,
    /// Raw item object.
    pub raw: Value,
}

/// Stream a `item/delta` field belongs to.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MuseDeltaStream {
    /// Visible assistant reply text.
    AssistantText,
    /// Assistant reasoning text.
    ReasoningText,
    /// Command or tool output.
    CommandOutput,
}

/// One normalized `item/delta` notification.
#[derive(Clone, Debug, PartialEq)]
pub struct MuseContentDelta {
    /// Item the delta appends to.
    pub item_id: String,
    /// Dotted field path the host named.
    pub field: String,
    /// Canonical stream the field maps to.
    pub stream: MuseDeltaStream,
    /// Appended text.
    pub delta: String,
    /// Raw params object.
    pub raw: Value,
}

/// Settled turn failure object.
#[derive(Clone, Debug, PartialEq)]
pub struct MuseTurnError {
    /// Failure class (`modelError`, `stepLimit`, ...).
    pub kind: String,
    /// Human-readable failure text.
    pub message: String,
    /// Host retry verdict, when reported.
    pub retryable: Option<bool>,
    /// Typed quota detail, when the failure was quota exhaustion.
    pub quota: Option<Value>,
}

/// Meta's model-access rejection, the one verdict retryable in Standard mode.
#[derive(Clone, Debug, PartialEq)]
pub struct MuseModelAccessFailure {
    /// Model id the rejection named.
    pub model_id: String,
    /// Verbatim rejection message.
    pub message: String,
}

/// Turn terminal state.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum MuseTurnStatus {
    /// The turn completed.
    Completed,
    /// The turn failed; [`MuseTurnCompletion::error`] carries the verdict.
    Failed,
    /// The turn was cancelled.
    Cancelled,
    /// A terminal value this client does not model yet.
    Unknown(String),
}

/// One settled `turn/completed` notification.
#[derive(Clone, Debug, PartialEq)]
pub struct MuseTurnCompletion {
    /// Settled turn id.
    pub turn_id: String,
    /// Terminal state.
    pub status: MuseTurnStatus,
    /// Settled failure object for a failed turn.
    pub error: Option<MuseTurnError>,
    /// Classified model-access failure, when this verdict matched.
    pub model_access_failure: Option<MuseModelAccessFailure>,
    /// Raw params object.
    pub raw: Value,
}

/// A server-initiated MSP request or approval/user-input notification.
#[derive(Clone, Debug, PartialEq)]
pub struct MuseServerRequest {
    /// JSON-RPC id for a server-initiated request; absent for a notification.
    pub id: Option<Value>,
    /// MSP method.
    pub method: String,
    /// Request or notification params.
    pub params: Value,
    /// Raw frame object.
    pub raw: Value,
}

/// One normalized Muse MSP event.
///
/// `Item`, `ToolCall`, and `TurnCompleted` are boxed so the enum stays small
/// on the read path.
#[derive(Clone, Debug, PartialEq)]
pub enum MuseEvent {
    /// `turn/started`.
    TurnStarted {
        /// Started turn id.
        turn_id: String,
        /// Raw params object.
        raw: Value,
    },
    /// `turn/completed`.
    TurnCompleted(Box<MuseTurnCompletion>),
    /// `item/started`, `item/updated`, or `item/completed`.
    Item(Box<MuseItem>),
    /// A `toolCall` item lifecycle step.
    ToolCall(Box<MuseToolCallUpdate>),
    /// `item/delta` mapped to a canonical stream.
    ContentDelta(MuseContentDelta),
    /// A server request or approval/user-input notification.
    Request(MuseServerRequest),
    /// A notification method this client does not model yet.
    Notification {
        /// MSP method.
        method: String,
        /// Raw params object.
        params: Value,
    },
}

/// A structured MSP JSON-RPC error.
#[derive(Debug)]
pub struct MuseRpcError {
    /// Method that failed.
    pub method: String,
    /// JSON-RPC error code.
    pub code: i64,
    /// MSP error registry kind, when present (`commandRejected`, ...).
    pub kind: Option<String>,
    /// Provider error message.
    pub message: String,
    /// Server retry verdict, when present.
    pub retryable: Option<bool>,
    /// Structured error data.
    pub data: Option<Value>,
}

/// Why a Muse MSP call failed.
#[derive(Debug)]
pub enum MuseClientError {
    /// The transport failed.
    Io(io::Error),
    /// A line on the stream was not valid JSON.
    MalformedJson {
        /// The offending line.
        line: String,
        /// JSON parser message.
        message: String,
    },
    /// The JSON was valid but not the frame the protocol requires.
    InvalidMessage(String),
    /// The host rejected a request.
    Rpc(Box<MuseRpcError>),
    /// The host serves a schema version this client does not implement.
    UnsupportedSchemaVersion {
        /// Version this client implements.
        supported: u32,
        /// Version the host reported.
        received: u32,
    },
    /// The stream ended before the prompted turn settled.
    Closed,
}

impl fmt::Display for MuseClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "Muse MSP transport error: {error}"),
            Self::MalformedJson { message, .. } => {
                write!(f, "malformed Muse MSP JSONL line: {message}")
            }
            Self::InvalidMessage(message) => write!(f, "invalid Muse MSP message: {message}"),
            Self::Rpc(error) => write!(
                f,
                "Muse MSP {} failed ({}): {}",
                error.method, error.code, error.message
            ),
            Self::UnsupportedSchemaVersion {
                supported,
                received,
            } => write!(
                f,
                "Muse MSP schema version {received} is incompatible with supported version {supported}"
            ),
            Self::Closed => write!(f, "Muse closed the MSP stream"),
        }
    }
}

impl std::error::Error for MuseClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for MuseClientError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// A blocking MSP client over a [`Read`]/[`Write`] pair.
///
/// Requests are id-correlated. [`Self::send_prompt`] streams the turn's
/// notifications to its callback until `turn/completed`; [`Self::next_event`]
/// reads one event for callers that own the loop.
pub struct MuseClient<R, W> {
    reader: BufReader<R>,
    partial_line: Vec<u8>,
    abandoned_requests: HashSet<u64>,
    writer: W,
    next_id: u64,
    mode: MuseMode,
    deferred: VecDeque<Value>,
    deferred_events: VecDeque<MuseEvent>,
    pending_goal_turns: VecDeque<Value>,
    item_kinds: HashMap<String, String>,
    reasoning_fields: HashMap<String, String>,
    selected_model: Option<String>,
    oob_waiters: crate::json_lines::OobResponseWaiters,
    sent_commands: MuseSentCommands,
}

impl<R: Read, W: Write> MuseClient<R, W> {
    /// Build a client over the host's stdout/stdin (or any test pipe).
    pub fn new(reader: R, writer: W, mode: MuseMode) -> Self {
        Self {
            reader: BufReader::new(reader),
            partial_line: Vec::new(),
            abandoned_requests: HashSet::new(),
            writer,
            next_id: 1,
            mode,
            deferred: VecDeque::new(),
            deferred_events: VecDeque::new(),
            pending_goal_turns: VecDeque::new(),
            item_kinds: HashMap::new(),
            reasoning_fields: HashMap::new(),
            selected_model: None,
            oob_waiters: Arc::new(Mutex::new(HashMap::new())),
            sent_commands: MuseSentCommands::default(),
        }
    }

    /// Borrow the out-of-band response waiter map for async `turn/steer` delivery.
    pub fn oob_waiters(&self) -> crate::json_lines::OobResponseWaiters {
        Arc::clone(&self.oob_waiters)
    }

    /// The ids of the commands sent, shared with writers beside the client.
    pub fn sent_commands(&self) -> MuseSentCommands {
        Arc::clone(&self.sent_commands)
    }

    /// The writer side, for tests and diagnostics.
    pub fn writer(&self) -> &W {
        &self.writer
    }

    /// Access the underlying reader to scope a transport deadline.
    pub fn reader_mut(&mut self) -> &mut R {
        self.reader.get_mut()
    }

    /// Launch posture this client normalizes outbound model ids against.
    pub const fn mode(&self) -> MuseMode {
        self.mode
    }

    /// Model last requested through [`Self::start_session`].
    pub fn selected_model(&self) -> Option<&str> {
        self.selected_model.as_deref()
    }

    /// Resolve the catalog route for a new session, falling back to the host default on lookup failure.
    pub fn resolve_provider_id(&mut self, model: &str) -> Option<String> {
        let model = self.mode.outbound_model_id(model);
        let id = self.next_id;
        let catalog = match self.request("model/list", json!({})) {
            Ok(catalog) => catalog,
            Err(MuseClientError::Io(error)) if error.kind() == io::ErrorKind::TimedOut => {
                self.abandoned_requests.insert(id);
                return None;
            }
            Err(_) => return None,
        };
        catalog_provider_id(&catalog, &model).map(str::to_owned)
    }

    /// Switch the session to a model using its catalog provider and profile.
    pub fn set_model(&mut self, session_id: &str, model: &str) -> Result<(), MuseClientError> {
        ensure_session_id(session_id)?;
        if model.trim().is_empty() {
            return Err(invalid("Muse session model must not be empty"));
        }
        let model = self.mode.outbound_model_id(model);
        if self.selected_model.as_deref() == Some(&model) {
            return Ok(());
        }
        let catalog = self.request("model/list", json!({"sessionId": session_id}))?;
        let provider = catalog_provider_id(&catalog, &model);
        let mut selection = json!({"modelId": model});
        if let Some(provider) = provider.filter(|p| !p.is_empty()) {
            selection["providerId"] = json!(provider);
        }
        if let Some(profile) = catalog["profileId"].as_str().filter(|p| !p.is_empty()) {
            selection["profileId"] = json!(profile);
        }
        self.request(
            "session/setModel",
            json!({
                "commandId": mint_command_id(), "sessionId": session_id, "model": selection
            }),
        )?;
        self.selected_model = Some(model);
        Ok(())
    }

    /// Run the MSP handshake with no requested capabilities.
    ///
    /// Sends `initialize`, then the mandatory bare `initialized` notification.
    /// A schema version other than [`MSP_SCHEMA_VERSION`] is rejected before
    /// the notification is sent.
    pub fn initialize(
        &mut self,
        client_name: &str,
        client_version: &str,
    ) -> Result<MuseInitialize, MuseClientError> {
        self.initialize_with_capabilities(client_name, client_version, &[], false)
    }

    /// Run the MSP handshake requesting `requested_capabilities`. The
    /// permission profile methods need `experimental_api`.
    pub fn initialize_with_capabilities(
        &mut self,
        client_name: &str,
        client_version: &str,
        requested_capabilities: &[&str],
        experimental_api: bool,
    ) -> Result<MuseInitialize, MuseClientError> {
        if client_name.trim().is_empty() || client_version.trim().is_empty() {
            return Err(invalid("MSP client name and version must not be empty"));
        }
        let mut params = json!({
            "clientInfo": { "name": client_name, "version": client_version }
        });
        if !requested_capabilities.is_empty() {
            params["capabilities"]["requestedCapabilities"] = json!(requested_capabilities);
        }
        if experimental_api {
            params["capabilities"]["experimentalApi"] = json!(true);
        }
        let result = self.request("initialize", params)?;
        let initialize = parse_initialize_result(&result)?;
        if initialize.schema_version != MSP_SCHEMA_VERSION {
            return Err(MuseClientError::UnsupportedSchemaVersion {
                supported: MSP_SCHEMA_VERSION,
                received: initialize.schema_version,
            });
        }
        self.notify("initialized", Value::Null)?;
        Ok(initialize)
    }

    /// The host's own read-only permission profile, when it has one.
    pub fn read_only_profile(&mut self) -> Result<Option<String>, MuseClientError> {
        let result = self.request("permissionProfile/list", json!({}))?;
        Ok(result["profiles"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|profile| profile["available"] != false)
            .filter_map(|profile| profile["profileId"].as_str())
            .find(|id| matches!(*id, ":read-only" | "read-only"))
            .map(str::to_owned))
    }

    /// Change when the host asks before it runs a tool.
    pub fn set_approval_mode(
        &mut self,
        session_id: &str,
        mode: MuseApprovalMode,
    ) -> Result<(), MuseClientError> {
        ensure_session_id(session_id)?;
        self.request(
            "session/setApprovalMode",
            json!({
                "commandId": mint_command_id(), "sessionId": session_id, "mode": mode.as_str()
            }),
        )?;
        Ok(())
    }

    /// Create a session and return its host identity.
    pub fn start_session(
        &mut self,
        request: &MuseStartSession,
    ) -> Result<MuseSession, MuseClientError> {
        if request.workspace_root.trim().is_empty() {
            return Err(invalid("Muse session workspace root must not be empty"));
        }
        if request.model.trim().is_empty() {
            return Err(invalid("Muse session model must not be empty"));
        }
        let model = self.mode.outbound_model_id(&request.model);
        let command_id = request.command_id.clone().unwrap_or_else(mint_command_id);
        let mut params = json!({
            "commandId": command_id,
            "workspaceRoot": request.workspace_root,
            "modelId": model,
            "approvalMode": request.approval_mode.as_str()
        });
        if let Some(provider_id) = &request.provider_id {
            params["providerId"] = json!(provider_id);
        }
        if let Some(profile) = &request.permission_profile {
            params["permissionProfile"] = json!(profile);
        }
        if let Some(servers) = &request.mcp_servers {
            params["config"] = json!({ "mcpServers": servers });
        }
        if let Some(previous) = &request.previous_session_id {
            params["previousSessionId"] = json!(previous);
        }
        let result = self.request("session/start", params)?;
        let session = parse_session_result(&result)?;
        self.selected_model = Some(model);
        Ok(session)
    }

    /// Resume an existing session (`session/resume`) and return its state.
    pub fn resume_session(
        &mut self,
        request: &MuseResumeSession,
    ) -> Result<MuseSession, MuseClientError> {
        ensure_session_id(&request.session_id)?;
        if request.history.trim().is_empty() {
            return Err(invalid("Muse session/resume history must not be empty"));
        }
        let command_id = request.command_id.clone().unwrap_or_else(mint_command_id);
        let mut params = json!({
            "commandId": command_id,
            "sessionId": request.session_id,
            "history": request.history
        });
        let outbound_model = request
            .model
            .as_deref()
            .filter(|model| !model.trim().is_empty())
            .map(|model| self.mode.outbound_model_id(model));
        if let Some(model) = &outbound_model {
            params["modelId"] = json!(model);
        }
        if let Some(profile) = &request.permission_profile {
            params["permissionProfile"] = json!(profile);
        }
        if let Some(servers) = &request.mcp_servers {
            params["config"] = json!({ "mcpServers": servers });
        }
        let result = self.request("session/resume", params)?;
        let session = parse_session_result(&result)?;
        // A host may keep the recorded model over the requested one. Only what
        // it reports counts, so `set_model` corrects it.
        self.selected_model.clone_from(&session.model_id);
        Ok(session)
    }

    /// Send one prompt and stream its events to `on_event` until
    /// `turn/completed` for the acknowledged turn.
    pub fn send_prompt(
        &mut self,
        session_id: &str,
        prompt: &str,
        on_event: &mut dyn FnMut(&MuseEvent),
    ) -> Result<MuseTurnCompletion, MuseClientError> {
        self.send_prompt_with_effort(session_id, prompt, prompt, None, on_event)
    }

    /// Send one prompt with a per-turn reasoning effort. Muse records
    /// `display_text` as what the user wrote.
    pub fn send_prompt_with_effort(
        &mut self,
        session_id: &str,
        prompt: &str,
        display_text: &str,
        reasoning_effort: Option<&str>,
        on_event: &mut dyn FnMut(&MuseEvent),
    ) -> Result<MuseTurnCompletion, MuseClientError> {
        ensure_session_id(session_id)?;
        if prompt.trim().is_empty() {
            return Err(invalid("Muse prompt must not be empty"));
        }
        let request_id = self.reserve_id()?;
        let command_id = mint_command_id();
        let mut params = json!({
            "commandId": command_id,
            "sessionId": session_id,
            "input": [{ "type": "text", "text": prompt }],
            "displayText": display_text
        });
        if let Some(effort) = reasoning_effort {
            params["reasoningEffort"] = json!(effort);
        }
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "turn/start",
            "params": params
        }))?;

        let mut expected_turn: Option<String> = None;
        let mut acknowledged = false;
        let mut started_emitted = false;
        let mut early_completion: Option<MuseTurnCompletion> = None;
        // Requests that arrived while a command awaited its reply.
        while let Some(event) = self.deferred_events.pop_front() {
            on_event(&event);
        }
        // An accepted steer can be injected inline, or start a new native
        // turn after the current model call. Both belong to this submission.
        let mut steers = HashSet::new();
        let mut echoed = HashSet::new();
        loop {
            let raw = self.read_next()?;
            match classify_frame(&raw)? {
                MuseFrame::Response { id, result, error } => {
                    if !response_matches(id, request_id) {
                        self.record_goal_turn(id, result)?;
                        if id
                            .as_str()
                            .is_some_and(|id| id.starts_with("poracode-steer-"))
                            && error.is_none()
                            && let Some(reply) = result
                            && reply["status"] == "accepted"
                            && reply["turnId"].as_str() == expected_turn.as_deref()
                            && let Some(command) =
                                reply["commandId"].as_str().filter(|id| !id.is_empty())
                            && !echoed.contains(command)
                        {
                            steers.insert(command.to_owned());
                        }
                        let oob_outcome = match error {
                            Some(err) => Err(oob_error(id, "turn/steer", err)),
                            None => Ok(result.cloned().unwrap_or(Value::Null)),
                        };
                        if crate::json_lines::try_deliver_oob_response(
                            &self.oob_waiters,
                            id,
                            oob_outcome,
                        ) {
                            continue;
                        }
                        return Err(invalid(format!(
                            "unexpected Muse response id {id} while awaiting turn/start"
                        )));
                    }
                    if let Some(error) = error {
                        return Err(parse_rpc_error("turn/start", error));
                    }
                    let result = result
                        .cloned()
                        .ok_or_else(|| invalid("turn/start response carries no result"))?;
                    let turn_id = required_string(&result, "turnId")?;
                    match &expected_turn {
                        Some(current) if current != &turn_id => {
                            return Err(invalid(format!(
                                "turn/start acknowledged {turn_id} but {current} already started"
                            )));
                        }
                        Some(_) => {}
                        None => expected_turn = Some(turn_id.clone()),
                    }
                    acknowledged = true;
                    if result.get("disposition").and_then(Value::as_str) == Some("started")
                        && !started_emitted
                    {
                        on_event(&MuseEvent::TurnStarted {
                            turn_id: turn_id.clone(),
                            raw: result.clone(),
                        });
                        started_emitted = true;
                    }
                    if let Some(completion) = early_completion.take()
                        && completion.turn_id == turn_id
                    {
                        on_event(&MuseEvent::TurnCompleted(Box::new(completion.clone())));
                        return Ok(completion);
                    }
                }
                MuseFrame::Notification { method, params } => {
                    if !belongs_to_session(&params, session_id) {
                        continue;
                    }
                    if matches!(method, "item/started" | "item/completed")
                        && let Some(id) = params["item"]["commandId"].as_str()
                    {
                        echoed.insert(id.to_owned());
                        steers.remove(id);
                    }
                    if method == "turn/started" {
                        let turn_id = required_string(&params, "turnId")?;
                        let command = params["commandId"].as_str();
                        if acknowledged && expected_turn.is_none() {
                            if !command.is_some_and(|id| steers.remove(id))
                                && !steers.remove(&turn_id)
                            {
                                continue;
                            }
                        } else if !acknowledged && command.is_some_and(|id| id != command_id) {
                            // A resumed or queued predecessor can still be active
                            // before this turn/start receives its own acknowledgement.
                            continue;
                        }
                        let is_ours = expected_turn
                            .as_deref()
                            .is_none_or(|expected| expected == turn_id);
                        if is_ours && !started_emitted {
                            on_event(&MuseEvent::TurnStarted {
                                turn_id: turn_id.clone(),
                                raw: params.clone(),
                            });
                            started_emitted = true;
                        }
                        if is_ours {
                            expected_turn = Some(turn_id);
                        }
                        continue;
                    }
                    if method == "turn/completed" {
                        let completion = self.parse_turn_completion(&params)?;
                        let is_expected =
                            expected_turn.as_deref() == Some(completion.turn_id.as_str());
                        if acknowledged && is_expected {
                            if completion.status == MuseTurnStatus::Completed && !steers.is_empty()
                            {
                                expected_turn = None;
                                started_emitted = false;
                                continue;
                            }
                            on_event(&MuseEvent::TurnCompleted(Box::new(completion.clone())));
                            return Ok(completion);
                        }
                        if !acknowledged
                            && expected_turn
                                .as_deref()
                                .is_none_or(|turn_id| turn_id == completion.turn_id)
                        {
                            early_completion = Some(completion);
                        }
                        continue;
                    }
                    for event in self.parse_event_batch(method, &params)? {
                        on_event(&event);
                    }
                }
                MuseFrame::ServerRequest { id, method, params } => {
                    let request_id = id.clone();
                    self.answer_server_request(&request_id, method, &params)?;
                    on_event(&MuseEvent::Request(MuseServerRequest {
                        id: Some(request_id),
                        method: method.to_owned(),
                        params,
                        raw: raw.clone(),
                    }));
                }
                MuseFrame::Unknown => {}
            }
        }
    }

    /// Interrupt the given turn (or the session's current turn when omitted).
    ///
    /// Waits for the host's `turn/interrupt` acknowledgement. Notifications
    /// that arrive while waiting (including the cancelled `turn/completed`)
    /// stay buffered for [`Self::next_event`].
    pub fn cancel(
        &mut self,
        session_id: &str,
        turn_id: Option<&str>,
    ) -> Result<Value, MuseClientError> {
        ensure_session_id(session_id)?;
        let mut params = json!({
            "commandId": mint_command_id(),
            "sessionId": session_id,
            "retract": false
        });
        if let Some(turn_id) = turn_id {
            if turn_id.trim().is_empty() {
                return Err(invalid("Muse turn id must not be empty"));
            }
            params["turnId"] = json!(turn_id);
        }
        self.request("turn/interrupt", params)
    }

    /// Read and parse the next event.
    ///
    /// Returns `None` when the host closes the stream. Buffered notifications
    /// from a preceding request are drained first.
    pub fn next_event(&mut self) -> Result<Option<MuseEvent>, MuseClientError> {
        if let Some(event) = self.deferred_events.pop_front() {
            return Ok(Some(event));
        }
        loop {
            let raw = match self.read_next() {
                Ok(raw) => raw,
                Err(MuseClientError::Closed) => return Ok(None),
                Err(error) => return Err(error),
            };
            match classify_frame(&raw)? {
                MuseFrame::Notification { method, params } => {
                    let events = self.parse_event_batch(method, &params)?;
                    if events.is_empty() {
                        continue;
                    }
                    self.deferred_events.extend(events);
                    return Ok(self.deferred_events.pop_front());
                }
                MuseFrame::ServerRequest { id, method, params } => {
                    let request_id = id.clone();
                    self.answer_server_request(&request_id, method, &params)?;
                    return Ok(Some(MuseEvent::Request(MuseServerRequest {
                        id: Some(request_id),
                        method: method.to_owned(),
                        params,
                        raw,
                    })));
                }
                MuseFrame::Response { id, result, error } => {
                    self.record_goal_turn(id, result)?;
                    let outcome = match error {
                        Some(error) => Err(oob_error(id, "request", error)),
                        None => Ok(result.cloned().unwrap_or(Value::Null)),
                    };
                    if crate::json_lines::try_deliver_oob_response(&self.oob_waiters, id, outcome) {
                        continue;
                    }
                    return Err(invalid(format!(
                        "unexpected Muse response id {id} with no pending request"
                    )));
                }
                MuseFrame::Unknown => continue,
            }
        }
    }

    /// Whether a complete frame can be read without waiting on the pipe.
    pub fn has_buffered_input(&self) -> bool {
        !self.pending_goal_turns.is_empty()
            || !self.deferred_events.is_empty()
            || !self.deferred.is_empty()
            || self.reader.buffer().contains(&b'\n')
    }

    fn record_goal_turn(
        &mut self,
        id: &Value,
        result: Option<&Value>,
    ) -> Result<(), MuseClientError> {
        if id
            .as_str()
            .is_some_and(|id| id.starts_with("poracode-goal-"))
            && let Some(turn_id) = result
                .and_then(|v| v.get("turnId"))
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
        {
            if self.pending_goal_turns.len() >= 32 {
                return Err(invalid("Muse pending goal turn limit exceeded"));
            }
            self.pending_goal_turns
                .push_back(json!({"turnId": turn_id}));
        }
        Ok(())
    }

    /// Process one available frame while the session is idle.
    pub fn pump_event_batch(
        &mut self,
        session_id: &str,
        on_event: &mut dyn FnMut(&MuseEvent),
    ) -> Result<Option<Value>, MuseClientError> {
        if let Some(turn) = self.pending_goal_turns.pop_front() {
            return Ok(Some(turn));
        }
        if let Some(event) = self.deferred_events.pop_front() {
            on_event(&event);
            return Ok(None);
        }
        let raw = if let Some(raw) = self.deferred.pop_front() {
            raw
        } else {
            let Some(raw) = self.read_single_frame()? else {
                return Ok(None);
            };
            raw
        };
        match classify_frame(&raw)? {
            MuseFrame::Notification { method, params } => {
                if belongs_to_session(&params, session_id) {
                    for event in self.parse_event_batch(method, &params)? {
                        on_event(&event);
                    }
                }
            }
            MuseFrame::ServerRequest { id, method, params } => {
                self.answer_server_request(id, method, &params)?;
                on_event(&MuseEvent::Request(MuseServerRequest {
                    id: Some(id.clone()),
                    method: method.to_owned(),
                    params,
                    raw: raw.clone(),
                }));
            }
            MuseFrame::Response { id, result, error } => {
                let goal = id
                    .as_str()
                    .is_some_and(|id| id.starts_with("poracode-goal-"));
                let outcome = match error {
                    Some(error) => Err(oob_error(id, "request", error)),
                    None => Ok(result.cloned().unwrap_or(Value::Null)),
                };
                let value = goal.then(|| outcome.as_ref().ok().cloned()).flatten();
                if !crate::json_lines::try_deliver_oob_response(&self.oob_waiters, id, outcome) {
                    return Err(invalid(format!("unexpected Muse response id {id}")));
                }
                return Ok(value);
            }
            MuseFrame::Unknown => {}
        }
        Ok(None)
    }

    /// Run one session command such as `session/compact`. A reply that misses
    /// the reader deadline is discarded when it arrives.
    pub fn session_command(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<Value, MuseClientError> {
        let id = self.next_id;
        let result = self.request(method, params);
        if let Err(MuseClientError::Io(error)) = &result
            && error.kind() == io::ErrorKind::TimedOut
        {
            self.abandoned_requests.insert(id);
        }
        result
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, MuseClientError> {
        let id = self.reserve_id()?;
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }))?;
        loop {
            let raw = self.read_message()?;
            match classify_frame(&raw)? {
                MuseFrame::Response {
                    id: response_id,
                    result,
                    error,
                } => {
                    if !response_matches(response_id, id) {
                        // An answer or a steer sent beside this command.
                        self.record_goal_turn(response_id, result)?;
                        let outcome = match error {
                            Some(error) => Err(oob_error(response_id, method, error)),
                            None => Ok(result.cloned().unwrap_or(Value::Null)),
                        };
                        if crate::json_lines::try_deliver_oob_response(
                            &self.oob_waiters,
                            response_id,
                            outcome,
                        ) {
                            continue;
                        }
                        return Err(invalid(format!(
                            "unexpected Muse response id {response_id}, expected {id}"
                        )));
                    }
                    if let Some(error) = error {
                        return Err(parse_rpc_error(method, error));
                    }
                    return result
                        .cloned()
                        .ok_or_else(|| invalid(format!("{method} response carries no result")));
                }
                MuseFrame::Notification { .. } => {
                    if self.deferred.len() >= 16_384 {
                        return Err(invalid("Muse deferred notification buffer exceeded limit"));
                    }
                    self.deferred.push_back(raw);
                }
                MuseFrame::ServerRequest {
                    id,
                    method: request_method,
                    params,
                } => {
                    if self.deferred_events.len() >= 16_384 {
                        return Err(invalid(
                            "Muse deferred server-request buffer exceeded limit",
                        ));
                    }
                    self.answer_server_request(id, request_method, &params)?;
                    // Answer exactly once: buffer the pre-answered event for
                    // next_event instead of the raw frame, which would be
                    // answered again when it is drained.
                    self.deferred_events
                        .push_back(MuseEvent::Request(MuseServerRequest {
                            id: Some(id.clone()),
                            method: request_method.to_owned(),
                            params,
                            raw,
                        }));
                }
                MuseFrame::Unknown => {}
            }
        }
    }

    fn notify(&mut self, method: &str, params: Value) -> Result<(), MuseClientError> {
        let mut frame = json!({ "jsonrpc": "2.0", "method": method });
        if !params.is_null() {
            frame["params"] = params;
        }
        self.send_message(&frame)
    }

    fn parse_event_batch(
        &mut self,
        method: &str,
        params: &Value,
    ) -> Result<Vec<MuseEvent>, MuseClientError> {
        let mut events = Vec::new();
        match method {
            "turn/started" => {
                events.push(MuseEvent::TurnStarted {
                    turn_id: required_string(params, "turnId")?,
                    raw: params.clone(),
                });
            }
            "turn/completed" => {
                let completion = self.parse_turn_completion(params)?;
                events.push(MuseEvent::TurnCompleted(Box::new(completion)));
            }
            "item/started" | "item/updated" | "item/completed" => {
                let phase = match method {
                    "item/started" => MuseItemPhase::Started,
                    "item/updated" => MuseItemPhase::Updated,
                    _ => MuseItemPhase::Completed,
                };
                let raw_item = params
                    .get("item")
                    .ok_or_else(|| invalid(format!("{method} is missing the item object")))?;
                let (item, tool_call) = parse_item(raw_item, phase)?;
                self.item_kinds
                    .insert(item.item_id.clone(), item.kind.clone());
                events.push(MuseEvent::Item(Box::new(item)));
                if let Some(tool_call) = tool_call {
                    events.push(MuseEvent::ToolCall(Box::new(tool_call)));
                }
            }
            "item/delta" => {
                if let Some(delta) = self.parse_delta(params) {
                    events.push(MuseEvent::ContentDelta(delta));
                }
            }
            "approval/requested" | "approval/updated" | "userInput/requested" => {
                events.push(MuseEvent::Request(MuseServerRequest {
                    id: None,
                    method: method.to_owned(),
                    params: params.clone(),
                    raw: params.clone(),
                }));
            }
            _ => {
                // Changed by Muse or another client: the next switch starts
                // from what the session runs now.
                if method == "session/modelChanged"
                    && let Some(model) = params["modelId"].as_str().filter(|id| !id.is_empty())
                {
                    self.selected_model = Some(model.to_owned());
                }
                events.push(MuseEvent::Notification {
                    method: method.to_owned(),
                    params: params.clone(),
                });
            }
        }
        Ok(events)
    }

    fn parse_delta(&mut self, params: &Value) -> Option<MuseContentDelta> {
        let item_id = params
            .get("itemId")
            .or_else(|| params.get("id"))
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())?;
        let field = params
            .get("field")
            .and_then(Value::as_str)
            .unwrap_or("text");
        let delta = params.get("delta").and_then(Value::as_str)?;
        if delta.is_empty() {
            return None;
        }
        let kind = self.item_kinds.get(item_id).map(String::as_str);
        let (stream, delta) = if field == "output" {
            (MuseDeltaStream::CommandOutput, delta.to_owned())
        } else if kind == Some("reasoning")
            || matches!(field, "reasoning" | "thought")
            || field.starts_with("summary.")
        {
            let boundary = field.starts_with("summary.")
                && self
                    .reasoning_fields
                    .get(item_id)
                    .is_some_and(|previous| previous != field);
            let delta = if boundary {
                format!("\n\n{delta}")
            } else {
                delta.to_owned()
            };
            (MuseDeltaStream::ReasoningText, delta)
        } else if field == "text" {
            (MuseDeltaStream::AssistantText, delta.to_owned())
        } else {
            return None;
        };
        if field.starts_with("summary.") {
            self.reasoning_fields
                .insert(item_id.to_owned(), field.to_owned());
        }
        Some(MuseContentDelta {
            item_id: item_id.to_owned(),
            field: field.to_owned(),
            stream,
            delta,
            raw: params.clone(),
        })
    }

    fn parse_turn_completion(&self, params: &Value) -> Result<MuseTurnCompletion, MuseClientError> {
        let turn_id = required_string(params, "turnId")?;
        let terminal = params
            .get("terminal")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid("turn/completed is missing a string terminal"))?;
        let status = match terminal {
            "completed" => MuseTurnStatus::Completed,
            "failed" => MuseTurnStatus::Failed,
            "cancelled" => MuseTurnStatus::Cancelled,
            other => MuseTurnStatus::Unknown(other.to_owned()),
        };
        let error_value = params.get("error").filter(|error| error.is_object());
        let reason = params
            .get("reason")
            .and_then(Value::as_str)
            .filter(|reason| !reason.is_empty());
        let error = error_value
            .map(|error| MuseTurnError {
                kind: error
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_owned(),
                message: error
                    .get("message")
                    .and_then(Value::as_str)
                    .or(reason)
                    .unwrap_or("Muse turn failed")
                    .to_owned(),
                retryable: error.get("retryable").and_then(Value::as_bool),
                quota: error
                    .get("quota")
                    .filter(|quota| quota.is_object())
                    .cloned(),
            })
            .or_else(|| {
                // A failure can be explained by its reason alone.
                let reason = reason.filter(|_| status == MuseTurnStatus::Failed)?;
                Some(MuseTurnError {
                    kind: "unknown".to_owned(),
                    message: reason.to_owned(),
                    retryable: None,
                    quota: None,
                })
            });
        let model_access_failure = match (&status, &error, error_value) {
            (MuseTurnStatus::Failed, Some(error), Some(raw_error)) => {
                classify_model_access_failure(
                    &error.kind,
                    &error.message,
                    raw_error.get("retryable").and_then(Value::as_bool),
                    self.selected_model.as_deref(),
                )
            }
            _ => None,
        };
        Ok(MuseTurnCompletion {
            turn_id,
            status,
            error,
            model_access_failure,
            raw: params.clone(),
        })
    }

    fn answer_server_request(
        &mut self,
        id: &Value,
        method: &str,
        _params: &Value,
    ) -> Result<(), MuseClientError> {
        if method == "approval/request" || method == "userInput/request" {
            return self.send_message(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {}
            }));
        }
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Unknown method: {method}") }
        }))
    }

    fn read_next(&mut self) -> Result<Value, MuseClientError> {
        if let Some(raw) = self.deferred.pop_front() {
            return Ok(raw);
        }
        self.read_message()
    }

    fn read_message(&mut self) -> Result<Value, MuseClientError> {
        loop {
            if let Some(frame) = self.read_single_frame()? {
                return Ok(frame);
            }
        }
    }

    fn read_single_frame(&mut self) -> Result<Option<Value>, MuseClientError> {
        let eof = crate::json_lines::read_bounded_line(
            &mut self.reader,
            &mut self.partial_line,
            crate::json_lines::MAX_JSON_LINE_BYTES,
        )?;
        if eof && self.partial_line.is_empty() {
            return Err(MuseClientError::Closed);
        }
        let line = std::mem::take(&mut self.partial_line);
        let text = std::str::from_utf8(&line)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?
            .trim();
        if text.is_empty() {
            return Ok(None);
        }
        let frame: Value =
            serde_json::from_str(text).map_err(|error| MuseClientError::MalformedJson {
                line: text.to_owned(),
                message: error.to_string(),
            })?;
        if frame.get("method").is_none()
            && frame
                .get("id")
                .and_then(Value::as_u64)
                .is_some_and(|id| self.abandoned_requests.remove(&id))
        {
            return Ok(None);
        }
        Ok(Some(frame))
    }

    fn reserve_id(&mut self) -> Result<u64, MuseClientError> {
        let id = self.next_id;
        self.next_id = self
            .next_id
            .checked_add(1)
            .ok_or_else(|| invalid("Muse MSP request id overflow"))?;
        Ok(id)
    }

    fn send_message(&mut self, message: &Value) -> Result<(), MuseClientError> {
        if let Some(command) = message["params"]["commandId"].as_str() {
            record_sent_command(&self.sent_commands, command);
        }
        crate::json_lines::write_message(&mut self.writer, message)?;
        Ok(())
    }
}

fn parse_initialize_result(result: &Value) -> Result<MuseInitialize, MuseClientError> {
    let server = result.get("serverInfo").and_then(Value::as_object);
    let schema = result.get("schema").and_then(Value::as_object);
    let schema_version = schema
        .and_then(|schema| schema.get("version"))
        .and_then(Value::as_u64)
        .unwrap_or_default();
    let schema_version = u32::try_from(schema_version)
        .map_err(|_| invalid("Muse MSP schema version does not fit in u32"))?;
    let granted_capabilities = result
        .get("grantedCapabilities")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    Ok(MuseInitialize {
        server_name: object_string(server, "name"),
        server_version: object_string(server, "version"),
        schema_version,
        schema_fingerprint: object_string(schema, "fingerprint"),
        session_durability: result
            .get("sessionDurability")
            .and_then(Value::as_str)
            .unwrap_or("durable")
            .to_owned(),
        granted_capabilities,
        muse_home: result
            .get("museHome")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        user_agent: result
            .get("userAgent")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        experimental_api: result.get("experimentalApi") == Some(&Value::Bool(true)),
        raw: result.clone(),
    })
}

fn parse_session_result(result: &Value) -> Result<MuseSession, MuseClientError> {
    let session = result
        .get("session")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("session/start result is missing the session object"))?;
    let session_id = session
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid("Muse session/start did not return a session id"))?;
    Ok(MuseSession {
        session_id: session_id.to_owned(),
        model_id: session
            .get("modelId")
            .and_then(Value::as_str)
            .filter(|model| !model.is_empty())
            .map(str::to_owned),
        path: session
            .get("path")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .map(str::to_owned),
        active_turn_id: session
            .get("activeTurnId")
            .and_then(Value::as_str)
            .filter(|turn| !turn.is_empty())
            .map(str::to_owned),
        raw: Value::Object(session.clone()),
        goal: session
            .get("goal")
            .filter(|goal| !goal.is_null())
            .cloned()
            .or_else(|| {
                result
                    .pointer("/history/snapshot/state/goal")
                    .filter(|goal| !goal.is_null())
                    .cloned()
            }),
        todo_list: result
            .pointer("/history/snapshot/state/todoList")
            .filter(|todos| !todos.is_null())
            .or_else(|| session.get("todoList").filter(|todos| !todos.is_null()))
            .cloned(),
        history_items: history_items(result),
    })
}

/// The transcript items of a `session/resume` or `session/read` result.
pub fn history_items(result: &Value) -> Vec<Value> {
    result
        .pointer("/history/items")
        .filter(|items| !items.is_null())
        .or_else(|| result.pointer("/history/snapshot/state/items"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// One transcript item, plus its tool-call view when it is a tool call.
pub fn parse_item(
    raw_item: &Value,
    phase: MuseItemPhase,
) -> Result<(MuseItem, Option<MuseToolCallUpdate>), MuseClientError> {
    let item_id = required_string(raw_item, "itemId")?;
    let kind = required_string(raw_item, "kind")?;
    let status = raw_item
        .get("status")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let text = item_text(raw_item, &kind);
    let tool_call = (kind == "toolCall")
        .then(|| parse_tool_call(raw_item, &item_id, phase))
        .transpose()?;
    Ok((
        MuseItem {
            item_id,
            kind,
            status,
            phase,
            text,
            raw: raw_item.clone(),
        },
        tool_call,
    ))
}

fn parse_tool_call(
    raw_item: &Value,
    item_id: &str,
    phase: MuseItemPhase,
) -> Result<MuseToolCallUpdate, MuseClientError> {
    let name = raw_item
        .get("tool")
        .or_else(|| raw_item.get("name"))
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .unwrap_or("tool")
        .to_owned();
    let status = match raw_item.get("status").and_then(Value::as_str) {
        Some("completed" | "success") => MuseToolStatus::Success,
        Some("inProgress") | None => {
            if phase == MuseItemPhase::Completed {
                MuseToolStatus::Success
            } else {
                MuseToolStatus::Running
            }
        }
        Some(_) => MuseToolStatus::Error,
    };
    let args = raw_item
        .get("args")
        .or_else(|| raw_item.get("input"))
        .and_then(parse_json_value);
    let result = raw_item
        .get("visibleOutput")
        .or_else(|| raw_item.get("failureReason"))
        .and_then(Value::as_str)
        .filter(|result| !result.is_empty())
        .map(str::to_owned);
    Ok(MuseToolCallUpdate {
        phase,
        item_id: item_id.to_owned(),
        call_id: raw_item
            .get("callId")
            .and_then(Value::as_str)
            .map(str::to_owned),
        name,
        title: tool_title(raw_item, status),
        status,
        args,
        result,
        raw: raw_item.clone(),
    })
}

fn tool_title(item: &Value, status: MuseToolStatus) -> Option<String> {
    let key = match status {
        MuseToolStatus::Running => "active",
        MuseToolStatus::Success => "done",
        MuseToolStatus::Error => "neutral",
    };
    item.get("displayLabel")
        .and_then(parse_json_value)
        .and_then(|labels| {
            labels
                .get(key)
                .and_then(Value::as_str)
                .filter(|title| !title.is_empty())
                .map(str::to_owned)
        })
        .or_else(|| {
            item.get("bashTitle")
                .and_then(Value::as_str)
                .filter(|title| !title.is_empty())
                .map(str::to_owned)
        })
}

fn item_text(item: &Value, kind: &str) -> Option<String> {
    let text = item
        .get("text")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned);
    if kind != "reasoning" {
        return text;
    }
    text.or_else(|| {
        let summary = item
            .get("summary")
            .and_then(Value::as_array)?
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join("\n\n");
        (!summary.is_empty()).then_some(summary)
    })
}

fn parse_json_value(raw: &Value) -> Option<Value> {
    match raw {
        Value::String(text) => {
            if text.is_empty() {
                return None;
            }
            serde_json::from_str(text)
                .ok()
                .or_else(|| Some(Value::String(text.clone())))
        }
        Value::Null => None,
        value => Some(value.clone()),
    }
}

fn object_string(object: Option<&serde_json::Map<String, Value>>, key: &str) -> String {
    object
        .and_then(|object| object.get(key))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn belongs_to_session(params: &Value, session_id: &str) -> bool {
    match params.get("sessionId") {
        None | Some(Value::Null) => true,
        Some(Value::String(id)) => id == session_id,
        Some(_) => false,
    }
}

/// Classify a failed turn as Meta's retryable-in-Standard model-access
/// rejection.
///
/// The verdict must be `kind: "modelError"` with an explicit
/// `retryable: false`, and the message must be the exact
/// ``model `<selected id>` does not exist or you lack access`` sentence
/// (optional backtick/quote delimiters, `[request_id=...]` suffix, and final
/// period). The named id must be the selected model, its Standard base, or its
/// own `-contributor` alias — never another model quoted inside some other
/// failure. With no selected model, any official `muse-` id is accepted.
pub fn classify_model_access_failure(
    kind: &str,
    message: &str,
    retryable: Option<bool>,
    selected_model: Option<&str>,
) -> Option<MuseModelAccessFailure> {
    if kind != "modelError" || retryable != Some(false) {
        return None;
    }
    let model_id = model_access_model_id(message, selected_model)?;
    Some(MuseModelAccessFailure {
        model_id,
        message: message.trim().to_owned(),
    })
}

fn model_access_model_id(message: &str, selected_model: Option<&str>) -> Option<String> {
    const PREFIX: &str = "model ";
    const PHRASE: &str = "does not exist or you lack access";
    const REQUEST_ID: &str = "request_id=";

    let trimmed = message.trim();
    if !trimmed
        .get(..PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(PREFIX))
    {
        return None;
    }
    let rest = trimmed[PREFIX.len()..].trim_start();
    let first = rest.chars().next()?;
    let (name, rest) = if matches!(first, '`' | '"' | '\'') {
        let start = first.len_utf8();
        let end = start + rest[start..].find(first)?;
        (
            &rest[start..end],
            rest[end + first.len_utf8()..].trim_start(),
        )
    } else {
        let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
        (&rest[..end], rest[end..].trim_start())
    };
    if name.is_empty() {
        return None;
    }
    if !rest
        .get(..PHRASE.len())
        .is_some_and(|phrase| phrase.eq_ignore_ascii_case(PHRASE))
    {
        return None;
    }
    let mut tail = rest[PHRASE.len()..].trim();
    if let Some(without_period) = tail.strip_suffix('.') {
        tail = without_period.trim_end();
    }
    if !tail.is_empty() {
        let inner = tail
            .strip_prefix('[')
            .and_then(|tail| tail.strip_suffix(']'))?;
        if !inner
            .get(..REQUEST_ID.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(REQUEST_ID))
        {
            return None;
        }
        if inner.len() == REQUEST_ID.len() {
            return None;
        }
    }
    let matches_selected = match selected_model {
        Some(selected) => {
            let base = muse_standard_base_model_id(selected);
            let contributor = format!("{base}-contributor");
            name.eq_ignore_ascii_case(&base)
                || name.eq_ignore_ascii_case(&contributor)
                || name.eq_ignore_ascii_case(selected)
        }
        None => name.starts_with("muse-") || name.ends_with("-contributor"),
    };
    matches_selected.then(|| name.to_owned())
}

/// One parsed JSON-RPC frame.
enum MuseFrame<'a> {
    Response {
        id: &'a Value,
        result: Option<&'a Value>,
        error: Option<&'a Value>,
    },
    Notification {
        method: &'a str,
        params: Value,
    },
    ServerRequest {
        id: &'a Value,
        method: &'a str,
        params: Value,
    },
    Unknown,
}

fn classify_frame(raw: &Value) -> Result<MuseFrame<'_>, MuseClientError> {
    let object = raw
        .as_object()
        .ok_or_else(|| invalid("Muse MSP message must be an object"))?;
    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Ok(MuseFrame::Unknown);
    }
    let params = object
        .get("params")
        .filter(|params| params.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    if let Some(method) = object.get("method") {
        let method = method
            .as_str()
            .ok_or_else(|| invalid("Muse MSP method must be a string"))?;
        return match object.get("id") {
            None | Some(Value::Null) => Ok(MuseFrame::Notification { method, params }),
            Some(id) if id.is_number() || id.is_string() => {
                Ok(MuseFrame::ServerRequest { id, method, params })
            }
            Some(_) => Err(invalid("Muse MSP request id must be a number or string")),
        };
    }
    let Some(id) = object.get("id") else {
        return Ok(MuseFrame::Unknown);
    };
    if !id.is_number() && !id.is_string() {
        return Ok(MuseFrame::Unknown);
    }
    if object.get("result").is_some_and(Value::is_object)
        || object.get("error").is_some_and(Value::is_object)
    {
        return Ok(MuseFrame::Response {
            id,
            result: object.get("result"),
            error: object.get("error"),
        });
    }
    Ok(MuseFrame::Unknown)
}

fn response_matches(frame_id: &Value, expected: u64) -> bool {
    match frame_id {
        Value::Number(number) => number.as_u64() == Some(expected),
        Value::String(text) => text == &expected.to_string(),
        _ => false,
    }
}

/// Id prefix of a child transcript read written beside the client's own
/// requests. Its reply may arrive after the reader stopped waiting.
pub const MUSE_CHILD_READ_PREFIX: &str = "poracode-child-read-";

/// Id prefix of an approval or question answer written beside the client's own
/// requests.
pub const MUSE_REQUEST_PREFIX: &str = "poracode-request-";

/// Starts the error of an answer to an approval that was already decided,
/// followed by the decision that stands.
pub const MUSE_ALREADY_RESOLVED: &str = "approvalAlreadyResolved:";

/// The text handed to an out-of-band waiter. A child read is told the error
/// kind, and an answer the winning decision, which they have to branch on.
fn oob_error(id: &Value, method: &str, error: &Value) -> String {
    let parsed = parse_rpc_error(method, error);
    if let MuseClientError::Rpc(error) = &parsed
        && id
            .as_str()
            .is_some_and(|id| id.starts_with(MUSE_CHILD_READ_PREFIX))
        && let Some(kind) = &error.kind
    {
        return kind.clone();
    }
    if let MuseClientError::Rpc(error) = &parsed
        && id
            .as_str()
            .is_some_and(|id| id.starts_with(MUSE_REQUEST_PREFIX))
        && error.kind.as_deref() == Some("approvalAlreadyResolved")
        && let Some(decision) = error
            .data
            .as_ref()
            .and_then(|data| data["resolution"]["decision"].as_str())
    {
        return format!("{MUSE_ALREADY_RESOLVED}{decision}");
    }
    parsed.to_string()
}

fn parse_rpc_error(method: &str, error: &Value) -> MuseClientError {
    let data = error.get("data").filter(|data| data.is_object());
    MuseClientError::Rpc(Box::new(MuseRpcError {
        method: method.to_owned(),
        code: error.get("code").and_then(Value::as_i64).unwrap_or(-32603),
        kind: data
            .and_then(|data| data.get("kind"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        message: error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Muse MSP error")
            .to_owned(),
        retryable: data
            .and_then(|data| data.get("retryable"))
            .and_then(Value::as_bool),
        data: data.cloned(),
    }))
}

fn required_string(value: &Value, field: &str) -> Result<String, MuseClientError> {
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| invalid(format!("Muse MSP message is missing a string {field}")))
}

fn ensure_session_id(session_id: &str) -> Result<(), MuseClientError> {
    if session_id.trim().is_empty() {
        return Err(invalid("Muse session id must not be empty"));
    }
    Ok(())
}

fn invalid(message: impl Into<String>) -> MuseClientError {
    MuseClientError::InvalidMessage(message.into())
}

/// Mint a UUIDv7-shaped command id without a random-number dependency.
///
/// MSP requires the idempotency handle to be a UUIDv7. The millisecond
/// timestamp is real; the remaining bits mix a process-wide counter, the
/// process id, and the clock so concurrent requests cannot collide within a
/// process and a restart is overwhelmingly unlikely to repeat one.
pub fn mint_command_id() -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(u64::MAX)
        & 0x0000_ffff_ffff_ffff;
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let mixed = sequence.wrapping_mul(0x9e37_79b9_7f4a_7c15)
        ^ (u64::from(std::process::id()) << 32)
        ^ millis.rotate_left(17);
    format!(
        "{:08x}-{:04x}-{:04x}-{:04x}-{:012x}",
        (millis >> 16) & 0xffff_ffff,
        millis & 0xffff,
        0x7000 | (mixed & 0x0fff),
        0x8000 | ((mixed >> 12) & 0x3fff),
        mixed.rotate_left(29) & 0xffff_ffff_ffff
    )
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn scripted(mode: MuseMode, lines: &[Value]) -> MuseClient<Cursor<Vec<u8>>, Vec<u8>> {
        let mut input = Vec::new();
        for line in lines {
            input.extend_from_slice(line.to_string().as_bytes());
            input.push(b'\n');
        }
        MuseClient::new(Cursor::new(input), Vec::new(), mode)
    }

    fn client_with_raw_input(input: &str) -> MuseClient<Cursor<Vec<u8>>, Vec<u8>> {
        MuseClient::new(
            Cursor::new(input.as_bytes().to_vec()),
            Vec::new(),
            MuseMode::Standard,
        )
    }

    #[test]
    fn resume_session_goal_is_read_from_snapshot() {
        let goal = json!({"objective":"Ship", "status":"paused"});
        let resumed = parse_session_result(&json!({
            "session":{"sessionId":"s"},
            "history":{"snapshot":{"state":{"goal":goal}}}
        }))
        .expect("resume snapshot");
        assert_eq!(resumed.goal, Some(goal));
        let empty = parse_session_result(&json!({"session":{"sessionId":"s"},
            "history":{"snapshot":{"state":{"goal":null}}}}))
        .expect("empty snapshot");
        assert!(empty.goal.is_none());
        let direct = parse_session_result(
            &json!({"session":{"sessionId":"s","goal":{"objective":"Direct"}}}),
        )
        .expect("session goal");
        assert_eq!(direct.goal, Some(json!({"objective":"Direct"})));
    }

    #[test]
    fn goal_ack_during_turn_is_retained_for_completion_fencing() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                response(1, json!({"turnId":"old", "disposition":"started"})),
                json!({"jsonrpc":"2.0", "id":"poracode-goal-1", "result":{"turnId":"new"}}),
                notification(
                    "turn/completed",
                    json!({"sessionId":"s", "turnId":"old", "terminal":"completed"}),
                ),
            ],
        );
        let (tx, rx) = std::sync::mpsc::channel();
        client
            .oob_waiters()
            .lock()
            .expect("waiters")
            .insert("poracode-goal-1".into(), tx);
        let completion = client
            .send_prompt("s", "hello", &mut |_| {})
            .expect("prompt");
        assert_eq!(completion.turn_id, "old");
        assert_eq!(
            rx.recv().expect("reply").expect("goal result")["turnId"],
            "new"
        );
        assert!(client.has_buffered_input());
        assert_eq!(
            client.pump_event_batch("s", &mut |_| {}).expect("pump"),
            Some(json!({"turnId":"new"}))
        );
    }

    #[test]
    fn idle_pump_delivers_goal_ack_and_later_notifications() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                json!({"jsonrpc":"2.0", "id":"poracode-goal-1", "result":{"turnId":"turn-1"}}),
                notification(
                    "session/goalChanged",
                    json!({"sessionId":"other", "goal":null}),
                ),
                notification(
                    "session/goalChanged",
                    json!({"sessionId":"s", "goal":{"status":"paused"}}),
                ),
            ],
        );
        let (tx, rx) = std::sync::mpsc::channel();
        client
            .oob_waiters()
            .lock()
            .expect("waiters")
            .insert("poracode-goal-1".into(), tx);
        let mut events = Vec::new();
        let mut collect = |event: &MuseEvent| events.push(event.clone());
        assert_eq!(
            client.pump_event_batch("s", &mut collect).expect("pump"),
            Some(json!({"turnId":"turn-1"}))
        );
        assert_eq!(
            rx.recv().expect("reply").expect("goal result"),
            json!({"turnId":"turn-1"})
        );
        assert!(
            client
                .pump_event_batch("s", &mut collect)
                .expect("pump")
                .is_none()
        );
        assert!(
            client
                .pump_event_batch("s", &mut collect)
                .expect("pump")
                .is_none()
        );
        assert!(
            matches!(events.as_slice(), [MuseEvent::Notification { method, .. }] if method == "session/goalChanged")
        );
    }

    #[test]
    fn transport_validation_accepts_msp_frames_and_rejects_malformed_envelopes() {
        assert!(
            validate_transport_message(&json!({
                "jsonrpc": "2.0",
                "method": "turn/started",
                "params": { "sessionId": "s", "turnId": "t" }
            }))
            .is_ok()
        );
        assert!(
            validate_transport_message(&json!({
                "jsonrpc": "2.0",
                "method": false
            }))
            .is_err()
        );
    }

    #[test]
    fn transport_classifier_distinguishes_response_notification_request_and_unknown() {
        assert_eq!(
            classify_transport_message(&json!({"jsonrpc":"2.0","id":1,"result":{}})),
            Ok("response")
        );
        assert_eq!(
            classify_transport_message(&json!({"jsonrpc":"2.0","method":"tick"})),
            Ok("notification")
        );
        assert_eq!(
            classify_transport_message(
                &json!({"jsonrpc":"2.0","id":"r","method":"approval/request"})
            ),
            Ok("request")
        );
        assert_eq!(
            classify_transport_message(&json!({"jsonrpc":"1.0","method":"ignored"})),
            Ok("unknown")
        );
        assert!(classify_transport_message(&json!({"jsonrpc":"2.0","method":false})).is_err());
    }

    fn written_messages(writer: &[u8]) -> Vec<Value> {
        writer
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).expect("written JSON"))
            .collect()
    }

    fn response(id: u64, result: Value) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "result": result })
    }

    fn error_response(id: u64, code: i64, message: &str, data: Value) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message, "data": data }
        })
    }

    fn notification(method: &str, params: Value) -> Value {
        json!({ "jsonrpc": "2.0", "method": method, "params": params })
    }

    fn initialize_response() -> Value {
        response(
            1,
            json!({
                "serverInfo": { "name": "muse", "version": "1.4.23" },
                "schema": { "fingerprint": MSP_SCHEMA_FINGERPRINT, "version": MSP_SCHEMA_VERSION },
                "sessionDurability": "durable",
                "grantedCapabilities": ["sessionMcp", "userShell"],
                "museHome": "/home/person/.muse",
                "userAgent": "muse/1.4.23",
                "experimentalApi": true
            }),
        )
    }

    fn session_start_response() -> Value {
        response(
            1,
            json!({
                "session": {
                    "sessionId": "session-1",
                    "modelId": "muse-spark-1.3",
                    "path": "/tmp/project/.muse/sessions/session-1",
                    "activeTurnId": null
                },
                "viewCursor": "cursor-1"
            }),
        )
    }

    fn turn_start_response(id: u64, turn_id: &str, disposition: &str) -> Value {
        response(
            id,
            json!({
                "commandId": "command-1",
                "turnId": turn_id,
                "disposition": disposition,
                "startedNewTurn": disposition == "started",
                "status": "accepted"
            }),
        )
    }

    fn item(method: &str, item: Value) -> Value {
        notification(
            method,
            json!({ "sessionId": "session-1", "item": item, "viewCursor": "cursor" }),
        )
    }

    fn assistant_item(method: &str, text: &str) -> Value {
        item(
            method,
            json!({
                "itemId": "item-1",
                "kind": "agentMessage",
                "status": if method == "item/completed" { "completed" } else { "inProgress" },
                "text": text,
                "revision": 1
            }),
        )
    }

    fn billing_failure() -> Value {
        notification(
            "turn/completed",
            json!({
                "sessionId": "session-1",
                "turnId": "turn-1",
                "terminal": "failed",
                "sourceRange": { "start": "1", "end": "2" },
                "viewCursor": "cursor-9",
                "error": {
                    "kind": "modelError",
                    "message": "model `muse-spark-1.3` does not exist or you lack access [request_id=abc-123]",
                    "retryable": false
                }
            }),
        )
    }

    #[test]
    fn initialize_sends_the_handshake_and_parses_the_schema() {
        let mut client = scripted(MuseMode::Standard, &[initialize_response()]);
        let initialize = client.initialize("poracode", "1.0.0").expect("initialize");

        assert_eq!(initialize.server_name, "muse");
        assert_eq!(initialize.server_version, "1.4.23");
        assert_eq!(initialize.schema_version, MSP_SCHEMA_VERSION);
        assert_eq!(initialize.schema_fingerprint, MSP_SCHEMA_FINGERPRINT);
        assert_eq!(initialize.session_durability, "durable");
        assert_eq!(
            initialize.granted_capabilities,
            vec!["sessionMcp".to_owned(), "userShell".to_owned()]
        );
        assert_eq!(initialize.muse_home, "/home/person/.muse");
        assert!(initialize.experimental_api);

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["jsonrpc"], "2.0");
        assert_eq!(messages[0]["method"], "initialize");
        assert_eq!(messages[0]["params"]["clientInfo"]["name"], "poracode");
        assert_eq!(messages[0]["params"]["clientInfo"]["version"], "1.0.0");
        assert!(messages[0]["params"].get("capabilities").is_none());
        assert_eq!(
            messages[1],
            json!({ "jsonrpc": "2.0", "method": "initialized" })
        );
    }

    #[test]
    fn initialize_requests_capabilities_and_rejects_schema_drift() {
        let mut client = scripted(MuseMode::Standard, &[initialize_response()]);
        client
            .initialize_with_capabilities("poracode", "1.0.0", &["sessionMcp"], false)
            .expect("initialize with capabilities");
        let messages = written_messages(client.writer());
        assert_eq!(
            messages[0]["params"]["capabilities"]["requestedCapabilities"],
            json!(["sessionMcp"])
        );

        let drift = response(
            1,
            json!({
                "serverInfo": { "name": "muse", "version": "2.0.0" },
                "schema": { "fingerprint": "sha256:other", "version": 2 }
            }),
        );
        let mut client = scripted(MuseMode::Standard, &[drift]);
        match client.initialize("poracode", "1.0.0") {
            Err(MuseClientError::UnsupportedSchemaVersion {
                supported,
                received,
            }) => {
                assert_eq!(supported, MSP_SCHEMA_VERSION);
                assert_eq!(received, 2);
            }
            other => panic!("expected a schema-version rejection, got {other:?}"),
        }
        assert!(
            !written_messages(client.writer())
                .iter()
                .any(|message| message["method"] == "initialized")
        );
    }

    #[test]
    fn mode_selects_the_environment_value_and_outbound_model_id() {
        assert_eq!(MuseMode::Standard.env_value(), "0");
        assert_eq!(MuseMode::Contributor.env_value(), "1");
        assert!(!MuseMode::Standard.is_contributor());
        assert!(MuseMode::Contributor.is_contributor());
        assert_eq!(MuseApprovalMode::default(), MuseApprovalMode::OnRequest);
        assert_eq!(
            MuseMode::Standard.outbound_model_id("muse-spark-1.3-contributor"),
            "muse-spark-1.3"
        );
        assert_eq!(
            MuseMode::Contributor.outbound_model_id("muse-spark-1.3-contributor"),
            "muse-spark-1.3-contributor"
        );
        assert_eq!(
            muse_standard_base_model_id("other-contributor"),
            "other-contributor"
        );
        assert_eq!(
            muse_standard_base_model_id("muse-ember-1.0"),
            "muse-ember-1.0"
        );
    }

    #[test]
    fn session_start_and_resume_send_negotiated_mcp_config() {
        let servers = json!({"example":{"transport":"streamableHttp","url":"https://example.test/mcp","mode":"optional"}});
        let mut client = scripted(MuseMode::Standard, &[session_start_response()]);
        let mut start = MuseStartSession::new("/tmp/project", "muse-spark-1.3");
        start.mcp_servers = Some(servers.clone());
        client.start_session(&start).expect("start with MCP");
        assert_eq!(
            written_messages(client.writer())[0]["params"]["config"]["mcpServers"],
            servers
        );

        let mut client = scripted(MuseMode::Standard, &[session_start_response()]);
        let mut resume = MuseResumeSession::new("session-1");
        resume.mcp_servers = Some(servers.clone());
        client.resume_session(&resume).expect("resume with MCP");
        assert_eq!(
            written_messages(client.writer())[0]["params"]["config"]["mcpServers"],
            servers
        );
    }
    #[test]
    fn read_only_needs_an_available_native_profile() {
        let profiles = |rows: Value| {
            let mut client = scripted(
                MuseMode::Standard,
                &[response(1, json!({ "profiles": rows }))],
            );
            client.read_only_profile().expect("profiles")
        };
        assert_eq!(
            profiles(json!([{"profileId":":workspace"}, {"profileId":":read-only"}])).as_deref(),
            Some(":read-only")
        );
        assert_eq!(
            profiles(json!([{"profileId":":read-only", "available":false}])),
            None
        );
    }

    #[test]
    fn approval_mode_changes_on_a_live_session() {
        let mut client = scripted(
            MuseMode::Standard,
            &[response(1, json!({"status":"accepted"}))],
        );
        client
            .set_approval_mode("session-1", MuseApprovalMode::PromptUnmatched)
            .expect("set mode");
        let messages = written_messages(client.writer());
        assert_eq!(messages[0]["method"], "session/setApprovalMode");
        assert_eq!(messages[0]["params"]["mode"], "promptUnmatched");
        assert_eq!(messages[0]["params"]["sessionId"], "session-1");
    }

    #[test]
    fn set_model_uses_catalog_provider_and_profile() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                response(
                    1,
                    json!({"providerId":"fallback", "profileId":"profile", "models":[
                        {"modelId":"muse-spark-1.3", "displayLabel":"Spark", "providerId":"provider"}
                    ]}),
                ),
                response(2, json!({"status":"accepted"})),
            ],
        );
        client
            .set_model("session-1", "muse-spark-1.3-contributor")
            .expect("set model");
        client
            .set_model("session-1", "muse-spark-1.3")
            .expect("unchanged model");
        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["method"], "model/list");
        assert_eq!(messages[1]["method"], "session/setModel");
        assert_eq!(
            messages[1]["params"]["model"],
            json!({
                "modelId":"muse-spark-1.3", "providerId":"provider", "profileId":"profile"
            })
        );
    }

    #[test]
    fn provider_lookup_timeout_preserves_partial_and_late_reply() {
        struct InterruptedReader {
            data: Cursor<Vec<u8>>,
            cutoff: u64,
            interrupted: bool,
        }
        impl Read for InterruptedReader {
            fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
                let position = self.data.position();
                if position == self.cutoff && !self.interrupted {
                    self.interrupted = true;
                    return Err(io::ErrorKind::TimedOut.into());
                }
                let count = if self.interrupted {
                    out.len()
                } else {
                    out.len().min((self.cutoff - position) as usize)
                };
                self.data.read(&mut out[..count])
            }
        }
        let late = format!("{}\n", response(1, json!({"providerId":"meta"})));
        let start = format!(
            "{}\n",
            response(2, session_start_response()["result"].clone())
        );
        let reader = InterruptedReader {
            data: Cursor::new([late.as_bytes(), start.as_bytes()].concat()),
            cutoff: 12,
            interrupted: false,
        };
        let mut client = MuseClient::new(reader, Vec::new(), MuseMode::Standard);
        assert_eq!(client.resolve_provider_id("muse-spark-1.3"), None);
        let session = client
            .start_session(&MuseStartSession::new("/tmp/project", "muse-spark-1.3"))
            .expect("start after timeout");
        assert_eq!(session.session_id, "session-1");
    }

    #[test]
    fn new_session_routes_through_the_model_catalog() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                response(
                    1,
                    json!({"providerId":"fallback", "models":[
                        {"modelId":"muse-spark-1.3", "displayLabel":"Spark", "providerId":"meta"}
                    ]}),
                ),
                response(2, session_start_response()["result"].clone()),
            ],
        );
        let mut request = MuseStartSession::new("/tmp/project", "muse-spark-1.3-contributor");
        request.provider_id = client.resolve_provider_id(&request.model);
        client.start_session(&request).expect("session/start");
        let messages = written_messages(client.writer());
        assert_eq!(messages[0]["method"], "model/list");
        assert_eq!(messages[1]["params"]["modelId"], "muse-spark-1.3");
        assert_eq!(messages[1]["params"]["providerId"], "meta");
        assert_eq!(
            catalog_provider_id(&json!({"providerId":"fallback", "models":[]}), "other"),
            Some("fallback")
        );
        assert_eq!(catalog_provider_id(&json!({"models":[]}), "other"), None);
    }

    #[test]
    fn start_session_normalizes_the_model_and_sends_the_start_params() {
        let mut client = scripted(MuseMode::Standard, &[session_start_response()]);
        let mut request = MuseStartSession::new("/tmp/project", "muse-spark-1.3-contributor")
            .with_approval_mode(MuseApprovalMode::OnRequest)
            .with_command_id("command-1");
        request.provider_id = Some("provider-1".to_owned());
        request.permission_profile = Some("read-only".to_owned());
        request.previous_session_id = Some("session-0".to_owned());

        let session = client.start_session(&request).expect("session/start");

        assert_eq!(session.session_id, "session-1");
        assert_eq!(session.model_id.as_deref(), Some("muse-spark-1.3"));
        assert_eq!(
            session.path.as_deref(),
            Some("/tmp/project/.muse/sessions/session-1")
        );
        assert_eq!(session.active_turn_id, None);
        assert_eq!(client.selected_model(), Some("muse-spark-1.3"));

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["method"], "session/start");
        assert_eq!(messages[0]["params"]["commandId"], "command-1");
        assert_eq!(messages[0]["params"]["workspaceRoot"], "/tmp/project");
        assert_eq!(messages[0]["params"]["modelId"], "muse-spark-1.3");
        assert_eq!(messages[0]["params"]["approvalMode"], "onRequest");
        assert_eq!(messages[0]["params"]["providerId"], "provider-1");
        assert_eq!(messages[0]["params"]["permissionProfile"], "read-only");
        assert_eq!(messages[0]["params"]["previousSessionId"], "session-0");
    }

    #[test]
    fn start_session_in_contributor_mode_keeps_the_alias() {
        let mut client = scripted(MuseMode::Contributor, &[session_start_response()]);
        let request = MuseStartSession::new("/tmp/project", "muse-spark-1.3-contributor");
        client.start_session(&request).expect("session/start");

        let messages = written_messages(client.writer());
        assert_eq!(
            messages[0]["params"]["modelId"],
            "muse-spark-1.3-contributor"
        );
        assert_eq!(client.selected_model(), Some("muse-spark-1.3-contributor"));
    }

    #[test]
    fn start_session_rejects_empty_inputs_and_a_missing_session_id() {
        let mut client = scripted(MuseMode::Standard, &[]);
        match client.start_session(&MuseStartSession::new("  ", "muse-spark-1.3")) {
            Err(MuseClientError::InvalidMessage(message)) => {
                assert!(message.contains("workspace root"), "{message}");
            }
            other => panic!("expected an empty-workspace rejection, got {other:?}"),
        }
        match client.start_session(&MuseStartSession::new("/tmp/project", " ")) {
            Err(MuseClientError::InvalidMessage(message)) => {
                assert!(message.contains("model"), "{message}");
            }
            other => panic!("expected an empty-model rejection, got {other:?}"),
        }
        assert!(written_messages(client.writer()).is_empty());

        let mut client = scripted(
            MuseMode::Standard,
            &[response(
                1,
                json!({ "session": { "modelId": "muse-spark-1.3" } }),
            )],
        );
        match client.start_session(&MuseStartSession::new("/tmp/project", "muse-spark-1.3")) {
            Err(MuseClientError::InvalidMessage(message)) => {
                assert!(message.contains("session id"), "{message}");
            }
            other => panic!("expected a missing-session-id rejection, got {other:?}"),
        }
    }

    #[test]
    fn send_prompt_streams_items_deltas_tools_and_completion() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                turn_start_response(1, "turn-1", "started"),
                notification(
                    "turn/started",
                    json!({ "sessionId": "session-1", "turnId": "turn-1", "commandId": "command-1" }),
                ),
                assistant_item("item/started", ""),
                notification(
                    "item/delta",
                    json!({
                        "sessionId": "session-1",
                        "itemId": "item-1",
                        "field": "text",
                        "delta": "Hel"
                    }),
                ),
                notification(
                    "item/delta",
                    json!({
                        "sessionId": "session-1",
                        "itemId": "item-1",
                        "delta": "lo"
                    }),
                ),
                assistant_item("item/completed", "Hello"),
                item(
                    "item/started",
                    json!({
                        "itemId": "item-2",
                        "kind": "toolCall",
                        "status": "inProgress",
                        "tool": "bash",
                        "callId": "call-1",
                        "args": "{\"command\":\"ls\"}",
                        "displayLabel": "{\"active\":\"Running ls\"}",
                        "revision": 1
                    }),
                ),
                item(
                    "item/completed",
                    json!({
                        "itemId": "item-2",
                        "kind": "toolCall",
                        "status": "completed",
                        "tool": "bash",
                        "callId": "call-1",
                        "args": "{\"command\":\"ls\"}",
                        "visibleOutput": "a.txt",
                        "displayLabel": "{\"done\":\"Ran ls\"}",
                        "revision": 2
                    }),
                ),
                notification(
                    "turn/completed",
                    json!({
                        "sessionId": "session-1",
                        "turnId": "turn-1",
                        "terminal": "completed",
                        "sourceRange": { "start": "1", "end": "9" },
                        "viewCursor": "cursor-9"
                    }),
                ),
            ],
        );
        let mut seen = Vec::new();

        let completion = client
            .send_prompt("session-1", "List the files", &mut |event| {
                seen.push(event.clone());
            })
            .expect("send prompt");

        assert_eq!(completion.turn_id, "turn-1");
        assert_eq!(completion.status, MuseTurnStatus::Completed);
        assert!(completion.error.is_none());
        assert!(completion.model_access_failure.is_none());
        assert_eq!(
            seen.iter()
                .filter(|event| matches!(event, MuseEvent::TurnStarted { .. }))
                .count(),
            1,
            "the turn/started notification must not duplicate the ack"
        );
        let items: Vec<&MuseItem> = seen
            .iter()
            .filter_map(|event| match event {
                MuseEvent::Item(item) => Some(item.as_ref()),
                _ => None,
            })
            .collect();
        assert_eq!(items.len(), 4);
        assert_eq!(items[0].item_id, "item-1");
        assert_eq!(items[1].text.as_deref(), Some("Hello"));
        assert_eq!(items[2].kind, "toolCall");
        assert_eq!(items[3].kind, "toolCall");
        let deltas: Vec<&MuseContentDelta> = seen
            .iter()
            .filter_map(|event| match event {
                MuseEvent::ContentDelta(delta) => Some(delta),
                _ => None,
            })
            .collect();
        assert_eq!(deltas.len(), 2);
        assert_eq!(deltas[0].stream, MuseDeltaStream::AssistantText);
        assert_eq!(deltas[0].delta, "Hel");
        assert_eq!(deltas[1].delta, "lo");
        let tools: Vec<&MuseToolCallUpdate> = seen
            .iter()
            .filter_map(|event| match event {
                MuseEvent::ToolCall(tool) => Some(tool.as_ref()),
                _ => None,
            })
            .collect();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0].phase, MuseItemPhase::Started);
        assert_eq!(tools[0].status, MuseToolStatus::Running);
        let tool = tools[1];
        assert_eq!(tool.phase, MuseItemPhase::Completed);
        assert_eq!(tool.item_id, "item-2");
        assert_eq!(tool.call_id.as_deref(), Some("call-1"));
        assert_eq!(tool.name, "bash");
        assert_eq!(tool.status, MuseToolStatus::Success);
        assert_eq!(tool.title.as_deref(), Some("Ran ls"));
        assert_eq!(tool.args.as_ref(), Some(&json!({ "command": "ls" })));
        assert_eq!(tool.result.as_deref(), Some("a.txt"));
        assert!(matches!(
            seen.last(),
            Some(MuseEvent::TurnCompleted(done)) if done.turn_id == "turn-1"
        ));

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["method"], "turn/start");
        assert_eq!(messages[0]["params"]["sessionId"], "session-1");
        assert_eq!(messages[0]["params"]["displayText"], "List the files");
        assert_eq!(messages[0]["params"]["input"][0]["type"], "text");
        assert_eq!(messages[0]["params"]["input"][0]["text"], "List the files");
        assert!(messages[0]["params"]["commandId"].is_string());
        assert!(messages[0]["params"].get("reasoningEffort").is_none());
    }

    #[test]
    fn send_prompt_classifies_the_model_access_rejection() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                session_start_response(),
                turn_start_response(2, "turn-1", "started"),
                billing_failure(),
            ],
        );
        client
            .start_session(&MuseStartSession::new(
                "/tmp/project",
                "muse-spark-1.3-contributor",
            ))
            .expect("session/start");
        let mut seen = Vec::new();

        let completion = client
            .send_prompt("session-1", "Ping", &mut |event| seen.push(event.clone()))
            .expect("send prompt");

        assert_eq!(completion.status, MuseTurnStatus::Failed);
        let error = completion.error.as_ref().expect("turn error");
        assert_eq!(error.kind, "modelError");
        assert_eq!(error.retryable, Some(false));
        let failure = completion
            .model_access_failure
            .as_ref()
            .expect("model-access failure");
        assert_eq!(failure.model_id, "muse-spark-1.3");
        assert!(
            failure
                .message
                .contains("does not exist or you lack access")
        );
        assert!(matches!(
            seen.last(),
            Some(MuseEvent::TurnCompleted(done)) if done.status == MuseTurnStatus::Failed
        ));
    }

    #[test]
    fn send_prompt_keeps_other_failures_unclassified() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                turn_start_response(1, "turn-1", "started"),
                notification(
                    "turn/completed",
                    json!({
                        "sessionId": "session-1",
                        "turnId": "turn-1",
                        "terminal": "failed",
                        "error": {
                            "kind": "stepLimit",
                            "message": "the step limit was reached",
                            "retryable": true
                        }
                    }),
                ),
            ],
        );
        let completion = client
            .send_prompt("session-1", "Ping", &mut |_| {})
            .expect("send prompt");
        assert_eq!(completion.status, MuseTurnStatus::Failed);
        assert_eq!(
            completion.error.as_ref().map(|error| error.kind.as_str()),
            Some("stepLimit")
        );
        assert!(completion.model_access_failure.is_none());
    }

    #[test]
    fn send_prompt_maps_cancelled_and_unknown_terminals() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                turn_start_response(1, "turn-1", "started"),
                notification(
                    "turn/completed",
                    json!({
                        "sessionId": "session-1",
                        "turnId": "turn-1",
                        "terminal": "cancelled"
                    }),
                ),
            ],
        );
        let completion = client
            .send_prompt("session-1", "Ping", &mut |_| {})
            .expect("send prompt");
        assert_eq!(completion.status, MuseTurnStatus::Cancelled);
        assert!(completion.error.is_none());

        let mut client = scripted(
            MuseMode::Standard,
            &[
                turn_start_response(1, "turn-1", "started"),
                notification(
                    "turn/completed",
                    json!({
                        "sessionId": "session-1",
                        "turnId": "turn-1",
                        "terminal": "futureTerminal"
                    }),
                ),
            ],
        );
        let completion = client
            .send_prompt("session-1", "Ping", &mut |_| {})
            .expect("send prompt");
        assert_eq!(
            completion.status,
            MuseTurnStatus::Unknown("futureTerminal".to_owned())
        );
    }

    #[test]
    fn send_prompt_handles_a_completion_that_arrives_before_the_ack() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                notification(
                    "turn/started",
                    json!({ "sessionId": "session-1", "turnId": "turn-1" }),
                ),
                assistant_item("item/started", ""),
                assistant_item("item/completed", "Fast"),
                notification(
                    "turn/completed",
                    json!({
                        "sessionId": "session-1",
                        "turnId": "turn-1",
                        "terminal": "completed"
                    }),
                ),
                turn_start_response(1, "turn-1", "started"),
            ],
        );
        let mut seen = Vec::new();
        let completion = client
            .send_prompt("session-1", "Ping", &mut |event| seen.push(event.clone()))
            .expect("send prompt");
        assert_eq!(completion.status, MuseTurnStatus::Completed);
        assert_eq!(
            seen.iter()
                .filter(|event| matches!(event, MuseEvent::TurnStarted { .. }))
                .count(),
            1
        );
        assert!(matches!(
            seen.last(),
            Some(MuseEvent::TurnCompleted(done)) if done.turn_id == "turn-1"
        ));
    }

    #[test]
    fn send_prompt_ignores_notifications_for_other_sessions() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                turn_start_response(1, "turn-1", "started"),
                notification(
                    "turn/completed",
                    json!({
                        "sessionId": "session-other",
                        "turnId": "turn-other",
                        "terminal": "completed"
                    }),
                ),
                notification(
                    "session/goalChanged",
                    json!({ "sessionId": "session-other", "goal": {} }),
                ),
                notification(
                    "turn/completed",
                    json!({
                        "sessionId": "session-1",
                        "turnId": "turn-1",
                        "terminal": "completed"
                    }),
                ),
            ],
        );
        let mut seen = Vec::new();
        let completion = client
            .send_prompt("session-1", "Ping", &mut |event| seen.push(event.clone()))
            .expect("send prompt");
        assert_eq!(completion.turn_id, "turn-1");
        assert!(
            !seen
                .iter()
                .any(|event| matches!(event, MuseEvent::Notification { .. }))
        );
    }

    #[test]
    fn send_prompt_reports_turn_start_rpc_errors() {
        let mut client = scripted(
            MuseMode::Standard,
            &[error_response(
                1,
                -32030,
                "command rejected",
                json!({ "kind": "commandRejected", "retryable": false }),
            )],
        );
        match client.send_prompt("session-1", "Ping", &mut |_| {}) {
            Err(MuseClientError::Rpc(error)) => {
                assert_eq!(error.method, "turn/start");
                assert_eq!(error.code, -32030);
                assert_eq!(error.kind.as_deref(), Some("commandRejected"));
                assert_eq!(error.retryable, Some(false));
            }
            other => panic!("expected an RPC rejection, got {other:?}"),
        }
    }

    #[test]
    fn send_prompt_answers_approval_server_requests() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                json!({
                    "jsonrpc": "2.0",
                    "id": 7,
                    "method": "approval/request",
                    "params": { "approvalId": "approval-1" }
                }),
                turn_start_response(1, "turn-1", "started"),
                notification(
                    "turn/completed",
                    json!({
                        "sessionId": "session-1",
                        "turnId": "turn-1",
                        "terminal": "completed"
                    }),
                ),
            ],
        );
        let mut seen = Vec::new();
        client
            .send_prompt("session-1", "Ping", &mut |event| seen.push(event.clone()))
            .expect("send prompt");
        assert!(seen.iter().any(|event| matches!(
            event,
            MuseEvent::Request(request)
                if request.id == Some(json!(7)) && request.method == "approval/request"
        )));
        let messages = written_messages(client.writer());
        assert_eq!(
            messages[1],
            json!({ "jsonrpc": "2.0", "id": 7, "result": {} })
        );
    }

    #[test]
    fn request_answers_a_server_request_once_across_later_drains() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                json!({
                    "jsonrpc": "2.0",
                    "id": 7,
                    "method": "approval/request",
                    "params": { "approvalId": "approval-1" }
                }),
                response(1, json!({ "status": "accepted" })),
                turn_start_response(2, "turn-1", "started"),
                notification(
                    "turn/completed",
                    json!({
                        "sessionId": "session-1",
                        "turnId": "turn-1",
                        "terminal": "completed"
                    }),
                ),
            ],
        );

        let result = client
            .request("turn/interrupt", json!({ "sessionId": "session-1" }))
            .expect("request");
        assert_eq!(result["status"], json!("accepted"));

        // The pre-answered request surfaces without being answered again.
        assert!(matches!(
            client.next_event().expect("request event"),
            Some(MuseEvent::Request(request))
                if request.id == Some(json!(7)) && request.method == "approval/request"
        ));

        let completion = client
            .send_prompt("session-1", "Ping", &mut |_| {})
            .expect("send prompt");
        assert_eq!(completion.status, MuseTurnStatus::Completed);

        let answers: Vec<Value> = written_messages(client.writer())
            .into_iter()
            .filter(|message| message.get("id") == Some(&json!(7)))
            .collect();
        assert_eq!(
            answers,
            vec![json!({ "jsonrpc": "2.0", "id": 7, "result": {} })],
            "the server request must be answered exactly once"
        );
    }

    #[test]
    fn send_prompt_rejects_empty_prompts_and_sessions_without_writing() {
        let mut client = scripted(MuseMode::Standard, &[]);
        match client.send_prompt("session-1", "   ", &mut |_| {}) {
            Err(MuseClientError::InvalidMessage(message)) => {
                assert!(message.contains("prompt"), "{message}");
            }
            other => panic!("expected an empty-prompt rejection, got {other:?}"),
        }
        match client.send_prompt("  ", "Ping", &mut |_| {}) {
            Err(MuseClientError::InvalidMessage(message)) => {
                assert!(message.contains("session id"), "{message}");
            }
            other => panic!("expected an empty-session rejection, got {other:?}"),
        }
        assert!(written_messages(client.writer()).is_empty());
    }

    #[test]
    fn cancel_writes_turn_interrupt_and_buffers_the_cancelled_terminal() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                notification(
                    "turn/completed",
                    json!({
                        "sessionId": "session-1",
                        "turnId": "turn-1",
                        "terminal": "cancelled"
                    }),
                ),
                response(1, json!({ "turnId": "turn-1", "status": "accepted" })),
                response(2, json!({ "status": "accepted" })),
            ],
        );
        client.cancel("session-1", Some("turn-1")).expect("cancel");
        client.cancel("session-1", None).expect("cancel current");

        assert!(matches!(
            client.next_event().expect("buffered terminal"),
            Some(MuseEvent::TurnCompleted(done)) if done.status == MuseTurnStatus::Cancelled
        ));
        assert!(client.next_event().expect("closed").is_none());

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["method"], "turn/interrupt");
        assert_eq!(messages[0]["params"]["sessionId"], "session-1");
        assert_eq!(messages[0]["params"]["turnId"], "turn-1");
        assert_eq!(messages[0]["params"]["retract"], json!(false));
        assert!(messages[0]["params"]["commandId"].is_string());
        assert_eq!(messages[1]["method"], "turn/interrupt");
        assert!(messages[1]["params"].get("turnId").is_none());
    }

    #[test]
    fn next_event_reads_notifications_and_skips_unknown_frames() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                json!({ "method": "not-jsonrpc", "params": {} }),
                notification(
                    "session/goalChanged",
                    json!({ "sessionId": "session-1", "goal": { "objective": "Ship" } }),
                ),
                notification(
                    "item/delta",
                    json!({
                        "sessionId": "session-1",
                        "itemId": "item-1",
                        "field": "unsupported",
                        "delta": "ignored"
                    }),
                ),
                notification("future/method", json!({ "sessionId": "session-1" })),
            ],
        );
        assert_eq!(
            client.next_event().expect("goal event"),
            Some(MuseEvent::Notification {
                method: "session/goalChanged".to_owned(),
                params: json!({ "sessionId": "session-1", "goal": { "objective": "Ship" } }),
            })
        );
        assert!(matches!(
            client.next_event().expect("future event"),
            Some(MuseEvent::Notification { method, .. }) if method == "future/method"
        ));
        assert!(client.next_event().expect("closed").is_none());
    }

    #[test]
    fn next_event_reports_malformed_and_invalid_frames() {
        let mut client = client_with_raw_input("not json\n");
        match client.next_event() {
            Err(MuseClientError::MalformedJson { line, .. }) => assert_eq!(line, "not json"),
            other => panic!("expected a malformed JSON error, got {other:?}"),
        }

        let mut client = client_with_raw_input("{\"jsonrpc\":\"2.0\",\"method\":5}\n");
        match client.next_event() {
            Err(MuseClientError::InvalidMessage(message)) => {
                assert!(message.contains("method"), "{message}");
            }
            other => panic!("expected an invalid-method error, got {other:?}"),
        }

        let mut client = client_with_raw_input("\"frame\"\n");
        match client.next_event() {
            Err(MuseClientError::InvalidMessage(message)) => {
                assert!(message.contains("object"), "{message}");
            }
            other => panic!("expected a non-object rejection, got {other:?}"),
        }
    }

    #[test]
    fn next_event_rejects_an_uncorrelated_response() {
        let mut client = scripted(MuseMode::Standard, &[response(9, json!({}))]);
        match client.next_event() {
            Err(MuseClientError::InvalidMessage(message)) => {
                assert!(
                    message.contains("unexpected Muse response id 9"),
                    "{message}"
                );
            }
            other => panic!("expected an uncorrelated-response rejection, got {other:?}"),
        }
    }

    #[test]
    fn classify_model_access_failure_matches_only_the_exact_sentence() {
        let selected = Some("muse-spark-1.3");
        assert!(
            classify_model_access_failure(
                "modelError",
                "model `muse-spark-1.3-contributor` does not exist or you lack access [request_id=abc].",
                Some(false),
                selected
            )
            .is_some()
        );
        assert!(
            classify_model_access_failure(
                "modelError",
                "model \"muse-spark-1.3\" does not exist or you lack access",
                Some(false),
                selected
            )
            .is_some()
        );
        assert!(
            classify_model_access_failure(
                "modelError",
                "MODEL `MUSE-SPARK-1.3` DOES NOT EXIST OR YOU LACK ACCESS",
                Some(false),
                selected
            )
            .is_some()
        );
        assert!(
            classify_model_access_failure(
                "modelError",
                "model `muse-ember-1.0` does not exist or you lack access",
                Some(false),
                selected
            )
            .is_none()
        );
        assert!(
            classify_model_access_failure(
                "authRequired",
                "model `muse-spark-1.3` does not exist or you lack access",
                Some(false),
                selected
            )
            .is_none()
        );
        assert!(
            classify_model_access_failure(
                "modelError",
                "model `muse-spark-1.3` does not exist or you lack access",
                Some(true),
                selected
            )
            .is_none()
        );
        assert!(
            classify_model_access_failure(
                "modelError",
                "model `muse-spark-1.3` does not exist or you lack access",
                None,
                selected
            )
            .is_none()
        );
        assert!(
            classify_model_access_failure(
                "modelError",
                "model `muse-spark-1.3` does not exist or you lack access and more",
                Some(false),
                selected
            )
            .is_none()
        );
        assert!(
            classify_model_access_failure(
                "modelError",
                "model `muse-spark-1.3` does not exist or you lack access",
                Some(false),
                None
            )
            .is_some()
        );
        assert!(
            classify_model_access_failure(
                "modelError",
                "model `gpt-5` does not exist or you lack access",
                Some(false),
                None
            )
            .is_none()
        );
    }

    #[test]
    fn reasoning_deltas_add_part_boundaries_and_output_maps_to_command_output() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                turn_start_response(1, "turn-1", "started"),
                item(
                    "item/started",
                    json!({
                        "itemId": "item-1",
                        "kind": "reasoning",
                        "status": "inProgress",
                        "revision": 1
                    }),
                ),
                notification(
                    "item/delta",
                    json!({
                        "sessionId": "session-1",
                        "itemId": "item-1",
                        "field": "summary.0",
                        "delta": "Plan"
                    }),
                ),
                notification(
                    "item/delta",
                    json!({
                        "sessionId": "session-1",
                        "itemId": "item-1",
                        "field": "summary.1",
                        "delta": "Step 1"
                    }),
                ),
                notification(
                    "item/delta",
                    json!({
                        "sessionId": "session-1",
                        "itemId": "item-1",
                        "field": "text",
                        "delta": "more"
                    }),
                ),
                item(
                    "item/started",
                    json!({
                        "itemId": "item-2",
                        "kind": "toolCall",
                        "status": "inProgress",
                        "tool": "bash",
                        "args": {},
                        "revision": 1
                    }),
                ),
                notification(
                    "item/delta",
                    json!({
                        "sessionId": "session-1",
                        "itemId": "item-2",
                        "field": "output",
                        "delta": "out"
                    }),
                ),
                notification(
                    "turn/completed",
                    json!({
                        "sessionId": "session-1",
                        "turnId": "turn-1",
                        "terminal": "completed"
                    }),
                ),
            ],
        );
        let mut deltas = Vec::new();
        client
            .send_prompt("session-1", "Ping", &mut |event| {
                if let MuseEvent::ContentDelta(delta) = event {
                    deltas.push(delta.clone());
                }
            })
            .expect("send prompt");
        assert_eq!(deltas.len(), 4);
        assert_eq!(deltas[0].stream, MuseDeltaStream::ReasoningText);
        assert_eq!(deltas[0].delta, "Plan");
        assert_eq!(deltas[1].stream, MuseDeltaStream::ReasoningText);
        assert_eq!(deltas[1].delta, "\n\nStep 1");
        assert_eq!(deltas[2].stream, MuseDeltaStream::ReasoningText);
        assert_eq!(deltas[2].delta, "more");
        assert_eq!(deltas[3].stream, MuseDeltaStream::CommandOutput);
        assert_eq!(deltas[3].delta, "out");
    }

    #[test]
    fn next_event_yields_both_item_and_tool_call_events() {
        let mut client = scripted(
            MuseMode::Standard,
            &[item(
                "item/started",
                json!({
                    "itemId": "item-2",
                    "kind": "toolCall",
                    "status": "inProgress",
                    "tool": "bash",
                    "revision": 1
                }),
            )],
        );
        assert!(matches!(
            client.next_event().expect("item event"),
            Some(MuseEvent::Item(item)) if item.item_id == "item-2"
        ));
        assert!(matches!(
            client.next_event().expect("tool event"),
            Some(MuseEvent::ToolCall(tool)) if tool.item_id == "item-2"
        ));
        assert!(client.next_event().expect("closed").is_none());
    }

    #[test]
    fn steer_can_arrive_inline_or_start_a_follow_up_before_the_next_prompt() {
        for inline in [false, true] {
            let done = |turn| {
                notification(
                    "turn/completed",
                    json!({
                        "sessionId":"s","turnId":turn,"terminal":"completed"
                    }),
                )
            };
            let mut messages = vec![
                turn_start_response(1, "one", "started"),
                json!({"jsonrpc":"2.0","id":"poracode-steer-1","result":{
                    "status":"accepted","turnId":"one","commandId":"follow"
                }}),
            ];
            if inline {
                messages.push(notification(
                    "item/completed",
                    json!({"sessionId":"s","item":{
                        "itemId":"user","kind":"userMessage","commandId":"follow","steered":true
                    }}),
                ));
            }
            messages.push(done("one"));
            if !inline {
                messages.push(notification(
                    "turn/started",
                    json!({
                        "sessionId":"s","turnId":"next","commandId":"follow"
                    }),
                ));
                messages.push(done("next"));
            }
            messages.extend([turn_start_response(2, "two", "started"), done("two")]);
            let mut client = scripted(MuseMode::Standard, &messages);
            let mut started = Vec::new();
            let completion = client
                .send_prompt("s", "hello", &mut |event| {
                    if let MuseEvent::TurnStarted { turn_id, .. } = event {
                        started.push(turn_id.clone());
                    }
                })
                .expect("steered");
            assert_eq!(completion.turn_id, if inline { "one" } else { "next" });
            assert_eq!(started.len(), if inline { 1 } else { 2 });
            assert_eq!(
                client
                    .send_prompt("s", "again", &mut |_| {})
                    .expect("next prompt")
                    .turn_id,
                "two"
            );
        }
    }

    #[test]
    fn resumed_predecessor_cannot_claim_a_queued_prompt() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                notification(
                    "turn/started",
                    json!({"sessionId":"s","turnId":"old","commandId":"previous"}),
                ),
                turn_start_response(1, "new", "queued"),
                notification(
                    "turn/completed",
                    json!({"sessionId":"s","turnId":"old","terminal":"completed"}),
                ),
                notification("turn/started", json!({"sessionId":"s","turnId":"new"})),
                notification(
                    "turn/completed",
                    json!({"sessionId":"s","turnId":"new","terminal":"completed"}),
                ),
            ],
        );
        assert_eq!(
            client
                .send_prompt("s", "again", &mut |_| {})
                .expect("queued")
                .turn_id,
            "new"
        );
    }

    #[test]
    fn send_prompt_surfaces_a_queued_turn_when_it_starts() {
        let mut client = scripted(
            MuseMode::Standard,
            &[
                turn_start_response(1, "turn-1", "queued"),
                notification(
                    "turn/started",
                    json!({ "sessionId": "session-1", "turnId": "turn-1" }),
                ),
                notification(
                    "turn/completed",
                    json!({
                        "sessionId": "session-1",
                        "turnId": "turn-1",
                        "terminal": "completed"
                    }),
                ),
            ],
        );
        let mut seen = Vec::new();
        client
            .send_prompt("session-1", "Ping", &mut |event| seen.push(event.clone()))
            .expect("send prompt");
        assert_eq!(
            seen.iter()
                .filter(|event| matches!(event, MuseEvent::TurnStarted { .. }))
                .count(),
            1
        );
        assert!(matches!(
            seen.last(),
            Some(MuseEvent::TurnCompleted(done)) if done.turn_id == "turn-1"
        ));
    }

    #[test]
    fn mint_command_id_is_uuidv7_shaped_and_unique() {
        let first = mint_command_id();
        let second = mint_command_id();
        assert_ne!(first, second);
        let parts: Vec<&str> = first.split('-').collect();
        assert_eq!(parts.len(), 5);
        assert_eq!(parts[0].len(), 8);
        assert_eq!(parts[1].len(), 4);
        assert_eq!(parts[2].len(), 4);
        assert_eq!(parts[3].len(), 4);
        assert_eq!(parts[4].len(), 12);
        assert_eq!(&parts[2][..1], "7");
        assert!(matches!(&parts[3][..1], "8" | "9" | "a" | "b"));
        assert!(
            first
                .chars()
                .all(|character| character == '-' || character.is_ascii_hexdigit())
        );
    }

    #[test]
    fn resume_session_sends_snapshot_and_downgrades_contributor_model_in_standard_mode() {
        let mut client = scripted(
            MuseMode::Standard,
            &[response(
                1,
                json!({
                    "session": {
                        "sessionId": "muse-ses-1",
                        "modelId": "muse-sonnet"
                    }
                }),
            )],
        );
        let session = client
            .resume_session(
                &MuseResumeSession::new("muse-ses-1")
                    .with_model("muse-sonnet-contributor")
                    .with_command_id("cmd-resume-1"),
            )
            .expect("session/resume");
        assert_eq!(session.session_id, "muse-ses-1");
        assert_eq!(session.model_id.as_deref(), Some("muse-sonnet"));

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["method"], "session/resume");
        assert_eq!(messages[0]["params"]["commandId"], "cmd-resume-1");
        assert_eq!(messages[0]["params"]["sessionId"], "muse-ses-1");
        assert_eq!(messages[0]["params"]["history"], "snapshot");
        assert_eq!(messages[0]["params"]["modelId"], "muse-sonnet");
    }
}
