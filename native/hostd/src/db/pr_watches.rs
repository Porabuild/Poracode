//! PR watch rows as clients see them, and the merge every client edit goes through.

use poracode_hostdb_writer::reader::{UNSUPPORTED_SELECTION, is_recognized_selection_binding};
use serde_json::{Map, Value, json};

use super::{EmbeddedDb, execute_op, pr_watch_row_locked, query_rows};
use crate::events::EventBus;

// The renderer localizes these by their exact English text (`shared/messages.ts`).
pub(crate) const PR_WATCH_SCOPE_MISSING: &str = "This saved review watch has no source scope. Review the pull request and enable automation again.";
pub(crate) const PR_WATCH_SCOPE_UNSUPPORTED: &str = "This review watch uses an unsupported source-scope version. Update the app before changing it.";

impl EmbeddedDb {
    /// One watch, or `None`.
    pub(crate) fn pr_watch(&self, project_id: &str, pr_number: i64) -> Option<Value> {
        let row = pr_watch_row_locked(&self.lock(), project_id, pr_number);
        (!row.is_null()).then_some(row)
    }

    /// Saves a client's choices for one watch. What the watcher has learned
    /// (cursors, the last handled blocker, the running fix) survives unless the
    /// watched branch or scope changed, or watching was switched back on.
    /// `scope` replaces the stored review scope; `None` keeps it.
    pub fn save_pr_watch(
        &self,
        input: &Value,
        scope: Option<&Value>,
        events: &EventBus,
    ) -> Result<Value, String> {
        let text = |key: &str| input[key].as_str().filter(|value| !value.is_empty());
        let project_id =
            text("projectId").ok_or("pr watch projectId must be a non-empty string")?;
        let pr_number = input["prNumber"]
            .as_i64()
            .filter(|number| *number > 0)
            .ok_or("pr watch prNumber must be a positive integer")?;
        let head_branch = text("headBranch").ok_or("pr watch headBranch is required")?;
        let watching = input["watchEnabled"]
            .as_bool()
            .ok_or("pr watch watchEnabled must be a boolean")?;
        let merging = input["autoMerge"]
            .as_bool()
            .ok_or("pr watch autoMerge must be a boolean")?;
        let agent = text("agentKind");
        let config = &input["config"];
        let has_config = config["model"]
            .as_str()
            .is_some_and(|model| !model.is_empty());
        if !config.is_null() && !has_config {
            return Err("pr watch config requires a model".to_owned());
        }
        if watching && (agent.is_none() || !has_config) {
            return Err("Watching a PR requires an agent and model.".to_owned());
        }

        let conn = self.lock();
        let current = pr_watch_row_locked(&conn, project_id, pr_number);
        if current["reviewScopeUnsupported"] == true {
            return Err(PR_WATCH_SCOPE_UNSUPPORTED.to_owned());
        }
        let scope = scope
            .cloned()
            .unwrap_or_else(|| current["reviewScope"].clone());
        if (watching || merging) && scope.is_null() {
            return Err(PR_WATCH_SCOPE_MISSING.to_owned());
        }
        let reset = current.is_null()
            || !same_review_scope(&current["reviewScope"], &scope)
            || current["headBranch"] != head_branch
            || (current["watchEnabled"] != true && watching);
        let learned = |key: &str| {
            if reset {
                Value::Null
            } else {
                current[key].clone()
            }
        };
        let mut row = json!({
            "projectId": project_id,
            "prNumber": pr_number,
            "headBranch": head_branch,
            "worktreePath": text("worktreePath"),
            "watchEnabled": watching,
            "autoMerge": merging,
            "agentKind": agent,
            "lastCommentCursor": learned("lastCommentCursor"),
            "lastReviewCommentCursor": learned("lastReviewCommentCursor"),
            "lastReviewCursor": learned("lastReviewCursor"),
            "lastCheckKey": learned("lastCheckKey"),
            "activeThreadId": current["activeThreadId"],
            "reviewScope": scope,
        });
        if has_config {
            row["config"] = retain_runtime(&current, agent, config);
        }
        execute_op(&conn, "upsert_pr_watch", &json!({ "watch": row }))
            .map_err(|error| error.message)?;
        self.wake_pr_watches();
        let stored = pr_watch_row_locked(&conn, project_id, pr_number);
        events.publish(upserted(&stored));
        Ok(stored)
    }

    /// Points every watch of a project at the app's current helper agent.
    /// Returns how many changed.
    pub fn sync_pr_watch_agent(
        &self,
        project_id: &str,
        agent_kind: &str,
        config: &Value,
        events: &EventBus,
    ) -> Result<usize, String> {
        let project_id = project_id.trim();
        let agent_kind = agent_kind.trim();
        if project_id.is_empty() || agent_kind.is_empty() {
            return Err("pr watch agent sync requires projectId and agentKind".to_owned());
        }
        if !config.is_object() {
            return Err("pr watch agent sync config must be an object".to_owned());
        }
        let conn = self.lock();
        let rows = query_rows(
            &conn,
            "SELECT pr_number FROM pr_watches WHERE project_id = ? ORDER BY pr_number",
            &[project_id],
        )?;
        let mut changed = 0;
        for number in rows.iter().filter_map(|row| row["pr_number"].as_i64()) {
            let current = pr_watch_row_locked(&conn, project_id, number);
            let next = retain_runtime(&current, Some(agent_kind), config);
            if current["agentKind"] == agent_kind && current["config"] == next {
                continue;
            }
            // This write bypasses the writer's upsert, so it repeats its guard:
            // the refusal is recorded on the watch and the others still sync.
            if current["config"]
                .get("selectionBinding")
                .is_some_and(|binding| !is_recognized_selection_binding(binding))
            {
                conn.execute(
                    "UPDATE pr_watches SET last_error = ?1 WHERE project_id = ?2 AND pr_number = ?3",
                    rusqlite::params![UNSUPPORTED_SELECTION, project_id, number],
                )
                .map_err(|error| format!("failed to record pr watch error: {error}"))?;
                events.publish(upserted(&pr_watch_row_locked(&conn, project_id, number)));
                continue;
            }
            // A duplicate watch stays paused until the user picks a mode.
            conn.execute(
                "UPDATE pr_watches SET agent_kind = ?1, config = ?2, last_error = NULL, \
                 blocked_reason = CASE blocked_reason WHEN 'duplicate-project-watches' \
                 THEN blocked_reason END WHERE project_id = ?3 AND pr_number = ?4",
                rusqlite::params![agent_kind, next.to_string(), project_id, number],
            )
            .map_err(|error| format!("failed to update pr watch agent config: {error}"))?;
            changed += 1;
            events.publish(upserted(&pr_watch_row_locked(&conn, project_id, number)));
        }
        if changed > 0 {
            self.wake_pr_watches();
        }
        Ok(changed)
    }
}

pub(crate) fn upserted(watch: &Value) -> Value {
    json!({ "type": "pr-watch-upserted", "kind": "pr-watch-upserted", "watch": watch })
}

/// A stored row in the `PrWatch` contract's shape.
pub(crate) fn normalize_pr_watch(row: &Value) -> Value {
    let mut watch = Map::new();
    for key in [
        "projectId",
        "prNumber",
        "headBranch",
        "lastCommentCursor",
        "lastReviewCommentCursor",
        "lastReviewCursor",
        "lastCheckKey",
        "activeThreadId",
        "lastError",
        "blockedReason",
    ] {
        watch.insert(key.to_owned(), row[key].clone());
    }
    for key in ["watchEnabled", "autoMerge"] {
        let on = row[key] == true || row[key].as_i64().is_some_and(|flag| flag != 0);
        watch.insert(key.to_owned(), json!(on));
    }
    for key in ["worktreePath", "agentKind"] {
        if row[key].is_string() {
            watch.insert(key.to_owned(), row[key].clone());
        }
    }
    let stored_json = |key: &str| match &row[key] {
        Value::String(raw) => serde_json::from_str::<Value>(raw).unwrap_or(Value::Null),
        other => other.clone(),
    };
    let config = stored_json("config");
    if config.is_object() {
        watch.insert("config".to_owned(), config);
    }
    let scope = stored_json("reviewScope");
    if scope["version"] == 1 {
        watch.insert("reviewScope".to_owned(), scope);
    } else if !row["reviewScope"].is_null() {
        watch.insert("reviewScopeUnsupported".to_owned(), json!(true));
    }
    Value::Object(watch)
}

pub(crate) fn same_review_scope(left: &Value, right: &Value) -> bool {
    [
        "/version",
        "/forge",
        "/host",
        "/repository",
        "/account/forge",
        "/account/host",
        "/account/login",
    ]
    .iter()
    .all(|field| left.pointer(field) == right.pointer(field))
}

/// Older clients omit the runtime when they update the same agent's model.
fn retain_runtime(current: &Value, agent_kind: Option<&str>, config: &Value) -> Value {
    let mut next = config.clone();
    let runtime = &current["config"]["runtimeVariant"];
    if current["agentKind"].as_str() == agent_kind
        && next["runtimeVariant"].is_null()
        && runtime.is_string()
    {
        next["runtimeVariant"] = runtime.clone();
    }
    next
}
