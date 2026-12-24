//! Moving a thread's repository state between hosts.
//!
//! Refusals are worded as the message catalog words them: the host picks each
//! one's code from that text, and clients translate by code.

use super::*;

pub(crate) const TRANSFER_HISTORY_MISSING: &str = "The selected project is missing commits this thread needs. Fetch its latest changes and try again.";
pub(crate) const TRANSFER_TARGET_NOT_GIT: &str = "The selected project isn't a Git repository.";
pub(crate) const TRANSFER_NO_COMMITS: &str = "Commit at least once before moving this thread.";
pub(crate) const TRANSFER_UNSUPPORTED_LOCATION: &str =
    "Threads in WSL projects can't move to another machine yet.";
pub(crate) const TRANSFER_BRANCH_INVALID: &str =
    "The thread's branch name can't be used on this machine.";

pub(crate) fn transfer_too_large(bytes: u64) -> String {
    format!(
        "The changes are too large to move ({} MB). Commit or ignore large files first.",
        bytes.div_ceil(1024 * 1024)
    )
}

fn no_free_branch(branch: &str) -> String {
    format!("No free branch name is left for {branch}.")
}

impl GitWorkspaceService {
    pub(super) fn is_git_repository(&self, location: &ProjectLocation) -> bool {
        exec_git(location, &["rev-parse", "--is-inside-work-tree"])
            .map(|s| s.trim() == "true")
            .unwrap_or(false)
    }

    pub(super) fn resolve_commit_oid(
        &self,
        location: &ProjectLocation,
        rev: &str,
    ) -> Option<String> {
        let spec = format!("{rev}^{{commit}}");
        let out =
            exec_git_accepted(location, &["rev-parse", "--verify", "--quiet", &spec], &[1]).ok()?;
        let trimmed = out.trim().to_lowercase();
        (!trimmed.is_empty()).then_some(trimmed)
    }

    pub(super) fn symbolic_current_branch(&self, location: &ProjectLocation) -> Option<String> {
        let out = exec_git_accepted(
            location,
            &["symbolic-ref", "--quiet", "--short", "HEAD"],
            &[1],
        )
        .ok()?;
        let trimmed = out.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    }

    pub(super) fn read_transfer_repo_identities(&self, location: &ProjectLocation) -> Vec<String> {
        let Ok(out) = exec_git_accepted(
            location,
            &["config", "--get-regexp", r"^remote\..*\.url$"],
            &[1],
        ) else {
            return Vec::new();
        };
        let mut seen = HashSet::new();
        let mut ids = Vec::new();
        for line in out.lines() {
            if let Some((_, url)) = line.split_once(' ')
                && let Some(id) = thread_transfer_repo_identity(url)
                && seen.insert(id.clone())
            {
                ids.push(id);
                if ids.len() >= THREAD_TRANSFER_REPO_IDENTITIES_MAX {
                    break;
                }
            }
        }
        ids
    }

    pub(super) fn count_transfer_changed_files(
        &self,
        location: &ProjectLocation,
    ) -> Result<usize, String> {
        let out = exec_git(
            location,
            &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        )?;
        Ok(count_porcelain_v1_z_entries(&out))
    }

    pub(super) fn commit_tree_with_fallback(
        &self,
        location: &ProjectLocation,
        tree: &str,
        parent: Option<&str>,
        message: &str,
    ) -> Result<String, String> {
        let mut args = vec!["commit-tree", tree];
        if let Some(p) = parent {
            args.extend(["-p", p]);
        }
        args.extend(["-F", "-"]);
        let check_opts = GitExecOptions {
            env: &[("LC_ALL", "C")],
            stdin_input: Some(message),
            ..GitExecOptions::default()
        };
        match exec_git_detailed(location, &args, &check_opts) {
            Ok(out) => Ok(out.trim().to_owned()),
            Err(err) => {
                if !is_missing_git_identity_error(&err.message)
                    && !is_missing_git_identity_error(&err.stderr)
                {
                    return Err(err.message);
                }
                let fb_opts = GitExecOptions {
                    env: CHECKPOINT_FALLBACK_ENV,
                    stdin_input: Some(message),
                    ..GitExecOptions::default()
                };
                Ok(exec_git_opts(location, &args, &fb_opts)?.trim().to_owned())
            }
        }
    }

    pub(super) fn delete_refs_under(&self, location: &ProjectLocation, prefix: &str) {
        let pattern = format!("{prefix}/");
        if let Ok(out) = exec_git(location, &["for-each-ref", "--format=%(refname)", &pattern]) {
            for r in out.lines().map(str::trim).filter(|s| !s.is_empty()) {
                let _ = exec_git(location, &["update-ref", "-d", r]);
            }
        }
    }

    pub(super) fn handle_thread_transfer_inspect_git(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        if !self.is_git_repository(&location) {
            return Ok(json!({
                "repository": false,
                "changedFiles": 0,
                "repoIdentities": [],
            }));
        }
        let head = self.resolve_commit_oid(&location, "HEAD");
        let branch = self.symbolic_current_branch(&location);
        let changed_files = self.count_transfer_changed_files(&location)?;
        let repo_identities = self.read_transfer_repo_identities(&location);
        let mut obj = Map::new();
        obj.insert("repository".to_owned(), json!(true));
        if let Some(b) = branch {
            obj.insert("branch".to_owned(), json!(b));
        }
        if let Some(h) = head {
            obj.insert("head".to_owned(), json!(h));
        }
        obj.insert("changedFiles".to_owned(), json!(changed_files));
        obj.insert("repoIdentities".to_owned(), json!(repo_identities));
        Ok(Value::Object(obj))
    }

    pub(super) fn handle_thread_transfer_repo_probe(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let locations: Vec<ProjectLocation> = parse_field(payload, "projectLocations")?;
        let mut repositories = Vec::with_capacity(locations.len());
        for loc in locations {
            if loc.is_wsl() || !self.is_git_repository(&loc) {
                repositories.push(json!({ "repository": false, "repoIdentities": [] }));
            } else {
                repositories.push(json!({
                    "repository": true,
                    "repoIdentities": self.read_transfer_repo_identities(&loc),
                }));
            }
        }
        Ok(json!({ "repositories": repositories }))
    }

    pub(super) fn handle_thread_transfer_git_haves(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        if location.is_wsl() || !self.is_git_repository(&location) {
            return Ok(json!({ "repository": false, "haves": [] }));
        }
        let head = self.resolve_commit_oid(&location, "HEAD");
        let count_arg = format!("--count={THREAD_TRANSFER_HAVES_MAX}");
        let output = exec_git(
            &location,
            &[
                "for-each-ref",
                "--sort=-committerdate",
                &count_arg,
                "--format=%(objectname) %(objecttype)",
                "refs/heads",
                "refs/remotes",
            ],
        )?;
        let mut seen = HashSet::new();
        let mut haves = Vec::new();
        if let Some(h) = head {
            seen.insert(h.clone());
            haves.push(h);
        }
        for line in output.lines() {
            let mut parts = line.trim().split(' ');
            if let (Some(sha), Some("commit")) = (parts.next(), parts.next())
                && seen.insert(sha.to_owned())
            {
                haves.push(sha.to_owned());
                if haves.len() >= THREAD_TRANSFER_HAVES_MAX {
                    break;
                }
            }
        }
        Ok(json!({ "repository": true, "haves": haves }))
    }

    pub(super) fn existing_commits(
        &self,
        location: &ProjectLocation,
        shas: &[String],
    ) -> Result<Vec<String>, String> {
        if shas.is_empty() {
            return Ok(Vec::new());
        }
        let input = format!("{}\n", shas.join("\n"));
        let out = exec_git_opts(
            location,
            &["cat-file", "--batch-check"],
            &GitExecOptions {
                stdin_input: Some(&input),
                ..GitExecOptions::default()
            },
        )?;
        Ok(out
            .lines()
            .filter_map(|line| {
                let mut parts = line.split(' ');
                let sha = parts.next()?;
                let kind = parts.next()?;
                (kind == "commit").then(|| sha.to_owned())
            })
            .collect())
    }

    pub(super) fn handle_thread_transfer_export_git(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let parsed: ThreadTransferExportGitPayload =
            serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
        let location = parsed.project_location;
        if location.is_wsl() {
            return Err(TRANSFER_UNSUPPORTED_LOCATION.to_owned());
        }
        if !is_valid_transfer_id(&parsed.transfer_id) {
            return Err("Invalid transferId.".to_owned());
        }
        let head = self
            .resolve_commit_oid(&location, "HEAD")
            .ok_or_else(|| TRANSFER_NO_COMMITS.to_owned())?;
        let branch = self.symbolic_current_branch(&location);
        let source_branch = branch.as_deref().and_then(|b| {
            let key = format!("branch.{b}.poracodeSource");
            exec_git_accepted(&location, &["config", "--get", &key], &[1])
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        });
        let head_tree = exec_git(&location, &["rev-parse", "--verify", "HEAD^{tree}"])?
            .trim()
            .to_owned();
        let index_path = exec_git(
            &location,
            &["rev-parse", "--path-format=absolute", "--git-path", "index"],
        )?
        .trim()
        .to_owned();
        let temp_index = format!("{index_path}.poracode-transfer-{}", Uuid::new_v4());
        let ref_root = format!("{TRANSFER_REF_ROOT}/{}", parsed.transfer_id);

        let result: Result<Value, String> = (|| {
            let env = &[("GIT_INDEX_FILE", temp_index.as_str())];
            let index_opts = GitExecOptions {
                env,
                ..GitExecOptions::default()
            };
            let long_index_opts = GitExecOptions {
                env,
                timeout: GIT_CLONE_TIMEOUT,
                ..GitExecOptions::default()
            };

            if fs::copy(&index_path, &temp_index).is_err() {
                exec_git_opts(&location, &["read-tree", &head_tree], &index_opts)?;
            }
            let index_tree = exec_git_opts(&location, &["write-tree"], &index_opts)
                .ok()
                .map(|s| s.trim().to_owned());
            if index_tree.is_none() {
                exec_git_opts(&location, &["read-tree", &head_tree], &index_opts)?;
            }
            exec_git_opts(&location, &["add", "-A", "--", ":/"], &long_index_opts)?;
            let worktree_tree = exec_git_opts(&location, &["write-tree"], &index_opts)?
                .trim()
                .to_owned();

            let worktree_commit = if worktree_tree != head_tree {
                Some(self.commit_tree_with_fallback(
                    &location,
                    &worktree_tree,
                    Some(&head),
                    "Poracode transfer: working tree\n",
                )?)
            } else {
                None
            };
            let index_commit = match index_tree.as_deref() {
                None => None,
                Some(it) if it == head_tree => None,
                Some(it) if it == worktree_tree && worktree_commit.is_some() => {
                    worktree_commit.clone()
                }
                Some(it) => Some(self.commit_tree_with_fallback(
                    &location,
                    it,
                    Some(&head),
                    "Poracode transfer: index\n",
                )?),
            };

            let mut refs: Vec<(String, String)> = vec![(format!("{ref_root}/head"), head.clone())];
            if let Some(ref wc) = worktree_commit {
                refs.push((format!("{ref_root}/worktree"), wc.clone()));
            }
            if let Some(ref ic) = index_commit
                && Some(ic) != worktree_commit.as_ref()
            {
                refs.push((format!("{ref_root}/index"), ic.clone()));
            }
            for (r, sha) in &refs {
                exec_git(&location, &["update-ref", r, sha])?;
            }

            let basis = self.existing_commits(&location, &parsed.haves)?;
            let mut rev_args: Vec<&str> = vec!["rev-list", "--count"];
            for (r, _) in &refs {
                rev_args.push(r.as_str());
            }
            if !basis.is_empty() {
                rev_args.push("--not");
                for b in &basis {
                    rev_args.push(b.as_str());
                }
            }
            let missing: u64 = exec_git(&location, &rev_args)?.trim().parse().unwrap_or(0);
            let mut bundle_bytes = 0u64;
            if missing > 0 {
                let mut bundle_args: Vec<&str> = vec!["bundle", "create", &parsed.bundle_path];
                for (r, _) in &refs {
                    bundle_args.push(r.as_str());
                }
                if !basis.is_empty() {
                    bundle_args.push("--not");
                    for b in &basis {
                        bundle_args.push(b.as_str());
                    }
                }
                exec_git_opts(
                    &location,
                    &bundle_args,
                    &GitExecOptions {
                        timeout: GIT_CLONE_TIMEOUT,
                        ..GitExecOptions::default()
                    },
                )?;
                let meta = fs::metadata(&parsed.bundle_path)
                    .map_err(|err| format!("Failed to stat transfer bundle: {err}"))?;
                bundle_bytes = meta.len();
                if bundle_bytes > THREAD_TRANSFER_PACKAGE_MAX_BYTES {
                    return Err(transfer_too_large(bundle_bytes));
                }
            }

            let changed_files = self.count_transfer_changed_files(&location)?;
            let mut obj = Map::new();
            if let Some(b) = branch {
                obj.insert("branch".to_owned(), json!(b));
            }
            obj.insert("head".to_owned(), json!(head));
            if let Some(wc) = worktree_commit {
                obj.insert("worktreeCommit".to_owned(), json!(wc));
            }
            if let Some(ic) = index_commit {
                obj.insert("indexCommit".to_owned(), json!(ic));
            }
            if let Some(sb) = source_branch {
                obj.insert("sourceBranch".to_owned(), json!(sb));
            }
            obj.insert("basis".to_owned(), json!(basis));
            obj.insert("changedFiles".to_owned(), json!(changed_files));
            obj.insert("bundleBytes".to_owned(), json!(bundle_bytes));
            Ok(Value::Object(obj))
        })();

        let _ = fs::remove_file(&temp_index);
        self.delete_refs_under(&location, &ref_root);
        result
    }

    pub(super) fn handle_thread_transfer_import_git(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let parsed: ThreadTransferImportGitPayload =
            serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
        let location = parsed.project_location;
        let git_state = parsed.git;
        if location.is_wsl() {
            return Err(TRANSFER_UNSUPPORTED_LOCATION.to_owned());
        }
        if !is_valid_transfer_id(&parsed.transfer_id) {
            return Err("Invalid transferId.".to_owned());
        }
        if !self.is_git_repository(&location) {
            return Err(TRANSFER_TARGET_NOT_GIT.to_owned());
        }

        let ref_root = format!("{TRANSFER_REF_ROOT}/{}", parsed.transfer_id);
        let mut created_worktree: Option<String> = None;
        let mut created_branch: Option<String> = None;

        let result: Result<Value, String> = (|| {
            let long_opts = GitExecOptions {
                timeout: GIT_CLONE_TIMEOUT,
                ..GitExecOptions::default()
            };
            if let Some(ref bundle_path) = parsed.bundle_path {
                // Verification refuses a bundle whose prerequisites are absent.
                exec_git_opts(
                    &location,
                    &["bundle", "verify", "--quiet", bundle_path],
                    &long_opts,
                )
                .map_err(|error| {
                    eprintln!("thread transfer bundle refused: {error}");
                    TRANSFER_HISTORY_MISSING.to_owned()
                })?;
                let refspec = format!("+{TRANSFER_REF_ROOT}/*:{ref_root}/incoming/*");
                exec_git_opts(
                    &location,
                    &["fetch", "--no-tags", "--quiet", bundle_path, &refspec],
                    &long_opts,
                )?;
            }

            for sha in [
                Some(git_state.head.as_str()),
                git_state.worktree_commit.as_deref(),
                git_state.index_commit.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                if self.resolve_commit_oid(&location, sha).as_deref() != Some(sha) {
                    return Err(TRANSFER_HISTORY_MISSING.to_owned());
                }
            }

            exec_git(
                &location,
                &["update-ref", &format!("{ref_root}/head"), &git_state.head],
            )?;

            let checked_out: HashSet<String> = self
                .list_worktrees_internal(&location)
                .unwrap_or_default()
                .into_iter()
                .filter(|w| !w.branch.is_empty())
                .map(|w| w.branch)
                .collect();

            let (chosen_branch, create_branch, renamed_branch) = match git_state.branch.as_deref() {
                None => (None, false, false),
                Some(b) => {
                    if !is_valid_git_branch_name(b) {
                        return Err(TRANSFER_BRANCH_INVALID.to_owned());
                    }
                    let branch_ref = format!("refs/heads/{b}");
                    match self.resolve_commit_oid(&location, &branch_ref) {
                        None => (Some(b.to_owned()), true, false),
                        Some(existing)
                            if existing == git_state.head && !checked_out.contains(b) =>
                        {
                            (Some(b.to_owned()), false, false)
                        }
                        Some(_) => {
                            let mut found = None;
                            for attempt in 1..=50 {
                                let candidate = if attempt == 1 {
                                    format!("{b}-moved")
                                } else {
                                    format!("{b}-moved-{attempt}")
                                };
                                if !self.branch_exists(&location, &candidate)? {
                                    found = Some(candidate);
                                    break;
                                }
                            }
                            let next = found.ok_or_else(|| no_free_branch(b))?;
                            (Some(next), true, true)
                        }
                    }
                }
            };

            let wt_base_name = chosen_branch
                .clone()
                .unwrap_or_else(|| format!("moved-{}", &parsed.transfer_id[..8]));
            let root_override = parsed.worktree_root.as_deref();
            let omit_repo_dir = parsed.worktree_omit_repo_dir.unwrap_or(false);
            let mut chosen_path = None;
            for attempt in 1..=50 {
                let candidate_name = if attempt == 1 {
                    wt_base_name.clone()
                } else {
                    format!("{wt_base_name}-{attempt}")
                };
                let candidate_path = compute_default_worktree_path(
                    self.worktree_home(),
                    &location,
                    &candidate_name,
                    root_override,
                    omit_repo_dir,
                )?;
                let on_host = match &location {
                    ProjectLocation::Wsl { distro, .. } => {
                        location_unc_path(distro, &candidate_path)
                    }
                    _ => candidate_path.clone(),
                };
                if !Path::new(&on_host).exists() {
                    chosen_path = Some(candidate_path);
                    break;
                }
            }
            let wt_path = chosen_path.ok_or_else(|| no_free_branch(&wt_base_name))?;
            ensure_worktree_parent_exists(&location, &wt_path)?;

            let mut add_args: Vec<&str> = vec!["worktree", "add"];
            if let Some(ref b) = chosen_branch {
                if create_branch {
                    add_args.extend(["--no-track", "-b", b, &wt_path, &git_state.head]);
                } else {
                    add_args.extend([wt_path.as_str(), b.as_str()]);
                }
            } else {
                add_args.extend(["--detach", &wt_path, &git_state.head]);
            }
            exec_git_opts(&location, &add_args, &long_opts)?;
            created_worktree = Some(wt_path.clone());
            if create_branch {
                created_branch = chosen_branch.clone();
            }

            let wt_loc = location.with_worktree_path(&wt_path);
            if let Some(ref wc) = git_state.worktree_commit {
                exec_git_opts(&wt_loc, &["read-tree", "--reset", "-u", wc], &long_opts)?;
                let idx_target = git_state.index_commit.as_deref().unwrap_or("HEAD");
                exec_git(&wt_loc, &["read-tree", idx_target])?;
            }

            if let Some(ref b) = chosen_branch
                && create_branch
            {
                let mut candidates = Vec::new();
                if let Some(ref sb) = git_state.source_branch {
                    candidates.push(sb.as_str());
                }
                if renamed_branch && let Some(ref orig) = git_state.branch {
                    candidates.push(orig.as_str());
                }
                for candidate in candidates {
                    if candidate != b
                        && is_valid_git_branch_name(candidate)
                        && self.resolve_commit_oid(&location, candidate).is_some()
                    {
                        let _ = self.write_worktree_source_branch_strict(&location, b, candidate);
                        break;
                    }
                }
            }

            let mut obj = Map::new();
            obj.insert("worktreePath".to_owned(), json!(wt_path));
            if let Some(b) = chosen_branch {
                obj.insert("branch".to_owned(), json!(b));
            }
            obj.insert("branchRenamed".to_owned(), json!(renamed_branch));
            obj.insert("branchCreated".to_owned(), json!(created_branch.is_some()));
            Ok(Value::Object(obj))
        })();

        if result.is_err() {
            if let Some(ref wt_path) = created_worktree
                && Path::new(wt_path).exists()
            {
                if exec_git(
                    &location,
                    &["worktree", "remove", "--force", "--force", wt_path],
                )
                .is_err()
                {
                    let _ = fs::remove_dir_all(wt_path);
                }
                let _ = exec_git(&location, &["worktree", "prune"]);
            }
            if let Some(ref b) = created_branch {
                let _ = exec_git(&location, &["branch", "-D", b]);
            }
        }
        self.delete_refs_under(&location, &ref_root);
        result
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ThreadTransferGitState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) branch: Option<String>,
    pub(super) head: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) worktree_commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) index_commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) source_branch: Option<String>,
    pub(super) basis: Vec<String>,
    pub(super) changed_files: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ThreadTransferExportGitPayload {
    pub(super) project_location: ProjectLocation,
    pub(super) transfer_id: String,
    pub(super) haves: Vec<String>,
    pub(super) bundle_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ThreadTransferImportGitPayload {
    pub(super) project_location: ProjectLocation,
    pub(super) transfer_id: String,
    pub(super) bundle_path: Option<String>,
    pub(super) git: ThreadTransferGitState,
    pub(super) worktree_root: Option<String>,
    pub(super) worktree_omit_repo_dir: Option<bool>,
}

/// Only an HTTP(S) origin on the owning host confirms a memory binding.
/// Raw SSH aliases can identify a different repository on another machine.
pub(crate) fn memory_repo_key(location: &Value) -> Option<String> {
    let location: ProjectLocation = serde_json::from_value(location.clone()).ok()?;
    if !Path::new(&location.fs_path()).join(".git").exists() {
        return None;
    }
    let url = exec_git(&location, &["remote", "get-url", "origin"]).ok()?;
    let url = url.trim();
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return None;
    }
    let remote = parse_forge_remote(url)?;
    Some(format!("{}/{}", remote.host, remote.path).to_lowercase())
}

pub(super) fn thread_transfer_repo_identity(url: &str) -> Option<String> {
    let parsed = parse_forge_remote(url.trim())?;
    let host = parsed
        .host
        .strip_prefix("https://")
        .or_else(|| parsed.host.strip_prefix("http://"))
        .unwrap_or(&parsed.host);
    Some(format!("{host}/{}", parsed.path).to_lowercase())
}

pub(super) fn count_porcelain_v1_z_entries(output: &str) -> usize {
    let fields: Vec<&str> = output.split('\0').collect();
    let mut count = 0usize;
    let mut i = 0usize;
    while i < fields.len() {
        let field = fields[i];
        if field.len() < 4 {
            i += 1;
            continue;
        }
        count += 1;
        let xy = &field[..2];
        if xy.contains('R') || xy.contains('C') {
            i += 1;
        }
        i += 1;
    }
    count
}
