//! Remote-v3 thread, history, terminal, runtime-gap, and thread-transfer route handlers.

use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::auth::AuthenticatedSession;
use crate::db::SingleHistoryItem;
use poracode_hostdb_writer::export_session::export_session;
use poracode_hostdb_writer::transfer_import::{ImportMode, import_transfer};

use super::{
    REMOTE_BOUNDED_READS_DECLARATION, RUNTIME_HISTORY_NOTICES_DECLARATION, V3DispatchContext,
    V3Request, V3Response,
};

const MAX_TRANSFER_CHUNK_BYTES: usize = 4 * 1024 * 1024;

/// Dispatch one route in the `Threads` group.
pub fn handle(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    match route_id {
        "thread-list" => handle_thread_list(req, ctx),
        "cross-host-read-relay-register" => handle_cross_host_relay_register(req, ctx, session),
        "thread-item-presentations" => handle_item_presentations(req, ctx, params),
        "thread-agent-vision" => handle_agent_vision(req, ctx, params),
        "thread-history-changes" => handle_history_changes(req, ctx, params),
        "thread-history-item" => handle_history_item(req, ctx, params),
        "thread-history-prompts" => handle_history_prompts(ctx, params),
        "thread-history-conversation" => handle_history_conversation(req, ctx, params),
        "thread-history-items" => handle_history_items(req, ctx, params),
        "thread-history" => handle_thread_history(req, ctx, params),
        "thread-turns" => handle_thread_turns(req, ctx, params),
        "thread-start-existing" | "thread-runtime-start" => {
            handle_thread_start_existing(req, ctx, session)
        }
        "terminal-start" => handle_terminal_start(req, ctx),
        "thread-runtime-truncate" => handle_runtime_truncate(req, ctx, params),
        "thread-checkpoint-revert" => handle_checkpoint_revert(req, ctx, params, session),
        "thread-command" | "thread-runtime-command" => {
            handle_thread_command(req, ctx, params, session)
        }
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

fn handle_thread_list(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    if req.query_param("reads") == Some(REMOTE_BOUNDED_READS_DECLARATION) {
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
        });
        let cursor = req
            .query_param("cursor")
            .map(|s| json!(s))
            .unwrap_or(Value::Null);
        return match db.execute_op(
            "read_catalog_thread_page",
            &json!({
                "negotiation": negotiation,
                "projection": { "gitSummaries": {} },
                "cursor": cursor,
            }),
        ) {
            Ok(val) => super::session::map_catalog_read_result(val, false, None),
            Err(err) => V3Response::error(400, &err.code, &err.message),
        };
    }

    let limit = req.query_i64("limit").unwrap_or(100);
    let cursor = req.query_param("cursor");
    match db.execute_op(
        "read_threads_page",
        &json!({
            "limit": limit,
            "cursor": cursor,
        }),
    ) {
        Ok(val) => V3Response::json(200, val),
        Err(_) => match db.threads(None) {
            Ok(rows) => V3Response::json(200, json!({ "threads": rows })),
            Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
        },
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
    let Some(bridge) = ctx.supervisor_bridge else {
        return V3Response::error(
            503,
            "relay_unavailable",
            "Cross-host read relay is unavailable.",
        );
    };
    let session_id = session.map(|s| s.session_id.as_str()).unwrap_or("");
    match bridge.request(
        "registerCrossHostReadRelay",
        json!({ "sessionId": session_id, "registration": body }),
    ) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(409, "relay_registration_refused", &err.to_string()),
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
    let mut body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("threadId".to_owned(), json!(thread_id));
    }
    match db.execute_op("read_presentation_sources", &body) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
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
    if let Some(bridge) = ctx.supervisor_bridge
        && let Ok(val) = bridge.request(
            "readAgentVision",
            json!({ "threadId": thread_id, "preview": preview }),
        )
    {
        return V3Response::json(200, val);
    }
    V3Response::json(200, Value::Null)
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
    if !db.thread_exists(thread_id) {
        return V3Response::error(404, "thread_not_found", "Thread not found.");
    }
    let mut payload = Map::new();
    payload.insert("threadId".to_owned(), json!(thread_id));
    if let Some(after_seq) = req.query_i64("afterSeq") {
        payload.insert("afterSeq".to_owned(), json!(after_seq));
    }
    if let Some(cursor) = req.query_param("cursor") {
        payload.insert("cursor".to_owned(), json!(cursor));
    }
    if let Some(proj) = req.query_param("projection") {
        payload.insert("projection".to_owned(), json!(proj));
    }
    if let Some(defer) = req.query_param("deferBodies") {
        payload.insert(
            "deferBodies".to_owned(),
            json!(defer == "1" || defer == "true"),
        );
    }
    if let Some(target) = req.query_i64("targetTimelineEntryCount") {
        payload.insert("targetTimelineEntryCount".to_owned(), json!(target));
    }
    if let Some(mb) = req.query_i64("maxBytes") {
        payload.insert("maxBytes".to_owned(), json!(mb));
    }
    match db.execute_op("read_history_resume", &Value::Object(payload)) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

fn handle_history_item(
    _req: &V3Request<'_>,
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
    match db.thread_history_item(thread_id, item_id) {
        Ok(SingleHistoryItem::Found(item)) => V3Response::json(
            200,
            json!({
                "threadId": thread_id,
                "itemId": item_id,
                "position": item.get("position").cloned().unwrap_or(Value::Null),
                "item": item,
            }),
        ),
        Ok(SingleHistoryItem::ThreadMissing) => {
            V3Response::error(404, "thread_not_found", "Thread not found.")
        }
        Ok(SingleHistoryItem::ItemMissing) => {
            V3Response::error(404, "item_not_found", "History item not found.")
        }
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

fn handle_history_prompts(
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
    match db.thread_prompt_index(thread_id) {
        Ok(Some(val)) => V3Response::json(200, val),
        Ok(None) => V3Response::error(404, "thread_not_found", "Thread not found."),
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

fn handle_history_conversation(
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
    let limit = req.query_i64("limit").unwrap_or(50).clamp(1, 500);
    let before = req.query_i64("beforePosition");
    match db.execute_op(
        "read_thread_conversation_page",
        &json!({
            "threadId": thread_id,
            "beforePosition": before,
            "limit": limit,
        }),
    ) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

fn handle_history_items(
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
    let limit = req.query_usize("limit").unwrap_or(50);
    let before = req
        .query_i64("beforePosition")
        .or_else(|| req.query_i64("beforeSeq"));
    match db.thread_history_items_page(thread_id, limit, before) {
        Ok(Some(val)) => V3Response::json(200, val),
        Ok(None) => V3Response::error(404, "thread_not_found", "Thread not found."),
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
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
    if req.query_param("reads") == Some(REMOTE_BOUNDED_READS_DECLARATION) {
        let target = req.query_i64("targetTimelineEntryCount").unwrap_or(80);
        let limit = req.query_i64("completedTurnsLimit").unwrap_or(50);
        let max_bytes = req.query_i64("maxBytes").unwrap_or(2 * 1024 * 1024);
        let input = json!({
            "projection": req.query_param("projection").unwrap_or("timeline"),
            "deferBodies": req.query_param("deferBodies").is_some_and(|v| v == "1" || v == "true"),
            "omitScrollback": req.query_param("omitScrollback").is_some_and(|v| v == "1" || v == "true"),
            "targetTimelineEntryCount": target,
            "completedTurnsLimit": limit,
            "caps": {
                "maxBytes": max_bytes,
                "maxItems": 500,
                "maxTurns": 500,
            }
        });
        if let Ok(mut val) = db.execute_op(
            "read_bounded_snapshot",
            &json!({ "threadId": thread_id, "input": input }),
        ) {
            if let Some(durable) = ctx.durable
                && let Some(obj) = val.as_object_mut()
            {
                let summaries = durable.git_summaries_for(&[thread_id]);
                if let Some(summary) = summaries.get(thread_id) {
                    obj.insert("gitSummary".to_owned(), summary.clone());
                }
            }
            return V3Response::json(200, val);
        }
    }
    match db.thread_history(thread_id) {
        Ok(Some(val)) => V3Response::json(200, val),
        Ok(None) => V3Response::error(404, "thread_not_found", "Thread not found."),
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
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
    if req.query_param("reads") != Some(REMOTE_BOUNDED_READS_DECLARATION) {
        return V3Response::error(
            400,
            "invalid_bounded_read",
            "GET /api/threads/{threadId}/turns requires reads=bounded-v1.",
        );
    }
    let limit = req.query_i64("limit").unwrap_or(50);
    let cursor = req
        .query_param("cursor")
        .map(|s| json!(s))
        .unwrap_or(Value::Null);
    let max_bytes = req.query_i64("maxBytes").unwrap_or(1024 * 1024);
    match db.execute_op(
        "read_completed_turn_page",
        &json!({
            "input": {
                "threadId": thread_id,
                "cursor": cursor,
                "limit": limit,
                "caps": { "maxBytes": max_bytes, "maxTurns": 500 }
            }
        }),
    ) {
        Ok(val) => V3Response::json(200, val),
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
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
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
        if body.get("prompt").is_some_and(|v| !v.is_null())
            || body.get("segments").is_some_and(|v| !v.is_null())
            || body.get("providerSwitch").is_some_and(|v| !v.is_null())
        {
            return V3Response::error(
                400,
                "invalid_reopen",
                "Thread reopen cannot include new input or a provider switch.",
            );
        }
        return match ctx.call_supervisor("ensureThreadRunning", body) {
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
        "/api/threads/start",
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
    if let Some(obj) = body.as_object_mut() {
        obj.insert("threadId".to_owned(), json!(thread_id));
    }
    match db.execute_op("truncate_thread_runtime_after", &body) {
        Ok(_) => {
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
    let cmd_id = match req.require_command_id("checkpoint-revert") {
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
    let resp = run_receipted_supervisor_call(
        db,
        ctx,
        Some(&cmd_id),
        req.path,
        session,
        "revertCheckpoint",
        body,
    );
    if resp.status == 200 {
        ctx.events.publish(json!({
            "type": "remote-threads-changed",
            "kind": "remote-threads-changed",
            "threadIds": [thread_id],
        }));
    }
    resp
}

fn handle_thread_command(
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

    let is_catalog_kind = matches!(
        kind.as_str(),
        "reorder" | "reorder-flat" | "set-workspace" | "remove-threads" | "delete-worktree-group"
    );
    let cmd_id = if is_catalog_kind {
        match req.require_command_id(&kind) {
            Ok(id) => Some(id),
            Err(resp) => return resp,
        }
    } else {
        match req.command_id() {
            Ok(id) => id,
            Err(resp) => return resp,
        }
    };

    match kind.as_str() {
        "start" => {
            if body.get("providerSwitch").is_some_and(|v| !v.is_null()) {
                return V3Response::error(
                    400,
                    "provider_switch_route_invalid",
                    "Provider switches must use the existing-thread start endpoint.",
                );
            }
            let project_id = body.get("projectId").and_then(Value::as_str).unwrap_or("");
            if !project_id.is_empty() && !db.project_exists(project_id) {
                return V3Response::error(404, "project_not_found", "Project not found.");
            }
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
        "rename" | "set-done" | "set-starred" | "set-archived" => {
            let mut update = Map::new();
            match kind.as_str() {
                "rename" => {
                    if let Some(title) = body.get("title") {
                        update.insert("title".to_owned(), title.clone());
                    }
                }
                "set-done" => {
                    if let Some(done) = body.get("done") {
                        update.insert("done".to_owned(), done.clone());
                    }
                }
                "set-starred" => {
                    if let Some(starred) = body.get("starred") {
                        update.insert("starred".to_owned(), starred.clone());
                    }
                }
                "set-archived" => {
                    if let Some(archived) = body.get("archived") {
                        update.insert("archived".to_owned(), archived.clone());
                    }
                }
                _ => {}
            }
            match db.update_thread_metadata(thread_id, &Value::Object(update), ctx.events) {
                Ok(Some(_)) => {
                    ctx.events.publish(json!({
                        "type": "remote-threads-changed",
                        "kind": "remote-threads-changed",
                        "threadIds": [thread_id],
                    }));
                    V3Response::json(200, json!({ "ok": true }))
                }
                Ok(None) => V3Response::error(404, "thread_not_found", "Thread not found."),
                Err(msg) => V3Response::error(400, "invalid_thread", &msg),
            }
        }
        "acknowledge" => {
            ctx.events.publish(json!({
                "type": "remote-threads-changed",
                "kind": "remote-threads-changed",
                "threadIds": [thread_id],
                "viewedThreadIds": [thread_id],
            }));
            V3Response::json(200, json!({ "ok": true }))
        }
        "delete" => match db.delete_thread(thread_id, ctx.events) {
            Ok(_) => V3Response::json(200, json!({ "ok": true })),
            Err(msg) => V3Response::error(400, "invalid_thread", &msg),
        },
        "reorder" | "reorder-flat" | "set-workspace" | "remove-threads" => {
            let op = match kind.as_str() {
                "reorder" | "reorder-flat" => "reorder_threads",
                "set-workspace" => "catalog_thread_patch",
                _ => "remove_threads",
            };
            match db.execute_op(op, &body) {
                Ok(_) => {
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
    if req.query_param("notices") != Some(RUNTIME_HISTORY_NOTICES_DECLARATION) {
        return V3Response::error(
            400,
            "runtime_history_notices_required",
            "This route requires notices=v1.",
        );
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
    match db.execute_op("read_thread_runtime_gap", &json!({ "threadId": thread_id })) {
        Ok(val) => V3Response::json(200, val),
        Err(_) => V3Response::json(200, json!({ "gap": null, "notice": null })),
    }
}

fn handle_runtime_gap_ack(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    _session: Option<&AuthenticatedSession>,
) -> V3Response {
    if req.query_param("notices") != Some(RUNTIME_HISTORY_NOTICES_DECLARATION) {
        return V3Response::error(
            400,
            "runtime_history_notices_required",
            "This route requires notices=v1.",
        );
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
    let mut body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("threadId".to_owned(), json!(thread_id));
        obj.insert("commandId".to_owned(), json!(cmd_id));
    }
    match db.execute_op("acknowledge_thread_runtime_gap", &body) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

fn handle_transfer_command(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(action) = body
        .get("kind")
        .or_else(|| body.get("action"))
        .and_then(Value::as_str)
    else {
        return V3Response::error(400, "invalid_request", "Transfer command kind is required.");
    };
    match action {
        "describe" => {
            let thread_id = body.get("threadId").and_then(Value::as_str).unwrap_or("");
            match db.execute_op("read_transfer_source", &json!({ "threadId": thread_id })) {
                Ok(val) => V3Response::json(200, val),
                Err(err) => V3Response::error(404, &err.code, &err.message),
            }
        }
        "export" => {
            let Some(base_dir) = ctx.base_dir else {
                return V3Response::error(
                    503,
                    "transfer_unavailable",
                    "Host base directory is not configured.",
                );
            };
            let thread_id = body.get("threadId").and_then(Value::as_str).unwrap_or("");
            if !db.thread_exists(thread_id) {
                return V3Response::error(404, "thread_not_found", "Thread not found.");
            }
            let db_path = base_dir.join("state.sqlite");
            let transfer_id = uuid::Uuid::new_v4().to_string();
            let export_dir = base_dir.join("transfers");
            if std::fs::create_dir_all(&export_dir).is_err() {
                return V3Response::error(
                    500,
                    "transfer_failed",
                    "Cannot create transfers directory.",
                );
            }
            let out_path = export_dir.join(format!("{transfer_id}.json"));
            let Ok(mut file) = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&out_path)
            else {
                return V3Response::error(
                    500,
                    "transfer_failed",
                    "Cannot create transfer export file.",
                );
            };
            let mut stderr_sink = std::io::sink();
            match export_session(&db_path, thread_id, None, &mut file, &mut stderr_sink) {
                Ok(summary) => V3Response::json(
                    200,
                    json!({
                        "transferId": transfer_id,
                        "bytes": summary.bytes,
                        "sha256": summary.sha256,
                    }),
                ),
                Err(err) => V3Response::error(400, &err.code, &err.message),
            }
        }
        "commit" => {
            let Some(base_dir) = ctx.base_dir else {
                return V3Response::error(
                    503,
                    "transfer_unavailable",
                    "Host base directory is not configured.",
                );
            };
            let Some(transfer_id) = body.get("transferId").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "transferId is required.");
            };
            let pkg_path = transfer_package_path(base_dir, transfer_id);
            let Ok(pkg_path) = pkg_path else {
                return V3Response::error(400, "invalid_request", "Invalid transferId.");
            };
            let db_path = base_dir.join("state.sqlite");
            let thread_file = base_dir
                .join("transfers")
                .join(format!("{transfer_id}.thread.json"));
            let thread_json = body.get("thread").cloned().unwrap_or_else(|| json!({}));
            if std::fs::write(&thread_file, thread_json.to_string()).is_err() {
                return V3Response::error(
                    500,
                    "transfer_failed",
                    "Failed writing transfer thread metadata.",
                );
            }
            let mut out_sink = std::io::sink();
            let res = import_transfer(
                &pkg_path,
                ImportMode::Database {
                    database: &db_path,
                    thread_file: &thread_file,
                },
                &mut out_sink,
            );
            let _ = std::fs::remove_file(&thread_file);
            match res {
                Ok(summary) => {
                    ctx.events.publish(json!({
                        "type": "remote-threads-changed",
                        "kind": "remote-threads-changed",
                        "threadIds": [],
                    }));
                    V3Response::json(200, summary.to_json())
                }
                Err(err) => V3Response::error(400, err.code, &err.message),
            }
        }
        "abort" | "release" => {
            if let Some(base_dir) = ctx.base_dir
                && let Some(transfer_id) = body.get("transferId").and_then(Value::as_str)
                && let Ok(path) = transfer_package_path(base_dir, transfer_id)
            {
                let _ = std::fs::remove_file(path);
            }
            V3Response::json(200, json!({ "ok": true }))
        }
        _ => V3Response::error(
            400,
            "invalid_request",
            "Unsupported thread transfer command.",
        ),
    }
}

fn handle_transfer_upload(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let Some(base_dir) = ctx.base_dir else {
        return V3Response::error(
            503,
            "transfer_unavailable",
            "Host base directory is not configured.",
        );
    };
    let transfer_id = match V3DispatchContext::path_param(params, "transferId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let Ok(pkg_path) = transfer_package_path(base_dir, transfer_id) else {
        return V3Response::error(400, "invalid_request", "Invalid transferId.");
    };
    if req.body.len() > MAX_TRANSFER_CHUNK_BYTES {
        return V3Response::error(
            413,
            "thread_transfer_chunk_too_large",
            "Upload chunk is too large.",
        );
    }
    let offset = req.query_i64("offset").unwrap_or(0);
    if offset < 0 {
        return V3Response::error(400, "invalid_request", "Invalid upload offset.");
    }
    if let Some(expected_sha) = req.query_param("sha256") {
        let actual_sha: String = Sha256::digest(req.body)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if !actual_sha.eq_ignore_ascii_case(expected_sha) {
            return V3Response::error(400, "checksum_mismatch", "Chunk SHA-256 mismatch.");
        }
    }
    if let Some(parent) = pkg_path.parent()
        && std::fs::create_dir_all(parent).is_err()
    {
        return V3Response::error(500, "transfer_failed", "Cannot create transfers directory.");
    }
    use std::io::Seek;
    let Ok(mut file) = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(&pkg_path)
    else {
        return V3Response::error(500, "transfer_failed", "Cannot open transfer package file.");
    };
    let Ok(off_u64) = u64::try_from(offset) else {
        return V3Response::error(400, "invalid_request", "Invalid upload offset.");
    };
    if file.seek(std::io::SeekFrom::Start(off_u64)).is_err() || file.write_all(req.body).is_err() {
        return V3Response::error(500, "transfer_failed", "Failed writing transfer chunk.");
    }
    let received = off_u64.saturating_add(u64::try_from(req.body.len()).unwrap_or(0));
    V3Response::json(200, json!({ "received": received }))
}

fn transfer_package_path(base_dir: &std::path::Path, transfer_id: &str) -> Result<PathBuf, ()> {
    if transfer_id.is_empty()
        || transfer_id.len() > 128
        || !transfer_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(());
    }
    Ok(base_dir
        .join("transfers")
        .join(format!("{transfer_id}.pkg")))
}

fn run_receipted_supervisor_call(
    db: &crate::db::EmbeddedDb,
    ctx: &V3DispatchContext<'_>,
    command_id: Option<&str>,
    route: &str,
    _session: Option<&AuthenticatedSession>,
    method: &str,
    payload: Value,
) -> V3Response {
    if let Some(cmd_id) = command_id {
        let claim = db.execute_op(
            "claim_remote_checkpoint_revert",
            &json!({
                "commandId": cmd_id,
                "route": route,
                "requestPayload": payload,
            }),
        );
        if let Ok(val) = claim
            && val.get("state").and_then(Value::as_str) == Some("completed")
            && let Some(cached) = val.get("response")
        {
            return V3Response::json(200, cached.clone());
        }
    }
    match ctx.call_supervisor(method, payload) {
        Ok(result) => {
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
                    "mark_remote_command_uncertain",
                    &json!({ "commandId": cmd_id }),
                );
            }
            resp
        }
    }
}
