//! A pull request a client was shown as open has merged: the host updates the
//! base checkout and finishes its threads, as it does for a watched one.

use std::collections::HashSet;

use crate::events::git_key;

use super::*;

impl DurableServices {
    pub(super) fn queue_observed_merges(&self) {
        for key in self.events.take_merged_pulls() {
            let project = self.events.read_git(|model| {
                let entry = model.entry("pullRequests", &key)?;
                entry["ref"]["projectId"].as_str().map(str::to_owned)
            });
            if let Some(project) = project {
                self.git_read.change(|state| {
                    state.work(&project).merged.insert(key);
                });
            }
        }
    }

    /// Its threads are those of a checkout linked to it, of a branch it heads,
    /// or that name its number.
    pub(super) fn finish_observed_merge(&self, key: &str) {
        let host = self.git_host_id();
        let found = self.events.read_git(|model| {
            let entry = model.entry("pullRequests", key)?;
            let worktrees: HashSet<String> = model
                .section("targets")
                .filter(|(_, target)| target["pullRequestKey"] == key)
                .filter_map(|(_, target)| target["ref"]["worktreePath"].as_str())
                .map(str::to_owned)
                .collect();
            let branches: HashSet<String> = model
                .section("pullRequestKeyByBranch")
                .filter(|(_, linked)| *linked == key)
                .map(|(alias, _)| alias.clone())
                .collect();
            Some((
                json!({ "projectId": entry["ref"]["projectId"],
                    "prNumber": entry["ref"]["prNumber"] }),
                entry["data"]["baseBranch"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
                worktrees,
                branches,
            ))
        });
        let Some((pull, base, worktrees, branches)) = found else {
            return;
        };
        let project = pull["projectId"].as_str().unwrap_or_default();
        self.finish_merged_pr(&pull, &base, |thread| {
            let Some(path) = thread["worktreePath"].as_str().filter(|p| !p.is_empty()) else {
                return false;
            };
            worktrees.contains(path)
                || thread["prNumber"] == pull["prNumber"]
                || thread["worktreeBranch"].as_str().is_some_and(|branch| {
                    branches.contains(&git_key("pr-branch", &[host, project, branch]))
                })
        });
    }
}
