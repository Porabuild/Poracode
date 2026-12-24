//! Remote-v3 session, ops, profile, settings, and memory route handlers.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde_json::{Map, Value, json};

use crate::app_controls::{
    contains_mcp_redaction, redact_mcp_server, restore_redacted_mcp_transport,
};
use crate::auth::{AuthenticatedSession, OPERATOR_SCOPES};
use crate::db::{EmbeddedDb, ProjectMcpEditError, ProjectNotesSave};
use crate::host_memory::MemorySettings;
use crate::managed_upload::{MAX_CHUNK_BYTES, MAX_PARALLEL_CHUNKS, MAX_UPLOAD_BYTES};
use poracode_hostdb_writer::writer::now_iso;

use super::{
    REMOTE_BOUNDED_READS_DECLARATION, V3DispatchContext, V3Request, V3Response, stable_updated_at,
};

/// Dispatch one route in the `Session` group.
pub fn handle(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    bearer_token: Option<&str>,
    _session: Option<&AuthenticatedSession>,
) -> V3Response {
    match route_id {
        "healthz" => V3Response::json(200, json!({ "ok": true })),
        "metrics" => handle_metrics(ctx),
        "environment" | "environment-legacy" => handle_environment(ctx),
        "forward-enter" => handle_forward_enter(req, ctx, params),
        "token-exchange" => handle_token_exchange(req, ctx),
        "websocket-ticket" => handle_websocket_ticket(ctx, bearer_token),
        "conversation-search" => handle_conversation_search(req, ctx),
        "shell-snapshot" => handle_shell_snapshot(req, ctx),
        "agent-statuses" => handle_agent_statuses(req, ctx),
        "agent-slash-commands" => handle_agent_slash_commands(ctx, params),
        "host-update" => handle_host_update_read(ctx),
        "host-update-check" => handle_host_update_check(ctx),
        "host-update-install" => handle_host_update_install(ctx),
        "host-describe" => handle_host_describe(ctx),
        "provider-usage" => handle_provider_usage(ctx),
        "project-notes-read" => handle_project_notes_read(ctx, params),
        "project-notes-write" => handle_project_notes_write(req, ctx, params),
        "project-list" => handle_project_list(req, ctx),
        "catalog-membership" => handle_catalog_membership(req, ctx),
        "profile-devices" => handle_profile_devices(ctx),
        "profile-core-stats" => handle_profile_stats(req, ctx, "read_profile_core_stats"),
        "profile-token-stats" => handle_profile_stats(req, ctx, "read_profile_token_stats"),
        "profile-identity" => handle_profile_identity(req, ctx),
        "settings-read" => handle_settings_read(ctx),
        "settings-write" => handle_settings_write(req, ctx),
        "mcp-settings-read" => handle_mcp_settings_read(ctx),
        "mcp-settings-command" => handle_mcp_settings_command(req, ctx),
        "mcp-settings-operation" => handle_mcp_settings_operation(req, ctx),
        "agent-profiles-read" => super::agent_profiles::read(ctx),
        "agent-profiles-command" => super::agent_profiles::command(req, ctx),
        "memory-catalog" => handle_memory_catalog(req, ctx),
        "memory-sync" => handle_memory_sync(req, ctx),
        _ => V3Response::error(404, "not_found", "Remote endpoint not found."),
    }
}

fn current_process_rss_bytes() -> u64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(statm) = std::fs::read_to_string("/proc/self/statm")
            && let Some(pages) = statm
                .split_whitespace()
                .nth(1)
                .and_then(|s| s.parse::<u64>().ok())
        {
            return pages.saturating_mul(4096);
        }
        0
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let mut usage = std::mem::MaybeUninit::<libc::rusage>::zeroed();
        // SAFETY: `getrusage(RUSAGE_SELF, ...)` writes to the valid `MaybeUninit<libc::rusage>` pointer.
        if unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) } == 0 {
            // SAFETY: initialized on success return.
            let usage = unsafe { usage.assume_init() };
            #[cfg(target_os = "macos")]
            {
                return u64::try_from(usage.ru_maxrss).unwrap_or(0);
            }
            #[cfg(not(target_os = "macos"))]
            {
                return u64::try_from(usage.ru_maxrss)
                    .unwrap_or(0)
                    .saturating_mul(1024);
            }
        }
        0
    }
    #[cfg(not(unix))]
    {
        0
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_metrics_payload(
    uptime_ms: u64,
    owner_generation: &str,
    requests_total: u64,
    helpers: &Value,
    schema_version: Option<i64>,
    ws_active: u64,
    events: &crate::events::EventBus,
    admission: Option<Value>,
) -> Value {
    let mut body = json!({
        "ok": true,
        "uptimeMs": uptime_ms,
        "ownerGeneration": owner_generation,
        "requestsTotal": requests_total,
        "helpers": helpers,
        "schemaVersion": schema_version,
        "dbSchemaVersion": schema_version,
        "activeWebSocketConnections": ws_active,
        "websocketConnections": ws_active,
        "wsConnections": ws_active,
        "process": {
            "uptimeSeconds": uptime_ms / 1000,
            "rssBytes": current_process_rss_bytes(),
            "heapUsedBytes": 0,
        },
        "remote": {
            "activeWebSocketClients": ws_active,
            "eventBufferEntries": events.retained(),
            "lastEventSeq": events.current_seq(),
        },
    });
    if let Some(adm) = admission
        && let Some(obj) = body.as_object_mut()
    {
        obj.insert("hostResourceAdmission".to_owned(), adm);
    }
    body
}

fn handle_metrics(ctx: &V3DispatchContext<'_>) -> V3Response {
    if !ctx.direct_loopback_peer {
        return V3Response::error(
            403,
            "metrics_loopback_only",
            "Metrics are available only to loopback clients.",
        );
    }
    let schema_version = ctx.db.map(|db| db.schema_version());
    let helpers = ctx.helpers.cloned().unwrap_or(Value::Null);
    let admission = ctx
        .native_supervisor
        .and_then(|native| native.try_dispatch("getResourceAdmissionStatus", &json!({})))
        .and_then(Result::ok);
    let body = build_metrics_payload(
        ctx.uptime_ms,
        ctx.owner_generation,
        ctx.requests_total,
        &helpers,
        schema_version,
        ctx.ws_active,
        ctx.events,
        admission,
    );
    V3Response::json(200, body)
}

pub(crate) fn build_environment_descriptor(ctx: &V3DispatchContext<'_>) -> Value {
    let schema_version = ctx.db.map_or(0, |db| db.schema_version());
    let mut capabilities = Map::new();
    capabilities.insert("boundedReads".to_owned(), json!({ "versions": [1] }));
    capabilities.insert(
        "threadConversationReads".to_owned(),
        json!({ "versions": [1] }),
    );
    capabilities.insert("conversationSearch".to_owned(), json!({ "versions": [1] }));
    capabilities.insert("historyDetails".to_owned(), json!({ "versions": [1] }));
    capabilities.insert("threadHistoryResume".to_owned(), json!({ "versions": [1] }));
    capabilities.insert(
        "conversationSnapshots".to_owned(),
        json!({ "versions": [1] }),
    );
    capabilities.insert("threadForks".to_owned(), json!({ "versions": [1] }));
    if ctx.db.is_some() && ctx.native_supervisor.is_some() {
        capabilities.insert("crossHostReadRelay".to_owned(), json!({"versions":[1]}));
        if ctx.native_requests.is_some() {
            capabilities.insert("crossHostThreadReads".to_owned(), json!({"versions":[1]}));
        }
    }
    if ctx.supervisor_bridge.is_none() && crate::device_workspace::live_preview_available() {
        capabilities.insert(
            "deviceWorkspace".to_owned(),
            json!({ "versions": [1], "livePreview": { "versions": [1], "modes": ["h264"] } }),
        );
    } else {
        capabilities.insert("deviceWorkspace".to_owned(), json!({ "versions": [1] }));
    }
    capabilities.insert("sessionImport".to_owned(), json!({ "versions": [1] }));
    capabilities.insert("memoryCatalog".to_owned(), json!({ "versions": [1] }));
    if ctx.forwards.is_some() {
        capabilities.insert("browserForward".to_owned(), json!({ "versions": [1] }));
    }
    capabilities.insert(
        "threadTransfer".to_owned(),
        json!({ "versions": [1], "carriesCrew": true }),
    );
    capabilities.insert(
        "terminalCursorSync".to_owned(),
        json!({ "versions": [1, 2] }),
    );
    capabilities.insert("terminalInput".to_owned(), json!({ "versions": [1] }));
    if ctx.base_dir.is_some() && ctx.uploads.is_some() {
        capabilities.insert(
            "chunkedAttachmentUpload".to_owned(),
            json!({
                "versions": [1, 2],
                "maxBytes": MAX_UPLOAD_BYTES,
                "chunkBytes": MAX_CHUNK_BYTES,
                "maxParallelChunks": MAX_PARALLEL_CHUNKS,
            }),
        );
    }
    capabilities.insert("catalogMutations".to_owned(), json!({ "versions": [1] }));
    capabilities.insert("flatThreadReorder".to_owned(), json!({ "versions": [1] }));
    capabilities.insert(
        "boundedCatalogChanges".to_owned(),
        json!({ "versions": [1] }),
    );
    capabilities.insert(
        "threadLaunchMetadata".to_owned(),
        json!({ "versions": [1] }),
    );
    capabilities.insert(
        "threadRuntimeSelection".to_owned(),
        json!({ "versions": [1] }),
    );
    capabilities.insert(
        "projectCommandResults".to_owned(),
        json!({ "versions": [1] }),
    );
    capabilities.insert("bulkThreadRemoval".to_owned(), json!({ "versions": [1] }));
    if ctx.db.is_some() {
        capabilities.insert(
            "runtimeHistoryNotices".to_owned(),
            json!({ "versions": [1] }),
        );
        capabilities.insert("pushRouting".to_owned(), json!({ "versions": [1] }));
    }
    if ctx.has_supervisor() {
        capabilities.insert("experiments".to_owned(), json!({ "versions": [1] }));
    }
    if ctx.environments.is_some_and(|runtime| runtime.configured())
        || ctx.supervisor_bridge.is_some()
    {
        capabilities.insert("environments".to_owned(), json!({ "versions": [1] }));
    }
    json!({
        "protocolVersion": crate::REMOTE_PROTOCOL_VERSION,
        "toolPresentation": &*super::presentation::CATALOG,
        "kind": crate::HELPER_NAME,
        "runtime": crate::HELPER_NAME,
        "hostMode": ctx.host_mode,
        "desktopId": ctx.desktop_id,
        "label": ctx.host_label,
        "appVersion": ctx.app_version,
        "helperVersion": crate::HELPER_VERSION,
        "platform": crate::platform_name(),
        "arch": crate::arch_name(),
        "auth": {
            "policy": "remote-reachable",
            "bootstrapMethods": ["one-time-token"],
            "sessionMethods": ["bearer-access-token"],
            "scopes": OPERATOR_SCOPES,
        },
        "endpoints": {
            "httpBaseUrl": ctx.http_base_url,
            "wsBaseUrl": ctx.ws_base_url,
        },
        "capabilities": Value::Object(capabilities),
        "hostdCapabilities": crate::CAPABILITIES,
        "eventEpoch": ctx.events.remote_epoch(),
        "eventSeq": ctx.events.remote_seq(),
        "schemaVersion": schema_version,
    })
}

fn handle_environment(ctx: &V3DispatchContext<'_>) -> V3Response {
    V3Response::json(200, build_environment_descriptor(ctx))
}

fn handle_forward_enter(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let Some(forwards) = ctx
        .forwards
        .filter(|forwards| forwards.has_origin(req.header("x-poracode-relay-request").is_some()))
    else {
        return V3Response::error(
            503,
            "forward_browser_unavailable",
            "Browser forwarding requires a configured forward origin on this host.",
        );
    };
    let Ok(forward_id) = V3DispatchContext::path_param(params, "forwardId") else {
        return V3Response::html(
            400,
            "<html><body>Invalid forward link.</body></html>".to_owned(),
        );
    };
    let Some(token) = req.query_param("fwt").filter(|t| !t.is_empty()) else {
        return V3Response::html(
            400,
            "<html><body>Missing forward token.</body></html>".to_owned(),
        );
    };
    if forwards.is_live(forward_id)
        && let Some(origin) = ctx.forward_origin(req, forward_id)
        && let Some(url) = forwards
            .auth
            .begin_exchange_for_origin(forward_id, token, &origin)
    {
        return V3Response::redirect(&url);
    }
    V3Response::html(
        400,
        "<html><body>Forward entry token expired or invalid.</body></html>".to_owned(),
    )
}

fn handle_token_exchange(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let auth = match ctx.require_auth() {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let text = |key: &str| body.get(key).and_then(Value::as_str).map(str::to_owned);
    match body.get("grantType").and_then(Value::as_str) {
        Some("pairing-token") => {
            let credential = text("credential")
                .or_else(|| text("pairingToken"))
                .or_else(|| text("token"))
                .unwrap_or_default();
            let scopes: Option<Vec<String>> =
                body.get("scopes").and_then(Value::as_array).map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                });
            let client = match validate_client_metadata(&body) {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            match auth.exchange_pairing(&credential, scopes.as_deref(), client) {
                Ok(result) => V3Response::json(200, result),
                Err(err) => V3Response::from_auth(err),
            }
        }
        Some("refresh_token") => {
            let refresh = text("refreshToken")
                .or_else(|| text("refresh_token"))
                .unwrap_or_default();
            match auth.refresh(&refresh) {
                Ok(result) => V3Response::json(200, result),
                Err(err) => V3Response::from_auth(err),
            }
        }
        _ => V3Response::error(400, "unsupported_grant_type", "Unsupported grant type."),
    }
}

fn validate_client_metadata(body: &Value) -> Result<Option<Value>, V3Response> {
    let Some(raw) = body.get("client") else {
        return Ok(None);
    };
    let Some(object) = raw.as_object() else {
        return Err(V3Response::error(
            400,
            "invalid_request",
            "Request payload is invalid.",
        ));
    };
    let mut client = Map::new();
    if let Some(label) = object.get("label") {
        let Some(label) = label.as_str().filter(|s| !s.is_empty()) else {
            return Err(V3Response::error(
                400,
                "invalid_request",
                "Request payload is invalid.",
            ));
        };
        client.insert("label".to_owned(), json!(label));
    }
    if let Some(device_type) = object.get("deviceType") {
        let Some(dt) = device_type
            .as_str()
            .filter(|v| matches!(*v, "desktop" | "mobile" | "tablet" | "browser" | "unknown"))
        else {
            return Err(V3Response::error(
                400,
                "invalid_request",
                "Request payload is invalid.",
            ));
        };
        client.insert("deviceType".to_owned(), json!(dt));
    }
    if let Some(os) = object.get("os") {
        let Some(os) = os.as_str().filter(|s| !s.is_empty()) else {
            return Err(V3Response::error(
                400,
                "invalid_request",
                "Request payload is invalid.",
            ));
        };
        client.insert("os".to_owned(), json!(os));
    }
    Ok(Some(Value::Object(client)))
}

fn handle_websocket_ticket(ctx: &V3DispatchContext<'_>, bearer_token: Option<&str>) -> V3Response {
    let auth = match ctx.require_auth() {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let Some(token) = bearer_token else {
        return V3Response::error(401, "missing_access_token", "Missing access token.");
    };
    match auth.issue_ws_ticket(token) {
        Ok((ticket, expires_at)) => {
            V3Response::json(200, json!({ "ticket": ticket, "expiresAt": expires_at }))
        }
        Err(err) => V3Response::from_auth(err),
    }
}

fn handle_conversation_search(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let query_text = req.query_param("query").unwrap_or("").trim();
    let limit = req.query_i64("limit");
    if req.query_param("version") != Some("1")
        || !(1..=500).contains(&query_text.encode_utf16().count())
        || req
            .query_param("projectId")
            .is_some_and(|id| !(1..=200).contains(&id.encode_utf16().count()))
        || !matches!(
            req.query_param("includeArchived"),
            None | Some("true" | "false")
        )
        || req
            .query_param("cursor")
            .is_some_and(|cursor| cursor.encode_utf16().count() > 1024)
        || (req.query_param("limit").is_some() && !matches!(limit, Some(1..=50)))
    {
        return V3Response::error(
            400,
            "invalid_search_query",
            "Invalid conversation search query.",
        );
    }
    let mut query_obj = Map::new();
    query_obj.insert("query".to_owned(), json!(query_text));
    for field in ["projectId", "includeArchived", "cursor"] {
        if let Some(value) = req.query_param(field) {
            query_obj.insert(field.to_owned(), json!(value));
        }
    }
    if let Some(limit) = limit {
        query_obj.insert("limit".to_owned(), json!(limit));
    }
    if db
        .execute_op("index_pending_conversations", &json!({}))
        .is_err()
    {
        return V3Response::error(500, "database_error", "The host database read failed.");
    }
    match db.execute_op(
        "read_conversation_search",
        &json!({ "query": Value::Object(query_obj) }),
    ) {
        Ok(val) => match val.get("$poracodeCursorError").and_then(Value::as_str) {
            Some(message) => V3Response::error(400, "invalid_search_cursor", message),
            None => V3Response::json(200, val),
        },
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

pub(crate) fn resolve_catalog_caps(req: &V3Request<'_>) -> Value {
    const HOST_WIRE_MAX: i64 = 32 * 1024 * 1024;
    const HOST_DECODE_MAX: i64 = 64 * 1024 * 1024;
    const SOFT_PACK_WIRE: i64 = 512 * 1024;
    let max_wire = req
        .query_i64("maxBytes")
        .unwrap_or(HOST_WIRE_MAX)
        .clamp(0, HOST_WIRE_MAX);
    let max_decode = req
        .query_i64("maxDecodeBytes")
        .unwrap_or(HOST_DECODE_MAX)
        .clamp(0, HOST_DECODE_MAX);
    let soft_pack = SOFT_PACK_WIRE.min(max_wire);
    json!({
        "maxWireBytes": max_wire,
        "maxDecodeBytes": max_decode,
        "softPackWireBytes": soft_pack,
    })
}

pub(crate) fn map_catalog_read_result(
    val: Value,
    is_shell: bool,
    if_none_match: Option<&str>,
) -> V3Response {
    if let Some(failure) = val.get("$poracodeReadFailure") {
        let kind = failure
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("read_failure");
        let message = failure
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Catalog read refused.");
        match kind {
            "history-too-large" | "catalog-too-large" | "legacy-too-large" => {
                if let Some(body) = failure.get("body").filter(|body| body.is_object()) {
                    if kind == "legacy-too-large" {
                        let mut response = V3Response::json(503, body.clone());
                        response.headers.push(("Retry-After".into(), "1".into()));
                        return response;
                    }
                    return V3Response::json(422, body.clone());
                }
            }
            "catalog-cursor" => {
                let code = if failure["resource"] == "project" {
                    "invalid_project_cursor"
                } else {
                    "invalid_thread_cursor"
                };
                return V3Response::error(400, code, message);
            }
            "http" => {
                if let (Some(status @ 400..=599), Some(code)) =
                    (failure["status"].as_u64(), failure["code"].as_str())
                {
                    return V3Response::error(status as u16, code, message);
                }
            }
            _ => {}
        }
        return V3Response::error(503, "read_failure", message);
    }

    if !is_shell {
        if let Value::String(raw) = val {
            return V3Response::binary(
                200,
                "application/json",
                raw.into_bytes(),
                Some("no-store"),
                Vec::new(),
            );
        }
        return V3Response::json(200, val);
    }

    if let (Some(prefix), Some(hash)) = (
        val.get("jsonPrefix").and_then(Value::as_str),
        val.get("contentHash").and_then(Value::as_str),
    ) {
        let etag = format!("\"{hash}\"");
        if if_none_match
            .is_some_and(|hdr| hdr.split(',').any(|t| t.trim().trim_matches('"') == hash))
        {
            return V3Response::binary(
                304,
                "application/json",
                Vec::new(),
                Some("no-store"),
                vec![("ETag".to_owned(), etag)],
            );
        }
        let updated_at = serde_json::to_string(&now_iso()).unwrap_or_else(|_| "\"\"".to_owned());
        let body = format!("{prefix},\"updatedAt\":{updated_at}}}\n");
        return V3Response::binary(
            200,
            "application/json",
            body.into_bytes(),
            Some("no-store"),
            vec![("ETag".to_owned(), etag)],
        );
    }

    V3Response::json(200, val)
}

pub(crate) fn strip_null_keys(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.retain(|_, v| !v.is_null());
            for v in map.values_mut() {
                strip_null_keys(v);
            }
        }
        Value::Array(items) => {
            for item in items.iter_mut() {
                strip_null_keys(item);
            }
        }
        _ => {}
    }
}

pub(crate) fn sanitize_remote_project(project: &mut Value) {
    if let Some(obj) = project.as_object_mut() {
        obj.remove("mcpServers");
        obj.remove("mcp_servers");
    }
    strip_null_keys(project);
}

pub(crate) fn handle_shell_snapshot_response(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
) -> V3Response {
    handle_shell_snapshot(req, ctx)
}

/// The host's workspaces by id and name, which clients use to place its
/// projects. Settings that cannot be read must not fail the snapshot.
fn host_workspaces(ctx: &V3DispatchContext<'_>) -> Option<Value> {
    let (settings, _) =
        crate::settings_authority::read_compat_shared_object(ctx.settings, ctx.db).ok()?;
    let named = |workspace: &Value| {
        let field = |key: &str| workspace[key].as_str().filter(|value| !value.is_empty());
        Some(json!({ "id": field("id")?, "name": field("name")? }))
    };
    let workspaces = settings["workspaces"].as_array();
    Some(workspaces.map_or_else(|| json!([]), |list| list.iter().filter_map(named).collect()))
}

fn handle_shell_snapshot(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    if let Some(reads) = req.query_param("reads") {
        if reads != REMOTE_BOUNDED_READS_DECLARATION {
            return V3Response::error(
                400,
                "invalid_bounded_read",
                "reads must be \"bounded-v1\" when present.",
            );
        }
        let order = req.query_param("order").unwrap_or("manual");
        let limit = req.query_i64("threadLimit").unwrap_or(100);
        let project_limit = req.query_i64("projectLimit").unwrap_or(50);
        let summaries = req
            .query_param("summaries")
            .is_some_and(|sum| sum == "1" || sum == "true");
        let negotiation = json!({
            "caps": resolve_catalog_caps(req),
            "order": order,
            "limit": limit,
            "projectLimit": project_limit,
            "summaries": summaries,
        });
        let (epoch, seq) = ctx.events.remote_client_position();
        let seq = i64::try_from(seq).unwrap_or(i64::MAX);
        let mut projection = json!({
            "seq": seq,
            "snapshotEpoch": epoch,
            "gitState": ctx.events.git_snapshot(),
        });
        if let Some(workspaces) = host_workspaces(ctx) {
            projection["workspaces"] = workspaces;
        }
        let session_config = session_config_entries(ctx);
        if !session_config.is_empty() {
            projection["sessionConfigEntries"] = Value::Object(session_config);
        }
        return match db.catalog_shell_with_git(
            &json!({
                "projection": projection,
                "negotiation": negotiation,
            }),
            &|ids| ctx.ordered_git_summaries(ids),
        ) {
            Ok(val) => map_catalog_read_result(val, true, req.header("if-none-match")),
            Err(err) => V3Response::error(400, &err.code, &err.message),
        };
    }

    let thread_list_limit = match req.query_param("threadLimit") {
        None => None,
        Some(raw) => match raw.parse::<i64>() {
            Ok(n) if (1..=200).contains(&n) => Some(n),
            _ => {
                return V3Response::error(
                    400,
                    "invalid_thread_limit",
                    "threadLimit must be an integer between 1 and 200.",
                );
            }
        },
    };
    let (snapshot_epoch, snapshot_seq) = ctx.events.remote_client_position();
    let query = match thread_list_limit {
        Some(limit) => json!({ "threadListLimit": limit }),
        None => json!({}),
    };
    let mut legacy = match db.execute_op("read_legacy_shell_catalog", &json!({ "query": query })) {
        Ok(val) => val,
        Err(err) => return V3Response::error(400, &err.code, &err.message),
    };
    if legacy.get("$poracodeReadFailure").is_some() {
        return map_catalog_read_result(legacy, false, None);
    }
    let mut projects = legacy
        .get_mut("projects")
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default();
    for project in &mut projects {
        sanitize_remote_project(project);
    }
    let mut threads = legacy
        .get_mut("threads")
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default();
    for thread in &mut threads {
        strip_null_keys(thread);
        db.removals().overlay(thread);
    }
    apply_session_config(&session_config_entries(ctx), &mut threads);
    let summaries = legacy
        .as_object_mut()
        .and_then(|object| object.remove("summaries"))
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let mut out = Map::new();
    out.insert("snapshotSeq".to_owned(), json!(snapshot_seq));
    out.insert("gitState".to_owned(), ctx.events.git_snapshot());
    out.insert("snapshotEpoch".to_owned(), json!(snapshot_epoch));
    out.insert("projects".to_owned(), Value::Array(projects));
    if let Some(cursor) = legacy
        .get("nextCursor")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        out.insert("threadsNextCursor".to_owned(), json!(cursor));
    }
    out.insert("runtimeSummariesByThread".to_owned(), summaries);
    let ids: Vec<&str> = threads
        .iter()
        .filter_map(|t| t.get("id").and_then(Value::as_str))
        .collect();
    out.insert(
        "gitSummariesByThread".to_owned(),
        if ids.is_empty() {
            json!({})
        } else {
            ctx.supplemental_git_summaries(&ids)
        },
    );
    out.insert("threads".to_owned(), Value::Array(threads));
    if let Some(workspaces) = host_workspaces(ctx) {
        out.insert("workspaces".to_owned(), workspaces);
    }
    stable_updated_at::stamp("shell".to_owned(), &mut out, now_iso);
    V3Response::json(200, Value::Object(out))
}

pub(super) fn session_config_entries(ctx: &V3DispatchContext<'_>) -> Map<String, Value> {
    ctx.native_supervisor
        .map(|supervisor| supervisor.thread_sessions().session_config_entries())
        .unwrap_or_default()
}

/// Rows read from the database gain their live session's option pickers,
/// unless the thread has since moved to another provider.
pub(super) fn apply_session_config(entries: &Map<String, Value>, threads: &mut [Value]) {
    for row in threads.iter_mut().filter_map(Value::as_object_mut) {
        let Some(entry) = row
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| entries.get(id))
        else {
            continue;
        };
        if row.get("agentKind") == entry.get("agentKind") {
            row.insert("sessionConfigOptions".into(), entry["options"].clone());
        }
    }
}

fn handle_project_list(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    if req.query_param("reads") != Some(REMOTE_BOUNDED_READS_DECLARATION) {
        return V3Response::error(
            400,
            "invalid_bounded_read",
            "GET /api/projects requires reads=bounded-v1.",
        );
    }
    let mode = req.query_param("mode").unwrap_or("page");
    let project_limit = req.query_i64("projectLimit").unwrap_or(50);
    let negotiation = json!({
        "caps": resolve_catalog_caps(req),
        "mode": mode,
        "projectLimit": project_limit,
    });
    let cursor = req
        .query_param("cursor")
        .map(|s| json!(s))
        .unwrap_or(Value::Null);
    match db.execute_op(
        "read_catalog_project_page",
        &json!({ "negotiation": negotiation, "cursor": cursor }),
    ) {
        Ok(val) => map_catalog_read_result(val, false, None),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

fn handle_catalog_membership(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    for key in ["threadIds", "projectIds"] {
        if let Some(arr) = body.get(key).and_then(Value::as_array)
            && arr.len() > 200
        {
            return V3Response::error(
                400,
                "invalid_request",
                "Membership query exceeds the 200-id limit.",
            );
        }
    }
    match db.execute_op("read_catalog_membership", &body) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

fn normalize_agent_statuses_response(val: Value, omit_slash: bool) -> Value {
    let obj = val.as_object().cloned().unwrap_or_default();
    let normalize_list = |entry: Option<&Value>| -> Vec<Value> {
        let mut items = entry.and_then(Value::as_array).cloned().unwrap_or_default();
        if omit_slash {
            for item in &mut items {
                if let Some(capabilities) = item["capabilities"].as_object_mut() {
                    capabilities.remove("slashCommands");
                }
            }
        }
        items
    };
    let windows = normalize_list(obj.get("windows"));
    let wsl = normalize_list(obj.get("wsl"));
    let detecting = obj.get("detecting").and_then(Value::as_bool).or_else(|| {
        obj.get("fromCache")
            .and_then(Value::as_bool)
            .map(|cached| !cached)
    });
    let mut out = Map::new();
    out.insert("windows".to_owned(), Value::Array(windows));
    out.insert("wsl".to_owned(), Value::Array(wsl));
    if let Some(detecting) = detecting {
        out.insert("detecting".to_owned(), json!(detecting));
    }
    let key = format!("agent-statuses:{omit_slash}");
    stable_updated_at::stamp(key, &mut out, now_iso);
    Value::Object(out)
}

/// The host's agents, with those of every distribution a project lives in.
/// Detection looks inside a distribution only once it is named here.
fn agent_statuses(ctx: &V3DispatchContext<'_>) -> Option<Result<Value, V3Response>> {
    let distros = match ctx.db.map(EmbeddedDb::enabled_wsl_distros).transpose() {
        Ok(distros) => distros.unwrap_or_default(),
        Err(error) => return Some(Err(V3Response::error(500, "database_error", &error))),
    };
    ctx.call_supervisor_opt("getAgentStatuses", json!({ "wslDistros": distros }))
}

fn handle_agent_statuses(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let omit_slash = req
        .query_param("slashCommands")
        .is_some_and(|v| v == "0" || v == "false");
    if let Some(res) = agent_statuses(ctx) {
        return match res {
            Ok(val) => V3Response::json(200, normalize_agent_statuses_response(val, omit_slash)),
            Err(resp) => resp,
        };
    }
    V3Response::json(
        200,
        json!({
            "windows": [],
            "wsl": [],
            "updatedAt": now_iso(),
        }),
    )
}

fn handle_agent_slash_commands(
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let kind = match V3DispatchContext::path_param(params, "kind") {
        Ok(k) => k,
        Err(resp) => return resp,
    };
    let statuses = match agent_statuses(ctx) {
        Some(Ok(statuses)) => statuses,
        Some(Err(response)) => return response,
        None => Value::Null,
    };
    let Some(agent) = ["windows", "wsl"]
        .into_iter()
        .filter_map(|environment| statuses[environment].as_array())
        .flatten()
        .find(|agent| agent["kind"] == *kind)
    else {
        return V3Response::error(
            404,
            "agent_not_found",
            &format!("No detected agent \"{kind}\"."),
        );
    };
    let commands = agent["capabilities"]["slashCommands"].as_array();
    V3Response::json(
        200,
        json!({ "kind": kind, "commands": commands.cloned().unwrap_or_default() }),
    )
}

fn computer_use_target_dir() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", _) => Some("darwin-universal"),
        ("windows", "x86_64") => Some("win32-x64"),
        ("windows", "aarch64") => Some("win32-arm64"),
        ("linux", "x86_64") => Some("linux-x64"),
        ("linux", "aarch64") => Some("linux-arm64"),
        _ => None,
    }
}

fn computer_use_exe_name() -> &'static str {
    if cfg!(windows) {
        "poracode-computer-use.exe"
    } else {
        "poracode-computer-use"
    }
}

fn computer_use_available_in_root(root: &Path, target_dir: &str, exe_name: &str) -> bool {
    let manifest_path = root.join("manifest.json");
    let Ok(raw) = std::fs::read_to_string(&manifest_path) else {
        return false;
    };
    let Ok(manifest) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let has_target = manifest
        .get("targets")
        .and_then(Value::as_array)
        .is_some_and(|targets| targets.iter().any(|item| item.as_str() == Some(target_dir)));
    if !has_target {
        return false;
    }
    root.join(target_dir).join(exe_name).is_file()
}

/// Whether the native `poracode-computer-use` helper backend is available for
/// the current host target (`PORACODE_COMPUTER_USE_HELPER_PATH`,
/// `PORACODE_COMPUTER_USE_HELPER_ROOT`, or `<exe_dir>/.../resources/computer-use-helper`).
pub(crate) fn computer_use_backend_available() -> bool {
    if let Ok(raw_override) = std::env::var("PORACODE_COMPUTER_USE_HELPER_PATH") {
        let trimmed = raw_override.trim();
        if !trimmed.is_empty() {
            let candidate = Path::new(trimmed);
            return candidate.is_absolute() && candidate.is_file();
        }
    }
    let Some(target_dir) = computer_use_target_dir() else {
        return false;
    };
    let exe_name = computer_use_exe_name();
    let mut candidate_roots: Vec<PathBuf> = Vec::new();
    if let Ok(root_env) = std::env::var("PORACODE_COMPUTER_USE_HELPER_ROOT") {
        let trimmed = root_env.trim();
        if !trimmed.is_empty() {
            candidate_roots.push(PathBuf::from(trimmed));
        }
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        candidate_roots.push(exe_dir.join("..").join("..").join("computer-use-helper"));
        candidate_roots.push(
            exe_dir
                .join("..")
                .join("..")
                .join("..")
                .join("resources")
                .join("computer-use-helper"),
        );
        candidate_roots.push(
            exe_dir
                .join("..")
                .join("resources")
                .join("computer-use-helper"),
        );
        candidate_roots.push(exe_dir.join("resources").join("computer-use-helper"));
        candidate_roots.push(
            exe_dir
                .join("..")
                .join("..")
                .join("resources")
                .join("computer-use-helper"),
        );
    }
    candidate_roots
        .iter()
        .any(|root| computer_use_available_in_root(root, target_dir, exe_name))
}

/// Shared host-level service capabilities advertised on both
/// `GET /api/host/describe` and the durable HostControlServer `describe` reply.
pub(crate) fn host_capabilities() -> Value {
    json!({
        "ssh": true,
        "browserPanel": false,
        "chromeBridge": false,
        "computerUse": computer_use_backend_available(),
        "nativeSecrets": false,
        "portForward": true,
        "autoUpdate": false,
        "osNotifications": false,
    })
}

fn handle_host_describe(ctx: &V3DispatchContext<'_>) -> V3Response {
    let mut caps = host_capabilities();
    if let Some(host_caps) = ctx.host_capabilities
        && let Ok(guard) = host_caps.lock()
        && let Some(overrides) = guard.as_ref().and_then(Value::as_object)
        && let Some(dst) = caps.as_object_mut()
    {
        for (k, v) in overrides {
            dst.insert(k.clone(), v.clone());
        }
    }
    V3Response::json(
        200,
        json!({
            "capabilities": caps,
        }),
    )
}

fn host_update_state_response(ctx: &V3DispatchContext<'_>) -> Value {
    let current_version = if ctx.app_version.trim().is_empty() {
        crate::HELPER_VERSION
    } else {
        ctx.app_version
    };
    let status = ctx
        .service_support
        .and_then(|s| s.update_status())
        .unwrap_or(Value::Null);
    json!({
        "currentVersion": current_version,
        "status": status,
    })
}

fn handle_host_update_read(ctx: &V3DispatchContext<'_>) -> V3Response {
    if ctx.service_support.is_some() || ctx.native_requests.is_some() || ctx.host_mode == "desktop"
    {
        return V3Response::json(200, host_update_state_response(ctx));
    }
    V3Response::error(
        503,
        "host_update_unavailable",
        "This host cannot update itself remotely.",
    )
}

fn handle_host_update_check(ctx: &V3DispatchContext<'_>) -> V3Response {
    let Some(res) = ctx.call_native_request("check-for-update", json!({})) else {
        return V3Response::error(
            503,
            "host_update_unavailable",
            "This host cannot update itself remotely.",
        );
    };
    match res {
        Ok(val) => {
            let mut state = host_update_state_response(ctx);
            if state["status"].is_null() && val.get("type").is_some() {
                state["status"] = val;
            }
            V3Response::json(200, state)
        }
        Err(msg) => V3Response::error(502, "host_update_failed", &msg),
    }
}

fn handle_host_update_install(ctx: &V3DispatchContext<'_>) -> V3Response {
    if ctx.native_requests.is_some()
        && host_update_state_response(ctx)["status"]["type"] != "downloaded"
    {
        return V3Response::error(
            409,
            "host_update_not_ready",
            "No host update is ready to install.",
        );
    }
    let Some(res) = ctx.call_native_request("install-update", json!({})) else {
        return V3Response::error(
            503,
            "host_update_unavailable",
            "This host cannot update itself remotely.",
        );
    };
    match res {
        Ok(_) => V3Response::json(202, json!({})),
        Err(msg) => V3Response::error(502, "host_update_failed", &msg),
    }
}

fn handle_provider_usage(ctx: &V3DispatchContext<'_>) -> V3Response {
    match ctx.call_supervisor("getProviderUsage", json!({})) {
        Ok(val) => V3Response::json(200, val),
        Err(resp) => resp,
    }
}

fn handle_project_notes_read(
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let project_id = match V3DispatchContext::path_param(params, "projectId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match db.stored_project_notes(project_id) {
        Ok(Some(notes)) => V3Response::json(200, json!({ "notes": notes, "guardedWrites": 1 })),
        Ok(None) => V3Response::error(404, "project_not_found", "Project not found."),
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

fn handle_project_notes_write(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let project_id = match V3DispatchContext::path_param(params, "projectId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !db.project_exists(project_id) {
        return V3Response::error(404, "project_not_found", "Project not found.");
    }
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(body_map) = body.as_object() else {
        return V3Response::error(400, "invalid_request", "Notes body must be a JSON object.");
    };
    let updated_at = body_map
        .get("updatedAt")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(now_iso);

    if let Some(replacement) = body_map.get("replacement") {
        if !replacement.is_object() {
            return V3Response::error(400, "invalid_notes", "Replacement notes must be an object.");
        }
        let base_rev = body_map.get("baseRevision").cloned();
        return match db.compare_and_set_project_notes(
            project_id,
            base_rev,
            replacement,
            &updated_at,
            ctx.events,
        ) {
            Ok(ProjectNotesSave::Saved(notes)) => V3Response::json(
                200,
                json!({ "result": { "status": "saved", "notes": notes } }),
            ),
            Ok(ProjectNotesSave::ProjectMissing) => {
                V3Response::error(404, "project_not_found", "Project not found.")
            }
            Ok(ProjectNotesSave::Conflict) => V3Response::error(
                409,
                "project_notes_conflict",
                "Project notes changed since they were read.",
            ),
            Err(msg) => V3Response::error(400, "invalid_notes", &msg),
        };
    }

    let notes_obj = body_map.get("notes").unwrap_or(&body);
    match db.set_project_notes(project_id, notes_obj, &updated_at, ctx.events) {
        Ok(ProjectNotesSave::Saved(_)) => V3Response::json(200, json!({})),
        Ok(ProjectNotesSave::ProjectMissing) => {
            V3Response::error(404, "project_not_found", "Project not found.")
        }
        Ok(ProjectNotesSave::Conflict) => V3Response::error(
            409,
            "project_notes_conflict",
            "Project notes changed since they were read.",
        ),
        Err(msg) => V3Response::error(400, "invalid_notes", &msg),
    }
}

fn handle_profile_devices(ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    match crate::profile_service::get_profile_devices(db) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(500, "profile_devices_error", &err),
    }
}

fn handle_profile_stats(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>, op: &str) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let res = match op {
        "read_profile_core_stats" => crate::profile_service::get_profile_core_stats(db, &body),
        "read_profile_token_stats" => crate::profile_service::get_profile_token_stats(db, &body),
        _ => Err(format!("Unsupported profile stats op: {op}")),
    };
    match res {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(400, "profile_stats_error", &err),
    }
}

fn handle_profile_identity(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let res = if body
        .as_object()
        .is_none_or(|m| m.is_empty() || m.keys().all(|k| k == "label"))
    {
        crate::profile_service::get_profile_identity(db)
    } else {
        crate::profile_service::set_profile_identity(db, &body)
    };
    match res {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(500, "profile_identity_error", &err),
    }
}

// Profiles can be sparse. Apply the required remoteSettingsSchema defaults only
// to the response so reads and unrelated patches never persist missing keys.
fn remote_settings(raw: &Value) -> Value {
    let mut settings = json!({
        "agentSettings": {},
        "hiddenModels": {},
        "disabledAgents": [],
        "providerOrder": [],
        "conflictResolverPresentationMode": "gui",
        "wslConflictResolverPresentationMode": "gui",
        "worktreeStorageMode": "global",
        "worktreeBasePath": "",
        "wslWorktreeBasePath": "",
        "prAutomationDefault": "off",
        "prMergeMethod": "squash",
    });
    for prefix in [
        "titleGen",
        "commitGen",
        "conflictResolver",
        "wslTitleGen",
        "wslCommitGen",
        "wslConflictResolver",
    ] {
        settings[format!("{prefix}Provider")] = json!("auto");
        settings[format!("{prefix}Model")] = json!("");
        settings[format!("{prefix}Effort")] = json!("");
        settings[format!("{prefix}Fast")] = json!(false);
    }
    if let (Value::Object(out), Value::Object(stored)) = (
        &mut settings,
        crate::settings_authority::remote_settings_view(raw),
    ) {
        out.extend(stored);
    }
    let mut reply = json!({ "settings": settings });
    super::request_schema::fill_settings_reply(&mut reply);
    reply["settings"].take()
}

fn handle_settings_read(ctx: &V3DispatchContext<'_>) -> V3Response {
    if ctx.settings.is_none() && ctx.db.is_none() {
        return V3Response::error(
            500,
            "database_not_configured",
            "The host database is not configured.",
        );
    }
    match crate::settings_authority::read_compat_shared_object(ctx.settings, ctx.db) {
        Ok((raw, version)) => V3Response::json(
            200,
            json!({
                "settings": remote_settings(&raw),
                "version": version,
                "settingsVersion": version,
            }),
        ),
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

fn handle_settings_write(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    if ctx.settings.is_none() && ctx.db.is_none() {
        return V3Response::error(
            500,
            "database_not_configured",
            "The host database is not configured.",
        );
    }
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(body_map) = body.as_object() else {
        return V3Response::error(400, "invalid_settings", "Settings must be a JSON object.");
    };
    let expected = match body_map
        .get("expectedVersion")
        .or_else(|| body_map.get("version"))
    {
        None | Some(Value::Null) => None,
        Some(value) => {
            let version = value.as_i64().or_else(|| {
                value
                    .as_str()
                    .and_then(|text| text.trim().parse::<i64>().ok())
            });
            match version {
                Some(version) if version >= 0 => Some(version),
                _ => {
                    return V3Response::error(
                        400,
                        "invalid_settings",
                        "expectedVersion must be a non-negative integer.",
                    );
                }
            }
        }
    };
    let patch: Value = if let Some(inner) = body_map.get("settings").filter(|v| v.is_object()) {
        inner.clone()
    } else if let Some(inner) = body_map.get("patch").filter(|v| v.is_object()) {
        inner.clone()
    } else {
        let mut map = body_map.clone();
        map.remove("expectedVersion");
        map.remove("version");
        Value::Object(map)
    };
    match crate::settings_authority::write_compat_settings_patch(
        ctx.settings,
        ctx.db,
        ctx.events,
        &crate::settings_authority::remote_settings_patch(&patch),
        expected,
        true,
        true,
    ) {
        Ok((merged, version)) => V3Response::json(
            200,
            json!({
                "settings": remote_settings(&merged),
                "version": version,
                "settingsVersion": version,
            }),
        ),
        Err(crate::settings_authority::CompatSettingsWriteError::ForbiddenSettingKey(key)) => {
            V3Response::error(
                400,
                "forbidden_setting_key",
                &format!("Settings key '{key}' is forbidden."),
            )
        }
        Err(crate::settings_authority::CompatSettingsWriteError::Forbidden {
            code,
            message,
            ..
        }) => V3Response::error(403, code, &message),
        Err(crate::settings_authority::CompatSettingsWriteError::Conflict { current_version }) => {
            V3Response::error(
                409,
                "settings_conflict",
                &format!("Settings version conflict; current version is {current_version}."),
            )
        }
        Err(crate::settings_authority::CompatSettingsWriteError::Invalid(msg)) => {
            V3Response::error(400, "invalid_settings", &msg)
        }
        Err(crate::settings_authority::CompatSettingsWriteError::Failure {
            status,
            code,
            message,
        }) => V3Response::error(status, code, message),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum McpScope {
    Global,
    Project(String),
}

fn mcp_command_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn parse_mcp_scope(val: Option<&Value>, require_project: bool) -> Result<McpScope, V3Response> {
    let Some(obj) = val.and_then(Value::as_object) else {
        return Err(V3Response::error(
            400,
            "invalid_request",
            "MCP settings scope is required.",
        ));
    };
    match obj.get("kind").and_then(Value::as_str) {
        Some("global") if !require_project => Ok(McpScope::Global),
        Some("project") => {
            let Some(pid) = obj
                .get("projectId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Err(V3Response::error(
                    400,
                    "invalid_request",
                    "MCP project scope requires projectId.",
                ));
            };
            Ok(McpScope::Project(pid.to_owned()))
        }
        _ => Err(V3Response::error(
            400,
            "invalid_request",
            "Invalid MCP settings scope.",
        )),
    }
}

fn read_global_mcp_servers(
    settings: Option<&crate::settings_authority::SettingsAuthority>,
    db: &EmbeddedDb,
) -> Result<Vec<Value>, V3Response> {
    let (obj, _) = crate::settings_authority::read_compat_shared_object(settings, Some(db))
        .map_err(|_| V3Response::error(500, "database_error", "The host database read failed."))?;
    Ok(obj
        .get("mcpServers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

fn read_project_raw(db: &EmbeddedDb, project_id: &str) -> Result<Value, V3Response> {
    match db.execute_op("read_project", &json!({ "id": project_id })) {
        Ok(val) if !val.is_null() => Ok(val),
        Ok(_) => Err(V3Response::error(
            404,
            "mcp_project_not_found",
            "Project not found.",
        )),
        Err(_) => Err(V3Response::error(
            500,
            "database_error",
            "The host database read failed.",
        )),
    }
}

fn read_mcp_scope(
    settings: Option<&crate::settings_authority::SettingsAuthority>,
    db: &EmbeddedDb,
    scope: &McpScope,
) -> Result<(Vec<Value>, Option<Value>), V3Response> {
    match scope {
        McpScope::Global => Ok((read_global_mcp_servers(settings, db)?, None)),
        McpScope::Project(pid) => {
            let project = read_project_raw(db, pid)?;
            let servers = project
                .get("mcpServers")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let loc = project.get("location").filter(|v| !v.is_null()).cloned();
            Ok((servers, loc))
        }
    }
}

fn same_mcp_server_name(left: &str, right: &str) -> bool {
    left.trim().eq_ignore_ascii_case(right.trim())
}

fn mcp_endpoint_url(server: &Value) -> Option<&str> {
    let t = server.get("transport")?.as_object()?;
    match t.get("type").and_then(Value::as_str) {
        Some("http" | "sse") => t
            .get("url")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
        _ => None,
    }
}

fn upsert_mcp_server_definition(
    servers: &[Value],
    incoming: &Value,
) -> Result<Vec<Value>, V3Response> {
    let Some(incoming_obj) = incoming.as_object() else {
        return Err(V3Response::error(
            400,
            "invalid_request",
            "The MCP server change is invalid.",
        ));
    };
    let Some(server_id) = incoming_obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return Err(V3Response::error(
            400,
            "invalid_request",
            "The MCP server change is invalid.",
        ));
    };
    let Some(server_name) = incoming_obj
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return Err(V3Response::error(
            400,
            "invalid_request",
            "The MCP server change is invalid.",
        ));
    };
    let Some(incoming_transport) = incoming_obj.get("transport") else {
        return Err(V3Response::error(
            400,
            "invalid_request",
            "The MCP server change is invalid.",
        ));
    };

    let existing = servers
        .iter()
        .find(|s| s.get("id").and_then(Value::as_str) == Some(server_id));
    let resolved_transport = match existing.and_then(|e| e.get("transport")) {
        Some(existing_transport) => {
            restore_redacted_mcp_transport(incoming_transport, existing_transport)
        }
        None => incoming_transport.clone(),
    };
    if contains_mcp_redaction(&resolved_transport) {
        return Err(V3Response::error(
            400,
            "mcp_redaction_without_existing_secret",
            "The MCP server change is invalid.",
        ));
    }

    let mut next_server = incoming_obj.clone();
    next_server.insert("transport".to_owned(), resolved_transport);
    let next_val = Value::Object(next_server);

    if servers.iter().any(|candidate| {
        candidate.get("id").and_then(Value::as_str) != Some(server_id)
            && candidate
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|n| same_mcp_server_name(n, server_name))
    }) {
        return Err(V3Response::error(
            400,
            "mcp_duplicate_name",
            "The MCP server change is invalid.",
        ));
    }

    let mut out = Vec::with_capacity(servers.len() + 1);
    let mut replaced = false;
    for candidate in servers {
        if candidate.get("id").and_then(Value::as_str) == Some(server_id) {
            out.push(next_val.clone());
            replaced = true;
        } else {
            out.push(candidate.clone());
        }
    }
    if !replaced {
        out.push(next_val);
    }
    Ok(out)
}

fn remove_mcp_server_definition(
    servers: &[Value],
    server_id: &str,
) -> Result<Vec<Value>, V3Response> {
    let next: Vec<Value> = servers
        .iter()
        .filter(|s| s.get("id").and_then(Value::as_str) != Some(server_id))
        .cloned()
        .collect();
    if next.len() == servers.len() {
        return Err(V3Response::error(
            404,
            "mcp_server_not_found",
            "MCP server not found.",
        ));
    }
    Ok(next)
}

fn apply_conditional_project_mcp_edit(
    servers: &[Value],
    server_id: &str,
    expected: &Value,
    desired: &Value,
) -> Result<Vec<Value>, V3Response> {
    let invalid_id =
        |val: &Value| !val.is_null() && val.get("id").and_then(Value::as_str) != Some(server_id);
    if (expected.is_null() && desired.is_null()) || invalid_id(expected) || invalid_id(desired) {
        return Err(V3Response::error(
            400,
            "mcp_invalid_conditional_edit",
            "The MCP server change is invalid.",
        ));
    }
    let current = servers
        .iter()
        .find(|s| s.get("id").and_then(Value::as_str) == Some(server_id));
    let public_current = current.map(redact_mcp_server).unwrap_or(Value::Null);
    if &public_current != expected {
        return Err(V3Response::error(
            409,
            "mcp_project_edit_conflict",
            "The project MCP server changed. Reload before saving.",
        ));
    }
    if desired.is_null() {
        remove_mcp_server_definition(servers, server_id)
    } else {
        upsert_mcp_server_definition(servers, desired)
    }
}

fn edit_mcp_scope<F>(
    settings: Option<&crate::settings_authority::SettingsAuthority>,
    db: &EmbeddedDb,
    events: &crate::events::EventBus,
    scope: &McpScope,
    edit: F,
) -> Result<(), V3Response>
where
    F: FnOnce(&[Value]) -> Result<Vec<Value>, V3Response>,
{
    match scope {
        McpScope::Global => {
            let before = read_global_mcp_servers(settings, db)?;
            let next = edit(&before)?;
            if next == before {
                return Ok(());
            }
            match crate::settings_authority::write_compat_settings_patch(
                settings,
                Some(db),
                events,
                &json!({ "mcpServers": next }),
                None,
                true,
                false,
            ) {
                Ok(_) => Ok(()),
                Err(crate::settings_authority::CompatSettingsWriteError::Conflict { .. }) => Err(
                    V3Response::error(409, "settings_conflict", "Settings version conflict."),
                ),
                Err(crate::settings_authority::CompatSettingsWriteError::ForbiddenSettingKey(
                    key,
                )) => Err(V3Response::error(
                    400,
                    "forbidden_setting_key",
                    &format!("Settings key '{key}' is forbidden."),
                )),
                Err(crate::settings_authority::CompatSettingsWriteError::Forbidden {
                    code,
                    message,
                    ..
                }) => Err(V3Response::error(403, code, &message)),
                Err(crate::settings_authority::CompatSettingsWriteError::Invalid(msg)) => {
                    Err(V3Response::error(400, "invalid_request", &msg))
                }
                Err(crate::settings_authority::CompatSettingsWriteError::Failure {
                    status,
                    code,
                    message,
                }) => Err(V3Response::error(status, code, message)),
            }
        }
        McpScope::Project(pid) => match db.edit_project_mcp_servers(pid, edit) {
            Ok(changed) => {
                if changed
                    && let Err(message) =
                        crate::project_commands::publish_projects_changed(db, events)
                {
                    eprintln!("could not announce a project change: {message}");
                }
                Ok(())
            }
            Err(ProjectMcpEditError::NotFound) => Err(V3Response::error(
                404,
                "mcp_project_not_found",
                "Project not found.",
            )),
            Err(ProjectMcpEditError::Database(msg)) => {
                Err(V3Response::error(500, "database_error", &msg))
            }
            Err(ProjectMcpEditError::Caller(resp)) => Err(resp),
        },
    }
}

fn handle_mcp_settings_read(ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    match read_global_mcp_servers(ctx.settings, db) {
        Ok(servers) => {
            let redacted: Vec<Value> = servers.iter().map(redact_mcp_server).collect();
            V3Response::json(200, json!({ "servers": redacted }))
        }
        Err(resp) => resp,
    }
}

fn handle_mcp_settings_command(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let _guard = mcp_command_lock().lock().unwrap_or_else(|p| p.into_inner());
    let Some(kind) = body.get("kind").and_then(Value::as_str) else {
        return V3Response::error(400, "invalid_request", "kind is required.");
    };

    let op_res = match kind {
        "upsert" => {
            let scope = match parse_mcp_scope(body.get("scope"), false) {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let Some(server) = body.get("server").filter(|v| v.is_object()) else {
                return V3Response::error(400, "invalid_request", "server is required.");
            };
            edit_mcp_scope(ctx.settings, db, ctx.events, &scope, |servers| {
                upsert_mcp_server_definition(servers, server)
            })
        }
        "remove" => {
            let scope = match parse_mcp_scope(body.get("scope"), false) {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let Some(server_id) = body
                .get("serverId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return V3Response::error(400, "invalid_request", "serverId is required.");
            };
            edit_mcp_scope(ctx.settings, db, ctx.events, &scope, |servers| {
                remove_mcp_server_definition(servers, server_id)
            })
        }
        "move" => {
            let source = match parse_mcp_scope(body.get("source"), false) {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let destination = match parse_mcp_scope(body.get("destination"), false) {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            if source == destination {
                return V3Response::error(
                    400,
                    "mcp_same_scope",
                    "The MCP server change is invalid.",
                );
            }
            let Some(server_id) = body
                .get("serverId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return V3Response::error(400, "invalid_request", "serverId is required.");
            };
            let (source_servers, _) = match read_mcp_scope(ctx.settings, db, &source) {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let Some(server) = source_servers
                .iter()
                .find(|s| s.get("id").and_then(Value::as_str) == Some(server_id))
                .cloned()
            else {
                return V3Response::error(404, "mcp_server_not_found", "MCP server not found.");
            };
            if server.get("transport").is_some_and(contains_mcp_redaction) {
                return V3Response::error(
                    400,
                    "mcp_redaction_without_existing_secret",
                    "The MCP server change is invalid.",
                );
            }
            let server_name = server.get("name").and_then(Value::as_str).unwrap_or("");
            if let Err(resp) =
                edit_mcp_scope(ctx.settings, db, ctx.events, &destination, |dest_servers| {
                    if let Some(same_id) = dest_servers
                        .iter()
                        .find(|c| c.get("id").and_then(Value::as_str) == Some(server_id))
                    {
                        if same_id != &server {
                            return Err(V3Response::error(
                                400,
                                "mcp_duplicate_id",
                                "The MCP server change is invalid.",
                            ));
                        }
                        return Ok(dest_servers.to_vec());
                    }
                    if dest_servers.iter().any(|c| {
                        c.get("id").and_then(Value::as_str) != Some(server_id)
                            && c.get("name")
                                .and_then(Value::as_str)
                                .is_some_and(|n| same_mcp_server_name(n, server_name))
                    }) {
                        return Err(V3Response::error(
                            400,
                            "mcp_duplicate_name",
                            "The MCP server change is invalid.",
                        ));
                    }
                    let mut next = dest_servers.to_vec();
                    next.push(server.clone());
                    Ok(next)
                })
            {
                return resp;
            }
            edit_mcp_scope(ctx.settings, db, ctx.events, &source, |src_servers| {
                let Some(current) = src_servers
                    .iter()
                    .find(|c| c.get("id").and_then(Value::as_str) == Some(server_id))
                else {
                    return Ok(src_servers.to_vec());
                };
                if current != &server {
                    return Err(V3Response::error(
                        409,
                        "mcp_move_conflict",
                        "The source MCP server changed during the move.",
                    ));
                }
                remove_mcp_server_definition(src_servers, server_id)
            })
        }
        "compare-and-set-project" => {
            let scope = match parse_mcp_scope(body.get("scope"), true) {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let Some(server_id) = body
                .get("serverId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return V3Response::error(400, "invalid_request", "serverId is required.");
            };
            let expected = body.get("expected").cloned().unwrap_or(Value::Null);
            let desired = body.get("desired").cloned().unwrap_or(Value::Null);
            edit_mcp_scope(ctx.settings, db, ctx.events, &scope, |servers| {
                apply_conditional_project_mcp_edit(servers, server_id, &expected, &desired)
            })
        }
        _ => {
            return V3Response::error(400, "invalid_request", "Unknown MCP settings command kind.");
        }
    };
    if let Err(resp) = op_res {
        return resp;
    }
    match read_global_mcp_servers(ctx.settings, db) {
        Ok(servers) => {
            let redacted: Vec<Value> = servers.iter().map(redact_mcp_server).collect();
            V3Response::json(200, json!({ "servers": redacted }))
        }
        Err(resp) => resp,
    }
}

fn handle_mcp_settings_operation(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(kind) = body.get("kind").and_then(Value::as_str) else {
        return V3Response::error(400, "invalid_request", "kind is required.");
    };
    let scope = match parse_mcp_scope(body.get("scope"), false) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let resolve_server = |servers: &[Value], sid: &str| -> Result<Value, V3Response> {
        servers
            .iter()
            .find(|s| s.get("id").and_then(Value::as_str) == Some(sid))
            .cloned()
            .ok_or_else(|| V3Response::error(404, "mcp_server_not_found", "MCP server not found."))
    };
    let (servers, project_location) = match read_mcp_scope(ctx.settings, db, &scope) {
        Ok(res) => res,
        Err(resp) => return resp,
    };

    match kind {
        "probe" => {
            let Some(server_id) = body.get("serverId").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "serverId is required.");
            };
            let server = match resolve_server(&servers, server_id) {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let mut params = Map::new();
            params.insert("server".to_owned(), server);
            if let Some(loc) = project_location {
                params.insert("projectLocation".to_owned(), loc);
            }
            match ctx.call_supervisor("probeMcpServer", Value::Object(params)) {
                Ok(result) => V3Response::json(200, json!({ "kind": "probe", "result": result })),
                Err(resp) => resp,
            }
        }
        "oauth-status" => {
            let mut params = Map::new();
            if let Some(loc) = project_location {
                params.insert("projectLocation".to_owned(), loc);
            }
            let status = match ctx.call_supervisor("getMcpOauthStatus", Value::Object(params)) {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let authenticated: HashSet<&str> = status
                .get("authenticatedUrls")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let ids: Vec<Value> = servers
                .iter()
                .filter_map(|server| {
                    let endpoint = mcp_endpoint_url(server)?;
                    if authenticated.contains(endpoint) {
                        server.get("id").cloned()
                    } else {
                        None
                    }
                })
                .collect();
            V3Response::json(
                200,
                json!({ "kind": "oauth-status", "authenticatedServerIds": ids }),
            )
        }
        "oauth-begin" => {
            let Some(server_id) = body.get("serverId").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "serverId is required.");
            };
            let server = match resolve_server(&servers, server_id) {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let mut params = Map::new();
            params.insert("server".to_owned(), server);
            if let Some(loc) = project_location {
                params.insert("projectLocation".to_owned(), loc);
            }
            match ctx.call_supervisor("beginMcpServerOauth", Value::Object(params)) {
                Ok(result) => {
                    V3Response::json(200, json!({ "kind": "oauth-begin", "result": result }))
                }
                Err(resp) => resp,
            }
        }
        "oauth-wait" => {
            let Some(flow_id) = body.get("flowId").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "flowId is required.");
            };
            let mut params = Map::new();
            params.insert("flowId".to_owned(), json!(flow_id));
            if let Some(loc) = project_location {
                params.insert("projectLocation".to_owned(), loc);
            }
            match ctx.call_supervisor("waitMcpServerOauth", Value::Object(params)) {
                Ok(result) => {
                    V3Response::json(200, json!({ "kind": "oauth-wait", "result": result }))
                }
                Err(resp) => resp,
            }
        }
        "oauth-complete" => {
            let Some(server_id) = body.get("serverId").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "serverId is required.");
            };
            let Some(flow_id) = body.get("flowId").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "flowId is required.");
            };
            let Some(callback_url) = body.get("callbackUrl").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "callbackUrl is required.");
            };
            let server = match resolve_server(&servers, server_id) {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let Some(server_url) = mcp_endpoint_url(&server) else {
                return V3Response::error(
                    400,
                    "mcp_oauth_transport_unsupported",
                    "This MCP server does not support OAuth.",
                );
            };
            let mut params = Map::new();
            params.insert("flowId".to_owned(), json!(flow_id));
            params.insert(
                "callback".to_owned(),
                json!({ "url": callback_url, "serverUrl": server_url }),
            );
            if let Some(loc) = project_location {
                params.insert("projectLocation".to_owned(), loc);
            }
            match ctx.call_supervisor("waitMcpServerOauth", Value::Object(params)) {
                Ok(result) => {
                    V3Response::json(200, json!({ "kind": "oauth-complete", "result": result }))
                }
                Err(resp) => resp,
            }
        }
        "oauth-clear" => {
            let Some(server_id) = body.get("serverId").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "serverId is required.");
            };
            let server = match resolve_server(&servers, server_id) {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let Some(endpoint) = mcp_endpoint_url(&server) else {
                return V3Response::error(
                    400,
                    "mcp_oauth_transport_unsupported",
                    "This MCP server does not support OAuth.",
                );
            };
            let mut params = Map::new();
            params.insert("url".to_owned(), json!(endpoint));
            if let Some(loc) = project_location {
                params.insert("projectLocation".to_owned(), loc);
            }
            match ctx.call_supervisor("clearMcpServerOauth", Value::Object(params)) {
                Ok(_) => V3Response::json(200, json!({ "kind": "oauth-clear" })),
                Err(resp) => resp,
            }
        }
        _ => V3Response::error(400, "invalid_request", "Unknown MCP settings operation."),
    }
}

fn memory_settings(ctx: &V3DispatchContext<'_>) -> Result<MemorySettings, V3Response> {
    let (settings, _) = crate::settings_authority::read_compat_shared_object(ctx.settings, ctx.db)
        .map_err(|_| V3Response::error(500, "database_error", "The host database read failed."))?;
    Ok(MemorySettings::from_shared(&settings))
}

fn handle_memory_catalog(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(action) = body.get("action").and_then(Value::as_str) else {
        return V3Response::error(400, "invalid_request", "action is required.");
    };
    if matches!(action, "status" | "list")
        && let Some(id) = body["projectId"].as_str()
    {
        match db.execute_op("read_project", &json!({ "id": id })) {
            Ok(Value::Null) => return memory_refusal("project_not_found"),
            Ok(_) => {}
            Err(err) => return V3Response::error(400, &err.code, &err.message),
        }
    }
    let mut read = body.clone();
    if matches!(action, "status" | "list") {
        read["repoKey"] = json!(crate::host_memory::repo_key_of(db, &body));
    }
    let res = match action {
        "status" => {
            let settings = match memory_settings(ctx) {
                Ok(settings) => settings,
                Err(resp) => return resp,
            };
            match crate::host_memory::status(db, &settings, &read) {
                Ok(status) => Ok(status),
                Err(message) => return V3Response::error(400, "database_error", &message),
            }
        }
        "list" => db.execute_op("read_memory_entries", &read),
        "save" | "delete" => match edit_memory_catalog(db, action, &body) {
            Ok(result) => match result["refusal"].as_str() {
                Some(refusal) => return memory_refusal(refusal),
                None => Ok(result),
            },
            Err(err) => Err(err),
        },
        // The contract offers clients nothing else: undo, thread modes and
        // suggestions belong to the desktop and to agents.
        _ => {
            return V3Response::error(
                400,
                "invalid_request",
                &format!("Unsupported memory catalog action: {action}"),
            );
        }
    };
    match res {
        Ok(val) => V3Response::json(200, json!({ "action": action, "result": val })),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

/// A save or delete from a client whose copy may be old, checked by the writer
/// against the row it would change.
fn edit_memory_catalog(
    db: &EmbeddedDb,
    action: &str,
    body: &Value,
) -> Result<Value, poracode_hostdb_writer::writer::OpError> {
    let fields = body
        .get("entry")
        .filter(|entry| action == "save" && entry.is_object())
        .unwrap_or(body);
    let mut input = fields.clone();
    input["action"] = json!(action);
    // Project memories follow the repository, so the host names it.
    let repo_key = input["projectId"]
        .as_str()
        .filter(|_| action == "delete" || (input["scope"] == "project" && input["id"].is_null()))
        .and_then(|id| crate::host_memory::repo_key(db, id).ok().flatten());
    input["repoKey"] = json!(repo_key);
    let now = json!(now_iso());
    if action == "save" {
        input["now"] = now;
    } else {
        input["deletedAt"] = now;
        input["recordTombstone"] = json!(true);
    }
    db.execute_op("edit_memory_catalog", &input)
}

fn memory_refusal(refusal: &str) -> V3Response {
    let (status, message) = match refusal {
        "project_not_found" => (404, "Project not found."),
        "memory_not_found" => (404, "Memory not found."),
        "memory_scope_conflict" => (409, "The memory scope has changed."),
        _ => (400, "Choose a valid memory scope."),
    };
    V3Response::error(status, refusal, message)
}

fn handle_memory_sync(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if !body["entries"].is_array() || !body["tombstones"].is_array() {
        return V3Response::error(
            400,
            "invalid_request",
            "Expected memory entries and tombstones.",
        );
    }
    let settings = match memory_settings(ctx) {
        Ok(settings) => settings,
        Err(resp) => return resp,
    };
    if !settings.enabled || !settings.sync_enabled {
        return V3Response::json(
            200,
            json!({"synced":false,"state":{"entries":[],"tombstones":[]}}),
        );
    }
    let Ok(projects) = db.projects() else {
        return V3Response::error(500, "database_error", "The host database read failed.");
    };
    let keys: Map<String, Value> = projects
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|project| {
            let id = project["id"].as_str()?;
            let key =
                crate::native_supervisor::git_workspace::memory_repo_key(&project["location"])?;
            Some((id.to_owned(), Value::String(key)))
        })
        .collect();
    match db.execute_op(
        "sync_memory",
        &json!({ "state": body, "projectRepoKeys": keys }),
    ) {
        Ok(val) => V3Response::json(200, json!({"synced":true,"state":val["state"]})),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

#[cfg(test)]
mod tests;
