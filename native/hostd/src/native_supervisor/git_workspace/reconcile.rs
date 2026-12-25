//! `gitReconcileTrackingRef`: repair `refs/remotes/<remote>/<branch>` from what
//! the forge reports. A pull request's reading does what a successful
//! `git fetch --prune` would have done: fast-forward the ref, or delete it once
//! the merged branch is gone. A branch head alone only ever fast-forwards.
//! Anything unproven or unexpected leaves the ref untouched.

use super::super::forges::{BranchHead, ForgeService};
use super::*;

const FROM_PULL_REQUEST: &str = "poracode: reconcile tracking ref from PR";
const FROM_BRANCH_HEAD: &str = "poracode: reconcile tracking ref from forge branch";

fn unchanged(reason: &str) -> Value {
    json!({ "changed": false, "reason": reason })
}

impl GitWorkspaceService {
    /// Without `forges` only what a pull request's own head proves is applied.
    pub(in crate::native_supervisor) fn handle_git_reconcile_tracking_ref(
        &self,
        payload: &Value,
        forges: Option<&ForgeService>,
    ) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let mode = required_str(payload, "mode")?;
        let branch = required_str(payload, "branch")?;
        let remote = required_str(payload, "remote")?;
        match mode {
            "pull-request" => {
                Ok(self.reconcile_pull_request(&location, payload, branch, remote, forges))
            }
            "branch-head" => {
                Ok(self.reconcile_branch_head(&location, payload, branch, remote, forges))
            }
            _ => Err(format!("Unsupported reconcile mode: {mode}")),
        }
    }

    fn reconcile_pull_request(
        &self,
        location: &ProjectLocation,
        payload: &Value,
        branch: &str,
        remote: &str,
        forges: Option<&ForgeService>,
    ) -> Value {
        if payload["pr"]["isCrossRepository"] != false {
            return unchanged("cross-repository");
        }
        let head = payload["pr"]["headSha"]
            .as_str()
            .unwrap_or_default()
            .to_lowercase();
        if !is_valid_git_branch_name(branch)
            || !is_valid_git_branch_name(remote)
            || !is_full_commit_oid(&head)
        {
            return unchanged("error");
        }
        if !self.upstream_matches(location, branch, remote) {
            return unchanged("upstream-mismatch");
        }
        // The upstream pair names a remote, not a repository: the remote's URL
        // must be the pull request's repository before its data is trusted.
        let host = payload["repository"]["host"].as_str().unwrap_or_default();
        let repository = payload["repository"]["repository"]
            .as_str()
            .unwrap_or_default();
        if !self.remote_is_repository(location, remote, host, repository) {
            return unchanged("repository-mismatch");
        }
        let tracking = format!("refs/remotes/{remote}/{branch}");
        let current = self.read_ref(location, &tracking);
        let state = payload["pr"]["state"].as_str().unwrap_or_default();
        if state == "open" || state == "draft" {
            return self.fast_forward(
                location,
                &tracking,
                current.as_deref(),
                &head,
                FROM_PULL_REQUEST,
            );
        }
        let tip = forges.and_then(|forges| {
            forges.remote_branch_head(&payload["projectLocation"], branch, |h, r| {
                same_repository_identity(h, r, host, repository)
            })
        });
        match tip {
            None => unchanged("head-unknown"),
            Some(BranchHead::At(sha)) => self.fast_forward(
                location,
                &tracking,
                current.as_deref(),
                &sha,
                FROM_PULL_REQUEST,
            ),
            // A closed, unmerged pull request says nothing about the branch
            // being safe to forget.
            Some(BranchHead::Absent) if state != "merged" => unchanged("not-merged"),
            Some(BranchHead::Absent) => {
                self.prune_merged(location, branch, &tracking, current.as_deref(), &head)
            }
        }
    }

    fn reconcile_branch_head(
        &self,
        location: &ProjectLocation,
        payload: &Value,
        branch: &str,
        remote: &str,
        forges: Option<&ForgeService>,
    ) -> Value {
        if !is_valid_git_branch_name(branch) || !is_valid_git_branch_name(remote) {
            return unchanged("error");
        }
        if !self.upstream_matches(location, branch, remote) {
            return unchanged("upstream-mismatch");
        }
        let project = &payload["projectLocation"];
        let Some((host, repository)) =
            forges.and_then(|forges| forges.repository_identity(project))
        else {
            return unchanged("head-unknown");
        };
        if !self.remote_is_repository(location, remote, &host, &repository) {
            return unchanged("repository-mismatch");
        }
        let tip = forges.and_then(|forges| {
            forges.remote_branch_head(project, branch, |h, r| {
                same_repository_identity(h, r, &host, &repository)
            })
        });
        match tip {
            None => unchanged("head-unknown"),
            // Reported, never acted on: this mode does not prune.
            Some(BranchHead::Absent) => unchanged("remote-branch-missing"),
            Some(BranchHead::At(sha)) => {
                let tracking = format!("refs/remotes/{remote}/{branch}");
                let current = self.read_ref(location, &tracking);
                self.fast_forward(
                    location,
                    &tracking,
                    current.as_deref(),
                    &sha,
                    FROM_BRANCH_HEAD,
                )
            }
        }
    }

    /// Whether the remote's URL is confirmed to reach that repository. An SSH
    /// alias that could not be resolved to HTTPS may reach any server.
    fn remote_is_repository(
        &self,
        location: &ProjectLocation,
        remote: &str,
        host: &str,
        repository: &str,
    ) -> bool {
        let Ok(url) = exec_git(location, &["remote", "get-url", remote]) else {
            return false;
        };
        let Some(info) = parse_remote_url(url.trim()) else {
            return false;
        };
        let info = self.remote_identity.resolve(location, info, None);
        if !info.url.starts_with("http://") && !info.url.starts_with("https://") {
            return false;
        }
        let actual = format!("{}/{}", info.owner, info.repo);
        let actual_host = parse_forge_remote(&info.url)
            .map(|forge| forge.host)
            .unwrap_or_default();
        same_repository_identity(&actual_host, &actual, host, repository)
    }

    pub(super) fn upstream_matches(
        &self,
        location: &ProjectLocation,
        branch: &str,
        remote: &str,
    ) -> bool {
        let config = |key: String| {
            exec_git_accepted(location, &["config", "--get", &key], &[1])
                .unwrap_or_default()
                .trim()
                .to_owned()
        };
        config(format!("branch.{branch}.remote")) == remote
            && config(format!("branch.{branch}.merge")) == format!("refs/heads/{branch}")
    }

    fn is_ancestor(&self, location: &ProjectLocation, ancestor: &str, descendant: &str) -> bool {
        ancestor == descendant
            || exec_git_accepted(location, &["merge-base", ancestor, descendant], &[1])
                .is_ok_and(|base| base.trim().eq_ignore_ascii_case(ancestor))
    }

    /// Fast-forwards or creates the tracking ref, only when that is provably
    /// safe. Never fetches: a commit that is not local needs a real fetch.
    fn fast_forward(
        &self,
        location: &ProjectLocation,
        tracking: &str,
        current: Option<&str>,
        sha: &str,
        reflog: &str,
    ) -> Value {
        if current == Some(sha) {
            return unchanged("up-to-date");
        }
        if self
            .read_ref(location, &format!("{sha}^{{commit}}"))
            .is_none()
        {
            return unchanged("commit-missing");
        }
        if current.is_some_and(|previous| !self.is_ancestor(location, previous, sha)) {
            return unchanged("not-fast-forward");
        }
        let zero = "0".repeat(sha.len());
        let previous = current.unwrap_or(&zero);
        // Refused when a concurrent fetch moved the ref.
        if exec_git(
            location,
            &["update-ref", "-m", reflog, tracking, sha, previous],
        )
        .is_err()
        {
            return unchanged("error");
        }
        json!({ "changed": true, "action": "fast-forwarded", "trackingRef": tracking,
            "from": current, "to": sha })
    }

    /// Delete the tracking ref of a merged, removed branch, unless that would
    /// hide local work that was never pushed.
    fn prune_merged(
        &self,
        location: &ProjectLocation,
        branch: &str,
        tracking: &str,
        current: Option<&str>,
        head: &str,
    ) -> Value {
        let Some(current) = current else {
            return unchanged("no-tracking-ref");
        };
        let local = format!("refs/heads/{branch}");
        let Some(tip) = self.read_ref(location, &local) else {
            return unchanged("error");
        };
        if self
            .read_ref(location, &format!("{head}^{{commit}}"))
            .is_none()
            || !self.is_ancestor(location, &tip, head)
        {
            return unchanged("local-not-in-merged-head");
        }
        // One transaction: only while the local branch still sits at the tip
        // that was proven merged and nothing moved the tracking ref.
        let transaction = format!("verify {local} {tip}\ndelete {tracking} {current}\n");
        let options = GitExecOptions {
            stdin_input: Some(&transaction),
            ..GitExecOptions::default()
        };
        if exec_git_opts(location, &["update-ref", "--stdin"], &options).is_err() {
            return unchanged("error");
        }
        json!({ "changed": true, "action": "pruned", "trackingRef": tracking,
            "from": current, "to": Value::Null })
    }
}
