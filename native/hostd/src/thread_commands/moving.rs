//! Moving a thread from the main checkout to a new worktree: the agent stops,
//! the checkout is made, the thread is linked to it and the agent resumes there.

use super::*;
use crate::command_receipts::CommandReceipt;
use crate::db::HOME_PROJECT_ID;

/// A thread that can move, and its project.
pub(crate) struct MoveSource {
    pub(crate) thread: Value,
    pub(crate) project: Value,
}

/// The new checkout.
pub(crate) struct NewHome {
    pub(crate) path: String,
    pub(crate) branch: String,
    /// `null` when no changes were asked for.
    pub(crate) changes_transferred: Value,
}

/// How one kind of checkout is made.
pub(crate) trait MoveTarget {
    /// Refuses the move before anything happens.
    fn check(&self, source: &MoveSource) -> Outcome<()>;
    fn make(&self, source: &MoveSource) -> Outcome<NewHome>;
    /// Whether a failed [`Self::make`] left the source files as they were.
    fn fails_clean(&self) -> bool;
    /// Whether every step can be undone, so a failed move leaves the thread
    /// where it was.
    fn is_undoable(&self) -> bool {
        false
    }
    /// The folder a failed [`Self::make`] could not remove.
    fn remains(&self) -> Option<String> {
        None
    }
    /// Removes the new checkout after a later step failed. `None` if it has to
    /// stay because the changes are only there.
    fn take_back(&self) -> Option<Result<(), String>>;
    fn set_up(&self, source: &MoveSource, path: &str) -> Result<(), String>;
    /// Takes the moved changes out of their sources. Returns the repositories
    /// that kept theirs.
    fn finish(&self) -> Vec<String>;
}

pub(crate) struct MoveRequest<'a> {
    pub(crate) thread_id: &'a str,
    pub(crate) with_changes: bool,
    /// Names this attempt, so a repeated request gets its answer.
    pub(crate) command: &'a str,
    pub(crate) route: &'a str,
    pub(crate) args: &'a Value,
}

impl ThreadCommands<'_> {
    pub(crate) fn move_to_new_worktree(
        &self,
        request: &MoveRequest<'_>,
        target: &dyn MoveTarget,
    ) -> Outcome<Value> {
        let id = request.thread_id;
        let receipt = match CommandReceipt::claim(
            Some((self.db, request.command)),
            request.route,
            None,
            request.args,
        ) {
            Ok(receipt) => receipt,
            // An earlier attempt with this key: its stored answer.
            Err(response) => {
                let body: Value = serde_json::from_slice(&response.body)
                    .map_err(|error| CommandError::database(error.to_string()))?;
                let error = &body["error"];
                return match error["message"].as_str() {
                    Some(message) => Err(CommandError::new(
                        response.status,
                        error["code"].as_str().unwrap_or("move_failed"),
                        message,
                    )),
                    None => Ok(body),
                };
            }
        };
        // Refusals up to the close have no effect, so the key stays usable.
        let source = self
            .movable_thread(id)
            .and_then(|source| target.check(&source).map(|()| source))
            .inspect_err(|_| receipt.reset())?;
        self.stop_for_move(id).inspect_err(|error| {
            if error.code == EXIT_UNCONFIRMED {
                receipt.fail();
            }
        })?;
        let was_active = source.thread["status"] != "inactive";

        let home = match target.make(&source) {
            Ok(home) => home,
            Err(error) if target.is_undoable() => {
                let left = target.remains().map(|path| {
                    folder_left(&path, "Poracode removes it at the next start if it can.")
                });
                let left = left.into_iter().collect();
                return Err(self.moved_back(error, &source, was_active, left, &receipt));
            }
            Err(mut error) => {
                let clean = target.fails_clean();
                // After a transfer the files may be in the stash.
                let recovery = if clean && was_active && self.reopen(id).is_ok() {
                    "The thread was reopened in its source checkout."
                } else {
                    "Check the original thread and any stashed changes before reopening."
                };
                error.message = format!("{} {recovery}", error.message);
                return Err(error);
            }
        };
        let NewHome {
            path,
            branch,
            changes_transferred,
        } = home;
        let mut result = json!({ "threadId": id, "worktreePath": path, "branch": branch });
        if !changes_transferred.is_null() {
            result["changesTransferred"] = changes_transferred;
        }
        if let Err(error) = self.set_worktree(id, &path, Some(&branch)) {
            if let Some(taken) = target.take_back() {
                let mut left = Vec::new();
                if let Err(reason) = taken {
                    left.push(folder_left(&path, &reason));
                }
                return Err(self.moved_back(error, &source, was_active, left, &receipt));
            }
            result["outcome"] = json!("checkout_created");
            result["runtime"] = json!("not_reopened");
            result["note"] = json!(format!(
                "The checkout was created and kept. The thread assignment did not complete: {}",
                error.message
            ));
            receipt.complete(&result);
            return Ok(result);
        }
        if let Err(error) = target.set_up(&source, &path) {
            result["setupError"] = json!(error);
        }
        result["outcome"] = json!("moved");
        result["runtime"] = json!("not_reopened");
        if was_active {
            match self.reopen(id) {
                Ok(()) => result["runtime"] = json!("reopened"),
                Err(error) => {
                    if let Some(back) = self.return_thread(&source, &path, target) {
                        return Err(self.moved_back(error, &source, true, back, &receipt));
                    }
                    result["runtime"] = json!("reopen_unconfirmed");
                    result["note"] = json!(error.message);
                }
            }
        }
        let kept = target.finish();
        if !kept.is_empty() {
            result["changesKeptIn"] = json!(kept);
        }
        receipt.complete(&result);
        Ok(result)
    }

    fn movable_thread(&self, id: &str) -> Outcome<MoveSource> {
        let refused = |message: &str| CommandError::new(409, "thread_not_movable", message);
        let thread = self.op("read_thread", &json!({ "id": id }))?;
        if thread.is_null() {
            return Err(CommandError::new(
                404,
                "thread_not_found",
                format!("Thread not found: {id}. Call list_threads to see valid thread ids."),
            ));
        }
        if thread["archived"] == true
            || thread["worktreePath"]
                .as_str()
                .is_some_and(|path| !path.is_empty())
            || thread["projectId"] == HOME_PROJECT_ID
        {
            return Err(refused(
                "Choose a non-archived thread in a Git project's main checkout.",
            ));
        }
        if thread["status"] == "launching" {
            return Err(refused("Wait for the thread to finish starting."));
        }
        let project = self.project(&thread["projectId"])?;
        experiment_guard::refuse_candidates(self.db, [id])?;
        self.refuse_running_revert(&[id.to_owned()])?;
        Ok(MoveSource { thread, project })
    }

    fn stop_for_move(&self, id: &str) -> Outcome<()> {
        let request = json!({ "threadId": id });
        experiment_guard::check_procedure(self.db, "closeThreadConfirmed", &request)?;
        if self.supervise_typed("closeThreadConfirmed", request)?["confirmed"] == true {
            return Ok(());
        }
        Err(CommandError::new(
            409,
            EXIT_UNCONFIRMED,
            "The original runtime's exit could not be confirmed.",
        ))
    }

    fn reopen(&self, id: &str) -> Outcome<()> {
        let launch = crate::http_v3::threads::build_reopen_launch_payload(self.db, id, &json!({}))
            .map_err(|_| {
                CommandError::new(
                    409,
                    "thread_launch_failed",
                    format!("Cannot reopen thread {id}."),
                )
            })?;
        experiment_guard::check_procedure(self.db, "ensureThreadRunning", &launch)?;
        self.supervise_typed("ensureThreadRunning", launch)
            .map(drop)
    }

    /// After a failed restart: links the thread to the main checkout again and
    /// removes the new one. `None` if this kind of checkout stays, else what
    /// could not be undone.
    fn return_thread(
        &self,
        source: &MoveSource,
        path: &str,
        target: &dyn MoveTarget,
    ) -> Option<Vec<String>> {
        if !target.is_undoable() {
            return None;
        }
        let id = source.thread["id"].as_str().unwrap_or_default();
        if let Err(error) = self
            .stop_for_move(id)
            .and_then(|()| self.unset_worktree(&source.thread, path))
        {
            return Some(vec![format!(
                "The thread stays in the new folder {path}: {} The original files are unchanged.",
                error.message
            )]);
        }
        match target.take_back()? {
            Ok(()) => Some(Vec::new()),
            Err(reason) => Some(vec![folder_left(path, &reason)]),
        }
    }

    /// The error of a move that was taken back, with what is left of it.
    fn moved_back(
        &self,
        mut error: CommandError,
        source: &MoveSource,
        was_active: bool,
        mut left: Vec<String>,
        receipt: &CommandReceipt<'_>,
    ) -> CommandError {
        let undone = left.is_empty();
        let id = source.thread["id"].as_str().unwrap_or_default();
        let moved = self
            .thread(id)
            .is_ok_and(|now| now["worktreePath"] != source.thread["worktreePath"]);
        if undone {
            left.push("The thread and all files are as they were.".to_owned());
        }
        if was_active
            && !moved
            && let Err(reopen) = self.reopen(id)
        {
            left.push(format!("The agent did not start again: {}", reopen.message));
        }
        if undone {
            receipt.reset();
        }
        error.message = format!(
            "The thread was not moved: {}. {}",
            error.message.trim_end().trim_end_matches('.'),
            left.join(" ")
        );
        error
    }
}

const EXIT_UNCONFIRMED: &str = "thread_exit_unconfirmed";

fn folder_left(path: &str, reason: &str) -> String {
    format!("The original files are unchanged, but the new folder {path} remains: {reason}")
}
