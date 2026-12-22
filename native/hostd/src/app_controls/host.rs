//! What thread, Git and file tools share: finding the caller's targets and
//! reaching the host's commands.

use serde_json::{Value, json};

use super::*;
use crate::thread_commands::{ThreadCommands, worktree_key};

impl AppControlsMcpServer {
    pub(super) fn read_op(&self, name: &str, input: Value) -> Result<Value, String> {
        self.db
            .execute_op(name, &input)
            .map_err(|error| error.message)
    }

    pub(super) fn require_thread(&self, id: &str) -> Result<Value, String> {
        let thread = self.read_op("read_thread", json!({ "id": id }))?;
        if thread.is_null() {
            return Err(format!(
                "Thread not found: {id}. Call list_threads to see valid thread ids."
            ));
        }
        Ok(thread)
    }

    /// A supervisor request checked against experiment ownership first, like the
    /// same request from a remote client.
    pub(super) fn guarded(&self, method: &str, payload: Value) -> Result<Value, String> {
        crate::experiment_guard::check_procedure(&self.db, method, &payload)
            .map_err(|error| error.message)?;
        self.call_supervisor(method, payload)
    }

    pub(super) fn worktrees(&self, location: &Value) -> Result<Vec<Value>, String> {
        let listed =
            self.call_supervisor("gitListWorktrees", json!({ "projectLocation": location }))?;
        match listed["worktrees"].as_array() {
            Some(worktrees) => Ok(worktrees.clone()),
            None => Err("Git worktrees could not be listed.".to_owned()),
        }
    }

    pub(super) fn registered_worktree(
        &self,
        location: &Value,
        path: &str,
    ) -> Result<Value, String> {
        let windows = location["kind"] == "windows";
        let key = worktree_key(path, windows);
        self.worktrees(location)?
            .into_iter()
            .find(|tree| {
                tree["path"]
                    .as_str()
                    .is_some_and(|path| worktree_key(path, windows) == key)
            })
            .ok_or_else(|| {
                format!(
                    "No worktree found at {path}. Call list_worktrees to see the project's worktrees."
                )
            })
    }

    /// The thread rules the remote API uses: experiment ownership, agents stopped
    /// before their files change, and change announcements.
    pub(super) fn with_thread_commands<T>(
        &self,
        run: impl FnOnce(&ThreadCommands<'_>) -> Result<T, crate::command::CommandError>,
    ) -> Result<T, String> {
        let native = self.native_supervisor.as_ref().and_then(Weak::upgrade);
        let configured = native.is_some() || self.has_bridge();
        let supervisor = |method: &str, payload: Value| {
            configured.then(|| {
                self.call_supervisor(method, payload).map_err(|message| {
                    crate::command::CommandError::new(400, "supervisor_error", message)
                })
            })
        };
        let run_script = |location: &Value, script: &str| match &native {
            Some(native) => native.terminal().run_script(location, script),
            None => Err("Supervisor is not available.".to_owned()),
        };
        let unmerged_pr = |ids: &[&str]| {
            self.durable
                .as_ref()
                .and_then(Weak::upgrade)
                .map(|durable| durable.git_summaries_for(ids))
                .and_then(|summaries| summaries.as_object().cloned())
                .into_iter()
                .flat_map(|summaries| summaries.into_values())
                .any(|summary| !summary["pr"].is_null() && summary["pr"]["state"] != "merged")
        };
        run(&ThreadCommands {
            db: &self.db,
            events: &self.events,
            supervisor: &supervisor,
            run_script: &run_script,
            unmerged_pr: &unmerged_pr,
        })
        .map_err(|error| error.message)
    }

    fn has_bridge(&self) -> bool {
        #[cfg(test)]
        if self.fake_supervisor.is_some() {
            return true;
        }
        self.supervisor_bridge.is_some()
    }

    /// One catalog edit that the writer applies with its own checks.
    pub(super) fn catalog_intent(&self, intent: Value) -> Result<Value, String> {
        self.read_op("catalog_intent_v2", intent)
    }

    pub(super) fn publish_threads_changed(&self, thread_ids: &[&str]) {
        self.events.publish(json!({
            "type": "remote-threads-changed",
            "threadIds": thread_ids,
        }));
    }
}

/// Refuses actions a thread cannot take against the turn making the call.
pub(super) fn refuse_self(
    identity: &McpThreadIdentity,
    thread_id: &str,
    action: &str,
) -> Result<(), String> {
    if identity.thread_id.as_deref() == Some(thread_id) {
        return Err(format!(
            "You cannot {action} your own thread — it is the thread making this call, so the \
             action would deadlock. Target a different thread."
        ));
    }
    Ok(())
}

/// The first `max` characters of `text`, and whether there was more.
pub(super) fn truncate(text: &str, max: usize) -> (&str, bool) {
    match text.char_indices().nth(max) {
        Some((end, _)) => (&text[..end], true),
        None => (text, false),
    }
}

/// A JSON schema object that refuses unknown arguments.
pub(super) fn object(required: &[&str], properties: Value) -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": required,
        "properties": properties,
    })
}

/// A non-empty string argument.
pub(super) fn text() -> Value {
    json!({ "type": "string", "minLength": 1 })
}

/// The string argument `key`, already checked against the tool's schema.
pub(super) fn arg<'a>(args: &'a Value, key: &str) -> &'a str {
    args[key].as_str().unwrap_or_default()
}
