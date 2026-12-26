//! Forking, deleting, moving and importing threads.

use serde_json::{Value, json};

use super::host::{arg, object, refuse_self, text};
use super::*;
use crate::command::{CommandError, Outcome};
use crate::db::{ForkThreadError, HOME_PROJECT_ID};
use crate::repositories::worktree_set::ConfirmedWork;
use crate::thread_commands::moving::{MoveRequest, MoveSource, MoveTarget, NewHome};
use crate::thread_commands::worktree_key;

const TITLE_MAX: u64 = 200;

impl AppControlsMcpServer {
    pub(super) fn thread_lifecycle_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        let run: fn(&Self, &Value, &McpThreadIdentity) -> Result<Value, String> = match name {
            "fork_thread" => Self::fork_thread,
            "delete_thread" => Self::delete_thread,
            "delete_worktree_group" => Self::delete_worktree_group,
            "move_thread_to_worktree" => Self::move_thread_to_worktree,
            "list_importable_sessions" => Self::list_importable_sessions,
            "import_session" => Self::import_session,
            _ => return None,
        };
        Some(run(self, args, identity))
    }

    fn fork_thread(&self, args: &Value, _: &McpThreadIdentity) -> Result<Value, String> {
        let source = arg(args, "sourceThreadId");
        self.require_thread(source)?;
        let title = arg(args, "title").trim();
        if title.is_empty() {
            return Err("title cannot be blank.".to_owned());
        }
        let id = uuid::Uuid::new_v4().to_string();
        self.db
            .fork_thread(
                &id,
                source,
                title,
                args["throughItemId"].as_str(),
                newest_sort_order(),
                &self.events,
            )
            .map_err(|error| match error {
                ForkThreadError::AlreadyExists => {
                    "A thread with this id already exists.".to_owned()
                }
                ForkThreadError::SourceNotFound => "Source thread not found.".to_owned(),
                ForkThreadError::ItemNotFound => {
                    "Target fork item was not found in source thread.".to_owned()
                }
                ForkThreadError::Invalid(message) | ForkThreadError::Db(message) => message,
            })?;
        self.publish_threads_changed(&[&id]);
        Ok(json!({ "threadId": id, "title": title, "sourceThreadId": source }))
    }

    fn delete_thread(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let id = arg(args, "threadId");
        refuse_self(identity, id, "delete")?;
        let confirmed = ConfirmedWork::read(args).map_err(|error| error.message)?;
        let thread = self.require_thread(id)?;
        // Like the sidebar, a worktree goes with its last thread.
        let owned = match thread["worktreePath"].as_str().filter(|p| !p.is_empty()) {
            Some(path) if args["removeOwnedWorktree"] != false => {
                let project = self.require_project(arg(&thread, "projectId"))?;
                let windows = project["location"]["kind"] == "windows";
                let key = worktree_key(path, windows);
                let shared = self
                    .read_op("read_threads", json!({}))?
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|other| {
                        other["id"] != id
                            && other["projectId"] == thread["projectId"]
                            && other["worktreePath"]
                                .as_str()
                                .is_some_and(|p| worktree_key(p, windows) == key)
                    });
                (!shared).then_some(path)
            }
            _ => None,
        };
        let removed = self.with_thread_commands(|commands| {
            if let Some(path) = owned {
                match commands.delete_worktree_group(
                    arg(&thread, "projectId"),
                    path,
                    &[id.to_owned()],
                    &confirmed,
                ) {
                    Ok(()) => return Ok(true),
                    Err(error) if error.code == "thread_stop_unconfirmed" => {}
                    Err(error) => return Err(error),
                }
            }
            commands.delete(id)?;
            Ok(false)
        })?;
        Ok(json!({ "threadId": id, "deleted": true, "removedOwnedWorktree": removed }))
    }

    fn delete_worktree_group(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let ids: Vec<String> = args["threadIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        for id in &ids {
            refuse_self(identity, id, "delete")?;
        }
        let confirmed = ConfirmedWork::read(args).map_err(|error| error.message)?;
        let project = arg(args, "projectId");
        let path = arg(args, "worktreePath");
        self.with_thread_commands(|commands| {
            commands.delete_worktree_group(project, path, &ids, &confirmed)
        })?;
        Ok(json!({
            "projectId": project,
            "worktreePath": path,
            "threadIds": ids,
            "deleted": true,
        }))
    }

    fn move_thread_to_worktree(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let id = arg(args, "threadId");
        refuse_self(identity, id, "move")?;
        let thread = self.require_thread(id)?;
        let project_id = arg(&thread, "projectId");
        if project_id != HOME_PROJECT_ID && self.has_several_repositories(project_id)? {
            let native = self
                .native_supervisor
                .as_ref()
                .and_then(Weak::upgrade)
                .ok_or("Supervisor is not available.")?;
            return native
                .move_thread_to_repository_worktree(args, true)
                .map_err(|error| error.message);
        }
        if args.get("repositories").is_some() {
            return Err("This project has one repository. Leave out repositories.".to_owned());
        }
        let command = format!("app-controls:move-thread:{}", arg(args, "operationKey"));
        let request = MoveRequest {
            thread_id: id,
            with_changes: args["withChanges"] == true,
            command: &command,
            route: "app-controls:move_thread_to_worktree",
            args,
        };
        let target = OneRepository {
            server: self,
            with_changes: request.with_changes,
        };
        self.with_thread_commands(|commands| commands.move_to_new_worktree(&request, &target))
    }

    fn list_importable_sessions(
        &self,
        args: &Value,
        _: &McpThreadIdentity,
    ) -> Result<Value, String> {
        self.call_supervisor("listImportableSessions", args.clone())
    }

    fn import_session(&self, args: &Value, _: &McpThreadIdentity) -> Result<Value, String> {
        let id = uuid::Uuid::new_v4().to_string();
        let mut request = args.clone();
        request["threadId"] = json!(id);
        let check = self.read_op("inspect_session_import", request.clone())?;
        if let Some(existing) = check["existing"]["id"].as_str()
            && check["existing"]["pending"] != true
        {
            return Ok(json!({ "threadId": existing, "alreadyImported": true }));
        }
        let supervisor = self.native_supervisor.as_ref().and_then(Weak::upgrade);
        crate::http_v3::threads::import_session(&self.db, supervisor.as_deref(), &request)
            .map_err(|response| {
                serde_json::from_slice::<Value>(&response.body)
                    .ok()
                    .and_then(|body| body["error"]["message"].as_str().map(str::to_owned))
                    .unwrap_or_else(|| "The session could not be imported.".to_owned())
            })?;
        self.publish_threads_changed(&[&id]);
        Ok(json!({ "threadId": id, "alreadyImported": false }))
    }
}

/// A worktree of the project's own repository.
struct OneRepository<'a> {
    server: &'a AppControlsMcpServer,
    with_changes: bool,
}

impl MoveTarget for OneRepository<'_> {
    fn check(&self, source: &MoveSource) -> Outcome<()> {
        let status = self
            .server
            .call_supervisor(
                "getGitStatus",
                json!({ "projectLocation": source.project["location"] }),
            )
            .map_err(move_failed)?;
        if status["isRepo"] == true {
            return Ok(());
        }
        Err(move_failed(
            "The thread's project is outside a Git repository.".to_owned(),
        ))
    }

    fn make(&self, source: &MoveSource) -> Outcome<NewHome> {
        let branch = generate_worktree_branch();
        let settings = self
            .server
            .settings
            .read_redacted()
            .map_err(|error| move_failed(error.to_string()))?;
        let added = self
            .server
            .add_worktree(
                &source.project,
                &settings,
                json!({
                    "branch": branch,
                    "createBranch": true,
                    "transferUncommitted": self.with_changes,
                    "keepChangesInSource": false,
                }),
            )
            .and_then(|added| {
                let path = added["path"].as_str().ok_or("Git reported no folder.")?;
                Ok((path.to_owned(), added["changesTransferred"].clone()))
            });
        match added {
            Ok((path, changes_transferred)) => Ok(NewHome {
                path,
                branch,
                changes_transferred,
            }),
            Err(cause) => Err(move_failed(format!(
                "Could not confirm creation of worktree for branch {branch}: {cause}"
            ))),
        }
    }

    fn fails_clean(&self) -> bool {
        !self.with_changes
    }

    fn take_back(&self) -> Option<Result<(), String>> {
        None
    }

    fn set_up(&self, source: &MoveSource, path: &str) -> Result<(), String> {
        self.server.run_worktree_setup(&source.project, Some(path))
    }

    fn finish(&self) -> Vec<String> {
        Vec::new()
    }
}

fn move_failed(message: String) -> CommandError {
    CommandError::new(409, "thread_move_failed", message)
}

/// New rows sort to the top, as the other launchers do it.
pub(super) fn newest_sort_order() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| -i64::try_from(d.as_millis()).unwrap_or(0))
}

/// Mirrors `confirmedRepositoryWorkSchema` in `src/shared/contracts/repositories.ts`.
pub(super) fn confirmed_work_schema() -> Value {
    let count = json!({ "type": "integer", "minimum": 0 });
    json!({
        "type": "array",
        "maxItems": 500,
        "description": "Only for a folder with several repositories. A removal that would lose work is refused and names each repository with its counts. After the user agreed to lose exactly that work, repeat the call with those counts, one entry per repository. The removal is refused again if there is more by then. repositoryId is the id from list_repositories; the project's own repository and loose files of the folder have an empty id.",
        "items": object(
            &["repositoryId", "uncommitted", "unpushed"],
            json!({
                "repositoryId": { "type": "string", "maxLength": 4096 },
                "uncommitted": count,
                "unpushed": count,
            }),
        ),
    })
}

/// Mirrors `launchRepositoriesSchema` in `src/shared/contracts/repositories.ts`.
pub(in crate::app_controls) fn repositories_schema() -> Value {
    json!({
        "type": "array",
        "minItems": 1,
        "description": "Only for a project with several repositories: the ones to check out, by their id from list_repositories. The project's own repository is always included.",
        "items": object(
            &["repositoryId"],
            json!({
                "repositoryId": { "type": "string", "maxLength": 4096 },
                "baseBranch": { "type": "string", "minLength": 1, "maxLength": 1024 },
            }),
        ),
    })
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let write =
        |name, description, schema| tool(name, "threads", description, false, false, schema);
    vec![
        write(
            "fork_thread",
            "Fork an inactive or settled Chat thread into a new independent conversation in the same checkout. Use throughItemId to copy through a completed turn anchor from read_thread; omit it to fork at the latest completed turn. The fork starts inactive and keeps its transcript.",
            object(
                &["sourceThreadId", "title"],
                json!({
                    "sourceThreadId": text(),
                    "title": { "type": "string", "minLength": 1, "maxLength": TITLE_MAX },
                    "throughItemId": text(),
                }),
            ),
        ),
        write(
            "delete_thread",
            "Delete a thread and its saved transcript. Like the sidebar action, it also removes a linked worktree only when this is its last thread. Pass removeOwnedWorktree:false to keep the checkout. Requires explicit user authorization. You cannot delete the calling thread.",
            object(
                &["threadId"],
                json!({
                    "threadId": text(),
                    "removeOwnedWorktree": { "type": "boolean", "default": true },
                    "confirmedRepositoryWork": confirmed_work_schema(),
                }),
            ),
        ),
        write(
            "delete_worktree_group",
            "Remove a registered worktree and delete every linked thread and transcript using the Worktree group's Delete action. Cleanup scripts run and the host applies the same branch cleanup policy as the app. Use list_threads with projectId and include every thread on the worktree, including archived threads. The host refuses if membership has changed. Requires explicit user authorization for the exact checkout and threads. The calling thread cannot be in the group.",
            object(
                &["projectId", "worktreePath", "threadIds"],
                json!({
                    "projectId": text(),
                    "worktreePath": text(),
                    "threadIds": { "type": "array", "items": text(), "minItems": 1 },
                    "confirmedRepositoryWork": confirmed_work_schema(),
                }),
            ),
        ),
        write(
            "move_thread_to_worktree",
            "Move a saved thread in a Git project's main checkout to a new worktree and branch. Set withChanges:true to move uncommitted changes out of the source checkout. The default creates a clean checkout. The host confirms runtime retirement and tries to reopen a previously active thread in the new worktree. In a project with several repositories, repositories names the ones to check out (omitted: the project's last choice) and a failed move is taken back completely. Requires user authorization, including approval to move uncommitted changes. Pass a unique operationKey for this move and reuse it to check the outcome after a lost response.",
            object(
                &["threadId", "operationKey"],
                json!({
                    "threadId": text(),
                    "withChanges": { "type": "boolean" },
                    "repositories": repositories_schema(),
                    "operationKey": { "type": "string", "minLength": 8, "maxLength": 128 },
                }),
            ),
        ),
        tool(
            "list_importable_sessions",
            "threads",
            "List saved CLI conversations on the owning host using the app's Import Sessions filters. Filter by agentKind, original folder cwd, or query over titles, previews, and folders. The host returns bounded results, filter choices, and a truncated flag. Use an exact returned path and providerSessionId for import_session.",
            true,
            false,
            object(
                &[],
                json!({ "agentKind": text(), "cwd": text(), "query": text() }),
            ),
        ),
        write(
            "import_session",
            "Import a selected CLI conversation as an inactive, resumable Chat thread. Confirm the conversation and destination with the user. From list_importable_sessions pass its agentKind, providerSessionId and path. Supply a title, a supported model for that provider, and the registered projectId to hold the thread. An already saved conversation returns its existing thread ID.",
            object(
                &[
                    "projectId",
                    "agentKind",
                    "model",
                    "title",
                    "path",
                    "providerSessionId",
                ],
                json!({
                    "projectId": text(),
                    "agentKind": text(),
                    "model": text(),
                    "title": text(),
                    "path": text(),
                    "providerSessionId": text(),
                }),
            ),
        ),
    ]
}

#[cfg(test)]
mod tests;
