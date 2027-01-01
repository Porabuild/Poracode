//! Remote-v3 thread, history, terminal, runtime-gap, and thread-transfer route handlers.

use std::collections::BTreeMap;

use base64::Engine as _;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::auth::AuthenticatedSession;
use crate::command::{CommandError, Outcome};
use crate::command_receipts::CommandReceipt;
use crate::experiment_guard;
use crate::native_supervisor::thread_folders::{FolderRequest, ThreadFolder};
use crate::repositories::worktree_set::{ConfirmedWork, Parent};
use crate::thread_commands::{RemoveThreads, ThreadCommands};
use poracode_hostdb_writer::writer::now_iso;

use super::session::{map_catalog_read_result, resolve_catalog_caps, strip_null_keys};
use super::{
    REMOTE_BOUNDED_READS_DECLARATION, RUNTIME_HISTORY_NOTICES_DECLARATION, V3DispatchContext,
    V3Request, V3Response,
};

mod commands;
mod history;
mod runtime_gap;
mod start;

use commands::*;
pub(crate) use commands::{
    import_session, prepare_worktree, start_setup_shell, start_worktree_setup,
};
pub(crate) use history::decode_completed_turn_cursor;
use history::*;
use runtime_gap::*;
pub(crate) use start::*;

/// Git reports physical paths even if a parent was reached via a system
/// alias such as /tmp. Resolve only existing local directories, never a link
/// replacing the checkout itself or a WSL path in the host filesystem.
fn same_worktree_path(location: &Value, left: &str, right: &str) -> bool {
    use crate::thread_commands::worktree_key;
    let windows = location["kind"] == "windows";
    if worktree_key(left, windows) == worktree_key(right, windows) {
        return true;
    }
    if !((cfg!(unix) && location["kind"] == "posix") || (cfg!(windows) && windows)) {
        return false;
    }
    let physical = |name: &str| {
        let path: std::path::PathBuf = std::path::Path::new(name).components().collect();
        if !path.is_absolute() || !path.symlink_metadata().ok()?.is_dir() {
            return None;
        }
        path.canonicalize().ok()
    };
    matches!((physical(left), physical(right)), (Some(a), Some(b)) if a == b)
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
        let session_config = super::session::session_config_entries(ctx);
        return match db.catalog_thread_page_with_git(
            &json!({
                "negotiation": negotiation,
                "projection": { "sessionConfigEntries": session_config },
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
                db.removals().overlay(thread);
            }
            super::session::apply_session_config(
                &super::session::session_config_entries(ctx),
                &mut threads,
            );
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
    let desktop = |preview: bool| {
        ctx.call_native_request(
            "agent-vision",
            json!({ "threadId": thread_id, "preview": preview, "streaming": streaming }),
        )?
        .ok()
    };
    if let Some(val) =
        crate::computer_use::read_thread_vision(cu, desktop, thread_id, preview, streaming)
    {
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
    if let Err(resp) = super::require_config_model(&body, false) {
        return resp;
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
    if supervisor_method == "setPendingSteer"
        && let Err(resp) = super::require_config_model(&body, false)
    {
        return resp;
    }
    match ctx.call_supervisor(supervisor_method, body) {
        Ok(_) => V3Response::json(200, json!({ "ok": true })),
        Err(resp) => resp,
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

fn run_receipted_supervisor_call(
    db: &crate::db::EmbeddedDb,
    ctx: &V3DispatchContext<'_>,
    command_id: Option<&str>,
    route: &str,
    session: Option<&AuthenticatedSession>,
    method: &str,
    payload: Value,
) -> V3Response {
    let receipt =
        match CommandReceipt::claim(command_id.map(|id| (db, id)), route, session, &payload) {
            Ok(receipt) => receipt,
            Err(resp) => return resp,
        };
    run_claimed_supervisor_call(ctx, &receipt, method, payload)
}

fn run_claimed_supervisor_call(
    ctx: &V3DispatchContext<'_>,
    receipt: &CommandReceipt<'_>,
    method: &str,
    payload: Value,
) -> V3Response {
    match ctx.call_supervisor(method, payload) {
        Ok(result) => {
            let result = if method == "sendThreadInput" {
                json!({ "ok": true })
            } else {
                result
            };
            receipt.complete(&result);
            V3Response::json(200, result)
        }
        Err(resp) => {
            // Refused before anything ran.
            if matches!(resp.status, 422 | 429) {
                receipt.fail();
            } else {
                receipt.uncertain();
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
mod tests;
