//! Pull requests in the read model: a branch's, a project's open ones, and the
//! review bundle of one a client has open.

use crate::events::{GitModel, git_key};

use super::refresh::Project;
use super::*;

/// The parts of a pull request fetched only for an open review.
const BUNDLE: [(&str, &str, &str); 3] = [
    ("files", "ghGetPrFiles", "files"),
    ("diff", "ghGetPrDiff", "diff"),
    ("reviewThreads", "ghGetPrReviewComments", "threads"),
];

fn bundle_wanted(interests: &[Value], project: &str, number: u64) -> bool {
    interests.iter().any(|interest| {
        interest["kind"] == "pull-request"
            && interest["includeReviewBundle"] == true
            && interest["projectId"] == project
            && interest["prNumber"] == number
    })
}

/// A branch name that cannot be read as an option.
pub(super) fn usable_branch(branch: &str) -> bool {
    !branch.is_empty() && !branch.starts_with('-')
}

impl DurableServices {
    /// PR Watch and app controls can see an entire pull request lifetime
    /// between polls. Feed both through the same merge detection as polling.
    pub(crate) fn apply_observed_pull_request(
        &self,
        project_id: &Value,
        head_branch: &Value,
        pr: &Value,
        details: Option<&Value>,
    ) {
        let (Some(project), Some(branch), Some(number)) = (
            project_id.as_str(),
            head_branch.as_str().filter(|branch| usable_branch(branch)),
            pr["number"].as_u64(),
        ) else {
            return;
        };
        let project = Project {
            svc: self,
            host: self.git_host_id(),
            id: project,
            location: Value::Null,
            now: 0,
        };
        project.publish_observed(branch, number, pr, details);
    }

    /// Drop the review bundles no connection has open any more.
    pub(super) fn release_review_bundles(&self, interests: &[Value]) {
        self.events.update_git(|model| {
            let released: serde_json::Map<_, _> = model
                .section("pullRequests")
                .filter(|(_, state)| {
                    BUNDLE
                        .iter()
                        .any(|(field, ..)| !state["freshness"][field].is_null())
                        && !state["ref"]["projectId"].as_str().is_some_and(|project| {
                            let number = state["ref"]["prNumber"].as_u64().unwrap_or_default();
                            bundle_wanted(interests, project, number)
                        })
                })
                .map(|(key, state)| {
                    let mut state = state.clone();
                    for (field, ..) in BUNDLE {
                        if let Some(state) = state.as_object_mut() {
                            state.remove(field);
                        }
                        if let Some(freshness) = state["freshness"].as_object_mut() {
                            freshness.remove(field);
                        }
                    }
                    (key.clone(), state)
                })
                .collect();
            (!released.is_empty()).then(|| json!({ "pullRequests": released }))
        });
    }
}

impl Project<'_> {
    /// The pull request interests of `work`; each fails on its own.
    pub(super) fn refresh_pulls(&self, work: &Work) {
        let log = |result: Result<(), String>| {
            if let Err(error) = result {
                // A forge command's text can name the remote it was asked about.
                let error = redact_git_error(&error);
                eprintln!("poracode-hostd: pull request read failed: {error}");
            }
        };
        if work.list {
            log(self.refresh_list());
        }
        for (number, pull) in &work.pulls {
            if self.svc.shutdown.is_triggered() {
                return;
            }
            let branch = pull.branch.as_deref().filter(|b| usable_branch(b));
            log(match (pull.bundle, branch) {
                (true, branch) => self.refresh_bundle(*number, branch),
                (false, Some(branch)) => self.poll_branch(branch, false),
                (false, None) => Ok(()),
            });
        }
    }

    fn pull_request_key(&self, number: u64) -> String {
        git_key("pr", &[self.host, self.id, &number.to_string()])
    }

    pub(super) fn branch_key(&self, branch: &str) -> String {
        git_key("pr-branch", &[self.host, self.id, branch])
    }

    /// `data` folded into what the model holds. A merged pull request cannot
    /// reopen, so a lagging read does not undo it.
    fn entry(&self, existing: Option<&Value>, data: &Value, at: &str) -> Value {
        let mut entry = existing
            .cloned()
            .unwrap_or_else(|| json!({ "freshness": {} }));
        if entry["data"]["state"] == "merged" && data["state"] != "merged" {
            return entry;
        }
        entry["ref"] = json!({ "hostId": self.host, "projectId": self.id,
            "prNumber": data["number"] });
        entry["data"] = data.clone();
        entry["freshness"]["core"] = json!(at);
        entry
    }

    /// A reused branch belongs to its newest pull request. A fork's branch
    /// name alone cannot identify a local checkout.
    fn publish_observed(&self, branch: &str, number: u64, data: &Value, details: Option<&Value>) {
        let key = self.pull_request_key(number);
        let alias = self.branch_key(branch);
        self.svc.events.update_git(|model| {
            let at = format_iso_ms(now_ms());
            let mut entry = self.entry(model.entry("pullRequests", &key), data, &at);
            if let Some(details) = details.filter(|details| details.is_object())
                && entry["data"] == *data
            {
                entry["details"] = details.clone();
                entry["freshness"]["details"] = json!(at);
            }
            let mut patch = json!({ "pullRequests": { (key.as_str()): entry } });
            let current = aliased(model, &alias).and_then(|pr| pr["data"]["number"].as_u64());
            if current <= Some(number) && data["isCrossRepository"] != true {
                patch["pullRequestKeyByBranch"] = json!({ (alias.as_str()): key });
                patch["targets"] = self.link_branch(model, branch, &json!(key));
            }
            Some(patch)
        });
    }

    /// Read the pull request of one branch and link its checkouts to it.
    pub(super) fn poll_branch(&self, branch: &str, details: bool) -> Result<(), String> {
        let result = self.poll(json!({ "projectLocation": self.location, "branch": branch }))?;
        let Some(result) = result else {
            return Ok(());
        };
        let data = &result["prs"][branch];
        let number = data["number"].as_u64();
        let details = number.filter(|_| details).and_then(|number| {
            self.call(
                "ghGetPrDetails",
                json!({ "projectLocation": self.location, "prNumber": number }),
            )
            .ok()
            .map(|reply| reply["details"].clone())
            .filter(Value::is_object)
        });
        let alias = self.branch_key(branch);
        self.svc.events.update_git(|model| {
            // A newer or merged pull request is not undone by a lagging read.
            if let Some(current) = aliased(model, &alias)
                && number.map_or(current["data"]["state"] == "merged", |number| {
                    current["data"]["number"].as_u64() > Some(number)
                })
            {
                return None;
            }
            let Some(number) = number else {
                return Some(json!({
                    "pullRequestKeyByBranch": { (alias.as_str()): null },
                    "targets": self.link_branch(model, branch, &Value::Null),
                }));
            };
            let key = self.pull_request_key(number);
            let at = format_iso_ms(now_ms());
            let mut entry = self.entry(model.entry("pullRequests", &key), data, &at);
            if let Some(details) = details
                && entry["data"] == *data
            {
                entry["details"] = details;
                entry["freshness"]["details"] = json!(at);
            }
            Some(json!({
                "pullRequests": { (key.as_str()): entry },
                "pullRequestKeyByBranch": { (alias.as_str()): key },
                "targets": self.link_branch(model, branch, &json!(key)),
            }))
        });
        self.reconcile_tracking_refs(&result["prs"], Some(branch));
        Ok(())
    }

    fn refresh_list(&self) -> Result<(), String> {
        let result = self.poll(json!({ "projectLocation": self.location, "state": "open" }))?;
        let Some(result) = result else {
            return Ok(());
        };
        self.svc.events.update_git(|model| {
            let at = format_iso_ms(now_ms());
            let mut entries = serde_json::Map::new();
            let mut aliases = serde_json::Map::new();
            let mut keys = Vec::new();
            for summary in result["pullRequests"].as_array().into_iter().flatten() {
                let data = &summary["pr"];
                let Some(number) = data["number"].as_u64() else {
                    continue;
                };
                let key = self.pull_request_key(number);
                let entry = self.entry(model.entry("pullRequests", &key), data, &at);
                entries.insert(key.clone(), entry);
                keys.push(json!(key));
                let Some(head) = summary["headBranch"].as_str().filter(|b| !b.is_empty()) else {
                    continue;
                };
                // The newest pull request of a branch owns it.
                let alias = self.branch_key(head);
                let current = aliases
                    .get(&alias)
                    .or_else(|| model.entry("pullRequestKeyByBranch", &alias))
                    .and_then(Value::as_str)
                    .and_then(|key| {
                        entries
                            .get(key)
                            .or_else(|| model.entry("pullRequests", key))
                    });
                if current.and_then(|c| c["data"]["number"].as_u64()) <= Some(number) {
                    aliases.insert(alias, json!(key));
                }
            }
            let mut list = json!({ "project": self.reference(None), "pullRequestKeys": keys,
                "refreshedAt": at });
            if result["viewerLogin"].is_string() {
                list["viewerLogin"] = result["viewerLogin"].clone();
            }
            Some(json!({
                "pullRequests": entries,
                "pullRequestKeyByBranch": aliases,
                "projectPullRequestLists": { (self.project_key()): list },
            }))
        });
        self.reconcile_tracking_refs(&result["prs"], None);
        Ok(())
    }

    /// Everything a review view shows. Published only while a connection still
    /// has it open, and only when every part was read.
    fn refresh_bundle(&self, number: u64, branch: Option<&str>) -> Result<(), String> {
        let key = self.pull_request_key(number);
        let known = |name: &str| {
            self.svc
                .events
                .read_git(|model| model.entry(name, &key).is_some())
        };
        if let Some(branch) = branch {
            self.poll_branch(branch, false)?;
        } else if !known("pullRequests") || self.has_polling_problem() {
            self.refresh_list()?;
        }
        if self.has_polling_problem() {
            return Ok(());
        }
        let request = json!({ "projectLocation": self.location, "prNumber": number });
        let details = self.call("ghGetPrDetails", request.clone())?;
        let mut parts = Vec::new();
        for (field, method, from) in BUNDLE {
            parts.push((field, self.call(method, request.clone())?[from].take()));
        }
        let wanted = bundle_wanted(&self.svc.events.all_git_interests(), self.id, number);
        self.svc.events.update_git(|model| {
            let at = format_iso_ms(now_ms());
            let existing = model.entry("pullRequests", &key);
            let fresh = &details["pr"];
            let stale = existing.is_some_and(|e| e["data"]["state"] == "merged")
                && fresh.is_object()
                && fresh["state"] != "merged";
            let mut entry = if fresh.is_object() {
                self.entry(existing, fresh, &at)
            } else {
                existing?.clone()
            };
            if !stale {
                entry["details"] = details["details"].clone();
                entry["freshness"]["details"] = json!(at);
            }
            if wanted {
                for (field, value) in parts {
                    entry[field] = value;
                    entry["freshness"][field] = json!(at);
                }
            }
            Some(json!({ "pullRequests": { (key.as_str()): entry } }))
        });
        Ok(())
    }

    /// One poll of the forge. `None` while its login or tool is unusable, which
    /// the project then shows.
    fn poll(&self, request: Value) -> Result<Option<Value>, String> {
        let mut result = self.call("ghPollPullRequests", request)?;
        let blocked = result["status"] == "blocked";
        let problem = if blocked {
            result["problem"].take()
        } else {
            Value::Null
        };
        self.publish_polling_problem(&problem);
        Ok((!blocked).then_some(result))
    }

    fn has_polling_problem(&self) -> bool {
        let key = self.project_key();
        self.svc.events.read_git(|model| {
            model
                .entry("projects", &key)
                .is_some_and(|project| !project["githubPollingProblem"].is_null())
        })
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
}

fn aliased<'a>(model: &'a GitModel, alias: &str) -> Option<&'a Value> {
    let key = model.entry("pullRequestKeyByBranch", alias)?.as_str()?;
    model.entry("pullRequests", key)
}
