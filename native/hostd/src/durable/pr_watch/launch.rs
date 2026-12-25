//! Starts an agent that repairs the watched pull request on its own branch.

use uuid::Uuid;

use super::super::schedule_permissions::can_run_gui;
use super::check::Observation;
use super::signals::fix_prompt;
use super::*;

/// Where the PR branch is checked out.
enum Checkout {
    Main,
    Worktree(String),
}

impl DurableServices {
    /// Launch a fix, or record why it cannot run. `next_key` is stored only on
    /// success, so a blocked watch retries the same blocker.
    pub(super) fn launch_pr_fix(
        &self,
        watch: &Value,
        project: &Value,
        seen: &Observation,
        next_key: Value,
    ) -> Result<(), String> {
        let key = watch_key(watch);
        if !self.can_run_watch_agent(watch, &project["location"]) {
            return self.block_watch(&key, "agent-unavailable");
        }
        let Some(checkout) = self.pr_checkout(watch, project)? else {
            return self.block_watch(&key, "worktree-unavailable");
        };
        if !self.is_unchanged(watch) {
            return Ok(());
        }

        let thread_id = Uuid::new_v4().to_string();
        let title = seen.details["title"].as_str().unwrap_or_default();
        let task = json!({
            "name": format!("PR #{}: {title}", key.1),
            "agentKind": watch["agentKind"],
            "config": watch["config"],
            "prompt": fix_prompt(watch, seen),
        });
        let mut link = json!({ "prNumber": key.1 });
        if let Checkout::Worktree(path) = &checkout {
            link["worktreePath"] = json!(path);
            link["worktreeBranch"] = watch["headBranch"].clone();
        }
        self.start_unattended_thread(&task, project, &thread_id, &link)
            .map_err(|error| error.message)?;

        let current = self.db.pr_watch(&key.0, key.1);
        let replaced = match &current {
            None => true,
            Some(current) => {
                current["activeThreadId"] != thread_id.as_str() && self.fix_is_running(current)?
            }
        };
        let Some(current) = current.filter(|_| !replaced) else {
            // The watch was removed or already has a fix: stop this one.
            self.source_call("closeThread", json!({ "threadId": thread_id }))?;
            return Ok(());
        };
        let mut patch = json!({
            "activeThreadId": thread_id,
            "lastError": null,
            "blockedReason": null,
        });
        if current["headBranch"] == watch["headBranch"]
            && same_review_scope(&current["reviewScope"], &watch["reviewScope"])
        {
            patch["lastCheckKey"] = next_key;
            if let Checkout::Worktree(path) = checkout {
                patch["worktreePath"] = json!(path);
            }
        }
        self.patch_pr_watch(&key, patch)
    }

    fn can_run_watch_agent(&self, watch: &Value, location: &Value) -> bool {
        let Some(kind) = watch["agentKind"].as_str() else {
            return false;
        };
        if !watch["config"].is_object() {
            return false;
        }
        let distros: Vec<_> = location["distro"].as_str().into_iter().collect();
        match self.source_call("getAgentStatuses", json!({ "wslDistros": distros })) {
            Ok(statuses) => can_run_gui(
                &statuses,
                kind,
                location,
                watch["config"]["runtimeVariant"].as_str(),
            ),
            Err(error) => {
                eprintln!("poracode-hostd: could not read agent statuses: {error}");
                false
            }
        }
    }

    /// Reuse the checkout that has the PR branch, preferring the recorded one,
    /// or add a worktree for it. `None` when the branch cannot be checked out.
    fn pr_checkout(&self, watch: &Value, project: &Value) -> Result<Option<Checkout>, String> {
        let location = &project["location"];
        let listed =
            match self.source_call("gitListWorktrees", json!({ "projectLocation": location })) {
                Ok(listed) => listed,
                Err(error) => {
                    eprintln!("poracode-hostd: could not list worktrees: {error}");
                    Value::Null
                }
            };
        let on_branch: Vec<&Value> = listed["worktrees"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|worktree| worktree["branch"] == watch["headBranch"])
            .collect();
        let found = on_branch
            .iter()
            .find(|worktree| worktree["path"] == watch["worktreePath"])
            .or_else(|| on_branch.first());
        if let Some(worktree) = found {
            return Ok(if worktree["isMain"] == true {
                Some(Checkout::Main)
            } else {
                worktree["path"]
                    .as_str()
                    .map(|path| Checkout::Worktree(path.to_owned()))
            });
        }

        // The branch may exist only on the remote by now.
        if let Err(error) = self.source_call(
            "gitFetch",
            json!({ "projectLocation": location, "remote": "origin", "prune": false }),
        ) {
            eprintln!("poracode-hostd: could not fetch before adding a worktree: {error}");
        }
        let mut add = json!({
            "projectLocation": location,
            "branch": watch["headBranch"],
            // A new branch would leave the fix pushing somewhere the PR does not track.
            "createBranch": false,
            "transferUncommitted": false,
            "keepChangesInSource": false,
        });
        let settings = json!({
            "worktreeStorageMode": self.host_setting("worktreeStorageMode"),
            "worktreeBasePath": self.host_setting("worktreeBasePath"),
            "wslWorktreeBasePath": self.host_setting("wslWorktreeBasePath"),
        });
        if let Some((root, omit_repo_dir)) = crate::http_v3::workspace::worktree_placement(
            &settings,
            &project["worktreeLocation"],
            location,
        ) {
            add["worktreeRoot"] = json!(root);
            add["worktreeOmitRepoDir"] = json!(omit_repo_dir);
        }
        match self.source_call("gitAddWorktree", add) {
            Ok(created) => Ok(created["path"]
                .as_str()
                .filter(|path| self.complete_pr_worktree(project, path))
                .map(|path| Checkout::Worktree(path.to_owned()))),
            Err(error) => {
                eprintln!("poracode-hostd: could not add a worktree for a PR watch: {error}");
                Ok(None)
            }
        }
    }

    /// A project with several repositories gets the last chosen ones next to
    /// the pull request's. Without them the fix does not start.
    fn complete_pr_worktree(&self, project: &Value, path: &str) -> bool {
        let Some(native) = self.native_supervisor.as_deref() else {
            return true;
        };
        let id = project["id"].as_str().unwrap_or_default();
        match native.complete_worktree(id, path) {
            Ok(false) => true,
            Ok(true) => {
                if let Err(error) = native.start_repository_setups(project, path) {
                    eprintln!("poracode-hostd: a setup script of a PR fix did not start: {error}");
                }
                true
            }
            Err(error) => {
                eprintln!(
                    "poracode-hostd: could not add the repositories for a PR watch: {}",
                    error.message
                );
                if let Err(error) = self.source_call(
                    "gitRemoveWorktree",
                    json!({ "projectLocation": project["location"], "path": path, "force": true }),
                ) {
                    eprintln!("poracode-hostd: the worktree of a PR watch remains: {error}");
                }
                false
            }
        }
    }

    /// Record that an enabled watch cannot act, instead of acting uselessly.
    fn block_watch(&self, key: &WatchKey, reason: &str) -> Result<(), String> {
        self.patch_pr_watch(
            key,
            json!({ "activeThreadId": null, "lastError": null, "blockedReason": reason }),
        )
    }
}
