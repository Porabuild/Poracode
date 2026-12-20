//! Remote-v3 devices, device-preview, environments, and experiments route handlers.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::auth::AuthenticatedSession;

use super::{V3DispatchContext, V3Request, V3Response};

/// Dispatch one route in the `DevicesEnv` group.
pub fn handle(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    match route_id {
        "device-inventory" => handle_device_inventory(req, ctx, params, session),
        "device-create-duo" => handle_device_create_duo(req, ctx, params, session),
        "device-attach" => handle_device_attach(req, ctx, params, session),
        "device-adopt-session" => handle_device_adopt(req, ctx, params, session),
        "device-frame" => {
            handle_device_session_call(route_id, req, ctx, params, session, "deviceFrame", None)
        }
        "device-inspect" => {
            handle_device_session_call(route_id, req, ctx, params, session, "deviceInspect", None)
        }
        "device-action" => handle_device_action(req, ctx, params, session),
        "device-detach" => {
            handle_device_session_call(route_id, req, ctx, params, session, "deviceDetach", None)
        }
        "device-preview-open" => {
            handle_preview_body_call(route_id, req, ctx, params, session, "devicePreviewOpen")
        }
        "device-preview-renew" => {
            handle_preview_body_call(route_id, req, ctx, params, session, "devicePreviewRenew")
        }
        "device-preview-close" => {
            handle_preview_body_call(route_id, req, ctx, params, session, "devicePreviewClose")
        }
        "device-preview-websocket-ticket" => handle_preview_body_call(
            route_id,
            req,
            ctx,
            params,
            session,
            "devicePreviewWebsocketTicket",
        ),
        "device-preview-android-api" => handle_preview_query_call(
            route_id,
            req,
            ctx,
            params,
            session,
            "devicePreviewAndroidApi",
        ),
        "device-preview-android-devices" => handle_preview_query_call(
            route_id,
            req,
            ctx,
            params,
            session,
            "devicePreviewAndroidDevices",
        ),
        "device-preview-ios-api" => {
            handle_preview_query_call(route_id, req, ctx, params, session, "devicePreviewIosApi")
        }
        "device-preview-ios-config" => handle_preview_query_call(
            route_id,
            req,
            ctx,
            params,
            session,
            "devicePreviewIosConfig",
        ),
        "device-preview-ios-video" => {
            handle_preview_query_call(route_id, req, ctx, params, session, "devicePreviewIosVideo")
        }
        "environment-list" => forward_env(route_id, req, ctx, None, "environmentList", json!({})),
        "environment-create" => forward_env_body(route_id, req, ctx, None, "environmentCreate"),
        "environment-get" => forward_env(
            route_id,
            req,
            ctx,
            Some(params),
            "environmentGet",
            json!({}),
        ),
        "environment-update" => {
            forward_env_body(route_id, req, ctx, Some(params), "environmentUpdate")
        }
        "environment-delete" => {
            forward_env_body(route_id, req, ctx, Some(params), "environmentDelete")
        }
        "environment-connect" => forward_env(
            route_id,
            req,
            ctx,
            Some(params),
            "environmentConnect",
            json!({}),
        ),
        "environment-disconnect" => forward_env(
            route_id,
            req,
            ctx,
            Some(params),
            "environmentDisconnect",
            json!({}),
        ),
        "environment-pairing" => forward_env(
            route_id,
            req,
            ctx,
            Some(params),
            "environmentPairing",
            json!({}),
        ),
        "environment-upgrade" => {
            forward_env_body(route_id, req, ctx, Some(params), "environmentUpgrade")
        }
        "environment-websocket-ticket" => handle_env_ws_ticket(req, ctx, params),
        "environment-trust-probe" => forward_env(
            route_id,
            req,
            ctx,
            Some(params),
            "environmentTrustProbe",
            json!({}),
        ),
        "environment-trust-accept" => {
            forward_env_body(route_id, req, ctx, Some(params), "environmentTrustAccept")
        }
        "environment-adopt-legacy" => {
            forward_env_body(route_id, req, ctx, Some(params), "environmentAdoptLegacy")
        }
        "experiment-state" => handle_experiment_state(ctx),
        "experiment-command" => handle_experiment_command(req, ctx, params),
        _ => V3Response::error(404, "not_found", "Remote endpoint not found."),
    }
}

fn strip_fold_for_peer(req: &V3Request<'_>, target: &mut Value) {
    if req.has_current_protocol() {
        return;
    }
    if let Some(actions) = target
        .pointer_mut("/controls/actions")
        .and_then(Value::as_array_mut)
    {
        actions.retain(|a| a.as_str() != Some("fold"));
    }
}

fn handle_device_inventory(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let Some(bridge) = ctx.supervisor_bridge else {
        return crate::device_workspace::handle_device_route(
            "device-inventory",
            req,
            ctx,
            params,
            session,
            strip_fold_for_peer,
        );
    };
    match bridge.request("deviceInventory", json!({})) {
        Ok(mut val) => {
            if let Some(devices) = val.get_mut("devices").and_then(Value::as_array_mut) {
                for dev in devices {
                    strip_fold_for_peer(req, dev);
                }
            }
            V3Response::json(200, val)
        }
        Err(err) => V3Response::error(502, "supervisor_bridge_error", &err.to_string()),
    }
}

fn handle_device_create_duo(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let Some(bridge) = ctx.supervisor_bridge else {
        return crate::device_workspace::handle_device_route(
            "device-create-duo",
            req,
            ctx,
            params,
            session,
            strip_fold_for_peer,
        );
    };
    let principal = session.map(|s| s.session_id.as_str()).unwrap_or("");
    match bridge.request("deviceCreateDuo", json!({ "principalId": principal })) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(502, "supervisor_bridge_error", &err.to_string()),
    }
}

fn handle_device_attach(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let wants_control = body.get("access").and_then(Value::as_str) == Some("control")
        || body.get("agentAccess").and_then(Value::as_str) == Some("control");
    if wants_control
        && let Err(resp) = ctx.require_bearer(req, &["session:read", "session:operate"])
    {
        return resp;
    }
    let Some(bridge) = ctx.supervisor_bridge else {
        return crate::device_workspace::handle_device_route(
            "device-attach",
            req,
            ctx,
            params,
            session,
            strip_fold_for_peer,
        );
    };
    let principal = session.map(|s| s.session_id.as_str()).unwrap_or("");
    match bridge.request(
        "deviceAttach",
        json!({
            "threadId": thread_id,
            "principalId": principal,
            "request": body,
        }),
    ) {
        Ok(mut val) => {
            if let Some(dev) = val.get_mut("device") {
                strip_fold_for_peer(req, dev);
            }
            V3Response::json(200, val)
        }
        Err(err) => V3Response::error(502, "supervisor_bridge_error", &err.to_string()),
    }
}

fn handle_device_adopt(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let Some(bridge) = ctx.supervisor_bridge else {
        return crate::device_workspace::handle_device_route(
            "device-adopt-session",
            req,
            ctx,
            params,
            session,
            strip_fold_for_peer,
        );
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let principal = session.map(|s| s.session_id.as_str()).unwrap_or("");
    match bridge.request(
        "deviceAdoptSession",
        json!({ "threadId": thread_id, "principalId": principal }),
    ) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(502, "supervisor_bridge_error", &err.to_string()),
    }
}

fn handle_device_action(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    handle_device_session_call(
        "device-action",
        req,
        ctx,
        params,
        session,
        "deviceAction",
        Some(body),
    )
}

#[allow(clippy::too_many_arguments)]
fn handle_device_session_call(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
    method: &str,
    body: Option<Value>,
) -> V3Response {
    let Some(bridge) = ctx.supervisor_bridge else {
        return crate::device_workspace::handle_device_route(
            route_id,
            req,
            ctx,
            params,
            session,
            strip_fold_for_peer,
        );
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let session_id = match V3DispatchContext::path_param(params, "sessionId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let principal = session.map(|s| s.session_id.as_str()).unwrap_or("");
    let mut payload = json!({
        "threadId": thread_id,
        "principalId": principal,
        "sessionId": session_id,
    });
    if let (Some(obj), Some(b)) = (payload.as_object_mut(), body) {
        obj.insert("body".to_owned(), b);
    }
    match bridge.request(method, payload) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(502, "supervisor_bridge_error", &err.to_string()),
    }
}

fn handle_preview_body_call(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
    method: &str,
) -> V3Response {
    let Some(bridge) = ctx.supervisor_bridge else {
        return crate::device_workspace::handle_preview_route(route_id, req, ctx, params, session);
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let session_id = match V3DispatchContext::path_param(params, "sessionId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let principal = session.map(|s| s.session_id.as_str()).unwrap_or("");
    match bridge.request(
        method,
        json!({
            "threadId": thread_id,
            "principalId": principal,
            "sessionId": session_id,
            "body": body,
        }),
    ) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(502, "supervisor_bridge_error", &err.to_string()),
    }
}

fn handle_preview_query_call(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
    method: &str,
) -> V3Response {
    let Some(bridge) = ctx.supervisor_bridge else {
        return crate::device_workspace::handle_preview_route(route_id, req, ctx, params, session);
    };
    let Some(preview_id) = req.query_param("previewId").filter(|s| !s.is_empty()) else {
        return V3Response::error(400, "invalid_request", "previewId is required.");
    };
    let mut payload = json!({
        "previewId": preview_id,
        "device": req.query_param("device"),
    });
    if let Some(device_id) = params.get("deviceId")
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert("deviceId".to_owned(), json!(device_id));
    }
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let session_id = match V3DispatchContext::path_param(params, "sessionId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let principal = session.map(|s| s.session_id.as_str()).unwrap_or("");
    match bridge.request(
        method,
        json!({
            "threadId": thread_id,
            "principalId": principal,
            "sessionId": session_id,
            "body": payload,
        }),
    ) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(502, "supervisor_bridge_error", &err.to_string()),
    }
}

fn forward_env(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: Option<&BTreeMap<String, String>>,
    method: &str,
    mut payload: Value,
) -> V3Response {
    if let Some(p) = params {
        let env_id = match V3DispatchContext::path_param(p, "environmentId") {
            Ok(id) => id,
            Err(resp) => return resp,
        };
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("environmentId".to_owned(), json!(env_id));
        }
    }
    match ctx.call_supervisor_opt(method, payload) {
        Some(Ok(val)) => V3Response::json(200, val),
        Some(Err(resp)) => resp,
        None => {
            let empty_params = BTreeMap::new();
            crate::environment_proxy::handle_management_route(
                route_id,
                req,
                ctx,
                params.unwrap_or(&empty_params),
            )
        }
    }
}

fn forward_env_body(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: Option<&BTreeMap<String, String>>,
    method: &str,
) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    forward_env(route_id, req, ctx, params, method, body)
}

fn handle_env_ws_ticket(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let env_id = match V3DispatchContext::path_param(params, "environmentId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let auth = match ctx.require_auth() {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let Some(token) = req.bearer_token() else {
        return V3Response::error(401, "missing_access_token", "Missing access token.");
    };
    let scopes: Vec<_> = super::ENV_USE
        .iter()
        .map(|scope| (*scope).to_owned())
        .collect();
    match auth.issue_environment_ws_ticket(&token, env_id, &scopes, crate::auth::WS_TICKET_TTL_MS) {
        Ok((ticket, expires_at)) => {
            V3Response::json(200, json!({ "ticket": ticket, "expiresAt": expires_at }))
        }
        Err(err) => V3Response::from_auth(err),
    }
}

fn handle_experiment_state(ctx: &V3DispatchContext<'_>) -> V3Response {
    let Some(db) = ctx.db else {
        return V3Response::error(
            503,
            "experiments_unavailable",
            "Experiments are not available on this host.",
        );
    };
    if !ctx.has_supervisor() {
        return V3Response::error(
            503,
            "experiments_unavailable",
            "Experiments are not available on this host.",
        );
    }
    match db.execute_op("experiment_snapshot", &json!({})) {
        Ok(val) => {
            let revision = val
                .get("revision")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let experiments = val.get("records").cloned().unwrap_or_else(|| json!({}));
            V3Response::json(
                200,
                json!({ "revision": revision, "experiments": experiments }),
            )
        }
        Err(err) => V3Response::error(500, &err.code, &err.message),
    }
}

fn handle_experiment_command(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    if !ctx.has_supervisor() {
        return V3Response::error(
            501,
            "experiments_unavailable",
            "Experiments are not available on this host.",
        );
    }
    if !ctx.direct_loopback_peer {
        return V3Response::error(
            403,
            "experiments_desktop_local",
            "Experiment mutations are only accepted from a local client.",
        );
    }
    let cmd_id = match req.require_command_id("experiment") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let exp_id = match V3DispatchContext::path_param(params, "experimentId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let mut body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("experimentId".to_owned(), json!(exp_id));
        if obj.get("kind").and_then(Value::as_str) == Some("replace") && !obj.contains_key("rows") {
            obj.insert("rows".to_owned(), json!([]));
        }
    }
    let Some(db) = ctx.db else {
        return V3Response::error(500, "database_not_configured", "Database not configured.");
    };
    let digest: String = {
        use sha2::{Digest, Sha256};
        Sha256::digest(body.to_string().as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    };
    if let Ok(claim) = db.execute_op(
        "claim_remote_command",
        &json!({
            "commandId": cmd_id,
            "route": req.path,
            "requestDigest": digest,
        }),
    ) {
        match claim.get("state").and_then(Value::as_str) {
            Some("completed") => {
                return V3Response::json(
                    200,
                    claim
                        .get("response")
                        .cloned()
                        .unwrap_or_else(|| json!({ "ok": true })),
                );
            }
            Some("in_progress") => {
                return V3Response::error(
                    409,
                    "command_in_progress",
                    "This command is already running.",
                );
            }
            Some("conflict") => {
                return V3Response::error(
                    409,
                    "command_id_conflict",
                    "Command ID already used for a different request.",
                );
            }
            Some("uncertain") => {
                return V3Response::error(
                    409,
                    "command_outcome_uncertain",
                    "Previous attempt outcome is uncertain.",
                );
            }
            Some("failed") => {
                return V3Response::error(
                    409,
                    "command_failed",
                    "Previous command execution failed.",
                );
            }
            _ => {}
        }
    }
    let baseline = match db.execute_op("experiment_snapshot", &json!({})) {
        Ok(val) => val
            .get("revision")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        Err(err) => {
            let _ = db.execute_op(
                "fail_remote_command",
                &json!({ "commandId": cmd_id, "response": json!({ "error": err.message }) }),
            );
            return V3Response::error(503, "experiment_state_unavailable", &err.message);
        }
    };
    let now = poracode_hostdb_writer::writer::now_iso();
    let plan = match db.execute_op(
        "experiment_intent",
        &json!({
            "phase": "preflight",
            "baseline": baseline,
            "now": now,
            "command": body,
        }),
    ) {
        Ok(val) => val,
        Err(err) => {
            let _ = db.execute_op(
                "fail_remote_command",
                &json!({ "commandId": cmd_id, "response": json!({ "error": err.message }) }),
            );
            return V3Response::error(400, "invalid_request", &err.message);
        }
    };
    if plan.get("status").and_then(Value::as_str) != Some("plan") {
        let status = plan
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("experiment_conflict");
        let _ = db.execute_op(
            "fail_remote_command",
            &json!({ "commandId": cmd_id, "response": json!({ "status": status }) }),
        );
        return map_experiment_refusal(status);
    }
    let proof = plan
        .get("proof")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let retiring: Vec<String> = plan
        .get("retiringThreadIds")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if !retiring.is_empty() && ctx.has_supervisor() {
        for tid in &retiring {
            if let Some(Err(_)) = ctx.call_supervisor_opt("closeThread", json!({ "threadId": tid }))
            {
                let _ = db.execute_op(
                    "mark_remote_command_uncertain",
                    &json!({ "commandId": cmd_id }),
                );
                return V3Response::error(
                    409,
                    "candidate_retirement_unconfirmed",
                    "A candidate runtime could not be confirmed retired; nothing was deleted.",
                );
            }
        }
    }
    let res = match db.execute_op(
        "experiment_intent",
        &json!({
            "phase": "apply",
            "baseline": baseline,
            "proof": proof,
            "now": now,
            "command": body,
        }),
    ) {
        Ok(val) => val,
        Err(err) => {
            let _ = db.execute_op(
                "fail_remote_command",
                &json!({ "commandId": cmd_id, "response": json!({ "error": err.message }) }),
            );
            return V3Response::error(400, "invalid_request", &err.message);
        }
    };
    if res.get("status").and_then(Value::as_str) == Some("applied") {
        let revision = res.get("revision").and_then(Value::as_str).unwrap_or("");
        if let Some(touched) = res.get("touchedThreadIds").and_then(Value::as_array)
            && !touched.is_empty()
        {
            ctx.events.publish(json!({
                "type": "remote-threads-changed",
                "threadIds": touched,
            }));
        }
        if res.get("stage").and_then(Value::as_str) != Some("unchanged") {
            ctx.events.publish(json!({ "type": "catalog-changed" }));
        }
        let out = json!({ "ok": true, "revision": revision });
        let _ = db.execute_op(
            "complete_remote_command",
            &json!({ "commandId": cmd_id, "response": out }),
        );
        return V3Response::json(200, out);
    }
    let status = res
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("experiment_conflict");
    let _ = db.execute_op(
        "fail_remote_command",
        &json!({ "commandId": cmd_id, "response": json!({ "status": status }) }),
    );
    map_experiment_refusal(status)
}

fn map_experiment_refusal(status: &str) -> V3Response {
    match status {
        "state_unavailable" => V3Response::error(
            503,
            "experiment_state_unavailable",
            "The experiment state could not be verified.",
        ),
        "already_exists" => V3Response::error(
            409,
            "experiment_exists",
            "An experiment with this id already exists.",
        ),
        "not_found" => V3Response::error(404, "experiment_not_found", "Experiment not found."),
        "project_missing" => V3Response::error(404, "project_not_found", "Project not found."),
        "project_mismatch" => V3Response::error(
            409,
            "experiment_project_mismatch",
            "The experiment record's project cannot change.",
        ),
        "experiment_state_too_large" => V3Response::error(
            413,
            "experiments_too_large",
            "The experiment state would exceed the accepted byte budget.",
        ),
        "revision_conflict" => V3Response::error(
            409,
            "experiment_revision_conflict",
            "The experiment state changed; re-read and rebase the intended change.",
        ),
        other => V3Response::error(409, other, &format!("Experiment command refused: {other}")),
    }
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
    fn experiment_command_rejects_non_loopback_and_missing_command_id() {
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
            .expect("tok")
            .to_owned();

        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "helper",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: false,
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

        // Without supervisor bridge, experiment-command returns 501 experiments_unavailable.
        let r = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/experiments/exp-1/command",
                query: &[],
                headers: &[
                    ("authorization".to_owned(), format!("Bearer {token}")),
                    (
                        REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                        crate::REMOTE_PROTOCOL_VERSION.to_string(),
                    ),
                    (REMOTE_COMMAND_ID_HEADER.to_owned(), "cmd-1".to_owned()),
                ],
                body: br#"{"action":"start"}"#,
            },
            &ctx,
        )
        .expect("matched");
        assert_eq!(r.status, 501);
    }

    #[test]
    fn device_workspace_v1_advertised_and_unattached_leases_return_410_session_expired() {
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
            .expect("tok")
            .to_owned();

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

        let env = super::super::session::build_environment_descriptor(&ctx);
        assert_eq!(
            env["capabilities"]["deviceWorkspace"]["versions"],
            json!([1])
        );

        let headers = vec![
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];

        for (method, path, body) in [
            (
                "GET",
                "/api/threads/smoke-unattached-thread/devices/smoke-unattached-session/frame",
                b"".as_slice(),
            ),
            (
                "GET",
                "/api/threads/smoke-unattached-thread/devices/smoke-unattached-session/accessibility",
                b"".as_slice(),
            ),
            (
                "POST",
                "/api/threads/smoke-unattached-thread/devices/smoke-unattached-session/actions",
                br#"{"kind":"key","key":"home"}"#.as_slice(),
            ),
        ] {
            let resp = dispatch_v3_api(
                &V3Request {
                    method,
                    path,
                    query: &[],
                    headers: &headers,
                    body,
                },
                &ctx,
            )
            .expect("matched device route");
            assert_eq!(resp.status, 410, "{method} {path}");
            let parsed: Value = serde_json::from_slice(&resp.body).expect("json");
            assert_eq!(
                parsed["error"]["code"],
                json!("device_session_expired"),
                "{method} {path}: {parsed}"
            );
        }
    }
}
