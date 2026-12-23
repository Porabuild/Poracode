//! Fetch, pull, push, merge and branches.

use super::*;

impl GitWorkspaceService {
    pub(super) fn list_branches_internal(
        &self,
        location: &ProjectLocation,
        include_remote: bool,
    ) -> Result<GitBranchListResult, String> {
        let mut args = vec![
            "branch",
            "--format=%(refname)\t%(objectname)\t%(HEAD)\t%(symref)",
            "--sort=-HEAD",
        ];
        if include_remote {
            args.push("-a");
        }
        let output = exec_git(location, &args)?;
        Ok(parse_branch_list_output(&output))
    }

    pub(super) fn handle_git_list_branches(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let include_remote = payload
            .get("includeRemote")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let result = self.list_branches_internal(&location, include_remote)?;
        serde_json::to_value(result).map_err(|e| e.to_string())
    }

    pub(super) fn fetch_internal(
        &self,
        location: &ProjectLocation,
        remote: &str,
        prune: bool,
    ) -> Result<(), String> {
        self.fetch_with_env(location, remote, prune, &[])
    }

    fn fetch_with_env(
        &self,
        location: &ProjectLocation,
        remote: &str,
        prune: bool,
        env: &[(&str, &str)],
    ) -> Result<(), String> {
        let remotes_out = match exec_git_detailed(
            location,
            &["remote"],
            &GitExecOptions {
                timeout: GIT_STATUS_TIMEOUT,
                ..GitExecOptions::default()
            },
        ) {
            Ok(out) => out,
            Err(err) if is_non_repo_error(location, &err) => return Ok(()),
            Err(err) => {
                self.record_fetch_problem(location, remote, &err.message);
                return Err(err.message);
            }
        };
        if !remotes_out.lines().any(|l| l.trim() == remote) {
            return Ok(());
        }
        let mut args = vec!["fetch", "--no-auto-gc", remote];
        if prune {
            args.push("--prune");
        }
        let opts = GitExecOptions {
            timeout: GIT_NETWORK_TIMEOUT,
            env,
            ..GitExecOptions::default()
        };
        if let Err(err) = exec_git_opts(location, &args, &opts) {
            self.record_fetch_problem(location, remote, &err);
            return Err(err);
        }
        self.clear_fetch_problem(location);
        Ok(())
    }

    pub(super) fn handle_git_fetch(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let remote = payload
            .get("remote")
            .and_then(Value::as_str)
            .unwrap_or("origin");
        let prune = payload
            .get("prune")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        // Nobody waits on a background fetch, so it must not ask for anything.
        let env = match payload.get("background").and_then(Value::as_bool) {
            Some(true) => unattended_env(&location),
            _ => Vec::new(),
        };
        self.fetch_with_env(&location, remote, prune, &env)?;
        Ok(Value::Null)
    }

    pub(super) fn handle_git_reconcile_tracking_ref(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let mode = required_str(payload, "mode")?;
        let branch = required_str(payload, "branch")?;
        let remote = required_str(payload, "remote")?;

        if mode == "pull-request" {
            let is_cross = payload
                .get("pr")
                .and_then(|pr| pr.get("isCrossRepository"))
                .and_then(Value::as_bool)
                .unwrap_or(true);
            if is_cross {
                return Ok(json!({ "changed": false, "reason": "cross-repository" }));
            }
            let head_sha = payload
                .get("pr")
                .and_then(|pr| pr.get("headSha"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase();
            let pr_state = payload
                .get("pr")
                .and_then(|pr| pr.get("state"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if !is_valid_git_branch_name(branch)
                || !is_valid_git_branch_name(remote)
                || !is_full_commit_oid(&head_sha)
            {
                return Ok(json!({ "changed": false, "reason": "error" }));
            }
            if !self.upstream_matches(&location, branch, remote) {
                return Ok(json!({ "changed": false, "reason": "upstream-mismatch" }));
            }
            let expected_host = payload
                .get("repository")
                .and_then(|r| r.get("host"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let expected_repo = payload
                .get("repository")
                .and_then(|r| r.get("repository"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let Ok(remote_url) = exec_git(&location, &["remote", "get-url", remote]) else {
                return Ok(json!({ "changed": false, "reason": "repository-mismatch" }));
            };
            let Some(remote_info) = parse_remote_url(remote_url.trim()) else {
                return Ok(json!({ "changed": false, "reason": "repository-mismatch" }));
            };
            let remote_info = self.remote_identity.resolve(&location, remote_info, None);
            if !remote_info.url.starts_with("http://") && !remote_info.url.starts_with("https://") {
                return Ok(json!({ "changed": false, "reason": "repository-mismatch" }));
            }
            let actual_repo = format!("{}/{}", remote_info.owner, remote_info.repo);
            let actual_host = parse_forge_remote(&remote_info.url)
                .map(|f| f.host)
                .unwrap_or_default();
            if !same_repository_identity(&actual_host, &actual_repo, expected_host, expected_repo) {
                return Ok(json!({ "changed": false, "reason": "repository-mismatch" }));
            }

            if pr_state != "open" && pr_state != "draft" {
                return Ok(json!({ "changed": false, "reason": "head-unknown" }));
            }
            let tracking_ref = format!("refs/remotes/{remote}/{branch}");
            let tracking_sha = self.read_ref(&location, &tracking_ref);
            return Ok(self.reconcile_fast_forward(
                &location,
                &tracking_ref,
                tracking_sha.as_deref(),
                &head_sha,
                "poracode: reconcile tracking ref from PR",
            ));
        }

        if mode == "branch-head" {
            if !is_valid_git_branch_name(branch) || !is_valid_git_branch_name(remote) {
                return Ok(json!({ "changed": false, "reason": "error" }));
            }
            if !self.upstream_matches(&location, branch, remote) {
                return Ok(json!({ "changed": false, "reason": "upstream-mismatch" }));
            }
            return Ok(json!({ "changed": false, "reason": "head-unknown" }));
        }

        Err(format!("Unsupported reconcile mode: {mode}"))
    }

    pub(super) fn upstream_matches(
        &self,
        location: &ProjectLocation,
        branch: &str,
        remote: &str,
    ) -> bool {
        let r_key = format!("branch.{branch}.remote");
        let m_key = format!("branch.{branch}.merge");
        let cfg_remote = exec_git_accepted(location, &["config", "--get", &r_key], &[1])
            .unwrap_or_default()
            .trim()
            .to_owned();
        let cfg_merge = exec_git_accepted(location, &["config", "--get", &m_key], &[1])
            .unwrap_or_default()
            .trim()
            .to_owned();
        cfg_remote == remote && cfg_merge == format!("refs/heads/{branch}")
    }

    pub(super) fn read_ref(&self, location: &ProjectLocation, rev: &str) -> Option<String> {
        let out =
            exec_git_accepted(location, &["rev-parse", "--verify", "--quiet", rev], &[1]).ok()?;
        let trimmed = out.trim().to_lowercase();
        (!trimmed.is_empty()).then_some(trimmed)
    }

    pub(super) fn reconcile_fast_forward(
        &self,
        location: &ProjectLocation,
        tracking_ref: &str,
        tracking_sha: Option<&str>,
        sha: &str,
        reflog_msg: &str,
    ) -> Value {
        if tracking_sha == Some(sha) {
            return json!({ "changed": false, "reason": "up-to-date" });
        }
        let commit_rev = format!("{sha}^{{commit}}");
        if self.read_ref(location, &commit_rev).is_none() {
            return json!({ "changed": false, "reason": "commit-missing" });
        }
        if let Some(prev) = tracking_sha {
            let is_anc = prev == sha
                || exec_git_accepted(location, &["merge-base", prev, sha], &[1])
                    .map(|out| out.trim().eq_ignore_ascii_case(prev))
                    .unwrap_or(false);
            if !is_anc {
                return json!({ "changed": false, "reason": "not-fast-forward" });
            }
        }
        let zero = "0".repeat(sha.len());
        let old_val = tracking_sha.unwrap_or(&zero);
        if exec_git(
            location,
            &["update-ref", "-m", reflog_msg, tracking_ref, sha, old_val],
        )
        .is_err()
        {
            return json!({ "changed": false, "reason": "error" });
        }
        json!({
            "changed": true,
            "action": "fast-forwarded",
            "trackingRef": tracking_ref,
            "from": tracking_sha,
            "to": sha,
        })
    }

    pub(super) fn handle_git_delete_branch(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let branch = required_str(payload, "branch")?;
        let force = payload
            .get("force")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let remote = payload.get("remote").and_then(Value::as_str);
        let expected_owner_token = payload.get("expectedOwnerToken").and_then(Value::as_str);

        if let Some(remote_name) = remote {
            let opts = GitExecOptions {
                timeout: GIT_NETWORK_TIMEOUT,
                ..GitExecOptions::default()
            };
            exec_git_opts(&location, &["push", remote_name, "--delete", branch], &opts)?;
            let remote_ref = format!("refs/remotes/{remote_name}/{branch}");
            let _ = exec_git(&location, &["update-ref", "-d", &remote_ref]);
            return Ok(Value::Null);
        }

        if let Some(token) = expected_owner_token {
            self.assert_worktree_owner(&location, branch, token)?;
            if !self.branch_exists(&location, branch)? {
                self.clear_worktree_branch_metadata(&location, branch);
                return Ok(Value::Null);
            }
        }
        self.delete_branch_with_prune_retry(&location, branch, force)?;
        Ok(Value::Null)
    }

    pub(super) fn handle_git_switch_branch(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let branch = required_str(payload, "branch")?;
        let create_new = payload
            .get("createNew")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if create_new {
            exec_git(&location, &["switch", "-c", branch])?;
        } else {
            exec_git(&location, &["switch", branch])?;
        }
        let status_out = exec_git_opts(
            &location,
            &["status", "--porcelain=v2", "-b"],
            &GitExecOptions {
                timeout: GIT_STATUS_TIMEOUT,
                ..GitExecOptions::default()
            },
        )?;
        let parsed = parse_status_porcelain_v2(&status_out);
        Ok(json!({
            "branch": branch,
            "created": create_new,
            "tracking": parsed.tracking,
            "ahead": parsed.ahead,
            "behind": parsed.behind,
        }))
    }

    pub(super) fn pull_internal(
        &self,
        location: &ProjectLocation,
        remote: &str,
        rebase: bool,
        preserve_local_changes: bool,
    ) -> Result<(), String> {
        let opts = GitExecOptions {
            timeout: GIT_NETWORK_TIMEOUT,
            ..GitExecOptions::default()
        };
        let mode_flag = if rebase { "--rebase" } else { "--no-rebase" };
        if !preserve_local_changes {
            exec_git_opts(location, &["pull", mode_flag, remote], &opts)?;
            return Ok(());
        }
        let msg = format!("Poracode: before pull from {remote}");
        let stash_sha = self.push_transfer_stash(location, &msg)?;
        if let Err(err) = exec_git_opts(location, &["pull", mode_flag, remote], &opts) {
            if stash_sha.is_some() {
                return Err(format!("{err}\nYour local changes remain safely stashed."));
            }
            return Err(err);
        }
        if let Some(sha) = stash_sha {
            if !self.apply_stash_into(location, &sha) {
                return Err(
                    "Re-applying local changes produced conflicts. Your local changes remain safely stashed."
                        .to_owned(),
                );
            }
            self.drop_stash_by_sha(location, &sha);
        }
        Ok(())
    }

    pub(super) fn push_internal(
        &self,
        location: &ProjectLocation,
        remote: &str,
        branch: Option<&str>,
        set_upstream: bool,
    ) -> Result<(), String> {
        let mut owned_branch = branch.map(str::to_owned);
        if set_upstream && owned_branch.is_none() {
            owned_branch = self.get_current_branch(location);
        }
        let mut args = vec!["push"];
        if set_upstream {
            args.push("--set-upstream");
        }
        args.push(remote);
        if let Some(ref b) = owned_branch {
            args.push(b.as_str());
        }
        exec_git_opts(
            location,
            &args,
            &GitExecOptions {
                timeout: GIT_NETWORK_TIMEOUT,
                ..GitExecOptions::default()
            },
        )?;
        Ok(())
    }

    pub(super) fn handle_git_pull(&self, payload: &Value, rebase: bool) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let remote = payload
            .get("remote")
            .and_then(Value::as_str)
            .unwrap_or("origin");
        let preserve = payload
            .get("preserveLocalChanges")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.pull_internal(&location, remote, rebase, preserve)?;
        Ok(Value::Null)
    }

    pub(super) fn handle_git_push(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let remote = payload
            .get("remote")
            .and_then(Value::as_str)
            .unwrap_or("origin");
        let branch = payload.get("branch").and_then(Value::as_str);
        let set_upstream = payload
            .get("setUpstream")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.push_internal(&location, remote, branch, set_upstream)?;
        Ok(Value::Null)
    }

    pub(super) fn handle_git_sync(&self, payload: &Value, rebase: bool) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let remote = payload
            .get("remote")
            .and_then(Value::as_str)
            .unwrap_or("origin");
        self.fetch_internal(&location, remote, false)?;
        let status = self.get_status_internal(&location, "full")?;
        let mut pulled = false;
        let mut pushed = false;
        if status.behind > 0 {
            self.pull_internal(&location, remote, rebase, false)?;
            pulled = true;
        }
        let after_pull = if pulled {
            self.get_status_internal(&location, "full")?
        } else {
            status
        };
        if after_pull.ahead > 0 {
            self.push_internal(&location, remote, None, false)?;
            pushed = true;
        }
        Ok(json!({ "pulled": pulled, "pushed": pushed }))
    }

    pub(super) fn reapply_pull_stash(
        &self,
        location: &ProjectLocation,
        stash_commit: &str,
    ) -> StashReapplyOutcome {
        let Ok(list) = exec_git(location, &["stash", "list", "--format=%H"]) else {
            return StashReapplyOutcome::Failed;
        };
        let target_lower = stash_commit.to_lowercase();
        let Some(index) = list
            .lines()
            .position(|line| line.trim().to_lowercase() == target_lower)
        else {
            return StashReapplyOutcome::Missing;
        };
        let stash_ref = format!("stash@{{{index}}}");
        let opts = GitExecOptions {
            timeout: GIT_HOOK_TIMEOUT,
            ..GitExecOptions::default()
        };
        match exec_git_detailed(location, &["stash", "pop", &stash_ref], &opts) {
            Ok(_) => StashReapplyOutcome::Reapplied,
            Err(err) => {
                let detail = format!("{}\n{}", err.message, err.stdout);
                if detail.contains("CONFLICT") || detail.contains("Merge conflict") {
                    StashReapplyOutcome::Conflict(extract_conflict_files(&detail))
                } else {
                    StashReapplyOutcome::Failed
                }
            }
        }
    }

    pub(super) fn handle_git_merge_to_source(&self, payload: &Value) -> Result<Value, String> {
        let repo_location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let worktree_location: ProjectLocation = parse_field(payload, "worktreeLocation")?;
        let worktree_branch = required_str(payload, "worktreeBranch")?;
        let source_branch = required_str(payload, "sourceBranch")?;
        let expected_commit = payload
            .get("expectedWorktreeCommit")
            .and_then(Value::as_str);

        let merge_target_owned = expected_commit
            .map(str::to_lowercase)
            .unwrap_or_else(|| worktree_branch.to_owned());

        if let Some(expected) = expected_commit {
            self.validate_expected_worktree_commit(&worktree_location, worktree_branch, expected)?;
        }

        let source_ref = format!("refs/heads/{source_branch}^{{commit}}");
        let target_ref = format!("{merge_target_owned}^{{commit}}");
        let source_tip = exec_git(&repo_location, &["rev-parse", "--verify", &source_ref])
            .ok()
            .map(|s| s.trim().to_owned());
        let worktree_tip = exec_git(&repo_location, &["rev-parse", "--verify", &target_ref])
            .ok()
            .map(|s| s.trim().to_owned());

        let can_ff = match (&source_tip, &worktree_tip) {
            (Some(st), Some(wt)) => {
                exec_git(&repo_location, &["merge-base", "--is-ancestor", st, wt]).is_ok()
            }
            _ => false,
        };

        if can_ff {
            if let Some(source_loc) =
                self.find_worktree_for_branch(&repo_location, source_branch)?
            {
                self.ensure_worktree_clean_for_merge(&source_loc, source_branch)?;
                exec_git(&source_loc, &["merge", "--ff-only", &merge_target_owned])?;
                let new_commit = exec_git(&source_loc, &["rev-parse", "HEAD"])?
                    .trim()
                    .to_owned();
                return Ok(json!({
                    "merged": true,
                    "fastForward": true,
                    "newSourceCommit": new_commit,
                }));
            }
            let (Some(st), Some(wt)) = (source_tip, worktree_tip) else {
                return Err("Failed to resolve branch tips for fast-forward merge.".to_owned());
            };
            let ref_name = format!("refs/heads/{source_branch}");
            exec_git(&repo_location, &["update-ref", &ref_name, &wt, &st])?;
            return Ok(json!({
                "merged": true,
                "fastForward": true,
                "newSourceCommit": wt,
            }));
        }

        if let Some(source_loc) = self.find_worktree_for_branch(&repo_location, source_branch)? {
            if let Err(err) = self.ensure_worktree_clean_for_merge(&source_loc, source_branch) {
                return Ok(json!({
                    "merged": false,
                    "fastForward": false,
                    "newSourceCommit": "",
                    "error": err,
                }));
            }
            return Ok(self.merge_branch_into_source_location(&source_loc, &merge_target_owned));
        }

        let temp_name = format!(
            "_merge-temp-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        );
        let temp_path = compute_default_worktree_path(
            self.worktree_home(),
            &repo_location,
            &temp_name,
            None,
            false,
        )?;
        ensure_worktree_parent_exists(&repo_location, &temp_path)?;
        let outcome = match exec_git(
            &repo_location,
            &["worktree", "add", &temp_path, source_branch],
        ) {
            Ok(_) => {
                let temp_loc = repo_location.with_worktree_path(&temp_path);
                self.merge_branch_into_source_location(&temp_loc, &merge_target_owned)
            }
            Err(err) => json!({
                "merged": false,
                "fastForward": false,
                "newSourceCommit": "",
                "error": err,
            }),
        };
        let _ = exec_git(
            &repo_location,
            &["worktree", "remove", "--force", &temp_path],
        );
        Ok(outcome)
    }

    pub(super) fn merge_branch_into_source_location(
        &self,
        location: &ProjectLocation,
        merge_target: &str,
    ) -> Value {
        let opts = GitExecOptions {
            timeout: GIT_HOOK_TIMEOUT,
            ..GitExecOptions::default()
        };
        match exec_git_detailed(
            location,
            &["merge", merge_target, "--no-edit", "--no-ff"],
            &opts,
        ) {
            Ok(_) => {
                let new_commit = exec_git(location, &["rev-parse", "HEAD"])
                    .map(|s| s.trim().to_owned())
                    .unwrap_or_default();
                json!({
                    "merged": true,
                    "fastForward": false,
                    "newSourceCommit": new_commit,
                })
            }
            Err(err) => {
                let detail = format!("{}\n{}", err.message, err.stdout);
                if detail.contains("CONFLICT") || detail.contains("Merge conflict") {
                    let _ = exec_git(location, &["merge", "--abort"]);
                    return json!({
                        "merged": false,
                        "fastForward": false,
                        "newSourceCommit": "",
                        "error": "Merge conflicts occurred.",
                        "conflictFiles": extract_conflict_files(&detail),
                    });
                }
                json!({
                    "merged": false,
                    "fastForward": false,
                    "newSourceCommit": "",
                    "error": err.message,
                })
            }
        }
    }

    pub(super) fn find_worktree_for_branch(
        &self,
        repo_location: &ProjectLocation,
        branch: &str,
    ) -> Result<Option<ProjectLocation>, String> {
        let raw = exec_git(repo_location, &["worktree", "list", "--porcelain"])?;
        let worktrees = parse_worktree_list_output(&raw, repo_location);
        Ok(worktrees
            .into_iter()
            .find(|wt| wt.branch == branch)
            .map(|wt| repo_location.with_worktree_path(&wt.path)))
    }

    pub(super) fn ensure_worktree_clean_for_merge(
        &self,
        location: &ProjectLocation,
        source_branch: &str,
    ) -> Result<(), String> {
        let current = self.get_current_branch(location).unwrap_or_default();
        if current != source_branch {
            return Err(format!(
                "Expected source branch '{source_branch}', found '{}'.",
                if current.is_empty() {
                    "detached HEAD"
                } else {
                    &current
                }
            ));
        }
        if self.has_local_changes(location)? {
            return Err(format!(
                "Source branch '{source_branch}' at {} has uncommitted changes.",
                location.fs_path()
            ));
        }
        Ok(())
    }

    pub(super) fn validate_expected_worktree_commit(
        &self,
        worktree_location: &ProjectLocation,
        worktree_branch: &str,
        expected_commit: &str,
    ) -> Result<(), String> {
        if self.has_local_changes(worktree_location)? {
            return Err(format!(
                "Worktree at {} has uncommitted changes.",
                worktree_location.fs_path()
            ));
        }
        let current = self
            .get_current_branch(worktree_location)
            .unwrap_or_default();
        if current != worktree_branch {
            return Err(format!(
                "Expected worktree branch '{worktree_branch}', found '{}'.",
                if current.is_empty() {
                    "detached HEAD"
                } else {
                    &current
                }
            ));
        }
        let expected = expected_commit.to_lowercase();
        let head_commit = exec_git(
            worktree_location,
            &["rev-parse", "--verify", "HEAD^{commit}"],
        )?
        .trim()
        .to_lowercase();
        if head_commit != expected {
            return Err(format!(
                "Expected worktree HEAD {expected}, found {head_commit}."
            ));
        }
        let branch_ref = format!("refs/heads/{worktree_branch}^{{commit}}");
        let branch_commit = exec_git(worktree_location, &["rev-parse", "--verify", &branch_ref])?
            .trim()
            .to_lowercase();
        if branch_commit != expected {
            return Err(format!(
                "Expected branch {worktree_branch} at {expected}, found {branch_commit}."
            ));
        }
        Ok(())
    }

    pub(super) fn handle_git_pull_from_source(&self, payload: &Value) -> Result<Value, String> {
        let worktree_location: ProjectLocation = parse_field(payload, "worktreeLocation")?;
        let source_branch = required_str(payload, "sourceBranch")?;
        let preserve = payload
            .get("preserveLocalChanges")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        if self.has_local_changes(&worktree_location)? {
            if !preserve {
                return Ok(json!({
                    "merged": false,
                    "fastForward": false,
                    "needsStash": true,
                    "error": format!("Local changes would be overwritten by pulling from {source_branch}."),
                }));
            }
            if let Some(failure) = self.fetch_pull_source(&worktree_location, source_branch) {
                return Ok(failure);
            }
            let msg = format!("Poracode: before pull from {source_branch}");
            exec_git(&worktree_location, &["stash", "push", "-u", "-m", &msg])?;
            let stash_commit = exec_git(&worktree_location, &["rev-parse", "refs/stash"])?
                .trim()
                .to_lowercase();
            let res = self.pull_from_source_clean(&worktree_location, source_branch);
            let merged = res.get("merged").and_then(Value::as_bool).unwrap_or(false);
            if !merged {
                let mut out = res;
                if let Some(map) = out.as_object_mut() {
                    map.insert("stashPreserved".to_owned(), json!(true));
                    map.insert("stashCommit".to_owned(), json!(stash_commit));
                    if !map.contains_key("error") {
                        map.insert(
                            "error".to_owned(),
                            json!("Your local changes remain safely stashed."),
                        );
                    }
                }
                return Ok(out);
            }
            let opts = GitExecOptions {
                timeout: GIT_HOOK_TIMEOUT,
                ..GitExecOptions::default()
            };
            if let Err(err) = exec_git_detailed(&worktree_location, &["stash", "pop"], &opts) {
                let detail = format!("{}\n{}", err.message, err.stdout);
                return Ok(json!({
                    "merged": false,
                    "fastForward": res.get("fastForward").and_then(Value::as_bool).unwrap_or(false),
                    "conflicting": true,
                    "reapplyConflicting": true,
                    "stashPreserved": true,
                    "stashCommit": stash_commit,
                    "error": "Re-applying local changes produced conflicts.",
                    "conflictFiles": extract_conflict_files(&detail),
                }));
            }
            return Ok(res);
        }

        if let Some(failure) = self.fetch_pull_source(&worktree_location, source_branch) {
            return Ok(failure);
        }
        Ok(self.pull_from_source_clean(&worktree_location, source_branch))
    }

    /// Bring the source branch up to date before anything local is stashed or
    /// merged. Returns the reply for a failure: merging the last known remote
    /// branch would look like a successful pull of outdated work.
    fn fetch_pull_source(&self, location: &ProjectLocation, source_branch: &str) -> Option<Value> {
        let err = self.fetch_internal(location, "origin", true).err()?;
        self.resolve_source_ref(location, source_branch)
            .starts_with("origin/")
            .then(|| json!({ "merged": false, "fastForward": false, "error": err }))
    }

    pub(super) fn pull_from_source_clean(
        &self,
        location: &ProjectLocation,
        source_branch: &str,
    ) -> Value {
        let source_ref = self.resolve_source_ref(location, source_branch);
        let can_ff = exec_git(
            location,
            &["merge-base", "--is-ancestor", "HEAD", &source_ref],
        )
        .is_ok();
        if can_ff {
            return match exec_git(location, &["merge", "--ff-only", &source_ref]) {
                Ok(_) => json!({ "merged": true, "fastForward": true }),
                Err(err) => json!({ "merged": false, "fastForward": false, "error": err }),
            };
        }
        let opts = GitExecOptions {
            timeout: GIT_HOOK_TIMEOUT,
            ..GitExecOptions::default()
        };
        match exec_git_detailed(
            location,
            &["merge", &source_ref, "--no-ff", "--no-edit"],
            &opts,
        ) {
            Ok(_) => json!({ "merged": true, "fastForward": false }),
            Err(err) => {
                let detail = format!("{}\n{}", err.message, err.stdout);
                if detail.contains("CONFLICT") || detail.contains("Merge conflict") {
                    json!({
                        "merged": false,
                        "fastForward": false,
                        "conflicting": true,
                        "error": "Merge conflicts occurred.",
                        "conflictFiles": extract_conflict_files(&detail),
                    })
                } else {
                    json!({
                        "merged": false,
                        "fastForward": false,
                        "error": err.message,
                    })
                }
            }
        }
    }

    pub(super) fn handle_git_abort_merge(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "worktreeLocation")?;
        let reapply_stash = payload.get("reapplyStashCommit").and_then(Value::as_str);
        exec_git(&location, &["merge", "--abort"])?;
        let mut out = Map::new();
        if let Some(stash_sha) = reapply_stash {
            match self.reapply_pull_stash(&location, stash_sha) {
                StashReapplyOutcome::Reapplied => {
                    out.insert("stashReapplied".to_owned(), json!(true));
                }
                _ => {
                    out.insert("stashPreserved".to_owned(), json!(true));
                }
            }
        }
        Ok(Value::Object(out))
    }

    pub(super) fn handle_git_finish_merge(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "worktreeLocation")?;
        let reapply_stash = payload.get("reapplyStashCommit").and_then(Value::as_str);
        let opts = GitExecOptions {
            timeout: GIT_HOOK_TIMEOUT,
            ..GitExecOptions::default()
        };
        if let Err(err) = exec_git_opts(&location, &["commit", "--no-edit"], &opts) {
            return Ok(json!({ "success": false, "error": err }));
        }
        let mut out = Map::new();
        out.insert("success".to_owned(), json!(true));
        if let Some(stash_sha) = reapply_stash {
            match self.reapply_pull_stash(&location, stash_sha) {
                StashReapplyOutcome::Reapplied => {
                    out.insert("stashReapplied".to_owned(), json!(true));
                }
                StashReapplyOutcome::Conflict(files) => {
                    out.insert("reapplyConflicting".to_owned(), json!(true));
                    out.insert("stashPreserved".to_owned(), json!(true));
                    out.insert("conflictFiles".to_owned(), json!(files));
                }
                StashReapplyOutcome::Missing | StashReapplyOutcome::Failed => {
                    out.insert("stashPreserved".to_owned(), json!(true));
                }
            }
        }
        Ok(Value::Object(out))
    }
}

pub(super) enum StashReapplyOutcome {
    Reapplied,
    Conflict(Vec<String>),
    Missing,
    Failed,
}

pub(super) fn same_repository_identity(
    host_a: &str,
    repo_a: &str,
    host_b: &str,
    repo_b: &str,
) -> bool {
    let auth = |v: &str| -> Option<String> {
        let candidate = if v.contains("://") {
            v.to_owned()
        } else {
            format!("https://{v}")
        };
        let u = Url::parse(&candidate).ok()?;
        let h = u.host_str()?.to_lowercase();
        Some(match u.port() {
            Some(p) => format!("{h}:{p}"),
            None => h,
        })
    };
    let norm_repo = |v: &str| -> String {
        let trimmed = v.to_lowercase();
        let trimmed = trimmed.trim_matches('/');
        trimmed.strip_suffix(".git").unwrap_or(trimmed).to_owned()
    };
    match (auth(host_a), auth(host_b)) {
        (Some(a), Some(b)) => a == b && norm_repo(repo_a) == norm_repo(repo_b),
        _ => false,
    }
}

/// Git, Git Credential Manager and SSH fail instead of opening a dialog or
/// reading a terminal. An SSH command the user chose is left as it is.
fn unattended_env(location: &ProjectLocation) -> Vec<(&'static str, &'static str)> {
    let mut env = vec![
        ("GIT_TERMINAL_PROMPT", "0"),
        ("GCM_INTERACTIVE", "never"),
        // An empty askpass also stops `core.askPass` and `SSH_ASKPASS`.
        ("GIT_ASKPASS", ""),
        ("SSH_ASKPASS_REQUIRE", "never"),
    ];
    let chosen = ["GIT_SSH_COMMAND", "GIT_SSH"];
    let in_env = chosen.iter().any(|key| {
        std::env::var_os(key).is_some()
            || shell_env::for_command(location, &["fetch"])
                .is_some_and(|env| env.contains_key(*key))
    });
    let configured = exec_git(location, &["config", "--get", "core.sshCommand"]).is_ok();
    if !in_env && !configured {
        env.push(("GIT_SSH_COMMAND", "ssh -oBatchMode=yes"));
    }
    env
}
