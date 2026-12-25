//! Experiment worktrees and snapshots.

use super::*;

impl GitWorkspaceService {
    pub(super) fn handle_create_experiment_worktrees(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let parsed: CreateExperimentWorktreesPayload =
            serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
        let location = parsed.project_location;
        self.with_repo_lock(&location, || {
            let source_branch = self.validate_frozen_source_branch(
                &location,
                &parsed.source_branch,
                Some(&parsed.base_commit),
            )?;
            let root_override = parsed.worktree_root.as_deref();
            let omit_repo_dir = parsed.worktree_omit_repo_dir.unwrap_or(false);
            let copy_patterns = parsed.copy_ignored_patterns.unwrap_or_default();

            let mut prepared_paths = Vec::with_capacity(parsed.candidates.len());
            for cand in &parsed.candidates {
                let p = compute_default_worktree_path(
                    self.worktree_home(),
                    &location,
                    &cand.branch,
                    root_override,
                    omit_repo_dir,
                )?;
                prepared_paths.push(p);
            }
            if let Some(first) = prepared_paths.first() {
                ensure_worktree_parent_exists(&location, first)?;
            }

            let mut results: Vec<ExperimentWorktreeBatchItemResult> = parsed
                .candidates
                .iter()
                .map(|c| ExperimentWorktreeBatchItemResult {
                    thread_id: c.thread_id.clone(),
                    branch: c.branch.clone(),
                    path: None,
                    error: None,
                })
                .collect();

            for (idx, cand) in parsed.candidates.iter().enumerate() {
                let wt_path = &prepared_paths[idx];
                if let Err(err) = self.prepare_owned_branch(
                    &location,
                    &cand.branch,
                    &parsed.base_commit,
                    &source_branch,
                    &cand.owner_token,
                ) {
                    results[idx].error = Some(err);
                    continue;
                }
                if let Err(err) = exec_git(&location, &["worktree", "add", wt_path, &cand.branch]) {
                    let msg =
                        match self.delete_branch_with_prune_retry(&location, &cand.branch, true) {
                            Ok(()) => err,
                            Err(rb_err) => {
                                format!(
                                    "Failed to create owned worktree: {err}. Rollback left branch {}: {rb_err}",
                                    cand.branch
                                )
                            }
                        };
                    results[idx].error = Some(msg);
                    continue;
                }
                if !copy_patterns.is_empty() {
                    self.copy_ignored_files_into_worktree(&location, wt_path, &copy_patterns);
                }
                results[idx].path = Some(wt_path.clone());
            }

            Ok(json!({ "candidates": results }))
        })
    }

    pub(super) fn handle_remove_experiment_worktrees(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let parsed: RemoveExperimentWorktreesPayload =
            serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
        let location = parsed.project_location;
        self.with_repo_lock(&location, || {
            let worktrees = self.list_worktrees_internal(&location)?;
            let by_path: HashMap<String, &GitWorktreeInfo> = worktrees
                .iter()
                .map(|w| (comparable_worktree_path(&location, &w.path), w))
                .collect();
            let by_branch: HashMap<String, &GitWorktreeInfo> = worktrees
                .iter()
                .filter(|w| !w.branch.is_empty())
                .map(|w| (w.branch.clone(), w))
                .collect();

            let mut results = Vec::with_capacity(parsed.candidates.len());
            for cand in parsed.candidates {
                let outcome: Result<(), String> = (|| {
                    let at_recorded = cand.worktree_path.as_deref().and_then(|p| {
                        by_path
                            .get(&comparable_worktree_path(&location, p))
                            .copied()
                    });
                    if let Some(wt) = at_recorded
                        && wt.branch != cand.branch
                    {
                        return Err(format!(
                            "Expected worktree branch {}, but found {}",
                            cand.branch, wt.branch
                        ));
                    }
                    let wt = at_recorded.or_else(|| by_branch.get(&cand.branch).copied());
                    let branch_exists = self.branch_exists(&location, &cand.branch)?;
                    let owner = self.read_worktree_owner(&location, &cand.branch)?;
                    if (wt.is_some() || branch_exists || owner.is_some())
                        && owner.as_deref() != Some(cand.owner_token.as_str())
                    {
                        return Err(format!(
                            "Worktree owner mismatch for branch '{}': expected '{}', found '{}'.",
                            cand.branch,
                            cand.owner_token,
                            owner.as_deref().unwrap_or("none")
                        ));
                    }
                    if let Some(wt_info) = wt {
                        if wt_info.is_main {
                            return Err("Cannot remove the main worktree.".to_owned());
                        }
                        self.watcher.unwatch_worktree(&wt_info.path);
                        self.remove_worktree_internal(
                            &location,
                            &wt_info.path,
                            true,
                            false,
                            None,
                            None,
                        )?;
                    }
                    if branch_exists {
                        self.delete_branch_with_prune_retry(&location, &cand.branch, true)?;
                    } else {
                        self.clear_worktree_branch_metadata(&location, &cand.branch);
                    }
                    Ok(())
                })();

                match outcome {
                    Ok(()) => results.push(ExperimentWorktreeBatchItemResult {
                        thread_id: cand.thread_id,
                        branch: cand.branch,
                        path: None,
                        error: None,
                    }),
                    Err(err) => results.push(ExperimentWorktreeBatchItemResult {
                        thread_id: cand.thread_id,
                        branch: cand.branch,
                        path: cand.worktree_path,
                        error: Some(err),
                    }),
                }
            }
            Ok(json!({ "candidates": results }))
        })
    }

    pub(super) fn get_untracked_file_changes(
        &self,
        location: &ProjectLocation,
    ) -> Result<Vec<GitFileChange>, String> {
        let out = exec_git_opts(
            location,
            &["ls-files", "--others", "--exclude-standard", "-z"],
            &GitExecOptions {
                timeout: GIT_DIFF_TIMEOUT,
                ..GitExecOptions::default()
            },
        )?;
        Ok(out
            .split('\0')
            .filter(|s| !s.is_empty())
            .map(|p| GitFileChange {
                path: to_forward_slash(p),
                old_path: None,
                status: "?".to_owned(),
                staged: false,
                insertions: 0,
                deletions: 0,
            })
            .collect())
    }

    pub(super) fn get_head_commit_oid(&self, location: &ProjectLocation) -> Result<String, String> {
        let commit = exec_git(location, &["rev-parse", "--verify", "HEAD^{commit}"])?;
        let trimmed = commit.trim().to_lowercase();
        if !is_full_commit_oid(&trimmed) {
            return Err("Unable to resolve the experiment candidate commit".to_owned());
        }
        Ok(trimmed)
    }

    pub(super) fn capture_candidate_diff_once(
        &self,
        location: &ProjectLocation,
        base_ref: &str,
    ) -> Result<(String, String, Option<usize>), String> {
        let head_commit = self.get_head_commit_oid(location)?;
        if exec_git(
            location,
            &["merge-base", "--is-ancestor", base_ref, &head_commit],
        )
        .is_err()
        {
            return Err(
                "Experiment candidate no longer descends from its frozen base commit".to_owned(),
            );
        }
        let tracked_diff = exec_git_opts(
            location,
            &["diff", base_ref, "--"],
            &GitExecOptions {
                timeout: GIT_DIFF_TIMEOUT,
                max_buffer: MAX_EXPERIMENT_DIFF_LENGTH,
                ..GitExecOptions::default()
            },
        )?;
        let untracked_files = self.get_untracked_file_changes(location)?;
        let mut parts: Vec<String> = if tracked_diff.trim().is_empty() {
            Vec::new()
        } else {
            vec![tracked_diff.trim_end().to_owned()]
        };

        let content_paths: HashSet<String> = untracked_files
            .iter()
            .filter(|f| !is_non_code_asset(&f.path))
            .take(MAX_EXPERIMENT_UNTRACKED_FILES)
            .map(|f| f.path.clone())
            .collect();

        let mut omission_reasons: HashMap<String, OmissionReason> = HashMap::new();
        for file in &untracked_files {
            if !content_paths.contains(&file.path) {
                omission_reasons.insert(
                    file.path.clone(),
                    if is_non_code_asset(&file.path) {
                        OmissionReason::Asset
                    } else {
                        OmissionReason::Count
                    },
                );
            }
        }

        let initial_omission = format_omitted_file_list(
            &untracked_files,
            &omission_reasons,
            MAX_OMITTED_FILE_LIST_LENGTH,
        );
        let available_after_tracked = MAX_EXPERIMENT_DIFF_LENGTH.saturating_sub(tracked_diff.len());
        let omission_reserve =
            available_after_tracked.min(MIN_OMISSION_NOTE_RESERVE.max(initial_omission.len()));
        let content_limit = MAX_EXPERIMENT_DIFF_LENGTH.saturating_sub(omission_reserve);
        let per_file_limit = content_limit.saturating_sub(tracked_diff.len());

        let mut captured_len = parts.first().map_or(0, String::len);
        for file in &untracked_files {
            if !content_paths.contains(&file.path) {
                continue;
            }
            if per_file_limit == 0 {
                omission_reasons.insert(file.path.clone(), OmissionReason::Size);
                continue;
            }
            let diff_res =
                self.get_diff_internal(location, Some(&file.path), false, Some(per_file_limit));
            let diff = match diff_res {
                Ok(d) => d,
                Err(err) => {
                    let lower = err.to_lowercase();
                    if lower.contains("limit") || lower.contains("maxbuffer") {
                        omission_reasons.insert(file.path.clone(), OmissionReason::Size);
                        continue;
                    }
                    return Err(err);
                }
            };
            if diff.trim().is_empty() {
                return Err(format!(
                    "Unable to read untracked candidate file: {}",
                    file.path
                ));
            }
            let trimmed = diff.trim_end();
            let sep = usize::from(!parts.is_empty());
            if captured_len + sep + trimmed.len() > content_limit {
                omission_reasons.insert(file.path.clone(), OmissionReason::Size);
                continue;
            }
            captured_len += sep + trimmed.len();
            parts.push(trimmed.to_owned());
        }

        let captured_diff = parts.join("\n");
        let omission_list = format_omitted_file_list(
            &untracked_files,
            &omission_reasons,
            MAX_OMITTED_FILE_LIST_LENGTH.min(
                MAX_EXPERIMENT_DIFF_LENGTH
                    .saturating_sub(captured_diff.len())
                    .saturating_sub(1),
            ),
        );
        let final_diff = if omission_list.is_empty() {
            captured_diff
        } else if captured_diff.is_empty() {
            omission_list
        } else {
            format!("{captured_diff}\n{omission_list}")
        };

        let final_head = self.get_head_commit_oid(location)?;
        if final_head != head_commit {
            return Err(
                "Experiment candidate changed while its diff was being captured".to_owned(),
            );
        }
        let omitted = (!omission_reasons.is_empty()).then_some(omission_reasons.len());
        Ok((final_diff, head_commit, omitted))
    }

    pub(super) fn handle_capture_experiment_snapshot(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let (hash, candidates) = self.capture_experiment_candidates(payload, |_| {})?;
        Ok(json!({ "hash": hash, "candidates": candidates }))
    }

    /// The one snapshot that judging and merging compare: its hash must not
    /// depend on which of the two asked for it.
    pub(crate) fn capture_experiment_candidates(
        &self,
        payload: &Value,
        mut on_captured: impl FnMut(&ExperimentSnapshotCandidateResult),
    ) -> Result<(String, Vec<ExperimentSnapshotCandidateResult>), String> {
        let parsed: CaptureExperimentSnapshotPayload =
            serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
        if !is_full_commit_oid(&parsed.base_commit) {
            return Err("baseCommit must be a full commit OID.".to_owned());
        }
        let worktrees = self.list_worktrees_internal(&parsed.project_location)?;
        let mut results = Vec::with_capacity(parsed.candidates.len());
        let mut hasher = Sha256::new();

        for cand in parsed.candidates {
            let at_recorded = cand.worktree_path.as_deref().and_then(|rec| {
                let norm = comparable_worktree_path(&parsed.project_location, rec);
                worktrees
                    .iter()
                    .find(|w| comparable_worktree_path(&parsed.project_location, &w.path) == norm)
            });
            if let Some(wt) = at_recorded
                && wt.branch != cand.branch
            {
                return Err(format!(
                    "Expected worktree branch {}, but found {}",
                    cand.branch, wt.branch
                ));
            }
            let wt = at_recorded
                .or_else(|| worktrees.iter().find(|w| w.branch == cand.branch))
                .filter(|w| !w.is_main)
                .ok_or_else(|| "The experiment candidate worktree is unavailable.".to_owned())?;
            self.assert_worktree_owner(&parsed.project_location, &cand.branch, &cand.owner_token)?;

            let wt_loc = parsed.project_location.with_worktree_path(&wt.path);
            let status = self.get_status_internal(&wt_loc, "summary")?;
            if status.branch != cand.branch {
                return Err(format!(
                    "Expected worktree branch {}, but found {}",
                    cand.branch, status.branch
                ));
            }

            let first = self.capture_candidate_diff_once(&wt_loc, &parsed.base_commit)?;
            let second = self.capture_candidate_diff_once(&wt_loc, &parsed.base_commit)?;
            if first != second {
                return Err(
                    "Experiment candidate changed while its diff was being captured".to_owned(),
                );
            }
            let (diff, head_commit, omitted_files) = second;
            let (files, insertions, deletions) = count_unified_diff_stats(&diff);

            hasher.update(cand.thread_id.as_bytes());
            hasher.update(b"\0");
            hasher.update(diff.as_bytes());
            hasher.update(b"\0");
            hasher.update(omitted_files.unwrap_or(0).to_string().as_bytes());
            hasher.update(b"\0");

            let result = ExperimentSnapshotCandidateResult {
                thread_id: cand.thread_id,
                head_commit,
                files,
                insertions,
                deletions,
                omitted_files,
                diff,
            };
            on_captured(&result);
            results.push(result);
        }

        let digest = hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        Ok((digest, results))
    }

    pub(super) fn handle_get_experiment_candidate_stats(
        &self,
        payload: &Value,
    ) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let base_ref = required_str(payload, "baseRef")?;
        if !is_full_commit_oid(base_ref) {
            return Err("Experiment diff base must be a full commit hash".to_owned());
        }
        let head_commit = self.get_head_commit_oid(&location)?;
        if exec_git(
            &location,
            &["merge-base", "--is-ancestor", base_ref, &head_commit],
        )
        .is_err()
        {
            return Err(
                "Experiment candidate no longer descends from its frozen base commit".to_owned(),
            );
        }
        let tracked_numstat = exec_git_opts(
            &location,
            &["diff", "--numstat", base_ref, "--"],
            &GitExecOptions {
                timeout: GIT_DIFF_TIMEOUT,
                max_buffer: 1_000_000,
                ..GitExecOptions::default()
            },
        )?;
        let mut entries = parse_diff_numstat(&tracked_numstat);
        let untracked_files = self.get_untracked_file_changes(&location)?;
        for file in untracked_files
            .iter()
            .filter(|f| !is_non_code_asset(&f.path))
            .take(MAX_EXPERIMENT_UNTRACKED_FILES)
        {
            if let Ok(out) = exec_git_opts(
                &location,
                &[
                    "diff",
                    "--no-index",
                    "--numstat",
                    "--",
                    "/dev/null",
                    &file.path,
                ],
                &GitExecOptions {
                    timeout: GIT_DIFF_TIMEOUT,
                    accepted_exit_codes: &[1],
                    allow_non_zero_with_stdout: true,
                    max_buffer: 64_000,
                    ..GitExecOptions::default()
                },
            ) {
                entries.extend(parse_diff_numstat(&out));
            }
        }
        let final_head = self.get_head_commit_oid(&location)?;
        if final_head != head_commit {
            return Err(
                "Experiment candidate changed while its stats were being captured".to_owned(),
            );
        }
        let insertions: usize = entries.iter().map(|e| e.insertions).sum();
        let deletions: usize = entries.iter().map(|e| e.deletions).sum();
        let mut file_set: HashSet<String> = entries.into_iter().map(|e| e.path).collect();
        for f in untracked_files {
            file_set.insert(f.path);
        }
        Ok(json!({
            "insertions": insertions,
            "deletions": deletions,
            "files": file_set.len(),
        }))
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExperimentWorktreeCandidate {
    pub(super) thread_id: String,
    pub(super) branch: String,
    pub(super) owner_token: String,
    pub(super) worktree_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateExperimentWorktreesPayload {
    pub(super) project_location: ProjectLocation,
    pub(super) source_branch: String,
    pub(super) base_commit: String,
    pub(super) candidates: Vec<ExperimentWorktreeCandidate>,
    pub(super) worktree_root: Option<String>,
    pub(super) worktree_omit_repo_dir: Option<bool>,
    pub(super) copy_ignored_patterns: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemoveExperimentWorktreesPayload {
    pub(super) project_location: ProjectLocation,
    pub(super) candidates: Vec<ExperimentWorktreeCandidate>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CaptureExperimentSnapshotPayload {
    #[allow(dead_code)]
    pub(super) experiment_id: String,
    pub(super) project_location: ProjectLocation,
    pub(super) base_commit: String,
    pub(super) candidates: Vec<ExperimentWorktreeCandidate>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExperimentWorktreeBatchItemResult {
    pub(super) thread_id: String,
    pub(super) branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExperimentSnapshotCandidateResult {
    pub(crate) thread_id: String,
    head_commit: String,
    pub(crate) files: usize,
    pub(crate) insertions: usize,
    pub(crate) deletions: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) omitted_files: Option<usize>,
    #[serde(skip)]
    pub(crate) diff: String,
}

pub(super) const NON_CODE_ASSET_EXTENSIONS: &[&str] = &[
    "7z", "avi", "avif", "bmp", "eot", "flac", "gif", "gz", "heic", "ico", "jpeg", "jpg", "m4a",
    "mkv", "mov", "mp3", "mp4", "ogg", "otf", "pdf", "png", "psd", "rar", "sketch", "svg", "tar",
    "tgz", "tif", "tiff", "ttf", "wav", "webm", "webp", "woff", "woff2", "zip",
];

pub(super) fn is_non_code_asset(path: &str) -> bool {
    let Some(ext) = path.rsplit('.').next() else {
        return false;
    };
    if ext == path {
        return false;
    }
    let lower = ext.to_ascii_lowercase();
    NON_CODE_ASSET_EXTENSIONS.contains(&lower.as_str())
}

#[derive(Debug, Clone, Copy)]
pub(super) enum OmissionReason {
    Asset,
    Count,
    Size,
}

pub(super) fn format_omitted_file_list(
    files: &[GitFileChange],
    reasons: &HashMap<String, OmissionReason>,
    max_len: usize,
) -> String {
    if reasons.is_empty() || max_len == 0 {
        return String::new();
    }
    let header = "PORACODE NOTICE: The following untracked files are part of this solution, but their contents were omitted from AI comparison:";
    let mut lines = vec![header.to_owned()];
    let mut len = header.len();
    let mut listed = 0usize;
    for file in files {
        let Some(reason) = reasons.get(&file.path) else {
            continue;
        };
        let label = match reason {
            OmissionReason::Asset => "non-code asset",
            OmissionReason::Count => "untracked content limit",
            OmissionReason::Size => "diff size limit",
        };
        let encoded_path = serde_json::to_string(&file.path).unwrap_or_else(|_| file.path.clone());
        let line = format!("- {encoded_path} ({label})");
        if len + line.len() + 1 > max_len {
            break;
        }
        len += line.len() + 1;
        lines.push(line);
        listed += 1;
    }
    if listed < reasons.len() {
        let summary = format!("- …and {} more omitted file paths", reasons.len() - listed);
        if len + summary.len() < max_len {
            lines.push(summary);
        }
    }
    lines.join("\n")
}

pub(super) fn count_unified_diff_stats(diff: &str) -> (usize, usize, usize) {
    let mut files = 0usize;
    let mut insertions = 0usize;
    let mut deletions = 0usize;
    for line in diff.lines() {
        if line.starts_with("diff --git ") {
            files += 1;
        } else if line.starts_with('+') && !line.starts_with("+++ ") {
            insertions += 1;
        } else if line.starts_with('-') && !line.starts_with("--- ") {
            deletions += 1;
        }
    }
    (files, insertions, deletions)
}
