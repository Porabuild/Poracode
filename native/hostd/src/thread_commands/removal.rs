//! Archiving and deleting threads together with the worktrees they own.

use super::*;

const REMOVAL_ATTEMPTS: usize = 3;
/// How long a removal waits for the source host to name a branch's pull request.
const PR_LOOKUP_MS: u64 = 10_000;

pub struct RemoveThreads<'i> {
    pub thread_ids: &'i [String],
    pub archive: bool,
    /// Also removes a worktree when every thread in it is being deleted.
    pub worktrees: bool,
}

struct Worktree {
    path: String,
    branch: Option<String>,
}

impl ThreadCommands<'_> {
    pub fn delete(&self, thread_id: &str) -> Outcome<()> {
        experiment_guard::refuse_candidates(self.db, [thread_id])?;
        let ids = [thread_id.to_owned()];
        self.while_removing(&ids, || {
            self.delete_row(thread_id)?;
            self.publish_deleted(&ids);
            self.close_thread(thread_id);
            Ok(())
        })
    }

    pub fn remove_threads(&self, request: &RemoveThreads<'_>) -> Outcome<()> {
        let ids = request.thread_ids;
        let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
        if wanted.len() != ids.len() {
            return Err(CommandError::new(
                400,
                "invalid_request",
                "Bulk thread removal contains duplicate thread ids.",
            ));
        }
        experiment_guard::refuse_candidates(self.db, wanted.iter().copied())?;
        if request.archive {
            let archived = self.op(
                "catalog_archive_threads",
                &json!({ "threadIds": ids, "now": now_iso() }),
            )?;
            let archived: Vec<&str> = archived
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            self.publish_changed(&archived);
            for id in archived {
                self.close_thread(id);
            }
            return Ok(());
        }

        self.while_removing(ids, || self.delete_threads(ids, &wanted, request.worktrees))
    }

    fn delete_threads(
        &self,
        ids: &[String],
        wanted: &HashSet<&str>,
        worktrees: bool,
    ) -> Outcome<()> {
        self.refuse_running_revert(ids)?;
        let owned = if worktrees {
            self.owned_worktrees(wanted)?
        } else {
            Vec::new()
        };
        if !owned.is_empty() {
            // Removing files can take minutes. Clients hide the threads now.
            self.publish_changed(ids);
        }
        let mut closing = Vec::new();
        let mut kept: HashSet<String> = HashSet::new();
        let mut deleted: Vec<String> = Vec::new();
        let mut failure = None;
        for (project_id, path, linked) in owned {
            match self.remove_worktree_group(&project_id, &path, &linked) {
                Ok(()) => deleted.extend(linked),
                Err(error) => {
                    failure.get_or_insert(error);
                    kept.extend(linked);
                }
            }
        }
        for id in ids {
            if kept.contains(id) || deleted.contains(id) {
                continue;
            }
            if let Err(error) = self.delete_row(id) {
                failure.get_or_insert(error);
                continue;
            }
            closing.push(id);
            deleted.push(id.clone());
        }
        if !deleted.is_empty() {
            self.publish_deleted(&deleted);
        }
        for id in closing {
            self.close_thread(id);
        }
        failure.map_or(Ok(()), Err)
    }

    /// Deletes one worktree and all of its threads. `thread_ids` is what the
    /// user approved; a thread added since then stops the command.
    pub fn delete_worktree_group(
        &self,
        project_id: &str,
        path: &str,
        thread_ids: &[String],
    ) -> Outcome<()> {
        experiment_guard::refuse_candidates(self.db, thread_ids.iter().map(String::as_str))?;
        self.while_removing(thread_ids, || {
            self.project(&json!(project_id))?;
            self.require_linked_threads(project_id, &[path.to_owned()], thread_ids)?;
            self.refuse_running_revert(thread_ids)?;
            // Removing files can take minutes. Clients hide the threads now.
            self.publish_changed(thread_ids);
            self.remove_worktree_group(project_id, path, thread_ids)?;
            self.publish_deleted(thread_ids);
            Ok(())
        })
    }

    /// Runs a removal while holding the claim on its threads, so a stopped
    /// thread cannot start again and a second removal is refused. Clients read
    /// the claimed threads as archived. When the removal fails, the claim ends
    /// before the event, so they then read the restored rows.
    fn while_removing(
        &self,
        thread_ids: &[String],
        remove: impl FnOnce() -> Outcome<()>,
    ) -> Outcome<()> {
        let removals = self.db.removals();
        let removing = removals
            .remove_threads(thread_ids)
            .ok_or_else(removal_in_progress)?;
        let result = remove();
        drop(removing);
        if result.is_err() {
            self.publish_changed(thread_ids);
        }
        result
    }

    /// The caller holds the removal claim on `thread_ids`.
    fn remove_worktree_group(
        &self,
        project_id: &str,
        path: &str,
        thread_ids: &[String],
    ) -> Outcome<()> {
        for id in thread_ids {
            self.stop_thread(id)?;
        }
        self.remove_worktree(project_id, path, thread_ids)?;
        for id in thread_ids {
            self.delete_row(id)?;
        }
        Ok(())
    }

    /// Removes the thread's worktree when it is the last linked thread on that
    /// checkout. Caller holds the removal claim on `thread_id` and has stopped
    /// its runtime.
    pub(crate) fn remove_owned_worktree(&self, thread_id: &str) -> Outcome<()> {
        let row = self.op("read_thread", &json!({ "id": thread_id }))?;
        let (Some(project_id), Some(path)) = (
            row["projectId"].as_str().map(str::to_owned),
            row["worktreePath"]
                .as_str()
                .filter(|path| !path.is_empty())
                .map(str::to_owned),
        ) else {
            return Ok(());
        };
        let linked = self.linked_threads(&project_id, std::slice::from_ref(&path))?;
        let is_sole_owner = linked.len() == 1 && linked[0]["id"].as_str() == Some(thread_id);
        if !is_sole_owner {
            return Ok(());
        }
        let ids = [thread_id.to_owned()];
        self.refuse_running_revert(&ids)?;
        match self.remove_worktree(&project_id, &path, &ids) {
            Ok(()) => Ok(()),
            // A sibling attached concurrently or the project row is already gone.
            Err(error) if error.code == "worktree_threads_changed" || error.status == 404 => Ok(()),
            Err(error) => Err(error),
        }
    }

    /// Whether deleting `branch` could lose commits its pull request still
    /// needs. The source host is asked now; no answer counts as yes.
    fn may_need_commits(&self, project: &Value, branch: &str) -> bool {
        let mut request = json!({
            "projectLocation": project["location"],
            "branch": branch,
            "withinMs": PR_LOOKUP_MS,
        });
        if !project["ghAccount"].is_null() {
            request["ghAccount"] = project["ghAccount"].clone();
        }
        match self.supervise("forgeGetPrForBranch", request) {
            Ok(pr) => !pr.is_null() && pr["state"] != "merged",
            Err(error) => {
                eprintln!("poracode-hostd: pull request of {branch} is unknown: {error}");
                true
            }
        }
    }

    /// Runs the cleanup script, removes the worktree, then deletes its branch.
    /// Everything is checked again before each step, because the script can
    /// take a while and another client can use the worktree meanwhile.
    fn remove_worktree(&self, project_id: &str, path: &str, thread_ids: &[String]) -> Outcome<()> {
        // A host without a supervisor has no checkouts of its own.
        if (self.supervisor)("getThreadFollowUpQueue", json!({ "threadId": "" })).is_none() {
            return Ok(());
        }
        let project = self.project(&json!(project_id))?;
        let location = &project["location"];
        let saved_branch = self
            .linked_threads(project_id, &[path.to_owned()])?
            .iter()
            .find_map(|thread| thread["worktreeBranch"].as_str().map(str::to_owned));
        let mut paths = vec![path.to_owned()];
        let mut found = self.find_worktree(location, path, saved_branch.as_deref())?;
        self.check_removal(&project, &mut paths, found.as_ref(), thread_ids)?;

        let script = project["scripts"]["cleanupScript"]
            .as_str()
            .filter(|script| !script.trim().is_empty());
        if let (Some(script), Some(worktree)) = (script, &found) {
            let target = crate::worktree_location::thread_location(
                location,
                &json!({ "worktreePath": worktree.path }),
            );
            if let Err(error) = (self.run_script)(&target, script) {
                eprintln!(
                    "poracode-hostd: cleanup script failed in {}: {error}",
                    worktree.path
                );
            }
        }

        let mut branch = None;
        for attempt in 0..REMOVAL_ATTEMPTS {
            if let Some(worktree) = found.take_if(|_| script.is_some() || attempt > 0) {
                found = self.find_worktree(location, &worktree.path, worktree.branch.as_deref())?;
            }
            self.check_removal(&project, &mut paths, found.as_ref(), thread_ids)?;
            // Already gone. Never target a worktree that appears there later.
            let Some(worktree) = &found else { break };
            let mut request = json!({
                "projectLocation": location,
                "path": worktree.path,
                "force": true,
                "deleteBranch": false,
            });
            if let Some(expected) = &worktree.branch {
                request["expectedBranch"] = json!(expected);
            }
            match self.supervise("gitRemoveWorktree", request) {
                Ok(_) => {
                    branch = worktree.branch.clone();
                    break;
                }
                // The branch was switched after it was read. Read it again.
                Err(error)
                    if attempt + 1 < REMOVAL_ATTEMPTS
                        && error.starts_with("Expected worktree branch") => {}
                Err(error) => {
                    return Err(CommandError::new(500, "worktree_remove_failed", error));
                }
            }
        }

        let Some(branch) = branch else { return Ok(()) };
        // An unfinished pull request still needs its commits, so Git decides.
        let force = !self.may_need_commits(&project, &branch);
        let request = json!({ "projectLocation": location, "branch": branch, "force": force });
        match self.supervise("gitDeleteBranch", request) {
            Ok(_) => Ok(()),
            Err(error)
                if error.contains("not fully merged")
                    || error.to_lowercase().contains("not found") =>
            {
                Ok(())
            }
            Err(error) => Err(CommandError::new(
                500,
                "worktree_branch_delete_failed",
                error,
            )),
        }
    }

    fn check_removal(
        &self,
        project: &Value,
        paths: &mut Vec<String>,
        worktree: Option<&Worktree>,
        thread_ids: &[String],
    ) -> Outcome<()> {
        if let Some(worktree) = worktree
            && !paths.contains(&worktree.path)
        {
            paths.push(worktree.path.clone());
        }
        let project_id = project["id"].as_str().unwrap_or_default();
        self.require_linked_threads(project_id, paths, thread_ids)?;
        let location = &project["location"];
        for path in paths.iter() {
            let request = json!({ "projectLocation": location, "path": path });
            experiment_guard::check_procedure(self.db, "gitRemoveWorktree", &request)?;
        }
        if let Some(branch) = worktree.and_then(|worktree| worktree.branch.as_ref()) {
            let request = json!({ "projectLocation": location, "branch": branch });
            experiment_guard::check_procedure(self.db, "gitDeleteBranch", &request)?;
        }
        Ok(())
    }

    /// Mirrors `resolveRegisteredWorktree` in `src/shared/worktree.ts`: the
    /// path wins, then a branch that only one worktree has checked out.
    fn find_worktree(
        &self,
        location: &Value,
        path: &str,
        branch: Option<&str>,
    ) -> Outcome<Option<Worktree>> {
        let failed = |error: String| CommandError::new(500, "worktree_remove_failed", error);
        let listed = self
            .supervise("gitListWorktrees", json!({ "projectLocation": location }))
            .map_err(failed)?;
        let windows = location["kind"] == "windows";
        let key = worktree_key(path, windows);
        let trees = listed["worktrees"]
            .as_array()
            .map_or(&[][..], Vec::as_slice);
        let at_path = trees.iter().find(|tree| {
            tree["path"]
                .as_str()
                .is_some_and(|path| worktree_key(path, windows) == key)
        });
        let found = at_path.or_else(|| {
            let branch = branch.filter(|branch| *branch != "detached")?;
            let mut matches = trees
                .iter()
                .filter(|tree| tree["isMain"] != true && tree["branch"] == branch);
            matches.next().filter(|_| matches.next().is_none())
        });
        let Some(tree) = found else { return Ok(None) };
        if tree["isMain"] == true {
            return Err(failed("Cannot remove the main worktree.".to_owned()));
        }
        Ok(Some(Worktree {
            path: tree["path"].as_str().unwrap_or(path).to_owned(),
            branch: tree["branch"]
                .as_str()
                .filter(|branch| !matches!(*branch, "" | "detached"))
                .map(str::to_owned),
        }))
    }

    /// The worktrees whose threads are all in `wanted`, with those threads.
    fn owned_worktrees(
        &self,
        wanted: &HashSet<&str>,
    ) -> Outcome<Vec<(String, String, Vec<String>)>> {
        let rows = self.op("read_worktree_threads", &json!({}))?;
        let mut seen = HashSet::new();
        let mut owned = Vec::new();
        for row in rows.as_array().into_iter().flatten() {
            let (Some(id), Some(project_id), Some(path)) = (
                row["id"].as_str(),
                row["projectId"].as_str(),
                row["worktreePath"].as_str(),
            ) else {
                continue;
            };
            let key = worktree_key(path, row["isWindows"] == true);
            if !wanted.contains(id) || !seen.insert((project_id, key)) {
                continue;
            }
            let linked = self.linked_threads(project_id, &[path.to_owned()])?;
            let ids: Vec<String> = linked
                .iter()
                .filter_map(|thread| thread["id"].as_str().map(str::to_owned))
                .collect();
            if ids.iter().all(|id| wanted.contains(id.as_str())) {
                owned.push((project_id.to_owned(), path.to_owned(), ids));
            }
        }
        Ok(owned)
    }

    fn linked_threads(&self, project_id: &str, paths: &[String]) -> Outcome<Vec<Value>> {
        let rows = self.op("read_worktree_threads", &json!({ "projectId": project_id }))?;
        let Value::Array(mut rows) = rows else {
            return Err(CommandError::database("Worktree links could not be read."));
        };
        rows.retain(|row| {
            let windows = row["isWindows"] == true;
            row["worktreePath"].as_str().is_some_and(|linked| {
                let linked = worktree_key(linked, windows);
                paths
                    .iter()
                    .any(|path| worktree_key(path, windows) == linked)
            })
        });
        Ok(rows)
    }

    fn require_linked_threads(
        &self,
        project_id: &str,
        paths: &[String],
        thread_ids: &[String],
    ) -> Outcome<()> {
        let linked = self.linked_threads(project_id, paths)?;
        let expected: HashSet<&str> = thread_ids.iter().map(String::as_str).collect();
        let same = linked.len() == thread_ids.len()
            && expected.len() == thread_ids.len()
            && linked
                .iter()
                .all(|row| row["id"].as_str().is_some_and(|id| expected.contains(id)));
        if same {
            return Ok(());
        }
        Err(CommandError::new(
            409,
            "worktree_threads_changed",
            "The threads linked to this worktree changed. Refresh and try again.",
        ))
    }

    /// The database refuses to delete a thread while its checkpoint revert
    /// runs. Find that out before removing any files.
    pub(crate) fn refuse_running_revert(&self, thread_ids: &[String]) -> Outcome<()> {
        let running = self.op(
            "read_mutation_admission",
            &json!({ "threadIds": thread_ids }),
        )?;
        if running["threadIds"].as_array().is_none_or(Vec::is_empty) {
            return Ok(());
        }
        Err(CommandError::new(
            409,
            "checkpoint_revert_active",
            "Complete the running checkpoint revert before deleting.",
        ))
    }

    /// A live agent would keep writing to a folder that is being deleted.
    fn stop_thread(&self, thread_id: &str) -> Outcome<()> {
        let request = json!({ "threadId": thread_id, "waitForStart": true });
        let reason = match (self.supervisor)("closeThreadConfirmed", request) {
            None => return Ok(()),
            Some(Ok(reply)) if reply["confirmed"] == true => return Ok(()),
            Some(Ok(_)) => format!("Could not confirm thread {thread_id} stopped."),
            Some(Err(error)) => error.message,
        };
        Err(CommandError::new(500, "worktree_remove_failed", reason))
    }

    fn supervise(&self, method: &str, payload: Value) -> Result<Value, String> {
        match (self.supervisor)(method, payload) {
            Some(Ok(reply)) => Ok(reply),
            Some(Err(error)) => Err(error.message),
            None => Err("This host cannot manage worktrees.".to_owned()),
        }
    }

    fn delete_row(&self, thread_id: &str) -> Outcome<()> {
        self.db
            .delete_thread(thread_id, self.events)
            .map(|_| ())
            .map_err(|message| CommandError::new(400, "invalid_thread", message))
    }

    fn publish_deleted(&self, thread_ids: &[String]) {
        publish_threads_changed(self.events, thread_ids, true);
    }
}
