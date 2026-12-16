//! Remote-v3 session, ops, profile, settings, and memory route handlers.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use crate::app_controls::{redact_mcp_server, redact_shared_settings};
use crate::auth::{AuthenticatedSession, OPERATOR_SCOPES};
use crate::db::{ProjectNotesSave, SettingsUpdateError, find_forbidden_setting_key};
use crate::http::{launch_plan_json, supervisor_session_json};
use crate::remote_profile;
use poracode_hostdb_writer::writer::now_iso;

use super::{REMOTE_BOUNDED_READS_DECLARATION, V3DispatchContext, V3Request, V3Response};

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
        "host-update" => V3Response::error(
            503,
            "host_update_unavailable",
            "This host cannot update itself remotely.",
        ),
        "host-update-check" => V3Response::error(
            503,
            "host_update_unavailable",
            "This host cannot update itself remotely.",
        ),
        "host-update-install" => V3Response::error(
            503,
            "host_update_unavailable",
            "This host cannot update itself remotely.",
        ),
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
        "agent-profiles-read" => handle_agent_profiles_read(ctx),
        "agent-profiles-command" => handle_agent_profiles_command(req, ctx),
        "memory-catalog" => handle_memory_catalog(req, ctx),
        "memory-sync" => handle_memory_sync(req, ctx),
        _ => V3Response::error(404, "not_found", "Remote endpoint not found."),
    }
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
    V3Response::json(
        200,
        json!({
            "ok": true,
            "uptimeMs": ctx.uptime_ms,
            "ownerGeneration": ctx.owner_generation,
            "requestsTotal": ctx.requests_total,
            "helpers": ctx.helpers.cloned().unwrap_or(Value::Null),
            "schemaVersion": schema_version,
            "dbSchemaVersion": schema_version,
            "activeWebSocketConnections": ctx.ws_active,
            "websocketConnections": ctx.ws_active,
            "wsConnections": ctx.ws_active,
        }),
    )
}

fn handle_environment(ctx: &V3DispatchContext<'_>) -> V3Response {
    let schema_version = ctx.db.map_or(0, |db| db.schema_version());
    V3Response::json(
        200,
        json!({
            "protocolVersion": crate::REMOTE_PROTOCOL_VERSION,
            "kind": crate::HELPER_NAME,
            "runtime": crate::HELPER_NAME,
            "hostMode": "helper",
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
            "capabilities": {
                "boundedReads": { "versions": [1] },
                "catalogMutations": { "versions": [1] },
                "projectCommandResults": { "versions": [1] },
                "threadConversationReads": { "versions": [1] },
                "threadTransfer": { "versions": [1] },
                "runtimeHistoryNotices": { "versions": [1] },
                "memoryCatalog": { "versions": [1] },
                "threadRuntimeSelection": { "versions": [1] },
            },
            "hostdCapabilities": crate::CAPABILITIES,
            "eventEpoch": ctx.events.epoch(),
            "eventSeq": ctx.events.current_seq(),
            "schemaVersion": schema_version,
        }),
    )
}

fn handle_forward_enter(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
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
    if let Some(bridge) = ctx.supervisor_bridge {
        match bridge.request(
            "beginForwardEnter",
            json!({ "forwardId": forward_id, "token": token }),
        ) {
            Ok(res) => {
                if let Some(url) = res.get("exchangeUrl").and_then(Value::as_str) {
                    return V3Response::redirect(url);
                }
            }
            Err(_) => {
                return V3Response::html(
                    400,
                    "<html><body>Forward entry token expired or invalid.</body></html>".to_owned(),
                );
            }
        }
    }
    V3Response::error(
        503,
        "forward_browser_unavailable",
        "Browser forwarding requires a configured forward origin on this host.",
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
    let query_text = req
        .query_param("query")
        .or_else(|| req.query_param("q"))
        .unwrap_or("")
        .trim();
    if query_text.is_empty() {
        return V3Response::error(
            400,
            "invalid_search_query",
            "Conversation search requires a non-empty query.",
        );
    }
    let mut query_obj = Map::new();
    query_obj.insert("query".to_owned(), json!(query_text));
    if let Some(pid) = req.query_param("projectId").filter(|s| !s.is_empty()) {
        query_obj.insert("projectId".to_owned(), json!(pid));
    }
    if let Some(inc) = req.query_param("includeArchived").filter(|s| !s.is_empty()) {
        query_obj.insert("includeArchived".to_owned(), json!(inc));
    }
    if let Some(cur) = req.query_param("cursor").filter(|s| !s.is_empty()) {
        query_obj.insert("cursor".to_owned(), json!(cur));
    }
    if let Some(limit) = req.query_i64("limit") {
        query_obj.insert("limit".to_owned(), json!(limit));
    }
    if let Some(ver) = req.query_i64("version") {
        query_obj.insert("version".to_owned(), json!(ver));
    }
    match db.execute_op(
        "read_conversation_search",
        &json!({ "query": Value::Object(query_obj) }),
    ) {
        Ok(val) => V3Response::json(200, val),
        Err(err) if err.code == "invalid_search_cursor" || err.message.contains("cursor") => {
            V3Response::error(400, "invalid_search_cursor", &err.message)
        }
        Err(_) => match db.search_conversations(query_text) {
            Ok(val) => V3Response::json(200, val),
            Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
        },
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
        let status = if kind == "catalog-cursor" { 400 } else { 503 };
        let code = if kind == "catalog-cursor" {
            "invalid_cursor"
        } else {
            "catalog_item_too_large"
        };
        let mut err = serde_json::Map::new();
        err.insert(
            "error".to_owned(),
            json!({ "code": code, "message": message }),
        );
        err.insert("code".to_owned(), json!(code));
        err.insert("message".to_owned(), json!(message));
        err.insert("$poracodeReadFailure".to_owned(), failure.clone());
        return V3Response::json(status, Value::Object(err));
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

fn handle_shell_snapshot(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    if req.query_param("reads") == Some(REMOTE_BOUNDED_READS_DECLARATION) {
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
        let seq = i64::try_from(ctx.events.current_seq()).unwrap_or(i64::MAX);
        let epoch = ctx.events.epoch();
        let projection = json!({
            "seq": seq,
            "snapshotEpoch": epoch,
            "gitSummaries": {},
        });
        return match db.execute_op(
            "read_catalog_shell",
            &json!({
                "projection": projection,
                "negotiation": negotiation,
            }),
        ) {
            Ok(val) => map_catalog_read_result(val, true, req.header("if-none-match")),
            Err(err) => V3Response::error(400, &err.code, &err.message),
        };
    }

    match db.snapshot() {
        Ok(mut val) => {
            attach_git_summaries(&mut val, ctx);
            V3Response::json(200, val)
        }
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

fn attach_git_summaries(snapshot: &mut Value, ctx: &V3DispatchContext<'_>) {
    let Some(durable) = ctx.durable else {
        return;
    };
    let Some(threads) = snapshot.get("threads").and_then(Value::as_array) else {
        return;
    };
    let ids: Vec<&str> = threads
        .iter()
        .filter_map(|t| t.get("id").and_then(Value::as_str))
        .collect();
    if ids.is_empty() {
        return;
    }
    let summaries = durable.git_summaries_for(&ids);
    if let Some(obj) = snapshot.as_object_mut() {
        obj.insert("gitSummariesByThread".to_owned(), summaries);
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

fn handle_agent_statuses(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let omit_slash = req
        .query_param("slashCommands")
        .is_some_and(|v| v == "0" || v == "false");
    if let Some(bridge) = ctx.supervisor_bridge {
        return match bridge.request(
            "getAgentStatuses",
            json!({ "omitSlashCommands": omit_slash }),
        ) {
            Ok(val) => V3Response::json(200, val),
            Err(err) => V3Response::error(
                502,
                "supervisor_bridge_error",
                &format!("Supervisor request failed: {err}"),
            ),
        };
    }
    let sessions: Vec<Value> = ctx
        .supervisor_sessions
        .map(|reg| reg.list().iter().map(supervisor_session_json).collect())
        .unwrap_or_default();
    V3Response::json(
        200,
        json!({
            "statuses": [],
            "sessions": sessions,
            "slashCommandsOmitted": omit_slash,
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
    if let Some(bridge) = ctx.supervisor_bridge {
        return match bridge.request("getAgentSlashCommands", json!({ "kind": kind })) {
            Ok(val) => V3Response::json(200, val),
            Err(err) => V3Response::error(
                502,
                "supervisor_bridge_error",
                &format!("Supervisor request failed: {err}"),
            ),
        };
    }
    if let Some(dispatcher) = ctx.provider_dispatcher
        && let Ok(plan) = dispatcher.resolve(kind)
    {
        return V3Response::json(
            200,
            json!({
                "kind": kind,
                "commands": [],
                "plan": launch_plan_json(&plan),
            }),
        );
    }
    V3Response::json(200, json!({ "kind": kind, "commands": [] }))
}

fn handle_host_describe(_ctx: &V3DispatchContext<'_>) -> V3Response {
    V3Response::json(
        200,
        json!({
            "capabilities": {
                "ssh": true,
                "browserPanel": false,
                "chromeBridge": false,
                "computerUse": false,
                "nativeSecrets": false,
                "portForward": true,
                "autoUpdate": false,
                "osNotifications": false,
            },
        }),
    )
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
    match db.project_notes(project_id) {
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
    let auth = match ctx.require_auth() {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let sessions = auth.list_sessions(|_| false);
    V3Response::json(
        200,
        json!({
            "desktopId": ctx.desktop_id,
            "label": ctx.host_label,
            "devices": sessions,
        }),
    )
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
    match db.execute_op(op, &body) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

fn handle_profile_identity(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(base_dir) = ctx.base_dir else {
        return V3Response::json(
            200,
            json!({
                "desktopId": ctx.desktop_id,
                "label": body.get("label").and_then(Value::as_str).unwrap_or(ctx.host_label),
            }),
        );
    };
    let label = body
        .get("label")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(ctx.host_label);
    match remote_profile::identity(base_dir, label) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(500, "profile_identity_error", &err),
    }
}

fn handle_settings_read(ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    match db.settings() {
        Ok(doc) => {
            let raw = doc.get("settings").cloned().unwrap_or_else(|| json!({}));
            V3Response::json(
                200,
                json!({
                    "settings": redact_shared_settings(&raw),
                    "version": doc.get("version").cloned().unwrap_or(json!(0)),
                    "settingsVersion": doc.get("settingsVersion").cloned().unwrap_or(json!(0)),
                }),
            )
        }
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

fn handle_settings_write(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(body_map) = body.as_object() else {
        return V3Response::error(400, "invalid_settings", "Settings must be a JSON object.");
    };
    let expected = body_map
        .get("expectedVersion")
        .or_else(|| body_map.get("version"))
        .and_then(Value::as_i64);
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
    if let Some(forbidden) = find_forbidden_setting_key(&patch) {
        return V3Response::error(
            400,
            "forbidden_setting_key",
            &format!("Settings key '{forbidden}' is forbidden."),
        );
    }
    match db.update_shared_settings(&patch, expected, ctx.events) {
        Ok((merged, version)) => V3Response::json(
            200,
            json!({
                "settings": redact_shared_settings(&merged),
                "version": version,
                "settingsVersion": version,
            }),
        ),
        Err(SettingsUpdateError::Conflict { current_version }) => V3Response::error(
            409,
            "settings_conflict",
            &format!("Settings version conflict; current version is {current_version}."),
        ),
        Err(SettingsUpdateError::Invalid(msg)) => V3Response::error(400, "invalid_settings", &msg),
    }
}

fn handle_mcp_settings_read(ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    match db.settings() {
        Ok(doc) => {
            let servers = doc
                .pointer("/settings/mcpServers")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().map(redact_mcp_server).collect::<Vec<_>>())
                .unwrap_or_default();
            V3Response::json(200, json!({ "globalServers": servers, "projects": [] }))
        }
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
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
    let servers = body.get("servers").cloned().unwrap_or_else(|| json!([]));
    match db.update_shared_settings(&json!({ "mcpServers": servers }), None, ctx.events) {
        Ok((merged, _)) => {
            let redacted = merged
                .get("mcpServers")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().map(redact_mcp_server).collect::<Vec<_>>())
                .unwrap_or_default();
            V3Response::json(200, json!({ "globalServers": redacted, "projects": [] }))
        }
        Err(SettingsUpdateError::Conflict { .. }) => {
            V3Response::error(409, "settings_conflict", "Settings version conflict.")
        }
        Err(SettingsUpdateError::Invalid(msg)) => V3Response::error(400, "invalid_request", &msg),
    }
}

fn handle_mcp_settings_operation(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(kind) = body.get("kind").and_then(Value::as_str) else {
        return V3Response::error(400, "invalid_request", "kind is required.");
    };
    let method = match kind {
        "probe" => "probeMcpServer",
        "oauth-status" => "getMcpOauthStatus",
        "oauth-begin" => "beginMcpServerOauth",
        "oauth-wait" | "oauth-complete" => "waitMcpServerOauth",
        "oauth-clear" => "clearMcpServerOauth",
        _ => return V3Response::error(400, "invalid_request", "Unknown MCP settings operation."),
    };
    match ctx.call_supervisor(method, body.clone()) {
        Ok(result) => V3Response::json(200, json!({ "kind": kind, "result": result })),
        Err(resp) => resp,
    }
}

fn handle_agent_profiles_read(ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    match db.settings() {
        Ok(doc) => {
            let profiles = doc
                .pointer("/settings/agentInstances")
                .cloned()
                .unwrap_or_else(|| json!({}));
            V3Response::json(200, json!({ "profiles": profiles }))
        }
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

fn handle_agent_profiles_command(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match ctx.call_supervisor("manageModelProviders", body) {
        Ok(val) => V3Response::json(200, val),
        Err(resp) => resp,
    }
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
    let res = match action {
        "status" => db.execute_op("read_memory_status", &body),
        "list" => db.execute_op("list_memory_entries", &body),
        "save" => db.execute_op("save_user_memory", &body),
        "delete" => db.execute_op("delete_memory_entry", &body),
        "thread-mode" => db.execute_op("set_memory_thread_state", &body),
        "suggestions" => db.execute_op("read_memory_suggestions", &body),
        "undo" => db.execute_op("undo_memory_dream", &body),
        _ => {
            return V3Response::error(
                400,
                "invalid_request",
                &format!("Unsupported memory catalog action: {action}"),
            );
        }
    };
    match res {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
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
    match db.execute_op("merge_memory_sync_state", &json!({ "state": body })) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}
