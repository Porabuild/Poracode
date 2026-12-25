//! Status, diffs, staging and commits.

use std::cell::OnceCell;

use super::*;

pub(super) fn expand_untracked_entries(parsed: &mut ParsedPorcelainStatus, ls_files_output: &str) {
    if !parsed.unstaged.iter().any(|f| f.status == "?") {
        return;
    }
    let paths: Vec<String> = ls_files_output
        .split('\0')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(to_forward_slash)
        .collect();
    if paths.is_empty() {
        return;
    }
    parsed.unstaged.retain(|f| f.status != "?");
    for path in paths {
        parsed.unstaged.push(GitFileChange {
            path,
            old_path: None,
            status: "?".to_owned(),
            staged: false,
            insertions: 0,
            deletions: 0,
        });
    }
}

pub(super) fn count_untracked_file_insertions(path: &Path, max_bytes: usize) -> usize {
    let Ok(mut file) = fs::File::open(path) else {
        return 0;
    };
    if let Ok(meta) = file.metadata()
        && meta.len() > max_bytes as u64
    {
        return 0;
    }

    let mut buf = [0u8; 8192];
    let mut total_read = 0usize;
    let mut scan_len = 0usize;
    let mut suspicious = 0usize;
    let mut binary_checked = false;
    let mut newlines = 0usize;
    let mut last_byte = 0u8;

    loop {
        let n = match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return 0,
        };
        if total_read.saturating_add(n) > max_bytes {
            return 0;
        }
        let chunk = &buf[..n];

        if !binary_checked {
            let remaining_scan = BINARY_SCAN_BYTES.saturating_sub(scan_len);
            let to_scan = n.min(remaining_scan);
            for &b in &chunk[..to_scan] {
                if b == 0 {
                    return 0;
                }
                if b < 7 || (b > 13 && b < 32) {
                    suspicious += 1;
                }
            }
            scan_len += to_scan;
            if scan_len >= BINARY_SCAN_BYTES {
                if suspicious * 10 > scan_len * 3 {
                    return 0;
                }
                binary_checked = true;
            }
        }

        newlines += chunk.iter().filter(|&&b| b == b'\n').count();
        last_byte = chunk[n - 1];
        total_read += n;
    }

    if total_read == 0 {
        return 0;
    }
    if !binary_checked && suspicious * 10 > scan_len * 3 {
        return 0;
    }
    if last_byte == b'\n' {
        newlines
    } else {
        newlines + 1
    }
}

pub(super) fn collect_worktree_status_batch(
    paths: &[String],
    query: impl FnOnce(&[String], usize) -> Result<Option<Value>, String>,
    decode: impl Fn(&str, &Value) -> Option<GitStatusResult>,
    mut fallback: impl FnMut(&str) -> Result<GitStatusResult, String>,
) -> Result<Map<String, Value>, String> {
    let mut seen = HashSet::new();
    let paths: Vec<String> = paths
        .iter()
        .filter(|path| seen.insert(path.as_str()))
        .cloned()
        .collect();
    let mut statuses = Map::new();
    if paths.is_empty() {
        return Ok(statuses);
    }
    let concurrency = paths.len().min(4);
    let response = query(&paths, concurrency)?;
    let entries = response
        .as_ref()
        .and_then(|response| response.get("statuses"))
        .and_then(Value::as_object);
    for path in paths {
        let status = entries
            .and_then(|entries| entries.get(&path))
            .and_then(|entry| decode(&path, entry));
        let status = match status {
            Some(status) => status,
            None => match fallback(&path) {
                Ok(status) => status,
                Err(err) if is_git_admission_error(&err) => return Err(err),
                Err(_) => continue,
            },
        };
        if let Ok(value) = serde_json::to_value(status) {
            statuses.insert(path, value);
        }
    }
    Ok(statuses)
}

/// Git options go before the command.
fn with_options<'a>(options: &'a [String], command: &[&'a str]) -> Vec<&'a str> {
    options
        .iter()
        .map(String::as_str)
        .chain(command.iter().copied())
        .collect()
}

pub(super) fn non_repo_status() -> GitStatusResult {
    GitStatusResult {
        detail: None,
        is_repo: false,
        branch: String::new(),
        head_sha: None,
        tracking: String::new(),
        has_remote: false,
        remote_info: None,
        ahead: 0,
        behind: 0,
        staged: Vec::new(),
        unstaged: Vec::new(),
        total_insertions: 0,
        total_deletions: 0,
        merge_in_progress: None,
        merge_message: None,
        conflict_files: None,
        remote_fetch_problem: None,
    }
}

pub(super) fn non_repo_summary_status() -> GitStatusResult {
    let mut res = non_repo_status();
    res.detail = Some("summary".to_owned());
    res
}

impl GitWorkspaceService {
    pub(super) fn get_status_internal(
        &self,
        location: &ProjectLocation,
        detail: &str,
    ) -> Result<GitStatusResult, String> {
        let submodules = self.own_submodule_options(location);
        // Try native helper for single local checkout if available. It does not
        // know which submodules are repositories of the project.
        if !location.is_wsl() && submodules.is_empty() {
            let helper_resp = {
                let _admission_guard = global_git_admission().admit(
                    GitProcessClass::Short,
                    1,
                    GitProcessEnvironment::from_kind(location.kind_str()),
                    Some("status"),
                )?;
                self.helper.query(
                    &self.base_dir,
                    json!({
                        "kind": "statusBatch",
                        "paths": [location.fs_path()],
                        "detail": detail,
                        "timeoutMs": GIT_STATUS_TIMEOUT.as_millis() as u64,
                        "maxConcurrency": 4,
                    }),
                )
            };
            if let Some(entry) = helper_resp
                .as_ref()
                .and_then(|resp| resp.get("statuses"))
                .and_then(Value::as_object)
                .and_then(|statuses| statuses.get(&location.fs_path()))
                && let Some(status) = self.decode_helper_status(location, detail, entry)
            {
                return Ok(status);
            }
        }
        self.get_status_without_helper(location, detail, &submodules)
    }

    pub(super) fn decode_helper_status(
        &self,
        location: &ProjectLocation,
        detail: &str,
        entry: &Value,
    ) -> Option<GitStatusResult> {
        let mut parsed = entry.clone();
        let obj = parsed.as_object_mut()?;
        let remote_out = obj
            .remove("remoteOutput")
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_default();
        let has_ssh_overrides = obj.remove("hasSshOverrides").and_then(|v| v.as_bool());
        let is_repo = obj.get("isRepo").and_then(Value::as_bool).unwrap_or(false);
        if !is_repo {
            return Some(if detail == "summary" {
                non_repo_summary_status()
            } else {
                non_repo_status()
            });
        }
        let (has_remote_parsed, remote_info) = if detail == "summary" {
            (false, None)
        } else {
            parse_remote_info(&remote_out)
        };
        let remote_info = remote_info.map(|info| {
            self.remote_identity
                .resolve(location, info, has_ssh_overrides)
        });
        if let Some(existing_has) = obj.get("hasRemote").and_then(Value::as_bool) {
            obj.insert(
                "hasRemote".to_owned(),
                json!(existing_has || has_remote_parsed),
            );
        }
        obj.insert(
            "remoteInfo".to_owned(),
            remote_info
                .map(|ri| serde_json::to_value(ri).unwrap_or(Value::Null))
                .unwrap_or(Value::Null),
        );
        let mut status = serde_json::from_value::<GitStatusResult>(parsed).ok()?;
        self.attach_fetch_problem(location, &mut status);
        Some(status)
    }

    /// `submodules` comes from [`Self::own_submodule_options`].
    pub(super) fn get_status_without_helper(
        &self,
        location: &ProjectLocation,
        detail: &str,
        submodules: &[String],
    ) -> Result<GitStatusResult, String> {
        if detail == "summary" {
            let status_opts = GitExecOptions {
                timeout: GIT_STATUS_TIMEOUT,
                ..GitExecOptions::default()
            };
            let status_out = match exec_git_detailed(
                location,
                &with_options(submodules, &["status", "--porcelain=v2", "-b"]),
                &status_opts,
            ) {
                Ok(out) => out,
                Err(err) if is_non_repo_error(location, &err) => {
                    return Ok(non_repo_summary_status());
                }
                Err(err) => return Err(err.message),
            };
            let untracked_out = match exec_git_opts(
                location,
                &["ls-files", "--others", "--exclude-standard", "-z"],
                &status_opts,
            ) {
                Ok(out) => out,
                Err(err) if is_git_admission_error(&err) => return Err(err),
                Err(_) => String::new(),
            };
            let mut parsed = parse_status_porcelain_v2(&status_out);
            expand_untracked_entries(&mut parsed, &untracked_out);
            self.clear_inherited_start_point_upstream(
                location,
                &parsed.branch,
                &mut parsed.tracking,
                &mut parsed.ahead,
                &mut parsed.behind,
            );
            let conflict_files = if parsed.merge_in_progress {
                Some(
                    parsed
                        .conflict_files
                        .into_iter()
                        .map(|path| GitFileChange {
                            path,
                            old_path: None,
                            status: "U".to_owned(),
                            staged: false,
                            insertions: 0,
                            deletions: 0,
                        })
                        .collect(),
                )
            } else {
                None
            };
            let mut res = GitStatusResult {
                detail: Some("summary".to_owned()),
                is_repo: true,
                branch: parsed.branch,
                head_sha: (!parsed.head_sha.is_empty()).then_some(parsed.head_sha),
                has_remote: !parsed.tracking.is_empty(),
                tracking: parsed.tracking,
                remote_info: None,
                ahead: parsed.ahead,
                behind: parsed.behind,
                staged: parsed.staged,
                unstaged: parsed.unstaged,
                total_insertions: 0,
                total_deletions: 0,
                merge_in_progress: parsed.merge_in_progress.then_some(true),
                merge_message: None,
                conflict_files,
                remote_fetch_problem: None,
            };
            self.attach_fetch_problem(location, &mut res);
            return Ok(res);
        }

        // Full status
        let status_opts = GitExecOptions {
            timeout: GIT_STATUS_TIMEOUT,
            ..GitExecOptions::default()
        };
        match exec_git_detailed(
            location,
            &["rev-parse", "--is-inside-work-tree"],
            &status_opts,
        ) {
            Ok(out) if out.trim() == "false" => return Ok(non_repo_status()),
            Ok(_) => {}
            Err(err) if is_non_repo_error(location, &err) => return Ok(non_repo_status()),
            Err(err) => return Err(err.message),
        }

        let status_out = exec_git_opts(
            location,
            &with_options(submodules, &["status", "--porcelain=v2", "-b"]),
            &status_opts,
        )?;
        let remote_out = match exec_git_opts(location, &["remote", "-v"], &status_opts) {
            Ok(out) => out,
            Err(err) if is_git_admission_error(&err) => return Err(err),
            Err(_) => String::new(),
        };
        let staged_numstat =
            match exec_git_opts(location, &["diff", "--cached", "--numstat"], &status_opts) {
                Ok(out) => Some(out),
                Err(err) if is_git_admission_error(&err) => return Err(err),
                Err(_) => None,
            };
        let unstaged_numstat = match exec_git_opts(
            location,
            &with_options(submodules, &["diff", "--numstat"]),
            &status_opts,
        ) {
            Ok(out) => Some(out),
            Err(err) if is_git_admission_error(&err) => return Err(err),
            Err(_) => None,
        };

        let mut parsed = parse_status_porcelain_v2(&status_out);
        self.clear_inherited_start_point_upstream(
            location,
            &parsed.branch,
            &mut parsed.tracking,
            &mut parsed.ahead,
            &mut parsed.behind,
        );
        let (has_remote, remote_info) = parse_remote_info(&remote_out);
        let remote_info =
            remote_info.map(|info| self.remote_identity.resolve(location, info, None));
        apply_numstat_counts(
            &mut parsed,
            staged_numstat.as_deref(),
            unstaged_numstat.as_deref(),
        );

        if parsed.unstaged.iter().any(|f| f.status == "?") {
            let ls_out = match exec_git_opts(
                location,
                &["ls-files", "--others", "--exclude-standard", "-z"],
                &status_opts,
            ) {
                Ok(out) => out,
                Err(err) if is_git_admission_error(&err) => return Err(err),
                Err(_) => String::new(),
            };
            expand_untracked_entries(&mut parsed, &ls_out);
            let root = self.contained_root(location).ok();
            for entry in &mut parsed.unstaged {
                if entry.status == "?" {
                    entry.insertions =
                        self.read_untracked_insertions(location, root.as_ref(), &entry.path);
                }
            }
        }

        let (total_insertions, total_deletions) = sum_change_totals(&parsed);
        let (merge_in_progress, conflict_files, merge_message) = if parsed.merge_in_progress {
            let head_num = exec_git_opts(location, &["diff", "HEAD", "--numstat"], &status_opts)
                .unwrap_or_default();
            let stats: HashMap<String, (usize, usize)> = parse_diff_numstat(&head_num)
                .into_iter()
                .map(|e| (e.path, (e.insertions, e.deletions)))
                .collect();
            let conflicts = parsed
                .conflict_files
                .iter()
                .map(|p| {
                    let (ins, del) = stats.get(p).copied().unwrap_or((0, 0));
                    GitFileChange {
                        path: p.clone(),
                        old_path: None,
                        status: "U".to_owned(),
                        staged: false,
                        insertions: ins,
                        deletions: del,
                    }
                })
                .collect();
            let msg = self.read_merge_message(location);
            (Some(true), Some(conflicts), msg)
        } else {
            (None, None, None)
        };

        let mut res = GitStatusResult {
            detail: None,
            is_repo: true,
            branch: parsed.branch,
            head_sha: (!parsed.head_sha.is_empty()).then_some(parsed.head_sha),
            tracking: parsed.tracking,
            has_remote,
            remote_info,
            ahead: parsed.ahead,
            behind: parsed.behind,
            staged: parsed.staged,
            unstaged: parsed.unstaged,
            total_insertions,
            total_deletions,
            merge_in_progress,
            merge_message,
            conflict_files,
            remote_fetch_problem: None,
        };
        self.attach_fetch_problem(location, &mut res);
        Ok(res)
    }

    pub(super) fn read_untracked_insertions(
        &self,
        location: &ProjectLocation,
        root: Option<&ContainedRoot>,
        rel_path: &str,
    ) -> usize {
        // A link in WSL counts as no lines, so a status never asks about one.
        let Some(full) = root.and_then(|root| self.resolve_without_links(root, rel_path)) else {
            return 0;
        };
        let Ok(meta) = fs::metadata(&full) else {
            return 0;
        };
        if !meta.is_file() {
            return 0;
        }
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let signature = format!("{}:{mtime_ns}", meta.len());
        let cache_key = format!("{}|{rel_path}", location.identity());
        {
            let cache = self
                .untracked_stats_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some((sig, ins)) = cache.get(&cache_key)
                && sig == &signature
            {
                return *ins;
            }
        }
        let insertions = if meta.len() > MAX_UNTRACKED_LINE_COUNT_BYTES as u64 {
            0
        } else {
            count_untracked_file_insertions(&full, MAX_UNTRACKED_LINE_COUNT_BYTES)
        };
        let mut cache = self
            .untracked_stats_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if cache.len() > 2048 {
            cache.clear();
        }
        cache.insert(cache_key, (signature, insertions));
        insertions
    }

    pub(super) fn read_merge_message(&self, location: &ProjectLocation) -> Option<String> {
        let raw_path = exec_git(
            location,
            &[
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "MERGE_MSG",
            ],
        )
        .ok()?;
        let trimmed_path = raw_path.trim();
        if trimmed_path.is_empty() {
            return None;
        }
        let message_path = location.host_path(trimmed_path);
        let meta = fs::metadata(&message_path).ok()?;
        if meta.len() > MAX_MERGE_MESSAGE_BYTES as u64 {
            return None;
        }
        let raw = fs::read_to_string(&message_path).ok()?;
        let cleaned = strip_commit_message_comments(&raw);
        (!cleaned.is_empty()).then_some(cleaned)
    }

    pub(super) fn get_diff_internal(
        &self,
        location: &ProjectLocation,
        file_path: Option<&str>,
        staged: bool,
        max_buffer: Option<usize>,
    ) -> Result<String, String> {
        self.get_diff_under(location, &OnceCell::new(), file_path, staged, max_buffer)
    }

    /// [`Self::get_diff_internal`] for a batch, which opens the root once.
    fn get_diff_under(
        &self,
        location: &ProjectLocation,
        root: &OnceCell<Result<ContainedRoot, ResolveError>>,
        file_path: Option<&str>,
        staged: bool,
        max_buffer: Option<usize>,
    ) -> Result<String, String> {
        let normalized_file = match file_path {
            Some(fp) => Some(normalize_project_relative_path(fp)?),
            None => None,
        };
        let mut args = vec!["diff"];
        if staged {
            args.push("--cached");
        }
        if let Some(ref fp) = normalized_file {
            args.push("--");
            args.push(fp.as_str());
        }
        let submodules = self.own_submodule_options(location);
        let args = with_options(&submodules, &args);
        let opts = GitExecOptions {
            timeout: GIT_DIFF_TIMEOUT,
            max_buffer: max_buffer.unwrap_or(MAX_GIT_STDOUT_BYTES),
            ..GitExecOptions::default()
        };
        let mut diff = exec_git_opts(location, &args, &opts)?;
        if let Some(ref fp) = normalized_file {
            let is_combined = diff
                .lines()
                .any(|l| l.starts_with("diff --cc") || l.starts_with("diff --combined"));
            if is_combined
                && let Ok(head_diff) =
                    exec_git_opts(location, &["diff", "HEAD", "--", fp.as_str()], &opts)
                && !head_diff.trim().is_empty()
            {
                diff = head_diff;
            }
            if diff.trim().is_empty() {
                let found = match root.get_or_init(|| self.contained_root(location)) {
                    Ok(root) => self.resolve_in(root, fp),
                    Err(err) => Err(err.clone()),
                };
                if let Err(ResolveError::Failed(message)) = &found {
                    return Err(message.clone());
                }
                if found.is_ok() {
                    let no_index_opts = GitExecOptions {
                        timeout: GIT_DIFF_TIMEOUT,
                        max_buffer: max_buffer.unwrap_or(MAX_GIT_STDOUT_BYTES),
                        allow_non_zero_with_stdout: true,
                        accepted_exit_codes: &[1],
                        ..GitExecOptions::default()
                    };
                    if let Ok(out) = exec_git_opts(
                        location,
                        &["diff", "--no-index", "--", "/dev/null", fp.as_str()],
                        &no_index_opts,
                    ) {
                        diff = out;
                    } else if max_buffer.is_some() {
                        return exec_git_opts(
                            location,
                            &["diff", "--no-index", "--", "/dev/null", fp.as_str()],
                            &no_index_opts,
                        );
                    }
                }
            }
        }
        Ok(diff)
    }

    pub(super) fn handle_get_git_status(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let detail = payload
            .get("detail")
            .and_then(Value::as_str)
            .unwrap_or("full");
        let status = self.get_status_internal(&location, detail)?;
        serde_json::to_value(status).map_err(|e| e.to_string())
    }

    pub(super) fn handle_get_git_diff(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let file_path = payload.get("filePath").and_then(Value::as_str);
        let staged = payload
            .get("staged")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let diff = self.get_diff_internal(&location, file_path, staged, None)?;
        Ok(json!({ "diff": diff }))
    }

    pub(super) fn handle_get_git_diff_batch(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let untracked_paths: Vec<String> = payload
            .get("untrackedPaths")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();

        let opts = GitExecOptions {
            timeout: GIT_DIFF_TIMEOUT,
            ..GitExecOptions::default()
        };
        let staged = {
            let raw = exec_git_opts(&location, &["diff", "--cached"], &opts).unwrap_or_default();
            split_combined_diff(&raw)
        };
        let mut unstaged = {
            let submodules = self.own_submodule_options(&location);
            let args = with_options(&submodules, &["diff"]);
            let raw = exec_git_opts(&location, &args, &opts).unwrap_or_default();
            split_combined_diff(&raw)
        };
        let root = OnceCell::new();
        for file_path in untracked_paths {
            if let Ok(diff) = self.get_diff_under(&location, &root, Some(&file_path), false, None)
                && !diff.trim().is_empty()
            {
                unstaged.insert(file_path, Value::String(diff));
            }
        }
        Ok(Value::Object(Map::from_iter([
            ("staged".to_owned(), Value::Object(staged)),
            ("unstaged".to_owned(), Value::Object(unstaged)),
        ])))
    }

    pub(super) fn handle_get_git_file_content(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "filePath")?;
        let file_path = normalize_project_relative_path(raw_path)?;
        let staged = payload
            .get("staged")
            .and_then(Value::as_bool)
            .ok_or_else(|| "staged is required".to_owned())?;
        let opts = GitExecOptions {
            timeout: GIT_DIFF_TIMEOUT,
            ..GitExecOptions::default()
        };
        if staged {
            let head_spec = format!("HEAD:{file_path}");
            let idx_spec = format!(":{file_path}");
            let old_content =
                exec_git_opts(&location, &["show", &head_spec], &opts).unwrap_or_default();
            let new_content =
                exec_git_opts(&location, &["show", &idx_spec], &opts).unwrap_or_default();
            return Ok(json!({ "oldContent": old_content, "newContent": new_content }));
        }
        let idx_spec = format!(":{file_path}");
        let old_content = exec_git_opts(&location, &["show", &idx_spec], &opts).unwrap_or_default();
        let new_content = match self.resolve_project_entry(&location, &file_path) {
            Ok((_, path)) => fs::read_to_string(path).unwrap_or_default(),
            Err(ResolveError::Failed(message)) => return Err(message),
            Err(_) => String::new(),
        };
        Ok(json!({ "oldContent": old_content, "newContent": new_content }))
    }

    pub(super) fn handle_git_stage(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let file_path = required_str(payload, "filePath")?;
        exec_git(&location, &["add", "--", &format!(":(literal){file_path}")])?;
        Ok(Value::Null)
    }

    pub(super) fn handle_git_stage_paths(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let arr = payload
            .get("filePaths")
            .and_then(Value::as_array)
            .ok_or_else(|| "filePaths must be an array".to_owned())?;
        if arr.is_empty() || arr.len() > 5_000 {
            return Err("filePaths must have between 1 and 5000 entries".to_owned());
        }
        let mut input = String::new();
        for item in arr {
            let p = item
                .as_str()
                .filter(|s| !s.is_empty() && !s.contains('\0'))
                .ok_or_else(|| "filePaths must contain non-empty NUL-free strings".to_owned())?;
            input.push_str(":(literal)");
            input.push_str(p);
            input.push('\0');
        }
        let unstage = payload
            .get("unstage")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let opts = GitExecOptions {
            stdin_input: Some(&input),
            ..GitExecOptions::default()
        };
        if unstage {
            exec_git_opts(
                &location,
                &[
                    "reset",
                    "HEAD",
                    "--pathspec-from-file=-",
                    "--pathspec-file-nul",
                ],
                &opts,
            )?;
        } else {
            exec_git_opts(
                &location,
                &["add", "--pathspec-from-file=-", "--pathspec-file-nul"],
                &opts,
            )?;
        }
        Ok(Value::Null)
    }

    pub(super) fn handle_git_unstage(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let file_path = required_str(payload, "filePath")?;
        exec_git(
            &location,
            &["reset", "HEAD", "--", &format!(":(literal){file_path}")],
        )?;
        Ok(Value::Null)
    }

    pub(super) fn handle_git_revert(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let file_path = required_str(payload, "filePath")?;
        let literal_path = format!(":(literal){file_path}");
        let status_out = exec_git(
            &location,
            &["status", "--porcelain=v2", "--", &literal_path],
        )?;
        let parsed = parse_status_porcelain_v2(&status_out);
        let target_norm = to_forward_slash(file_path);
        if let Some(entry) = parsed.unstaged.iter().find(|e| e.path == target_norm) {
            if entry.status == "?" {
                exec_git(&location, &["clean", "-f", "--", &literal_path])?;
                return Ok(Value::Null);
            }
            if entry.status == "R"
                && let Some(ref old_path) = entry.old_path
            {
                exec_git(&location, &["clean", "-f", "--", &literal_path])?;
                exec_git(
                    &location,
                    &["checkout", "--", &format!(":(literal){old_path}")],
                )?;
                return Ok(Value::Null);
            }
        }
        exec_git(&location, &["checkout", "--", &literal_path])?;
        Ok(Value::Null)
    }

    pub(super) fn handle_git_stage_all(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        exec_git(&location, &["add", "."])?;
        Ok(Value::Null)
    }

    pub(super) fn handle_git_unstage_all(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        exec_git(&location, &["reset", "HEAD"])?;
        Ok(Value::Null)
    }

    pub(super) fn handle_git_revert_all(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        exec_git(&location, &["checkout", "--", "."])?;
        exec_git(&location, &["clean", "-fd"])?;
        Ok(Value::Null)
    }

    pub(super) fn handle_git_commit(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let message = required_str(payload, "message")?;
        let add_all = payload
            .get("addAll")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let reapply_stash = payload.get("reapplyStashCommit").and_then(Value::as_str);

        if add_all {
            exec_git(&location, &["add", "."])?;
        }
        let opts = GitExecOptions {
            timeout: GIT_HOOK_TIMEOUT,
            ..GitExecOptions::default()
        };
        let output = exec_git_opts(&location, &["commit", "-m", message], &opts)?;
        let hash = extract_commit_hash_from_output(&output);

        let mut obj = Map::new();
        obj.insert("hash".to_owned(), json!(hash));
        obj.insert("message".to_owned(), json!(message));

        if let Some(stash_sha) = reapply_stash {
            match self.reapply_pull_stash(&location, stash_sha) {
                StashReapplyOutcome::Reapplied => {
                    obj.insert("stashReapplied".to_owned(), json!(true));
                }
                StashReapplyOutcome::Conflict(files) => {
                    obj.insert("reapplyConflicting".to_owned(), json!(true));
                    obj.insert("stashPreserved".to_owned(), json!(true));
                    obj.insert("conflictFiles".to_owned(), json!(files));
                }
                StashReapplyOutcome::Missing | StashReapplyOutcome::Failed => {
                    obj.insert("stashPreserved".to_owned(), json!(true));
                }
            }
        }

        Ok(Value::Object(obj))
    }

    pub(super) fn handle_git_init(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        exec_git(&location, &["init"])?;
        Ok(Value::Null)
    }

    pub(super) fn handle_git_add_remote(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let remote = required_str(payload, "remote")?;
        let url = required_str(payload, "url")?;
        let opts = GitExecOptions {
            timeout: GIT_STATUS_TIMEOUT,
            ..GitExecOptions::default()
        };
        exec_git_opts(&location, &["remote", "add", remote, url], &opts)?;
        Ok(Value::Null)
    }

    pub(super) fn handle_git_get_range_diff(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let commit = payload.get("commit").and_then(Value::as_str);
        let base = payload.get("base").and_then(Value::as_str);
        let head = payload.get("head").and_then(Value::as_str);
        if commit.is_some() == base.is_some() || (commit.is_some() && head.is_some()) {
            return Err("Specify either commit or base (with optional head).".to_owned());
        }
        if let Some(c) = commit
            && !is_valid_git_revision(c)
        {
            return Err("Invalid commit revision.".to_owned());
        }
        if let Some(b) = base
            && !is_valid_git_revision(b)
        {
            return Err("Invalid base revision.".to_owned());
        }
        if let Some(h) = head
            && !is_valid_git_revision(h)
        {
            return Err("Invalid head revision.".to_owned());
        }
        let merge_base = payload
            .get("mergeBase")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let format = payload
            .get("format")
            .and_then(Value::as_str)
            .unwrap_or("patch");
        let file_paths: Vec<String> = payload
            .get("filePaths")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|p| format!(":(literal){p}"))
                    .collect()
            })
            .unwrap_or_default();

        let mut args: Vec<&str> = Vec::new();
        if let Some(c) = commit {
            args.extend(["show", "--format=", c]);
        } else if let Some(b) = base {
            args.push("diff");
            if merge_base && head.is_some() {
                args.push("--merge-base");
            }
            args.push(b);
            if let Some(h) = head {
                args.push(h);
            }
        }
        if format == "stat" {
            args.push("--stat");
        } else if format == "names" {
            args.push("--name-only");
        }
        args.extend(["--no-color", "--no-ext-diff", "--no-textconv", "--"]);
        for fp in &file_paths {
            args.push(fp.as_str());
        }
        let diff = exec_git(&location, &args)?;
        Ok(json!({ "diff": diff }))
    }

    pub(super) fn handle_git_get_log(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let base = payload.get("base").and_then(Value::as_str);
        let head = payload.get("head").and_then(Value::as_str);
        if let Some(b) = base
            && !is_valid_git_revision(b)
        {
            return Err("Invalid base revision.".to_owned());
        }
        if let Some(h) = head
            && !is_valid_git_revision(h)
        {
            return Err("Invalid head revision.".to_owned());
        }
        let max_count = payload
            .get("maxCount")
            .and_then(Value::as_u64)
            .unwrap_or(20)
            .clamp(1, 200);
        let include_body = payload
            .get("includeBody")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let file_paths: Vec<String> = payload
            .get("filePaths")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|p| format!(":(literal){p}"))
                    .collect()
            })
            .unwrap_or_default();

        let max_arg = format!("--max-count={max_count}");
        let fmt_arg = if include_body {
            "--format=%H%x00%P%x00%an%x00%aI%x00%s%x00%b"
        } else {
            "--format=%H%x00%P%x00%an%x00%aI%x00%s%x00"
        };
        let exclude_base = base.map(|b| format!("^{b}"));

        let mut args = vec![
            "log",
            "-z",
            "--no-show-signature",
            "--no-color",
            &max_arg,
            fmt_arg,
            head.unwrap_or("HEAD"),
        ];
        if let Some(ref eb) = exclude_base {
            args.push(eb.as_str());
        }
        args.push("--");
        for fp in &file_paths {
            args.push(fp.as_str());
        }

        let output = exec_git(&location, &args)?;
        let fields: Vec<&str> = output.split('\0').collect();
        let mut commits = Vec::new();
        let mut i = 0usize;
        while i + 5 < fields.len() {
            let hash = fields[i];
            let parents_raw = fields[i + 1];
            let author_name = fields[i + 2];
            let author_date = fields[i + 3];
            let subject = fields[i + 4];
            let body = fields[i + 5];
            let parents: Vec<&str> = if parents_raw.is_empty() {
                Vec::new()
            } else {
                parents_raw.split(' ').collect()
            };
            let mut commit_obj = json!({
                "hash": hash,
                "parents": parents,
                "authorName": author_name,
                "authorDate": author_date,
                "subject": subject,
            });
            if include_body && let Some(map) = commit_obj.as_object_mut() {
                map.insert("body".to_owned(), json!(body));
            }
            commits.push(commit_obj);
            i += 6;
        }
        Ok(json!({ "commits": commits }))
    }
}
