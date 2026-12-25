//! File checkpoints.

use super::*;

// ---------------------------------------------------------------------------
// Group 3: File Checkpoints
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileCheckpointChangedFile {
    pub(crate) path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) old_path: Option<String>,
    pub(crate) status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileCheckpointMetadata {
    pub(super) thread_id: String,
    pub(super) checkpoint_item_id: String,
    pub(crate) ref_name: String,
    pub(crate) commit: String,
    pub(super) captured_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) base_checkpoint_item_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) base_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) changed_files: Option<Vec<FileCheckpointChangedFile>>,
}

impl FileCheckpointMetadata {
    pub(super) fn to_record_value(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("threadId".to_owned(), json!(self.thread_id));
        obj.insert(
            "checkpointItemId".to_owned(),
            json!(self.checkpoint_item_id),
        );
        obj.insert("ref".to_owned(), json!(self.ref_name));
        obj.insert("commit".to_owned(), json!(self.commit));
        obj.insert("capturedAt".to_owned(), json!(self.captured_at));
        Value::Object(obj)
    }

    pub(super) fn to_turn_value(&self) -> Option<Value> {
        let base_id = self.base_checkpoint_item_id.as_ref()?;
        let base_ref = self.base_ref.as_ref()?;
        let changed = self.changed_files.as_ref()?;
        let mut obj = Map::new();
        obj.insert("threadId".to_owned(), json!(self.thread_id));
        obj.insert(
            "checkpointItemId".to_owned(),
            json!(self.checkpoint_item_id),
        );
        obj.insert("ref".to_owned(), json!(self.ref_name));
        obj.insert("commit".to_owned(), json!(self.commit));
        obj.insert("capturedAt".to_owned(), json!(self.captured_at));
        obj.insert("baseCheckpointItemId".to_owned(), json!(base_id));
        obj.insert("baseRef".to_owned(), json!(base_ref));
        obj.insert("changedFiles".to_owned(), json!(changed));
        Some(Value::Object(obj))
    }
}

/// The ref of a checkpoint, in every repository that has a snapshot for it.
pub(crate) fn checkpoint_ref_name(thread_id: &str, item_id: &str) -> String {
    checkpoint_ref(thread_id, item_id, CHECKPOINT_REF_ROOT)
}

/// Holds what a rewind of `thread_id` would undo, until the rewind is done.
fn rewind_ref_name(thread_id: &str, part: &str) -> String {
    format!(
        "{REWIND_REF_ROOT}/{}/{part}",
        checkpoint_ref_segment(thread_id)
    )
}

pub(super) fn checkpoint_ref_segment(value: &str) -> String {
    URL_SAFE_NO_PAD.encode(value.as_bytes())
}

pub(super) fn checkpoint_ref(thread_id: &str, item_id: &str, root: &str) -> String {
    format!(
        "{root}/{}/{}",
        checkpoint_ref_segment(thread_id),
        checkpoint_ref_segment(item_id)
    )
}

pub(super) fn parse_checkpoint_metadata(
    body: &str,
    ref_name: &str,
    commit: &str,
) -> Option<FileCheckpointMetadata> {
    let json_line = body
        .lines()
        .map(str::trim)
        .find(|line| line.starts_with('{') && line.ends_with('}'))?;
    let val: Value = serde_json::from_str(json_line).ok()?;
    let obj = val.as_object()?;
    let thread_id = obj.get("threadId").and_then(Value::as_str)?.to_owned();
    let checkpoint_item_id = obj
        .get("checkpointItemId")
        .and_then(Value::as_str)?
        .to_owned();
    let captured_at = obj.get("capturedAt").and_then(Value::as_str)?.to_owned();
    let base_checkpoint_item_id = obj
        .get("baseCheckpointItemId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let base_ref = obj
        .get("baseRef")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let changed_files = obj
        .get("changedFiles")
        .and_then(|v| serde_json::from_value::<Vec<FileCheckpointChangedFile>>(v.clone()).ok());
    Some(FileCheckpointMetadata {
        thread_id,
        checkpoint_item_id,
        ref_name: ref_name.to_owned(),
        commit: commit.to_owned(),
        captured_at,
        base_checkpoint_item_id,
        base_ref,
        changed_files,
    })
}

pub(super) fn parse_name_status_line(line: &str) -> Option<FileCheckpointChangedFile> {
    let parts: Vec<&str> = line.trim_end_matches('\r').split('\t').collect();
    let status = *parts.first()?;
    if status.is_empty() {
        return None;
    }
    if status.starts_with('R') || status.starts_with('C') {
        let old_path = parts.get(1).copied().filter(|s| !s.is_empty())?;
        let path = parts.get(2).copied().filter(|s| !s.is_empty())?;
        return Some(FileCheckpointChangedFile {
            path: to_forward_slash(path),
            old_path: Some(to_forward_slash(old_path)),
            status: status.to_owned(),
        });
    }
    let path = parts.get(1).copied().filter(|s| !s.is_empty())?;
    Some(FileCheckpointChangedFile {
        path: to_forward_slash(path),
        old_path: None,
        status: status.to_owned(),
    })
}

impl GitWorkspaceService {
    pub(super) fn write_checkpoint_snapshot(
        &self,
        location: &ProjectLocation,
        thread_id: &str,
        checkpoint_item_id: &str,
        base_checkpoint_item_id: Option<&str>,
        base_ref: Option<&str>,
        changed_files: Option<&[FileCheckpointChangedFile]>,
    ) -> Result<FileCheckpointMetadata, String> {
        let ref_name = checkpoint_ref(thread_id, checkpoint_item_id, CHECKPOINT_REF_ROOT);
        let captured_at = now_iso_utc();
        let mut meta_obj = Map::new();
        meta_obj.insert("threadId".to_owned(), json!(thread_id));
        meta_obj.insert("checkpointItemId".to_owned(), json!(checkpoint_item_id));
        meta_obj.insert("capturedAt".to_owned(), json!(captured_at));
        meta_obj.insert("ref".to_owned(), json!(ref_name));
        if let Some(base_id) = base_checkpoint_item_id {
            meta_obj.insert("baseCheckpointItemId".to_owned(), json!(base_id));
        }
        if let Some(br) = base_ref {
            meta_obj.insert("baseRef".to_owned(), json!(br));
        }
        if let Some(cf) = changed_files {
            meta_obj.insert("changedFiles".to_owned(), json!(cf));
        }
        let message = format!("Poracode checkpoint\n\n{}\n", Value::Object(meta_obj));
        let commit = self.write_snapshot(location, &ref_name, &message, &[])?;
        Ok(FileCheckpointMetadata {
            thread_id: thread_id.to_owned(),
            checkpoint_item_id: checkpoint_item_id.to_owned(),
            ref_name,
            commit,
            captured_at,
            base_checkpoint_item_id: base_checkpoint_item_id.map(str::to_owned),
            base_ref: base_ref.map(str::to_owned),
            changed_files: changed_files.map(<[FileCheckpointChangedFile]>::to_vec),
        })
    }

    /// The snapshot of one repository of a checkpoint that spans several. What
    /// its turn changed is in the database, because a repository without a
    /// snapshot can have changed too.
    pub(crate) fn write_repository_snapshot(
        &self,
        location: &ProjectLocation,
        ref_name: &str,
        thread_id: &str,
        checkpoint_item_id: &str,
        captured_at: &str,
        exclude: &[String],
    ) -> Result<String, String> {
        let meta = json!({
            "threadId": thread_id,
            "checkpointItemId": checkpoint_item_id,
            "capturedAt": captured_at,
            "ref": ref_name,
        });
        let message = format!("Poracode checkpoint\n\n{meta}\n");
        self.write_snapshot(location, ref_name, &message, exclude)
    }

    /// Commits the files of `location` to `ref_name` without touching the
    /// index or HEAD. `exclude` lists folders inside it, with forward slashes,
    /// that hold repositories of their own: `git add` would record those as
    /// commits, and fails for one that has no commit yet.
    pub(crate) fn write_snapshot(
        &self,
        location: &ProjectLocation,
        ref_name: &str,
        message: &str,
        exclude: &[String],
    ) -> Result<String, String> {
        if exclude.is_empty()
            && !location.is_wsl()
            && let Some(resp) = self.helper.query(
                &self.base_dir,
                json!({
                    "kind": "checkpoint",
                    "rootPath": location.fs_path(),
                    "refName": ref_name,
                    "message": message,
                    "timeoutMs": CHECKPOINT_TIMEOUT_MS,
                }),
            )
            && let Some(commit) = resp.get("commit").and_then(Value::as_str)
        {
            return Ok(commit.to_owned());
        }

        exec_git(location, &["rev-parse", "--is-inside-work-tree"])?;
        let real_index = exec_git(
            location,
            &["rev-parse", "--path-format=absolute", "--git-path", "index"],
        )?
        .trim()
        .to_owned();
        let temp_index = format!("{real_index}.poracode-{}", Uuid::new_v4());
        let env = &[("GIT_INDEX_FILE", temp_index.as_str())];
        let idx_opts = GitExecOptions {
            timeout: Duration::from_millis(CHECKPOINT_TIMEOUT_MS),
            env,
            ..GitExecOptions::default()
        };

        let write_res: Result<String, String> = (|| {
            let copied = fs::copy(
                location.host_path(&real_index),
                location.host_path(&temp_index),
            );
            if copied.is_err() {
                let base_tree = exec_git(location, &["rev-parse", "--verify", "HEAD^{tree}"])
                    .map(|s| s.trim().to_owned())
                    .unwrap_or_else(|_| EMPTY_TREE_OID.to_owned());
                exec_git_opts(location, &["read-tree", &base_tree], &idx_opts)?;
            }
            if exclude.is_empty() {
                exec_git_opts(location, &["add", "-A", "--", "."], &idx_opts)?;
            } else {
                stage_without(location, exclude, &idx_opts)?;
            }
            let tree = exec_git_opts(location, &["write-tree"], &idx_opts)?
                .trim()
                .to_owned();
            let head = self.resolve_commit_oid(location, "HEAD");
            let mut commit_args = vec!["commit-tree", &tree];
            if let Some(ref h) = head {
                commit_args.extend(["-p", h.as_str()]);
            }
            commit_args.extend(["-F", "-"]);

            let mut check_env = vec![("GIT_INDEX_FILE", temp_index.as_str()), ("LC_ALL", "C")];
            let commit_opts = GitExecOptions {
                timeout: Duration::from_millis(CHECKPOINT_TIMEOUT_MS),
                env: &check_env,
                stdin_input: Some(message),
                ..GitExecOptions::default()
            };
            let commit = match exec_git_detailed(location, &commit_args, &commit_opts) {
                Ok(out) => out.trim().to_owned(),
                Err(err) => {
                    if !is_missing_git_identity_error(&err.message)
                        && !is_missing_git_identity_error(&err.stderr)
                    {
                        return Err(err.message);
                    }
                    check_env.clear();
                    check_env.push(("GIT_INDEX_FILE", temp_index.as_str()));
                    check_env.extend_from_slice(CHECKPOINT_FALLBACK_ENV);
                    let fb_opts = GitExecOptions {
                        timeout: Duration::from_millis(CHECKPOINT_TIMEOUT_MS),
                        env: &check_env,
                        stdin_input: Some(message),
                        ..GitExecOptions::default()
                    };
                    exec_git_opts(location, &commit_args, &fb_opts)?
                        .trim()
                        .to_owned()
                }
            };
            exec_git(location, &["update-ref", ref_name, &commit])?;
            Ok(commit)
        })();

        let _ = fs::remove_file(location.host_path(&temp_index));
        write_res
    }

    /// The files that differ between two revisions.
    pub(crate) fn changed_files_between(
        &self,
        location: &ProjectLocation,
        base: &str,
        current: &str,
    ) -> Result<Vec<FileCheckpointChangedFile>, String> {
        let diff = exec_git(location, &["diff", "--name-status", "-M", base, current])?;
        Ok(diff.lines().filter_map(parse_name_status_line).collect())
    }

    pub(super) fn read_checkpoint_metadata(
        &self,
        location: &ProjectLocation,
        ref_name: &str,
    ) -> Option<FileCheckpointMetadata> {
        let rev = format!("{ref_name}^{{commit}}");
        let commit = exec_git(location, &["rev-parse", "--verify", &rev])
            .ok()?
            .trim()
            .to_owned();
        if commit.is_empty() {
            return None;
        }
        let body = exec_git(location, &["log", "-1", "--format=%B", ref_name]).ok()?;
        parse_checkpoint_metadata(&body, ref_name, &commit)
    }

    pub(crate) fn read_checkpoint_for_item(
        &self,
        location: &ProjectLocation,
        thread_id: &str,
        item_id: &str,
    ) -> Result<FileCheckpointMetadata, String> {
        for root in [CHECKPOINT_REF_ROOT, LEGACY_CHECKPOINT_REF_ROOT] {
            let ref_name = checkpoint_ref(thread_id, item_id, root);
            if let Some(meta) = self.read_checkpoint_metadata(location, &ref_name) {
                return Ok(meta);
            }
        }
        Err(format!("No file checkpoint exists for item {item_id}."))
    }

    pub(super) fn handle_create_file_checkpoint(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = required_str(payload, "threadId")?;
        let checkpoint_item_id = required_str(payload, "checkpointItemId")?;
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let meta = self.write_checkpoint_snapshot(
            &location,
            thread_id,
            checkpoint_item_id,
            None,
            None,
            None,
        )?;
        Ok(json!({ "checkpoint": meta.to_record_value() }))
    }

    pub(super) fn handle_finalize_file_checkpoint(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = required_str(payload, "threadId")?;
        let checkpoint_item_id = required_str(payload, "checkpointItemId")?;
        let base_checkpoint_item_id = required_str(payload, "baseCheckpointItemId")?;
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;

        let base = self.read_checkpoint_for_item(&location, thread_id, base_checkpoint_item_id)?;
        let initial = self.write_checkpoint_snapshot(
            &location,
            thread_id,
            checkpoint_item_id,
            Some(base_checkpoint_item_id),
            Some(&base.ref_name),
            Some(&[]),
        )?;
        let changed_files =
            self.changed_files_between(&location, &base.ref_name, &initial.ref_name)?;
        let finalized = self.write_checkpoint_snapshot(
            &location,
            thread_id,
            checkpoint_item_id,
            Some(base_checkpoint_item_id),
            Some(&base.ref_name),
            Some(&changed_files),
        )?;
        let turn_val = finalized
            .to_turn_value()
            .ok_or_else(|| "Failed to serialize finalized checkpoint.".to_owned())?;
        Ok(json!({ "checkpoint": turn_val }))
    }

    pub(super) fn handle_list_file_checkpoints(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = required_str(payload, "threadId")?;
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let seg = checkpoint_ref_segment(thread_id);
        let prefix_cur = format!("{CHECKPOINT_REF_ROOT}/{seg}/");
        let prefix_leg = format!("{LEGACY_CHECKPOINT_REF_ROOT}/{seg}/");

        let mut checkpoints = Vec::new();
        let mut turns = Vec::new();

        let batched = exec_git(
            &location,
            &[
                "for-each-ref",
                "--format=%(refname)%00%(objecttype)%00%(objectname)%00%(contents)%00",
                &prefix_cur,
                &prefix_leg,
            ],
        );

        let mut parsed_entries: Option<Vec<FileCheckpointMetadata>> = None;
        if let Ok(out) = batched {
            let fields: Vec<&str> = out.split('\0').collect();
            if fields.len() % 4 == 1 && fields.last().is_some_and(|s| s.trim().is_empty()) {
                let mut list = Vec::new();
                let mut idx = 0usize;
                while idx + 4 < fields.len() {
                    let ref_name = fields[idx].trim();
                    let obj_type = fields[idx + 1];
                    let commit = fields[idx + 2];
                    let body = fields[idx + 3];
                    if obj_type == "commit" {
                        if let Some(meta) = parse_checkpoint_metadata(body, ref_name, commit) {
                            list.push(meta);
                        }
                    } else if let Some(meta) = self.read_checkpoint_metadata(&location, ref_name) {
                        list.push(meta);
                    }
                    idx += 4;
                }
                parsed_entries = Some(list);
            }
        }

        let entries = match parsed_entries {
            Some(e) => e,
            None => {
                let ref_list = exec_git(
                    &location,
                    &[
                        "for-each-ref",
                        "--format=%(refname)",
                        &prefix_cur,
                        &prefix_leg,
                    ],
                )?;
                ref_list
                    .lines()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .filter_map(|r| self.read_checkpoint_metadata(&location, r))
                    .collect()
            }
        };

        for meta in entries {
            if meta.thread_id != thread_id {
                continue;
            }
            checkpoints.push(meta.to_record_value());
            if let Some(turn_val) = meta.to_turn_value() {
                turns.push(turn_val);
            }
        }

        Ok(json!({ "checkpoints": checkpoints, "turns": turns }))
    }

    pub(super) fn handle_restore_file_checkpoint(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = required_str(payload, "threadId")?;
        let checkpoint_item_id = required_str(payload, "checkpointItemId")?;
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;

        let meta = self.read_checkpoint_for_item(&location, thread_id, checkpoint_item_id)?;
        self.restore_files(&location, &meta.ref_name)?;
        Ok(Value::Null)
    }

    /// Puts the files of `source`, a commit or a snapshot ref, back. HEAD stays
    /// where it is and nothing is left staged. Repositories inside this one are
    /// not touched: `clean` skips them unless it is forced twice, and a
    /// `submodule.recurse` setting must not make the other steps enter them.
    pub(crate) fn restore_files(
        &self,
        location: &ProjectLocation,
        source: &str,
    ) -> Result<(), String> {
        // A checkpoint of a project inside a larger repository covers only the
        // project folder, so nothing outside it may be put back.
        let prefix = exec_git(location, &["rev-parse", "--show-prefix"])?;
        let subfolder = !prefix.trim().is_empty();
        // `restore` refuses a conflicted path that the checkpoint lacks.
        if subfolder
            && !exec_git(location, &["ls-files", "--unmerged", "--", "."])?
                .trim()
                .is_empty()
        {
            exec_git(location, &["reset", "--quiet", "--", "."])?;
        }
        exec_git(location, &["clean", "-fd"])?;
        if subfolder {
            let saved = exec_git(location, &["ls-tree", "--name-only", source, "--", "."])?;
            if saved.trim().is_empty() {
                exec_git(
                    location,
                    &["rm", "-r", "-f", "--quiet", "--ignore-unmatch", "--", "."],
                )?;
            } else {
                let source = format!("--source={source}");
                exec_git(
                    location,
                    &["restore", &source, "--staged", "--worktree", "--", "."],
                )?;
            }
            if self.resolve_commit_oid(location, "HEAD").is_some() {
                exec_git(location, &["reset", "--quiet", "HEAD", "--", "."])?;
            }
            return Ok(());
        }
        exec_git(
            location,
            &[
                "read-tree",
                "--reset",
                "-u",
                "--no-recurse-submodules",
                source,
            ],
        )?;
        if self.resolve_commit_oid(location, "HEAD").is_some() {
            exec_git(
                location,
                &[
                    "reset",
                    "--mixed",
                    "--quiet",
                    "--no-recurse-submodules",
                    "HEAD",
                ],
            )?;
        }
        Ok(())
    }

    /// Saves the files and the index so that [`Self::undo_restore`] can bring
    /// both back. Returns the ref of the files.
    pub(crate) fn save_before_restore(
        &self,
        location: &ProjectLocation,
        thread_id: &str,
        exclude: &[String],
    ) -> Result<String, String> {
        let files = rewind_ref_name(thread_id, "files");
        let staged = exec_git(location, &["write-tree"])?;
        let index = rewind_ref_name(thread_id, "index");
        exec_git(location, &["update-ref", &index, staged.trim()])?;
        self.write_snapshot(location, &files, "Poracode rewind\n", exclude)?;
        Ok(files)
    }

    /// Saves the current files under their own ref if any of them is neither what
    /// the restore started from (`saved`) nor what it wrote (`target`).
    pub(crate) fn keep_later_edits(
        &self,
        location: &ProjectLocation,
        thread_id: &str,
        saved: &str,
        target: &str,
        exclude: &[String],
    ) -> Result<Option<String>, String> {
        let kept = format!(
            "{KEPT_REF_ROOT}/{}/{}",
            checkpoint_ref_segment(thread_id),
            Uuid::new_v4()
        );
        self.write_snapshot(location, &kept, "Poracode kept files\n", exclude)?;
        let differs = |from: &str| -> Result<HashSet<String>, String> {
            let paths = exec_git(
                location,
                &["diff", "--name-only", "--no-renames", "-z", from, &kept],
            )?;
            Ok(paths.split_terminator('\0').map(str::to_owned).collect())
        };
        if !differs(saved)?.is_disjoint(&differs(target)?) {
            return Ok(Some(kept));
        }
        let _ = exec_git(location, &["update-ref", "-d", &kept]);
        Ok(None)
    }

    /// Reverses a restore, finished or not. `saved` is the ref returned by
    /// [`Self::save_before_restore`], or the commit of a repository that had no
    /// changes to save.
    pub(crate) fn undo_restore(
        &self,
        location: &ProjectLocation,
        thread_id: &str,
        saved: &str,
        exclude: &[String],
    ) -> Result<(), String> {
        let index = if saved.starts_with("refs/") {
            rewind_ref_name(thread_id, "index")
        } else {
            saved.to_owned()
        };
        // The files come back before anything is removed, so the user's own
        // untracked files are never missing in between.
        let subfolder = !exec_git(location, &["rev-parse", "--show-prefix"])?
            .trim()
            .is_empty();
        let restored = if subfolder {
            self.restore_files(location, saved)
        } else {
            exec_git(
                location,
                &[
                    "read-tree",
                    "--reset",
                    "-u",
                    "--no-recurse-submodules",
                    saved,
                ],
            )
            .and_then(|_| exec_git(location, &["clean", "-fd"]))
            .map(drop)
        };
        if let Err(error) = restored {
            // The step that failed may have failed before it changed anything.
            let check = rewind_ref_name(thread_id, "check");
            let same = self
                .write_snapshot(location, &check, "Poracode rewind check\n", exclude)
                .and_then(|_| exec_git(location, &["diff", "--name-only", saved, &check]))
                .is_ok_and(|changed| changed.trim().is_empty());
            let _ = exec_git(location, &["update-ref", "-d", &check]);
            if !same {
                return Err(error);
            }
        }
        exec_git(location, &["read-tree", "--reset", &index])
            .map(drop)
            .or_else(|error| {
                // Another program can hold the index. It may be right already.
                let diff = ["diff", "--cached", "--quiet", "--ignore-submodules=none"];
                exec_git(location, &[&diff[..], &[&index]].concat())
                    .map(drop)
                    .map_err(|_| error)
            })
    }

    pub(crate) fn drop_saved_restore(&self, location: &ProjectLocation, thread_id: &str) {
        for part in ["files", "index"] {
            let _ = exec_git(
                location,
                &["update-ref", "-d", &rewind_ref_name(thread_id, part)],
            );
        }
    }
}

/// `git add -A` without the folders in `exclude`. Named in a pathspec, a folder
/// that the ignore rules cover makes `git add` fail, so the changed files are
/// listed first and then staged by name. A repository that nobody listed is
/// left out too: it shows as a folder, because Git does not look inside.
fn stage_without(
    location: &ProjectLocation,
    exclude: &[String],
    options: &GitExecOptions<'_>,
) -> Result<(), String> {
    let listed = exec_git_opts(
        location,
        &[
            "ls-files",
            "-z",
            "--modified",
            "--deleted",
            "--others",
            "--exclude-standard",
        ],
        options,
    )?;
    // A name that is not UTF-8 arrives changed and would be left out silently.
    if listed.contains(char::REPLACEMENT_CHARACTER) {
        return Err("A changed file has a name that is not valid UTF-8.".to_owned());
    }
    let left_out = |path: &str| {
        path.ends_with('/')
            || exclude.iter().any(|folder| {
                path.strip_prefix(folder.as_str())
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
            })
    };
    let mut paths = String::with_capacity(listed.len());
    for path in listed.split_terminator('\0').filter(|path| !left_out(path)) {
        paths.push_str(path);
        paths.push('\0');
    }
    if paths.is_empty() {
        return Ok(());
    }
    // Through standard input, because Windows limits an argument list.
    let options = GitExecOptions {
        stdin_input: Some(&paths),
        ..options.clone()
    };
    exec_git_opts(
        location,
        &[
            "update-index",
            "--add",
            "--remove",
            "--replace",
            "-z",
            "--stdin",
        ],
        &options,
    )
    .map(drop)
}

/// Leaves one folder out of a Git command that names `.`. Not for `git add`,
/// see [`stage_without`].
pub(crate) fn exclude_pathspec(path: &str) -> String {
    format!(":(exclude,literal){path}")
}
