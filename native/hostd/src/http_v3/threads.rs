//! Remote-v3 thread, history, terminal, runtime-gap, and thread-transfer route handlers.

use std::collections::{BTreeMap, HashSet};

use base64::Engine as _;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::auth::AuthenticatedSession;
use poracode_hostdb_writer::writer::now_iso;

use super::session::{map_catalog_read_result, resolve_catalog_caps, strip_null_keys};
use super::{
    REMOTE_BOUNDED_READS_DECLARATION, RUNTIME_HISTORY_NOTICES_DECLARATION, V3DispatchContext,
    V3Request, V3Response,
};

const HISTORY_RESUME_REPLAY_MAX_WIRE_BYTES: usize = 1024 * 1024;

fn history_projection(req: &V3Request<'_>, detail: bool) -> Result<(bool, bool), V3Response> {
    let reads = req.query_param("reads");
    let projection = req.query_param("projection");
    let defer = req.query_param("deferBodies");
    if projection.is_some_and(|p| p != "details-v1")
        || (projection.is_some() && !detail && reads != Some(REMOTE_BOUNDED_READS_DECLARATION))
    {
        return Err(V3Response::error(
            400,
            "invalid_history_projection",
            "Compact history requires bounded reads.",
        ));
    }
    if defer.is_some_and(|d| d != "file_change") || (defer.is_some() && projection.is_none()) {
        return Err(V3Response::error(
            400,
            "invalid_history_defer_bodies",
            "Body deferral requires the compact history projection.",
        ));
    }
    Ok((projection.is_some(), defer.is_some()))
}

fn history_items_limit(req: &V3Request<'_>, bounded: bool) -> Result<i64, V3Response> {
    let limit = match req.query_param("limit") {
        None if bounded => Some(500),
        Some(raw)
            if !bounded || (!raw.starts_with('0') && raw.bytes().all(|b| b.is_ascii_digit())) =>
        {
            raw.parse::<i64>().ok()
        }
        _ => None,
    };
    limit.filter(|n| (1..=500).contains(n)).ok_or_else(|| {
        V3Response::error(
            400,
            if bounded {
                "invalid_thread_limit"
            } else {
                "invalid_request"
            },
            "limit must be an integer between 1 and 500.",
        )
    })
}

fn encode_completed_turn_cursor(idx: i64) -> String {
    let json = format!("{{\"i\":{idx}}}");
    format!(
        "ct1.{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json.as_bytes())
    )
}

fn decode_completed_turn_cursor(raw: &str) -> Option<i64> {
    if raw.len() > 4096 {
        return None;
    }
    let rest = raw.strip_prefix("ct1.")?;
    if let Ok(decoded) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(rest.as_bytes())
        && let Ok(val) = serde_json::from_slice::<Value>(&decoded)
        && let Some(idx) = val.get("i").and_then(Value::as_i64)
        && (0..=9_007_199_254_740_991).contains(&idx)
    {
        return Some(idx);
    }
    None
}

/// Dispatch one route in the `Threads` group.
pub fn handle(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    if route_id == "thread-item-presentations"
        || (route_id.starts_with("thread-history") || route_id == "thread-turns")
            && (req.query_param("reads").is_some() || route_id == "thread-history-item")
    {
        if matches!(route_id, "thread-history-item" | "thread-turns")
            && let Err(resp) = history_projection(req, route_id == "thread-history-item")
        {
            return resp;
        }
        const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
        for (name, code, max) in [
            ("maxBytes", "invalid_max_bytes", MAX_SAFE_INTEGER),
            (
                "maxDecodeBytes",
                "invalid_max_decode_bytes",
                MAX_SAFE_INTEGER,
            ),
            ("completedTurnsLimit", "invalid_completed_turns_limit", 500),
            ("targetTimelineEntryCount", "invalid_request", 100),
        ] {
            if name == "targetTimelineEntryCount"
                && !matches!(route_id, "thread-history" | "thread-history-items")
            {
                continue;
            }
            if let Some(raw) = req.query_param(name)
                && (raw.starts_with('0')
                    || !raw.bytes().all(|b| b.is_ascii_digit())
                    || !raw.parse::<u64>().is_ok_and(|n| (1..=max).contains(&n)))
            {
                return V3Response::error(
                    400,
                    code,
                    &format!("{name} must be an integer between 1 and {max}."),
                );
            }
        }
    }
    match route_id {
        "thread-list" => handle_thread_list(req, ctx),
        "cross-host-read-relay-register" => handle_cross_host_relay_register(req, ctx, session),
        "thread-item-presentations" => handle_item_presentations(req, ctx, params),
        "thread-agent-vision" => handle_agent_vision(req, ctx, params),
        "thread-history-changes" => handle_history_changes(req, ctx, params),
        "thread-history-item" => handle_history_item(req, ctx, params),
        "thread-history-prompts" => handle_history_prompts(req, ctx, params),
        "thread-history-conversation" => handle_history_items(req, ctx, params, true),
        "thread-history-items" => handle_history_items(req, ctx, params, false),
        "thread-history" => handle_thread_history(req, ctx, params),
        "thread-turns" => handle_thread_turns(req, ctx, params),
        "thread-start-existing" | "thread-runtime-start" => {
            handle_thread_start_existing(req, ctx, session, route_id == "thread-runtime-start")
        }
        "terminal-start" => handle_terminal_start(req, ctx),
        "thread-runtime-truncate" => handle_runtime_truncate(req, ctx, params),
        "thread-checkpoint-revert" => handle_checkpoint_revert(req, ctx, params, session),
        "thread-command" | "thread-runtime-command" => handle_thread_command(
            req,
            ctx,
            params,
            session,
            route_id == "thread-runtime-command",
        ),
        "thread-send" => handle_thread_send(req, ctx, params, session),
        "thread-interrupt" => forward_thread_post(req, ctx, params, "interruptThread"),
        "thread-goal" => forward_thread_post(req, ctx, params, "controlThreadGoal"),
        "thread-close" => forward_thread_post(req, ctx, params, "closeThread"),
        "thread-steer-set" => forward_thread_post(req, ctx, params, "setPendingSteer"),
        "thread-steer-clear" => forward_thread_post(req, ctx, params, "clearPendingSteer"),
        "terminal-write" => forward_thread_post(req, ctx, params, "writeTerminal"),
        "terminal-resize" => forward_thread_post(req, ctx, params, "resizeTerminal"),
        "terminal-close" => forward_thread_post(req, ctx, params, "closeThread"),
        "request-resolve" => forward_thread_post(req, ctx, params, "resolveThreadServerRequest"),
        "thread-runtime-gap" => handle_runtime_gap(req, ctx, params),
        "thread-runtime-gap-acknowledge" => handle_runtime_gap_ack(req, ctx, params, session),
        "thread-transfer-command" => handle_transfer_command(req, ctx),
        "thread-transfer-upload" => handle_transfer_upload(req, ctx, params),
        _ => V3Response::error(404, "not_found", "Remote endpoint not found."),
    }
}

pub(crate) fn handle_thread_list_response(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
) -> V3Response {
    handle_thread_list(req, ctx)
}

fn handle_thread_list(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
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
        let mode = req.query_param("mode").unwrap_or("page");
        let order = req.query_param("order").unwrap_or("manual");
        let limit = req.query_i64("limit").unwrap_or(100);
        let summaries = req
            .query_param("summaries")
            .is_some_and(|sum| sum == "1" || sum == "true");
        let negotiation = json!({
            "caps": super::session::resolve_catalog_caps(req),
            "mode": mode,
            "order": order,
            "limit": limit,
            "summaries": summaries,
            "inventoryIds": mode == "inventory" && req.query_param("inventoryIds") == Some("v1"),
        });
        let cursor = req
            .query_param("cursor")
            .map(|s| json!(s))
            .unwrap_or(Value::Null);
        return match db.catalog_thread_page_with_git(
            &json!({
                "negotiation": negotiation,
                "projection": {},
                "cursor": cursor,
            }),
            &|ids| ctx.supplemental_git_summaries(ids),
        ) {
            Ok(val) => super::session::map_catalog_read_result(val, false, None),
            Err(err) => V3Response::error(400, &err.code, &err.message),
        };
    }

    let limit = req.query_i64("limit").unwrap_or(100).clamp(1, 200);
    let mut query = Map::new();
    query.insert("limit".to_owned(), json!(limit));
    if let Some(cursor) = req.query_param("cursor").filter(|s| !s.is_empty()) {
        query.insert("cursor".to_owned(), json!(cursor));
    }
    if let Some(project_id) = req.query_param("projectId").filter(|s| !s.is_empty()) {
        query.insert("projectId".to_owned(), json!(project_id));
    }
    match db.execute_op(
        "read_legacy_thread_catalog",
        &json!({ "query": Value::Object(query) }),
    ) {
        Ok(val) => {
            if val.get("$poracodeReadFailure").is_some() {
                return map_catalog_read_result(val, false, None);
            }
            let mut threads = val
                .get("threads")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for thread in &mut threads {
                strip_null_keys(thread);
            }
            let summaries = val
                .get("summaries")
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| json!({}));
            let next_cursor = val.get("nextCursor").cloned().unwrap_or(Value::Null);
            let ids: Vec<&str> = threads
                .iter()
                .filter_map(|t| t.get("id").and_then(Value::as_str))
                .collect();
            let git_summaries = if ids.is_empty() {
                json!({})
            } else {
                ctx.supplemental_git_summaries(&ids)
            };
            V3Response::json(
                200,
                json!({
                    "threads": threads,
                    "runtimeSummariesByThread": summaries,
                    "gitSummariesByThread": git_summaries,
                    "nextCursor": next_cursor,
                }),
            )
        }
        Err(err) => V3Response::error(400, "invalid_thread_cursor", &err.message),
    }
}

fn handle_cross_host_relay_register(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    if req.body.len() > 8_192 {
        return V3Response::error(413, "request_body_too_large", "Request body is too large.");
    }
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let session_id = session.map(|s| s.session_id.as_str()).unwrap_or("");
    match ctx.events.relay.register(session_id, body) {
        Some(reference) => V3Response::json(200, json!({"ok":true,"reference":reference})),
        None => V3Response::error(
            409,
            "relay_registration_refused",
            "Cross-host read relay registration was refused.",
        ),
    }
}

fn handle_item_presentations(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !db.thread_exists(thread_id) {
        return V3Response::error(404, "thread_not_found", "Thread not found.");
    }
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if req.query_param("notices") != Some("v1") {
        return V3Response::error(
            400,
            "invalid_notices_capability",
            "Item presentations require notices=v1.",
        );
    }
    if let Err(resp) = check_runtime_notice_gate(db, thread_id, true) {
        return resp;
    }
    let invalid = || V3Response::error(400, "invalid_request", "Invalid presentation request.");
    let Some(version @ 1..=5) = body["version"].as_u64() else {
        return invalid();
    };
    let Some(items) = body["items"]
        .as_array()
        .filter(|items| (1..=32).contains(&items.len()))
    else {
        return invalid();
    };
    let mut ids = Vec::with_capacity(items.len());
    for item in items {
        let Some(id) = item["itemId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 512)
        else {
            return invalid();
        };
        if !item["inputDigest"].as_str().is_some_and(|s| {
            s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        }) {
            return invalid();
        }
        if ids.contains(&id) {
            return V3Response::error(
                400,
                "invalid_presentation_request",
                "Presentation item ids must be distinct.",
            );
        }
        ids.push(id);
    }
    let sources = match db.execute_op(
        "read_presentation_sources",
        &json!({
            "threadId": thread_id, "itemIds": ids, "commands": version == 1
        }),
    ) {
        Ok(Value::Array(rows)) if rows.len() == ids.len() => rows,
        Ok(_) => return V3Response::error(500, "database_error", "Incomplete presentation batch."),
        Err(err) => return V3Response::error(400, &err.code, &err.message),
    };
    let entries: Vec<_> = items
        .iter()
        .zip(&sources)
        .map(|(item, source)| super::presentation::project(version, item, source))
        .collect();
    let response = json!({"version":version,"items":entries});
    if !history_fits(&response.to_string(), &resolve_catalog_caps(req)) {
        return V3Response::error(
            413,
            "presentation_too_large",
            "Presentation exceeds the negotiated response budget.",
        );
    }
    V3Response::json(200, response)
}

fn handle_agent_vision(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !db.thread_exists(thread_id) {
        return V3Response::error(404, "not_found", "Thread not found.");
    }
    let preview = req.query_param("preview") != Some("0");
    let streaming = req.query_param("streaming") == Some("1");
    let attached_cu = ctx.native_supervisor.and_then(|sup| sup.computer_use());
    let cu = ctx.computer_use.or(attached_cu.as_deref());
    if let Some(service) = cu
        && let Some(val) = service.read_vision(thread_id, preview, streaming)
    {
        return V3Response::json(200, val);
    }
    if let Some(Ok(val)) = ctx.call_native_request(
        "agent-vision",
        json!({ "threadId": thread_id, "preview": preview, "streaming": streaming }),
    ) {
        return V3Response::json(200, val);
    }
    if let Some(Ok(val)) = ctx.call_supervisor_opt(
        "readAgentVision",
        json!({ "threadId": thread_id, "preview": preview, "streaming": streaming }),
    ) {
        return V3Response::json(200, val);
    }
    V3Response::json(200, Value::Null)
}

fn parse_notices_declaration(req: &V3Request<'_>) -> Result<bool, V3Response> {
    match req.query_param("notices") {
        None => Ok(false),
        Some(RUNTIME_HISTORY_NOTICES_DECLARATION) => Ok(true),
        Some(_) => Err(V3Response::error(
            400,
            "invalid_notices_capability",
            "notices must be \"v1\" when present.",
        )),
    }
}

pub(crate) fn check_runtime_notice_gate(
    db: &crate::db::EmbeddedDb,
    thread_id: &str,
    notices_declared: bool,
) -> Result<Option<Value>, V3Response> {
    let (gap, notice) = match db.read_runtime_gap_and_notice(thread_id) {
        Ok(pair) => pair,
        Err(_) => {
            return Err(V3Response::error(
                503,
                "persistence_unavailable",
                "Runtime history status is unavailable.",
            ));
        }
    };
    if gap.is_some() {
        return Err(V3Response::error(
            503,
            "persistence_contaminated",
            "Thread has an unacknowledged runtime history gap; acknowledge the gap before reading.",
        ));
    }
    if notice.is_some() && !notices_declared {
        return Err(V3Response::error(
            409,
            "runtime_history_notice_unsupported",
            "This thread has an acknowledged history gap; only a client that declares notices=v1 can read it.",
        ));
    }
    Ok(notice)
}

fn handle_history_changes(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if let Some(supervisor) = ctx.native_supervisor {
        supervisor.flush_runtime_events(thread_id);
    }
    let notices_declared = match parse_notices_declaration(req) {
        Ok(flag) => flag,
        Err(resp) => return resp,
    };
    if let Err(resp) = history_projection(req, false) {
        return resp;
    }
    if req.query_param("reads") != Some(REMOTE_BOUNDED_READS_DECLARATION) || !notices_declared {
        return V3Response::error(
            400,
            "invalid_reads_request",
            "Invalid history resume query.",
        );
    }
    let Some(cursor) = req
        .query_param("cursor")
        .filter(|c| !c.is_empty() && c.len() <= 4096)
    else {
        return V3Response::error(
            400,
            "invalid_reads_request",
            "Invalid history resume query.",
        );
    };
    let after_seq = match req.query_param("afterSeq") {
        None => 0u64,
        Some(raw) => match raw.parse::<u64>() {
            Ok(v) => v,
            Err(_) => {
                return V3Response::error(
                    400,
                    "invalid_reads_request",
                    "Invalid history resume query.",
                );
            }
        },
    };
    if let Some(target_raw) = req.query_param("targetTimelineEntryCount")
        && !matches!(target_raw.parse::<i64>(), Ok(1..=100))
    {
        return V3Response::error(
            400,
            "invalid_reads_request",
            "Invalid history resume query.",
        );
    }
    if !db.thread_exists(thread_id) {
        return V3Response::error(404, "thread_not_found", "Thread not found.");
    }
    let runtime_notice = match check_runtime_notice_gate(db, thread_id, notices_declared) {
        Ok(notice) => notice,
        Err(resp) => return resp,
    };
    let caps = resolve_catalog_caps(req);
    let max_wire = caps
        .get("maxWireBytes")
        .and_then(Value::as_i64)
        .unwrap_or(32 * 1024 * 1024) as usize;
    let max_decode = caps
        .get("maxDecodeBytes")
        .and_then(Value::as_i64)
        .unwrap_or(64 * 1024 * 1024) as usize;
    let turns_limit = req.query_i64("completedTurnsLimit").unwrap_or(200);
    let snapshot_seq = ctx.events.remote_seq();
    if runtime_notice.is_none()
        && let Ok(Some(stamp)) = db.thread_history_replay_stamp(thread_id)
        && let Some(replay) = ctx.events.read_thread_history_replay(
            thread_id,
            cursor,
            snapshot_seq,
            after_seq,
            &stamp,
        )
        && let Ok(Some(mut data)) = db.thread_history_resume_data(thread_id, turns_limit)
    {
        let current_notice = check_runtime_notice_gate(db, thread_id, notices_declared);
        if let Ok(Some(current_stamp)) = db.thread_history_replay_stamp(thread_id)
            && current_stamp == stamp
            && ctx
                .events
                .is_thread_history_replay_current(thread_id, &replay.generation)
            && matches!(current_notice, Ok(None))
        {
            if let Some(thread) = data.get_mut("thread") {
                strip_null_keys(thread);
            }
            let more = data.get("more").and_then(Value::as_bool).unwrap_or(false);
            let oldest_idx = data.get("oldestIdx").and_then(Value::as_i64);
            let next_turn_cursor = match (more, oldest_idx) {
                (true, Some(idx)) => Value::String(encode_completed_turn_cursor(idx)),
                _ => Value::Null,
            };
            #[derive(serde::Serialize)]
            struct ReplayPayload {
                #[serde(flatten)]
                metadata: Value,
                batches: Vec<crate::events::ThreadReplayBatch>,
            }
            let mut metadata = json!({
                "kind": "events",
                "snapshotSeq": snapshot_seq,
                "runtimeResumeCursor": replay.cursor,
                "completedTurns": data.get("turns").cloned().unwrap_or_else(|| json!([])),
                "completedTurnsNextCursor": next_turn_cursor,
                "contextUsage": data.get("contextUsage").cloned().unwrap_or(Value::Null),
                "backgroundTasks": ctx.native_supervisor.map(|n| n.thread_sessions().read_thread_background_tasks(thread_id)).unwrap_or_default(),
                "followUpQueue": read_live_follow_up_queue(ctx, thread_id),
            });
            if let Some(fields) = metadata.as_object_mut() {
                fields.extend(history_thread_fields(ctx, thread_id, data["thread"].take()));
            }
            let payload = ReplayPayload {
                metadata,
                batches: replay.batches,
            };
            if let Ok(serialized) = serde_json::to_string(&payload) {
                let wire_bytes = serialized.len();
                let decode_bytes = serialized.encode_utf16().count().saturating_mul(2);
                if wire_bytes <= HISTORY_RESUME_REPLAY_MAX_WIRE_BYTES
                    && wire_bytes <= max_wire
                    && decode_bytes <= max_decode
                {
                    return V3Response::binary(
                        200,
                        "application/json",
                        serialized.into_bytes(),
                        Some("no-store"),
                        Vec::new(),
                    );
                }
            }
        }
    }

    let mut snapshot_resp = handle_thread_history(req, ctx, params);
    if snapshot_resp.status != 200 {
        return snapshot_resp;
    }
    // The history handler already serialized this JSON. Wrap it without
    // materializing and serializing another copy of the transcript.
    const PREFIX: &[u8] = br#"{"kind":"snapshot","snapshot":"#;
    let body = &mut snapshot_resp.body;
    let len = body.len();
    body.resize(len + PREFIX.len() + 1, b'}');
    body.copy_within(..len, PREFIX.len());
    body[..PREFIX.len()].copy_from_slice(PREFIX);
    snapshot_resp
}

fn handle_history_item(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let item_id = match V3DispatchContext::path_param(params, "itemId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if let Some(supervisor) = ctx.native_supervisor {
        supervisor.flush_runtime_events(thread_id);
    }
    let notices_declared = match parse_notices_declaration(req) {
        Ok(flag) => flag,
        Err(resp) => return resp,
    };
    if let Err(resp) = check_runtime_notice_gate(db, thread_id, notices_declared) {
        return resp;
    }
    let caps = resolve_catalog_caps(req);
    match db.execute_op(
        "read_history_detail",
        &json!({
            "threadId": thread_id,
            "itemId": item_id,
            "caps": caps,
        }),
    ) {
        Ok(Value::Null) => {
            if !db.thread_exists(thread_id) {
                V3Response::error(404, "thread_not_found", "Thread not found.")
            } else {
                V3Response::error(404, "runtime_item_not_found", "History item not found.")
            }
        }
        Ok(val) if val.get("$poracodeReadFailure").is_some() => {
            map_catalog_read_result(val, false, None)
        }
        Ok(val) => {
            V3Response::serialized_json(200, poracode_hostdb_writer::js_json::json_string(&val))
        }
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

fn handle_history_prompts(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if let Some(supervisor) = ctx.native_supervisor {
        supervisor.flush_runtime_events(thread_id);
    }
    let notices_declared = match parse_notices_declaration(req) {
        Ok(flag) => flag,
        Err(resp) => return resp,
    };
    if let Err(resp) = check_runtime_notice_gate(db, thread_id, notices_declared) {
        return resp;
    }
    match db.thread_prompt_index(thread_id) {
        Ok(Some(val)) => V3Response::json(200, val),
        Ok(None) => V3Response::error(404, "thread_not_found", "Thread not found."),
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

fn handle_history_items(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    conversation_only: bool,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if let Some(supervisor) = ctx.native_supervisor {
        supervisor.flush_runtime_events(thread_id);
    }
    let notices_declared = match parse_notices_declaration(req) {
        Ok(flag) => flag,
        Err(resp) => return resp,
    };
    let (compact_details, defer_files) = match history_projection(req, false) {
        Ok(projection) => projection,
        Err(resp) => return resp,
    };
    if conversation_only && req.query_param("reads") != Some(REMOTE_BOUNDED_READS_DECLARATION) {
        return V3Response::error(
            400,
            "invalid_reads_capability",
            "Conversation history requires bounded reads.",
        );
    }
    if !db.thread_exists(thread_id) {
        return V3Response::error(404, "thread_not_found", "Thread not found.");
    }
    let limit = match history_items_limit(req, req.query_param("reads").is_some()) {
        Ok(limit) => limit,
        Err(resp) => return resp,
    };
    let before = req
        .query_i64("beforePosition")
        .or_else(|| req.query_i64("beforeSeq"));
    if req.query_param("beforePosition").is_some() && !before.is_some_and(|n| n >= 0)
        || req.query_param("targetTimelineEntryCount").is_some()
            && !req
                .query_i64("targetTimelineEntryCount")
                .is_some_and(|n| (1..=100).contains(&n))
    {
        return V3Response::error(400, "invalid_request", "Invalid history page bounds.");
    }
    let runtime_notice = match check_runtime_notice_gate(db, thread_id, notices_declared) {
        Ok(notice) => notice,
        Err(resp) => return resp,
    };

    if let Some(reads) = req.query_param("reads") {
        if reads != REMOTE_BOUNDED_READS_DECLARATION {
            return V3Response::error(
                400,
                "invalid_reads_capability",
                "reads must be \"bounded-v1\" when present.",
            );
        }
        let mut op_params = json!({
            "input": {
                "threadId": thread_id,
                "limit": limit,
                "beforePosition": before,
                "conversationOnly": conversation_only,
            },
            "caps": resolve_catalog_caps(req),
            "compactDetails": compact_details,
            "deferFileChangeBodies": defer_files,
        });
        if let Some(target) = req.query_i64("targetTimelineEntryCount") {
            op_params["input"]["targetTimelineEntryCount"] = json!(target);
        }
        if let Some(notice) = runtime_notice
            && let Some(obj) = op_params.as_object_mut()
        {
            obj.insert("runtimeNotice".to_owned(), notice);
        }
        return match db.execute_op("read_bounded_history_items", &op_params) {
            Ok(val) => map_catalog_read_result(val, false, None),
            Err(err) => V3Response::error(400, &err.code, &err.message),
        };
    }
    let limit_usize = usize::try_from(limit).unwrap_or(50);
    match db.thread_history_items_page(thread_id, limit_usize, before) {
        Ok(Some(mut val)) => {
            if let Some(items) = val.get_mut("items").and_then(Value::as_array_mut) {
                for item in items {
                    if let Some(fields) = item.as_object_mut() {
                        fields.retain(|_, v| !v.is_null());
                    }
                }
            }
            if let Some(notice) = runtime_notice
                && let Some(obj) = val.as_object_mut()
            {
                obj.insert("runtimeNotice".to_owned(), notice);
            }
            V3Response::json(200, val)
        }
        Ok(None) => V3Response::error(404, "thread_not_found", "Thread not found."),
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

fn map_completed_turns(raw: Option<&Value>) -> Vec<Value> {
    let Some(items) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .rev()
        .map(|turn| {
            let mut obj = Map::new();
            if let Some(started_at) = turn.get("startedAt") {
                obj.insert("startedAt".to_owned(), started_at.clone());
            }
            if let Some(ended_at) = turn.get("endedAt") {
                obj.insert("endedAt".to_owned(), ended_at.clone());
            }
            obj.insert(
                "anchorItemId".to_owned(),
                turn.get("anchorItemId").cloned().unwrap_or(Value::Null),
            );
            Value::Object(obj)
        })
        .collect()
}

fn history_sizes(body: &str) -> (i64, i64) {
    (
        body.len() as i64,
        (body.encode_utf16().count() as i64).saturating_mul(2),
    )
}

fn history_fits(body: &str, caps: &Value) -> bool {
    body.len() as i64 <= caps["maxWireBytes"].as_i64().unwrap_or(0)
        && (body.encode_utf16().count() as i64).saturating_mul(2)
            <= caps["maxDecodeBytes"].as_i64().unwrap_or(0)
}

fn history_envelope_error(body: &str, caps: &Value) -> V3Response {
    let (wire, decode) = history_sizes(body);
    V3Response::error(
        503,
        "read_response_too_large",
        &format!(
            "The history response envelope cannot fit the negotiated caps (wire {wire}/{}, decode {decode}/{}).",
            caps["maxWireBytes"], caps["maxDecodeBytes"]
        ),
    )
}

fn checked_history_envelope(out: Map<String, Value>, caps: &Value) -> V3Response {
    let mut body = Value::Object(out).to_string();
    body.push('\n');
    if history_fits(&body, caps) {
        V3Response::serialized_json(200, body)
    } else {
        history_envelope_error(&body, caps)
    }
}

fn bounded_history_snapshot(
    mut out: Map<String, Value>,
    data: &Value,
    extra_goal: bool,
    caps: &Value,
) -> V3Response {
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Page<'a> {
        #[serde(flatten)]
        controls: &'a Map<String, Value>,
        runtime_items: Vec<&'a Value>,
        runtime_next_cursor: Value,
        completed_turns: &'a [Value],
        completed_turns_next_cursor: Value,
    }
    let items = match out.remove("runtimeItems") {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    };
    let turns = match out.remove("completedTurns") {
        Some(Value::Array(turns)) => turns,
        _ => Vec::new(),
    };
    out.remove("runtimeNextCursor");
    out.remove("completedTurnsNextCursor");
    let meta = data["keptMeta"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let turn_meta = data["turnsMeta"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let item_count = items.len().saturating_sub(usize::from(extra_goal));
    let serialize = |count: usize, turn_count: usize| {
        let mut selected = Vec::with_capacity(count + usize::from(extra_goal));
        if extra_goal {
            selected.push(&items[0]);
        }
        selected.extend(&items[items.len() - count..]);
        let next_item = if data["itemsOmitted"] == true || count < item_count {
            if count > 0 {
                meta.get(count - 1)
                    .and_then(|row| row.get("position"))
                    .cloned()
                    .unwrap_or(Value::Null)
            } else {
                data["newestCandidatePosition"]
                    .as_i64()
                    .map(|pos| json!(pos + 1))
                    .unwrap_or(Value::Null)
            }
        } else {
            Value::Null
        };
        let next_turn = if data["turnsOmitted"] == true || turn_count < turns.len() {
            let idx = if turn_count > 0 {
                turn_meta
                    .get(turn_count - 1)
                    .and_then(|row| row.get("idx"))
                    .and_then(Value::as_i64)
            } else {
                turn_meta
                    .first()
                    .and_then(|row| row.get("idx"))
                    .and_then(Value::as_i64)
                    .map(|idx| idx + 1)
            };
            idx.map(|idx| json!(encode_completed_turn_cursor(idx)))
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let page = Page {
            controls: &out,
            runtime_items: selected,
            runtime_next_cursor: next_item,
            completed_turns: &turns[turns.len() - turn_count..],
            completed_turns_next_cursor: next_turn,
        };
        let mut body = serde_json::to_string(&page).unwrap_or_default();
        body.push('\n');
        body
    };
    let full = serialize(item_count, turns.len());
    if history_fits(&full, caps) {
        return V3Response::serialized_json(200, full);
    }
    drop(full);
    let empty = serialize(0, 0);
    if !history_fits(&empty, caps) {
        return history_envelope_error(&empty, caps);
    }
    drop(empty);
    let mut low = 0;
    let mut high = item_count;
    while low < high {
        let mid = low + (high - low).div_ceil(2);
        if history_fits(&serialize(mid, 0), caps) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    let mut count = low;
    if count == 0 && item_count > 0 {
        let body = serialize(1, 0);
        let (wire, decode) = history_sizes(&body);
        return V3Response::json(
            422,
            json!({
                "error": { "code": "read_item_too_large", "message": "The history item exceeds the host byte budget for a single page; it is refused explicitly rather than truncated or dropped." },
                "readItem": { "resource": "runtime_item", "id": meta.first().and_then(|row| row.get("itemId")).cloned().unwrap_or(Value::Null),
                    "wireBytes": wire, "decodeBytes": decode, "maxBytes": caps["maxWireBytes"], "maxDecodeBytes": caps["maxDecodeBytes"],
                    "measurement": "serialized-exact", "wireBytesMeaning": "utf8-serialized", "decodeBytesMeaning": "utf16-code-units-x2" }
            }),
        );
    }
    if count > 0
        && count < item_count
        && meta[count - 1]["kind"] == "group"
        && meta[count]["kind"] == "group"
    {
        let mut end = count;
        while end < item_count && meta[end]["kind"] == "group" {
            end += 1;
        }
        if history_fits(&serialize(end, 0), caps) {
            count = end;
        } else {
            let mut start = count - 1;
            while start > 0 && meta[start - 1]["kind"] == "group" {
                start -= 1;
            }
            count = if start == 0 { 1 } else { start };
        }
    }
    let mut low = 0;
    let mut high = turns.len();
    while low < high {
        let mid = low + (high - low).div_ceil(2);
        if history_fits(&serialize(count, mid), caps) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    V3Response::serialized_json(200, serialize(count, low))
}

fn history_thread_fields(
    ctx: &V3DispatchContext<'_>,
    thread_id: &str,
    mut thread: Value,
) -> Map<String, Value> {
    let mut fields = Map::new();
    if let Some(runtime) = ctx
        .native_supervisor
        .and_then(|n| n.thread_sessions().thread_snapshot(thread_id))
        && runtime["agentKind"] == thread["agentKind"]
        && let Some(row) = thread.as_object_mut()
    {
        for key in ["status", "attention", "errorMessage"] {
            if let Some(value) = runtime.get(key) {
                row.insert(key.to_owned(), value.clone());
            } else {
                row.remove(key);
            }
        }
        fields.insert("runtimeStateCurrent".to_owned(), json!(true));
        fields.insert(
            "crossHostThreadReadsAvailable".to_owned(),
            runtime["crossHostThreadReadsAvailable"].clone(),
        );
    }
    fields.insert("thread".to_owned(), thread);
    fields
}

fn handle_thread_history(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if let Some(supervisor) = ctx.native_supervisor {
        supervisor.flush_runtime_events(thread_id);
    }
    let notices_declared = match parse_notices_declaration(req) {
        Ok(flag) => flag,
        Err(resp) => return resp,
    };
    let (compact_details, defer_files) = match history_projection(req, false) {
        Ok(projection) => projection,
        Err(resp) => return resp,
    };
    let snapshot_seq = ctx.events.remote_seq();
    let mut thread = match db.execute_op("read_thread", &json!({ "id": thread_id })) {
        Ok(val) if !val.is_null() => val,
        Ok(_) => return V3Response::error(404, "thread_not_found", "Thread not found."),
        Err(_) => {
            return V3Response::error(500, "database_error", "The host database read failed.");
        }
    };
    strip_null_keys(&mut thread);
    let mut out = history_thread_fields(ctx, thread_id, thread);
    let thread = &out["thread"];
    let runtime_notice = match check_runtime_notice_gate(db, thread_id, notices_declared) {
        Ok(notice) => notice,
        Err(resp) => return resp,
    };
    let presentation = thread
        .get("presentationMode")
        .and_then(Value::as_str)
        .unwrap_or("gui");
    let is_terminal = presentation != "gui";
    let omit_scrollback = req
        .query_param("omitScrollback")
        .is_some_and(|v| v == "1" || v == "true");

    if let Some(reads) = req.query_param("reads") {
        if reads != REMOTE_BOUNDED_READS_DECLARATION {
            return V3Response::error(
                400,
                "invalid_reads_capability",
                "reads must be \"bounded-v1\" when present.",
            );
        }
        let target = req.query_i64("targetTimelineEntryCount").unwrap_or(40);
        let limit = req.query_i64("completedTurnsLimit").unwrap_or(200);
        let turn_active = thread
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|status| {
                matches!(
                    status,
                    "launching" | "working" | "needs_approval" | "needs_reply"
                )
            });
        let mut caps = resolve_catalog_caps(req);
        if req.path.ends_with("/history/changes") {
            for (key, reserve) in [("maxWireBytes", 64), ("maxDecodeBytes", 128)] {
                let cap = caps[key].as_i64().unwrap_or(1);
                caps[key] = json!((cap - reserve).max(1));
            }
            caps["softPackWireBytes"] = json!(
                caps["softPackWireBytes"]
                    .as_i64()
                    .unwrap_or(1)
                    .min(caps["maxWireBytes"].as_i64().unwrap_or(1))
            );
        }
        let history_cache = req.query_param("historyCache");
        let history_revision = req.query_param("historyRevision");
        if history_cache.is_some_and(|c| c != "v1")
            || history_revision
                .is_some_and(|rev| history_cache != Some("v1") || rev.is_empty() || rev.len() > 160)
        {
            return V3Response::error(
                400,
                "invalid_reads_request",
                "Invalid history cache declaration.",
            );
        }
        let input = json!({
            "compactDetails": compact_details,
            "deferFileChangeBodies": defer_files,
            "deferUnsettledFileChanges": defer_files && !turn_active,
            "includeTerminalScrollback": is_terminal && !omit_scrollback,
            "completedTurnsLimit": limit,
            "targetTimelineEntryCount": target,
            "caps": caps,
        });
        let cache_revision = if history_cache == Some("v1") && !is_terminal {
            db.execute_op("read_history_revision", &json!({ "threadId": thread_id }))
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .map(|rev| {
                    let digest: String = Sha256::digest(input.to_string().as_bytes())
                        .iter()
                        .map(|b| format!("{b:02x}"))
                        .collect();
                    format!("hc2.{rev}.{digest}")
                })
        } else {
            None
        };
        let unchanged = cache_revision.is_some()
            && history_revision.is_some()
            && cache_revision.as_deref() == history_revision;
        out.insert("snapshotSeq".to_owned(), json!(snapshot_seq));
        if let Ok(Some(stamp)) = db.thread_history_replay_stamp(thread_id) {
            out.insert(
                "runtimeResumeCursor".to_owned(),
                json!(
                    ctx.events
                        .thread_history_cursor(thread_id, snapshot_seq, &stamp)
                ),
            );
        }
        if compact_details {
            out.insert("historyProjection".to_owned(), json!("details-v1"));
        }
        out.insert("reads".to_owned(), json!(REMOTE_BOUNDED_READS_DECLARATION));
        out.insert(
            "backgroundTasks".to_owned(),
            json!(
                ctx.native_supervisor
                    .map(|n| n.thread_sessions().read_thread_background_tasks(thread_id))
                    .unwrap_or_default()
            ),
        );
        if is_terminal {
            out.insert("followUpQueue".to_owned(), Value::Null);
        } else if let Some(queue) = read_live_follow_up_queue(ctx, thread_id) {
            out.insert("followUpQueue".to_owned(), queue);
        }
        if let Some(notice) = runtime_notice {
            out.insert("runtimeNotice".to_owned(), notice);
        }
        if let Some(revision) = &cache_revision {
            out.insert(
                "historyCache".to_owned(),
                json!({ "revision": revision, "unchanged": unchanged }),
            );
        }
        if unchanged {
            out.insert("runtimeItems".to_owned(), json!([]));
            out.insert("runtimeNextCursor".to_owned(), Value::Null);
            out.insert("completedTurns".to_owned(), json!([]));
            out.insert("completedTurnsNextCursor".to_owned(), Value::Null);
            out.insert("contextUsage".to_owned(), Value::Null);
            out.insert("updatedAt".to_owned(), json!(now_iso()));
            return checked_history_envelope(out, &caps);
        }

        let mut val = match db.execute_op(
            "read_bounded_snapshot",
            &json!({ "threadId": thread_id, "input": input }),
        ) {
            Ok(v) => v,
            Err(err) => return V3Response::error(400, &err.code, &err.message),
        };
        if val.get("$poracodeReadFailure").is_some() {
            return map_catalog_read_result(val, false, None);
        }
        let projected_desc = val
            .get_mut("projectedDesc")
            .and_then(Value::as_array_mut)
            .map(std::mem::take)
            .unwrap_or_default();
        let mut runtime_items: Vec<Value> = projected_desc.into_iter().rev().collect();
        let mut extra_goal = false;
        if let Some(goal) = val.get("goal").filter(|g| !g.is_null()) {
            let goal_id = goal.get("id").and_then(Value::as_str);
            let already = goal_id.is_some_and(|gid| {
                runtime_items
                    .iter()
                    .any(|item| item.get("id").and_then(Value::as_str) == Some(gid))
            });
            if !already {
                runtime_items.insert(0, goal.clone());
                extra_goal = true;
            }
        }
        let completed_turns = map_completed_turns(val.get("turnsMeta"));
        if let Some(scrollback) = val.get_mut("terminalScrollback")
            && scrollback.as_str().is_some_and(|s| !s.is_empty())
        {
            out.insert("terminalScrollback".to_owned(), scrollback.take());
        }
        out.insert("runtimeItems".to_owned(), Value::Array(runtime_items));
        out.insert("completedTurns".to_owned(), Value::Array(completed_turns));
        out.insert(
            "contextUsage".to_owned(),
            val.get("contextUsage").cloned().unwrap_or(Value::Null),
        );
        out.insert("updatedAt".to_owned(), json!(now_iso()));
        return bounded_history_snapshot(out, &val, extra_goal, &caps);
    }

    let runtime_page = req
        .query_param("runtimePage")
        .is_some_and(|v| v == "1" || v == "true");
    let target = req.query_i64("targetTimelineEntryCount");
    let mut snapshot_options = Map::new();
    snapshot_options.insert("runtimePage".to_owned(), json!(runtime_page));
    snapshot_options.insert(
        "terminalScrollback".to_owned(),
        json!(is_terminal && !omit_scrollback),
    );
    snapshot_options.insert("omitScrollback".to_owned(), json!(omit_scrollback));
    if let Some(target_count) = target {
        snapshot_options.insert("targetTimelineEntryCount".to_owned(), json!(target_count));
    }
    let mut val = match db.execute_op(
        "read_committed_runtime_snapshot",
        &json!({
            "threadId": thread_id,
            "options": Value::Object(snapshot_options),
        }),
    ) {
        Ok(v) => v,
        Err(err) => return V3Response::error(500, "database_error", &err.message),
    };
    if val.get("$poracodeReadFailure").is_some() {
        return map_catalog_read_result(val, false, None);
    }
    let mut runtime_items = val
        .get_mut("runtimeItems")
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default();
    if runtime_page && let Some(goal) = val.get("latestGoal").filter(|g| !g.is_null()) {
        let goal_id = goal.get("id").and_then(Value::as_str);
        let already = goal_id.is_some_and(|gid| {
            runtime_items
                .iter()
                .any(|item| item.get("id").and_then(Value::as_str) == Some(gid))
        });
        if !already {
            runtime_items.insert(0, goal.clone());
        }
    }
    let completed_turns = val
        .get("completedTurns")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .map(|turn| {
                    let mut obj = Map::new();
                    if let Some(started_at) = turn.get("startedAt") {
                        obj.insert("startedAt".to_owned(), started_at.clone());
                    }
                    if let Some(ended_at) = turn.get("endedAt") {
                        obj.insert("endedAt".to_owned(), ended_at.clone());
                    }
                    obj.insert(
                        "anchorItemId".to_owned(),
                        turn.get("anchorItemId").cloned().unwrap_or(Value::Null),
                    );
                    Value::Object(obj)
                })
                .collect()
        })
        .unwrap_or_default();
    let context_usage = val.get("contextUsage").cloned().unwrap_or(Value::Null);
    out.insert("snapshotSeq".to_owned(), json!(snapshot_seq));
    out.insert("runtimeItems".to_owned(), Value::Array(runtime_items));
    if runtime_page {
        let next_cursor = val
            .get("runtimePage")
            .and_then(|page| page.get("nextCursor"))
            .cloned()
            .unwrap_or(Value::Null);
        out.insert("runtimeNextCursor".to_owned(), next_cursor);
    }
    out.insert("completedTurns".to_owned(), Value::Array(completed_turns));
    out.insert("contextUsage".to_owned(), context_usage);
    out.insert(
        "backgroundTasks".to_owned(),
        json!(
            ctx.native_supervisor
                .map(|n| n.thread_sessions().read_thread_background_tasks(thread_id))
                .unwrap_or_default()
        ),
    );
    if is_terminal {
        out.insert("followUpQueue".to_owned(), Value::Null);
    } else if let Some(queue) = read_live_follow_up_queue(ctx, thread_id) {
        out.insert("followUpQueue".to_owned(), queue);
    }
    if let Some(scrollback) = val
        .get("terminalScrollback")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        out.insert("terminalScrollback".to_owned(), json!(scrollback));
    }
    if let Some(notice) = runtime_notice {
        out.insert("runtimeNotice".to_owned(), notice);
    }
    out.insert("updatedAt".to_owned(), json!(now_iso()));
    V3Response::json(200, Value::Object(out))
}

fn handle_thread_turns(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if let Some(supervisor) = ctx.native_supervisor {
        supervisor.flush_runtime_events(thread_id);
    }
    let notices_declared = match parse_notices_declaration(req) {
        Ok(flag) => flag,
        Err(resp) => return resp,
    };
    if req.query_param("reads") != Some(REMOTE_BOUNDED_READS_DECLARATION) {
        return V3Response::error(
            400,
            "invalid_reads_capability",
            "GET /api/threads/{threadId}/turns requires reads=bounded-v1.",
        );
    }
    if !db.thread_exists(thread_id) {
        return V3Response::error(404, "thread_not_found", "Thread not found.");
    }
    let runtime_notice = match check_runtime_notice_gate(db, thread_id, notices_declared) {
        Ok(notice) => notice,
        Err(resp) => return resp,
    };
    let limit = if req.query_param("limit").is_some() {
        match history_items_limit(req, true) {
            Ok(limit) => limit,
            Err(_) => {
                return V3Response::error(
                    400,
                    "invalid_completed_turns_limit",
                    "Invalid completed-turn limit.",
                );
            }
        }
    } else {
        req.query_i64("completedTurnsLimit").unwrap_or(200)
    };
    let cursor_idx = match req.query_param("cursor") {
        None => None,
        Some(raw) => match decode_completed_turn_cursor(raw) {
            Some(idx) => Some(idx),
            None => {
                return V3Response::error(
                    400,
                    "invalid_thread_cursor",
                    "Invalid completed-turn cursor.",
                );
            }
        },
    };
    let mut input = Map::new();
    input.insert("threadId".to_owned(), json!(thread_id));
    input.insert("limit".to_owned(), json!(limit));
    input.insert("caps".to_owned(), resolve_catalog_caps(req));
    if let Some(idx) = cursor_idx {
        input.insert("cursorIdx".to_owned(), json!(idx));
    }
    if let Some(notice) = runtime_notice {
        input.insert("runtimeNotice".to_owned(), notice);
    }
    match db.execute_op("read_completed_turn_page", &json!({ "input": input })) {
        Ok(val) => map_catalog_read_result(val, false, None),
        Err(err) if err.message.contains("not found") => {
            V3Response::error(404, "thread_not_found", "Thread not found.")
        }
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

fn handle_thread_start_existing(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
    versioned: bool,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let Err(resp) = super::require_runtime_route(Some(&body), versioned) {
        return resp;
    }
    if super::has_untrusted_launch_overrides("startThread", &body) {
        return V3Response::error(
            400,
            "invalid_request",
            "Process launch overrides are not allowed.",
        );
    }
    let Some(thread_id) = body
        .get("threadId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return V3Response::error(
            400,
            "thread_id_required",
            "Remote thread start requires an existing thread id.",
        );
    };
    if !db.thread_exists(thread_id) {
        return V3Response::error(404, "thread_not_found", "Thread not found.");
    }
    let ensure_running = body
        .get("ensureRunning")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if ensure_running {
        if crate::native_supervisor::sessions::has_reopen_input_or_switch(&body) {
            return V3Response::error(
                400,
                "invalid_reopen",
                "Thread reopen cannot include new input or a provider switch.",
            );
        }
        let launch = match build_reopen_launch_payload(db, thread_id, &body) {
            Ok(payload) => payload,
            Err(resp) => return resp,
        };
        return match ctx.call_supervisor("ensureThreadRunning", launch) {
            Ok(val) => V3Response::json(200, val),
            Err(resp) => resp,
        };
    }
    let cmd_id = match req.command_id() {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    run_receipted_supervisor_call(
        db,
        ctx,
        cmd_id.as_deref(),
        req.path,
        session,
        "startThread",
        body,
    )
}

fn handle_terminal_start(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match ctx.call_supervisor("startShell", body) {
        Ok(_) => V3Response::json(200, json!({ "ok": true })),
        Err(resp) => resp,
    }
}

fn handle_runtime_truncate(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let mut body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(item_id) = body
        .get("itemId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
    else {
        return V3Response::error(400, "invalid_request", "itemId is required.");
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("threadId".to_owned(), json!(thread_id));
    }
    match db.execute_op("truncate_thread_runtime_after", &body) {
        Ok(receipt) => {
            if receipt.get("activeStatus").is_some() {
                return V3Response::error(
                    409,
                    "thread_turn_active",
                    &format!("Thread \"{thread_id}\" cannot be truncated while a turn is active."),
                );
            }
            if receipt.get("inherited").and_then(Value::as_bool) == Some(true) {
                return V3Response::error(
                    409,
                    "inherited_fork_history",
                    "Cannot truncate inherited fork history before this thread's fork point.",
                );
            }
            let removed_anchors = receipt
                .get("removedCompletedTurnAnchors")
                .cloned()
                .unwrap_or_else(|| json!([]));
            ctx.events.publish(json!({
                "type": "thread-runtime-event",
                "kind": "thread-runtime-event",
                "threadId": thread_id,
                "event": {
                    "type": "runtime.truncated",
                    "threadId": thread_id,
                    "itemId": item_id,
                    "removedCompletedTurnAnchors": removed_anchors,
                },
            }));
            ctx.events.publish(json!({
                "type": "remote-threads-changed",
                "kind": "remote-threads-changed",
                "threadIds": [thread_id],
            }));
            V3Response::json(200, json!({ "ok": true }))
        }
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

fn handle_checkpoint_revert(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    _session: Option<&AuthenticatedSession>,
) -> V3Response {
    use crate::desktop_ipc::protocol::RevertCheckpointHostCall;
    use crate::desktop_ipc::supervisor_launcher::{
        SupervisorLauncherError, execute_checkpoint_revert_http,
    };

    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(checkpoint_item_id) = body
        .get("checkpointItemId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
    else {
        return V3Response::error(400, "invalid_request", "checkpointItemId is required.");
    };
    let operation_key = match body
        .get("operationKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
    {
        Some(key) => key,
        None => match req.command_id() {
            Ok(Some(key)) => key,
            Ok(None) => {
                return V3Response::error(400, "invalid_request", "operationKey is required.");
            }
            Err(resp) => return resp,
        },
    };

    let input = RevertCheckpointHostCall {
        thread_id: thread_id.to_owned(),
        checkpoint_item_id,
        operation_key,
    };
    match execute_checkpoint_revert_http(
        db,
        ctx.events,
        ctx.native_supervisor,
        ctx.supervisor_bridge,
        &input,
    ) {
        Ok(result) => {
            if result.get("truncatePhase").and_then(Value::as_str) == Some("completed") {
                ctx.events.publish(json!({
                    "type": "remote-threads-changed",
                    "kind": "remote-threads-changed",
                    "threadIds": [thread_id],
                }));
            }
            V3Response::json(200, result)
        }
        Err(SupervisorLauncherError::CheckpointRefused { reason, message }) => {
            V3Response::error(409, &reason.to_lowercase(), &message)
        }
        Err(SupervisorLauncherError::Database(msg)) => {
            V3Response::error(500, "database_error", &msg)
        }
        Err(SupervisorLauncherError::Bridge(err)) => {
            V3Response::error(502, "supervisor_bridge_error", &err.to_string())
        }
        Err(
            SupervisorLauncherError::NotConfigured(msg) | SupervisorLauncherError::NotRunning(msg),
        ) => V3Response::error(503, "supervisor_bridge_not_configured", &msg),
        Err(SupervisorLauncherError::Disposed) => V3Response::error(
            503,
            "supervisor_unavailable",
            "Supervisor is shutting down.",
        ),
        Err(SupervisorLauncherError::Launch(msg)) => {
            V3Response::error(503, "supervisor_unavailable", &msg)
        }
    }
}

pub(super) fn build_reopen_launch_payload(
    db: &crate::db::EmbeddedDb,
    thread_id: &str,
    body: &Value,
) -> Result<Value, V3Response> {
    let persisted = db
        .execute_op("read_thread", &json!({ "id": thread_id }))
        .map_err(|e| V3Response::error(400, &e.code, &e.message))?;
    if persisted.is_null() {
        return Err(V3Response::error(
            404,
            "thread_not_found",
            "Thread not found.",
        ));
    }
    let persisted = poracode_hostdb_writer::writer::normalize_thread_selection(&persisted);
    if super::explicit_runtime(body) {
        let requested = poracode_hostdb_writer::writer::normalize_thread_selection(body);
        if requested["agentKind"] != persisted["agentKind"]
            || requested["config"]["runtimeVariant"] != persisted["config"]["runtimeVariant"]
            || requested
                .pointer("/sessionRef/providerSessionId")
                .is_some_and(|id| id != &persisted["sessionRef"]["providerSessionId"])
        {
            return Err(V3Response::error(
                409,
                "unsupported_runtime_selection",
                "The selected runtime does not match the saved thread. Start a new thread to select a runtime.",
            ));
        }
    }
    let Some(project_id) = persisted.get("projectId").and_then(Value::as_str) else {
        return Err(V3Response::error(
            404,
            "project_not_found",
            "Project not found.",
        ));
    };
    let project = db
        .execute_op("read_project", &json!({ "id": project_id }))
        .map_err(|e| V3Response::error(400, &e.code, &e.message))?;
    if project.is_null() {
        return Err(V3Response::error(
            404,
            "project_not_found",
            "Project not found.",
        ));
    }

    let project_location = match persisted
        .get("worktreePath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        Some(wp) => crate::native_supervisor::sessions::apply_reopen_worktree_location(
            &project["location"],
            wp,
        ),
        None => project["location"].clone(),
    };
    let agent_kind = persisted
        .get("agentKind")
        .and_then(Value::as_str)
        .or_else(|| body.get("agentKind").and_then(Value::as_str))
        .unwrap_or("claude");
    let config = persisted
        .get("config")
        .filter(|v| v.is_object())
        .cloned()
        .or_else(|| body.get("config").filter(|v| v.is_object()).cloned())
        .unwrap_or_else(|| json!({}));

    let mut launch = Map::new();
    launch.insert("threadId".to_owned(), json!(thread_id));
    launch.insert("projectLocation".to_owned(), project_location);
    launch.insert("agentKind".to_owned(), json!(agent_kind));
    if let Some(inst) = persisted.get("agentInstanceId").filter(|v| !v.is_null()) {
        launch.insert("agentInstanceId".to_owned(), inst.clone());
    }
    launch.insert("config".to_owned(), config);
    launch.insert("prompt".to_owned(), json!(""));
    launch.insert(
        "initialSize".to_owned(),
        body.get("initialSize")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| json!({ "cols": 120, "rows": 30 })),
    );
    if let Some(sref) = persisted.get("sessionRef").filter(|v| v.is_object()) {
        launch.insert("sessionRef".to_owned(), sref.clone());
    }
    if let Some(mode) = persisted
        .get("presentationMode")
        .and_then(Value::as_str)
        .or_else(|| body.get("presentationMode").and_then(Value::as_str))
    {
        launch.insert("presentationMode".to_owned(), json!(mode));
    }
    if let Some(can_resume) = persisted
        .get("canResumeWithConfig")
        .and_then(Value::as_bool)
    {
        launch.insert("canResumeWithConfig".to_owned(), json!(can_resume));
    }
    Ok(Value::Object(launch))
}

fn persist_and_prepare_thread_start(
    db: &crate::db::EmbeddedDb,
    thread_id: &str,
    body: &Value,
) -> Result<Value, V3Response> {
    let project_id = body
        .get("projectId")
        .and_then(Value::as_str)
        .ok_or_else(|| V3Response::error(400, "invalid_request", "projectId is required."))?;
    let project = db
        .execute_op("read_project", &json!({ "id": project_id }))
        .map_err(|e| V3Response::error(400, "invalid_project", &e.message))?;
    if project.is_null() {
        return Err(V3Response::error(
            404,
            "project_not_found",
            "Project not found.",
        ));
    }
    let saved = db
        .execute_op("read_thread", &json!({ "id": thread_id }))
        .ok()
        .filter(|v| !v.is_null());

    let now = now_iso();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(0))
        .unwrap_or(0);
    let agent_kind = body
        .get("agentKind")
        .and_then(Value::as_str)
        .or_else(|| {
            saved
                .as_ref()
                .and_then(|s| s.get("agentKind").and_then(Value::as_str))
        })
        .unwrap_or("claude");
    let config = body
        .get("config")
        .filter(|v| !v.is_null())
        .cloned()
        .or_else(|| saved.as_ref().and_then(|s| s.get("config").cloned()))
        .unwrap_or_else(|| json!({}));
    let presentation_mode = body
        .get("presentationMode")
        .and_then(Value::as_str)
        .or_else(|| {
            saved
                .as_ref()
                .and_then(|s| s.get("presentationMode").and_then(Value::as_str))
        })
        .unwrap_or("terminal");
    let title = body
        .get("title")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            saved
                .as_ref()
                .and_then(|s| s.get("title").and_then(Value::as_str).map(str::to_owned))
        })
        .or_else(|| {
            body.get("prompt")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(60).collect())
        })
        .unwrap_or_else(|| "New thread".to_owned());
    let worktree_path = saved
        .as_ref()
        .and_then(|s| s.get("worktreePath").and_then(Value::as_str))
        .or_else(|| body.get("worktreePath").and_then(Value::as_str))
        .map(str::to_owned);
    let worktree_branch = saved
        .as_ref()
        .and_then(|s| s.get("worktreeBranch").and_then(Value::as_str))
        .or_else(|| body.get("worktreeBranch").and_then(Value::as_str))
        .map(str::to_owned);
    let session_ref = saved
        .as_ref()
        .and_then(|s| s.get("sessionRef").cloned())
        .filter(|v| !v.is_null());
    let created_at = saved
        .as_ref()
        .and_then(|s| s.get("createdAt").and_then(Value::as_str))
        .map(str::to_owned)
        .unwrap_or_else(|| now.clone());

    let mut thread_obj = Map::new();
    thread_obj.insert("id".to_owned(), json!(thread_id));
    thread_obj.insert("projectId".to_owned(), json!(project_id));
    thread_obj.insert("title".to_owned(), json!(title));
    thread_obj.insert("agentKind".to_owned(), json!(agent_kind));
    if let Some(inst) = body
        .get("agentInstanceId")
        .or_else(|| saved.as_ref().and_then(|s| s.get("agentInstanceId")))
        .filter(|v| !v.is_null())
    {
        thread_obj.insert("agentInstanceId".to_owned(), inst.clone());
    }
    thread_obj.insert("config".to_owned(), config.clone());
    if let Some(sref) = &session_ref {
        thread_obj.insert("sessionRef".to_owned(), sref.clone());
    }
    thread_obj.insert("status".to_owned(), json!("launching"));
    thread_obj.insert("attention".to_owned(), json!("none"));
    thread_obj.insert("canResumeWithConfig".to_owned(), json!(false));
    thread_obj.insert("archived".to_owned(), json!(false));
    thread_obj.insert("done".to_owned(), json!(false));
    thread_obj.insert("starred".to_owned(), json!(false));
    thread_obj.insert("presentationMode".to_owned(), json!(presentation_mode));
    if presentation_mode != "terminal" {
        thread_obj.insert("threadStatusSource".to_owned(), json!("server"));
    }
    for key in [
        "groupId",
        "groupName",
        "parentThreadId",
        "prNumber",
        "workspaceId",
        "forkedFrom",
    ] {
        if let Some(val) = body
            .get(key)
            .or_else(|| saved.as_ref().and_then(|s| s.get(key)))
            .filter(|v| !v.is_null())
        {
            thread_obj.insert(key.to_owned(), val.clone());
        }
    }
    if let Some(ref wp) = worktree_path {
        thread_obj.insert("worktreePath".to_owned(), json!(wp));
    }
    if let Some(ref wb) = worktree_branch {
        thread_obj.insert("worktreeBranch".to_owned(), json!(wb));
    }
    thread_obj.insert("createdAt".to_owned(), json!(created_at));
    thread_obj.insert("updatedAt".to_owned(), json!(now));
    thread_obj.insert("activeTurnStartedAt".to_owned(), json!(now));

    db.execute_op(
        "upsert_thread",
        &json!({ "thread": Value::Object(thread_obj), "sortOrder": -now_ms }),
    )
    .map_err(|e| V3Response::error(400, "invalid_thread", &e.message))?;

    let project_location = match &worktree_path {
        Some(wp) => crate::native_supervisor::sessions::apply_reopen_worktree_location(
            &project["location"],
            wp,
        ),
        None => project["location"].clone(),
    };
    let mut launch = Map::new();
    launch.insert("threadId".to_owned(), json!(thread_id));
    launch.insert("projectId".to_owned(), json!(project_id));
    launch.insert("projectLocation".to_owned(), project_location);
    launch.insert("agentKind".to_owned(), json!(agent_kind));
    launch.insert("config".to_owned(), config);
    launch.insert("presentationMode".to_owned(), json!(presentation_mode));
    launch.insert("title".to_owned(), json!(title));
    launch.insert(
        "initialSize".to_owned(),
        body.get("initialSize")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| json!({ "cols": 120, "rows": 30 })),
    );
    for key in [
        "agentInstanceId",
        "prompt",
        "segments",
        "userMessageItemId",
        "automaticPrompt",
        "clientContext",
    ] {
        if let Some(val) = body.get(key).filter(|v| !v.is_null()) {
            launch.insert(key.to_owned(), val.clone());
        }
    }
    if let Some(sref) = session_ref {
        launch.insert("sessionRef".to_owned(), sref);
    }
    Ok(Value::Object(launch))
}

fn parse_fork_command_params(
    body: &Value,
) -> Result<(&str, &str, Option<&str>), (&'static str, &'static str)> {
    let source_thread_id = body
        .get("sourceThreadId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or(("invalid_request", "sourceThreadId is required."))?;
    let title = body
        .get("title")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or(("invalid_request", "title is required."))?;
    let through_item_id = match body.get("throughItemId").filter(|v| !v.is_null()) {
        Some(v) => Some(v.as_str().filter(|s| !s.trim().is_empty()).ok_or((
            "invalid_request",
            "throughItemId must be a non-empty string.",
        ))?),
        None => None,
    };
    Ok((source_thread_id, title, through_item_id))
}

fn prepare_worktree(ctx: &V3DispatchContext<'_>, body: &Value) -> Result<(), V3Response> {
    let db = ctx.require_db()?;
    let Some(project_id) = body["projectId"].as_str() else {
        return Err(V3Response::error(
            400,
            "invalid_request",
            "projectId is required.",
        ));
    };
    let Some(path) = body["worktreePath"].as_str().filter(|s| !s.is_empty()) else {
        return Err(V3Response::error(
            400,
            "invalid_request",
            "worktreePath is required.",
        ));
    };
    let project = db
        .execute_op("read_project", &json!({"id":project_id}))
        .map_err(|e| V3Response::error(400, &e.code, &e.message))?;
    if project.is_null() {
        return Err(V3Response::error(
            404,
            "project_not_found",
            "Project not found.",
        ));
    }
    let location = &project["location"];
    let listed = ctx.call_supervisor("gitListWorktrees", json!({"projectLocation":location}))?;
    let normalize = |s: &str| {
        let key = s.replace('\\', "/").trim_end_matches('/').to_owned();
        if location["kind"] == "windows" {
            key.to_lowercase()
        } else {
            key
        }
    };
    let key = normalize(path);
    let paths: Vec<_> = listed["worktrees"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|w| w["isMain"] == false)
        .filter_map(|w| w["path"].as_str())
        .collect();
    let registered = paths
        .iter()
        .copied()
        .find(|p| normalize(p) == key)
        .or_else(|| {
            // Git reports physical paths even when the checkout was created through
            // a symlinked parent such as /var on macOS. Keep the client's PTY key.
            if !cfg!(unix)
                || location["kind"] != "posix"
                || !std::path::Path::new(path).is_absolute()
            {
                return None;
            }
            let resolved = std::fs::canonicalize(path).ok()?;
            paths
                .iter()
                .copied()
                .find(|p| std::path::Path::new(p) == resolved)
        });
    let Some(registered) = registered else {
        return Err(V3Response::error(
            400,
            "invalid_worktree",
            "Worktree is not registered with this project.",
        ));
    };
    let _ = ctx.call_supervisor(
        "gitWatchWorktrees",
        json!({"projectId":project_id,"worktreePaths":paths}),
    );
    if let Some(script) = project["scripts"]["setupScript"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
    {
        let native = ctx.native_supervisor.ok_or_else(|| {
            V3Response::error(
                503,
                "supervisor_unavailable",
                "Supervisor is not available.",
            )
        })?;
        // Match worktreeScriptShellId so a desktop can attach to this setup PTY.
        let hash = format!("{project_id}\0{key}")
            .encode_utf16()
            .fold(0x811c9dc5u32, |hash, unit| {
                (hash ^ u32::from(unit)).wrapping_mul(0x01000193)
            });
        let worktree = crate::native_supervisor::sessions::apply_reopen_worktree_location(
            location, registered,
        );
        native
            .terminal()
            .start_shell(
                &json!({
                    "shellId":format!("shell:worktree-setup:{hash:08x}"),"projectLocation":worktree,
                    "worktreePath":registered,"windowsShellRuntime":"powershell"
                }),
                Some(script),
            )
            .map_err(|msg| V3Response::error(502, "worktree_setup_failed", &msg))?;
    }
    Ok(())
}

fn import_session(db: &crate::db::EmbeddedDb, body: &Value) -> Result<(), V3Response> {
    use crate::native_supervisor::detection_usage::DetectionUsageService;
    for key in [
        "projectId",
        "title",
        "agentKind",
        "model",
        "path",
        "providerSessionId",
    ] {
        if !body[key].as_str().is_some_and(|s| !s.trim().is_empty()) {
            return Err(V3Response::error(
                400,
                "invalid_request",
                &format!("{key} is required."),
            ));
        }
    }
    let check = db
        .execute_op("inspect_session_import", body)
        .map_err(|e| V3Response::error(500, "database_error", &e.message))?;
    if check["projectExists"] != true {
        return Err(V3Response::error(
            404,
            "project_not_found",
            "Project not found.",
        ));
    }
    if check["threadExists"] == true {
        return Err(V3Response::error(
            409,
            "thread_already_exists",
            "Thread already exists.",
        ));
    }
    if check["existing"]["pending"] == true {
        return Err(V3Response::error(
            409,
            "session_import_in_progress",
            "Session import in progress.",
        ));
    }
    if !check["existing"].is_null() {
        return Err(V3Response::error(
            409,
            "session_already_imported",
            "Session already imported.",
        ));
    }
    let (_, events) = DetectionUsageService::session_import_events(body)
        .map_err(|msg| V3Response::error(400, "invalid_session", &msg))?;
    let now = now_iso();
    let thread = json!({
        "id":body["threadId"], "projectId":body["projectId"], "title":body["title"],
        "agentKind":body["agentKind"], "presentationMode":"gui", "threadStatusSource":"server",
        "config":{"model":body["model"],"importedFrom":{"path":body["path"],"importedAt":now}},
        "status":"inactive", "attention":"none", "canResumeWithConfig":true,
        "sessionRef":{"providerSessionId":body["providerSessionId"],"discoveredAt":now},
        "archived":false,"done":false,"starred":false,"createdAt":now,"updatedAt":now
    });
    db.import_thread(&thread, &events)
        .map_err(|msg| V3Response::error(500, "session_import_failed", &msg))
}

fn close_worktree_threads(ctx: &V3DispatchContext<'_>, ids: &[String]) -> Result<(), String> {
    let mut result = Ok(());
    for id in ids {
        let request = json!({ "threadId": id, "waitForStart": true });
        match ctx.call_supervisor_opt("closeThreadConfirmed", request) {
            Some(Ok(reply)) if reply["confirmed"] == true => {}
            Some(Err(resp)) => {
                result = Err(resp
                    .error_message()
                    .unwrap_or_else(|| format!("Failed to stop thread {id}.")));
            }
            None if !ctx.has_supervisor() => {}
            _ => result = Err(format!("Could not confirm thread {id} stopped.")),
        }
    }
    result
}

fn handle_thread_command(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
    versioned: bool,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let mut body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("threadId".to_owned(), json!(thread_id));
    }
    let Some(kind) = body.get("kind").and_then(Value::as_str).map(str::to_owned) else {
        return V3Response::error(400, "invalid_request", "Thread command kind is required.");
    };

    if let Err(resp) = super::require_runtime_route((kind == "start").then_some(&body), versioned) {
        return resp;
    }
    if kind == "import-session"
        && let Err(resp) = ctx.require_bearer(req, &["projects:manage"])
    {
        return resp;
    }
    let command_id = match kind.as_str() {
        "create" | "fork" => req.require_command_id(&kind).map(Some),
        _ => req.command_id(),
    };
    let cmd_id = match command_id {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match kind.as_str() {
        "prepare-worktree" | "import-session" => {
            if let Some(cid) = cmd_id.as_deref()
                && let Err(resp) = claim_thread_command(db, cid, req.path, session, &body)
            {
                return resp;
            }
            let result = if kind == "prepare-worktree" {
                prepare_worktree(ctx, &body)
            } else {
                import_session(db, &body).map(|()| {
                    ctx.events
                        .publish(json!({"type":"remote-threads-changed","threadIds":[thread_id]}));
                })
            };
            let response = match result {
                Ok(()) => V3Response::json(200, json!({"ok":true})),
                Err(resp) => resp,
            };
            finish_thread_ack(db, cmd_id.as_deref(), response)
        }
        "start" => {
            if super::has_untrusted_launch_overrides("startThread", &body) {
                return V3Response::error(
                    400,
                    "invalid_request",
                    "Process launch overrides are not allowed.",
                );
            }
            if body.get("providerSwitch").is_some_and(|v| !v.is_null()) {
                return V3Response::error(
                    400,
                    "provider_switch_route_invalid",
                    "Provider switches must use the existing-thread start endpoint.",
                );
            }
            if let Some(cid) = cmd_id.as_deref()
                && let Err(resp) = claim_thread_command(db, cid, req.path, session, &body)
            {
                return resp;
            }
            let preparing = body["isNewWorktree"] == true && body["worktreePath"].is_string();
            let preflight = if preparing {
                prepare_worktree(ctx, &body)
            } else {
                Ok(())
            };
            let launch = match preflight
                .and_then(|()| persist_and_prepare_thread_start(db, thread_id, &body))
            {
                Ok(l) => l,
                Err(resp) => {
                    if let Some(ref cid) = cmd_id {
                        let _ = db.execute_op(
                            if preparing && resp.status != 404 {
                                "mark_remote_command_uncertain"
                            } else {
                                "fail_remote_command"
                            },
                            &json!({ "commandId": cid, "response": json!({ "status": resp.status }) }),
                        );
                    }
                    return resp;
                }
            };
            ctx.events.publish(json!({
                "type": "remote-threads-changed",
                "threadIds": [thread_id],
            }));
            match ctx.call_supervisor("startThread", launch) {
                Ok(_) => {
                    let result = json!({ "ok": true });
                    if let Some(ref cid) = cmd_id {
                        let _ = db.execute_op(
                            "complete_remote_command",
                            &json!({ "commandId": cid, "response": result }),
                        );
                    }
                    V3Response::json(200, result)
                }
                Err(_) => {
                    if let Some(ref cid) = cmd_id {
                        let _ = db.execute_op(
                            "mark_remote_command_uncertain",
                            &json!({ "commandId": cid }),
                        );
                    }
                    V3Response::error(
                        409,
                        "command_outcome_uncertain",
                        "Thread start failed after dispatch; outcome is uncertain.",
                    )
                }
            }
        }
        "rename" | "acknowledge" | "set-done" | "set-starred" | "archive" | "unarchive"
        | "set-archived" => {
            let change = match kind.as_str() {
                "rename" => {
                    let title = body
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    json!({ "kind": "rename", "title": title })
                }
                "acknowledge" => json!({ "kind": "acknowledge" }),
                "set-done" => json!({
                    "kind": "set-done",
                    "done": body.get("done").and_then(Value::as_bool).unwrap_or(false),
                }),
                "set-starred" => json!({
                    "kind": "set-starred",
                    "starred": body.get("starred").and_then(Value::as_bool).unwrap_or(false),
                }),
                "archive" => json!({ "kind": "archive" }),
                "unarchive" => json!({ "kind": "unarchive" }),
                "set-archived" => {
                    if body
                        .get("archived")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                    {
                        json!({ "kind": "archive" })
                    } else {
                        json!({ "kind": "unarchive" })
                    }
                }
                _ => json!({ "kind": "acknowledge" }),
            };
            let res = db.execute_op(
                "catalog_thread_edit",
                &json!({
                    "threadId": thread_id,
                    "changes": [change],
                    "now": now_iso(),
                }),
            );
            match res {
                Ok(Value::Bool(false)) => {
                    V3Response::error(404, "thread_not_found", "Thread not found.")
                }
                Ok(_) => {
                    if kind == "rename" {
                        let _ = ctx.call_supervisor_opt("threadCommand", body.clone());
                    }
                    ctx.events.publish(json!({
                        "type": "remote-threads-changed",
                        "threadIds": [thread_id],
                    }));
                    V3Response::json(200, json!({ "ok": true }))
                }
                Err(err) => V3Response::error(400, "invalid_thread", &err.message),
            }
        }
        "delete" => match db.delete_thread(thread_id, ctx.events) {
            Ok(_) => {
                ctx.events.publish(json!({
                    "type": "remote-threads-changed",
                    "threadIds": [thread_id],
                    "deleted": true,
                }));
                V3Response::json(200, json!({ "ok": true }))
            }
            Err(msg) => V3Response::error(400, "invalid_thread", &msg),
        },
        "reorder" | "reorder-flat" | "set-workspace" => {
            let Some(cid) = cmd_id.as_deref() else {
                return V3Response::error(
                    400,
                    "command_id_required",
                    "Catalog changes require a command id.",
                );
            };
            let intent = if kind == "set-workspace" {
                json!({"kind":"thread-workspace","threadId":thread_id,"workspaceId":body["workspaceId"]})
            } else {
                let Some(project_id) = body.get("projectId").and_then(Value::as_str) else {
                    return V3Response::error(400, "invalid_request", "projectId is required.");
                };
                let Some(target_thread_id) = body.get("targetThreadId").and_then(Value::as_str)
                else {
                    return V3Response::error(
                        400,
                        "invalid_request",
                        "targetThreadId is required.",
                    );
                };
                let Some(placement) = body.get("placement").and_then(Value::as_str) else {
                    return V3Response::error(400, "invalid_request", "placement is required.");
                };
                let thread_ids = if kind == "reorder-flat" {
                    json!([thread_id])
                } else {
                    body.get("threadIds")
                        .cloned()
                        .unwrap_or_else(|| json!([thread_id]))
                };
                let scope = if kind == "reorder-flat" {
                    "catalog"
                } else {
                    "project"
                };
                json!({
                    "kind": "reorder-threads",
                    "projectId": project_id,
                    "anchorThreadId": thread_id,
                    "threadIds": thread_ids,
                    "targetThreadId": target_thread_id,
                    "placement": placement,
                    "scope": scope,
                })
            };
            if let Err(resp) = claim_thread_command(db, cid, req.path, session, &body) {
                return resp;
            }
            let response = match db.execute_op("catalog_intent_v2", &intent) {
                Ok(Value::Bool(false)) => {
                    V3Response::error(404, "thread_not_found", "Thread not found.")
                }
                Ok(val) => match val.get("status").and_then(Value::as_str) {
                    Some("applied") | Some("noop") | None => {
                        ctx.events.publish(json!({
                            "type": "remote-threads-changed",
                            "threadIds": [thread_id],
                        }));
                        V3Response::json(200, json!({ "ok": true }))
                    }
                    Some("project_missing") => {
                        V3Response::error(404, "project_not_found", "Project not found.")
                    }
                    Some("thread_missing" | "target_missing") => {
                        V3Response::error(404, "thread_not_found", "Thread not found.")
                    }
                    Some("project_mismatch") => V3Response::error(
                        409,
                        "thread_project_mismatch",
                        "Thread is not part of this project.",
                    ),
                    Some("block_duplicate") => V3Response::error(
                        400,
                        "invalid_request",
                        "Reorder block contains duplicate thread ids.",
                    ),
                    Some("anchor_mismatch") => V3Response::error(
                        400,
                        "invalid_request",
                        "Reorder anchor must be the first thread id in the block.",
                    ),
                    Some(other) => V3Response::error(
                        400,
                        "invalid_request",
                        &format!("Unexpected reorder outcome: {other}"),
                    ),
                },
                Err(err) => V3Response::error(400, &err.code, &err.message),
            };
            finish_thread_ack(db, Some(cid), response)
        }
        "remove-threads" => {
            let ids: Vec<String> = body
                .get("threadIds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_else(|| vec![thread_id.to_owned()]);
            if ids.first().map(String::as_str) != Some(thread_id) {
                return V3Response::error(
                    400,
                    "invalid_request",
                    "Bulk thread removal anchor must be the first thread id.",
                );
            }
            let archive_only = body.get("action").and_then(Value::as_str) == Some("archive");
            if archive_only {
                let now = now_iso();
                for id in &ids {
                    if let Err(err) = db.execute_op(
                        "catalog_thread_edit",
                        &json!({
                            "threadId": id,
                            "changes": [{ "kind": "archive" }],
                            "now": now,
                        }),
                    ) {
                        return V3Response::error(400, "invalid_thread", &err.message);
                    }
                }
                ctx.events.publish(json!({
                    "type": "remote-threads-changed",
                    "threadIds": ids,
                }));
            } else {
                let target_set: HashSet<String> = ids.iter().cloned().collect();
                let mut deleted_ids: Vec<String> = Vec::new();
                let mut skipped_ids: HashSet<String> = HashSet::new();
                let mut first_worktree_error: Option<String> = None;

                if body.get("removeOwnedWorktrees").and_then(Value::as_bool) == Some(true) {
                    let mut groups: BTreeMap<(String, String), String> = BTreeMap::new();
                    for id in &ids {
                        if let Ok(Some((proj_id, Some(wp), _))) = db.thread_worktree_info(id) {
                            groups.entry((proj_id, wp)).or_insert_with(|| id.clone());
                        }
                    }
                    for ((proj_id, wp), _) in groups {
                        let Ok(siblings) = db.worktree_group_threads(&proj_id, &wp) else {
                            continue;
                        };
                        if siblings.is_empty()
                            || !siblings.iter().all(|(sid, _)| target_set.contains(sid))
                        {
                            continue;
                        }
                        let sibling_ids: Vec<String> =
                            siblings.iter().map(|(sid, _)| sid.clone()).collect();
                        let branch = siblings.iter().find_map(|(_, b)| b.clone());
                        let removal_res = if let Err(err) =
                            close_worktree_threads(ctx, &sibling_ids)
                        {
                            Err(err)
                        } else if ctx.has_supervisor() {
                            let project = db
                                .execute_op("read_project", &json!({ "id": proj_id }))
                                .ok()
                                .filter(|v| !v.is_null());
                            if let Some(proj) = project {
                                let mut payload = json!({
                                    "projectLocation": proj["location"],
                                    "path": wp,
                                    "force": true,
                                    "deleteBranch": false,
                                });
                                if let Some(ref b) = branch
                                    && let Some(obj) = payload.as_object_mut()
                                {
                                    obj.insert("expectedBranch".to_owned(), json!(b));
                                }
                                match ctx.call_supervisor_opt("gitRemoveWorktree", payload) {
                                    Some(Ok(_)) | None => Ok(()),
                                    Some(Err(resp)) => Err(resp
                                        .error_message()
                                        .unwrap_or_else(|| "Worktree removal failed.".to_owned())),
                                }
                            } else {
                                Ok(())
                            }
                        } else {
                            Ok(())
                        };
                        match removal_res {
                            Ok(()) => {
                                for sid in sibling_ids {
                                    if let Err(msg) = db.delete_thread(&sid, ctx.events) {
                                        return V3Response::error(400, "invalid_thread", &msg);
                                    }
                                    deleted_ids.push(sid);
                                }
                            }
                            Err(msg) => {
                                if first_worktree_error.is_none() {
                                    first_worktree_error = Some(msg);
                                }
                                for sid in sibling_ids {
                                    skipped_ids.insert(sid);
                                }
                            }
                        }
                    }
                }

                let deleted_set: HashSet<String> = deleted_ids.iter().cloned().collect();
                for id in &ids {
                    if skipped_ids.contains(id) || deleted_set.contains(id) {
                        continue;
                    }
                    let _ = ctx.call_supervisor_opt("closeThread", json!({ "threadId": id }));
                    if let Err(msg) = db.delete_thread(id, ctx.events) {
                        return V3Response::error(400, "invalid_thread", &msg);
                    }
                    deleted_ids.push(id.clone());
                }
                if !deleted_ids.is_empty() {
                    ctx.events.publish(json!({
                        "type": "remote-threads-changed",
                        "threadIds": deleted_ids,
                        "deleted": true,
                    }));
                }
                if let Some(msg) = first_worktree_error {
                    return V3Response::error(500, "worktree_remove_failed", &msg);
                }
            }
            V3Response::json(200, json!({ "ok": true }))
        }
        "set-group" | "clear-group" => {
            let ids: Vec<String> = body
                .get("threadIds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .filter(|v: &Vec<String>| !v.is_empty())
                .unwrap_or_else(|| vec![thread_id.to_owned()]);
            let (gid, gname) = if kind == "set-group" {
                (
                    body.get("groupId").and_then(Value::as_str),
                    body.get("groupName").and_then(Value::as_str),
                )
            } else {
                (None, None)
            };
            match db.set_thread_group(&ids, gid, gname) {
                Ok(()) => {
                    ctx.events.publish(json!({
                        "type": "remote-threads-changed",
                        "threadIds": ids,
                    }));
                    V3Response::json(200, json!({ "ok": true }))
                }
                Err(msg) => V3Response::error(400, "invalid_thread", &msg),
            }
        }
        "set-worktree" => {
            let wp = body.get("worktreePath").and_then(Value::as_str);
            let wb = body.get("worktreeBranch").and_then(Value::as_str);
            match db.set_thread_worktree(thread_id, wp, wb) {
                Ok(true) => {
                    ctx.events.publish(json!({
                        "type": "remote-threads-changed",
                        "threadIds": [thread_id],
                    }));
                    V3Response::json(200, json!({ "ok": true }))
                }
                Ok(false) => V3Response::error(404, "thread_not_found", "Thread not found."),
                Err(msg) => V3Response::error(400, "invalid_thread", &msg),
            }
        }
        "delete-worktree-group" => {
            let Some(project_id) = body.get("projectId").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "projectId is required.");
            };
            let Some(worktree_path) = body.get("worktreePath").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "worktreePath is required.");
            };
            if !db.project_exists(project_id) {
                return V3Response::error(404, "project_not_found", "Project not found.");
            }
            let ids: Vec<String> = body
                .get("threadIds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_else(|| vec![thread_id.to_owned()]);
            if let Ok(siblings) = db.worktree_group_threads(project_id, worktree_path) {
                let expected: HashSet<&str> = ids.iter().map(String::as_str).collect();
                let actual: HashSet<&str> = siblings.iter().map(|(id, _)| id.as_str()).collect();
                if actual != expected {
                    return V3Response::error(
                        409,
                        "worktree_threads_changed",
                        "The threads linked to this worktree changed. Refresh and try again.",
                    );
                }
            }
            if let Err(msg) = close_worktree_threads(ctx, &ids) {
                return V3Response::error(500, "worktree_remove_failed", &msg);
            }
            if ctx.has_supervisor() {
                let project = db
                    .execute_op("read_project", &json!({ "id": project_id }))
                    .ok()
                    .filter(|v| !v.is_null());
                if let Some(proj) = project {
                    let mut payload = json!({
                        "projectLocation": proj["location"],
                        "path": worktree_path,
                        "force": true,
                        "deleteBranch": false,
                    });
                    if let Some(branch) = body.get("worktreeBranch").and_then(Value::as_str)
                        && let Some(obj) = payload.as_object_mut()
                    {
                        obj.insert("expectedBranch".to_owned(), json!(branch));
                    }
                    if let Some(Err(resp)) = ctx.call_supervisor_opt("gitRemoveWorktree", payload) {
                        let msg = resp
                            .error_message()
                            .unwrap_or_else(|| "Worktree removal failed.".to_owned());
                        return V3Response::error(500, "worktree_remove_failed", &msg);
                    }
                }
            }
            for id in &ids {
                if let Err(msg) = db.delete_thread(id, ctx.events) {
                    return V3Response::error(400, "invalid_thread", &msg);
                }
            }
            ctx.events.publish(json!({
                "type": "remote-threads-changed",
                "threadIds": ids,
                "deleted": true,
            }));
            V3Response::json(200, json!({ "ok": true }))
        }
        "create" | "fork" => {
            if let Some(cid) = cmd_id.as_deref()
                && let Err(resp) = claim_thread_command(db, cid, req.path, session, &body)
            {
                return resp;
            }
            let fail_cmd = |status: u16| {
                if let Some(ref cid) = cmd_id {
                    let _ = db.execute_op(
                        "fail_remote_command",
                        &json!({ "commandId": cid, "response": json!({ "status": status }) }),
                    );
                }
            };
            if kind == "create" {
                let Some(project_id) = body.get("projectId").and_then(Value::as_str) else {
                    fail_cmd(400);
                    return V3Response::error(400, "invalid_request", "projectId is required.");
                };
                if !db.project_exists(project_id) {
                    fail_cmd(404);
                    return V3Response::error(404, "project_not_found", "Project not found.");
                }
                if db.thread_exists(thread_id) {
                    fail_cmd(409);
                    return V3Response::error(
                        409,
                        "thread_already_exists",
                        "A thread with this id already exists.",
                    );
                }
            } else {
                let (source_thread_id, _, _) = match parse_fork_command_params(&body) {
                    Ok(parsed) => parsed,
                    Err((code, msg)) => {
                        fail_cmd(400);
                        return V3Response::error(400, code, msg);
                    }
                };
                if db.thread_exists(thread_id) {
                    fail_cmd(409);
                    return V3Response::error(
                        409,
                        "thread_already_exists",
                        "A thread with this id already exists.",
                    );
                }
                if !db.thread_exists(source_thread_id) {
                    fail_cmd(404);
                    return V3Response::error(404, "thread_not_found", "Source thread not found.");
                }
            }
            if let Some(mut dispatch_res) = ctx.call_supervisor_opt("threadCommand", body.clone()) {
                if kind == "create" {
                    for attempt in 0..5u64 {
                        match &dispatch_res {
                            Err(resp)
                                if String::from_utf8_lossy(&resp.body)
                                    .contains("database is locked")
                                    || String::from_utf8_lossy(&resp.body)
                                        .contains("SQLITE_BUSY") =>
                            {
                                std::thread::sleep(std::time::Duration::from_millis(
                                    15 * (attempt + 1),
                                ));
                                if let Some(next_res) =
                                    ctx.call_supervisor_opt("threadCommand", body.clone())
                                {
                                    dispatch_res = next_res;
                                } else {
                                    break;
                                }
                            }
                            _ => break,
                        }
                    }
                }
                match dispatch_res {
                    Ok(val) => {
                        if kind == "create" {
                            let _ = db.sync_created_thread_fields(thread_id, &body);
                        }
                        if let Some(ref cid) = cmd_id {
                            let _ = db.execute_op(
                                "complete_remote_command",
                                &json!({ "commandId": cid, "response": val }),
                            );
                        }
                        ctx.events.publish(json!({
                            "type": "remote-threads-changed",
                            "threadIds": [thread_id],
                        }));
                        return V3Response::json(200, val);
                    }
                    Err(err_resp) => {
                        if kind == "create" && cmd_id.is_some() {
                            if db.thread_exists(thread_id) {
                                let _ = db.sync_created_thread_fields(thread_id, &body);
                            }
                            if let Some(ref cid) = cmd_id {
                                let _ = db.execute_op(
                                    "mark_remote_command_uncertain",
                                    &json!({ "commandId": cid }),
                                );
                            }
                            return V3Response::error(
                                409,
                                "command_outcome_uncertain",
                                "Thread creation outcome is uncertain.",
                            );
                        }
                        if let Some(ref cid) = cmd_id {
                            let _ = db.execute_op(
                                "fail_remote_command",
                                &json!({ "commandId": cid, "response": json!({ "status": err_resp.status }) }),
                            );
                        }
                        return err_resp;
                    }
                }
            }
            if kind == "create" {
                let now = now_iso();
                let now_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| i64::try_from(d.as_millis()).unwrap_or(0))
                    .unwrap_or(0);
                let mode = body
                    .get("presentationMode")
                    .and_then(Value::as_str)
                    .unwrap_or("terminal");
                let mut thread_obj = json!({
                    "id": thread_id,
                    "projectId": body.get("projectId").cloned().unwrap_or(Value::Null),
                    "title": body.get("title").and_then(Value::as_str).unwrap_or("New thread"),
                    "agentKind": body.get("agentKind").and_then(Value::as_str).unwrap_or("claude"),
                    "config": body.get("config").cloned().unwrap_or_else(|| json!({})),
                    "status": "inactive",
                    "attention": "none",
                    "canResumeWithConfig": false,
                    "archived": false,
                    "done": false,
                    "starred": false,
                    "presentationMode": mode,
                    "createdAt": now,
                    "updatedAt": now,
                });
                if mode != "terminal"
                    && let Some(obj) = thread_obj.as_object_mut()
                {
                    obj.insert("threadStatusSource".to_owned(), json!("server"));
                }
                for key in [
                    "agentInstanceId",
                    "groupId",
                    "groupName",
                    "parentThreadId",
                    "worktreePath",
                    "worktreeBranch",
                    "forkedFrom",
                ] {
                    if let Some(v) = body.get(key).filter(|v| !v.is_null())
                        && let Some(obj) = thread_obj.as_object_mut()
                    {
                        obj.insert(key.to_owned(), v.clone());
                    }
                }
                match db.upsert_thread(&thread_obj, -now_ms, ctx.events) {
                    Ok(_) => {
                        let out = json!({ "ok": true });
                        if let Some(ref cid) = cmd_id {
                            let _ = db.execute_op(
                                "complete_remote_command",
                                &json!({ "commandId": cid, "response": out }),
                            );
                        }
                        ctx.events.publish(json!({
                            "type": "remote-threads-changed",
                            "threadIds": [thread_id],
                        }));
                        V3Response::json(200, out)
                    }
                    Err(msg) => {
                        fail_cmd(400);
                        V3Response::error(400, "invalid_thread", &msg)
                    }
                }
            } else {
                let (source_thread_id, title, through_item_id) =
                    match parse_fork_command_params(&body) {
                        Ok(parsed) => parsed,
                        Err((code, msg)) => {
                            fail_cmd(400);
                            return V3Response::error(400, code, msg);
                        }
                    };
                let now_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| i64::try_from(d.as_millis()).unwrap_or(0))
                    .unwrap_or(0);
                match db.fork_thread(
                    thread_id,
                    source_thread_id,
                    title,
                    through_item_id,
                    -now_ms,
                    ctx.events,
                ) {
                    Ok(stored) => {
                        let out = json!({ "ok": true, "thread": stored });
                        if let Some(ref cid) = cmd_id {
                            let _ = db.execute_op(
                                "complete_remote_command",
                                &json!({ "commandId": cid, "response": out }),
                            );
                        }
                        ctx.events.publish(json!({
                            "type": "remote-threads-changed",
                            "threadIds": [thread_id],
                        }));
                        V3Response::json(200, out)
                    }
                    Err(crate::db::ForkThreadError::AlreadyExists) => {
                        fail_cmd(409);
                        V3Response::error(
                            409,
                            "thread_already_exists",
                            "A thread with this id already exists.",
                        )
                    }
                    Err(crate::db::ForkThreadError::SourceNotFound) => {
                        fail_cmd(404);
                        V3Response::error(404, "thread_not_found", "Source thread not found.")
                    }
                    Err(crate::db::ForkThreadError::ItemNotFound) => {
                        fail_cmd(404);
                        V3Response::error(
                            404,
                            "item_not_found",
                            "Target fork item was not found in source thread.",
                        )
                    }
                    Err(crate::db::ForkThreadError::Invalid(msg)) => {
                        fail_cmd(400);
                        V3Response::error(400, "invalid_thread", &msg)
                    }
                    Err(crate::db::ForkThreadError::Db(msg)) => {
                        fail_cmd(500);
                        V3Response::error(500, "database_error", &msg)
                    }
                }
            }
        }
        _ => match ctx.call_supervisor("threadCommand", body) {
            Ok(_) => V3Response::json(200, json!({ "ok": true })),
            Err(resp) => resp,
        },
    }
}

fn handle_thread_send(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let cmd_id = match req.command_id() {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let mut body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("threadId".to_owned(), json!(thread_id));
    }
    run_receipted_supervisor_call(
        db,
        ctx,
        cmd_id.as_deref(),
        req.path,
        session,
        "sendThreadInput",
        body,
    )
}

fn forward_thread_post(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    supervisor_method: &str,
) -> V3Response {
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let mut body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("threadId".to_owned(), json!(thread_id));
    }
    match ctx.call_supervisor(supervisor_method, body) {
        Ok(_) => V3Response::json(200, json!({ "ok": true })),
        Err(resp) => resp,
    }
}

fn handle_runtime_gap(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    if let Err(resp) = parse_notices_declaration(req).and_then(|ok| {
        if ok {
            Ok(())
        } else {
            Err(V3Response::error(
                400,
                "invalid_notices_capability",
                "notices=v1 is required on this route.",
            ))
        }
    }) {
        return resp;
    }
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !db.thread_exists(thread_id) {
        return V3Response::error(404, "thread_not_found", "Thread not found.");
    }
    match db.read_runtime_gap_and_notice(thread_id) {
        Ok((gap, notice)) => V3Response::json(200, json!({ "gap": gap, "notice": notice })),
        Err(_) => V3Response::error(500, "database_error", "Failed reading runtime gap state."),
    }
}

fn handle_runtime_gap_ack(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    if let Err(resp) = parse_notices_declaration(req).and_then(|ok| {
        if ok {
            Ok(())
        } else {
            Err(V3Response::error(
                400,
                "invalid_notices_capability",
                "notices=v1 is required on this route.",
            ))
        }
    }) {
        return resp;
    }
    let cmd_id = match req.require_command_id("runtime-gap-acknowledge") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !db.thread_exists(thread_id) {
        return V3Response::error(404, "thread_not_found", "Thread not found.");
    }
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(token) = body
        .get("episodeToken")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
    else {
        return V3Response::error(400, "invalid_request", "episodeToken is required.");
    };
    let digest: String = Sha256::digest(body.to_string().as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let principal_id = session.map(|s| json!(s.session_id)).unwrap_or(Value::Null);
    let claim = match db.execute_op(
        "claim_remote_command",
        &json!({
            "commandId": cmd_id,
            "route": req.path,
            "principalId": principal_id,
            "requestDigest": digest,
        }),
    ) {
        Ok(claim) => claim,
        Err(_) => {
            return V3Response::error(
                503,
                "persistence_unavailable",
                "Command receipt is unavailable.",
            );
        }
    };
    match claim.get("state").and_then(Value::as_str) {
        Some("claimed") => {}
        Some("completed") => {
            return V3Response::json(
                200,
                claim
                    .get("response")
                    .cloned()
                    .unwrap_or_else(|| json!({ "ok": true })),
            );
        }
        Some("conflict") => {
            return V3Response::error(
                409,
                "command_id_conflict",
                "Command ID already used for a different request.",
            );
        }
        _ => {
            return V3Response::error(
                409,
                "command_outcome_uncertain",
                "Previous attempt outcome is uncertain.",
            );
        }
    }
    let complete = |response: Value| match db.execute_op(
        "complete_remote_command",
        &json!({ "commandId": cmd_id, "response": response }),
    ) {
        Ok(_) => V3Response::json(200, response),
        Err(_) => V3Response::error(
            503,
            "persistence_unavailable",
            "Command receipt could not be saved.",
        ),
    };
    let history_unavailable = || {
        let _ = db.execute_op("reset_remote_command", &json!({ "commandId": cmd_id }));
        V3Response::error(
            503,
            "persistence_unavailable",
            "Runtime history is unavailable.",
        )
    };
    let crate::db::RuntimeGapState {
        gap: pre_gap,
        notice,
        acknowledged_token,
    } = match db.read_runtime_gap_state(thread_id) {
        Ok(state) => state,
        Err(_) => {
            return history_unavailable();
        }
    };
    let tokens_equal = |stored: &str| {
        crate::db::valid_runtime_notice_token(token)
            && crate::db::valid_runtime_notice_token(stored)
            && stored.eq_ignore_ascii_case(token)
    };
    let already = acknowledged_token.as_deref().is_some_and(tokens_equal);
    let matches_current = pre_gap
        .as_ref()
        .and_then(|g| g.get("token"))
        .and_then(Value::as_str)
        .is_some_and(tokens_equal);
    if already || !matches_current {
        let res = if already {
            json!({ "outcome": "already", "notice": notice })
        } else {
            json!({ "outcome": "stale", "current": pre_gap })
        };
        return complete(res);
    }
    let complete_changed = || {
        let crate::db::RuntimeGapState {
            gap,
            notice,
            acknowledged_token,
        } = match db.read_runtime_gap_state(thread_id) {
            Ok(state) => state,
            Err(_) => {
                return history_unavailable();
            }
        };
        let res = if acknowledged_token.as_deref().is_some_and(tokens_equal) {
            json!({ "outcome": "already", "notice": notice })
        } else {
            json!({ "outcome": "stale", "current": gap })
        };
        complete(res)
    };
    let ack_inputs = match db.read_runtime_gap_ack_inputs(thread_id) {
        Ok(Some(inputs)) => inputs,
        Ok(None) => return complete_changed(),
        Err(_) => {
            return history_unavailable();
        }
    };
    let input_token = format!("gap2:e{}", ack_inputs.episode_id);
    if !input_token.eq_ignore_ascii_case(token) {
        let res = json!({ "outcome": "stale", "current": pre_gap });
        return complete(res);
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0);
    let ack_params = json!({
        "threadId": thread_id,
        "episodeId": ack_inputs.episode_id,
        "currentEpoch": ack_inputs.current_epoch,
        "reason": ack_inputs.reason,
        "refusedEvents": ack_inputs.refused_events,
        "refusedBytes": ack_inputs.refused_bytes,
        "extraEvents": 0,
        "extraBytes": 0,
        "now": now,
    });
    match db.execute_op("acknowledge_runtime_gap", &ack_params) {
        Ok(val) if val.is_null() => complete_changed(),
        Ok(_) => {
            let (_, notice) = match db.read_runtime_gap_and_notice(thread_id) {
                Ok(pair) => pair,
                Err(_) => {
                    return V3Response::error(
                        503,
                        "persistence_unavailable",
                        "Runtime history is unavailable.",
                    );
                }
            };
            let res = json!({
                "outcome": "applied",
                "notice": notice.unwrap_or(Value::Null),
                "descriptor": pre_gap.unwrap_or(Value::Null),
                "supersededAcceptedEvents": 0,
            });
            complete(res)
        }
        Err(err) => {
            let _ = db.execute_op(
                "fail_remote_command",
                &json!({ "commandId": cmd_id, "response": json!({ "error": err.message }) }),
            );
            V3Response::error(400, &err.code, &err.message)
        }
    }
}

fn handle_transfer_command(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    crate::thread_transfer::handle_command(req, ctx)
}

fn handle_transfer_upload(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    crate::thread_transfer::handle_upload(req, ctx, params)
}

fn claim_thread_command(
    db: &crate::db::EmbeddedDb,
    cmd_id: &str,
    route: &str,
    session: Option<&AuthenticatedSession>,
    payload: &Value,
) -> Result<(), V3Response> {
    let digest: String = Sha256::digest(payload.to_string().as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let claim = db
        .execute_op(
            "claim_remote_command",
            &json!({
                "commandId": cmd_id,
                "route": route,
                "principalId": session.map(|s| &s.session_id),
                "requestDigest": digest,
            }),
        )
        .map_err(|err| V3Response::error(500, "database_error", &err.message))?;
    Err(match claim["state"].as_str() {
        Some("claimed") => return Ok(()),
        Some("completed") => V3Response::json(
            200,
            claim
                .get("response")
                .filter(|_| !route.ends_with("/send"))
                .cloned()
                .unwrap_or_else(|| json!({"ok":true})),
        ),
        Some("in_progress") => V3Response::error(
            409,
            "command_in_progress",
            "This command is already running.",
        ),
        Some("conflict") => V3Response::error(
            409,
            "command_id_conflict",
            "Command ID already used for a different request.",
        ),
        Some("failed") => {
            V3Response::error(409, "command_failed", "Previous command execution failed.")
        }
        _ => V3Response::error(
            409,
            "command_outcome_uncertain",
            "Previous attempt outcome is uncertain.",
        ),
    })
}

fn finish_thread_ack(
    db: &crate::db::EmbeddedDb,
    command_id: Option<&str>,
    response: V3Response,
) -> V3Response {
    let Some(cid) = command_id else {
        return response;
    };
    let op = match response.status {
        200 => "complete_remote_command",
        400..=499 => "fail_remote_command",
        _ => "mark_remote_command_uncertain",
    };
    let mut params = json!({"commandId":cid});
    if response.status == 200 {
        params["response"] = json!({"ok":true});
    }
    if db.execute_op(op, &params).is_err() {
        return V3Response::error(
            409,
            "command_outcome_uncertain",
            "Could not record the completed command.",
        );
    }
    response
}

fn run_receipted_supervisor_call(
    db: &crate::db::EmbeddedDb,
    ctx: &V3DispatchContext<'_>,
    command_id: Option<&str>,
    route: &str,
    session: Option<&AuthenticatedSession>,
    method: &str,
    payload: Value,
) -> V3Response {
    if let Some(cmd_id) = command_id
        && let Err(resp) = claim_thread_command(db, cmd_id, route, session, &payload)
    {
        return resp;
    }
    match ctx.call_supervisor(method, payload) {
        Ok(result) => {
            let result = if method == "sendThreadInput" {
                json!({ "ok": true })
            } else {
                result
            };
            if let Some(cmd_id) = command_id {
                let _ = db.execute_op(
                    "complete_remote_command",
                    &json!({ "commandId": cmd_id, "response": result }),
                );
            }
            V3Response::json(200, result)
        }
        Err(resp) => {
            if let Some(cmd_id) = command_id {
                let _ = db.execute_op(
                    if resp.status == 422 {
                        "fail_remote_command"
                    } else {
                        "mark_remote_command_uncertain"
                    },
                    &json!({ "commandId": cmd_id }),
                );
            }
            resp
        }
    }
}

fn read_live_follow_up_queue(ctx: &V3DispatchContext<'_>, thread_id: &str) -> Option<Value> {
    ctx.native_supervisor?
        .dispatch("getThreadFollowUpQueue", &json!({"threadId": thread_id}))?
        .ok()
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;
    use crate::auth::{AuthStore, OPERATOR_SCOPES};
    use crate::db::EmbeddedDb;
    use crate::events::EventBus;
    use crate::http_v3::{
        REMOTE_COMMAND_ID_HEADER, REMOTE_PROTOCOL_VERSION_HEADER, dispatch_v3_api,
    };

    #[test]
    fn bounded_snapshot_trims_and_preserves_cursors_under_exact_caps() {
        let controls = |newest: &str| {
            json!({
                "thread": {"id": "t"},
                "runtimeItems": [{"id": "old", "text": "x".repeat(4096)}, {"id": "new", "text": newest}],
                "completedTurns": [],
                "runtimeNextCursor": null,
                "completedTurnsNextCursor": null
            }).as_object().unwrap().clone()
        };
        let data = json!({
            "keptMeta": [{"itemId": "new", "position": 2, "kind": "item"},
                {"itemId": "old", "position": 1, "kind": "item"}],
            "turnsMeta": [], "itemsOmitted": false, "turnsOmitted": false
        });
        let caps = json!({"maxWireBytes": 1024, "maxDecodeBytes": 2048});
        let response = bounded_history_snapshot(controls("é🙂"), &data, false, &caps);
        assert_eq!(response.status, 200);
        let body = std::str::from_utf8(&response.body).unwrap();
        assert!(history_fits(body, &caps));
        let page: Value = serde_json::from_str(body).unwrap();
        assert_eq!(page["runtimeItems"], json!([{"id": "new", "text": "é🙂"}]));
        assert_eq!(page["runtimeNextCursor"], 2);

        assert_eq!(
            bounded_history_snapshot(controls(&"🙂".repeat(1024)), &data, false, &caps).status,
            422
        );
        assert_eq!(
            bounded_history_snapshot(
                controls("new"),
                &data,
                false,
                &json!({"maxWireBytes": 2, "maxDecodeBytes": 4})
            )
            .status,
            503
        );
    }

    #[test]
    fn history_caps_cursor_detail_and_thread_commands_conform_to_remote_v3() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
        let auth = AuthStore::open(&tmp.path().join("auth.json"));
        let events = EventBus::new();

        let (pairing, _, _) = auth
            .mint_pairing_with_options(
                crate::auth::PairingOptions {
                    scopes: OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect(),
                    label: None,
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .expect("mint");
        let token = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange")["accessToken"]
            .as_str()
            .expect("token")
            .to_owned();

        db.upsert_project(
            &json!({
                "id": "p1",
                "name": "Repo",
                "location": { "kind": "posix", "path": "/tmp/repo" },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .expect("project");
        for (tid, order) in [("t1", 0), ("t2", 1)] {
            db.upsert_thread(
                &json!({
                    "id": tid,
                    "projectId": "p1",
                    "title": tid,
                    "agentKind": "claude",
                    "config": { "model": "sonnet" },
                    "status": "idle",
                    "attention": "none",
                    "canResumeWithConfig": false,
                    "archived": false,
                    "done": false,
                    "starred": false,
                    "presentationMode": "gui",
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z"
                }),
                order,
                &events,
            )
            .expect("thread");
        }
        db.apply_thread_runtime_events(
            "t1",
            &[
                json!({
                    "type": "item.started",
                    "threadId": "t1",
                    "itemId": "cmd-item-1",
                    "itemType": "command_execution",
                    "payload": { "command": "echo hi", "metadata": { "exitCode": null } }
                }),
                json!({
                    "type": "content.delta",
                    "threadId": "t1",
                    "itemId": "cmd-item-1",
                    "stream": "stdout",
                    "delta": "hi\n"
                }),
                json!({
                    "type": "item.completed",
                    "threadId": "t1",
                    "itemId": "cmd-item-1"
                }),
                json!({
                    "type": "item.started", "threadId": "t1",
                    "itemId": "file-1", "itemType": "file_change",
                    "payload": {
                        "path": "src/lib.rs",
                        "diffSummary": { "added": 1, "removed": 0 },
                        "diff": "x".repeat(8192)
                    }
                }),
                json!({
                    "type": "item.completed", "threadId": "t1", "itemId": "file-1"
                }),
            ],
            &events,
        )
        .expect("runtime item");

        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "desktop",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            forwards: None,
            environments: None,
            db: Some(&db),
            auth: Some(&auth),
            events: &events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
            base_dir: None,
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
            child_media: None,
            uptime_ms: 0,
            requests_total: 0,
            ws_active: 0,
            helpers: None,
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: None,
        };

        let headers = vec![
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];

        let receipt_db = rusqlite::Connection::open(tmp.path().join("state.sqlite")).unwrap();
        receipt_db.execute_batch(
            "INSERT INTO thread_runtime_gap_notices VALUES('t2','gap2:s5','suspect','unclean-epoch',1,8,1,50,50);"
        ).unwrap();
        for (command_id, body, outcome) in [
            (
                "ack-legacy",
                br#"{"episodeToken":"gap2:s5"}"#.as_slice(),
                "already",
            ),
            (
                "ack-prefix",
                br#"{"episodeToken":"GAP2:s5"}"#.as_slice(),
                "stale",
            ),
            (
                "ack-epoch",
                br#"{"episodeToken":"gap2:s05"}"#.as_slice(),
                "stale",
            ),
        ] {
            let mut request_headers = headers.clone();
            request_headers.push((REMOTE_COMMAND_ID_HEADER.to_owned(), command_id.to_owned()));
            let response = dispatch_v3_api(
                &V3Request {
                    method: "POST",
                    path: "/api/threads/t2/runtime/gap/acknowledge",
                    query: &[("notices".to_owned(), "v1".to_owned())],
                    headers: &request_headers,
                    body,
                },
                &ctx,
            )
            .unwrap();
            assert_eq!(response.status, 200);
            let result: Value = serde_json::from_slice(&response.body).unwrap();
            assert_eq!(result["outcome"], outcome);
        }
        let mut ack_headers = headers.clone();
        ack_headers.push((
            REMOTE_COMMAND_ID_HEADER.to_owned(),
            "ack-failure".to_owned(),
        ));
        let ack_query = vec![("notices".to_owned(), "v1".to_owned())];
        let ack_body = br#"{"episodeToken":"gap2:s1"}"#;
        let acknowledge = |headers: &[(String, String)]| {
            dispatch_v3_api(
                &V3Request {
                    method: "POST",
                    path: "/api/threads/t1/runtime/gap/acknowledge",
                    query: &ack_query,
                    headers,
                    body: ack_body,
                },
                &ctx,
            )
            .unwrap()
        };
        receipt_db.execute_batch("CREATE TRIGGER deny_claim BEFORE INSERT ON remote_command_receipts BEGIN SELECT RAISE(ABORT, 'claim failed'); END;").unwrap();
        assert_eq!(acknowledge(&ack_headers).status, 503);
        receipt_db.execute_batch("DROP TRIGGER deny_claim; CREATE TRIGGER deny_complete BEFORE UPDATE ON remote_command_receipts BEGIN SELECT RAISE(ABORT, 'complete failed'); END;").unwrap();
        assert_eq!(acknowledge(&ack_headers).status, 503);
        receipt_db
            .execute_batch("DROP TRIGGER deny_complete")
            .unwrap();
        assert_eq!(acknowledge(&ack_headers).status, 409);

        receipt_db.execute_batch(
            "INSERT INTO thread_runtime_gap_notices VALUES('t1','invalid-token','suspect','unclean-epoch',1,8,1,50,50);"
        ).unwrap();
        let mut retry_headers = headers.clone();
        retry_headers.push((
            REMOTE_COMMAND_ID_HEADER.to_owned(),
            "ack-read-failure".to_owned(),
        ));
        assert_eq!(acknowledge(&retry_headers).status, 503);
        receipt_db
            .execute_batch("DELETE FROM thread_runtime_gap_notices WHERE thread_id='t1'")
            .unwrap();
        let retried = acknowledge(&retry_headers);
        assert_eq!(retried.status, 200);
        assert_eq!(
            serde_json::from_slice::<Value>(&retried.body).unwrap()["outcome"],
            "stale"
        );

        // History snapshot carries ct1/hr1 cursor and reads=bounded-v1.
        let history_query = vec![
            ("reads".to_owned(), "bounded-v1".to_owned()),
            ("notices".to_owned(), "v1".to_owned()),
            ("projection".to_owned(), "details-v1".to_owned()),
            ("deferBodies".to_owned(), "file_change".to_owned()),
        ];
        let hist = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/threads/t1/history",
                query: &history_query,
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .expect("history matched");
        assert_eq!(hist.status, 200);
        let hist_json: Value = serde_json::from_slice(&hist.body).expect("hist json");
        assert_eq!(hist_json["reads"], json!("bounded-v1"));
        assert_eq!(hist_json["historyProjection"], json!("details-v1"));
        assert_eq!(
            hist_json["runtimeItems"][0]["payload"]["metadata"].get("exitCode"),
            Some(&Value::Null)
        );
        let last = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/threads/t1/history/items",
                query: &[
                    ("limit".to_owned(), "10".to_owned()),
                    ("notices".to_owned(), "v1".to_owned()),
                ],
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .unwrap();
        assert_eq!(last.status, 200);
        let page: Value = serde_json::from_slice(&last.body).unwrap();
        assert_eq!(page.get("nextCursor"), Some(&Value::Null));
        assert_eq!(
            page["items"][0]["payload"]["metadata"].get("exitCode"),
            Some(&Value::Null)
        );
        assert!(page["items"][0].get("parentItemId").is_none());
        assert!(hist_json.get("followUpQueue").is_none());
        assert_eq!(
            hist_json["runtimeItems"]
                .as_array()
                .expect("history items")
                .iter()
                .filter_map(|item| item.get("id").and_then(Value::as_str))
                .collect::<Vec<_>>(),
            vec!["cmd-item-1", "file-1"]
        );
        let file = &hist_json["runtimeItems"][1];
        assert_eq!(file["detailsDeferred"], true);
        assert!(file["payload"].get("diff").is_none());
        assert_eq!(file["payload"]["path"], "src/lib.rs");
        assert!(
            hist_json["runtimeResumeCursor"]
                .as_str()
                .is_some_and(|c| c.starts_with("hr1."))
        );

        for (id, name, value, status, code) in [
            ("file-1", "maxBytes", "1", 422, "read_item_too_large"),
            (
                "file-1",
                "projection",
                "bad",
                400,
                "invalid_history_projection",
            ),
            (
                "missing",
                "projection",
                "details-v1",
                404,
                "runtime_item_not_found",
            ),
        ] {
            let response = dispatch_v3_api(
                &V3Request {
                    method: "GET",
                    path: &format!("/api/threads/t1/history/items/{id}"),
                    query: &[(name.to_owned(), value.to_owned())],
                    headers: &headers,
                    body: &[],
                },
                &ctx,
            )
            .expect("detail route");
            assert_eq!(response.status, status);
            let error: Value = serde_json::from_slice(&response.body).expect("detail error");
            assert_eq!(error["error"]["code"], code);
        }

        for (name, raw, status, code) in [
            ("maxBytes", "1", 422, "read_item_too_large"),
            ("maxBytes", "01", 400, "invalid_max_bytes"),
            (
                "maxDecodeBytes",
                "9007199254740992",
                400,
                "invalid_max_decode_bytes",
            ),
            (
                "completedTurnsLimit",
                "501",
                400,
                "invalid_completed_turns_limit",
            ),
        ] {
            let mut query = history_query.clone();
            query.push((name.to_owned(), raw.to_owned()));
            let response = dispatch_v3_api(
                &V3Request {
                    method: "GET",
                    path: "/api/threads/t1/history/items",
                    query: &query,
                    headers: &headers,
                    body: &[],
                },
                &ctx,
            )
            .expect("items route");
            assert_eq!(response.status, status, "{name}={raw}");
            let refusal: Value = serde_json::from_slice(&response.body).expect("typed refusal");
            assert_eq!(refusal["error"]["code"], code);
            if status == 422 {
                assert_eq!(refusal["readItem"]["id"], "file-1");
                assert_eq!(refusal["readItem"]["maxBytes"], 1);
            }
        }

        for (limit, expected) in [("500", 200), ("501", 400), ("0", 400), ("bad", 400)] {
            let mut query = history_query.clone();
            query.push(("limit".to_owned(), limit.to_owned()));
            let response = dispatch_v3_api(
                &V3Request {
                    method: "GET",
                    path: "/api/threads/t1/history/items",
                    query: &query,
                    headers: &headers,
                    body: &[],
                },
                &ctx,
            )
            .expect("items matched");
            assert_eq!(response.status, expected, "limit={limit}");
        }

        db.apply_thread_runtime_events(
            "t2",
            &[
                json!({"type":"item.started","threadId":"t2","itemId":"q","itemType":"user_message"}),
                json!({"type":"item.started","threadId":"t2","itemId":"tool","itemType":"tool_call"}),
                json!({"type":"item.started","threadId":"t2","itemId":"a","itemType":"assistant_message"}),
            ],
            &events,
        ).unwrap();
        for path in [
            "/api/threads/t2/history/items",
            "/api/threads/t2/history/conversation",
        ] {
            let mut query = vec![
                ("reads".to_owned(), "bounded-v1".to_owned()),
                ("notices".to_owned(), "v1".to_owned()),
                ("limit".to_owned(), "1".to_owned()),
            ];
            let page = |query: &[(String, String)]| {
                let response = dispatch_v3_api(
                    &V3Request {
                        method: "GET",
                        path,
                        query,
                        headers: &headers,
                        body: &[],
                    },
                    &ctx,
                )
                .unwrap();
                assert_eq!(response.status, 200);
                serde_json::from_slice::<Value>(&response.body).unwrap()
            };
            let first = page(&query);
            assert_eq!(first["reads"], "bounded-v1");
            assert!(first["runtimeNotice"].is_object());
            assert_eq!(first["items"].as_array().unwrap().len(), 1);
            assert_eq!(first["items"][0]["id"], "a");
            query.push((
                "beforePosition".to_owned(),
                first["nextCursor"].as_i64().unwrap().to_string(),
            ));
            let second = page(&query);
            if path.ends_with("/conversation") {
                assert_eq!(second["items"][0]["id"], "q");
                assert_eq!(second.get("nextCursor"), Some(&Value::Null));
            } else {
                assert_eq!(second["items"][0]["id"], "tool");
            }
        }

        // A missing revision must not match an empty stamp from a failed read.
        receipt_db
            .execute_batch("ALTER TABLE thread_history_revisions RENAME TO unavailable_revisions")
            .unwrap();
        let mut changes_query = history_query.clone();
        changes_query.push((
            "cursor".to_owned(),
            events.thread_history_cursor("t1", events.current_seq(), ""),
        ));
        let changes = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/threads/t1/history/changes",
                query: &changes_query,
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .expect("changes");
        receipt_db
            .execute_batch("ALTER TABLE unavailable_revisions RENAME TO thread_history_revisions")
            .unwrap();
        assert_eq!(changes.status, 200);
        assert_eq!(changes.content_length, None);
        let body: Value = serde_json::from_slice(&changes.body).unwrap();
        assert_eq!(body["kind"], "snapshot");
        assert_eq!(body["snapshot"]["thread"], hist_json["thread"]);
        assert_eq!(body["snapshot"]["runtimeItems"], hist_json["runtimeItems"]);
        assert_eq!(
            body["snapshot"]["completedTurns"],
            hist_json["completedTurns"]
        );
        assert_eq!(
            body["snapshot"]["historyProjection"],
            hist_json["historyProjection"]
        );
        assert!(body["snapshot"].get("runtimeResumeCursor").is_none());

        // Item detail preserves item.streams object.
        let detail_query = vec![("notices".to_owned(), "v1".to_owned())];
        let detail = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/threads/t1/history/items/cmd-item-1",
                query: &detail_query,
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .expect("detail matched");
        assert_eq!(detail.status, 200);
        let detail_json: Value = serde_json::from_slice(&detail.body).expect("detail json");
        assert!(detail_json["item"]["streams"].is_object());

        let detail = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/threads/t1/history/items/file-1",
                query: &detail_query,
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .expect("file detail matched");
        assert_eq!(detail.status, 200);
        let full: Value = serde_json::from_slice(&detail.body).expect("file detail");
        assert_eq!(full["item"]["payload"]["diff"], "x".repeat(8192));

        // Thread reorder via catalog_intent_v2 succeeds.
        let mut cmd_headers = headers.clone();
        cmd_headers.push((
            REMOTE_COMMAND_ID_HEADER.to_owned(),
            "cmd-reord-1".to_owned(),
        ));
        let reorder_body = serde_json::to_vec(&json!({
            "kind": "reorder",
            "projectId": "p1",
            "targetThreadId": "t1",
            "placement": "before"
        }))
        .expect("reorder json");
        let reorder = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/threads/t2/command",
                query: &[],
                headers: &cmd_headers,
                body: &reorder_body,
            },
            &ctx,
        )
        .expect("reorder matched");
        assert_eq!(reorder.status, 200);
        let sequence = events.current_seq();
        let replay = |body: &[u8]| {
            dispatch_v3_api(
                &V3Request {
                    method: "POST",
                    path: "/api/threads/t2/command",
                    query: &[],
                    headers: &cmd_headers,
                    body,
                },
                &ctx,
            )
            .unwrap()
        };
        assert_eq!(replay(&reorder_body).status, 200);
        assert_eq!(events.current_seq(), sequence);
        let conflict = replay(br#"{"kind":"set-workspace","workspaceId":"w"}"#);
        assert_eq!(conflict.status, 409);
        assert_eq!(
            serde_json::from_slice::<Value>(&conflict.body).unwrap()["error"]["code"],
            "command_id_conflict"
        );
        let operator = auth
            .mint_pairing_with_options(
                crate::auth::PairingOptions {
                    scopes: vec!["session:operate".to_owned()],
                    label: None,
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .unwrap()
            .0;
        let access = auth.exchange_pairing(&operator, None, None).unwrap();
        let mut restricted = headers.clone();
        restricted[0].1 = format!("Bearer {}", access["accessToken"].as_str().unwrap());
        let import = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/threads/t2/command",
                query: &[],
                headers: &restricted,
                body: br#"{"kind":"import-session"}"#,
            },
            &ctx,
        )
        .unwrap();
        assert_eq!(import.status, 403);

        // Idempotent delete returns 200 { ok: true } even when thread is absent.
        let del_body = serde_json::to_vec(&json!({ "kind": "delete" })).expect("del json");
        let del = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/threads/absent-thread/command",
                query: &[],
                headers: &headers,
                body: &del_body,
            },
            &ctx,
        )
        .expect("delete matched");
        assert_eq!(del.status, 200);
        assert_eq!(
            serde_json::from_slice::<Value>(&del.body).unwrap(),
            json!({ "ok": true })
        );
    }

    #[test]
    fn exact_gap_identity_survives_reopen_in_a_later_epoch() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("state.sqlite");
        {
            let _db = EmbeddedDb::open(&path).unwrap();
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch("
                INSERT INTO projects(id,name,location_kind,location_path,created_at)
                  VALUES ('p','test','posix','/tmp','2026-01-01');
                INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                  VALUES ('t1','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
                INSERT INTO thread_runtime_gaps(thread_id, episode_id, reason, refused_events, refused_bytes, epoch, created_at)
                VALUES ('t1', '766da4ab-0b20-4456-9cf0-7ee037449218', 'degraded', 2, 42, 0, 7);
                UPDATE runtime_persistence_epoch SET epoch = 5 WHERE id = 1;
            ").unwrap();
        }
        let db = EmbeddedDb::open(&path).unwrap();
        let (gap, _) = db.read_runtime_gap_and_notice("t1").unwrap();
        let gap = gap.unwrap();
        assert_eq!(gap["token"], "gap2:e766da4ab-0b20-4456-9cf0-7ee037449218");
        assert_eq!(gap["source"], "exact");
        assert_eq!(gap["reason"], "degraded");
        assert_eq!(gap["refusedEvents"], 2);
        assert_eq!(gap["refusedBytes"], 42);
        assert_eq!(
            super::check_runtime_notice_gate(&db, "t1", true)
                .unwrap_err()
                .status,
            503
        );
    }
    #[test]
    fn history_gates_fail_closed_when_gap_lookup_fails() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("state.sqlite");
        let db = EmbeddedDb::open(&path).unwrap();
        assert!(super::check_runtime_notice_gate(&db, "t1", true).is_ok());
        let conn = rusqlite::Connection::open(path).unwrap();
        conn.execute_batch("DROP TABLE thread_runtime_gaps")
            .unwrap();
        assert_eq!(
            super::check_runtime_notice_gate(&db, "t1", true)
                .unwrap_err()
                .status,
            503
        );
    }
    #[test]
    fn completed_turn_cursor_round_trips_base64url_json() {
        let encoded = encode_completed_turn_cursor(250);
        assert!(encoded.starts_with("ct1."));
        assert_eq!(decode_completed_turn_cursor(&encoded), Some(250));
        assert_eq!(decode_completed_turn_cursor("ct1.42"), None);
        assert_eq!(
            decode_completed_turn_cursor(&encode_completed_turn_cursor(9_007_199_254_740_992)),
            None
        );
        assert_eq!(
            decode_completed_turn_cursor(&encode_completed_turn_cursor(-1)),
            None
        );
        assert_eq!(decode_completed_turn_cursor("bad"), None);
    }

    #[test]
    fn thread_command_fork_truncates_items_and_turns_and_preserves_source() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
        let auth = AuthStore::open(&tmp.path().join("auth.json"));
        let events = EventBus::new();

        let (pairing, _, _) = auth
            .mint_pairing_with_options(
                crate::auth::PairingOptions {
                    scopes: OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect(),
                    label: None,
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .expect("mint");
        let token = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange")["accessToken"]
            .as_str()
            .expect("token")
            .to_owned();

        db.upsert_project(
            &json!({
                "id": "p1",
                "name": "Repo",
                "location": { "kind": "posix", "path": "/tmp/repo" },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .expect("project");
        db.upsert_thread(
            &json!({
                "id": "smoke-fork-source",
                "projectId": "p1",
                "title": "Fork smoke source",
                "agentKind": "codex",
                "config": { "model": "smoke-model" },
                "status": "inactive",
                "attention": "none",
                "canResumeWithConfig": true,
                "sessionRef": { "providerSessionId": "sess-src" },
                "archived": false,
                "done": false,
                "starred": false,
                "presentationMode": "gui",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .expect("source thread");
        db.execute_op(
            "replace_thread_runtime_items",
            &json!({
                "threadId": "smoke-fork-source",
                "items": [
                    {
                        "id": "fork-user-1",
                        "type": "user_message",
                        "state": "completed",
                        "payload": { "content": [{ "kind": "text", "text": "First source prompt" }] },
                        "streams": {}
                    },
                    {
                        "id": "fork-answer-1",
                        "type": "assistant_message",
                        "state": "completed",
                        "streams": { "assistant_text": "First source answer" }
                    },
                    {
                        "id": "fork-user-2",
                        "type": "user_message",
                        "state": "completed",
                        "payload": { "content": [{ "kind": "text", "text": "Later source prompt" }] },
                        "streams": {}
                    },
                    {
                        "id": "fork-answer-2",
                        "type": "assistant_message",
                        "state": "completed",
                        "streams": { "assistant_text": "Later source answer" }
                    }
                ]
            }),
        )
        .expect("seed items");
        db.execute_op(
            "replace_thread_completed_turns",
            &json!({
                "threadId": "smoke-fork-source",
                "turns": [
                    {
                        "startedAt": "2026-10-20T10:01:00.000Z",
                        "endedAt": "2026-10-20T10:01:02.000Z",
                        "anchorItemId": "fork-answer-1"
                    },
                    {
                        "startedAt": "2026-10-20T10:02:00.000Z",
                        "endedAt": "2026-10-20T10:02:02.000Z",
                        "anchorItemId": "fork-answer-2"
                    }
                ]
            }),
        )
        .expect("seed turns");

        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "desktop",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            forwards: None,
            environments: None,
            db: Some(&db),
            auth: Some(&auth),
            events: &events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
            base_dir: None,
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
            child_media: None,
            uptime_ms: 0,
            requests_total: 0,
            ws_active: 0,
            helpers: None,
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: None,
        };

        let headers = vec![
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
            (REMOTE_COMMAND_ID_HEADER.to_owned(), "cmd-fork-1".to_owned()),
        ];
        let fork_body = serde_json::to_vec(&json!({
            "kind": "fork",
            "sourceThreadId": "smoke-fork-source",
            "throughItemId": "fork-answer-1",
            "title": "Forked from answer 1"
        }))
        .expect("fork json");
        let fork_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/threads/fork-thread-1/command",
                query: &[],
                headers: &headers,
                body: &fork_body,
            },
            &ctx,
        )
        .expect("fork matched");
        assert_eq!(
            fork_resp.status,
            200,
            "{}",
            String::from_utf8_lossy(&fork_resp.body)
        );
        let fork_json: Value = serde_json::from_slice(&fork_resp.body).expect("fork resp json");
        assert_eq!(fork_json["ok"], json!(true));
        assert_eq!(
            fork_json["thread"]["forkedFrom"]["threadId"],
            json!("smoke-fork-source")
        );
        assert_eq!(
            fork_json["thread"]["forkedFrom"]["throughItemId"],
            json!("fork-answer-1")
        );
        assert_eq!(
            fork_json["thread"]["forkedFrom"]["inheritedTurnCount"],
            json!(1)
        );
        assert_eq!(fork_json["thread"]["canResumeWithConfig"], json!(true));
        assert!(fork_json["thread"].get("sessionRef").is_none());

        // Idempotent replay returns the same 200 response.
        let replay_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/threads/fork-thread-1/command",
                query: &[],
                headers: &headers,
                body: &fork_body,
            },
            &ctx,
        )
        .expect("replay matched");
        assert_eq!(replay_resp.status, 200);
        assert_eq!(replay_resp.body, fork_resp.body);

        // Verify forked history has only the kept prefix and source history is unchanged.
        let hist_headers = vec![
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];
        let hist_query = vec![
            ("reads".to_owned(), "bounded-v1".to_owned()),
            ("notices".to_owned(), "v1".to_owned()),
        ];
        let fork_hist = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/threads/fork-thread-1/history",
                query: &hist_query,
                headers: &hist_headers,
                body: &[],
            },
            &ctx,
        )
        .expect("fork hist matched");
        assert_eq!(fork_hist.status, 200);
        let fork_hist_json: Value = serde_json::from_slice(&fork_hist.body).expect("fork hist");
        let fork_item_ids: Vec<&str> = fork_hist_json["runtimeItems"]
            .as_array()
            .expect("fork items")
            .iter()
            .filter_map(|i| i.get("id").and_then(Value::as_str))
            .collect();
        assert_eq!(fork_item_ids, vec!["fork-user-1", "fork-answer-1"]);
        assert_eq!(
            fork_hist_json["completedTurns"]
                .as_array()
                .expect("fork turns")
                .len(),
            1
        );

        let src_hist = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/threads/smoke-fork-source/history",
                query: &hist_query,
                headers: &hist_headers,
                body: &[],
            },
            &ctx,
        )
        .expect("src hist matched");
        assert_eq!(src_hist.status, 200);
        let src_hist_json: Value = serde_json::from_slice(&src_hist.body).expect("src hist");
        let src_item_ids: Vec<&str> = src_hist_json["runtimeItems"]
            .as_array()
            .expect("src items")
            .iter()
            .filter_map(|i| i.get("id").and_then(Value::as_str))
            .collect();
        assert_eq!(
            src_item_ids,
            vec![
                "fork-user-1",
                "fork-answer-1",
                "fork-user-2",
                "fork-answer-2"
            ]
        );

        // Missing throughItemId returns 404 item_not_found.
        let mut missing_headers = hist_headers;
        missing_headers.push((
            REMOTE_COMMAND_ID_HEADER.to_owned(),
            "cmd-fork-missing-item".to_owned(),
        ));
        let missing_body = serde_json::to_vec(&json!({
            "kind": "fork",
            "sourceThreadId": "smoke-fork-source",
            "throughItemId": "no-such-item",
            "title": "Bad fork"
        }))
        .expect("missing json");
        let missing_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/threads/fork-thread-missing/command",
                query: &[],
                headers: &missing_headers,
                body: &missing_body,
            },
            &ctx,
        )
        .expect("missing matched");
        assert_eq!(missing_resp.status, 404);
    }

    #[cfg(unix)]
    #[test]
    fn start_existing_ensure_running_allows_empty_prompt_hydrates_persisted_and_rejects_new_input()
    {
        let tmp = tempfile::tempdir().expect("temp dir");
        let db = std::sync::Arc::new(
            crate::db::EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db"),
        );
        let events = std::sync::Arc::new(crate::events::EventBus::new());
        let auth = crate::auth::AuthStore::open(&tmp.path().join("auth.json"));
        let scrollback = std::sync::Arc::new(
            crate::scrollback::TerminalScrollbackPersistence::with_defaults(std::sync::Arc::clone(
                &db,
            )),
        );
        let sessions = std::sync::Arc::new(poracode_supervisor::SupervisorSessionRegistry::new());
        let supervisor =
            std::sync::Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
                tmp.path().join("home"),
                std::sync::Arc::clone(&db),
                std::sync::Arc::clone(&events),
                scrollback,
                sessions,
            ));

        let (pairing, _, _) = auth
            .mint_pairing_with_options(
                crate::auth::PairingOptions {
                    scopes: OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect(),
                    label: None,
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .expect("mint");
        let token = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange")["accessToken"]
            .as_str()
            .expect("token")
            .to_owned();

        let repo_dir = tmp.path().join("repo");
        let worktree_dir = tmp.path().join("repo-wt");
        std::fs::create_dir_all(&repo_dir).expect("repo dir");
        std::fs::create_dir_all(&worktree_dir).expect("worktree dir");
        db.upsert_project(
            &json!({
                "id": "p-reopen",
                "name": "Repo",
                "location": { "kind": "posix", "path": repo_dir },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .expect("project");
        db.upsert_thread(
            &json!({
                "id": "old-term-1",
                "projectId": "p-reopen",
                "title": "Old thread",
                "agentKind": "claude",
                "config": { "model": "sonnet" },
                "sessionRef": { "providerSessionId": "old-sess-1", "discoveredAt": "2026-01-01T00:00:00.000Z" },
                "worktreePath": worktree_dir,
                "status": "idle",
                "attention": "none",
                "canResumeWithConfig": true,
                "archived": false,
                "done": false,
                "starred": false,
                "presentationMode": "terminal",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .expect("thread");

        let headers = vec![
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];
        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "desktop",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            forwards: None,
            environments: None,
            db: Some(db.as_ref()),
            auth: Some(&auth),
            events: events.as_ref(),
            native_supervisor: Some(&supervisor),
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
            base_dir: None,
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
            child_media: None,
            uptime_ms: 0,
            requests_total: 0,
            ws_active: 0,
            helpers: None,
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: None,
        };

        // 1. Persisted metadata is hydrated including worktreePath location & sessionRef.
        let hydrated = build_reopen_launch_payload(
            &db,
            "old-term-1",
            &json!({ "threadId": "old-term-1", "prompt": "", "segments": [], "ensureRunning": true }),
        )
        .expect("hydrated launch");
        assert_eq!(hydrated["projectLocation"]["path"], json!(worktree_dir));
        assert_eq!(hydrated["agentKind"], json!("claude"));
        assert_eq!(hydrated["config"], json!({ "model": "sonnet" }));
        assert_eq!(
            hydrated["sessionRef"]["providerSessionId"],
            json!("old-sess-1")
        );
        assert_eq!(hydrated["canResumeWithConfig"], json!(true));

        // 2. Start the terminal thread live with a harmless command, then reopen via /api/threads/start with prompt: "" & segments: [].
        supervisor
            .try_dispatch(
                "startThread",
                &json!({
                    "threadId": "old-term-1",
                    "projectLocation": { "kind": "posix", "path": worktree_dir },
                    "agentKind": "claude",
                    "presentationMode": "terminal",
                    "commandOverride": "/bin/sh",
                    "argsOverride": ["-c", "sleep 5"],
                    "config": { "model": "sonnet" },
                    "prompt": "",
                    "initialSize": { "cols": 120, "rows": 30 }
                }),
            )
            .expect("start live")
            .expect("live thread ok");

        let ok_body = serde_json::to_vec(&json!({
            "threadId": "old-term-1",
            "projectLocation": { "kind": "posix", "path": repo_dir },
            "agentKind": "claude",
            "config": { "model": "sonnet" },
            "prompt": "",
            "segments": [],
            "ensureRunning": true
        }))
        .expect("ok json");
        let ok_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/threads/start",
                query: &[],
                headers: &headers,
                body: &ok_body,
            },
            &ctx,
        )
        .expect("route matched");
        assert_eq!(ok_resp.status, 200);
        let ok_json: Value = serde_json::from_slice(&ok_resp.body).expect("ok parse");
        assert_eq!(ok_json["threadId"], json!("old-term-1"));

        // 3. Reopen with non-empty prompt, segments, providerSwitch, or userMessageItemId returns 400 invalid_reopen.
        for bad_payload in [
            json!({ "threadId": "old-term-1", "prompt": "hello", "ensureRunning": true }),
            json!({ "threadId": "old-term-1", "segments": [{ "kind": "text", "text": "hello" }], "ensureRunning": true }),
            json!({ "threadId": "old-term-1", "providerSwitch": { "fromAgentKind": "claude" }, "ensureRunning": true }),
            json!({ "threadId": "old-term-1", "userMessageItemId": "item-1", "ensureRunning": true }),
        ] {
            let bad_body = serde_json::to_vec(&bad_payload).expect("bad json");
            let bad_resp = dispatch_v3_api(
                &V3Request {
                    method: "POST",
                    path: "/api/threads/start",
                    query: &[],
                    headers: &headers,
                    body: &bad_body,
                },
                &ctx,
            )
            .expect("bad route matched");
            assert_eq!(bad_resp.status, 400);
            let bad_json: Value = serde_json::from_slice(&bad_resp.body).expect("bad parse");
            assert_eq!(bad_json["error"]["code"], json!("invalid_reopen"));
        }

        supervisor.clean_shutdown();
    }

    #[test]
    fn handle_agent_vision_serves_computer_use_vision_when_active() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db");
        let events = EventBus::new();
        db.upsert_project(
            &json!({
                "id": "p-vision",
                "name": "Vision Project",
                "path": dir.path(),
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .expect("project");
        db.upsert_thread(
            &json!({
                "id": "cu-vision-thread",
                "projectId": "p-vision",
                "title": "Vision thread",
                "agentKind": "claude",
                "status": "working",
                "attention": "none",
                "archived": false,
                "done": false,
                "starred": false,
                "presentationMode": "gui",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .expect("create thread");

        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let (pairing, _, _) = auth
            .mint_pairing_with_options(
                crate::auth::PairingOptions {
                    scopes: vec!["session:read".to_owned()],
                    label: None,
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .expect("mint");
        let token = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange")["accessToken"]
            .as_str()
            .expect("token")
            .to_owned();

        let service = std::sync::Arc::new(crate::computer_use::ComputerUseService::new());
        let driver = std::sync::Arc::new(
            crate::computer_use::dispatch::test_support::MockComputerUseDriver::default(),
        );
        *driver.window_state.lock().expect("window_state") =
            Some(crate::computer_use::ComputerUseWindowState {
                accessibility: Value::Null,
                mode: Some("passive".to_owned()),
                notes: None,
                screenshots: vec![crate::computer_use::ComputerUseScreenshot {
                    data: "AQID".to_owned(),
                    mime_type: "image/jpeg".to_owned(),
                    extra: Map::new(),
                }],
                window: crate::computer_use::ComputerUseWindow {
                    app: "TextEdit".to_owned(),
                    id: 7.0,
                    title: Some("Notes".to_owned()),
                    x: None,
                    y: None,
                    width: None,
                    height: None,
                    minimized: None,
                    extra: Map::new(),
                },
                extra: Map::new(),
            });
        let cfg = crate::computer_use::ComputerUseConfig {
            helper_root_dir: dir.path().join("helper"),
            state_dir: dir.path().join("cu-state"),
            locked_use_resources_dir: None,
            observation_settle_ms: Some(0),
        };
        let info = service
            .start_with_driver(driver, &cfg, false, false)
            .expect("start computer use");

        // Trigger one get_window_state call via MCP so vision store records the thread.
        let mcp_body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "get_window_state",
                "arguments": {
                    "window": { "app": "TextEdit", "id": 7 }
                }
            }
        });
        let call_url = format!("{}/mcp?thread=cu-vision-thread", info.url);
        let addr = call_url
            .trim_start_matches("http://")
            .split('/')
            .next()
            .expect("addr");
        let mut stream = std::net::TcpStream::connect(addr).expect("connect mcp");
        let body_bytes = serde_json::to_vec(&mcp_body).expect("json");
        let req_bytes = format!(
            "POST /mcp?thread=cu-vision-thread HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            info.token,
            body_bytes.len()
        );
        use std::io::{Read as _, Write as _};
        stream.write_all(req_bytes.as_bytes()).expect("write head");
        stream.write_all(&body_bytes).expect("write body");
        let mut raw_reply = Vec::new();
        stream.read_to_end(&mut raw_reply).expect("read reply");
        assert!(String::from_utf8_lossy(&raw_reply).contains("200 OK"));

        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "desktop",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            forwards: None,
            environments: None,
            db: Some(&db),
            auth: Some(&auth),
            events: &events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
            base_dir: None,
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
            child_media: None,
            uptime_ms: 0,
            requests_total: 0,
            ws_active: 0,
            helpers: None,
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: Some(&service),
        };
        let headers = vec![("authorization".to_owned(), format!("Bearer {token}"))];
        let resp = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/threads/cu-vision-thread/agent-vision",
                query: &[],
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .expect("vision route matched");
        assert_eq!(resp.status, 200);
        let parsed: Value = serde_json::from_slice(&resp.body).expect("vision json");
        assert_eq!(parsed["source"], json!("computer"));
        assert_eq!(parsed["toolName"], json!("get_window_state"));
        assert_eq!(parsed["target"], json!("Notes"));
        assert_eq!(parsed["image"], json!("data:image/jpeg;base64,AQID"));

        service.dispose();
    }
}
