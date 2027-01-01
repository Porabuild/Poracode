//! Thread commands: catalog edits, worktrees and removal.

use super::*;

pub(super) fn parse_fork_command_params(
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

/// Runs the project's setup script in a new worktree's terminal.
pub(crate) fn start_worktree_setup(
    native: &crate::native_supervisor::NativeSupervisor,
    project: &Value,
    registered: &str,
    script: &str,
) -> Result<(), String> {
    start_setup_shell(native, project, registered, registered, script)
}

/// Runs `script` in the checkout at `folder`, in a terminal that belongs to the
/// worktree at `registered`.
pub(crate) fn start_setup_shell(
    native: &crate::native_supervisor::NativeSupervisor,
    project: &Value,
    registered: &str,
    folder: &str,
    script: &str,
) -> Result<(), String> {
    let location = &project["location"];
    let project_id = project["id"].as_str().unwrap_or_default();
    let mut key = folder.replace('\\', "/").trim_end_matches('/').to_owned();
    if location["kind"] == "windows" {
        key = key.to_lowercase();
    }
    // Match worktreeScriptShellId so a desktop can attach to this setup PTY.
    let hash = format!("{project_id}\0{key}")
        .encode_utf16()
        .fold(0x811c9dc5u32, |hash, unit| {
            (hash ^ u32::from(unit)).wrapping_mul(0x01000193)
        });
    let worktree =
        crate::native_supervisor::sessions::apply_reopen_worktree_location(location, folder);
    native
        .terminal()
        .start_shell(
            &json!({
                "shellId":format!("shell:worktree-setup:{hash:08x}"),"projectLocation":worktree,
                "worktreePath":registered,"windowsShellRuntime":"powershell"
            }),
            Some(crate::native_supervisor::terminal::ProjectScript::Setup(
                script,
            )),
        )
        .map(|_| ())
}

pub(crate) fn prepare_worktree(
    ctx: &V3DispatchContext<'_>,
    body: &Value,
) -> Result<(), V3Response> {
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
    if let Some(registered) = recorded_thread_folder(db, &project, path)? {
        let native = require_native(ctx)?;
        native
            .start_repository_setups(&project, &registered)
            .map_err(|msg| V3Response::error(502, "worktree_setup_failed", &msg))?;
        show_setup_terminal(ctx, body, &registered);
        return Ok(());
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
            // a symlinked parent such as /var on macOS, or a junction / 8.3 short
            // name on Windows. Keep the client's PTY key.
            let is_local = (cfg!(unix) && location["kind"] == "posix")
                || (cfg!(windows) && location["kind"] == "windows");
            if !is_local || !std::path::Path::new(path).is_absolute() {
                return None;
            }
            let resolved = std::fs::canonicalize(path).ok()?;
            paths
                .iter()
                .copied()
                .find(|p| std::fs::canonicalize(p).is_ok_and(|candidate| candidate == resolved))
        });
    let Some(registered) = registered else {
        return Err(V3Response::error(
            400,
            "invalid_worktree",
            "Worktree is not registered with this project.",
        ));
    };
    if let Some(place) = crate::repositories::parse_location(location) {
        check_setup_directory(&place.host_path(registered))?;
    }
    let _ = ctx.call_supervisor(
        "gitWatchWorktrees",
        json!({"projectId":project_id,"worktreePaths":paths}),
    );
    if let Some(script) = project["scripts"]["setupScript"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
    {
        let native = require_native(ctx)?;
        start_worktree_setup(native, &project, registered, script)
            .map_err(|msg| V3Response::error(502, "worktree_setup_failed", &msg))?;
    }
    show_setup_terminal(ctx, body, registered);
    Ok(())
}

/// A desktop owning this host shows the setup terminal.
fn show_setup_terminal(ctx: &V3DispatchContext<'_>, body: &Value, registered: &str) {
    let _ = ctx.call_native_request(
        "dispatch-thread-command",
        json!({"kind":"prepare-worktree", "threadId":body["threadId"],
            "projectId":body["projectId"], "worktreePath":registered}),
    );
}

fn require_native<'a>(
    ctx: &V3DispatchContext<'a>,
) -> Result<&'a crate::native_supervisor::NativeSupervisor, V3Response> {
    ctx.native_supervisor.ok_or_else(|| {
        V3Response::error(
            503,
            "supervisor_unavailable",
            "Supervisor is not available.",
        )
    })
}

/// The stored path of a thread folder with several repositories, which the
/// project's own Git may not know.
fn recorded_thread_folder(
    db: &crate::db::EmbeddedDb,
    project: &Value,
    path: &str,
) -> Result<Option<String>, V3Response> {
    let (Some(id), Some(location)) = (
        project["id"].as_str(),
        crate::repositories::parse_location(&project["location"]),
    ) else {
        return Ok(None);
    };
    let rows = crate::repositories::thread_folder_rows(db, id, &location, path)
        .map_err(|error| V3Response::error(500, &error.code, &error.message))?;
    let Some(ready) = rows.iter().find(|row| row.state == "ready") else {
        return Ok(None);
    };
    // Match aliases above the registered folder, but never follow a replaced
    // folder or an intermediate link on the way to a repository setup script.
    let folder = location.host_path(&ready.worktree_path);
    check_setup_directory(&folder)?;
    for row in &rows {
        let checkout = location.host_path(&row.checkout_path);
        let relative = checkout
            .strip_prefix(&folder)
            .map_err(|_| invalid_setup_directory())?;
        let mut current = folder.clone();
        for part in relative.components() {
            let std::path::Component::Normal(name) = part else {
                return Err(invalid_setup_directory());
            };
            current.push(name);
            check_setup_directory(&current)?;
        }
    }
    Ok(Some(ready.worktree_path.clone()))
}

fn invalid_setup_directory() -> V3Response {
    V3Response::error(
        400,
        "invalid_worktree",
        "The registered worktree directory changed.",
    )
}

fn check_setup_directory(path: &std::path::Path) -> Result<(), V3Response> {
    let metadata = path
        .symlink_metadata()
        .map_err(|_| invalid_setup_directory())?;
    if !metadata.is_dir() {
        return Err(invalid_setup_directory());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes()
            & windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT.0
            != 0
        {
            return Err(invalid_setup_directory());
        }
    }
    Ok(())
}

/// Makes the folder for a start that names `repositories`, and puts it into
/// the request as if the client had made it.
fn make_requested_folder(
    ctx: &V3DispatchContext<'_>,
    thread_id: &str,
    body: &mut Value,
) -> Result<Option<ThreadFolder>, V3Response> {
    let Some(requested) = body.get("repositories").filter(|list| !list.is_null()) else {
        return Ok(None);
    };
    if body["worktreePath"]
        .as_str()
        .is_some_and(|path| !path.is_empty())
    {
        return Err(V3Response::error(
            400,
            "invalid_request",
            "repositories cannot be combined with worktreePath.",
        ));
    }
    let folder = require_native(ctx)?
        .make_thread_folder(&FolderRequest {
            project_id: body["projectId"].as_str().unwrap_or_default(),
            repositories: Some(requested),
            parent: Parent::None,
            branch: body["worktreeBranch"]
                .as_str()
                .filter(|branch| !branch.is_empty()),
            key: thread_id,
            with_changes: false,
        })
        .map_err(|error| V3Response::error(error.status, &error.code, &error.message))?;
    body["worktreePath"] = json!(folder.path);
    body["worktreeBranch"] = json!(folder.branch);
    body["isNewWorktree"] = json!(true);
    Ok(Some(folder))
}

/// The client could not snapshot a folder that did not exist when it sent the
/// first message. A failed snapshot only means that this turn has none.
fn capture_first_checkpoint(
    ctx: &V3DispatchContext<'_>,
    thread_id: &str,
    body: &Value,
    launch: &Value,
) {
    let Some(item) = body["userMessageItemId"]
        .as_str()
        .filter(|id| !id.is_empty())
    else {
        return;
    };
    let payload = json!({
        "threadId": thread_id,
        "checkpointItemId": item,
        "projectLocation": launch["projectLocation"],
    });
    if let Some(Err(error)) = ctx
        .native_supervisor
        .and_then(|native| native.try_dispatch("createFileCheckpoint", &payload))
    {
        eprintln!("poracode-hostd: first checkpoint of {thread_id}: {error}");
    }
}

pub(crate) fn import_session(
    db: &crate::db::EmbeddedDb,
    supervisor: Option<&crate::native_supervisor::NativeSupervisor>,
    body: &Value,
) -> Result<(), V3Response> {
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
    let supervisor = supervisor.ok_or_else(|| {
        V3Response::error(
            503,
            "supervisor_unavailable",
            "Supervisor is not available.",
        )
    })?;
    let (_, events) = supervisor
        .session_import_events(body)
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

/// Runs one shared thread command and answers with its error, if any.
fn run_thread_command(
    ctx: &V3DispatchContext<'_>,
    db: &crate::db::EmbeddedDb,
    run: impl FnOnce(&ThreadCommands<'_>) -> Outcome<()>,
) -> V3Response {
    match with_thread_commands(ctx, db, run) {
        Ok(()) => V3Response::json(200, json!({ "ok": true })),
        Err(error) => V3Response::error(error.status, &error.code, &error.message),
    }
}

pub(super) fn with_thread_commands<T>(
    ctx: &V3DispatchContext<'_>,
    db: &crate::db::EmbeddedDb,
    run: impl FnOnce(&ThreadCommands<'_>) -> T,
) -> T {
    let supervisor = |method: &str, payload: Value| {
        let reply = match method {
            "startThread" => Some(ctx.call_supervisor(method, payload)),
            _ => ctx.call_supervisor_opt(method, payload),
        };
        reply.map(|reply| reply.map_err(V3Response::into_command_error))
    };
    let run_script = |location: &Value, script: &str| {
        crate::thread_commands::run_worktree_script(ctx.native_supervisor, location, script)
    };
    run(&ThreadCommands {
        db,
        events: ctx.events,
        supervisor: &supervisor,
        run_script: &run_script,
    })
}

/// The listed ids, or only the thread in the path when there is no list.
fn command_thread_ids(body: &Value, thread_id: &str) -> Vec<String> {
    let listed: Vec<String> = body["threadIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|id| id.as_str().map(str::to_owned))
        .collect();
    if listed.is_empty() {
        vec![thread_id.to_owned()]
    } else {
        listed
    }
}

pub(super) fn handle_thread_command(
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

    if let Err(resp) =
        super::super::require_runtime_route((kind == "start").then_some(&body), versioned)
    {
        return resp;
    }
    let creates = matches!(kind.as_str(), "create" | "start");
    if let Err(resp) = super::super::require_config_model(&body, creates) {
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
    let guarded = match kind.as_str() {
        "start" if session.is_some_and(AuthenticatedSession::is_app_window) => Vec::new(),
        "create" | "start" => vec![thread_id],
        "fork" => vec![
            thread_id,
            body["sourceThreadId"].as_str().unwrap_or_default(),
        ],
        _ => Vec::new(),
    };
    if !guarded.is_empty()
        && let Err(error) = experiment_guard::refuse_candidates(db, guarded)
    {
        return V3Response::error(error.status, &error.code, &error.message);
    }
    match kind.as_str() {
        "link-pull-request" | "unlink-pull-request" => {
            let receipt = match CommandReceipt::claim(
                cmd_id.as_deref().map(|id| (db, id)),
                req.path,
                session,
                &body,
            ) {
                Ok(receipt) => receipt,
                Err(resp) => return resp,
            };
            let db_res = if kind == "link-pull-request" {
                db.execute_op(
                    "link_thread_pull_request",
                    &json!({
                        "threadId": thread_id,
                        "link": body.get("link").cloned().unwrap_or(Value::Null),
                        "force": body.get("force").and_then(Value::as_bool).unwrap_or(false),
                    }),
                )
            } else {
                db.execute_op(
                    "unlink_thread_pull_request",
                    &json!({
                        "threadId": thread_id,
                        "projectId": body.get("projectId").cloned().unwrap_or(Value::Null),
                        "repository": body.get("repository").cloned().unwrap_or(Value::Null),
                        "prNumber": body.get("prNumber").cloned().unwrap_or(Value::Null),
                    }),
                )
            };
            let response = match db_res {
                Ok(_) => {
                    ctx.events.publish(json!({
                        "type": "remote-threads-changed",
                        "threadIds": [thread_id],
                    }));
                    V3Response::json(200, json!({ "ok": true }))
                }
                Err(err) => {
                    let status = if err.code == "not-found" { 404 } else { 400 };
                    V3Response::error(status, &err.code, &err.message)
                }
            };
            finish_thread_ack(&receipt, response)
        }
        "prepare-worktree" | "import-session" => {
            let receipt = match CommandReceipt::claim(
                cmd_id.as_deref().map(|id| (db, id)),
                req.path,
                session,
                &body,
            ) {
                Ok(receipt) => receipt,
                Err(resp) => return resp,
            };
            let result = if kind == "prepare-worktree" {
                prepare_worktree(ctx, &body)
            } else {
                import_session(db, ctx.native_supervisor, &body).map(|()| {
                    ctx.events
                        .publish(json!({"type":"remote-threads-changed","threadIds":[thread_id]}));
                })
            };
            let response = match result {
                Ok(()) => V3Response::json(200, json!({"ok":true})),
                Err(resp) => resp,
            };
            finish_thread_ack(&receipt, response)
        }
        "start" => {
            if super::super::has_untrusted_launch_overrides("startThread", &body) {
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
            if let Err(resp) = refuse_unsupported_start(db, thread_id, &body) {
                return resp;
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
            let folder = match make_requested_folder(ctx, thread_id, &mut body) {
                Ok(folder) => folder,
                Err(resp) => {
                    receipt.fail();
                    return resp;
                }
            };
            // A saved thread keeps its folder, so that it can be started again.
            let is_saved = || {
                db.execute_op("read_thread", &json!({ "id": thread_id }))
                    .map_or(true, |thread| !thread.is_null())
            };
            let take_back = || {
                if let (Some(folder), Some(native)) = (&folder, ctx.native_supervisor)
                    && !is_saved()
                {
                    let left = native.remove_thread_folder_of(folder, String::new());
                    if !left.is_empty() {
                        eprintln!("poracode-hostd:{left}");
                    }
                }
            };
            let preparing = body["isNewWorktree"] == true && body["worktreePath"].is_string();
            let preflight = if preparing {
                prepare_worktree(ctx, &body)
            } else {
                Ok(())
            };
            let launch = match preflight
                .and_then(|()| persist_and_prepare_thread_start(ctx, db, thread_id, &body))
            {
                Ok(l) => l,
                Err(resp) => {
                    take_back();
                    if preparing && folder.is_none() && resp.status != 404 {
                        receipt.uncertain();
                    } else {
                        receipt.fail();
                    }
                    return resp;
                }
            };
            ctx.events.publish(json!({
                "type": "remote-threads-changed",
                "threadIds": [thread_id],
            }));
            if folder.is_some() {
                capture_first_checkpoint(ctx, thread_id, &body, &launch);
            }
            match ctx.call_supervisor("startThread", launch) {
                Ok(_) => {
                    let result = json!({ "ok": true });
                    receipt.complete(&result);
                    V3Response::json(200, result)
                }
                // Refused before any agent process existed.
                Err(refused) if matches!(refused.status, 422 | 429) => {
                    receipt.fail();
                    refused
                }
                Err(_) => {
                    receipt.uncertain();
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
            let response = run_thread_command(ctx, db, |commands| commands.edit(thread_id, change));
            if kind == "rename" && response.status == 200 {
                let _ = ctx.call_supervisor_opt("threadCommand", body.clone());
            }
            response
        }
        "delete" => run_thread_command(ctx, db, |commands| commands.delete(thread_id)),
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
            let receipt = match CommandReceipt::claim(Some((db, cid)), req.path, session, &body) {
                Ok(receipt) => receipt,
                Err(resp) => return resp,
            };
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
            finish_thread_ack(&receipt, response)
        }
        "remove-threads" => {
            let ids = command_thread_ids(&body, thread_id);
            if ids[0] != thread_id {
                return V3Response::error(
                    400,
                    "invalid_request",
                    "Bulk thread removal anchor must be the first thread id.",
                );
            }
            let confirmed_work = match ConfirmedWork::read(&body) {
                Ok(confirmed) => confirmed,
                Err(error) => return V3Response::error(error.status, &error.code, &error.message),
            };
            let request = RemoveThreads {
                thread_ids: &ids,
                archive: body["action"] == "archive",
                worktrees: body["removeOwnedWorktrees"] == true,
                confirmed_work,
            };
            run_thread_command(ctx, db, |commands| commands.remove_threads(&request))
        }
        "set-group" | "clear-group" => {
            // Without an id the thread leaves its group.
            let group = body["groupId"]
                .as_str()
                .filter(|id| kind == "set-group" && !id.is_empty())
                .map(|id| (id, body["groupName"].as_str()));
            run_thread_command(ctx, db, |commands| commands.set_group(thread_id, group))
        }
        "set-worktree" => {
            let Some(path) = body["worktreePath"].as_str().filter(|p| !p.is_empty()) else {
                return V3Response::error(400, "invalid_request", "worktreePath is required.");
            };
            let branch = body["worktreeBranch"].as_str().filter(|b| !b.is_empty());
            let linked = with_thread_commands(ctx, db, |commands| {
                let linked = commands.set_worktree(thread_id, path, branch)?;
                Ok((linked, commands.project_id(thread_id)?))
            });
            match linked {
                Err::<_, CommandError>(error) => {
                    V3Response::error(error.status, &error.code, &error.message)
                }
                Ok((true, project_id)) if body["isNewWorktree"] == true => {
                    let request = json!({ "threadId": thread_id, "projectId": project_id,
                        "worktreePath": path });
                    match prepare_worktree(ctx, &request) {
                        Ok(()) => V3Response::json(200, json!({ "ok": true })),
                        Err(response) => response,
                    }
                }
                Ok(_) => V3Response::json(200, json!({ "ok": true })),
            }
        }
        "delete-worktree-group" => {
            let Some(project_id) = body["projectId"].as_str() else {
                return V3Response::error(400, "invalid_request", "projectId is required.");
            };
            let Some(path) = body["worktreePath"].as_str().filter(|p| !p.is_empty()) else {
                return V3Response::error(400, "invalid_request", "worktreePath is required.");
            };
            let ids = command_thread_ids(&body, thread_id);
            let confirmed_work = match ConfirmedWork::read(&body) {
                Ok(confirmed) => confirmed,
                Err(error) => return V3Response::error(error.status, &error.code, &error.message),
            };
            run_thread_command(ctx, db, |commands| {
                commands.delete_worktree_group(project_id, path, &ids, &confirmed_work)
            })
        }
        "create" | "fork" => {
            let receipt = match CommandReceipt::claim(
                cmd_id.as_deref().map(|id| (db, id)),
                req.path,
                session,
                &body,
            ) {
                Ok(receipt) => receipt,
                Err(resp) => return resp,
            };
            if kind == "create" {
                let Some(project_id) = body.get("projectId").and_then(Value::as_str) else {
                    receipt.fail();
                    return V3Response::error(400, "invalid_request", "projectId is required.");
                };
                if !db.project_exists(project_id) {
                    receipt.fail();
                    return V3Response::error(404, "project_not_found", "Project not found.");
                }
                if db.thread_exists(thread_id) {
                    receipt.fail();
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
                        receipt.fail();
                        return V3Response::error(400, code, msg);
                    }
                };
                if db.thread_exists(thread_id) {
                    receipt.fail();
                    return V3Response::error(
                        409,
                        "thread_already_exists",
                        "A thread with this id already exists.",
                    );
                }
                if !db.thread_exists(source_thread_id) {
                    receipt.fail();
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
                            sync_created_thread(db, thread_id, &body);
                        }
                        receipt.complete(&val);
                        ctx.events.publish(json!({
                            "type": "remote-threads-changed",
                            "threadIds": [thread_id],
                        }));
                        return V3Response::json(200, val);
                    }
                    Err(err_resp) => {
                        if kind == "create" && cmd_id.is_some() {
                            if db.thread_exists(thread_id) {
                                sync_created_thread(db, thread_id, &body);
                            }
                            receipt.uncertain();
                            return V3Response::error(
                                409,
                                "command_outcome_uncertain",
                                "Thread creation outcome is uncertain.",
                            );
                        }
                        receipt.fail();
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
                        receipt.complete(&out);
                        ctx.events.publish(json!({
                            "type": "remote-threads-changed",
                            "threadIds": [thread_id],
                        }));
                        V3Response::json(200, out)
                    }
                    Err(msg) => {
                        receipt.fail();
                        V3Response::error(400, "invalid_thread", &msg)
                    }
                }
            } else {
                let (source_thread_id, title, through_item_id) =
                    match parse_fork_command_params(&body) {
                        Ok(parsed) => parsed,
                        Err((code, msg)) => {
                            receipt.fail();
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
                        receipt.complete(&out);
                        ctx.events.publish(json!({
                            "type": "remote-threads-changed",
                            "threadIds": [thread_id],
                        }));
                        V3Response::json(200, out)
                    }
                    Err(crate::db::ForkThreadError::AlreadyExists) => {
                        receipt.fail();
                        V3Response::error(
                            409,
                            "thread_already_exists",
                            "A thread with this id already exists.",
                        )
                    }
                    Err(crate::db::ForkThreadError::SourceNotFound) => {
                        receipt.fail();
                        V3Response::error(404, "thread_not_found", "Source thread not found.")
                    }
                    Err(crate::db::ForkThreadError::ItemNotFound) => {
                        receipt.fail();
                        V3Response::error(
                            404,
                            "item_not_found",
                            "Target fork item was not found in source thread.",
                        )
                    }
                    Err(crate::db::ForkThreadError::Invalid(msg)) => {
                        receipt.fail();
                        V3Response::error(400, "invalid_thread", &msg)
                    }
                    Err(crate::db::ForkThreadError::Db(msg)) => {
                        receipt.fail();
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

pub(super) fn finish_thread_ack(receipt: &CommandReceipt<'_>, response: V3Response) -> V3Response {
    match response.status {
        200 => receipt.complete(&json!({ "ok": true })),
        400..=499 => receipt.fail(),
        _ => receipt.uncertain(),
    }
    response
}

/// The thread exists either way; without this write it only loses its group,
/// parent and presentation, so report the failure and keep the thread.
pub(super) fn sync_created_thread(db: &crate::db::EmbeddedDb, thread_id: &str, body: &Value) {
    if let Err(error) = db.sync_created_thread_fields(thread_id, body) {
        eprintln!("poracode-hostd: could not save details of new thread {thread_id}: {error}");
    }
}
