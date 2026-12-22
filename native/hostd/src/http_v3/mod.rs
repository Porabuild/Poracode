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

pub mod devices_env;
mod presentation;
pub mod session;
pub mod threads;
pub mod workspace;

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use serde_json::{Value, json};

use crate::auth::{AuthError, AuthStore, AuthenticatedSession, parse_bearer};
use crate::child_media::ChildMedia;
use crate::db::EmbeddedDb;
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
    pub file: Option<std::sync::Arc<std::fs::File>>,
    pub content_length: Option<usize>,
    pub cache_control: Option<Box<str>>,
    pub headers: Vec<(String, String)>,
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
    pub child_media: Option<&'a Mutex<ChildMedia>>,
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
        if let Some(native) = self.native_supervisor {
            if matches!(method, "startThread" | "sendThreadInput") {
                use crate::native_supervisor::sessions::ThreadCommandError;
                return native.dispatch_thread_command(method, &payload).map_err(
                    |error| match error {
                        ThreadCommandError::MissingSession(msg) => {
                            V3Response::error(422, "unknown_thread_session", &msg)
                        }
                        ThreadCommandError::LaunchFailed(msg) => {
                            V3Response::error(422, "thread_launch_failed", &msg)
                        }
                        ThreadCommandError::Other(msg) => map_supervisor_reply_error(&msg),
                    },
                );
            }
            if let Some(outcome) = native.try_dispatch(method, &payload) {
                return outcome.map_err(|msg| map_supervisor_reply_error(&msg));
            }
        }
        let bridge = self.require_supervisor()?;
        bridge
            .request(method, payload)
            .map_err(map_supervisor_error)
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

    /// Merge supplemental git summaries from desktop IPC cache and durable `GitStateCache`.
    pub(crate) fn supplemental_git_summaries(&self, thread_ids: &[&str]) -> Value {
        let mut merged = match self.durable.map(|d| d.git_summaries_for(thread_ids)) {
            Some(Value::Object(map)) => map,
            _ => serde_json::Map::new(),
        };
        if let Some(support) = self.service_support
            && let Some(Value::Object(map)) = support.git_summaries_for(thread_ids)
        {
            merged.extend(map);
        }
        Value::Object(merged)
    }

    pub(crate) fn ordered_git_summaries(&self, thread_ids: &[&str]) -> Value {
        let mut merged = match self.durable.map(|d| d.git_summaries_in_order(thread_ids)) {
            Some(Value::Object(map)) => map,
            _ => serde_json::Map::new(),
        };
        if let Some(support) = self.service_support
            && let Some(Value::Object(map)) = support.git_summaries_in_order(thread_ids)
        {
            merged.extend(map);
        }
        Value::Object(merged)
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
            && let Some(outcome) = native.try_dispatch(method, &payload)
        {
            return Some(outcome.map_err(|msg| map_supervisor_reply_error(&msg)));
        }
        self.supervisor_bridge.map(|bridge| {
            bridge
                .request(method, payload)
                .map_err(map_supervisor_error)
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

fn map_supervisor_reply_error(msg: &str) -> V3Response {
    if msg == FILE_SAVE_CONFLICT_MESSAGE {
        return V3Response::error(409, "file_save_conflict", msg);
    }
    for code in [
        "git_admission_queue_full",
        "git_admission_wait_timeout",
        "git_admission_cancelled",
        "host_resource_busy",
        "host_resource_policy_unavailable",
    ] {
        if let Some(rest) = msg.strip_prefix(code)
            && rest.starts_with(':')
        {
            return V3Response::error(503, code, msg);
        }
    }
    V3Response::error(502, "supervisor_bridge_error", msg)
}

fn map_supervisor_error(err: SupervisorBridgeError) -> V3Response {
    match err {
        SupervisorBridgeError::Reply(msg) => map_supervisor_reply_error(&msg),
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
    Some(response)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;
    use crate::auth::OPERATOR_SCOPES;
    use std::collections::HashSet;

    fn test_ctx<'a>(
        db: &'a EmbeddedDb,
        auth: &'a AuthStore,
        events: &'a EventBus,
    ) -> V3DispatchContext<'a> {
        V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Test Host",
            host_mode: "helper",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            forwards: None,
            environments: None,
            db: Some(db),
            auth: Some(auth),
            settings: None,
            events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            base_dir: None,
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
            child_media: None,
            uptime_ms: 100,
            requests_total: 1,
            ws_active: 0,
            helpers: None,
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: None,
        }
    }

    fn mint_token(auth: &AuthStore, scopes: &[&str]) -> String {
        let (pairing, _, _) = auth
            .mint_pairing_with_options(
                crate::auth::PairingOptions {
                    scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
                    label: Some("test".to_owned()),
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .expect("mint pairing");
        let exchanged = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange");
        exchanged["accessToken"]
            .as_str()
            .expect("access token")
            .to_owned()
    }

    #[test]
    fn untrusted_launch_overrides_are_rejected_at_each_launch_boundary() {
        for key in ["commandOverride", "argsOverride", "env", "extra"] {
            let launch = json!({(key): null, "threadId": "t"});
            assert!(has_untrusted_launch_overrides("startThread", &launch));
            assert!(has_untrusted_launch_overrides(
                "ensureThreadRunning",
                &launch
            ));
            assert!(has_untrusted_launch_overrides(
                "controlThreadExecution",
                &json!({"action":"start", "launch":launch}),
            ));
            assert!(!has_untrusted_launch_overrides("sendThreadInput", &launch));
        }
        assert!(!has_untrusted_launch_overrides(
            "startThread",
            &json!({"threadId":"t","config":{"env":{"SAFE":"value"}}}),
        ));
    }

    #[test]
    fn raw_attachment_upload_returns_readable_thread_paths() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let events = EventBus::new();
        let images = Mutex::new(LocalImages::default());
        let mut ctx = test_ctx(&db, &auth, &events);
        ctx.local_images = Some(&images);
        ctx.base_dir = Some(dir.path());
        let token = mint_token(&auth, &OPERATOR_SCOPES);
        let headers = [
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                "content-type".to_owned(),
                "application/octet-stream".to_owned(),
            ),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];
        let upload = |body: &[u8]| {
            dispatch_v3_api(
                &V3Request {
                    method: "POST",
                    path: "/api/files/attachment",
                    query: &[
                        ("threadId".to_owned(), "thread-1".to_owned()),
                        ("name".to_owned(), "clipboard.png".to_owned()),
                    ],
                    headers: &headers,
                    body,
                },
                &ctx,
            )
            .expect("attachment route")
        };
        let thread = dir.path().join("attachments").join("thread-1");
        for (name, bytes) in [
            ("clipboard.png", b"\x89PNG\r\n\x1a\n\0"),
            ("clipboard (2).png", b"\x89PNG\r\n\x1a\n\xff"),
        ] {
            let response = upload(bytes);
            assert_eq!(response.status, 200, "{:?}", response.error_message());
            let result: Value = serde_json::from_slice(&response.body).expect("json");
            let path = result["path"].as_str().expect("path");
            assert_eq!(
                Path::new(path).canonicalize().unwrap(),
                thread.join(name).canonicalize().unwrap()
            );
            let preview = dispatch_v3_api(
                &V3Request {
                    method: "GET",
                    path: "/api/files/image",
                    query: &[("path".to_owned(), path.to_owned())],
                    headers: &headers,
                    body: &[],
                },
                &ctx,
            )
            .expect("image route");
            assert_eq!(preview.status, 200);
            assert_eq!(preview.body, bytes);
        }
        assert_eq!(upload(&vec![0; 20 * 1024 * 1024 + 1]).status, 413);
    }

    #[test]
    fn chunked_attachment_upload_advertises_host_limits_and_acknowledges_cancel() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let events = EventBus::new();
        let uploads = Mutex::new(Uploads::default());
        let mut ctx = test_ctx(&db, &auth, &events);
        ctx.base_dir = Some(dir.path());
        let capability = |ctx: &V3DispatchContext<'_>| {
            session::build_environment_descriptor(ctx)["capabilities"]["chunkedAttachmentUpload"]
                .take()
        };
        assert!(capability(&ctx).is_null());
        ctx.uploads = Some(&uploads);
        assert_eq!(
            capability(&ctx),
            json!({
                "versions": [1, 2], "chunkBytes": 4194304, "maxBytes": 2147483648_u64, "maxParallelChunks": 4
            })
        );
        let token = mint_token(&auth, &OPERATOR_SCOPES);
        let post = |path: &str, body: &[u8]| {
            let response = dispatch_v3_api(
                &V3Request {
                    method: "POST",
                    path,
                    query: &[],
                    headers: &[
                        ("authorization".to_owned(), format!("Bearer {token}")),
                        (
                            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                            crate::REMOTE_PROTOCOL_VERSION.to_string(),
                        ),
                    ],
                    body,
                },
                &ctx,
            )
            .expect("upload route");
            assert_eq!(response.status, 200);
            serde_json::from_slice::<Value>(&response.body).expect("json")
        };
        let created = post(
            "/api/files/attachment-uploads",
            br#"{"threadId":"t","name":"video.mp4","size":25000000,"chunkBytes":1}"#,
        );
        assert_eq!(created["chunkBytes"], capability(&ctx)["chunkBytes"]);
        let id = created["uploadId"].as_str().expect("upload id");
        assert_eq!(
            post(&format!("/api/files/attachment-uploads/{id}/cancel"), &[]),
            json!({"ok":true})
        );
    }

    #[test]
    fn paired_worktree_preparation_accepts_only_registered_secondary_checkouts() {
        use std::sync::Arc;
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let checkout = dir.path().join("checkout");
        std::fs::create_dir(&repo).unwrap();
        for args in [
            vec!["init", "-b", "main"],
            vec![
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgSign=false",
                "commit",
                "--allow-empty",
                "-m",
                "fixture",
            ],
            vec!["worktree", "add", "-b", "test", checkout.to_str().unwrap()],
        ] {
            let result = std::process::Command::new("git")
                .current_dir(&repo)
                .args(args)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
        }
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let events = Arc::new(EventBus::new());
        let supervisor = crate::native_supervisor::NativeSupervisor::new_direct(
            dir.path().join("home"),
            db.clone(),
            events.clone(),
            Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(db.clone())),
            Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
        );
        let mut ctx = test_ctx(&db, &auth, &events);
        ctx.native_supervisor = Some(&supervisor);
        let kind = if cfg!(windows) { "windows" } else { "posix" };
        db.upsert_project(
            &json!({
                "id":"p","name":"Repo","location":{"kind":kind,"path":repo},
                "createdAt":"2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .unwrap();
        let token = mint_token(&auth, &OPERATOR_SCOPES);
        let prepare = |path: &std::path::Path, command_id: &str| {
            dispatch_v3_api(
                &V3Request {
                    method: "POST",
                    path: "/api/threads/work/command",
                    query: &[],
                    headers: &[
                        ("authorization".to_owned(), format!("Bearer {token}")),
                        (
                            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                            crate::REMOTE_PROTOCOL_VERSION.to_string(),
                        ),
                        (REMOTE_COMMAND_ID_HEADER.to_owned(), command_id.to_owned()),
                    ],
                    body: &serde_json::to_vec(
                        &json!({"kind":"prepare-worktree","projectId":"p","worktreePath":path}),
                    )
                    .unwrap(),
                },
                &ctx,
            )
            .unwrap()
            .status
        };
        assert_eq!(prepare(&repo, "main"), 400);
        assert_eq!(prepare(dir.path(), "outside"), 400);
        assert_eq!(prepare(&checkout, "linked"), 200);
        assert_eq!(prepare(&checkout, "linked"), 200);
        assert_eq!(prepare(&repo, "linked"), 409);
        #[cfg(unix)]
        {
            let aliases = tempfile::tempdir().unwrap();
            let alias = aliases.path().join("via-link");
            std::os::unix::fs::symlink(dir.path(), &alias).unwrap();
            assert_eq!(prepare(&alias.join("repo"), "alias-main"), 400);
            assert_eq!(prepare(&alias, "alias-outside"), 400);
            assert_eq!(prepare(&alias.join("checkout"), "alias-linked"), 200);
        }
    }

    #[test]
    fn runtime_routes_admit_only_explicit_launches_and_reopen_the_saved_owner() {
        let dir = tempfile::tempdir().unwrap();
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap();
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let events = EventBus::new();
        let ctx = test_ctx(&db, &auth, &events);
        let token = mint_token(&auth, &OPERATOR_SCOPES);
        let post = |path: &str, body: Value| {
            let request = V3Request {
                method: "POST",
                path,
                query: &[],
                headers: &[
                    ("authorization".to_owned(), format!("Bearer {token}")),
                    (
                        REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                        crate::REMOTE_PROTOCOL_VERSION.to_string(),
                    ),
                ],
                body: &serde_json::to_vec(&body).unwrap(),
            };
            let response = dispatch_v3_api(&request, &ctx).unwrap();
            (
                response.status,
                serde_json::from_slice::<Value>(&response.body).unwrap(),
            )
        };
        let loc = json!({"kind":"posix","path":dir.path()});
        db.upsert_project(
            &json!({"id":"p","name":"Repo","location":loc,"createdAt":"2026-01-01"}),
            0,
            &events,
        )
        .unwrap();
        db.execute_op("upsert_thread",&json!({"thread":{"id":"t","projectId":"p","title":"Draft","agentKind":"test","config":{"model":"m","runtimeVariant":"one"},"status":"inactive","attention":"none","presentationMode":"gui","createdAt":"2026-01-01","updatedAt":"2026-01-01"},"sortOrder":1})).unwrap();
        let request = json!({"threadId":"t","agentKind":"test","config":{"runtimeVariant":"one","model":"m"},"projectLocation":loc,"projectId":"p","prompt":""});
        for (plain, versioned, op) in [
            (
                "/api/threads/start",
                "/api/v1/thread-runtime/start",
                "start",
            ),
            (
                "/api/threads/t/command",
                "/api/v1/thread-runtime/t/command",
                "command",
            ),
            (
                "/api/git/call",
                "/api/v1/thread-runtime/procedure",
                "startThread",
            ),
            (
                "/api/git/call",
                "/api/v1/thread-runtime/procedure",
                "ensureThreadRunning",
            ),
        ] {
            let wrap = |mut payload: Value| match op {
                "start" => payload,
                "command" => {
                    payload["kind"] = json!("start");
                    payload
                }
                _ => json!({"procedure":op,"payload":payload}),
            };
            for config in [
                json!({"runtimeVariant":"one"}),
                json!({"crew":{"version":2}}),
                json!({"crew":{"version":3}}),
            ] {
                let mut explicit = request.clone();
                explicit["config"] = config;
                let (status, error) = post(plain, wrap(explicit));
                assert_eq!(status, 400, "{op}: {error}");
                assert_eq!(
                    error["error"]["code"],
                    "thread_runtime_selection_unsupported"
                );
            }
            for config in [
                json!({}),
                json!({"crew":{"version":1}}),
                json!({"crew":{"version":4}}),
            ] {
                let mut legacy = request.clone();
                legacy["config"] = config;
                let (status, error) = post(versioned, wrap(legacy));
                assert_eq!(status, 400, "{op}: {error}");
                assert_eq!(
                    error["error"]["code"],
                    "thread_runtime_selection_unsupported"
                );
            }
            if matches!(op, "start" | "ensureThreadRunning") {
                let mut other_session = request.clone();
                other_session["ensureRunning"] = json!(true);
                other_session["sessionRef"] = json!({"providerSessionId":"not-owned"});
                let (status, error) = post(versioned, wrap(other_session));
                assert_eq!(status, 409, "{error}");
                assert_eq!(error["error"]["code"], "unsupported_runtime_selection");
                for (agent, variant) in [("test", "other"), ("another", "one")] {
                    let mut reopen = request.clone();
                    reopen["ensureRunning"] = json!(true);
                    reopen["config"]["runtimeVariant"] = json!(variant);
                    reopen["agentKind"] = json!(agent);
                    let (status, error) = post(versioned, wrap(reopen));
                    assert_eq!(status, 409, "{op}: {error}");
                    assert_eq!(error["error"]["code"], "unsupported_runtime_selection");
                }
            }
            let mut matched = request.clone();
            if op == "start" {
                matched["ensureRunning"] = json!(true);
            }
            let (status, error) = post(versioned, wrap(matched));
            if op == "command" {
                // Combined start has already persisted the thread before it dispatches.
                assert_eq!(status, 409, "{error}");
                assert_eq!(error["error"]["code"], "command_outcome_uncertain");
                let saved = db.execute_op("read_thread", &json!({"id":"t"})).unwrap();
                assert_eq!(saved["config"]["runtimeVariant"], "one");
            } else {
                assert_eq!(
                    status, 503,
                    "admitted {op} must reach unattached supervisor: {error}"
                );
            }
        }
        for (path, other) in [
            ("/api/v1/thread-runtime/t/command", json!({"kind":"delete"})),
            (
                "/api/v1/thread-runtime/procedure",
                json!({"procedure":"getProviderUsage","payload":request}),
            ),
        ] {
            let (_, error) = post(path, other);
            assert_eq!(
                error["error"]["code"],
                "thread_runtime_selection_unsupported"
            );
        }
        assert!(db.thread_exists("t"));
    }

    #[test]
    fn paired_thread_receipts_distinguish_refused_input_from_uncertain_delivery() {
        use std::sync::Arc;

        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let events = Arc::new(EventBus::new());
        let supervisor = crate::native_supervisor::NativeSupervisor::new_direct(
            dir.path().join("home"),
            db.clone(),
            events.clone(),
            Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(db.clone())),
            Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
        );
        let token = mint_token(&auth, &OPERATOR_SCOPES);
        let post = |path: &str, body: Value, id: &str, attached: bool| {
            let mut ctx = test_ctx(&db, &auth, &events);
            ctx.native_supervisor = attached.then_some(&supervisor);
            let request = V3Request {
                method: "POST",
                path,
                query: &[],
                headers: &[
                    ("authorization".to_owned(), format!("Bearer {token}")),
                    (
                        REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                        crate::REMOTE_PROTOCOL_VERSION.to_string(),
                    ),
                    (REMOTE_COMMAND_ID_HEADER.to_owned(), id.to_owned()),
                ],
                body: &serde_json::to_vec(&body).unwrap(),
            };
            let response = dispatch_v3_api(&request, &ctx).unwrap();
            (
                response.status,
                serde_json::from_slice::<Value>(&response.body).unwrap(),
            )
        };
        let location = json!({"kind":"posix","path":dir.path()});
        db.upsert_project(
            &json!({
                "id":"p","name":"Repo","location":location,"createdAt":"2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .unwrap();
        let create = json!({"kind":"create","projectId":"p","title":"Draft",
            "agentKind":"missing-provider","config":{"model":"default"},"presentationMode":"gui"});
        let (status, created) = post("/api/threads/unloaded/command", create, "draft", true);
        assert_eq!(status, 200, "{created}");
        let launch = json!({"threadId":"unloaded","projectLocation":location,
            "agentKind":"missing-provider","config":{"model":"default"},"presentationMode":"gui","prompt":"hello"});
        let (status, error) = post("/api/threads/start", launch.clone(), "launch", true);
        assert_eq!(status, 422, "{error}");
        assert_eq!(error["error"]["code"], "thread_launch_failed");
        let (_, replay) = post("/api/threads/start", launch, "launch", true);
        assert_eq!(replay["error"]["code"], "command_failed");

        let path = "/api/threads/unloaded/send";
        let body = json!({"prompt":"hello","config":{}});
        let (status, error) = post(path, body.clone(), "send-1", true);
        assert_eq!(status, 422);
        assert_eq!(error["error"]["code"], "unknown_thread_session");
        assert_eq!(
            error["error"]["message"],
            "Unknown thread session: unloaded"
        );
        let (status, replay) = post(path, body.clone(), "send-1", true);
        assert_eq!(status, 409);
        assert_eq!(replay["error"]["code"], "command_failed");
        let (_, conflict) = post(path, json!({"prompt":"other","config":{}}), "send-1", true);
        assert_eq!(conflict["error"]["code"], "command_id_conflict");

        assert!(post(path, body.clone(), "send-2", false).0 >= 500);
        let (_, unknown) = post(path, body.clone(), "send-2", true);
        assert_eq!(unknown["error"]["code"], "command_outcome_uncertain");

        // A pre-upgrade send could have completed with a null supervisor reply.
        db.execute_op(
            "complete_remote_command",
            &json!({"commandId":"send-2","response":null}),
        )
        .unwrap();
        assert_eq!(post(path, body, "send-2", true), (200, json!({"ok":true})));
    }

    #[test]
    fn project_commands_bind_receipts_and_never_announce_an_unreadable_catalog() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        let db = EmbeddedDb::open(&path).unwrap();
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let events = EventBus::new();
        let ctx = test_ctx(&db, &auth, &events);
        for id in ["p", "other"] {
            db.upsert_project(
                &json!({"id":id,"name":id,"location":{"kind":"posix","path":dir.path()},
                    "createdAt":"2026-01-01T00:00:00.000Z"}),
                0,
                &events,
            )
            .unwrap();
        }
        let scopes = ["session:read", "session:operate", "projects:manage"];
        let (first, second) = (mint_token(&auth, &scopes), mint_token(&auth, &scopes));
        let (_, published) = events.subscribe();
        let post = |token: &str, id: &str, model: &str| {
            let request = V3Request {
                method: "POST",
                path: "/api/projects/command",
                query: &[],
                headers: &[
                    ("authorization".to_owned(), format!("Bearer {token}")),
                    (
                        REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                        crate::REMOTE_PROTOCOL_VERSION.to_string(),
                    ),
                    (REMOTE_COMMAND_ID_HEADER.to_owned(), id.to_owned()),
                ],
                body: &serde_json::to_vec(&json!({"kind":"set-draft-config","projectId":"p",
                    "lastDraftConfig":{"agentKind":"sample","config":{"model":model}}}))
                .unwrap(),
            };
            let response = dispatch_v3_api(&request, &ctx).unwrap();
            (
                response.status,
                serde_json::from_slice::<Value>(&response.body).unwrap(),
            )
        };
        let announced = || {
            published
                .try_iter()
                .filter(|(_, text)| text.contains("remote-projects-changed"))
                .count()
        };
        let applied = post(&first, "c1", "a");
        assert_eq!(applied.0, 200, "{}", applied.1);
        assert_eq!(announced(), 1);
        assert_eq!(post(&first, "c1", "a"), applied);
        assert_eq!(
            post(&first, "c1", "b").1["error"]["code"],
            "command_id_conflict"
        );
        assert_eq!(
            post(&second, "c1", "a").1["error"]["code"],
            "command_id_conflict"
        );

        rusqlite::Connection::open(&path)
            .unwrap()
            .execute("UPDATE projects SET name=X'ff' WHERE id='other'", [])
            .unwrap();
        assert_eq!(post(&first, "c2", "b").0, 500);
        assert_eq!(announced(), 0);
        assert_eq!(
            post(&first, "c2", "b").1["error"]["code"],
            "command_outcome_uncertain"
        );
    }

    #[test]
    fn forwarding_requires_authorization_and_a_configured_registry() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let events = EventBus::new();
        let ctx = test_ctx(&db, &auth, &events);
        let body = br#"{"targetPort":3000}"#;
        let request = V3Request {
            method: "POST",
            path: "/api/ports/forward",
            query: &[],
            headers: &[],
            body,
        };
        assert_eq!(dispatch_v3_api(&request, &ctx).expect("route").status, 401);
        let token = mint_token(&auth, &["ports:forward"]);
        let headers = vec![
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];
        let request = V3Request {
            headers: &headers,
            ..request
        };
        assert_eq!(dispatch_v3_api(&request, &ctx).expect("route").status, 503);
        let enter = V3Request {
            method: "GET",
            path: "/forward/01234567-89ab-4cde-8f01-23456789abcd/enter",
            query: &[],
            headers: &[],
            body: &[],
        };
        assert_eq!(dispatch_v3_api(&enter, &ctx).expect("route").status, 503);
        let query = vec![("fwt".to_owned(), "invalid".to_owned())];
        let enter = V3Request {
            query: &query,
            ..enter
        };
        assert_eq!(dispatch_v3_api(&enter, &ctx).expect("route").status, 503);
    }

    #[test]
    fn browser_forward_capability_and_entry_availability_follow_registry_and_ingress() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
        let auth = std::sync::Arc::new(AuthStore::open(&dir.path().join("auth.json")));
        let events = EventBus::new();
        let forwards = crate::forward_registry::ForwardRegistry::new(
            std::sync::Arc::clone(&auth),
            std::net::SocketAddr::from(([127, 0, 0, 1], 8080)),
        )
        .expect("registry");
        let mut ctx = test_ctx(&db, &auth, &events);
        assert!(
            session::build_environment_descriptor(&ctx)["capabilities"]
                .get("browserForward")
                .is_none()
        );
        ctx.forwards = Some(&forwards);
        assert_eq!(
            session::build_environment_descriptor(&ctx)["capabilities"]["browserForward"]["versions"],
            json!([1])
        );
        let request = V3Request {
            method: "GET",
            path: "/forward/01234567-89ab-4cde-8f01-23456789abcd/enter",
            query: &[],
            headers: &[],
            body: &[],
        };
        assert_eq!(dispatch_v3_api(&request, &ctx).expect("route").status, 503);
        forwards
            .set_direct_origin(Some(crate::relay_client::RelayForwardOrigin {
                base_url: "https://apps.example.test".to_owned(),
                owner_id: "a".repeat(24),
            }))
            .expect("origin");
        assert_eq!(dispatch_v3_api(&request, &ctx).expect("route").status, 400);
        let headers = vec![("x-poracode-relay-request".to_owned(), "1".to_owned())];
        let relay_request = V3Request {
            headers: &headers,
            ..request
        };
        assert_eq!(
            dispatch_v3_api(&relay_request, &ctx).expect("route").status,
            503
        );
    }

    #[test]
    fn route_manifest_matches_remote_contract() {
        let contract = generated_contract();
        let routes = contract["routes"].as_array().expect("routes");
        assert_eq!(V3_ROUTES.len(), routes.len());
        let mut ids = HashSet::new();
        for route in V3_ROUTES {
            assert!(ids.insert(route.id), "duplicate route id: {}", route.id);
            let expected = routes
                .iter()
                .find(|r| r["id"] == route.id)
                .expect("route in remote contract");
            let auth = match route.auth {
                AuthMode::Public => "public",
                AuthMode::Bearer => "bearer",
                AuthMode::BearerOrQuery => "bearer-or-query",
                AuthMode::PairingToken => "pairing-token",
                AuthMode::ForwardEnterToken => "forward-enter-token",
            };
            assert_eq!(expected["method"], route.method, "{}", route.id);
            assert_eq!(expected["path"], route.template, "{}", route.id);
            assert_eq!(expected["auth"], auth, "{}", route.id);
            assert_eq!(expected["scopes"], json!(route.scopes), "{}", route.id);
            assert_eq!(
                expected["scopeResolution"] == "procedure-defined",
                route.procedure_defined_scopes,
                "{}",
                route.id
            );
        }
    }

    fn generated_contract() -> Value {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../protocol/remote/v3/generated/ir.json");
        serde_json::from_slice(&std::fs::read(path).expect("remote v3 contract"))
            .expect("valid contract")
    }

    #[test]
    fn native_supervisor_owns_every_remote_procedure() {
        use std::sync::Arc;
        let tmp = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("fixture db"));
        let supervisor = crate::native_supervisor::NativeSupervisor::new_direct(
            tmp.path().join("home"),
            Arc::clone(&db),
            Arc::new(EventBus::new()),
            Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(db)),
            Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
        );
        for procedure in generated_contract()["procedures"]
            .as_array()
            .expect("procedures")
        {
            let name = procedure["name"].as_str().expect("procedure name");
            assert!(
                supervisor.handles_method(name),
                "no native handler for {name}"
            );
        }
    }

    #[test]
    fn literal_routes_win_over_parameterized_routes() {
        let (m1, _) = match_route("POST", "/api/threads/start").expect("threads/start");
        assert_eq!(m1.id, "thread-start-existing");

        let (m2, p2) = match_route("POST", "/api/threads/t1/command").expect("threads/t1/command");
        assert_eq!(m2.id, "thread-command");
        assert_eq!(p2.get("threadId").map(String::as_str), Some("t1"));

        let (m3, _) = match_route("GET", "/api/schedules/runs").expect("schedules/runs");
        assert_eq!(m3.id, "schedule-runs-read");

        let (m4, _) = match_route("POST", "/api/devices/duo").expect("devices/duo");
        assert_eq!(m4.id, "device-create-duo");
    }

    #[test]
    fn enforces_scopes_and_protocol_version_mismatch_across_groups() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
        let auth = AuthStore::open(&tmp.path().join("auth.json"));
        let events = EventBus::new();
        let ctx = test_ctx(&db, &auth, &events);

        let read_only_token = mint_token(&auth, &["session:read"]);
        let full_token = mint_token(&auth, &OPERATOR_SCOPES);

        // 1. Missing bearer -> 401
        let r1 = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/settings",
                query: &[],
                headers: &[],
                body: &[],
            },
            &ctx,
        )
        .expect("matched");
        assert_eq!(r1.status, 401);

        // 2. Missing scope -> 403
        let r2 = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/settings",
                query: &[],
                headers: &[
                    (
                        "authorization".to_owned(),
                        format!("Bearer {read_only_token}"),
                    ),
                    (
                        REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                        crate::REMOTE_PROTOCOL_VERSION.to_string(),
                    ),
                ],
                body: br#"{"themeMode":"dark"}"#,
            },
            &ctx,
        )
        .expect("matched");
        assert_eq!(r2.status, 403);

        // 3. Stale or missing protocol version on writer route -> 409 protocol_version_mismatch
        for (method, path, body) in [
            (
                "POST",
                "/api/settings",
                br#"{"themeMode":"dark"}"#.as_slice(),
            ),
            (
                "POST",
                "/api/threads/t1/send",
                br#"{"prompt":"hi"}"#.as_slice(),
            ),
            (
                "POST",
                "/api/schedules/command",
                br#"{"kind":"run-now","id":"s1"}"#.as_slice(),
            ),
            ("POST", "/api/devices/duo", b"".as_slice()),
        ] {
            let r = dispatch_v3_api(
                &V3Request {
                    method,
                    path,
                    query: &[],
                    headers: &[
                        ("authorization".to_owned(), format!("Bearer {full_token}")),
                        (REMOTE_PROTOCOL_VERSION_HEADER.to_owned(), "12".to_owned()),
                    ],
                    body,
                },
                &ctx,
            )
            .expect("matched");
            assert_eq!(r.status, 409, "expected 409 for {method} {path}");
            let body_val: Value = serde_json::from_slice(&r.body).expect("json");
            assert_eq!(body_val["error"]["code"], "protocol_version_mismatch");
        }
    }

    #[test]
    fn error_message_extracts_nested_and_top_level_messages() {
        let nested = V3Response::error(500, "worktree_remove_failed", "Expected branch X, got Y");
        assert_eq!(
            nested.error_message().as_deref(),
            Some("Expected branch X, got Y")
        );

        let top_level = V3Response::json(400, json!({ "message": "Top-level detail" }));
        assert_eq!(
            top_level.error_message().as_deref(),
            Some("Top-level detail")
        );

        let missing = V3Response::json(500, json!({ "ok": false }));
        assert_eq!(missing.error_message(), None);
    }
}
