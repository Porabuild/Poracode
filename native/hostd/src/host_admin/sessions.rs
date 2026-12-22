//! Saved session inventory, stop and organisation edits.

use super::*;

impl HostAdminService {
    pub(super) fn handle_sessions_list(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let limit = command.get("limit").and_then(Value::as_u64).unwrap_or(50);
        if !(1..=100).contains(&limit) {
            return Err("Session list limit must be between 1 and 100.".to_owned());
        }
        let cursor = opt_str(command, "cursor");
        let project_id = opt_str(command, "projectId");
        let page = self
            .db
            .execute_op(
                "read_threads_page",
                &json!({
                    "query": {
                        "limit": limit,
                        "cursor": cursor,
                        "projectId": project_id,
                    }
                }),
            )
            .map_err(|err| err.message)?;
        let rows = page
            .get("threads")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut sessions = Vec::with_capacity(rows.len());
        for row in &rows {
            sessions.push(summarize_session_row(row)?);
        }
        let next_cursor = page
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        Ok(json!({
            "formatVersion": HOST_ADMIN_SESSION_FORMAT_VERSION,
            "scope": "persisted-profile",
            "sessions": sessions,
            "nextCursor": next_cursor,
        }))
    }

    pub(super) fn handle_sessions_inspect(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let raw = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|err| err.message)?;
        if raw.is_null() {
            return Err(
                "Persisted session not found in this profile. Run sessions list.".to_owned(),
            );
        }
        Ok(json!({
            "formatVersion": HOST_ADMIN_SESSION_FORMAT_VERSION,
            "scope": "persisted-profile",
            "session": summarize_session_row(&raw)?,
        }))
    }

    pub(super) fn handle_sessions_stop(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let raw = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|err| err.message)?;
        if raw.is_null() {
            return Err(
                "Persisted session not found in this profile. Run sessions list.".to_owned(),
            );
        }
        // The runtime publishes and stores its own final thread state.
        if !self.retire_thread_runtime(thread_id)? {
            return Err(
                "Session runtime retirement was not confirmed. Its persisted history was preserved; inspect the host diagnostics before retrying."
                    .to_owned(),
            );
        }
        Ok(json!({
            "formatVersion": HOST_ADMIN_SESSION_FORMAT_VERSION,
            "scope": "persisted-profile",
            "threadId": thread_id,
            "retired": true,
        }))
    }

    pub(super) fn handle_sessions_update(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let change = command
            .get("change")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing session change.".to_owned())?;
        let kind = req_nonempty_str(change, "kind", 32)?;

        let saved = self
            .db
            .execute_op("read_saved_session", &json!({ "id": thread_id }))
            .map_err(|err| err.message)?;
        if saved.is_null() {
            return Err(
                "Persisted session not found in this profile. Run sessions list.".to_owned(),
            );
        }
        if saved.get("unsupported").and_then(Value::as_bool) == Some(true) {
            return Err("Persisted session uses an unsupported record format.".to_owned());
        }

        let thread = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|err| err.message)?;
        if !thread["remoteServerId"].is_null() || !thread["remoteId"].is_null() {
            return Err(
                "Select the session on its owning host. No remote session was changed.".to_owned(),
            );
        }

        let owner = saved.get("owner").cloned().unwrap_or(Value::Null);
        let now_iso = current_iso_timestamp();
        let mut retire_runtime = false;
        let db_change = match kind {
            "rename" => {
                let title = change
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .ok_or_else(|| "Rename requires a non-empty title.".to_owned())?;
                if title.is_empty() || title.encode_utf16().count() > 500 {
                    return Err("Rename title must be 1..=500 characters.".to_owned());
                }
                json!({ "kind": "rename", "title": title })
            }
            "archive" => {
                retire_runtime = true;
                json!({ "kind": "archive" })
            }
            "unarchive" => json!({ "kind": "unarchive" }),
            "done" => {
                retire_runtime = true;
                json!({ "kind": "set-done", "done": true })
            }
            "reopen" => json!({ "kind": "set-done", "done": false }),
            other => return Err(format!("Unsupported session change kind '{other}'.")),
        };

        let runtime_status = if retire_runtime {
            if !self.retire_thread_runtime(thread_id)? {
                return Err(
                    "Session runtime retirement was not confirmed. Metadata was not changed."
                        .to_owned(),
                );
            }
            "retired"
        } else {
            "unchanged"
        };

        let edited_raw = self
            .db
            .execute_op(
                "catalog_thread_edit",
                &json!({
                    "threadId": thread_id,
                    "changes": [db_change],
                    "now": now_iso,
                    "expectedOwner": owner,
                }),
            )
            .map_err(|err| err.message)?;
        if edited_raw.is_null() {
            return Err("Persisted session changed concurrently; inspect and retry.".to_owned());
        }
        let edited = if edited_raw.is_object() {
            edited_raw
        } else {
            self.db
                .execute_op("read_thread", &json!({ "id": thread_id }))
                .map_err(|err| err.message)?
        };
        if edited.is_null() {
            return Err("Persisted session not found after update.".to_owned());
        }
        self.events.publish(json!({
            "type": "remote-threads-changed",
            "threadIds": [thread_id],
        }));
        Ok(json!({
            "formatVersion": HOST_ADMIN_SESSION_FORMAT_VERSION,
            "scope": "persisted-profile",
            "change": Value::Object(change.clone()),
            "session": summarize_session_row(&edited)?,
            "runtime": runtime_status,
        }))
    }

    /// Returns whether the runtime proved that the session is gone.
    pub(super) fn retire_thread_runtime(&self, thread_id: &str) -> Result<bool, String> {
        let result = self.call_bridge("closeThreadConfirmed", json!({ "threadId": thread_id }))?;
        Ok(result["confirmed"] == true)
    }
}

pub(super) fn summarize_session_row(raw: &Value) -> Result<Value, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "Invalid persisted session record.".to_owned())?;
    let id = req_nonempty_str(obj, "id", 200)?;
    let project_id = obj
        .get("projectId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown");
    let title = obj
        .get("title")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("Untitled thread");
    let agent_kind = obj
        .get("agentKind")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown");
    let presentation_mode = match obj.get("presentationMode").and_then(Value::as_str) {
        Some("gui") => "gui",
        _ => "terminal",
    };
    let stored_status = obj
        .get("status")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("idle");
    let archived = obj
        .get("archived")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let done = obj.get("done").and_then(Value::as_bool).unwrap_or(false);
    let created_at = obj
        .get("createdAt")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("1970-01-01T00:00:00.000Z");
    let updated_at = obj
        .get("updatedAt")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(created_at);

    Ok(json!({
        "id": id,
        "projectId": project_id,
        "title": title,
        "agentKind": agent_kind,
        "presentationMode": presentation_mode,
        "storedStatus": stored_status,
        "archived": archived,
        "done": done,
        "createdAt": created_at,
        "updatedAt": updated_at,
    }))
}
