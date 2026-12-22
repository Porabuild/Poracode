//! Starting and reopening threads.

use super::*;

pub(super) fn handle_thread_start_existing(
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
    if let Err(resp) = super::super::require_runtime_route(Some(&body), versioned) {
        return resp;
    }
    if super::super::has_untrusted_launch_overrides("startThread", &body) {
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

pub(super) fn handle_terminal_start(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match ctx.call_supervisor("startShell", body) {
        Ok(_) => V3Response::json(200, json!({ "ok": true })),
        Err(resp) => resp,
    }
}

pub(crate) fn build_reopen_launch_payload(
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
    if super::super::explicit_runtime(body) {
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

pub(super) fn persist_and_prepare_thread_start(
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
