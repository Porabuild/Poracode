//! Moving a thread into a folder with a checkout of several repositories.

use std::sync::Mutex;

use serde_json::{Value, json};

use super::NativeSupervisor;
use crate::command::{CommandError, Outcome, SupervisorCall};
use crate::repositories::worktree_set::{Made, Parent, WorktreeSet};
use crate::thread_commands::ThreadCommands;
use crate::thread_commands::moving::{MoveRequest, MoveSource, MoveTarget, NewHome};

pub(super) const MOVE_THREAD: &str = "moveThreadToRepositoryWorktree";

/// The fields of the procedure's result.
const RESULT_FIELDS: [&str; 5] = [
    "threadId",
    "worktreePath",
    "branch",
    "changesTransferred",
    "changesKeptIn",
];

struct SeveralRepositories<'a> {
    set: &'a WorktreeSet,
    args: &'a Value,
    with_changes: bool,
    set_up: Option<&'a SetUp<'a>>,
    operation: String,
    made: Mutex<Option<Made>>,
}

type SetUp<'a> = dyn Fn(&Value, &str) -> Result<(), String> + 'a;

impl SeveralRepositories<'_> {
    fn selections(&self, source: &MoveSource) -> Outcome<Value> {
        let project = source.thread["projectId"].as_str().unwrap_or_default();
        let requested = self
            .args
            .get("selections")
            .or_else(|| self.args.get("repositories"));
        self.set
            .choose(project, requested, Parent::None, self.with_changes)
    }

    fn with_made<T>(&self, run: impl FnOnce(&Made) -> T) -> Option<T> {
        let made = self.made.lock().unwrap_or_else(|p| p.into_inner());
        made.as_ref().map(run)
    }
}

impl MoveTarget for SeveralRepositories<'_> {
    fn check(&self, source: &MoveSource) -> Outcome<()> {
        let selections = self.selections(source)?;
        if !self.with_changes {
            return Ok(());
        }
        let project = source.thread["projectId"].as_str().unwrap_or_default();
        self.set
            .check_changes(project, &json!({ "selections": selections }))
    }

    fn make(&self, source: &MoveSource) -> Outcome<NewHome> {
        let project = source.thread["projectId"].as_str().unwrap_or_default();
        let made = self.set.make(
            project,
            &json!({
                "selections": self.selections(source)?,
                "operationKey": self.operation,
                "transferUncommitted": self.with_changes,
            }),
        )?;
        let text = |key: &str| made.result[key].as_str().unwrap_or_default().to_owned();
        let home = NewHome {
            path: text("worktreePath"),
            branch: text("branch"),
            changes_transferred: if self.with_changes && made.has_changes() {
                json!(true)
            } else {
                Value::Null
            },
        };
        *self.made.lock().unwrap_or_else(|p| p.into_inner()) = Some(made);
        Ok(home)
    }

    fn fails_clean(&self) -> bool {
        true
    }

    fn is_undoable(&self) -> bool {
        true
    }

    fn remains(&self) -> Option<String> {
        self.set.folder_of_operation(&self.operation)
    }

    fn take_back(&self) -> Option<Result<(), String>> {
        self.with_made(|made| self.set.take_back(made))
    }

    fn set_up(&self, source: &MoveSource, path: &str) -> Result<(), String> {
        self.set_up.map_or(Ok(()), |run| run(&source.project, path))
    }

    fn finish(&self) -> Vec<String> {
        self.with_made(|made| self.set.clear_sources(made))
            .unwrap_or_default()
    }
}

impl NativeSupervisor {
    /// `set_up` runs the setup scripts here, for a caller that has no terminal
    /// of its own. Its answer also tells what became of the agent.
    pub(crate) fn move_thread_to_repository_worktree(
        &self,
        args: &Value,
        set_up: bool,
    ) -> Outcome<Value> {
        let supervisor = |method: &str, payload: Value| {
            self.try_dispatch(method, &payload).map(|reply| {
                reply.map_err(|error| CommandError::new(500, "supervisor_error", error))
            })
        };
        self.move_thread_with(&supervisor, args, set_up)
    }

    pub(crate) fn move_thread_with(
        &self,
        supervisor: &SupervisorCall<'_>,
        args: &Value,
        set_up: bool,
    ) -> Outcome<Value> {
        let text = |key: &str| {
            args[key]
                .as_str()
                .filter(|text| !text.is_empty())
                .ok_or_else(|| {
                    CommandError::new(400, "invalid_request", format!("{key} is required."))
                })
        };
        let thread_id = text("threadId")?;
        let command = format!("move-thread:{thread_id}:{}", text("operationKey")?);
        let commands = ThreadCommands {
            db: &self.db,
            events: &self.events,
            supervisor,
            run_script: &|location, script| self.terminal.run_script(location, script),
        };
        let run_setups = |project: &Value, path: &str| self.start_repository_setups(project, path);
        let with_changes = args["withChanges"] == true;
        let target = SeveralRepositories {
            set: &self.worktree_set,
            args,
            with_changes,
            set_up: set_up.then_some(&run_setups),
            operation: format!("move:{}", uuid::Uuid::new_v4()),
            made: Mutex::new(None),
        };
        let mut moved = commands.move_to_new_worktree(
            &MoveRequest {
                thread_id,
                with_changes,
                command: &command,
                route: MOVE_THREAD,
                args,
            },
            &target,
        )?;
        self.watch_thread_folder(&moved);
        if !set_up && let Some(moved) = moved.as_object_mut() {
            moved.retain(|key, _| RESULT_FIELDS.contains(&key.as_str()));
        }
        Ok(moved)
    }

    fn watch_thread_folder(&self, moved: &Value) {
        let thread = self
            .db
            .execute_op("read_thread", &json!({ "id": moved["threadId"] }))
            .unwrap_or_default();
        if let Some(project) = thread["projectId"].as_str() {
            self.git_workspace.watch_repositories(project);
        }
    }

    /// Starts the saved setup script of every repository in a new thread
    /// folder, the project's own for the root. A script that cannot start does
    /// not stop the others.
    pub(crate) fn start_repository_setups(
        &self,
        project: &Value,
        path: &str,
    ) -> Result<(), String> {
        let failed: Vec<String> = self
            .worktree_set
            .setup_scripts(project, path)
            .map_err(|error| error.message)?
            .into_iter()
            .filter_map(|setup| {
                crate::http_v3::threads::start_setup_shell(
                    self,
                    project,
                    path,
                    &setup.folder,
                    &setup.script,
                )
                .err()
                .map(|error| format!("{}: {error}", setup.name))
            })
            .collect();
        if failed.is_empty() {
            Ok(())
        } else {
            Err(failed.join(" "))
        }
    }
}
