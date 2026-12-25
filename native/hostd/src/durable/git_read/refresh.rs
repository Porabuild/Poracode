//! Reading one project: fetch, then each checkout's status and pull request.

use crate::db::WorktreeObservation;
use crate::durable::schedule_launch::thread_location;
use crate::events::git_key;

use super::pulls::usable_branch;
use super::*;

/// A project being read.
pub(super) struct Project<'a> {
    pub(super) svc: &'a DurableServices,
    pub(super) host: &'a str,
    pub(super) id: &'a str,
    pub(super) location: Value,
    /// The read model's clock at the start of this read.
    pub(super) now: u64,
}

impl DurableServices {
    /// Returns the checkouts that could not be read.
    pub(super) fn refresh_project_git(
        &self,
        project_id: &str,
        work: Work,
        now: u64,
    ) -> Vec<Option<String>> {
        let row = self
            .db
            .execute_op("read_project", &json!({ "id": project_id }))
            .ok()
            .filter(|row| !row.is_null() && row["disabled"] != 1 && row["disabled"] != true);
        let Some(row) = row else {
            return Vec::new();
        };
        let project = Project {
            svc: self,
            host: self.git_host_id(),
            id: project_id,
            location: row["location"].clone(),
            now,
        };
        let fetch_failed = work
            .fetch_older_than
            .and_then(|age| project.fetch(age, now));
        if self.shutdown.is_triggered() {
            return Vec::new();
        }
        // The project's own checkout lists its worktrees as part of its read.
        if work.targets.keys().any(Option::is_some) && !work.targets.contains_key(&None) {
            project.refresh_worktrees();
        }
        let mut failed = Vec::new();
        for (path, target) in &work.targets {
            if self.shutdown.is_triggered() {
                return failed;
            }
            // Never read a path only a client named.
            if let Some(path) = path
                && !project.has_worktree(path)
            {
                continue;
            }
            let result = match path {
                None => project.refresh_root(),
                Some(path) => project.refresh_worktree(path, target),
            };
            if let Err(error) = result {
                eprintln!("poracode-hostd: git read failed: {error}");
                failed.push(path.clone());
            }
        }
        if let Some(fetch_failed) = fetch_failed {
            project.reread_after_fetch(&work, fetch_failed);
        }
        project.refresh_pulls(&work);
        failed
    }
}

impl Project<'_> {
    pub(super) fn call(&self, method: &str, payload: Value) -> Result<Value, String> {
        let result = self.svc.source_call(method, payload);
        // A read may outlive the services it would write to.
        if self.svc.shutdown.is_triggered() {
            return Err("The host is stopping.".to_owned());
        }
        result
    }

    pub(super) fn reference(&self, path: Option<&str>) -> Value {
        let mut reference = json!({ "hostId": self.host, "projectId": self.id });
        if let Some(path) = path {
            reference["worktreePath"] = json!(path);
        }
        reference
    }

    pub(super) fn project_key(&self) -> String {
        git_key("project", &[self.host, self.id])
    }

    fn target_key(&self, path: Option<&str>) -> String {
        git_key("target", &[self.host, self.id, path.unwrap_or_default()])
    }

    pub(super) fn worktree_location(&self, path: &str) -> Value {
        thread_location(
            &json!({ "location": self.location }),
            &json!({ "worktreePath": path }),
        )
    }

    pub(super) fn has_worktree(&self, path: &str) -> bool {
        self.svc
            .db
            .worktree_group_threads(self.id, path)
            .is_ok_and(|threads| !threads.is_empty())
    }

    /// Fetch unless one ran within `age`. `Some(failed)` when it ran.
    fn fetch(&self, age: u64, now: u64) -> Option<bool> {
        {
            // Stamped before the attempt, so a failing remote waits like any other.
            let mut state = lock_unpoisoned(&self.svc.git_read.state);
            if state
                .fetched_at
                .get(self.id)
                .is_some_and(|at| now.saturating_sub(*at) < age)
            {
                return None;
            }
            state.fetched_at.insert(self.id.to_owned(), now);
        }
        let result = self.call(
            "gitFetch",
            json!({ "projectLocation": self.location, "remote": "origin", "prune": true,
                "background": true }),
        );
        let mut state = lock_unpoisoned(&self.svc.git_read.state);
        match result {
            Ok(_) => {
                state.fetch_errors.remove(self.id);
                Some(false)
            }
            Err(error) => {
                if state.fetch_errors.get(self.id) != Some(&error)
                    && !self.svc.shutdown.is_triggered()
                {
                    eprintln!("poracode-hostd: background git fetch failed: {error}");
                    state.fetch_errors.insert(self.id.to_owned(), error);
                }
                Some(true)
            }
        }
    }

    /// A client that watches only worktrees still needs the current list, and
    /// the saved threads need to follow a worktree that moved.
    fn refresh_worktrees(&self) {
        let observation = self.svc.db.begin_worktree_observation(self.id);
        let result = self.call(
            "gitListWorktrees",
            json!({ "projectLocation": self.location }),
        );
        let worktrees = match result {
            Ok(mut result) => result["worktrees"].take(),
            // The folder of a project that is made of separate repositories.
            Err(error) if error.to_lowercase().contains("not a git repository") => return,
            Err(error) => {
                eprintln!("poracode-hostd: git worktree list failed: {error}");
                return;
            }
        };
        if !worktrees.is_array() {
            return;
        }
        self.repair_worktree_links(&observation, &worktrees);
        self.svc.events.update_git(|model| {
            let key = self.project_key();
            let mut entry = model.entry("projects", &key).cloned().unwrap_or(json!({}));
            entry["ref"] = self.reference(None);
            entry["worktrees"] = worktrees;
            entry["refreshedAt"] = json!(format_iso_ms(now_ms()));
            Some(json!({ "projects": { (key): entry } }))
        });
    }

    /// Threads follow a worktree that was moved or renamed outside the app.
    fn repair_worktree_links(&self, observation: &WorktreeObservation, worktrees: &Value) {
        match self
            .svc
            .db
            .reconcile_worktree_links(observation, &self.location, worktrees)
        {
            Ok(Value::Array(ids)) if !ids.is_empty() => {
                self.svc
                    .events
                    .publish(json!({ "type": "remote-threads-changed", "threadIds": ids }));
            }
            Ok(_) => {}
            Err(error) => eprintln!(
                "poracode-hostd: could not repair worktree links: {}",
                error.message
            ),
        }
    }

    fn refresh_root(&self) -> Result<(), String> {
        let read = self.svc.events.begin_git_read();
        let observation = self.svc.db.begin_worktree_observation(self.id);
        let result = self.call(
            "gitProjectSnapshot",
            json!({ "projectLocation": self.location, "includeGhCheck": true }),
        )?;
        let status = &result["status"];
        if result["worktrees"].is_array() {
            self.repair_worktree_links(&observation, &result["worktrees"]);
        }
        self.svc.events.update_git(|model| {
            let at = format_iso_ms(now_ms());
            let reference = self.reference(None);
            let patch = status
                .is_object()
                .then(|| model.status_patch(&reference, status, read, &at))
                .flatten();
            let accepted = patch.is_some();
            let mut patch = patch.unwrap_or_else(|| {
                let key = self.target_key(None);
                let mut target = model.entry("targets", &key).cloned().unwrap_or(json!({}));
                target["ref"] = reference.clone();
                target["refreshedAt"] = json!(at);
                json!({ "targets": { (key): target } })
            });
            let key = self.project_key();
            let mut entry = patch["projects"][&key].take();
            if entry.is_null() {
                entry = model.entry("projects", &key).cloned().unwrap_or(json!({}));
            }
            entry["ref"] = reference;
            if accepted {
                entry["status"] = status.clone();
            }
            for field in ["branches", "worktrees", "ghAvailable"] {
                if !result[field].is_null() {
                    entry[field] = result[field].clone();
                }
            }
            entry["refreshedAt"] = json!(at);
            patch["projects"] = json!({ (key): entry });
            Some(patch)
        });
        if let Some(branch) = status["branch"].as_str()
            && result["ghAvailable"] != false
        {
            self.poll_branch(branch, false)?;
        }
        Ok(())
    }

    fn refresh_worktree(&self, path: &str, work: &TargetWork) -> Result<(), String> {
        let location = self.worktree_location(path);
        let read = self.svc.events.begin_git_read();
        let status = self.call("getGitStatus", json!({ "projectLocation": location }))?;
        let branch = work
            .branch
            .as_deref()
            .or_else(|| status["branch"].as_str())
            .filter(|branch| usable_branch(branch));
        let source = branch.and_then(|branch| {
            self.call(
                "gitGetWorktreeSourceBranch",
                json!({ "projectLocation": self.location, "branch": branch }),
            )
            .ok()
        });
        self.svc.events.update_git(|model| {
            let reference = self.reference(Some(path));
            let mut patch =
                model.status_patch(&reference, &status, read, &format_iso_ms(now_ms()))?;
            if let Some(source) = source.filter(Value::is_object) {
                patch["targets"][self.target_key(Some(path))]["sourceInfo"] = source;
            }
            Some(patch)
        });
        if let Some(branch) = branch {
            self.poll_branch(branch, work.details)?;
        }
        Ok(())
    }

    /// Re-read the checkouts a fetch made stale: the project's own, and the
    /// worktrees whose fetch warning disagrees with the outcome.
    fn reread_after_fetch(&self, work: &Work, fetch_failed: bool) {
        let stale = self.svc.events.read_git(|model| {
            model
                .section("targets")
                .filter(|(_, target)| target["ref"]["projectId"] == self.id)
                .filter_map(|(_, target)| {
                    let path = target["ref"]["worktreePath"].as_str()?;
                    needs_reread(&target["status"], fetch_failed).then(|| Some(path.to_owned()))
                })
                .collect::<Vec<_>>()
        });
        for path in std::iter::once(None).chain(stale) {
            if self.svc.shutdown.is_triggered() {
                return;
            }
            if work.targets.contains_key(&path)
                || path.as_deref().is_some_and(|path| !self.has_worktree(path))
            {
                continue;
            }
            let location = match &path {
                Some(path) => self.worktree_location(path),
                None => self.location.clone(),
            };
            let read = self.svc.events.begin_git_read();
            let Ok(status) = self.call("getGitStatus", json!({ "projectLocation": location }))
            else {
                continue;
            };
            self.svc.events.update_git(|model| {
                model.status_patch(
                    &self.reference(path.as_deref()),
                    &status,
                    read,
                    &format_iso_ms(now_ms()),
                )
            });
        }
    }
}

/// A fetch warning names a remote; an empty tracking ref counts as `origin`.
fn needs_reread(status: &Value, fetch_failed: bool) -> bool {
    let warning = &status["remoteFetchProblem"];
    if !fetch_failed {
        return warning["remote"] == "origin";
    }
    let tracking = status["tracking"].as_str().unwrap_or_default();
    status["isRepo"] == true
        && (tracking.is_empty() || tracking.starts_with("origin/"))
        && warning.is_null()
}
