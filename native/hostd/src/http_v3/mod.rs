//! Complete Remote-v3 HTTP `/api/*` route table and dispatcher.
//!
//! Covers every route in `REMOTE_HTTP_ROUTES` (`src/shared/remote/contract/routes/`),
//! enforces bearer scopes (`session:read`, `session:operate`, `terminal:operate`,
//! `requests:resolve`, `projects:manage`, `ports:forward`) and
//! `x-poracode-protocol-version` generation checks (`409 protocol_version_mismatch`).
//!
//! Exposes [`V3Request`], [`V3Response`], [`V3DispatchContext`], and
//! [`dispatch_v3_api`] so `http.rs` can delegate Remote-v3 routes with minimal
//! adapter code.

mod agent_profiles;
pub mod devices_env;
mod presentation;
mod request_schema;
pub(crate) use presentation::mcp_server_name;
pub(crate) mod public_errors;
pub mod session;
mod stable_updated_at;
pub mod threads;
pub mod workspace;

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use serde_json::{Value, json};

use crate::auth::{AuthError, AuthStore, AuthenticatedSession, parse_bearer};
use crate::db::EmbeddedDb;
use crate::desktop_ipc::supervisor_launcher::ThreadProcedureLock;
use crate::durable::DurableServices;
use crate::events::EventBus;
use crate::image_store::ImageStore;
use crate::local_image::LocalImages;
use crate::managed_upload::Uploads;
use crate::supervisor_bridge::{SupervisorBridgeClient, SupervisorBridgeError};
use poracode_supervisor::{ProviderRuntimeDispatcher, SupervisorSessionRegistry};

/// Exact header carrying the client's remote protocol generation.
pub const REMOTE_PROTOCOL_VERSION_HEADER: &str = "x-poracode-protocol-version";
/// Exact header carrying an idempotent command receipt identifier.
pub const REMOTE_COMMAND_ID_HEADER: &str = "x-poracode-command-id";
/// Header opting into bounded project-command responses.
pub const REMOTE_PROJECT_COMMAND_RESULT_HEADER: &str = "x-poracode-project-command-result";
/// Expected value of [`REMOTE_PROJECT_COMMAND_RESULT_HEADER`].
pub const REMOTE_PROJECT_COMMAND_RESULT_DECLARATION: &str = "bounded-v1";
/// Query parameter value declaring runtime history notices (`notices=v1`).
pub const RUNTIME_HISTORY_NOTICES_DECLARATION: &str = "v1";
/// Query parameter value declaring bounded reads (`reads=bounded-v1`).
pub const REMOTE_BOUNDED_READS_DECLARATION: &str = "bounded-v1";

/// Authentication policy of a Remote-v3 route contract.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AuthMode {
    Public,
    Bearer,
    BearerOrQuery,
    PairingToken,
    ForwardEnterToken,
}

/// Which module owns the route implementation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RouteGroup {
    Session,
    Threads,
    Workspace,
    DevicesEnv,
}

/// Static route contract descriptor mirroring `RemoteHttpRouteContract`.
#[derive(Clone, Copy, Debug)]
pub struct RouteMeta {
    pub id: &'static str,
    pub group: RouteGroup,
    pub method: &'static str,
    pub template: &'static str,
    pub auth: AuthMode,
    pub scopes: &'static [&'static str],
    pub requires_current_protocol: bool,
    pub procedure_defined_scopes: bool,
}

/// Borrowed HTTP request input for [`dispatch_v3_api`].
#[derive(Clone, Copy, Debug)]
pub struct V3Request<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub query: &'a [(String, String)],
    pub headers: &'a [(String, String)],
    pub body: &'a [u8],
}

impl<'a> V3Request<'a> {
    /// Lookup a case-insensitive header value.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    /// Lookup the first query parameter matching `name`.
    pub fn query_param(&self, name: &str) -> Option<&str> {
        self.query
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }

    /// Collect all query parameter values matching `name`.
    pub fn query_params(&self, name: &str) -> Vec<&str> {
        self.query
            .iter()
            .filter(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
            .collect()
    }

    /// Parse a query parameter as `i64`.
    pub fn query_i64(&self, name: &str) -> Option<i64> {
        self.query_param(name)
            .and_then(|raw| raw.trim().parse::<i64>().ok())
    }

    /// Parse a query parameter as `usize`.
    pub fn query_usize(&self, name: &str) -> Option<usize> {
        self.query_param(name)
            .and_then(|raw| raw.trim().parse::<usize>().ok())
    }

    /// Extract the bearer token from `Authorization`.
    pub fn bearer_token(&self) -> Option<String> {
        parse_bearer(self.header("authorization"))
    }

    /// Parse the JSON request body, returning `Value::Null` when empty.
    pub fn json_body(&self) -> Result<Value, V3Response> {
        if self.body.is_empty() {
            return Ok(json!({}));
        }
        serde_json::from_slice(self.body).map_err(|_| {
            V3Response::error(
                400,
                "invalid_request",
                "Request payload must be valid JSON.",
            )
        })
    }

    /// Read and validate the optional `x-poracode-command-id` header.
    pub fn command_id(&self) -> Result<Option<String>, V3Response> {
        let Some(raw) = self.header(REMOTE_COMMAND_ID_HEADER) else {
            return Ok(None);
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        if trimmed.len() > 128
            || !trimmed
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
        {
            return Err(V3Response::error(
                400,
                "invalid_command_id",
                "Remote command id is invalid.",
            ));
        }
        Ok(Some(trimmed.to_owned()))
    }

    /// Require `x-poracode-command-id` on commands whose retry safety depends on it.
    pub fn require_command_id(&self, command_kind: &str) -> Result<String, V3Response> {
        match self.command_id()? {
            Some(id) => Ok(id),
            None => Err(V3Response::error(
                400,
                "command_id_required",
                &format!(
                    "Command \"{command_kind}\" requires the {REMOTE_COMMAND_ID_HEADER} header in this mode."
                ),
            )),
        }
    }

    /// Whether `x-poracode-project-command-result: bounded-v1` is declared.
    pub fn project_command_result_is_bounded(&self) -> bool {
        self.header(REMOTE_PROJECT_COMMAND_RESULT_HEADER)
            .is_some_and(|v| v.trim() == REMOTE_PROJECT_COMMAND_RESULT_DECLARATION)
    }

    /// Whether the caller declared the current Remote-v3 protocol generation.
    pub fn has_current_protocol(&self) -> bool {
        let expected = crate::REMOTE_PROTOCOL_VERSION.to_string();
        self.header(REMOTE_PROTOCOL_VERSION_HEADER)
            .is_some_and(|v| v.trim() == expected)
    }
}

/// Owned HTTP response emitted by Remote-v3 handlers.
#[derive(Clone, Debug)]
pub struct V3Response {
    pub status: u16,
    pub content_type: String,
    pub body: Vec<u8>,
    pub file: Option<std::sync::Arc<ResponseFile>>,
    pub content_length: Option<usize>,
    pub cache_control: Option<Box<str>>,
    pub headers: Vec<(String, String)>,
}

/// A response body streamed from disk.
#[derive(Debug)]
pub struct ResponseFile {
    pub file: std::fs::File,
    /// Set when the stream runs under a grant that can end early.
    pub(crate) guard: Option<MediaStreamGuard>,
}

/// What ends a media stream before its last byte.
pub struct MediaStreamGuard {
    pub(crate) lifetime: crate::forward_registry::ForwardLifetime,
    pub(crate) deadline_ms: std::sync::Arc<std::sync::atomic::AtomicU64>,
}

impl std::fmt::Debug for MediaStreamGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MediaStreamGuard").finish_non_exhaustive()
    }
}

impl V3Response {
    /// Construct a JSON response.
    pub fn json(status: u16, value: Value) -> Self {
        Self::serialized_json(status, value.to_string())
    }

    fn serialized_json(status: u16, body: String) -> Self {
        Self {
            status,
            content_type: "application/json".to_owned(),
            body: body.into_bytes(),
            file: None,
            content_length: None,
            cache_control: Some("no-store".into()),
            headers: Vec::new(),
        }
    }

    /// Construct a binary response with explicit cache-control and headers.
    pub fn binary(
        status: u16,
        content_type: &str,
        body: Vec<u8>,
        cache_control: Option<&str>,
        headers: Vec<(String, String)>,
    ) -> Self {
        let len = body.len();
        Self {
            status,
            content_type: content_type.to_owned(),
            body,
            file: None,
            content_length: Some(len),
            cache_control: cache_control.map(Box::from),
            headers,
        }
    }

    /// Construct an HTML response.
    pub fn html(status: u16, html: String) -> Self {
        Self {
            status,
            content_type: "text/html; charset=utf-8".to_owned(),
            body: html.into_bytes(),
            file: None,
            content_length: None,
            cache_control: Some("no-store".into()),
            headers: Vec::new(),
        }
    }

    /// Construct a 302 redirect response with no-store & no-referrer headers.
    pub fn redirect(location: &str) -> Self {
        Self {
            status: 302,
            content_type: "text/plain; charset=utf-8".to_owned(),
            body: Vec::new(),
            file: None,
            content_length: Some(0),
            cache_control: Some("no-store".into()),
            headers: vec![
                ("location".to_owned(), location.to_owned()),
                ("referrer-policy".to_owned(), "no-referrer".to_owned()),
            ],
        }
    }

    /// Construct a standard Remote-v3 typed error envelope.
    pub fn error(status: u16, code: &str, message: &str) -> Self {
        Self::json(
            status,
            json!({
                "error": {
                    "code": code,
                    "message": message,
                }
            }),
        )
    }

    /// Standard `409 protocol_version_mismatch` response for stale writer requests.
    pub fn protocol_mismatch() -> Self {
        Self::error(
            409,
            "protocol_version_mismatch",
            "Remote protocol version mismatch: this operation requires the client's current protocol generation, and the request was not performed. Update the Poracode client and retry.",
        )
    }

    /// Convert an [`AuthError`] into a client-safe [`V3Response`].
    pub fn from_auth(err: AuthError) -> Self {
        if err.code == "internal_error" {
            Self::error(err.status, "internal_error", "Internal server error.")
        } else {
            Self::error(err.status, err.code, &err.message)
        }
    }

    /// Extract a human-readable error message from a JSON error envelope (`error.message`) or top-level `message`.
    pub fn error_message(&self) -> Option<String> {
        serde_json::from_slice::<Value>(&self.body)
            .ok()
            .and_then(|v| {
                v.pointer("/error/message")
                    .or_else(|| v.get("message"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
    }
}

impl V3Response {
    /// Turns an error envelope back into the error it carries.
    pub(crate) fn into_command_error(self) -> crate::command::CommandError {
        let body: Value = serde_json::from_slice(&self.body).unwrap_or_default();
        crate::command::CommandError::new(
            self.status,
            body["error"]["code"].as_str().unwrap_or("supervisor_error"),
            self.error_message()
                .unwrap_or_else(|| "The supervisor could not run this command.".to_owned()),
        )
    }
}

/// Borrowed host state passed into [`dispatch_v3_api`].
///
/// Decoupled from private fields of `crate::http::ServerState` so `http.rs` can
/// construct it in one helper without exposing internal mutexes.
pub struct V3DispatchContext<'a> {
    pub owner_generation: &'a str,
    pub desktop_id: &'a str,
    pub host_label: &'a str,
    pub host_mode: &'a str,
    pub app_version: &'a str,
    pub http_base_url: &'a str,
    pub ws_base_url: &'a str,
    pub direct_loopback_peer: bool,
    pub db: Option<&'a EmbeddedDb>,
    pub auth: Option<&'a AuthStore>,
    pub forwards: Option<&'a crate::forward_registry::ForwardRegistry>,
    pub environments: Option<&'a crate::environment_proxy::EnvironmentRuntime>,
    pub settings: Option<&'a crate::settings_authority::SettingsAuthority>,
    pub events: &'a EventBus,
    pub native_supervisor: Option<&'a crate::native_supervisor::NativeSupervisor>,
    pub supervisor_bridge: Option<&'a SupervisorBridgeClient>,
    pub supervisor_sessions: Option<&'a SupervisorSessionRegistry>,
    pub provider_dispatcher: Option<&'a ProviderRuntimeDispatcher>,
    pub base_dir: Option<&'a Path>,
    pub durable: Option<&'a DurableServices>,
    pub uploads: Option<&'a Mutex<Uploads>>,
    pub local_images: Option<&'a Mutex<LocalImages>>,
    pub image_store: Option<&'a Mutex<ImageStore>>,
    pub uptime_ms: u64,
    pub requests_total: u64,
    pub ws_active: u64,
    pub helpers: Option<&'a Value>,
    pub service_support: Option<&'a crate::desktop_ipc::service_rpc::EmbeddedServiceSupport>,
    pub native_requests: Option<&'a crate::desktop_ipc::protocol::NativeRequestManager>,
    pub host_capabilities: Option<&'a Mutex<Option<Value>>>,
    pub computer_use: Option<&'a crate::computer_use::ComputerUseService>,
}

impl<'a> V3DispatchContext<'a> {
    pub(crate) fn forward_origin(&self, req: &V3Request<'_>, id: &str) -> Option<String> {
        let forwards = self.forwards?;
        if req.header("x-poracode-relay-request").is_some() {
            forwards.origin(id)
        } else {
            forwards.direct_origin(id)
        }
    }

    /// Require the embedded host database or return `500 database_not_configured`.
    pub fn require_db(&self) -> Result<&'a EmbeddedDb, V3Response> {
        self.db.ok_or_else(|| {
            V3Response::error(
                500,
                "database_not_configured",
                "The host database is not configured.",
            )
        })
    }

    /// Require the auth store or return `503 auth_not_configured`.
    pub fn require_auth(&self) -> Result<&'a AuthStore, V3Response> {
        self.auth.ok_or_else(|| {
            V3Response::error(
                503,
                "auth_not_configured",
                "Remote access auth is not configured.",
            )
        })
    }

    /// Require the supervisor framed IPC bridge or return `503 supervisor_bridge_not_configured`.
    pub fn require_supervisor(&self) -> Result<&'a SupervisorBridgeClient, V3Response> {
        self.supervisor_bridge.ok_or_else(|| {
            V3Response::error(
                503,
                "supervisor_bridge_not_configured",
                "The supervisor bridge is not configured.",
            )
        })
    }

    /// Require a bearer token with all `required_scopes`.
    pub fn require_bearer(
        &self,
        req: &V3Request<'_>,
        required_scopes: &[&str],
    ) -> Result<(String, AuthenticatedSession), V3Response> {
        let auth = self.require_auth()?;
        let Some(token) = req.bearer_token() else {
            return Err(V3Response::error(
                401,
                "missing_access_token",
                "Missing access token.",
            ));
        };
        let session = auth
            .authenticate(&token, required_scopes)
            .map_err(V3Response::from_auth)?;
        Ok((token, session))
    }

    /// Enforce `x-poracode-protocol-version` equals current generation.
    pub fn require_current_protocol(&self, req: &V3Request<'_>) -> Result<(), V3Response> {
        if req.has_current_protocol() {
            Ok(())
        } else {
            Err(V3Response::protocol_mismatch())
        }
    }

    /// Whether either the embedded native supervisor or the bridge is available.
    pub fn has_supervisor(&self) -> bool {
        self.native_supervisor.is_some() || self.supervisor_bridge.is_some()
    }

    /// Forward a command/query to `NativeSupervisor` first, falling back to
    /// the supervisor bridge when unmigrated, and map failures.
    pub fn call_supervisor(&self, method: &str, payload: Value) -> Result<Value, V3Response> {
        if has_untrusted_launch_overrides(method, &payload) {
            return Err(V3Response::error(
                400,
                "invalid_request",
                "Process launch overrides are not allowed.",
            ));
        }
        // A send or start from a remote client waits out a checkpoint revert.
        let thread_lock = ThreadProcedureLock::new(method, &payload);
        let _thread_guard = thread_lock.as_ref().map(ThreadProcedureLock::guard);
        if let Some(native) = self.native_supervisor {
            if matches!(
                method,
                "startThread" | "sendThreadInput" | "ensureThreadRunning"
            ) {
                use crate::native_supervisor::sessions::ThreadCommandError;
                return native.dispatch_thread_command(method, &payload).map_err(
                    |error| match error {
                        ThreadCommandError::MissingSession(msg) => {
                            V3Response::error(422, "unknown_thread_session", &msg)
                        }
                        ThreadCommandError::LaunchFailed(msg) => {
                            V3Response::error(422, "thread_launch_failed", &msg)
                        }
                        ThreadCommandError::RetirementUnconfirmed(msg) => {
                            V3Response::error(409, "execution_retirement_unconfirmed", &msg)
                        }
                        refused @ ThreadCommandError::ReadUnavailable => V3Response::error(
                            422,
                            "thread_read_unavailable",
                            &refused.into_message(),
                        ),
                        ThreadCommandError::Other(msg) => map_supervisor_reply_error(method, &msg),
                    },
                );
            }
            if let Some(outcome) = native.run_repository_procedure(method, &payload) {
                return outcome
                    .map_err(|error| V3Response::error(error.status, &error.code, &error.message));
            }
            if let Some(outcome) = native.try_dispatch(method, &payload) {
                return outcome.map_err(|msg| map_supervisor_reply_error(method, &msg));
            }
        }
        let bridge = self.require_supervisor()?;
        bridge
            .request(method, payload)
            .map_err(|err| map_supervisor_error(method, err))
    }

    /// Invoke an Electron main-process `native-request` when attached (desktop mode).
    pub(crate) fn call_native_request(
        &self,
        operation: &str,
        payload: Value,
    ) -> Option<Result<Value, String>> {
        self.native_requests.map(|mgr| {
            mgr.request_operation(operation, payload)
                .map_err(|e| e.to_string())
        })
    }

    /// The host's git summaries of these threads, else the desktop window's.
    pub(crate) fn supplemental_git_summaries(&self, thread_ids: &[&str]) -> Value {
        self.events.git_summaries_for(thread_ids)
    }

    pub(crate) fn ordered_git_summaries(&self, thread_ids: &[&str]) -> Value {
        self.events.git_summaries_in_order(thread_ids)
    }

    /// Optional variant of [`Self::call_supervisor`] returning `None` when
    /// neither native support nor a supervisor bridge handles `method`.
    pub fn call_supervisor_opt(
        &self,
        method: &str,
        payload: Value,
    ) -> Option<Result<Value, V3Response>> {
        if has_untrusted_launch_overrides(method, &payload) {
            return Some(Err(V3Response::error(
                400,
                "invalid_request",
                "Process launch overrides are not allowed.",
            )));
        }
        if let Some(native) = self.native_supervisor
            && let Some(outcome) = native.run_repository_procedure(method, &payload)
        {
            return Some(
                outcome
                    .map_err(|error| V3Response::error(error.status, &error.code, &error.message)),
            );
        }
        if let Some(native) = self.native_supervisor
            && let Some(outcome) = native.try_dispatch(method, &payload)
        {
            return Some(outcome.map_err(|msg| map_supervisor_reply_error(method, &msg)));
        }
        self.supervisor_bridge.map(|bridge| {
            bridge
                .request(method, payload)
                .map_err(|err| map_supervisor_error(method, err))
        })
    }

    /// Require a path parameter from the matched route map.
    pub fn path_param<'p>(
        params: &'p BTreeMap<String, String>,
        name: &str,
    ) -> Result<&'p str, V3Response> {
        params
            .get(name)
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| V3Response::error(404, "not_found", "Remote endpoint not found."))
    }
}

const FILE_SAVE_CONFLICT_MESSAGE: &str = "The file changed on disk. Reload it before saving.";

fn map_supervisor_reply_error(method: &str, msg: &str) -> V3Response {
    if msg == FILE_SAVE_CONFLICT_MESSAGE {
        return V3Response::error(409, "file_save_conflict", msg);
    }
    // A host that will not start more work says so definitely; a client reads
    // any 5xx as "may have happened".
    for (status, code) in [
        (503, "git_admission_queue_full"),
        (503, "git_admission_wait_timeout"),
        (503, "git_admission_cancelled"),
        (429, "host_resource_busy"),
        (429, "host_resource_policy_unavailable"),
    ] {
        if let Some(rest) = msg.strip_prefix(code)
            && rest.starts_with(':')
        {
            // A full limit is worded for the client, which has the code.
            let shown = if status == 429 {
                rest[1..].trim_start()
            } else {
                msg
            };
            return V3Response::error(status, code, shown);
        }
    }
    let mapped = if method.starts_with("gh") || method.starts_with("forge") {
        public_errors::github_failure(msg).map(|reason| (502, "github_request_failed", reason))
    } else if crate::native_supervisor::git_workspace::is_git_operation_method(method) {
        public_errors::git_failure(msg)
            .map(|(status, reason)| (status, "git_request_failed", reason))
    } else {
        None
    };
    if let Some((status, code, reason)) = mapped {
        eprintln!(
            "[poracode-hostd] {method} failed: {}",
            public_errors::loggable(msg)
        );
        return V3Response::error(status, code, &reason);
    }
    V3Response::error(502, "supervisor_bridge_error", msg)
}

fn map_supervisor_error(method: &str, err: SupervisorBridgeError) -> V3Response {
    match err {
        SupervisorBridgeError::Reply(msg) => map_supervisor_reply_error(method, &msg),
        other => V3Response::error(
            502,
            "supervisor_bridge_error",
            &format!("Supervisor request failed: {other}"),
        ),
    }
}

const READ: &[&str] = &["session:read"];
const OPERATE: &[&str] = &["session:operate"];
const TERM_OP: &[&str] = &["terminal:operate"];
const REQ_RESOLVE: &[&str] = &["requests:resolve"];
const PROJ_MANAGE: &[&str] = &["projects:manage"];
const PORTS_FWD: &[&str] = &["ports:forward"];
pub(crate) const ENV_USE: &[&str] = &["session:operate", "ports:forward"];
const ENV_MANAGE: &[&str] = &["projects:manage", "session:operate", "ports:forward"];
const NONE: &[&str] = &[];

const fn r(
    id: &'static str,
    group: RouteGroup,
    method: &'static str,
    template: &'static str,
    auth: AuthMode,
    scopes: &'static [&'static str],
    requires_current_protocol: bool,
) -> RouteMeta {
    RouteMeta {
        id,
        group,
        method,
        template,
        auth,
        scopes,
        requires_current_protocol,
        procedure_defined_scopes: false,
    }
}

const fn r_proc(id: &'static str, template: &'static str) -> RouteMeta {
    RouteMeta {
        id,
        group: RouteGroup::Workspace,
        method: "POST",
        template,
        auth: AuthMode::Bearer,
        scopes: NONE,
        requires_current_protocol: false,
        procedure_defined_scopes: true,
    }
}

/// Complete Remote-v3 HTTP route table matching `REMOTE_HTTP_ROUTES`.
pub const V3_ROUTES: &[RouteMeta] = &[
    // --- Ops & public ---
    r(
        "healthz",
        RouteGroup::Session,
        "GET",
        "/healthz",
        AuthMode::Public,
        NONE,
        false,
    ),
    r(
        "metrics",
        RouteGroup::Session,
        "GET",
        "/metrics",
        AuthMode::Public,
        NONE,
        false,
    ),
    r(
        "environment",
        RouteGroup::Session,
        "GET",
        "/.well-known/poracode/environment",
        AuthMode::Public,
        NONE,
        false,
    ),
    r(
        "environment-legacy",
        RouteGroup::Session,
        "GET",
        "/.well-known/lightcode/environment",
        AuthMode::Public,
        NONE,
        false,
    ),
    r(
        "forward-enter",
        RouteGroup::Session,
        "GET",
        "/forward/{forwardId}/enter",
        AuthMode::ForwardEnterToken,
        NONE,
        false,
    ),
    r(
        "token-exchange",
        RouteGroup::Session,
        "POST",
        "/oauth/token",
        AuthMode::PairingToken,
        NONE,
        false,
    ),
    // --- Session ---
    r(
        "websocket-ticket",
        RouteGroup::Session,
        "POST",
        "/api/auth/websocket-ticket",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "conversation-search",
        RouteGroup::Session,
        "GET",
        "/api/search/conversations",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "shell-snapshot",
        RouteGroup::Session,
        "GET",
        "/api/snapshot",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "agent-statuses",
        RouteGroup::Session,
        "GET",
        "/api/agent-statuses",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "agent-slash-commands",
        RouteGroup::Session,
        "GET",
        "/api/agents/{kind}/slash-commands",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "host-update",
        RouteGroup::Session,
        "GET",
        "/api/host-update",
        AuthMode::Bearer,
        PROJ_MANAGE,
        false,
    ),
    r(
        "host-update-check",
        RouteGroup::Session,
        "POST",
        "/api/host-update/check",
        AuthMode::Bearer,
        PROJ_MANAGE,
        true,
    ),
    r(
        "host-update-install",
        RouteGroup::Session,
        "POST",
        "/api/host-update/install",
        AuthMode::Bearer,
        PROJ_MANAGE,
        true,
    ),
    r(
        "host-describe",
        RouteGroup::Session,
        "GET",
        "/api/host/describe",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "provider-usage",
        RouteGroup::Session,
        "GET",
        "/api/provider-usage",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "project-notes-read",
        RouteGroup::Session,
        "GET",
        "/api/projects/{projectId}/notes",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "project-notes-write",
        RouteGroup::Session,
        "POST",
        "/api/projects/{projectId}/notes",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "project-list",
        RouteGroup::Session,
        "GET",
        "/api/projects",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "catalog-membership",
        RouteGroup::Session,
        "POST",
        "/api/catalog/membership",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "profile-devices",
        RouteGroup::Session,
        "GET",
        "/api/profile/devices",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "profile-core-stats",
        RouteGroup::Session,
        "POST",
        "/api/profile/core-stats",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "profile-token-stats",
        RouteGroup::Session,
        "POST",
        "/api/profile/token-stats",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "profile-identity",
        RouteGroup::Session,
        "POST",
        "/api/profile/identity",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "settings-read",
        RouteGroup::Session,
        "GET",
        "/api/settings",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "settings-write",
        RouteGroup::Session,
        "POST",
        "/api/settings",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "mcp-settings-read",
        RouteGroup::Session,
        "GET",
        "/api/settings/mcp-servers",
        AuthMode::Bearer,
        PROJ_MANAGE,
        false,
    ),
    r(
        "mcp-settings-command",
        RouteGroup::Session,
        "POST",
        "/api/settings/mcp-servers/command",
        AuthMode::Bearer,
        PROJ_MANAGE,
        true,
    ),
    r(
        "mcp-settings-operation",
        RouteGroup::Session,
        "POST",
        "/api/settings/mcp-servers/operation",
        AuthMode::Bearer,
        PROJ_MANAGE,
        true,
    ),
    r(
        "agent-profiles-read",
        RouteGroup::Session,
        "GET",
        "/api/settings/agent-profiles",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "agent-profiles-command",
        RouteGroup::Session,
        "POST",
        "/api/settings/agent-profiles/command",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "memory-catalog",
        RouteGroup::Session,
        "POST",
        "/api/memory/catalog",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "memory-sync",
        RouteGroup::Session,
        "POST",
        "/api/memory/sync",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    // --- Threads & Thread Transfers ---
    r(
        "thread-list",
        RouteGroup::Threads,
        "GET",
        "/api/threads",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "thread-start-existing",
        RouteGroup::Threads,
        "POST",
        "/api/threads/start",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "thread-runtime-start",
        RouteGroup::Threads,
        "POST",
        "/api/v1/thread-runtime/start",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "terminal-start",
        RouteGroup::Threads,
        "POST",
        "/api/terminal/start",
        AuthMode::Bearer,
        TERM_OP,
        true,
    ),
    r(
        "cross-host-read-relay-register",
        RouteGroup::Threads,
        "POST",
        "/api/threads/cross-host-read-relay",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "thread-item-presentations",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/item-presentations",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "thread-agent-vision",
        RouteGroup::Threads,
        "GET",
        "/api/threads/{threadId}/agent-vision",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "thread-history-changes",
        RouteGroup::Threads,
        "GET",
        "/api/threads/{threadId}/history/changes",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "thread-history-item",
        RouteGroup::Threads,
        "GET",
        "/api/threads/{threadId}/history/items/{itemId}",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "thread-history-prompts",
        RouteGroup::Threads,
        "GET",
        "/api/threads/{threadId}/history/prompts",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "thread-history-conversation",
        RouteGroup::Threads,
        "GET",
        "/api/threads/{threadId}/history/conversation",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "thread-history-items",
        RouteGroup::Threads,
        "GET",
        "/api/threads/{threadId}/history/items",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "thread-history",
        RouteGroup::Threads,
        "GET",
        "/api/threads/{threadId}/history",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "thread-turns",
        RouteGroup::Threads,
        "GET",
        "/api/threads/{threadId}/turns",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "thread-runtime-truncate",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/runtime/truncate",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "thread-checkpoint-revert",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/checkpoint-revert",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "thread-command",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/command",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "thread-runtime-command",
        RouteGroup::Threads,
        "POST",
        "/api/v1/thread-runtime/{threadId}/command",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "thread-send",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/send",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "thread-interrupt",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/interrupt",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "thread-goal",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/goal",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "thread-close",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/close",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "thread-steer-set",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/steer/set",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "thread-steer-clear",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/steer/clear",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "terminal-write",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/terminal/write",
        AuthMode::Bearer,
        TERM_OP,
        true,
    ),
    r(
        "terminal-resize",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/terminal/resize",
        AuthMode::Bearer,
        TERM_OP,
        true,
    ),
    r(
        "terminal-close",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/terminal/close",
        AuthMode::Bearer,
        TERM_OP,
        true,
    ),
    r(
        "request-resolve",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/requests/resolve",
        AuthMode::Bearer,
        REQ_RESOLVE,
        true,
    ),
    r(
        "thread-runtime-gap",
        RouteGroup::Threads,
        "GET",
        "/api/threads/{threadId}/runtime/gap",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "thread-runtime-gap-acknowledge",
        RouteGroup::Threads,
        "POST",
        "/api/threads/{threadId}/runtime/gap/acknowledge",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "thread-transfer-command",
        RouteGroup::Threads,
        "POST",
        "/api/thread-transfers/command",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "thread-transfer-upload",
        RouteGroup::Threads,
        "POST",
        "/api/thread-transfers/{transferId}/package",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    // --- Workspace, Files, Schedules, PR Watches, Browser, Ports, Procedures, Projects, Push ---
    r(
        "file-media-renew",
        RouteGroup::Workspace,
        "POST",
        "/api/files/media-renew",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "file-media-ticket",
        RouteGroup::Workspace,
        "POST",
        "/api/files/media-ticket",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "file-media",
        RouteGroup::Workspace,
        "GET",
        "/api/files/media",
        AuthMode::BearerOrQuery,
        READ,
        false,
    ),
    r(
        "file-media-release",
        RouteGroup::Workspace,
        "POST",
        "/api/files/media-release",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "environment-media-renew",
        RouteGroup::Workspace,
        "POST",
        "/api/environments/{environmentId}/media-renew",
        AuthMode::Bearer,
        ENV_USE,
        false,
    ),
    r(
        "environment-media-release",
        RouteGroup::Workspace,
        "POST",
        "/api/environments/{environmentId}/media-release",
        AuthMode::Bearer,
        ENV_USE,
        false,
    ),
    r(
        "environment-media-ticket",
        RouteGroup::Workspace,
        "POST",
        "/api/environments/{environmentId}/media-ticket",
        AuthMode::Bearer,
        ENV_USE,
        false,
    ),
    r(
        "local-image",
        RouteGroup::Workspace,
        "GET",
        "/api/files/image",
        AuthMode::BearerOrQuery,
        READ,
        false,
    ),
    r(
        "local-image-ticket",
        RouteGroup::Workspace,
        "POST",
        "/api/files/image-ticket",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "runtime-image",
        RouteGroup::Workspace,
        "GET",
        "/api/threads/{threadId}/items/{itemId}/image",
        AuthMode::BearerOrQuery,
        READ,
        false,
    ),
    r(
        "attachment-upload",
        RouteGroup::Workspace,
        "POST",
        "/api/files/attachment",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "attachment-upload-create",
        RouteGroup::Workspace,
        "POST",
        "/api/files/attachment-uploads",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "attachment-upload-chunk",
        RouteGroup::Workspace,
        "POST",
        "/api/files/attachment-uploads/{uploadId}/chunk",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "attachment-upload-cancel",
        RouteGroup::Workspace,
        "POST",
        "/api/files/attachment-uploads/{uploadId}/cancel",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "schedules-read",
        RouteGroup::Workspace,
        "GET",
        "/api/schedules",
        AuthMode::Bearer,
        READ,
        true,
    ),
    r(
        "schedules-command",
        RouteGroup::Workspace,
        "POST",
        "/api/schedules/command",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "schedule-runs-read",
        RouteGroup::Workspace,
        "GET",
        "/api/schedules/runs",
        AuthMode::Bearer,
        READ,
        true,
    ),
    r(
        "automations-snapshot",
        RouteGroup::Workspace,
        "GET",
        "/api/automations",
        AuthMode::Bearer,
        READ,
        true,
    ),
    r(
        "schedule-run-inbox",
        RouteGroup::Workspace,
        "GET",
        "/api/schedules/inbox",
        AuthMode::Bearer,
        READ,
        true,
    ),
    r(
        "schedule-run-command",
        RouteGroup::Workspace,
        "POST",
        "/api/schedules/runs/command",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "pr-watch-read",
        RouteGroup::Workspace,
        "GET",
        "/api/pr-watches",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "pr-watch-check",
        RouteGroup::Workspace,
        "POST",
        "/api/pr-watches/check",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "pr-watch-agent-sync",
        RouteGroup::Workspace,
        "POST",
        "/api/pr-watches/agent",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "pr-watch-upsert",
        RouteGroup::Workspace,
        "POST",
        "/api/pr-watches",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "pr-watch-scoped-upsert",
        RouteGroup::Workspace,
        "POST",
        "/api/pr-watches/scoped",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "pr-watch-delete",
        RouteGroup::Workspace,
        "DELETE",
        "/api/pr-watches",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "browser-state",
        RouteGroup::Workspace,
        "GET",
        "/api/browser/state",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "browser-command",
        RouteGroup::Workspace,
        "POST",
        "/api/browser/command",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "ports-read",
        RouteGroup::Workspace,
        "GET",
        "/api/ports",
        AuthMode::Bearer,
        PORTS_FWD,
        false,
    ),
    r(
        "port-forward",
        RouteGroup::Workspace,
        "POST",
        "/api/ports/forward",
        AuthMode::Bearer,
        PORTS_FWD,
        true,
    ),
    r(
        "port-enter",
        RouteGroup::Workspace,
        "POST",
        "/api/ports/enter",
        AuthMode::Bearer,
        PORTS_FWD,
        true,
    ),
    r(
        "port-unforward",
        RouteGroup::Workspace,
        "POST",
        "/api/ports/unforward",
        AuthMode::Bearer,
        PORTS_FWD,
        true,
    ),
    r_proc("procedure-call", "/api/git/call"),
    r_proc(
        "thread-runtime-procedure",
        "/api/v1/thread-runtime/procedure",
    ),
    r(
        "project-command",
        RouteGroup::Workspace,
        "POST",
        "/api/projects/command",
        AuthMode::Bearer,
        PROJ_MANAGE,
        true,
    ),
    r(
        "project-settings",
        RouteGroup::Workspace,
        "GET",
        "/api/projects/{projectId}/settings",
        AuthMode::Bearer,
        PROJ_MANAGE,
        false,
    ),
    r(
        "push-config",
        RouteGroup::Workspace,
        "GET",
        "/api/push/config",
        AuthMode::Bearer,
        OPERATE,
        false,
    ),
    r(
        "push-register",
        RouteGroup::Workspace,
        "POST",
        "/api/push/register",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "push-unregister",
        RouteGroup::Workspace,
        "POST",
        "/api/push/unregister",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    // --- Devices, Device Preview, Environments, Experiments ---
    r(
        "device-inventory",
        RouteGroup::DevicesEnv,
        "GET",
        "/api/devices",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "device-create-duo",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/devices/duo",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "device-attach",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/threads/{threadId}/devices",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "device-adopt-session",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/threads/{threadId}/devices/adopt",
        AuthMode::Bearer,
        READ,
        true,
    ),
    r(
        "device-frame",
        RouteGroup::DevicesEnv,
        "GET",
        "/api/threads/{threadId}/devices/{sessionId}/frame",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "device-inspect",
        RouteGroup::DevicesEnv,
        "GET",
        "/api/threads/{threadId}/devices/{sessionId}/accessibility",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "device-action",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/threads/{threadId}/devices/{sessionId}/actions",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
    r(
        "device-detach",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/threads/{threadId}/devices/{sessionId}/detach",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "device-preview-open",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/threads/{threadId}/devices/{sessionId}/preview/v1",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "device-preview-renew",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/threads/{threadId}/devices/{sessionId}/preview/v1/renew",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "device-preview-close",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/threads/{threadId}/devices/{sessionId}/preview/v1/close",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "device-preview-websocket-ticket",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/threads/{threadId}/devices/{sessionId}/preview/v1/websocket-ticket",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "device-preview-android-api",
        RouteGroup::DevicesEnv,
        "GET",
        "/api/threads/{threadId}/devices/{sessionId}/preview/v1/vendor/serve-emu/api",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "device-preview-android-devices",
        RouteGroup::DevicesEnv,
        "GET",
        "/api/threads/{threadId}/devices/{sessionId}/preview/v1/vendor/serve-emu/api/devices",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "device-preview-ios-api",
        RouteGroup::DevicesEnv,
        "GET",
        "/api/threads/{threadId}/devices/{sessionId}/preview/v1/vendor/serve-sim/api",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "device-preview-ios-config",
        RouteGroup::DevicesEnv,
        "GET",
        "/api/threads/{threadId}/devices/{sessionId}/preview/v1/vendor/serve-sim/helper/{deviceId}/config",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "device-preview-ios-video",
        RouteGroup::DevicesEnv,
        "GET",
        "/api/threads/{threadId}/devices/{sessionId}/preview/v1/vendor/serve-sim/helper/{deviceId}/stream.avcc",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "environment-list",
        RouteGroup::DevicesEnv,
        "GET",
        "/api/environments",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "environment-create",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/environments",
        AuthMode::Bearer,
        ENV_MANAGE,
        true,
    ),
    r(
        "environment-get",
        RouteGroup::DevicesEnv,
        "GET",
        "/api/environments/{environmentId}",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "environment-update",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/environments/{environmentId}",
        AuthMode::Bearer,
        ENV_MANAGE,
        true,
    ),
    r(
        "environment-delete",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/environments/{environmentId}/delete",
        AuthMode::Bearer,
        ENV_MANAGE,
        true,
    ),
    r(
        "environment-connect",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/environments/{environmentId}/connect",
        AuthMode::Bearer,
        ENV_USE,
        true,
    ),
    r(
        "environment-disconnect",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/environments/{environmentId}/disconnect",
        AuthMode::Bearer,
        ENV_USE,
        true,
    ),
    r(
        "environment-pairing",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/environments/{environmentId}/pairing",
        AuthMode::Bearer,
        ENV_USE,
        true,
    ),
    r(
        "environment-upgrade",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/environments/{environmentId}/upgrade",
        AuthMode::Bearer,
        ENV_MANAGE,
        true,
    ),
    r(
        "environment-websocket-ticket",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/environments/{environmentId}/websocket-ticket",
        AuthMode::Bearer,
        ENV_USE,
        false,
    ),
    r(
        "environment-trust-probe",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/environments/{environmentId}/trust-probe",
        AuthMode::Bearer,
        ENV_MANAGE,
        true,
    ),
    r(
        "environment-trust-accept",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/environments/{environmentId}/trust-accept",
        AuthMode::Bearer,
        ENV_MANAGE,
        true,
    ),
    r(
        "environment-adopt-legacy",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/environments/{environmentId}/adopt-legacy",
        AuthMode::Bearer,
        ENV_MANAGE,
        true,
    ),
    r(
        "experiment-state",
        RouteGroup::DevicesEnv,
        "GET",
        "/api/experiments",
        AuthMode::Bearer,
        READ,
        false,
    ),
    r(
        "experiment-command",
        RouteGroup::DevicesEnv,
        "POST",
        "/api/experiments/{experimentId}/command",
        AuthMode::Bearer,
        OPERATE,
        true,
    ),
];

/// Match an HTTP `(method, path)` against [`V3_ROUTES`].
///
/// Exact literal segments always take precedence over `{param}` matches so
/// `/api/threads/start` never shadows or collides with `/api/threads/{id}`.
pub fn match_route(
    method: &str,
    path: &str,
) -> Option<(&'static RouteMeta, BTreeMap<String, String>)> {
    let clean_path = if path.len() > 1 {
        path.trim_end_matches('/')
    } else {
        path
    };
    let actual_segments: Vec<&str> = clean_path.split('/').collect();
    let mut best: Option<(usize, &'static RouteMeta, BTreeMap<String, String>)> = None;

    for route in V3_ROUTES {
        if route.method != method {
            continue;
        }
        let template_segments: Vec<&str> = route.template.split('/').collect();
        if template_segments.len() != actual_segments.len() {
            continue;
        }
        let mut params = BTreeMap::new();
        let mut literals = 0usize;
        let mut matched = true;
        for (tpl, act) in template_segments.iter().zip(&actual_segments) {
            if tpl.starts_with('{') && tpl.ends_with('}') {
                if act.is_empty() {
                    matched = false;
                    break;
                }
                let decoded = match percent_decode_segment(act) {
                    Some(val) if !val.contains('/') && !val.is_empty() => val,
                    _ => {
                        matched = false;
                        break;
                    }
                };
                let name = &tpl[1..tpl.len() - 1];
                params.insert(name.to_owned(), decoded);
            } else if tpl == act {
                literals += 1;
            } else {
                matched = false;
                break;
            }
        }
        if matched {
            let replace = match &best {
                None => true,
                Some((best_lits, _, _)) => literals > *best_lits,
            };
            if replace {
                best = Some((literals, route, params));
            }
        }
    }
    best.map(|(_, route, params)| (route, params))
}

fn percent_decode_segment(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_nibble(bytes[i + 1])?;
            let lo = hex_nibble(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

// Match hasExplicitThreadRuntimeSelection on the client. A legacy route must
// never silently discard a runtime pin, including a pin in a crew binding.
fn explicit_runtime(body: &Value) -> bool {
    let config = &body["config"];
    config.get("runtimeVariant").is_some()
        || matches!(config["crew"]["version"].as_u64(), Some(2 | 3))
}

fn require_runtime_route(launch: Option<&Value>, versioned: bool) -> Result<(), V3Response> {
    let explicit = launch.is_some_and(explicit_runtime);
    if versioned != explicit {
        return Err(V3Response::error(
            400,
            "thread_runtime_selection_unsupported",
            if versioned {
                "This launch requires an explicit runtime selection."
            } else {
                "Use the versioned thread runtime route for an explicit runtime selection."
            },
        ));
    }
    if let Some(variant) = launch.and_then(|body| body["config"].get("runtimeVariant"))
        && !variant.as_str().is_some_and(|s| !s.trim().is_empty())
    {
        return Err(V3Response::error(
            400,
            "invalid_request",
            "Invalid runtime variant.",
        ));
    }
    Ok(())
}

/// The settings a request saves with a thread must name a model and, when
/// present, a recognized thread mode (`agent`, `plan`, or `autopilot`).
/// Clients refuse a whole thread list when one thread in it violates the
/// thread config contract.
fn require_config_model(body: &Value, required: bool) -> Result<(), V3Response> {
    let config = &body["config"];
    if config.is_null() && !required {
        return Ok(());
    }
    if !config["model"].as_str().is_some_and(|s| !s.is_empty()) {
        return Err(V3Response::error(
            400,
            "invalid_request",
            "A thread configuration requires a model.",
        ));
    }
    if let Err(message) =
        poracode_hostdb_writer::reader::validate_optional_thread_mode(config, "thread mode")
    {
        return Err(V3Response::error(400, "invalid_request", &message));
    }
    Ok(())
}

/// Reject process-launch fields reserved for trusted host callers.
pub(crate) fn has_untrusted_launch_overrides(method: &str, payload: &Value) -> bool {
    let launch = match method {
        "startThread" | "ensureThreadRunning" => payload,
        "controlThreadExecution" => match payload.get("launch") {
            Some(launch) => launch,
            None => return false,
        },
        _ => return false,
    };
    ["commandOverride", "argsOverride", "env", "extra"]
        .iter()
        .any(|key| launch.get(*key).is_some())
}

/// Primary Remote-v3 API dispatcher.
///
/// Enforces route matching, bearer auth + scope checks, and
/// `x-poracode-protocol-version` generation checks before dispatching to the
/// group handler. Returns `None` when `(method, path)` is not in [`V3_ROUTES`].
fn malformed_request() -> V3Response {
    V3Response::error(400, "invalid_request", "Request payload is invalid.")
}

pub fn dispatch_v3_api(request: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> Option<V3Response> {
    let (route, params) = match_route(request.method, request.path)?;

    let mut session: Option<AuthenticatedSession> = None;
    let mut bearer_token: Option<String> = None;

    match route.auth {
        AuthMode::Public | AuthMode::PairingToken | AuthMode::ForwardEnterToken => {}
        AuthMode::Bearer => {
            let scopes = if route.procedure_defined_scopes {
                &[][..]
            } else {
                route.scopes
            };
            match ctx.require_bearer(request, scopes) {
                Ok((tok, sess)) => {
                    bearer_token = Some(tok);
                    session = Some(sess);
                }
                Err(resp) => return Some(resp),
            }
        }
        AuthMode::BearerOrQuery => {
            if let Some(tok) = request.bearer_token() {
                let auth = match ctx.require_auth() {
                    Ok(a) => a,
                    Err(resp) => return Some(resp),
                };
                match auth.authenticate(&tok, route.scopes) {
                    Ok(sess) => {
                        bearer_token = Some(tok);
                        session = Some(sess);
                    }
                    Err(err) => return Some(V3Response::from_auth(err)),
                }
            }
        }
    }

    if route.requires_current_protocol
        && let Err(resp) = ctx.require_current_protocol(request)
    {
        return Some(resp);
    }

    // Recorded before the handler runs: a failed attempt is still an attempt.
    if let Some(kind) = crate::remote_audit::route_kind(route.id)
        && let Some(auth) = ctx.auth
    {
        let mut detail =
            json!({ "route": route.id, "method": route.method, "path": route.template });
        if route.procedure_defined_scopes
            && let Some(procedure) = request
                .json_body()
                .ok()
                .and_then(|body| body["procedure"].as_str().map(str::to_owned))
        {
            detail["procedure"] = json!(procedure);
        }
        auth.audit().record(
            kind,
            session.as_ref().map(|session| session.session_id.as_str()),
            detail,
        );
    }

    // A default the contract fills in replaces the body the handler reads.
    let mut checked = Vec::new();
    if request.method != "GET"
        && !request.body.is_empty()
        && !request_schema::CHECKED_BY_HANDLER.contains(&route.id)
    {
        let mut body = match request.json_body() {
            Ok(body) => body,
            // Uploads are not JSON; the other handlers report a bad body.
            Err(_) => Value::Null,
        };
        if !body.is_null() {
            match request_schema::check_route(route.id, &params, &mut body) {
                Ok(true) => checked = body.to_string().into_bytes(),
                Ok(false) => {}
                Err(request_schema::Malformed) => {
                    // Clients act on this answer, so it comes first.
                    let selection = (route.id == "thread-runtime-start")
                        .then(|| require_runtime_route(Some(&body), true).err());
                    return Some(selection.flatten().unwrap_or_else(malformed_request));
                }
            }
        }
    }
    let request = &V3Request {
        body: if checked.is_empty() {
            request.body
        } else {
            &checked
        },
        ..*request
    };

    let response = match route.group {
        RouteGroup::Session => session::handle(
            route.id,
            request,
            ctx,
            &params,
            bearer_token.as_deref(),
            session.as_ref(),
        ),
        RouteGroup::Threads => threads::handle(route.id, request, ctx, &params, session.as_ref()),
        RouteGroup::Workspace => {
            workspace::handle(route.id, request, ctx, &params, session.as_ref())
        }
        RouteGroup::DevicesEnv => {
            devices_env::handle(route.id, request, ctx, &params, session.as_ref())
        }
    };
    Some(public_errors::withhold_internal_detail(route.id, response))
}

#[cfg(test)]
mod tests;
