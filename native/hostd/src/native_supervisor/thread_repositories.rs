//! Adding repositories to the folder of a running thread.

use std::time::Duration;

use serde_json::{Value, json};

use super::NativeSupervisor;
use super::sessions::host_requests::Decision;
use crate::command::{CommandError, Outcome};
use crate::repositories::briefing::{RULES, added_note};
use crate::thread_commands::worktree_key;

/// Below the time an agent waits for a tool, so that it gets an answer.
const APPROVAL_WAIT: Duration = Duration::from_secs(25 * 60);

impl NativeSupervisor {
    /// `requester` is the thread whose agent asked. The other agents in the
    /// folder are told with their next prompt.
    pub(super) fn add_worktree_repositories(
        &self,
        payload: &Value,
        requester: Option<&str>,
    ) -> Outcome<Value> {
        let listed = self
            .worktree_set
            .run("addWorktreeRepositories", payload)
            .unwrap_or_else(|| Err(CommandError::new(500, "internal", "Unknown method.")))?;
        let project = payload["projectId"].as_str().unwrap_or_default();
        self.git_workspace.watch_repositories(project);
        let wanted: Vec<&Value> = payload["selections"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|entry| &entry["repositoryId"])
            .collect();
        let added: Vec<(String, String, String)> = listed
            .as_array()
            .into_iter()
            .flatten()
            .filter(|entry| wanted.contains(&&entry["repositoryId"]))
            .map(|entry| {
                let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
                (
                    text(&entry["name"]),
                    folder_of(entry),
                    text(&entry["branch"]),
                )
            })
            .collect();
        if !added.is_empty() {
            let mut threads = self.threads_in(project, payload["worktreePath"].as_str());
            threads.retain(|id| Some(id.as_str()) != requester);
            self.sessions_service
                .note_for_next_turn(&threads, &added_note(&added));
        }
        Ok(listed)
    }

    fn threads_in(&self, project: &str, folder: Option<&str>) -> Vec<String> {
        let rows = self
            .db
            .execute_op("read_worktree_threads", &json!({ "projectId": project }))
            .unwrap_or_default();
        rows.as_array()
            .into_iter()
            .flatten()
            .filter(|row| {
                let key = |path: &str| worktree_key(path, row["isWindows"] == true);
                row["worktreePath"].as_str().map(key) == folder.map(key)
            })
            .filter_map(|row| row["id"].as_str().map(str::to_owned))
            .collect()
    }

    /// An agent's request for one more repository of its project. The user
    /// decides, unless the thread already has full access.
    pub(crate) fn add_repository_for_agent(
        &self,
        thread: &Value,
        repository_id: &str,
        base_branch: Option<&str>,
        reason: &str,
    ) -> Result<Value, String> {
        let said = |error: CommandError| error.message;
        let text = |key: &str| thread[key].as_str().unwrap_or_default();
        let (thread_id, project_id, folder) = (text("id"), text("projectId"), text("worktreePath"));
        if folder.is_empty() {
            return Err("This thread works in the main checkout, which holds the project's repositories already. Call list_repositories for their folders.".to_owned());
        }
        let view = self.repositories.list(project_id, false).map_err(said)?;
        let known = view
            .repositories
            .iter()
            .find(|entry| entry.id == repository_id && !entry.hidden)
            .ok_or_else(|| {
                let ids: Vec<&str> = view
                    .repositories
                    .iter()
                    .filter(|entry| !entry.hidden && !entry.id.is_empty())
                    .map(|entry| entry.id.as_str())
                    .take(50)
                    .collect();
                format!(
                    "{repository_id:?} is not a repository of this project. Known ids: {}. Only the user can add a new one to the project.",
                    ids.join(", ")
                )
            })?;
        let present = self
            .worktree_set
            .list(project_id, folder)
            .map_err(said)?
            .as_array()
            .and_then(|list| list.iter().find(|e| e["repositoryId"] == repository_id))
            .cloned();
        if let Some(entry) = present {
            return Ok(answer(&entry, "already_in_thread"));
        }
        // Everything that can be refused without the user is refused first.
        let selection = self
            .worktree_set
            .choose_one(project_id, repository_id, base_branch)
            .map_err(said)?;

        let full = self
            .sessions_service
            .has_full_access(thread_id)
            .ok_or("Poracode cannot ask the user in this thread. Tell the user to add the repository to the thread in Poracode.")?;
        if !full {
            let summary = format!("Add {} to this thread: {reason}", known.name);
            let details = json!({
                "kind": "add_repository",
                "repositoryId": known.id,
                "name": known.name,
                "reason": reason,
            });
            match self
                .sessions_service
                .ask_user(thread_id, &summary, details, APPROVAL_WAIT)
            {
                Decision::Allowed => {}
                Decision::Denied => {
                    return Err(format!(
                        "The user did not allow {}. Continue without it.",
                        known.name
                    ));
                }
                Decision::Unanswered => {
                    return Err(format!(
                        "The user did not answer, so {} was not added. Continue without it.",
                        known.name
                    ));
                }
            }
        }
        let listed = self
            .add_worktree_repositories(
                &json!({
                    "projectId": project_id,
                    "worktreePath": folder,
                    "selections": [selection],
                    "operationKey": format!("agent:{}", uuid::Uuid::new_v4()),
                }),
                Some(thread_id),
            )
            .map_err(said)?;
        if full {
            self.sessions_service.show_notice(
                thread_id,
                &format!("Added {} to this thread: {reason}", known.name),
            );
        }
        let entry = listed
            .as_array()
            .and_then(|list| list.iter().find(|e| e["repositoryId"] == repository_id))
            .cloned()
            .unwrap_or_default();
        let mut result = answer(&entry, "added");
        if let Err(error) = self.set_up_repository(thread, &folder_of(&entry)) {
            result["setupError"] = json!(error);
        }
        Ok(result)
    }

    /// Runs the saved setup script of one repository of the thread.
    fn set_up_repository(&self, thread: &Value, checkout: &str) -> Result<(), String> {
        let project = self
            .db
            .execute_op("read_project", &json!({ "id": thread["projectId"] }))
            .map_err(|error| error.message)?;
        let folder = thread["worktreePath"].as_str().unwrap_or_default();
        let setups = self
            .worktree_set
            .setup_scripts(&project, folder)
            .map_err(|error| error.message)?;
        match setups.into_iter().find(|setup| setup.folder == checkout) {
            Some(setup) => crate::http_v3::threads::start_setup_shell(
                self,
                &project,
                folder,
                &setup.folder,
                &setup.script,
            ),
            None => Ok(()),
        }
    }
}

fn folder_of(entry: &Value) -> String {
    entry["location"]["linuxPath"]
        .as_str()
        .or_else(|| entry["location"]["path"].as_str())
        .unwrap_or_default()
        .to_owned()
}

fn answer(entry: &Value, outcome: &str) -> Value {
    json!({
        "outcome": outcome,
        "repositoryId": entry["repositoryId"],
        "name": entry["name"],
        "folder": folder_of(entry),
        "branch": entry["branch"],
        "note": RULES,
    })
}
