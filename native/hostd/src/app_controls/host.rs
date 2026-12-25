//! What thread, Git and file tools share: finding the caller's targets and
//! reaching the host's commands.

use serde_json::{Value, json};

use super::*;
use crate::command_receipts::CommandReceipt;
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

    /// How the project's repositories lie on disk, as in `projectRepositories`.
    pub(super) fn repository_layout(&self, project_id: &str) -> Result<String, String> {
        let listed = self.call_supervisor(
            "listProjectRepositories",
            json!({ "projectId": project_id }),
        )?;
        Ok(listed["layout"].as_str().unwrap_or("single").to_owned())
    }

    /// Whether threads of this project can have several repositories.
    pub(super) fn has_several_repositories(&self, project_id: &str) -> Result<bool, String> {
        Ok(self.repository_layout(project_id)? != "single")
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
        if let Some(folder) = self.recorded_thread_folder(location, path)? {
            return Ok(folder);
        }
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

    /// The folder of a thread in a project without a repository of its own. Git
    /// cannot list it; the host's records say that it belongs to the project.
    fn recorded_thread_folder(
        &self,
        location: &Value,
        path: &str,
    ) -> Result<Option<Value>, String> {
        let project = self
            .db
            .execute_op("read_project_by_location", &json!({ "location": location }))
            .map_err(|error| error.message)?;
        let (Some(project_id), Some(place)) = (
            project["id"].as_str(),
            crate::repositories::parse_location(location),
        ) else {
            return Ok(None);
        };
        let rows = crate::repositories::thread_folder_rows(&self.db, project_id, &place, path)
            .map_err(|error| error.message)?;
        let has_root = rows.iter().any(|row| {
            row.repository_id == crate::repositories::ROOT_REPOSITORY_ID || row.state != "ready"
        });
        Ok(rows
            .first()
            .filter(|_| !has_root)
            .map(|row| json!({ "path": row.worktree_path, "branch": row.branch, "isMain": false })))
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
        run(&ThreadCommands {
            db: &self.db,
            events: &self.events,
            supervisor: &supervisor,
            run_script: &run_script,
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

    pub(super) fn app_info(&self) -> Result<Value, String> {
        let settings = self.settings.read_redacted().map_err(|e| e.to_string())?;
        let count = |rows: &Value| rows.as_array().map_or(0, Vec::len);
        let projects = self.read_op("read_projects", json!({}))?;
        let threads = self.read_op("read_threads", json!({}))?;
        let open = threads
            .as_array()
            .into_iter()
            .flatten()
            .filter(|thread| thread["archived"] != true && thread["done"] != true)
            .count();
        Ok(json!({
            "version": self.app_version,
            "helperVersion": crate::HELPER_VERSION,
            "platform": crate::platform_name(),
            "arch": crate::arch_name(),
            "locale": settings["locale"],
            "projectCount": count(&projects),
            "threadCount": count(&threads),
            "openThreadCount": open,
            "mcpServer": { "name": "poracode", "version": self.app_version },
        }))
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

/// An operation the caller may still run, or the answer it already gave.
pub(super) enum AppReceipt<'a> {
    Run(CommandReceipt<'a>),
    Replayed(Value),
}

impl AppControlsMcpServer {
    /// Claims `command_id` for one tool call, so a retry after a lost response
    /// does not repeat the effect.
    pub(super) fn claim_app_command<'a>(
        &'a self,
        command_id: &'a str,
        route: &str,
        payload: &Value,
    ) -> Result<AppReceipt<'a>, String> {
        match CommandReceipt::claim_as(
            Some((&self.db, command_id)),
            route,
            Some("app-controls"),
            payload,
        ) {
            Ok(receipt) => Ok(AppReceipt::Run(receipt)),
            Err(earlier) if earlier.status == 200 => serde_json::from_slice(&earlier.body)
                .map(AppReceipt::Replayed)
                .map_err(|error| error.to_string()),
            Err(earlier) => Err(earlier
                .error_message()
                .unwrap_or_else(|| "The operation could not be started.".to_owned())),
        }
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
/// A page of `text` counted in UTF-16 units, as the Node tools counted it. A
/// page never ends inside a surrogate pair.
pub(super) fn page_text(text: &str, offset: u64, max_chars: u64) -> Value {
    let units: Vec<u16> = text.encode_utf16().collect();
    let start = usize::try_from(offset)
        .unwrap_or(usize::MAX)
        .min(units.len());
    let max = usize::try_from(max_chars).unwrap_or(usize::MAX);
    let mut end = start.saturating_add(max).min(units.len());
    if end < units.len() && end > start + 1 && (0xd800..0xdc00).contains(&units[end - 1]) {
        end -= 1;
    }
    let mut page = json!({ "content": String::from_utf16_lossy(&units[start..end]) });
    if offset > 0 {
        page["offset"] = json!(offset);
    }
    if end < units.len() {
        page["truncated"] = json!(true);
        page["nextOffset"] = json!(end);
        page["note"] = json!("Use nextOffset for the next page.");
    }
    page
}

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
