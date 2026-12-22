//! Recovery after a client misses runtime events.

use super::*;

pub(super) fn handle_runtime_gap(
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

pub(super) fn handle_runtime_gap_ack(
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
    let receipt = match CommandReceipt::claim(Some((db, &cmd_id)), req.path, session, &body) {
        Ok(receipt) => receipt,
        Err(resp) => return resp,
    };
    let complete = |response: Value| {
        receipt.complete(&response);
        V3Response::json(200, response)
    };
    let history_unavailable = || {
        // Acknowledging again is safe: an applied token answers "already".
        receipt.reset();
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
                Err(_) => return history_unavailable(),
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
            receipt.fail();
            V3Response::error(400, &err.code, &err.message)
        }
    }
}
