//! Thread commands shared by the remote API and the app-controls MCP tools.
//!
//! Each command checks experiment ownership first, stops the agents it
//! affects, and only then changes files or rows.

use std::collections::HashSet;

use poracode_hostdb_writer::writer::now_iso;
use serde_json::{Value, json};

use crate::command::{CommandError, Outcome, SupervisorCall};
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::experiment_guard::{self, Experiments};

pub(crate) mod moving;
mod provider_switch;
mod removal;
#[cfg(test)]
mod tests;

pub use removal::RemoveThreads;

/// Choices in a thread's config that a client may omit without clearing them.
pub(crate) const RETAINED_CONFIG: [&str; 3] = ["mcpServerOverrides", "pluginOverrides", "crew"];

/// Runs a project script in a worktree and waits until it ends.
pub type WorktreeScript<'a> = dyn Fn(&Value, &str) -> Result<(), String> + 'a;

pub struct ThreadCommands<'a> {
    pub db: &'a EmbeddedDb,
    pub events: &'a EventBus,
    pub supervisor: &'a SupervisorCall<'a>,
    pub run_script: &'a WorktreeScript<'a>,
}

impl ThreadCommands<'_> {
    /// Applies one metadata change: rename, acknowledge, set-done, set-starred,
    /// archive or unarchive.
    pub fn edit(&self, thread_id: &str, change: Value) -> Outcome<()> {
        let kind = change["kind"].as_str().unwrap_or("");
        let finishes = kind == "set-done" && change["done"] == true;
        let closes = finishes || kind == "archive";
        if closes {
            experiment_guard::refuse_candidates(self.db, [thread_id])?;
        }
        if !self.edit_row(thread_id, change.clone())? {
            return Err(thread_not_found());
        }
        // Stopping an agent can take a while. Clients see the change first.
        self.publish_changed(&[thread_id]);
        if closes {
            self.close_thread(thread_id);
        }
        Ok(())
    }

    /// `group` is the new id and name; `None` leaves the current group.
    pub fn set_group(&self, thread_id: &str, group: Option<(&str, Option<&str>)>) -> Outcome<()> {
        self.change_group(thread_id, group, false)
    }

    /// Ungroups the thread together with every other member of its group.
    pub fn dissolve_group(&self, thread_id: &str) -> Outcome<()> {
        self.change_group(thread_id, None, true)
    }

    fn change_group(
        &self,
        thread_id: &str,
        group: Option<(&str, Option<&str>)>,
        all: bool,
    ) -> Outcome<()> {
        let experiments = Experiments::read(self.db, Some(thread_id))?;
        let revision = experiments.check_group_change(group.map(|(id, _)| id))?;
        self.thread(thread_id)?;
        let mut change = json!({ "kind": "group", "revision": revision, "all": all });
        if let Some(previous) = experiments.group().filter(|id| !id.is_empty()) {
            change["expectedGroupId"] = json!(previous);
        }
        if let Some((id, name)) = group {
            change["groupId"] = json!(id);
            if let Some(name) = name {
                change["groupName"] = json!(name);
            }
        }
        if !self.edit_row(thread_id, change)? {
            return Err(CommandError::new(
                409,
                "thread_group_conflict",
                "The group changed before this edit was saved.",
            ));
        }
        self.publish_changed(&[thread_id]);
        Ok(())
    }

    /// Links a thread to a worktree. A linked thread keeps its checkout: its
    /// agent already works there. Returns whether the link is new.
    pub fn set_worktree(&self, thread_id: &str, path: &str, branch: Option<&str>) -> Outcome<bool> {
        experiment_guard::refuse_candidates(self.db, [thread_id])?;
        let thread = self.thread(thread_id)?;
        let mut change = json!({
            "kind": "assign-worktree",
            "projectId": thread["projectId"],
            "worktreePath": path,
        });
        if let Some(branch) = branch {
            change["worktreeBranch"] = json!(branch);
        }
        let linked = thread["worktreePath"].as_str().filter(|p| !p.is_empty());
        if let Some(current) = linked {
            let project = self.project(&thread["projectId"])?;
            let windows = project["location"]["kind"] == "windows";
            if worktree_key(current, windows) != worktree_key(path, windows) {
                return Err(checkout_conflict(
                    "The thread is already linked to another worktree.",
                ));
            }
            if branch.is_none_or(|branch| thread["worktreeBranch"] == branch) {
                return Ok(false);
            }
            change["kind"] = json!("rename-branch");
            change["worktreePath"] = json!(current);
        }
        if !self.edit_row(thread_id, change)? {
            return Err(checkout_conflict(
                "The thread changed before its worktree was saved.",
            ));
        }
        self.publish_changed(&[thread_id]);
        Ok(linked.is_none())
    }

    /// Undoes [`Self::set_worktree`] for the thread as `before` describes it.
    fn unset_worktree(&self, before: &Value, path: &str) -> Outcome<()> {
        let id = before["id"].as_str().unwrap_or_default();
        let change = json!({
            "kind": "unassign-worktree",
            "projectId": before["projectId"],
            "worktreePath": path,
            "worktreeBranch": before["worktreeBranch"],
        });
        if !self.edit_row(id, change)? {
            return Err(checkout_conflict("The thread changed meanwhile."));
        }
        self.publish_changed(&[id]);
        Ok(())
    }

    pub fn project_id(&self, thread_id: &str) -> Outcome<Value> {
        Ok(self.thread(thread_id)?["projectId"].clone())
    }

    fn edit_row(&self, thread_id: &str, change: Value) -> Outcome<bool> {
        let saved = self.op(
            "catalog_thread_edit",
            &json!({ "threadId": thread_id, "changes": [change], "now": now_iso() }),
        )?;
        Ok(saved == true)
    }

    fn op(&self, name: &str, input: &Value) -> Outcome<Value> {
        self.db.execute_op(name, input).map_err(|error| {
            if error.code == "thread_removal_in_progress" {
                removal_in_progress()
            } else {
                CommandError::database(error.message)
            }
        })
    }

    fn thread(&self, id: &str) -> Outcome<Value> {
        let thread = self.op("read_thread", &json!({ "id": id }))?;
        if thread.is_null() {
            return Err(thread_not_found());
        }
        Ok(thread)
    }

    fn project(&self, id: &Value) -> Outcome<Value> {
        let project = self.op("read_project", &json!({ "id": id }))?;
        if project.is_null() {
            return Err(CommandError::new(
                404,
                "project_not_found",
                "Project not found.",
            ));
        }
        Ok(project)
    }

    /// Asks the agent to stop. The row change stands even when that fails, so
    /// a stuck process cannot make a thread impossible to archive or delete.
    fn close_thread(&self, thread_id: &str) {
        if let Some(Err(error)) = (self.supervisor)("closeThread", json!({ "threadId": thread_id }))
        {
            eprintln!(
                "poracode-hostd: could not stop thread {thread_id}: {}",
                error.message
            );
        }
    }

    fn publish_changed<Id: serde::Serialize>(&self, thread_ids: &[Id]) {
        publish_threads_changed(self.events, thread_ids, false);
    }
}

/// `deleted` lets clients drop the rows without reading the catalog again.
pub(crate) fn publish_threads_changed<Id: serde::Serialize>(
    events: &EventBus,
    thread_ids: &[Id],
    deleted: bool,
) {
    let mut event = json!({ "type": "remote-threads-changed", "threadIds": thread_ids });
    if deleted {
        event["deleted"] = json!(true);
    }
    events.publish(event);
}

fn thread_not_found() -> CommandError {
    CommandError::new(404, "thread_not_found", "Thread not found.")
}

fn removal_in_progress() -> CommandError {
    CommandError::new(
        409,
        "thread_removal_in_progress",
        "Thread removal is in progress.",
    )
}

/// Runs a worktree lifecycle script through the native supervisor terminal.
pub(crate) fn run_worktree_script(
    native: Option<&crate::native_supervisor::NativeSupervisor>,
    location: &Value,
    script: &str,
) -> Result<(), String> {
    match native {
        Some(native) => native.terminal().run_script(location, script),
        None => Err("Supervisor is not available.".to_owned()),
    }
}

fn checkout_conflict(message: &str) -> CommandError {
    CommandError::new(409, "thread_checkout_conflict", message)
}

/// Mirrors `normalizeWorktreePathForComparison` in `src/shared/worktree.ts`.
pub(crate) fn worktree_key(path: &str, windows: bool) -> String {
    let path = path.replace('\\', "/");
    let path = path.trim_end_matches('/');
    if windows {
        path.to_lowercase()
    } else {
        path.to_owned()
    }
}
