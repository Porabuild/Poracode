//! Starting and reopening threads.

use super::*;
use crate::durable::thread_titles::UntitledThread;
use crate::native_supervisor::providers::runtime_selection;
use crate::thread_title;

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
    if let Err(resp) = super::super::require_runtime_route(Some(&body), versioned)
        .and_then(|()| super::super::require_config_model(&body, false))
    {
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
    if !session.is_some_and(AuthenticatedSession::is_app_window)
        && let Err(error) = experiment_guard::refuse_candidates(db, [thread_id])
    {
        return V3Response::error(error.status, &error.code, &error.message);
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
    if !body["providerSwitch"].is_null() {
        let receipt = match CommandReceipt::claim(
            cmd_id.as_deref().map(|id| (db, id)),
            req.path,
            session,
            &body,
        ) {
            Ok(receipt) => receipt,
            Err(resp) => return resp,
        };
        return switch_provider(ctx, &receipt, &body, Value::clone);
    }
    let selection = match resolve_runtime(db, thread_id, &body, false) {
        Ok(selection) => selection,
        Err(resp) => return resp,
    };
    // The receipt keeps the request as sent; the launch takes the saved session
    // and runtime.
    let mut launch = body.clone();
    for key in ["agentKind", "config", "presentationMode", "sessionRef"] {
        if !selection[key].is_null() {
            launch[key] = selection[key].clone();
        }
    }
    let receipt = match CommandReceipt::claim(
        cmd_id.as_deref().map(|id| (db, id)),
        req.path,
        session,
        &body,
    ) {
        Ok(receipt) => receipt,
        Err(resp) => return resp,
    };
    run_claimed_supervisor_call(ctx, &receipt, "startThread", launch)
}

fn selection_refused(refusal: &runtime_selection::Refusal) -> V3Response {
    V3Response::error(
        if refusal.owner_changed { 409 } else { 400 },
        "unsupported_runtime_selection",
        refusal.message,
    )
}

/// What the saved thread lets `draft` start with, or why it cannot.
fn resolve_runtime(
    db: &crate::db::EmbeddedDb,
    thread_id: &str,
    draft: &Value,
    provider_switch: bool,
) -> Result<Value, V3Response> {
    let saved = db
        .execute_op("read_thread", &json!({ "id": thread_id }))
        .map_err(|e| V3Response::error(500, "database_error", &e.message))?;
    runtime_selection::resolve_start(draft, &saved, provider_switch)
        .map_err(|refusal| selection_refused(&refusal))
}

/// Refuses a `start` command before it records anything or prepares a checkout.
pub(super) fn refuse_unsupported_start(
    db: &crate::db::EmbeddedDb,
    thread_id: &str,
    body: &Value,
) -> Result<(), V3Response> {
    let mut draft = body.clone();
    if let Some(draft) = draft.as_object_mut() {
        draft.remove("sessionRef");
    }
    resolve_runtime(db, thread_id, &draft, false).map(drop)
}

/// Runs the `providerSwitch` form of a thread start for both start routes.
/// `reply` shapes the answer that the route sends and its receipt replays.
pub(crate) fn switch_provider(
    ctx: &V3DispatchContext<'_>,
    receipt: &CommandReceipt<'_>,
    payload: &Value,
    reply: impl FnOnce(&Value) -> Value,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(db) => db,
        Err(resp) => return resp,
    };
    if let Some(thread_id) = payload["threadId"].as_str()
        && let Err(resp) = resolve_runtime(db, thread_id, payload, true)
    {
        receipt.fail();
        return resp;
    }
    match with_thread_commands(ctx, db, |commands| commands.switch_provider(payload)) {
        Ok(started) => {
            let reply = reply(&started);
            receipt.complete(&reply);
            V3Response::json(200, reply)
        }
        Err(failure) => {
            if failure.dispatched {
                receipt.uncertain();
            } else {
                receipt.fail();
            }
            let error = failure.error;
            V3Response::error(error.status, &error.code, &error.message)
        }
    }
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
    if let Some(refusal) = runtime_selection::launch_refusal(&persisted) {
        return Err(selection_refused(&refusal));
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

/// Saves the row of a thread that is about to start and returns the payload of
/// its launch. The database refuses the write when the thread changed since it
/// was read here, and an existing thread keeps its place in the list.
pub(super) fn persist_and_prepare_thread_start(
    ctx: &V3DispatchContext<'_>,
    db: &crate::db::EmbeddedDb,
    thread_id: &str,
    body: &Value,
) -> Result<Value, V3Response> {
    let read = |op: &str, id: &Value| {
        db.execute_op(op, &json!({ "id": id }))
            .map_err(|e| V3Response::error(500, "database_error", &e.message))
    };
    let project_id = &body["projectId"];
    if !project_id.is_string() {
        return Err(V3Response::error(
            400,
            "invalid_request",
            "projectId is required.",
        ));
    }
    let project = read("read_project", project_id)?;
    if project.is_null() {
        return Err(V3Response::error(
            404,
            "project_not_found",
            "Project not found.",
        ));
    }
    if let Some((code, message)) = db.removals().refused_start(thread_id, project_id.as_str()) {
        return Err(V3Response::error(409, code, message));
    }
    let saved = read("read_thread", &json!(thread_id))?;
    refuse_changed_checkout(&project, &saved, body)?;

    let first = |key: &str| match &body[key] {
        Value::Null => saved[key].clone(),
        value => value.clone(),
    };
    let or = |value: Value, default: Value| if value.is_null() { default } else { value };
    let chosen_kind = or(first("agentKind"), json!("claude"));
    let mut chosen_config = or(first("config"), json!({}));
    if saved["agentKind"] == chosen_kind {
        // Older clients omit these choices. They belong to the thread.
        for key in crate::thread_commands::RETAINED_CONFIG {
            if chosen_config.get(key).is_none() && !saved["config"][key].is_null() {
                chosen_config[key] = saved["config"][key].clone();
            }
        }
    }
    let mut draft = json!({ "agentKind": chosen_kind, "config": chosen_config });
    let chosen_mode = first("presentationMode");
    if !chosen_mode.is_null() {
        draft["presentationMode"] = chosen_mode;
    }
    let selection = runtime_selection::resolve_start(&draft, &saved, false)
        .map_err(|refusal| selection_refused(&refusal))?;
    let agent_kind = selection["agentKind"].clone();
    let config = selection["config"].clone();
    let mode = or(selection["presentationMode"].clone(), json!("terminal"));
    // A caller that sends no title for a new thread expects the host to name it.
    let untitled = first("title").is_null();
    let title = if untitled {
        json!(derived_title(ctx, &agent_kind, &project["location"], body))
    } else {
        first("title")
    };

    let now = now_iso();
    let mut thread = json!({
        "id": thread_id,
        "projectId": project_id,
        "title": title,
        "agentKind": agent_kind,
        "config": config,
        "status": "launching",
        "attention": "none",
        "canResumeWithConfig": false,
        "archived": false,
        "done": false,
        "starred": saved["starred"] == true,
        "presentationMode": mode,
        "createdAt": or(saved["createdAt"].clone(), json!(now)),
        "updatedAt": now,
        "activeTurnStartedAt": now,
    });
    if mode != "terminal" {
        thread["threadStatusSource"] = json!("server");
    }
    for key in [
        "agentInstanceId",
        "groupId",
        "groupName",
        "parentThreadId",
        "prNumber",
        "workspaceId",
        "forkedFrom",
    ] {
        let value = first(key);
        if !value.is_null() {
            thread[key] = value;
        }
    }
    // The saved checkout and session win over what the client last saw.
    for key in ["worktreePath", "worktreeBranch"] {
        let value = or(saved[key].clone(), body[key].clone());
        if !value.is_null() {
            thread[key] = value;
        }
    }
    if !saved["sessionRef"].is_null() {
        thread["sessionRef"] = saved["sessionRef"].clone();
    }

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(0));
    let write = json!({
        "kind": "launch",
        "thread": thread,
        "expected": saved,
        "sortOrder": -now_ms,
    });
    db.execute_op("catalog_save_thread", &write)
        .map_err(|e| V3Response::error(409, "thread_changed", &e.message))?;
    if untitled && let Some(durable) = ctx.durable {
        durable.generate_thread_title(UntitledThread {
            id: thread_id,
            title: title.as_str().unwrap_or_default(),
            agent_kind: agent_kind.as_str().unwrap_or_default(),
            location: &crate::worktree_location::thread_location(&project["location"], &thread),
            prompt: body["prompt"].as_str().unwrap_or_default(),
            segments: &body["segments"],
        });
    }

    let mut launch = json!({
        "threadId": thread_id,
        "projectId": project_id,
        "projectLocation": crate::worktree_location::thread_location(&project["location"], &thread),
        "agentKind": agent_kind,
        "config": config,
        "presentationMode": mode,
        "title": title,
        "initialSize": or(body["initialSize"].clone(), json!({ "cols": 120, "rows": 30 })),
    });
    for key in [
        "agentInstanceId",
        "prompt",
        "segments",
        "userMessageItemId",
        "automaticPrompt",
        "clientContext",
    ] {
        if !body[key].is_null() {
            launch[key] = body[key].clone();
        }
    }
    if !saved["sessionRef"].is_null() {
        launch["sessionRef"] = saved["sessionRef"].clone();
    }
    Ok(launch)
}

/// A client with an old copy of the thread must not start an agent in a folder
/// that the thread no longer uses.
fn refuse_changed_checkout(project: &Value, saved: &Value, body: &Value) -> Result<(), V3Response> {
    let Some(path) = saved["worktreePath"].as_str().filter(|p| !p.is_empty()) else {
        return Ok(());
    };
    let windows = project["location"]["kind"] == "windows";
    let key = |path: &str| crate::thread_commands::worktree_key(path, windows);
    let local =
        (cfg!(unix) && project["location"]["kind"] == "posix") || (cfg!(windows) && windows);
    let moved = body["worktreePath"].as_str().is_some_and(|requested| {
        if requested.is_empty() || key(requested) == key(path) {
            return false;
        }
        // Git records physical paths. Compare existing local directories only,
        // never resolve a WSL path against the host or equate two failed lookups.
        let physical = |name: &str| {
            let dir = std::path::Path::new(name);
            if !local || !dir.is_absolute() || !dir.symlink_metadata().ok()?.is_dir() {
                return None;
            }
            dir.canonicalize().ok()
        };
        !matches!((physical(requested), physical(path)), (Some(a), Some(b)) if a == b)
    });
    if !moved && saved["projectId"] == body["projectId"] {
        return Ok(());
    }
    Err(V3Response::error(
        409,
        "thread_checkout_conflict",
        "The saved thread checkout changed before launch.",
    ))
}

#[cfg(all(test, unix))]
#[test]
fn resume_accepts_the_original_checkout_alias_but_not_a_retargeted_parent() -> std::io::Result<()> {
    let dir = tempfile::tempdir()?;
    let link = dir.path().join("alias");
    for root in ["one", "two"] {
        std::fs::create_dir_all(dir.path().join(root).join("linked"))?;
    }
    std::os::unix::fs::symlink(dir.path().join("one"), &link)?;
    let project = json!({"location":{"kind":"posix","path":dir.path()}});
    let body = json!({"projectId":"p","worktreePath":link.join("linked"),"isNewWorktree":false});
    let saved = json!({"projectId":"p","worktreePath":link.join("linked").canonicalize()?});
    assert!(refuse_changed_checkout(&project, &saved, &body).is_ok());
    std::fs::remove_file(&link)?;
    std::os::unix::fs::symlink(dir.path().join("two"), &link)?;
    assert!(
        matches!(refuse_changed_checkout(&project, &saved, &body), Err(response) if response.status == 409)
    );
    Ok(())
}

pub(super) fn derived_title(
    ctx: &V3DispatchContext<'_>,
    agent_kind: &Value,
    location: &Value,
    body: &Value,
) -> String {
    let prompt = body["prompt"].as_str().unwrap_or_default();
    let prompt = thread_title::title_prompt(prompt, &body["segments"]);
    // Only a slash command needs the provider's list of title commands.
    let commands = if thread_title::is_slash_command(&prompt) {
        let distros: Vec<&Value> = location
            .get("distro")
            .filter(|distro| distro.is_string())
            .into_iter()
            .collect();
        let statuses =
            ctx.call_supervisor_opt("getAgentStatuses", json!({ "wslDistros": distros }));
        let statuses = statuses.and_then(Result::ok).unwrap_or_default();
        // Only the named distribution's rows are listed under `wsl`.
        let rows = if distros.is_empty() {
            &statuses["windows"]
        } else {
            &statuses["wsl"]
        };
        rows.as_array()
            .into_iter()
            .flatten()
            .find(|row| row["kind"] == *agent_kind)
            .map(|row| row["capabilities"]["threadTitleCommands"].clone())
            .unwrap_or_default()
    } else {
        Value::Null
    };
    let title =
        thread_title::make_thread_title(thread_title::strip_title_command(&prompt, &commands));
    if title.is_empty() {
        "New thread".to_owned()
    } else {
        title
    }
}
