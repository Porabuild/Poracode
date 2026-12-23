//! Reading one project: fetch, then each checkout's status and pull request.

use crate::durable::schedule_launch::thread_location;
use crate::events::{GitModel, git_key};

use super::*;

/// A project being read.
struct Project<'a> {
    svc: &'a DurableServices,
    host: &'a str,
    id: &'a str,
    location: Value,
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
        };
        let fetch_failed = work
            .fetch_older_than
            .and_then(|age| project.fetch(age, now));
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
        failed
    }
}

impl Project<'_> {
    fn call(&self, method: &str, payload: Value) -> Result<Value, String> {
        self.svc.source_call(method, payload)
    }

    fn reference(&self, path: Option<&str>) -> Value {
        let mut reference = json!({ "hostId": self.host, "projectId": self.id });
        if let Some(path) = path {
            reference["worktreePath"] = json!(path);
        }
        reference
    }

    fn project_key(&self) -> String {
        git_key("project", &[self.host, self.id])
    }

    fn target_key(&self, path: Option<&str>) -> String {
        git_key("target", &[self.host, self.id, path.unwrap_or_default()])
    }

    fn worktree_location(&self, path: &str) -> Value {
        thread_location(
            &json!({ "location": self.location }),
            &json!({ "worktreePath": path }),
        )
    }

    fn has_worktree(&self, path: &str) -> bool {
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
                if state.fetch_errors.get(self.id) != Some(&error) {
                    eprintln!("poracode-hostd: background git fetch failed: {error}");
                    state.fetch_errors.insert(self.id.to_owned(), error);
                }
                Some(true)
            }
        }
    }

    fn refresh_root(&self) -> Result<(), String> {
        let read = self.svc.events.begin_git_read();
        let result = self.call(
            "gitProjectSnapshot",
            json!({ "projectLocation": self.location, "includeGhCheck": true }),
        )?;
        let status = &result["status"];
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
            // A leading dash would be read as an option.
            .filter(|branch| !branch.is_empty() && !branch.starts_with('-'));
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

    /// Read the pull request of one branch and link its checkouts to it.
    fn poll_branch(&self, branch: &str, details: bool) -> Result<(), String> {
        let result = self.call(
            "ghPollPullRequests",
            json!({ "projectLocation": self.location, "branch": branch }),
        )?;
        let blocked = result["status"] == "blocked";
        self.publish_polling_problem(if blocked {
            &result["problem"]
        } else {
            &Value::Null
        });
        if blocked {
            return Ok(());
        }
        let data = &result["prs"][branch];
        let number = data["number"].as_i64();
        let details = number.filter(|_| details).and_then(|number| {
            self.call(
                "ghGetPrDetails",
                json!({ "projectLocation": self.location, "prNumber": number }),
            )
            .ok()
            .map(|reply| reply["details"].clone())
            .filter(Value::is_object)
        });
        let alias = git_key("pr-branch", &[self.host, self.id, branch]);
        self.svc.events.update_git(|model| {
            let current = model
                .entry("pullRequestKeyByBranch", &alias)
                .and_then(Value::as_str)
                .and_then(|key| model.entry("pullRequests", key));
            // A merged or newer pull request is not undone by a lagging read.
            if let Some(current) = current
                && number.map_or(current["data"]["state"] == "merged", |number| {
                    current["data"]["number"].as_i64() > Some(number)
                })
            {
                return None;
            }
            let Some(number) = number else {
                let targets = self.link_branch(model, branch, &Value::Null);
                return Some(json!({
                    "pullRequestKeyByBranch": { (alias.as_str()): null },
                    "targets": targets,
                }));
            };
            let number_text = number.to_string();
            let key = git_key("pr", &[self.host, self.id, &number_text]);
            let at = format_iso_ms(now_ms());
            let mut entry = model
                .entry("pullRequests", &key)
                .cloned()
                .unwrap_or(json!({ "freshness": {} }));
            if entry["data"]["state"] != "merged" || data["state"] == "merged" {
                entry["ref"] = json!({ "hostId": self.host, "projectId": self.id,
                    "prNumber": number });
                entry["data"] = data.clone();
                entry["freshness"]["core"] = json!(at);
                if let Some(details) = details {
                    entry["details"] = details;
                    entry["freshness"]["details"] = json!(at);
                }
            }
            let targets = self.link_branch(model, branch, &json!(key));
            Some(json!({
                "pullRequests": { (key.as_str()): entry },
                "pullRequestKeyByBranch": { (alias.as_str()): key },
                "targets": targets,
            }))
        });
        Ok(())
    }

    /// The project's checkouts on `branch`, pointed at `pull_request`.
    fn link_branch(&self, model: &GitModel, branch: &str, pull_request: &Value) -> Value {
        model
            .section("targets")
            .filter(|(_, target)| {
                target["ref"]["projectId"] == self.id && target["status"]["branch"] == branch
            })
            .map(|(key, target)| {
                let mut target = target.clone();
                target["pullRequestKey"] = pull_request.clone();
                (key.clone(), target)
            })
            .collect::<serde_json::Map<_, _>>()
            .into()
    }

    fn publish_polling_problem(&self, problem: &Value) {
        self.svc.events.update_git(|model| {
            let key = self.project_key();
            let existing = model.entry("projects", &key);
            if existing.map_or(&Value::Null, |entry| &entry["githubPollingProblem"]) == problem {
                return None;
            }
            let mut entry = existing.cloned().unwrap_or_else(
                || json!({ "ref": self.reference(None), "refreshedAt": format_iso_ms(now_ms()) }),
            );
            entry["githubPollingProblem"] = problem.clone();
            Some(json!({ "projects": { (key): entry } }))
        });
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
