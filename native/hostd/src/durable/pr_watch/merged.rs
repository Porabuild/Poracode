//! What the host does once a watched pull request has merged: update the base
//! checkout and, if the user wants, mark the pull request's threads done.

use crate::command::{CommandError, Outcome};
use crate::thread_commands::ThreadCommands;

use super::*;

impl DurableServices {
    pub(super) fn on_pr_merged(&self, watch: &Value, base_branch: &str) {
        self.finish_merged_pr(watch, base_branch, |thread| {
            thread["prNumber"] == watch["prNumber"]
                || (watch["worktreePath"].is_string()
                    && thread["worktreePath"] == watch["worktreePath"])
        });
    }

    /// `of_pr` picks the pull request's threads among its project's.
    pub(in crate::durable) fn finish_merged_pr(
        &self,
        watch: &Value,
        base_branch: &str,
        of_pr: impl Fn(&Value) -> bool,
    ) {
        self.update_merged_base(watch, base_branch);
        if self.host_setting("autoMarkDoneOnPrMerge") == false {
            return;
        }
        let threads = match self.db.execute_op("read_threads", &json!({})) {
            Ok(threads) => threads,
            Err(error) => {
                eprintln!(
                    "poracode-hostd: could not read threads after a merge: {}",
                    error.message
                );
                return;
            }
        };
        for thread in threads.as_array().into_iter().flatten() {
            if thread["projectId"] == watch["projectId"]
                && of_pr(thread)
                && let Some(thread_id) = thread["id"].as_str()
            {
                self.finish_merged_thread(thread_id, false);
            }
        }
    }

    /// Mark one thread done, or remember to once its turn ends.
    pub(super) fn finish_merged_thread(&self, thread_id: &str, turn_ended: bool) {
        lock_unpoisoned(&self.pr_watch_state)
            .finishing
            .remove(thread_id);
        if self.host_setting("autoMarkDoneOnPrMerge") == false {
            return;
        }
        let thread = match self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
        {
            Ok(thread) => thread,
            Err(error) => {
                eprintln!(
                    "poracode-hostd: could not read a merged thread: {}",
                    error.message
                );
                return;
            }
        };
        if thread.is_null() || thread["done"] == true || thread["archived"] == true {
            return;
        }
        if !turn_ended && thread["status"].as_str().is_some_and(is_turn_active) {
            lock_unpoisoned(&self.pr_watch_state)
                .finishing
                .insert(thread_id.to_owned());
            return;
        }
        let supervisor = |method: &str, payload: Value| -> Option<Outcome<Value>> {
            Some(
                self.source_call(method, payload)
                    .map_err(|message| CommandError::new(502, "supervisor_error", &message)),
            )
        };
        let commands = ThreadCommands {
            db: &self.db,
            events: &self.events,
            supervisor: &supervisor,
            run_script: &|_, _| Ok(()),
        };
        // Refuses experiment candidates.
        if let Err(error) = commands.edit(thread_id, json!({ "kind": "set-done", "done": true })) {
            eprintln!(
                "poracode-hostd: could not mark a merged thread done: {}",
                error.message
            );
        }
    }

    /// Fast-forward the base branch when the project checkout sits cleanly on it.
    fn update_merged_base(&self, watch: &Value, base_branch: &str) {
        if base_branch.is_empty()
            || !lock_unpoisoned(&self.pr_watch_state)
                .synced_bases
                .insert(watch_key(watch))
        {
            return;
        }
        if let Err(error) = self.pull_base(watch, base_branch) {
            eprintln!("poracode-hostd: post-merge pull skipped: {error}");
        }
    }

    fn pull_base(&self, watch: &Value, base_branch: &str) -> Result<(), String> {
        let project = self
            .db
            .execute_op("read_project", &json!({ "id": watch["projectId"] }))
            .map_err(|error| error.message)?;
        if project.is_null() {
            return Ok(());
        }
        let location = &project["location"];
        let status = self.source_call(
            "getGitStatus",
            json!({ "projectLocation": location, "detail": "summary" }),
        )?;
        let empty = |key: &str| status[key].as_array().is_some_and(Vec::is_empty);
        let clean = status["branch"] == base_branch
            && status["hasRemote"] == true
            && status["ahead"] == 0
            && empty("staged")
            && empty("unstaged")
            && status["mergeInProgress"] != true;
        let remote = status["tracking"]
            .as_str()
            .and_then(|tracking| tracking.split_once('/'))
            .map(|(remote, _)| remote)
            .filter(|remote| !remote.is_empty());
        if let (true, Some(remote)) = (clean, remote) {
            self.source_call(
                "gitPull",
                json!({ "projectLocation": location, "remote": remote }),
            )?;
        }
        Ok(())
    }
}
