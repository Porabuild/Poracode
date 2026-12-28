//! Creating, listing and removing worktrees.

use super::*;

/// A checked request for one worktree.
pub(super) struct NewWorktree<'a> {
    pub location: &'a ProjectLocation,
    pub path: &'a str,
    pub branch: Option<&'a str>,
    pub create_branch: bool,
    /// Resolved: a ref or a commit.
    pub start_point: Option<&'a str>,
    /// Recorded as the branch the new one came from.
    pub source_branch: Option<&'a str>,
    pub owner_token: Option<&'a str>,
    pub copy_patterns: &'a [String],
    pub transfer_uncommitted: bool,
    pub keep_changes_in_source: bool,
}

impl GitWorkspaceService {
    pub(super) fn list_worktrees_internal(
        &self,
        location: &ProjectLocation,
    ) -> Result<Vec<GitWorktreeInfo>, String> {
        let raw = exec_git(location, &["worktree", "list", "--porcelain"])?;
        Ok(parse_worktree_list_output(&raw, location))
    }

    pub(super) fn handle_git_list_worktrees(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let worktrees = self.list_worktrees_internal(&location)?;
        Ok(json!({ "worktrees": worktrees }))
    }

    pub(super) fn ref_resolves(&self, location: &ProjectLocation, rev: &str) -> bool {
        exec_git(location, &["rev-parse", "--verify", "--quiet", rev]).is_ok()
    }

    pub(super) fn resolve_start_point_ref(
        &self,
        location: &ProjectLocation,
        start_point: &str,
    ) -> String {
        if self.ref_resolves(location, start_point) {
            return start_point.to_owned();
        }
        let Ok(remotes_raw) = exec_git_opts(
            location,
            &["remote"],
            &GitExecOptions {
                timeout: GIT_STATUS_TIMEOUT,
                ..GitExecOptions::default()
            },
        ) else {
            return start_point.to_owned();
        };
        let mut matching = Vec::new();
        for remote in remotes_raw.lines().map(str::trim).filter(|s| !s.is_empty()) {
            let candidate_ref = format!("refs/remotes/{remote}/{start_point}");
            if self.ref_resolves(location, &candidate_ref) {
                matching.push(remote.to_owned());
            }
        }
        if matching.len() == 1 {
            return format!("{}/{start_point}", matching[0]);
        }
        if matching.iter().any(|r| r == "origin") {
            return format!("origin/{start_point}");
        }
        start_point.to_owned()
    }

    pub(super) fn validate_frozen_source_branch(
        &self,
        location: &ProjectLocation,
        source_branch: &str,
        start_point: Option<&str>,
    ) -> Result<String, String> {
        let Some(sp) = start_point.filter(|s| is_full_commit_oid(s)) else {
            return Err("A frozen worktree source requires a full commit hash".to_owned());
        };
        if !self.branch_exists(location, source_branch)? {
            return Err(format!(
                "Frozen worktree source is not a local branch: {source_branch}"
            ));
        }
        let source_ref = format!("refs/heads/{source_branch}^{{commit}}");
        let start_ref = format!("{sp}^{{commit}}");
        let source_commit = exec_git(location, &["rev-parse", "--verify", &source_ref])?;
        let start_commit = exec_git(location, &["rev-parse", "--verify", &start_ref])?;
        if source_commit.trim() != start_commit.trim() {
            return Err(format!(
                "Source branch {source_branch} moved before the worktree was created"
            ));
        }
        Ok(source_branch.to_owned())
    }

    pub(super) fn write_worktree_source_branch_strict(
        &self,
        location: &ProjectLocation,
        branch: &str,
        source_branch: &str,
    ) -> Result<(), String> {
        let key = format!("branch.{branch}.poracodeSource");
        self.write_worktree_config(location, &["config", &key, source_branch], &[])
    }

    pub(super) fn write_worktree_owner_strict(
        &self,
        location: &ProjectLocation,
        branch: &str,
        owner_token: &str,
    ) -> Result<(), String> {
        let key = format!("branch.{branch}.poracodeOwner");
        self.write_worktree_config(location, &["config", &key, owner_token], &[])
    }

    pub(super) fn prepare_owned_branch(
        &self,
        location: &ProjectLocation,
        branch: &str,
        start_point: &str,
        source_branch: &str,
        owner_token: &str,
    ) -> Result<(), String> {
        let branch_ref = format!("refs/heads/{branch}");
        let zero_oid = "0".repeat(start_point.len());
        let reflog_msg = format!("{WORKTREE_OWNER_REFLOG_PREFIX}{owner_token}");
        exec_git(
            location,
            &[
                "update-ref",
                "--create-reflog",
                "-m",
                &reflog_msg,
                &branch_ref,
                start_point,
                &zero_oid,
            ],
        )?;
        if let Err(err) = self
            .write_worktree_owner_strict(location, branch, owner_token)
            .and_then(|()| {
                self.write_worktree_source_branch_strict(location, branch, source_branch)
            })
        {
            if let Err(rollback_err) = self.delete_branch_with_prune_retry(location, branch, true) {
                return Err(format!(
                    "Failed to record owned branch metadata: {err}. Rollback left branch {branch}: {rollback_err}"
                ));
            }
            return Err(err);
        }
        Ok(())
    }

    pub(super) fn copy_ignored_files_into_worktree(
        &self,
        location: &ProjectLocation,
        worktree_path: &str,
        patterns: &[String],
    ) {
        if patterns.is_empty() {
            return;
        }
        let Ok(raw) = exec_git(
            location,
            &[
                "ls-files",
                "-z",
                "--others",
                "--ignored",
                "--exclude-standard",
                "--directory",
            ],
        ) else {
            return;
        };
        let normalized_patterns: Vec<String> = patterns
            .iter()
            .map(|p| p.trim_end_matches('/').to_owned())
            .filter(|p| !p.is_empty())
            .collect();
        if normalized_patterns.is_empty() {
            return;
        }
        let matcher = compile_glob_matcher(&normalized_patterns, true);
        let source_root = PathBuf::from(location.fs_path());
        let dest_root = location.host_path(worktree_path);
        for entry in raw.split('\0').filter(|s| !s.is_empty()) {
            let trimmed = entry.trim_end_matches('/');
            if !matcher(&to_forward_slash(trimmed)) {
                continue;
            }
            let forward = to_forward_slash(trimmed);
            if forward.split('/').any(|seg| seg == "node_modules") {
                continue;
            }
            let src = source_root.join(trimmed);
            let dst = dest_root.join(trimmed);
            if let Err(err) = copy_dir_recursive_no_overwrite(&src, &dst) {
                eprintln!("poracode-hostd: ignored file not copied into worktree: {err}");
            }
        }
    }

    pub(super) fn handle_git_add_worktree(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let explicit_path = payload.get("path").and_then(Value::as_str);
        let branch = payload.get("branch").and_then(Value::as_str);
        let create_branch = payload
            .get("createBranch")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let start_point = payload.get("startPoint").and_then(Value::as_str);
        let source_branch_override = payload.get("sourceBranch").and_then(Value::as_str);
        let owner_token = payload.get("ownerToken").and_then(Value::as_str);
        let worktree_root = payload.get("worktreeRoot").and_then(Value::as_str);
        let worktree_omit_repo_dir = payload
            .get("worktreeOmitRepoDir")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let copy_ignored_patterns: Vec<String> = payload
            .get("copyIgnoredPatterns")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let transfer_uncommitted = payload
            .get("transferUncommitted")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let keep_changes_in_source = payload
            .get("keepChangesInSource")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        if owner_token.is_some() && source_branch_override.is_none() {
            return Err("A worktree owner requires a frozen branch source".to_owned());
        }

        let resolved_path = match explicit_path {
            Some(p) if !p.is_empty() => p.to_owned(),
            _ => match branch {
                Some(b) if !b.is_empty() => compute_default_worktree_path(
                    self.worktree_home(),
                    &location,
                    b,
                    worktree_root,
                    worktree_omit_repo_dir,
                )?,
                _ => {
                    return Err(
                        "Cannot create a default worktree path without a branch name".to_owned(),
                    );
                }
            },
        };
        ensure_worktree_parent_exists(&location, &resolved_path)?;

        let resolved_start_point = match start_point {
            Some(sp) if create_branch => Some(self.resolve_start_point_ref(&location, sp)),
            Some(sp) => Some(sp.to_owned()),
            None => None,
        };
        let validated_source_branch = match source_branch_override {
            Some(sb) => {
                if !create_branch {
                    return Err(
                        "A frozen source branch requires createBranch to be true.".to_owned()
                    );
                }
                if branch.is_none_or(|b| b.trim().is_empty()) {
                    return Err("A frozen source branch requires a new branch name.".to_owned());
                }
                Some(self.validate_frozen_source_branch(
                    &location,
                    sb,
                    resolved_start_point.as_deref(),
                )?)
            }
            None => None,
        };

        self.add_worktree(NewWorktree {
            location: &location,
            path: &resolved_path,
            branch,
            create_branch,
            start_point: resolved_start_point.as_deref(),
            source_branch: validated_source_branch.as_deref(),
            owner_token,
            copy_patterns: &copy_ignored_patterns,
            transfer_uncommitted,
            keep_changes_in_source,
        })
    }

    /// Adds one worktree. The caller has checked the request.
    pub(super) fn add_worktree(&self, new: NewWorktree<'_>) -> Result<Value, String> {
        let NewWorktree {
            location,
            path: resolved_path,
            branch,
            create_branch,
            start_point: resolved_start_point,
            source_branch: validated_source_branch,
            owner_token,
            copy_patterns: copy_ignored_patterns,
            transfer_uncommitted,
            keep_changes_in_source,
        } = new;
        self.with_repo_lock(location, || {
            let owned_branch_prepared = owner_token.is_some();
            if let Some(token) = owner_token {
                let (Some(b), true, Some(sp), Some(sb)) = (
                    branch,
                    create_branch,
                    resolved_start_point,
                    validated_source_branch,
                ) else {
                    return Err("A worktree owner requires a frozen branch source".to_owned());
                };
                self.prepare_owned_branch(location, b, sp, sb, token)?;
            }

            let carry_changes = transfer_uncommitted && self.has_local_changes(location)?;
            let stash_sha = if carry_changes {
                let verb = if keep_changes_in_source {
                    "copy"
                } else {
                    "move"
                };
                let target_label = branch.unwrap_or(resolved_path);
                let msg = format!("Poracode: {verb} changes to {target_label}");
                self.push_transfer_stash(location, &msg)?
            } else {
                None
            };

            let mut args: Vec<&str> = vec!["worktree", "add"];
            if create_branch
                && let Some(b) = branch
                && !owned_branch_prepared
            {
                args.extend(["--no-track", "-b", b, resolved_path]);
                if let Some(sp) = resolved_start_point {
                    args.push(sp);
                }
            } else {
                args.push(resolved_path);
                if let Some(b) = branch {
                    args.push(b);
                }
            }

            let add_opts = GitExecOptions {
                timeout: GIT_WORKTREE_ADD_TIMEOUT,
                ..GitExecOptions::default()
            };
            if let Err(err) = exec_git_opts(location, &args, &add_opts) {
                if let Some(ref sha) = stash_sha {
                    self.restore_source_stash(location, sha);
                }
                if owned_branch_prepared
                    && let Some(b) = branch
                    && let Err(rb_err) = self.delete_branch_with_prune_retry(location, b, true)
                {
                    return Err(format!(
                        "Failed to create owned worktree: {err}. Rollback left branch {b}: {rb_err}"
                    ));
                }
                return Err(err);
            }

            repository_set::mark_worktree(location, resolved_path);

            let mut changes_transferred: Option<bool> = None;
            if let Some(ref sha) = stash_sha {
                let wt_loc = location.with_worktree_path(resolved_path);
                let applied = self.apply_stash_into(&wt_loc, sha);
                changes_transferred = Some(applied);
                if keep_changes_in_source {
                    self.restore_source_stash(location, sha);
                } else if applied {
                    self.drop_stash_by_sha(location, sha);
                }
            }

            if create_branch
                && let Some(b) = branch
                && !owned_branch_prepared
            {
                let source_branch = validated_source_branch
                    .or(resolved_start_point)
                    .map(str::to_owned)
                    .or_else(|| self.get_current_branch(location));
                if let Some(ref sb) = source_branch
                    && sb != b
                {
                    if validated_source_branch.is_some() {
                        if let Err(meta_err) =
                            self.write_worktree_source_branch_strict(location, b, sb)
                        {
                            // The wording is the message catalog's
                            // `experiment.worktree.sourceMetadataRollbackFailed`.
                            let mut left = Vec::new();
                            if let Err(error) = exec_git(
                                location,
                                &["worktree", "remove", "--force", resolved_path],
                            ) {
                                left.push(format!("worktree at {resolved_path}: {error}"));
                            }
                            if let Err(error) =
                                self.delete_branch_with_prune_retry(location, b, true)
                            {
                                left.push(format!("branch {b}: {error}"));
                            }
                            return Err(if left.is_empty() {
                                meta_err
                            } else {
                                format!(
                                    "Failed to record frozen source metadata: {meta_err}. Rollback left {}",
                                    left.join("; ")
                                )
                            });
                        }
                    } else {
                        let _ = self.write_worktree_source_branch_strict(location, b, sb);
                    }
                }
                let _ =
                    self.write_worktree_config(location, &["branch", "--unset-upstream", b], &[]);
            }

            if !copy_ignored_patterns.is_empty() {
                self.copy_ignored_files_into_worktree(
                    location,
                    resolved_path,
                    copy_ignored_patterns,
                );
            }

            let mut obj = Map::new();
            obj.insert("path".to_owned(), json!(resolved_path));
            if let Some(ct) = changes_transferred {
                obj.insert("changesTransferred".to_owned(), json!(ct));
            }
            Ok(Value::Object(obj))
        })
    }

    #[cfg(windows)]
    pub(super) fn wake_removal_worker(&self) -> Result<(), String> {
        let mut worker = self
            .removal_worker
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(tx) = worker.as_ref()
            && tx.send(()).is_ok()
        {
            return Ok(());
        }
        let root = self.base_dir.join(PENDING_WORKTREE_REMOVALS);
        let (tx, rx) = mpsc::channel();
        thread::Builder::new()
            .name("worktree-removal".into())
            .spawn(move || {
                let mut delay = Duration::from_millis(250);
                loop {
                    if Self::retry_worktree_removals(&root) {
                        match rx.recv_timeout(delay) {
                            Err(RecvTimeoutError::Disconnected) => return,
                            Err(RecvTimeoutError::Timeout) => {
                                delay = (delay * 2).min(Duration::from_secs(30));
                                continue;
                            }
                            Ok(()) => {}
                        }
                    } else if rx.recv().is_err() {
                        return;
                    }
                    delay = Duration::from_millis(250);
                }
            })
            .map_err(|err| err.to_string())?;
        *worker = Some(tx);
        Ok(())
    }

    #[cfg(windows)]
    pub(super) fn remove_windows_remnants(
        path: &Path,
        original: (u64, u64),
    ) -> std::io::Result<bool> {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        use windows::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };

        // Deny renames until all recursive operations are done. Only the final,
        // nonrecursive rmdir needs to run without this handle.
        let pin = fs::OpenOptions::new()
            .read(true)
            .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
            .custom_flags((FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).0)
            .open(path)?;
        if directory_identity(path).map_err(std::io::Error::other)? != original {
            return Ok(false);
        }
        match fs::symlink_metadata(path.join(".git")) {
            Ok(_) => return Ok(false),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        for item in fs::read_dir(path)? {
            let item = item?;
            let attrs = item.metadata()?.file_attributes();
            if attrs & FILE_ATTRIBUTE_DIRECTORY.0 == 0 {
                fs::remove_file(item.path())?;
            } else if attrs & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
                fs::remove_dir(item.path())?;
            } else {
                fs::remove_dir_all(item.path())?;
            }
        }
        drop(pin);
        fs::remove_dir(path)?;
        Ok(true)
    }

    #[cfg(windows)]
    pub(super) fn retry_worktree_removals(root: &Path) -> bool {
        if directory_identity(root).is_err() {
            return false;
        }
        let Ok(entries) = fs::read_dir(root) else {
            return true;
        };
        let mut pending = false;
        for entry in entries.flatten() {
            let record = entry.path();
            if record.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let Ok(bytes) = crate::windows_file::at_path(&record).and_then(|_| fs::read(&record))
            else {
                pending = true;
                continue;
            };
            let Ok((path, original)) = serde_json::from_slice::<(PathBuf, (u64, u64))>(&bytes)
            else {
                continue;
            };
            // Only finish the exact directory authorized by the original request.
            // A new checkout can reuse the same name while the host is down.
            if path.is_absolute()
                && path.file_name().is_some()
                && path.try_exists().unwrap_or(true)
                && Self::remove_windows_remnants(&path, original).is_err()
            {
                pending = true;
                continue;
            }
            pending |= fs::remove_file(record).is_err();
        }
        pending
    }

    #[cfg(windows)]
    pub(super) fn defer_worktree_removal(
        &self,
        path: &Path,
        original: (u64, u64),
    ) -> Result<(), String> {
        let root = self.base_dir.join(PENDING_WORKTREE_REMOVALS);
        if !root.is_absolute()
            || !matches!(fs::symlink_metadata(path.join(".git")), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
        {
            return Err(format!(
                "Cannot defer worktree removal at {}.",
                path.display()
            ));
        }
        if !root.exists()
            && let Err(err) = crate::windows_file::create_owner_only_directory(&root)
            && !root.is_dir()
        {
            return Err(err.to_string());
        }
        directory_identity(&root)?;
        let record = root.join(format!("{}.json", Uuid::new_v4()));
        let text = serde_json::to_string(&(path, original)).map_err(|err| err.to_string())?;
        crate::private_file::replace(&record, &text).map_err(|err| err.to_string())?;
        self.wake_removal_worker()
    }

    pub(super) fn remove_worktree_directory(
        &self,
        path: &str,
        original: Option<(u64, u64)>,
    ) -> Result<(), String> {
        let directory = Path::new(path);
        let exists = || {
            directory
                .try_exists()
                .map_err(|err| format!("Cannot inspect {path}: {err}"))
        };
        if !exists()? {
            return Ok(());
        }
        // Git can unregister the worktree before a locked file is released.
        // Never retry a recursive delete against a replacement directory.
        let id = original.ok_or_else(|| format!("Unexpected directory at {path}."))?;
        #[cfg(not(windows))]
        {
            if directory_identity(directory)? != id {
                return Err(format!("Worktree directory changed at {path}."));
            }
            fs::remove_dir_all(directory)
                .map_err(|err| format!("Failed to delete worktree directory {path}: {err}"))?;
        }
        #[cfg(windows)]
        let started = Instant::now();
        #[cfg(windows)]
        loop {
            match Self::remove_windows_remnants(directory, id) {
                Ok(true) => break,
                Ok(false) => return Err(format!("Worktree directory changed at {path}.")),
                Err(err) if matches!(err.raw_os_error(), Some(5 | 32 | 33 | 145)) => {
                    if started.elapsed() >= Duration::from_millis(500) {
                        return self.defer_worktree_removal(directory, id);
                    }
                    thread::sleep(Duration::from_millis(100));
                    if !exists()? {
                        break;
                    }
                }
                Err(err) => {
                    return Err(format!("Failed to delete worktree directory {path}: {err}"));
                }
            }
        }
        Ok(())
    }

    pub(super) fn remove_worktree_internal(
        &self,
        location: &ProjectLocation,
        path: &str,
        force: bool,
        delete_branch: bool,
        expected_branch: Option<&str>,
        expected_owner_token: Option<&str>,
    ) -> Result<(), String> {
        let target_norm = comparable_worktree_path(location, path);
        let mut branch_to_delete: Option<String> = None;
        let mut registered: Option<GitWorktreeInfo> = None;
        let mut listed_ok = false;

        match self.list_worktrees_internal(location) {
            Ok(worktrees) => {
                listed_ok = true;
                registered = worktrees
                    .into_iter()
                    .find(|w| comparable_worktree_path(location, &w.path) == target_norm);
                if let Some(ref wt) = registered {
                    if wt.is_main {
                        return Err("Cannot remove the main worktree.".to_owned());
                    }
                    if let Some(exp) = expected_branch
                        && wt.branch != exp
                    {
                        return Err(format!(
                            "Expected worktree branch {exp}, but found {}",
                            wt.branch
                        ));
                    }
                    if let Some(token) = expected_owner_token {
                        let Some(exp_branch) = expected_branch else {
                            return Err("An expected worktree owner requires a branch".to_owned());
                        };
                        self.assert_worktree_owner(location, exp_branch, token)?;
                    }
                    if delete_branch && !wt.branch.is_empty() && wt.branch != "detached" {
                        branch_to_delete = Some(wt.branch.clone());
                    }
                }
            }
            Err(err) => {
                if force
                    || expected_branch.is_some()
                    || expected_owner_token.is_some()
                    || !delete_branch
                {
                    return Err(err);
                }
            }
        }

        if force && listed_ok && registered.is_none() {
            if !location.is_wsl()
                && Path::new(path)
                    .try_exists()
                    .map_err(|err| err.to_string())?
            {
                return Err(format!("Cannot remove unregistered directory {path}."));
            }
            exec_git(location, &["worktree", "prune"])?;
            return Ok(());
        }

        let local = registered.as_ref().filter(|_| force && !location.is_wsl());
        let mut original = None;
        // Agents and shells are closed before any removal, forced or not.
        if local.is_none()
            && let Some(wt) = &registered
        {
            for path in worktree_process_paths(location, &wt.path) {
                (self.before_worktree_remove)(&path)?;
            }
        }
        if let Some(wt) = local {
            let directory = Path::new(&wt.path);
            if directory.try_exists().map_err(|err| err.to_string())? {
                if !directory.join(".git").is_file() {
                    return Err(format!("Missing worktree marker at {}.", wt.path));
                }
                original = Some(directory_identity(directory)?);
                (self.before_worktree_remove)(&wt.path)?;
                if directory_identity(directory).ok() != original {
                    return Err(format!("Worktree directory changed at {}.", wt.path));
                }
                #[cfg(windows)]
                unlink_all(directory)?;
            }
        }
        let mut remove_args = vec!["worktree", "remove"];
        if force {
            remove_args.extend(["--force", "--force"]);
        }
        remove_args.extend([
            "--",
            registered.as_ref().map_or(path, |wt| wt.path.as_str()),
        ]);
        let opts = GitExecOptions {
            timeout: GIT_WORKTREE_REMOVE_TIMEOUT,
            ..GitExecOptions::default()
        };

        let result = exec_git_opts(location, &remove_args, &opts);
        if let Some(wt) = local {
            self.remove_worktree_directory(&wt.path, original)?;
        }
        if let Err(err) = result {
            if !force || registered.is_none() {
                return Err(err);
            }
            exec_git(location, &["worktree", "prune"])?;
            if self
                .list_worktrees_internal(location)?
                .iter()
                .any(|w| comparable_worktree_path(location, &w.path) == target_norm)
            {
                return Err(err);
            }
        }

        if let Some(branch) = branch_to_delete {
            if let Some(token) = expected_owner_token {
                self.assert_worktree_owner(location, &branch, token)?;
                if !self.branch_exists(location, &branch)? {
                    self.clear_worktree_branch_metadata(location, &branch);
                } else {
                    self.delete_branch_with_prune_retry(location, &branch, force)?;
                }
            } else {
                let _ = self.delete_branch_with_prune_retry(location, &branch, force);
            }
        }
        Ok(())
    }

    pub(super) fn handle_git_remove_worktree(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let path = required_str(payload, "path")?;
        let force = payload
            .get("force")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let delete_branch = payload
            .get("deleteBranch")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let expected_branch = payload.get("expectedBranch").and_then(Value::as_str);
        let expected_owner_token = payload.get("expectedOwnerToken").and_then(Value::as_str);
        if expected_owner_token.is_some() && expected_branch.is_none() {
            return Err("An expected worktree owner requires a branch".to_owned());
        }
        self.watcher.unwatch_worktree(path);
        self.with_repo_lock(&location, || {
            self.remove_worktree_internal(
                &location,
                path,
                force,
                delete_branch,
                expected_branch,
                expected_owner_token,
            )
        })?;
        self.watches
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .forget_path(&self.watcher, path);
        Ok(Value::Null)
    }

    pub(super) fn handle_git_prune_worktrees(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let active_paths: Vec<String> = payload
            .get("activeWorktreePaths")
            .and_then(Value::as_array)
            .ok_or_else(|| "activeWorktreePaths is required".to_owned())?
            .iter()
            .filter_map(Value::as_str)
            .map(|p| comparable_worktree_path(&location, p))
            .collect();
        let mut managed_roots: Vec<String> = payload
            .get("managedRoots")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|r| {
                        comparable_worktree_path(&location, r)
                            .trim_end_matches(['/', '\\'])
                            .to_owned()
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if managed_roots.is_empty() {
            let mut roots = vec![resolve_built_in_worktree_root(
                self.worktree_home(),
                &location,
            )?];
            // Earlier builds put local worktrees inside the data root.
            if !location.is_wsl() && self.worktree_home() != self.base_dir {
                roots.push(self.base_dir.join("worktrees"));
            }
            for root in roots {
                let root = comparable_worktree_path(&location, &root.to_string_lossy());
                managed_roots.push(root.trim_end_matches(['/', '\\']).to_owned());
            }
        }

        // A checkout in another project's thread folder is unknown to the client.
        // Without the records nothing can be called unused.
        let recorded: HashSet<String> = match self.repositories.get() {
            Some(repositories) => repositories
                .recorded_worktrees()?
                .iter()
                .flat_map(|row| [&row.worktree_path, &row.checkout_path])
                .map(|path| comparable_worktree_path(&location, path))
                .collect(),
            None => HashSet::new(),
        };

        exec_git(&location, &["worktree", "prune"])?;
        let worktrees = self.list_worktrees_internal(&location)?;
        let mut failures = Vec::new();
        for wt in worktrees {
            if wt.is_main {
                continue;
            }
            let norm_wt = comparable_worktree_path(&location, &wt.path);
            let is_managed = managed_roots
                .iter()
                .any(|root| is_path_under_root(&norm_wt, root));
            let is_active =
                active_paths.iter().any(|p| p == &norm_wt) || recorded.contains(&norm_wt);
            if is_managed
                && !is_active
                && let Err(err) = self.with_repo_lock(&location, || {
                    // Nobody is shown what is in it, so work stays.
                    if self.work_in_worktree(&location, &wt.path)?.any() {
                        return Err(format!("{} holds unsaved work and was kept.", wt.path));
                    }
                    self.watcher.unwatch_worktree(&wt.path);
                    self.remove_worktree_internal(&location, &wt.path, true, false, None, None)
                })
            {
                failures.push(err);
            }
        }
        if !failures.is_empty() {
            return Err(failures.join("\n"));
        }
        Ok(Value::Null)
    }

    pub(super) fn infer_worktree_source_branch(
        &self,
        location: &ProjectLocation,
        branch: &str,
    ) -> Option<String> {
        if let Ok(worktrees) = self.list_worktrees_internal(location)
            && let Some(main_wt) = worktrees.iter().find(|w| w.is_main)
            && !main_wt.branch.is_empty()
            && main_wt.branch != branch
            && exec_git(location, &["merge-base", &main_wt.branch, branch]).is_ok()
        {
            let _ = self.write_worktree_source_branch_strict(location, branch, &main_wt.branch);
            return Some(main_wt.branch.clone());
        }

        if let Ok(reflog) = exec_git(location, &["reflog", "show", branch, "--format=%gs"])
            && let Some(line) = reflog
                .lines()
                .find(|l| l.starts_with("branch: Created from"))
        {
            let source = line
                .strip_prefix("branch: Created from refs/heads/")
                .or_else(|| line.strip_prefix("branch: Created from "))
                .unwrap_or("")
                .trim();
            if !source.is_empty()
                && source != "HEAD"
                && source != branch
                && !source.bytes().all(|b| b.is_ascii_hexdigit())
            {
                let check_ref = format!("refs/heads/{source}");
                if exec_git(location, &["rev-parse", "--verify", &check_ref]).is_ok() {
                    return Some(source.to_owned());
                }
            }
        }

        if let Ok(sym) = exec_git(location, &["symbolic-ref", "refs/remotes/origin/HEAD"]) {
            let default_branch = sym
                .trim()
                .strip_prefix("refs/remotes/origin/")
                .unwrap_or(sym.trim());
            if !default_branch.is_empty()
                && default_branch != branch
                && exec_git(location, &["merge-base", default_branch, branch]).is_ok()
            {
                return Some(default_branch.to_owned());
            }
        }
        None
    }

    pub(super) fn read_worktree_source_branch(
        &self,
        location: &ProjectLocation,
        branch: &str,
    ) -> Option<String> {
        let key = format!("branch.{branch}.poracodeSource");
        if let Ok(out) = exec_git_accepted(location, &["config", "--get", &key], &[1]) {
            let trimmed = out.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
        self.infer_worktree_source_branch(location, branch)
    }

    pub(super) fn compute_source_branch_counts(
        &self,
        location: &ProjectLocation,
        branch: &str,
        source_branch: Option<String>,
    ) -> WorktreeSourceBranchResult {
        let mut commits_ahead = 0usize;
        let mut source_ahead = 0usize;
        if let Some(ref sb) = source_branch {
            let source_ref = self.resolve_source_ref(location, sb);
            let range = format!("{source_ref}...{branch}");
            if let Ok(out) = exec_git(location, &["rev-list", "--left-right", "--count", &range]) {
                let mut parts = out.split_whitespace();
                source_ahead = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
                commits_ahead = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
            }
        }
        WorktreeSourceBranchResult {
            source_branch,
            commits_ahead,
            source_ahead,
        }
    }

    pub(super) fn handle_git_get_worktree_source_branch(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let branch = required_str(payload, "branch")?;
        let override_branch = payload
            .get("sourceBranchOverride")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && *s != branch)
            .map(str::to_owned);
        let source_branch =
            override_branch.or_else(|| self.read_worktree_source_branch(&location, branch));
        let res = self.compute_source_branch_counts(&location, branch, source_branch);
        serde_json::to_value(res).map_err(|e| e.to_string())
    }

    pub(super) fn handle_git_worktree_source_branch_batch(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let branches: Vec<String> = payload
            .get("branches")
            .and_then(Value::as_array)
            .ok_or_else(|| "branches is required".to_owned())?
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();

        let mut unique = Vec::new();
        let mut seen = HashSet::new();
        for b in branches {
            if seen.insert(b.clone()) {
                unique.push(b);
            }
        }
        if unique.is_empty() {
            return Ok(json!({ "results": {} }));
        }

        let mut configured = HashMap::new();
        if let Ok(cfg) = exec_git_accepted(
            &location,
            &["config", "--get-regexp", r"^branch\..*\.poracodesource$"],
            &[1],
        ) {
            for line in cfg.lines() {
                if let Some((key, val)) = line.split_once(' ') {
                    let val = val.trim();
                    if val.is_empty() {
                        continue;
                    }
                    let lower_key = key.to_ascii_lowercase();
                    if let Some(rest) = lower_key.strip_prefix("branch.")
                        && rest.ends_with(".poracodesource")
                    {
                        let orig_branch =
                            &key["branch.".len()..key.len() - ".poracodesource".len()];
                        configured.insert(orig_branch.to_owned(), val.to_owned());
                    }
                }
            }
        }

        let mut results = Map::new();
        for branch in unique {
            let source_branch = configured
                .get(&branch)
                .cloned()
                .or_else(|| self.infer_worktree_source_branch(&location, &branch));
            let item = self.compute_source_branch_counts(&location, &branch, source_branch);
            results.insert(branch, serde_json::to_value(item).unwrap_or(Value::Null));
        }
        Ok(json!({ "results": results }))
    }

    pub(super) fn handle_git_get_worktree_owner(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let branch = required_str(payload, "branch")?;
        let owner_token = self.read_worktree_owner(&location, branch)?;
        Ok(json!({ "ownerToken": owner_token }))
    }

    /// `gitProjectSnapshot`. The forge service says whether the project has
    /// pull requests to show.
    pub(in crate::native_supervisor) fn handle_git_project_snapshot(
        &self,
        payload: &Value,
        forges: Option<&crate::native_supervisor::forges::ForgeService>,
    ) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let include_gh = payload
            .get("includeGhCheck")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let status = self
            .get_status_internal(&location, "full")
            .ok()
            .and_then(|s| serde_json::to_value(s).ok());
        let branches = self
            .list_branches_internal(&location, true)
            .ok()
            .and_then(|b| serde_json::to_value(b).ok());
        let worktrees = self
            .list_worktrees_internal(&location)
            .ok()
            .and_then(|w| serde_json::to_value(w).ok());
        let gh_available = forges
            .filter(|_| include_gh)
            .map(|forges| forges.review_available(&payload["projectLocation"]));

        Ok(json!({
            "status": status,
            "branches": branches,
            "worktrees": worktrees,
            "ghAvailable": gh_available,
        }))
    }
}

impl GitWorkspaceService {
    pub(super) fn handle_git_worktree_status_batch(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let worktree_paths: Vec<String> = payload
            .get("worktreePaths")
            .and_then(Value::as_array)
            .ok_or_else(|| "worktreePaths is required".to_owned())?
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        let detail = payload
            .get("detail")
            .and_then(Value::as_str)
            .unwrap_or("full");

        let own: HashMap<&str, OnceLock<Vec<String>>> = worktree_paths
            .iter()
            .map(|path| (path.as_str(), OnceLock::new()))
            .collect();
        let submodules = |path: &str| -> &[String] {
            own.get(path).map_or(&[], |options| {
                options
                    .get_or_init(|| self.own_submodule_options(&location.with_worktree_path(path)))
            })
        };
        let statuses = collect_worktree_status_batch(
            &worktree_paths,
            |paths, concurrency| {
                if location.is_wsl() {
                    return Ok(None);
                }
                let _guard = global_git_admission().admit(
                    GitProcessClass::Short,
                    concurrency,
                    GitProcessEnvironment::from_kind(location.kind_str()),
                    Some("status"),
                )?;
                Ok(self.helper.query(
                    &self.base_dir,
                    json!({
                        "kind": "statusBatch",
                        "paths": paths,
                        "detail": detail,
                        "timeoutMs": GIT_STATUS_TIMEOUT.as_millis() as u64,
                        "maxConcurrency": concurrency,
                    }),
                ))
            },
            |path, entry| {
                let at = location.with_worktree_path(path);
                // The helper does not know which submodules are repositories.
                if submodules(path).is_empty() {
                    self.decode_helper_status(&at, detail, entry)
                } else {
                    None
                }
            },
            |path| {
                let at = location.with_worktree_path(path);
                self.get_status_without_helper(&at, detail, submodules(path))
            },
        )?;
        Ok(json!({ "statuses": statuses }))
    }
}

/// Takes every link out of a folder that is about to be deleted. Package
/// managers link `node_modules` to a store that all worktrees share, and not
/// every Git version leaves the target of a junction alone. Nothing changes if
/// a folder cannot be read.
#[cfg(windows)]
fn unlink_all(root: &Path) -> Result<(), String> {
    use std::os::windows::fs::MetadataExt;
    use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_DIRECTORY;

    // What a process that just ended still deletes is no reason to stop.
    fn unless_gone<T>(result: std::io::Result<T>, path: &Path) -> Result<Option<T>, String> {
        match result {
            Ok(value) => Ok(Some(value)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("{}: {error}", path.display())),
        }
    }

    let mut links = Vec::new();
    let mut folders = vec![root.to_path_buf()];
    while let Some(folder) = folders.pop() {
        let Some(entries) = unless_gone(fs::read_dir(&folder), &folder)
            .map_err(|error| format!("Cannot look for links in {error}"))?
        else {
            continue;
        };
        for entry in entries {
            // The attributes of the entry itself; a link is not followed.
            let entry = entry.and_then(|entry| Ok((entry.path(), entry.metadata()?)));
            let Some((path, meta)) = unless_gone(entry, &folder)
                .map_err(|error| format!("Cannot look for links in {error}"))?
            else {
                continue;
            };
            if meta.is_symlink() {
                let is_folder = meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY.0 != 0;
                links.push((path, is_folder));
            } else if meta.is_dir() {
                folders.push(path);
            }
        }
    }
    for (link, is_folder) in links {
        let removed = if is_folder {
            fs::remove_dir(&link)
        } else {
            fs::remove_file(&link)
        };
        unless_gone(removed, &link).map_err(|error| format!("Cannot remove the link {error}"))?;
    }
    Ok(())
}

/// The names processes running inside a worktree are matched by. A distro's
/// checkout is named by its share path, and also by its drive path when it is
/// a mounted Windows folder.
pub(super) fn worktree_process_paths(location: &ProjectLocation, path: &str) -> Vec<String> {
    let ProjectLocation::Wsl { distro, .. } = location else {
        return vec![path.to_owned()];
    };
    let mut paths = vec![location_unc_path(distro, path)];
    paths.extend(crate::native_supervisor::wsl::wsl_drvf_to_windows_path(
        path,
    ));
    paths
}

pub(crate) fn worktree_contains(root: &str, cwd: &str) -> bool {
    if !Path::new(cwd).is_absolute() {
        return false;
    }
    if cfg!(windows) {
        is_path_under_root(
            &lexical_normalize(cwd).to_lowercase(),
            &lexical_normalize(root).to_lowercase(),
        )
    } else {
        Path::new(cwd).starts_with(root)
            && !Path::new(cwd)
                .components()
                .any(|c| c == std::path::Component::ParentDir)
    }
}

pub(super) fn is_path_under_root(path: &str, root: &str) -> bool {
    if path == root {
        return true;
    }
    let Some(rest) = path.strip_prefix(root) else {
        return false;
    };
    rest.starts_with('/') || rest.starts_with('\\')
}

pub(super) fn canonicalize_preserving_tail(raw: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(raw) {
        return canon;
    }
    let mut cur = raw.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while let Some(name) = cur.file_name().map(std::ffi::OsStr::to_os_string) {
        tail.push(name);
        if !cur.pop() {
            break;
        }
        if let Ok(mut base) = fs::canonicalize(&cur) {
            for seg in tail.into_iter().rev() {
                base.push(seg);
            }
            return base;
        }
    }
    raw.to_path_buf()
}

pub(crate) fn comparable_worktree_path(location: &ProjectLocation, path: &str) -> String {
    if location.is_wsl() {
        return path.to_owned();
    }
    let resolved = canonicalize_preserving_tail(Path::new(path));
    normalize_worktree_path(location, &resolved.to_string_lossy())
}

pub(super) fn ensure_worktree_parent_exists(
    location: &ProjectLocation,
    worktree_path: &str,
) -> Result<(), String> {
    if location.is_wsl() {
        let Some(parent) = Path::new(worktree_path).parent() else {
            return Ok(());
        };
        let parent_str = to_forward_slash(&parent.to_string_lossy());
        if parent_str.is_empty() || parent_str == "/" {
            return Ok(());
        }
        #[cfg(windows)]
        {
            if let ProjectLocation::Wsl { distro, .. } = location {
                let _ = run_command_bounded(
                    super::super::binary_exec::hidden_command("wsl.exe"),
                    &super::super::wsl::exec_args(distro, None, ["mkdir", "-p", &parent_str]),
                    Path::new("."),
                    &[],
                    None,
                    GIT_DEFAULT_TIMEOUT,
                    64 * 1024,
                )
                .map_err(|err| err.message)?;
            }
        }
        return Ok(());
    }
    if let Some(parent) = Path::new(worktree_path).parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|err| {
            format!(
                "Failed to create worktree directory {}: {err}",
                parent.display()
            )
        })?;
    }
    Ok(())
}

pub(super) fn copy_dir_recursive_no_overwrite(src: &Path, dst: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(src)
        .map_err(|err| format!("Failed to inspect {}: {err}", src.display()))?;
    if meta.file_type().is_symlink() {
        if fs::symlink_metadata(dst).is_ok() {
            return Ok(());
        }
        return copy_symlink(src, dst)
            .map_err(|err| format!("Failed to copy link {}: {err}", src.display()));
    }
    if meta.is_dir() {
        if !dst.exists() {
            fs::create_dir_all(dst)
                .map_err(|err| format!("Failed to create {}: {err}", dst.display()))?;
        }
        for entry in
            fs::read_dir(src).map_err(|err| format!("Failed to read {}: {err}", src.display()))?
        {
            let entry = entry.map_err(|err| err.to_string())?;
            let child_src = entry.path();
            let child_dst = dst.join(entry.file_name());
            copy_dir_recursive_no_overwrite(&child_src, &child_dst)?;
        }
        return Ok(());
    }
    if dst.exists() {
        return Ok(());
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Failed to create {}: {err}", parent.display()))?;
    }
    fs::copy(src, dst).map_err(|err| format!("Failed to copy {}: {err}", src.display()))?;
    Ok(())
}

/// Recreate the link `src` at `dst` with the same target text.
fn copy_symlink(src: &Path, dst: &Path) -> std::io::Result<()> {
    let target = fs::read_link(src)?;
    #[cfg(unix)]
    return std::os::unix::fs::symlink(target, dst);
    #[cfg(windows)]
    {
        use std::os::windows::fs::{FileTypeExt, symlink_dir, symlink_file};
        if fs::symlink_metadata(src)?.file_type().is_symlink_dir() {
            symlink_dir(target, dst)
        } else {
            symlink_file(target, dst)
        }
    }
}
