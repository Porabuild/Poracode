//! Controlling a thread's runtime: steering, follow-ups, goals, checkpoints,
//! session actions and its saved structured history.

use serde_json::{Value, json};

use super::host::{arg, object, refuse_self, text};
use super::thread_launch::launch_segments;
use super::*;
use crate::native_supervisor::request_forms::describe_request;

/// `MAX_GOAL_OBJECTIVE_LENGTH` and the checkpoint key limit of `thread.ts`.
const GOAL_MAX_CHARS: u64 = 4_000;
const OPERATION_KEY_MAX: u64 = 110;
const PROMPT_MAX: u64 = 50_000;
const ROLLBACK_MAX_TURNS: u64 = 20;
const HISTORY_MAX_BYTES: u64 = 64 * 1024;
const HISTORY_MAX_DECODE_BYTES: u64 = 128 * 1024;
/// Request types a stored prompt can carry; anything else reads as a tool call.
const REQUEST_TYPES: [&str; 7] = [
    "command_execution_approval",
    "file_read_approval",
    "file_change_approval",
    "apply_patch_approval",
    "tool_call_approval",
    "tool_user_input",
    "auth_refresh",
];

impl AppControlsMcpServer {
    pub(super) fn thread_runtime_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        let run: fn(&Self, &Value, &McpThreadIdentity) -> Result<Value, String> = match name {
            "steer_thread" => Self::steer_thread,
            "stage_thread_input" => Self::stage_thread_input,
            "rollback_thread" => Self::rollback_thread,
            "thread_follow_ups" => Self::thread_follow_ups,
            "thread_goal" => Self::thread_goal,
            "reopen_thread" => Self::reopen_thread,
            "list_thread_checkpoints" => Self::list_thread_checkpoints,
            "restore_thread_checkpoint" => Self::restore_thread_checkpoint,
            "thread_background_tasks" => Self::thread_background_tasks,
            "thread_session_actions" => Self::thread_session_actions,
            "thread_context" => Self::thread_context,
            "read_thread_history" => Self::read_thread_history,
            _ => return None,
        };
        Some(run(self, args, identity))
    }

    fn steer_thread(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let id = arg(args, "threadId");
        let thread = self.require_thread(id)?;
        refuse_self(identity, id, "steer")?;
        if args["clear"] == true {
            self.guarded("clearPendingSteer", json!({ "threadId": id }))?;
            return Ok(json!({ "threadId": id, "cleared": true }));
        }
        let prompt = arg(args, "prompt").trim();
        if prompt.is_empty() {
            return Err(
                "Provide a prompt to queue, or set clear:true to clear the pending steer."
                    .to_owned(),
            );
        }
        self.guarded(
            "setPendingSteer",
            json!({ "threadId": id, "prompt": prompt, "config": thread["config"] }),
        )?;
        Ok(json!({ "threadId": id, "steered": true }))
    }

    fn stage_thread_input(&self, args: &Value, _: &McpThreadIdentity) -> Result<Value, String> {
        let id = arg(args, "threadId");
        self.require_thread(id)?;
        let prompt = arg(args, "prompt").trim();
        if prompt.is_empty() {
            return Err("prompt cannot be blank.".to_owned());
        }
        self.guarded(
            "stageThreadInput",
            json!({ "threadId": id, "prompt": prompt }),
        )?;
        Ok(json!({
            "threadId": id,
            "staged": true,
            "note": "Text was typed into the thread's composer for the user to review and submit.",
        }))
    }

    fn rollback_thread(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let id = arg(args, "threadId");
        let thread = self.require_thread(id)?;
        refuse_self(identity, id, "roll back")?;
        self.guarded(
            "rollbackThreadConversation",
            json!({ "threadId": id, "numTurns": args["numTurns"], "config": thread["config"] }),
        )?;
        Ok(json!({ "threadId": id, "rolledBack": true, "numTurns": args["numTurns"] }))
    }

    fn thread_follow_ups(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let id = arg(args, "threadId");
        let thread = self.require_thread(id)?;
        let action = arg(args, "action");
        let method = match action {
            "list" => {
                let queue =
                    self.call_supervisor("getThreadFollowUpQueue", json!({ "threadId": id }))?;
                return Ok(json!({ "threadId": id, "queue": queue }));
            }
            "enqueue" => "queueThreadFollowUp",
            "edit" => "editQueuedThreadFollowUp",
            "remove" => "removeQueuedThreadFollowUp",
            "reorder" => "reorderQueuedThreadFollowUp",
            "steer" => {
                refuse_self(identity, id, "steer")?;
                "steerQueuedThreadFollowUp"
            }
            "pause" => "pauseThreadFollowUps",
            _ => "resumeThreadFollowUps",
        };
        let mut payload = args.clone();
        if let Some(payload) = payload.as_object_mut() {
            payload.remove("action");
        }
        if matches!(action, "enqueue" | "edit")
            && arg(args, "prompt").trim().is_empty()
            && args["segments"].as_array().is_none_or(Vec::is_empty)
        {
            return Err("Provide a prompt or sendable segments.".to_owned());
        }
        if matches!(action, "enqueue" | "edit")
            && let Some(segments) = args.get("segments")
        {
            payload["segments"] = json!(launch_segments(segments, arg(args, "prompt").trim())?);
        }
        if action == "enqueue" && args.get("config").is_none() {
            payload["config"] = thread["config"].clone();
        }
        self.guarded(method, payload)?;
        Ok(json!({ "threadId": id, "action": action, "ok": true }))
    }

    fn thread_goal(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let id = arg(args, "threadId");
        self.require_thread(id)?;
        let action = arg(args, "action");
        if action == "get" {
            let item = self.read_op("read_latest_thread_goal", json!({ "threadId": id }))?;
            let goal = match item["payload"].as_object() {
                Some(payload) => {
                    let mut goal = payload.clone();
                    goal.insert("itemId".to_owned(), item["id"].clone());
                    Value::Object(goal)
                }
                None => Value::Null,
            };
            return Ok(json!({ "threadId": id, "goal": goal }));
        }
        if action == "pause" {
            refuse_self(identity, id, "pause")?;
        }
        self.guarded("controlThreadGoal", args.clone())?;
        Ok(json!({ "threadId": id, "action": action, "ok": true }))
    }

    fn reopen_thread(&self, args: &Value, _: &McpThreadIdentity) -> Result<Value, String> {
        let id = arg(args, "threadId");
        self.require_thread(id)?;
        let launch = crate::http_v3::threads::build_reopen_launch_payload(&self.db, id, args)
            .map_err(|_| format!("Cannot reopen thread {id}: its project no longer exists."))?;
        self.guarded("ensureThreadRunning", launch)?;
        Ok(json!({ "threadId": id, "running": true }))
    }

    /// The thread and the folder its files are in.
    fn thread_folder(&self, thread_id: &str) -> Result<(Value, Value), String> {
        let thread = self.require_thread(thread_id)?;
        let project = self.require_project(arg(&thread, "projectId"))?;
        let location = crate::worktree_location::thread_location(&project["location"], &thread);
        Ok((thread, location))
    }

    fn list_thread_checkpoints(
        &self,
        args: &Value,
        _: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let id = arg(args, "threadId");
        let (_, location) = self.thread_folder(id)?;
        self.call_supervisor(
            "listFileCheckpoints",
            json!({ "threadId": id, "projectLocation": location }),
        )
    }

    fn restore_thread_checkpoint(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let id = arg(args, "threadId");
        refuse_self(identity, id, "restore a checkpoint in")?;
        let (_, location) = self.thread_folder(id)?;
        crate::experiment_guard::check_procedure(
            &self.db,
            "restoreFileCheckpoint",
            &json!({ "threadId": id, "projectLocation": location }),
        )
        .map_err(|error| error.message)?;
        let native = self.native_supervisor.as_ref().and_then(Weak::upgrade);
        crate::desktop_ipc::supervisor_launcher::execute_checkpoint_revert_http(
            &self.db,
            &self.events,
            native.as_deref(),
            self.supervisor_bridge.as_deref(),
            &crate::desktop_ipc::protocol::RevertCheckpointHostCall {
                thread_id: id.to_owned(),
                checkpoint_item_id: arg(args, "checkpointItemId").to_owned(),
                operation_key: arg(args, "operationKey").to_owned(),
            },
        )
        .map_err(|error| error.to_string())
    }

    fn thread_background_tasks(
        &self,
        args: &Value,
        _: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let id = arg(args, "threadId");
        self.require_thread(id)?;
        self.call_supervisor("readThreadBackgroundTasks", json!({ "threadId": id }))
    }

    fn thread_session_actions(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let id = arg(args, "threadId");
        self.require_thread(id)?;
        if args["action"] == "list" {
            return self.call_supervisor("listThreadSessionActions", json!({ "threadId": id }));
        }
        refuse_self(identity, id, "invoke a session action in")?;
        if args["payload"].to_string().len() > 64 * 1024 {
            return Err("Session action data exceeds JSON bounds.".to_owned());
        }
        self.guarded(
            "invokeThreadSessionAction",
            json!({ "threadId": id, "actionId": args["actionId"], "payload": args["payload"] }),
        )
    }

    fn thread_context(&self, args: &Value, _: &McpThreadIdentity) -> Result<Value, String> {
        let id = arg(args, "threadId");
        let thread = self.require_thread(id)?;
        match arg(args, "action") {
            "usage" => Ok(json!({
                "threadId": id,
                "contextUsage": self.read_op("read_context_usage", json!({ "threadId": id }))?,
                "tokenUsage": self.read_op("read_token_usage", json!({ "threadId": id }))?,
            })),
            "live_requests" => {
                let result = self.call_supervisor(
                    "appThreadRequests",
                    json!({ "version": 1, "input": { "action": "list", "threadId": id } }),
                )?;
                let requests: Vec<Value> = result["requests"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(describe_request)
                    .collect();
                Ok(json!({ "threadId": id, "requests": requests }))
            }
            "requests" => self.stored_requests(args, &thread),
            "transcript" => {
                let (context, notice) = self.with_history(id, || {
                    Ok(self
                        .transcript_context(&thread, None, args)?
                        .unwrap_or(Value::Null))
                })?;
                let mut result = json!({ "threadId": id, "context": context });
                if let Some(notice) = notice {
                    result["runtimeNotice"] = notice;
                }
                Ok(result)
            }
            "reply" => self.guarded("appThreadRequests", json!({ "version": 1, "input": args })),
            "cancel" => {
                self.call_supervisor("cancelExtractContext", json!({ "threadId": id }))?;
                Ok(json!({ "threadId": id, "cancellationRequested": true }))
            }
            _ => {
                if !thread["sessionRef"].is_object() {
                    return Err("This thread has no saved provider session to extract.".to_owned());
                }
                let project = self.require_project(arg(&thread, "projectId"))?;
                let mut payload = json!({
                    "threadId": id,
                    "agentKind": thread["agentKind"],
                    "sessionRef": thread["sessionRef"],
                    "projectLocation": project["location"],
                });
                if let Some(path) = thread["worktreePath"].as_str().filter(|p| !p.is_empty()) {
                    let worktree = self.registered_worktree(&project["location"], path)?;
                    payload["worktreePath"] = worktree["path"].clone();
                }
                if let Some(selection) = args.get("selection") {
                    payload["selection"] = selection.clone();
                }
                self.guarded("extractContext", payload)
            }
        }
    }

    /// The saved prompts a thread is waiting on, reduced like the live ones.
    /// A thread that is not waiting has none, whatever its rows still say.
    fn stored_requests(&self, args: &Value, thread: &Value) -> Result<Value, String> {
        let id = arg(args, "threadId");
        let (items, notice) = self.with_history(id, || {
            self.read_op("read_thread_open_request_items", json!({ "threadId": id }))
        })?;
        let live = self.live_snapshots();
        let current = |key: &str| {
            live.get(id)
                .and_then(|state| state[key].as_str())
                .or_else(|| thread[key].as_str())
                .unwrap_or_default()
        };
        let status = attention_status(current("status"), current("attention"));
        let mut requests: Vec<(String, Value)> = Vec::new();
        if matches!(status, "needs_reply" | "needs_approval") {
            for item in items.as_array().into_iter().flatten() {
                let stored = &item["payload"];
                let request_id = match &stored["requestId"] {
                    Value::String(id) => id.clone(),
                    Value::Number(id) => id.to_string(),
                    _ => continue,
                };
                if !stored["payload"]["summary"].is_string()
                    || args["requestId"]
                        .as_str()
                        .is_some_and(|wanted| wanted != request_id)
                {
                    continue;
                }
                let request_type = stored["requestType"]
                    .as_str()
                    .filter(|kind| REQUEST_TYPES.contains(kind))
                    .unwrap_or("tool_call_approval");
                let mut view = describe_request(&json!({
                    "requestId": request_id,
                    "requestType": request_type,
                    "payload": stored["payload"],
                }));
                if args["includeDetails"] != true
                    && let Some(view) = view.as_object_mut()
                {
                    view.remove("details");
                }
                match requests.iter_mut().find(|(known, _)| *known == request_id) {
                    Some(known) => known.1 = view,
                    None => requests.push((request_id, view)),
                }
            }
        }
        let requests: Vec<Value> = requests.into_iter().map(|(_, view)| view).collect();
        let mut result = json!({ "threadId": id, "status": status, "requests": requests });
        if let Some(notice) = notice {
            result["runtimeNotice"] = notice;
        }
        Ok(result)
    }

    fn read_thread_history(&self, args: &Value, _: &McpThreadIdentity) -> Result<Value, String> {
        let id = arg(args, "threadId");
        let action = args["action"].as_str().unwrap_or("items");
        let max_wire = args["maxBytes"].as_u64().unwrap_or(HISTORY_MAX_BYTES);
        let caps = json!({
            "maxWireBytes": max_wire,
            "maxDecodeBytes": args["maxDecodeBytes"]
                .as_u64()
                .unwrap_or(HISTORY_MAX_DECODE_BYTES),
            "softPackWireBytes": max_wire.min(512 * 1024),
        });
        let (page, notice) = self.with_history(id, || match action {
            "turns" => {
                let mut input = json!({
                    "threadId": id,
                    "limit": args["limit"].as_u64().unwrap_or(200),
                    "caps": caps,
                });
                if let Some(cursor) = args["cursor"].as_str() {
                    input["cursorIdx"] = json!(
                        crate::http_v3::threads::decode_completed_turn_cursor(cursor)
                            .ok_or("Invalid completed-turn cursor.")?
                    );
                }
                self.history_page("read_completed_turn_page", json!({ "input": input }))
            }
            "detail" => {
                let item = arg(args, "itemId");
                if item.is_empty() {
                    return Err("itemId is required for detail.".to_owned());
                }
                let page = self.history_page(
                    "read_history_detail",
                    json!({ "threadId": id, "itemId": item, "caps": caps }),
                )?;
                if page.is_null() {
                    return Err("History item not found.".to_owned());
                }
                Ok(page)
            }
            _ => self.history_page(
                "read_bounded_history_items",
                json!({
                    "input": {
                        "threadId": id,
                        "limit": args["limit"].as_u64().unwrap_or(50),
                        "beforePosition": args["beforePosition"],
                        "conversationOnly": false,
                    },
                    "caps": caps,
                    "compactDetails": true,
                    "deferFileChangeBodies": true,
                }),
            ),
        })?;
        let mut result = json!({ "threadId": id, "action": action });
        if let (Some(result), Value::Object(page)) = (result.as_object_mut(), page) {
            result.extend(page);
        }
        if let Some(notice) = notice {
            result["runtimeNotice"] = notice;
        }
        Ok(result)
    }
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let thread_id = || object(&["threadId"], json!({ "threadId": text() }));
    let write =
        |name, description, schema| tool(name, "threads", description, false, false, schema);
    let read = |name, description, schema| tool(name, "threads", description, true, false, schema);
    let prompt = json!({ "type": "string", "minLength": 1, "maxLength": PROMPT_MAX });
    let item = json!({ "threadId": text(), "id": text() });
    let segments = json!({ "type": "array", "items": { "type": "object" } });
    let config = json!({
        "type": "object",
        "required": ["model"],
        "properties": { "model": { "type": "string" } },
    });
    let variant = |action: &str, required: &[&str], mut properties: Value| {
        properties["action"] = json!({ "type": "string", "const": action });
        properties["threadId"] = text();
        let mut required: Vec<&str> = required.to_vec();
        required.extend(["action", "threadId"]);
        object(&required, properties)
    };
    let union = |variants: Vec<Value>| json!({ "type": "object", "oneOf": variants });
    vec![
        write(
            "steer_thread",
            "Queue guidance for another thread that is injected when its running agent next yields, without interrupting the current turn. Reuses the thread's persisted config. Pass a prompt to queue guidance, or clear:true to clear the queued steer. You cannot steer your own thread.",
            object(
                &["threadId"],
                json!({ "threadId": text(), "prompt": prompt.clone(), "clear": { "type": "boolean" } }),
            ),
        ),
        write(
            "stage_thread_input",
            "Type text into a thread's composer WITHOUT submitting it, so the user can review and send it themselves. Only supported for terminal-presentation threads (structured/GUI threads and not-yet-ready sessions are rejected); newlines are collapsed to a single line so the text can't accidentally submit.",
            object(
                &["threadId", "prompt"],
                json!({ "threadId": text(), "prompt": prompt }),
            ),
        ),
        write(
            "rollback_thread",
            "DESTRUCTIVE: permanently discard the last N turns of another thread's conversation (the provider's checkpoint rollback). This cannot be undone — always confirm the exact thread and turn count with the user before calling. Fails while the agent is working or when the provider does not support rollback. You cannot roll back your own thread. numTurns must be between 1 and 20.",
            object(
                &["threadId", "numTurns"],
                json!({
                    "threadId": text(),
                    "numTurns": { "type": "integer", "minimum": 1, "maximum": ROLLBACK_MAX_TURNS },
                }),
            ),
        ),
        write(
            "thread_follow_ups",
            "List or manage the ordered follow-ups on a Chat thread. Queue a new prompt, edit or remove an item, move it before another item or to the tail (beforeId: null), steer a pending item immediately, or pause for editing and resume. List first to get item IDs and the edit token stagedAt. This is the same queue shown in the composer.",
            union(vec![
                variant("list", &[], json!({})),
                variant(
                    "enqueue",
                    &["prompt"],
                    json!({ "prompt": { "type": "string" }, "segments": segments, "config": config }),
                ),
                variant(
                    "edit",
                    &["id", "prompt"],
                    json!({
                        "id": text(),
                        "prompt": { "type": "string" },
                        "segments": segments,
                        "expectedStagedAt": { "type": "number" },
                    }),
                ),
                variant("remove", &["id"], item.clone()),
                variant(
                    "reorder",
                    &["id", "beforeId"],
                    json!({ "id": text(), "beforeId": { "type": ["string", "null"], "minLength": 1 } }),
                ),
                variant("steer", &["id"], item.clone()),
                variant("pause", &["id"], item),
                variant("resume", &[], json!({})),
            ]),
        ),
        write(
            "thread_goal",
            "Read the latest saved goal in a thread, including the provider's available actions, or edit, pause, resume or clear it through the live provider session. A pause can interrupt a provider's current turn. Use get before changing a goal.",
            union(vec![
                variant("get", &[], json!({})),
                variant(
                    "edit",
                    &["objective"],
                    json!({ "objective": { "type": "string", "minLength": 1, "maxLength": GOAL_MAX_CHARS } }),
                ),
                variant("pause", &[], json!({})),
                variant("resume", &[], json!({})),
                variant("clear", &[], json!({})),
            ]),
        ),
        write(
            "reopen_thread",
            "Ensure an existing thread is running without sending a message. The owning host resumes the saved configuration and checkout, or keeps the existing live session.",
            object(
                &["threadId"],
                json!({
                    "threadId": text(),
                    "initialSize": object(
                        &["cols", "rows"],
                        json!({
                            "cols": { "type": "integer", "minimum": 20, "maximum": 400 },
                            "rows": { "type": "integer", "minimum": 5, "maximum": 200 },
                        }),
                    ),
                }),
            ),
        ),
        read(
            "list_thread_checkpoints",
            "List file checkpoints and their conversation turns for a thread. Use a checkpoint's message item ID with restore_thread_checkpoint.",
            thread_id(),
        ),
        write(
            "restore_thread_checkpoint",
            "Restore a thread to a listed checkpoint, reverting its files and conversation together. Obtain the user's authorization before discarding later work. Reuse the same operationKey to retry this exact checkpoint restore.",
            object(
                &["threadId", "checkpointItemId", "operationKey"],
                json!({
                    "threadId": text(),
                    "checkpointItemId": text(),
                    "operationKey": { "type": "string", "minLength": 8, "maxLength": OPERATION_KEY_MAX },
                }),
            ),
        ),
        write(
            "thread_background_tasks",
            "Inspect the background work reported by a thread's live runtime.",
            thread_id(),
        ),
        write(
            "thread_session_actions",
            "List the live provider's session actions for a thread or invoke one with its actionId and a bounded JSON payload. Inspect the advertised actions before invoking one.",
            union(vec![
                variant("list", &[], json!({})),
                variant(
                    "invoke",
                    &["actionId", "payload"],
                    json!({
                        "actionId": { "type": "string", "minLength": 1, "maxLength": 120 },
                        "payload": { "type": "object" },
                    }),
                ),
            ]),
        ),
        write(
            "thread_context",
            "Read thread context, usage, an extraction or its saved transcript. requests previews pending prompts. live_requests reads the owning supervisor and returns single-use request tokens with question and form details. At the user's explicit direction, reply submits their exact option choices or answers using the current requestId and requestToken. Complete browser and secret prompts in Poracode.",
            union(vec![
                variant("usage", &[], json!({})),
                variant(
                    "requests",
                    &[],
                    json!({
                        "requestId": { "type": "string", "minLength": 1 },
                        "includeDetails": { "type": "boolean" },
                    }),
                ),
                variant(
                    "transcript",
                    &[],
                    json!({ "contextSize": { "type": "string", "maxLength": 80 } }),
                ),
                variant("extract", &[], json!({ "selection": { "type": "object" } })),
                variant("cancel", &[], json!({})),
                variant("live_requests", &[], json!({})),
                variant(
                    "reply",
                    &["requestId", "requestToken", "reply"],
                    json!({
                        "requestId": text(),
                        "requestToken": text(),
                        "reply": { "type": "object" },
                    }),
                ),
            ]),
        ),
        read(
            "read_thread_history",
            "Read structured history from this host's saved thread. Use items (the default) for transcript rows including tool activity and message anchors. Pass nextCursor back as beforePosition to read older items. Use turns for completed turn timings and anchors, passing completedTurnsNextCursor back as cursor. Use detail with an itemId for the stored body and streams. Pages are byte-bounded. Defaults are 64 KiB serialized and 128 KiB decoded. Increase maxBytes or maxDecodeBytes if a specific item is reported too large. Check runtimeNotice for incomplete history.",
            object(
                &["threadId"],
                json!({
                    "threadId": text(),
                    "action": { "type": "string", "enum": ["items", "turns", "detail"] },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 500 },
                    "beforePosition": { "type": "integer", "minimum": 0 },
                    "cursor": { "type": "string", "minLength": 1, "maxLength": 1024 },
                    "itemId": text(),
                    "maxBytes": { "type": "integer", "minimum": 1 },
                    "maxDecodeBytes": { "type": "integer", "minimum": 1 },
                }),
            ),
        ),
    ]
}

/// Display state: a pending prompt shows over ordinary work, never over a
/// failed, inactive or launching thread.
fn attention_status<'a>(status: &'a str, attention: &str) -> &'a str {
    if matches!(status, "error" | "inactive" | "launching") {
        status
    } else if status == "needs_approval" || attention == "needs_approval" {
        "needs_approval"
    } else if status == "needs_reply" || attention == "needs_reply" {
        "needs_reply"
    } else {
        status
    }
}

#[cfg(test)]
mod tests;
