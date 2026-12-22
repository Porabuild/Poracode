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

pub(super) fn prepare_worktree(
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

pub(super) fn import_session(db: &crate::db::EmbeddedDb, body: &Value) -> Result<(), V3Response> {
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

pub(super) fn close_worktree_threads(
    ctx: &V3DispatchContext<'_>,
    ids: &[String],
) -> Result<(), String> {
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
                import_session(db, &body).map(|()| {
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
            let receipt = match CommandReceipt::claim(
                cmd_id.as_deref().map(|id| (db, id)),
                req.path,
                session,
                &body,
            ) {
                Ok(receipt) => receipt,
                Err(resp) => return resp,
            };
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
                    if preparing && resp.status != 404 {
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
            match ctx.call_supervisor("startThread", launch) {
                Ok(_) => {
                    let result = json!({ "ok": true });
                    receipt.complete(&result);
                    V3Response::json(200, result)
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
