//! Git steps of a thread folder that holds several repositories. Which
//! repositories take part, and in what order, is decided by
//! `repositories::worktree_set`.

use super::*;

/// Everything Git's `submodule` commands and `submodule.recurse` could change
/// in a superproject's worktree is switched off there, because the thread's
/// repositories sit where its submodules would.
const GUARD: [(&str, &str); 2] = [("active", "false"), ("update", "none")];

const MAX_SUBMODULE_OPTIONS: usize = 16_000;

/// Git reads `config.worktree` since this version.
const GUARD_GIT_VERSION: (u32, u32) = (2, 20);

/// Why a step failed. Git's own text is for the log; only a `reason` written
/// for the user is shown.
#[derive(Debug)]
pub(crate) struct StepError {
    pub reason: Option<String>,
    pub detail: String,
}

impl StepError {
    pub(crate) fn known(reason: &str) -> Self {
        Self {
            reason: Some(reason.to_owned()),
            detail: reason.to_owned(),
        }
    }
}

impl From<String> for StepError {
    fn from(detail: String) -> Self {
        Self {
            reason: None,
            detail,
        }
    }
}

pub(crate) struct NewCheckout<'a> {
    pub source: &'a ProjectLocation,
    pub path: &'a str,
    pub branch: &'a str,
    pub start_commit: &'a str,
    pub base_ref: &'a str,
    pub owner_token: &'a str,
}

/// What would be lost with a checkout.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct WorkAtRisk {
    pub uncommitted: usize,
    pub unpushed: usize,
}

impl WorkAtRisk {
    pub fn any(self) -> bool {
        self.uncommitted + self.unpushed > 0
    }
}

/// The uncommitted changes of a checkout as Git objects. Two that are equal
/// hold the same files and the same index.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SavedChanges {
    /// `None` before the first commit.
    head: Option<String>,
    index_tree: String,
    files_tree: String,
}

impl SavedChanges {
    pub fn same_files(&self, other: &Self) -> bool {
        self.index_tree == other.index_tree && self.files_tree == other.files_tree
    }
}

impl GitWorkspaceService {
    pub(crate) fn close_processes_in(
        &self,
        location: &ProjectLocation,
        folder: &str,
    ) -> Result<(), String> {
        for path in worktree_process_paths(location, folder) {
            (self.before_worktree_remove)(&path)?;
        }
        Ok(())
    }

    pub(crate) fn forget_worktree_watch(&self, path: &str) {
        self.watcher.unwatch_worktree(path);
        self.watches
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .forget_path(&self.watcher, path);
    }

    /// The folder for a new thread, by the rules of an ordinary worktree.
    pub(crate) fn thread_folder(
        &self,
        project: &ProjectLocation,
        branch: &str,
        placement: Option<&(String, bool)>,
    ) -> Result<String, String> {
        compute_default_worktree_path(
            self.worktree_home(),
            project,
            branch,
            placement.map(|(root, _)| root.as_str()),
            placement.is_some_and(|(_, omit)| *omit),
        )
    }

    /// Where Poracode keeps the folders of projects that have none.
    pub(crate) fn project_folder_root(&self, location: &ProjectLocation) -> Result<String, String> {
        let worktrees = resolve_built_in_worktree_root(self.worktree_home(), location)?;
        let home = worktrees
            .parent()
            .ok_or("The Poracode folder has no parent.")?;
        let root = home.join("projects").to_string_lossy().into_owned();
        Ok(if location.is_wsl() {
            to_forward_slash(&root)
        } else {
            root
        })
    }

    /// Whether Poracode made the worktree at `path`: it is in a folder of ours,
    /// or it carries the mark of [`mark_worktree`].
    pub(crate) fn made_worktree(&self, project: &ProjectLocation, path: &str) -> bool {
        self.is_managed_worktree(project, path)
            || worktree_git_dir(project, path)
                .is_some_and(|folder| folder.join(WORKTREE_MARK).is_file())
    }

    fn is_managed_worktree(&self, project: &ProjectLocation, path: &str) -> bool {
        let path = comparable_worktree_path(project, path);
        let mut roots = Vec::new();
        if let Ok(root) = resolve_built_in_worktree_root(self.worktree_home(), project) {
            roots.push(root);
        }
        if !project.is_wsl() {
            roots.push(self.base_dir.join("worktrees"));
        }
        roots.iter().any(|root| {
            let root = comparable_worktree_path(project, &root.to_string_lossy());
            is_path_under_root(&path, root.trim_end_matches(['/', '\\']))
        })
    }

    pub(crate) fn create_parent_folder(
        &self,
        location: &ProjectLocation,
        path: &str,
    ) -> Result<(), String> {
        ensure_worktree_parent_exists(location, path)
    }

    /// The commit a base branch stands for now, and the ref that named it.
    pub(crate) fn resolve_base(
        &self,
        location: &ProjectLocation,
        base: &str,
    ) -> Result<Option<(String, String)>, String> {
        if !is_valid_git_revision(base) {
            return Ok(None);
        }
        exec_git(location, &["rev-parse", "--git-dir"])?;
        let name = self.resolve_start_point_ref(location, base);
        let commit = self.resolve_commit_oid(location, &name);
        if commit.is_none() {
            // Branches that cannot be read are not branches that do not exist.
            exec_git(location, &["for-each-ref", "--count=1"])?;
        }
        Ok(commit.map(|commit| (name, commit)))
    }

    /// Whether `branch` can be created. Git keeps branches as folders, so
    /// `fix` also blocks `fix/one`.
    pub(crate) fn branch_is_free(
        &self,
        location: &ProjectLocation,
        branch: &str,
    ) -> Result<bool, String> {
        let wanted = branch.to_lowercase();
        let taken = exec_git(
            location,
            &["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
        )?;
        // Some systems keep two names that differ in case in one file.
        Ok(!taken.lines().map(str::to_lowercase).any(|name| {
            name == wanted
                || name.starts_with(&format!("{wanted}/"))
                || wanted.starts_with(&format!("{name}/"))
        }))
    }

    pub(crate) fn valid_branch_name(&self, branch: &str) -> bool {
        is_valid_git_branch_name(branch)
    }

    pub(crate) fn checked_out_branch(
        &self,
        location: &ProjectLocation,
    ) -> Result<Option<String>, String> {
        let branch = exec_git(location, &["branch", "--show-current"])?;
        Ok(Some(branch.trim().to_owned()).filter(|branch| !branch.is_empty()))
    }

    pub(crate) fn add_owned_checkout(&self, new: &NewCheckout<'_>) -> Result<(), String> {
        ensure_worktree_parent_exists(new.source, new.path)?;
        self.add_worktree(NewWorktree {
            location: new.source,
            path: new.path,
            branch: Some(new.branch),
            create_branch: true,
            start_point: Some(new.start_commit),
            source_branch: Some(new.base_ref),
            owner_token: Some(new.owner_token),
            copy_patterns: &[],
            transfer_uncommitted: false,
            keep_changes_in_source: false,
        })
        .map(drop)
    }

    pub(crate) fn copy_ignored_files(
        &self,
        source: &ProjectLocation,
        path: &str,
        patterns: &[String],
    ) {
        self.copy_ignored_files_into_worktree(source, path, patterns);
    }

    pub(crate) fn is_registered_worktree(
        &self,
        source: &ProjectLocation,
        path: &str,
    ) -> Result<bool, String> {
        let wanted = comparable_worktree_path(source, path);
        Ok(self
            .list_worktrees_internal(source)?
            .iter()
            .any(|tree| !tree.is_main && comparable_worktree_path(source, &tree.path) == wanted))
    }

    pub(crate) fn folder_name(&self, name: &str) -> String {
        sanitize_worktree_path_segment(name)
    }

    /// Top-level names in a commit.
    pub(crate) fn names_in(
        &self,
        location: &ProjectLocation,
        commit: &str,
    ) -> Result<Vec<String>, String> {
        let listed = exec_git(location, &["ls-tree", "-z", "--name-only", commit])?;
        Ok(listed.split_terminator('\0').map(str::to_owned).collect())
    }

    /// Whether `branch` was made by the request with this token.
    pub(crate) fn owns_branch(
        &self,
        location: &ProjectLocation,
        branch: &str,
        token: &str,
    ) -> Result<bool, String> {
        Ok(self.branch_exists(location, branch)?
            && self.read_worktree_owner(location, branch)?.as_deref() == Some(token))
    }

    pub(crate) fn delete_owned_branch(
        &self,
        location: &ProjectLocation,
        branch: &str,
        token: &str,
        force: bool,
    ) -> Result<(), String> {
        if self.owns_branch(location, branch, token)? {
            self.delete_branch_with_prune_retry(location, branch, force)?;
        }
        Ok(())
    }

    pub(crate) fn delete_checked_branch(
        &self,
        location: &ProjectLocation,
        branch: &str,
        force: bool,
    ) -> Result<(), String> {
        self.delete_branch_with_prune_retry(location, branch, force)
    }

    /// Whether `path` is where the worktree at `root` expects a submodule.
    pub(crate) fn is_submodule_path(
        &self,
        root: &ProjectLocation,
        path: &str,
    ) -> Result<bool, String> {
        let wanted = comparable_worktree_path(root, path);
        Ok(submodule_checkout_paths(root)?.iter().any(|module| {
            let module = format!("{}/{module}", root.posix_path());
            comparable_worktree_path(root, &module) == wanted
        }))
    }

    /// Removes one worktree whose content the caller has checked. One that is
    /// gone already is only unregistered; any other folder there is an error.
    pub(crate) fn remove_checked_checkout(
        &self,
        source: &ProjectLocation,
        path: &str,
    ) -> Result<(), String> {
        if !self.is_registered_worktree(source, path)? {
            return match fs::read_dir(source.host_path(path)).map(|mut list| list.next()) {
                Ok(None) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                _ => Err(format!("{path} is not a worktree of this repository.")),
            };
        }
        self.with_repo_lock(source, || {
            self.remove_worktree_internal(source, path, true, false, None, None)
        })?;
        self.forget_worktree_watch(path);
        Ok(())
    }

    // -- Guard --------------------------------------------------------------

    pub(crate) fn supports_guard(&self, location: &ProjectLocation) -> Result<bool, String> {
        exec_git(location, &["version"]).map(|version| can_guard(&version))
    }

    /// The folders `inside` the worktree at `root` that its branch does not
    /// know as submodules.
    pub(crate) fn not_submodules(
        &self,
        root: &ProjectLocation,
        inside: Vec<String>,
    ) -> Result<Vec<String>, String> {
        let modules = submodule_checkout_paths(root)?;
        Ok(inside
            .into_iter()
            .filter(|path| !modules.contains(path))
            .collect())
    }

    /// Keeps Git's submodule commands in the thread's root worktree away from
    /// the checkouts inside it. Only that worktree's own config changes, apart
    /// from the switch that lets worktrees have one.
    pub(crate) fn guard_submodules(&self, root: &ProjectLocation) -> Result<(), String> {
        let Some((git_dir, common_dir)) = linked_git_dirs(root)? else {
            return Err("The main checkout cannot be guarded.".to_owned());
        };
        let lock = self.config_lock(root, &common_dir);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let names = submodule_names(root)?;
        if names.is_empty() {
            return Ok(());
        }
        enable_worktree_config(root, &common_dir)?;
        let wanted = guard_settings(&names);
        let missing = |settings: &HashMap<String, String>| -> Vec<(String, &'static str)> {
            wanted
                .iter()
                .filter(|(key, value)| settings.get(key).map(String::as_str) != Some(*value))
                .cloned()
                .collect()
        };
        let path = root.host_path(&git_dir).join("config.worktree");
        let open = missing(&read_settings(root, &["--worktree"])?);
        if !open.is_empty() {
            let mut text = match fs::read_to_string(&path) {
                Ok(text) => text,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
                Err(error) => return Err(error.to_string()),
            };
            if !text.is_empty() && !text.ends_with('\n') {
                text.push('\n');
            }
            for (key, value) in &open {
                text.push_str(&config_lines(key, value));
            }
            let temp = path.with_extension(format!("worktree.{}", Uuid::new_v4()));
            fs::write(&temp, text)
                .and_then(|()| fs::rename(&temp, &path))
                .map_err(|error| {
                    let _ = fs::remove_file(&temp);
                    error.to_string()
                })?;
        }
        // What Git itself reads counts, not what was written.
        match missing(&read_settings(root, &[])?).first() {
            None => Ok(()),
            Some((key, _)) => Err(format!("Git does not use the setting {key}.")),
        }
    }

    /// Takes back [`Self::guard_submodules`].
    pub(crate) fn unguard_submodules(&self, root: &ProjectLocation) -> Result<(), String> {
        let Some((_, common_dir)) = linked_git_dirs(root)? else {
            return Ok(());
        };
        let lock = self.config_lock(root, &common_dir);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let settings = read_settings(root, &["--worktree"])?;
        for (key, value) in guard_settings(&submodule_names(root)?) {
            if settings.get(&key).map(String::as_str) == Some(value) {
                exec_git(root, &["config", "--worktree", "--unset-all", &key])?;
            }
        }
        Ok(())
    }

    /// Held while the settings of a repository's worktrees change.
    pub(super) fn config_lock(&self, root: &ProjectLocation, common_dir: &str) -> Arc<Mutex<()>> {
        let key = root.with_worktree_path(common_dir).identity();
        acquire_keyed_lock(&self.config_locks, key)
    }

    // -- Uncommitted changes ------------------------------------------------

    /// Reads the uncommitted changes without touching the files or the index.
    /// `exclude` holds the repositories inside this one.
    pub(crate) fn save_changes(
        &self,
        location: &ProjectLocation,
        exclude: &[String],
    ) -> Result<SavedChanges, StepError> {
        let name = format!("refs/poracode/transfer/{}", Uuid::new_v4());
        let index_tree = exec_git(location, &["write-tree"])
            .map_err(|_| StepError::known("resolve its conflicts first"))?;
        let commit = self.write_snapshot(location, &name, "Poracode transfer\n", exclude)?;
        let _ = exec_git(location, &["update-ref", "-d", &name]);
        let files_tree = exec_git(location, &["rev-parse", &format!("{commit}^{{tree}}")])?;
        Ok(SavedChanges {
            head: self.resolve_commit_oid(location, "HEAD"),
            index_tree: index_tree.trim().to_owned(),
            files_tree: files_tree.trim().to_owned(),
        })
    }

    /// Puts changes saved in another worktree of the repository into a new one,
    /// staged and untracked files as they were.
    pub(crate) fn apply_changes(
        &self,
        target: &ProjectLocation,
        changes: &SavedChanges,
        exclude: &[String],
    ) -> Result<(), StepError> {
        let Some(head) = changes.head.as_deref() else {
            return Err(StepError::known("it has no commit yet"));
        };
        let commit = |tree: &str, parents: &[&str]| {
            let mut args = vec!["commit-tree", tree, "-m", "Poracode transfer"];
            for parent in parents {
                args.extend(["-p", parent]);
            }
            let options = GitExecOptions {
                env: CHECKPOINT_FALLBACK_ENV,
                ..GitExecOptions::default()
            };
            exec_git_opts(target, &args, &options).map(|id| id.trim().to_owned())
        };
        // The form of a stash, so Git can also move it to another base.
        let index = commit(&changes.index_tree, &[head])?;
        let files = commit(&changes.files_tree, &[head, &index])?;
        let options = GitExecOptions {
            timeout: GIT_HOOK_TIMEOUT,
            ..GitExecOptions::default()
        };
        exec_git_opts(
            target,
            &["stash", "apply", "--quiet", "--index", &files],
            &options,
        )
        .map_err(|detail| StepError {
            reason: Some("its uncommitted changes do not fit the base branch".to_owned()),
            detail,
        })?;
        // Git restores staged changes exactly. If it finds none, compared with
        // either commit, it stages the files that were untracked. One that the
        // new base has is tracked there and stays so.
        let commits = [&format!("{head}^{{tree}}"), "HEAD^{tree}"];
        let trees = exec_git(target, &["rev-parse", commits[0], commits[1]])?;
        let untracked = if trees.lines().any(|tree| tree == changes.index_tree) {
            exec_git(
                target,
                &[
                    "diff",
                    "--name-only",
                    "--no-renames",
                    "--diff-filter=A",
                    "-z",
                    &changes.index_tree,
                    &changes.files_tree,
                ],
            )?
        } else {
            String::new()
        };
        if !untracked.is_empty() {
            let options = GitExecOptions {
                stdin_input: Some(&untracked),
                ..GitExecOptions::default()
            };
            exec_git_opts(
                target,
                &[
                    "--literal-pathspecs",
                    "reset",
                    "--quiet",
                    "--pathspec-from-file=-",
                    "--pathspec-file-nul",
                ],
                &options,
            )?;
        }
        let same_base = self.resolve_commit_oid(target, "HEAD").as_deref() == Some(head);
        if same_base && !self.save_changes(target, exclude)?.same_files(changes) {
            return Err(StepError::known("its files changed while they were copied"));
        }
        Ok(())
    }

    /// Takes changes out of the checkout they were copied from. Does nothing,
    /// and says so, if the files are not the copied ones any more.
    pub(crate) fn clear_changes(
        &self,
        location: &ProjectLocation,
        changes: &SavedChanges,
        exclude: &[String],
    ) -> Result<bool, StepError> {
        if self.operation_in_progress(location)?.is_some()
            || self.save_changes(location, exclude)? != *changes
        {
            return Ok(false);
        }
        exec_git(
            location,
            &[
                "read-tree",
                "--reset",
                "-u",
                "--no-recurse-submodules",
                "HEAD",
            ],
        )?;
        let skipped: Vec<String> = exclude.iter().map(|path| exclude_pathspec(path)).collect();
        let mut args = vec!["clean", "-fd", "--quiet", "--", "."];
        args.extend(skipped.iter().map(String::as_str));
        exec_git(location, &args)?;
        Ok(true)
    }

    pub(crate) fn has_changes(
        &self,
        location: &ProjectLocation,
        exclude: &[String],
        submodules: bool,
    ) -> Result<bool, String> {
        Ok(!changed_paths(location, exclude, submodules)?.is_empty())
    }

    /// Whether the project folder is only a part of its repository.
    pub(crate) fn is_subfolder(&self, location: &ProjectLocation) -> Result<bool, String> {
        exec_git(location, &["rev-parse", "--show-prefix"]).map(|text| !text.trim().is_empty())
    }

    /// Git options that make a superproject leave out what changed inside its
    /// submodules, for those that are repositories of the project: they are
    /// shown on their own. A submodule on another commit is still a change.
    /// Empty for every other checkout, at the cost of one look for
    /// `.gitmodules`.
    pub(super) fn own_submodule_options(&self, location: &ProjectLocation) -> Vec<String> {
        let modules = PathBuf::from(location.fs_path()).join(".gitmodules");
        let Some(repositories) = self.repositories.get().filter(|_| modules.is_file()) else {
            return Vec::new();
        };
        let shown = repositories.submodules_at(location);
        if shown.is_empty() {
            return Vec::new();
        }
        let read = || -> Result<Vec<String>, String> {
            let quiet = [
                read_gitmodules(location, "ignore")?,
                exec_git_accepted(
                    location,
                    &["config", "-z", "--get-regexp", r"^submodule\..*\.ignore$"],
                    &[1],
                )?,
            ];
            // Who told Git to ignore a submodule completely keeps that.
            let silenced = |name: &str| {
                let entry = format!("submodule.{name}.ignore\nall");
                quiet
                    .iter()
                    .any(|text| text.split_terminator('\0').any(|line| line == entry))
            };
            let modules = read_gitmodules(location, "path")?;
            Ok(modules
                .split_terminator('\0')
                .filter_map(|entry| entry.split_once('\n'))
                .filter(|(_, path)| {
                    normalize_project_relative_path(path).is_ok_and(|path| shown.contains(&path))
                })
                .filter_map(|(key, _)| key.strip_prefix("submodule.")?.strip_suffix(".path"))
                // Git ends the key of `-c` at the first `=`.
                .filter(|name| !name.contains('=') && !silenced(name))
                .flat_map(|name| ["-c".to_owned(), format!("submodule.{name}.ignore=dirty")])
                .collect())
        };
        let options = read().unwrap_or_else(|error| {
            eprintln!("[repositories] the submodules of a repository were not read: {error}");
            Vec::new()
        });
        // Windows limits a command line. Then the root shows more than needed.
        if options.iter().map(String::len).sum::<usize>() > MAX_SUBMODULE_OPTIONS {
            return Vec::new();
        }
        options
    }

    // -- Removal checks -----------------------------------------------------

    /// What deleting `checkout` would lose. `inside` holds the repositories in
    /// it that are checked on their own; `branch` is the one that would go too.
    pub(crate) fn work_at_risk(
        &self,
        checkout: &ProjectLocation,
        branch: Option<&str>,
        inside: &[String],
    ) -> Result<WorkAtRisk, String> {
        let uncommitted = changed_paths(checkout, inside, inside.is_empty())?.len();
        Ok(WorkAtRisk {
            uncommitted,
            unpushed: self.commits_only_here(checkout, branch, true)?,
        })
    }

    /// What deleting the ordinary worktree at `path` would lose. Its branch
    /// stays, so only commits of a detached HEAD count. A folder that is gone
    /// or is no worktree of this repository has nothing to lose.
    pub(crate) fn work_in_worktree(
        &self,
        source: &ProjectLocation,
        path: &str,
    ) -> Result<WorkAtRisk, String> {
        if !self.is_registered_worktree(source, path)? {
            return Ok(WorkAtRisk::default());
        }
        let folder = source.host_path(path);
        match fs::read_dir(&folder).map(|mut list| list.next().is_none()) {
            Ok(true) => return Ok(WorkAtRisk::default()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(WorkAtRisk::default());
            }
            Ok(false) => {}
            Err(error) => return Err(error.to_string()),
        }
        // Without it Git would answer for the repository around the folder.
        if !folder.join(".git").is_file() {
            return Err(format!("Missing worktree marker at {path}."));
        }
        self.work_at_risk(&source.with_worktree_path(path), None, &[])
    }

    /// Commits of the branch, and of HEAD with `head`, that no other branch,
    /// tag or remote has.
    pub(crate) fn commits_only_here(
        &self,
        location: &ProjectLocation,
        branch: Option<&str>,
        head: bool,
    ) -> Result<usize, String> {
        let branch = match branch {
            Some(branch) if self.branch_exists(location, branch)? => Some(branch),
            _ => None,
        };
        let mut args = vec!["rev-list".to_owned(), "--count".to_owned()];
        if head && self.resolve_commit_oid(location, "HEAD").is_some() {
            args.push("HEAD".to_owned());
        }
        args.extend(branch.map(|branch| format!("refs/heads/{branch}")));
        if args.len() == 2 {
            return Ok(0);
        }
        args.push("--not".to_owned());
        args.extend(branch.map(|branch| format!("--exclude={branch}")));
        args.extend(["--branches", "--tags", "--remotes"].map(str::to_owned));
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let count = exec_git(location, &args)?;
        count
            .trim()
            .parse()
            .map_err(|_| format!("Unexpected commit count: {count}"))
    }

    /// Repositories in a worktree that are not in `inside`: someone put them
    /// there, and `git worktree remove --force` would delete them unseen.
    pub(crate) fn unknown_repositories(
        &self,
        checkout: &ProjectLocation,
        inside: &[String],
    ) -> Result<Vec<String>, String> {
        let known = |path: &str| {
            inside
                .iter()
                .any(|inside| path == inside || path.starts_with(&format!("{inside}/")))
        };
        let mut candidates: Vec<String> = Vec::new();
        // Ignored folders can be huge, so only their top is looked at.
        for kind in [&[][..], &["--ignored", "--directory"][..]] {
            let mut args = vec!["ls-files", "-z", "--others", "--exclude-standard"];
            args.extend(kind);
            let listed = exec_git(checkout, &args)?;
            candidates.extend(
                listed
                    .split_terminator('\0')
                    .filter_map(|path| path.strip_suffix('/'))
                    .map(str::to_owned),
            );
        }
        candidates.extend(submodule_checkout_paths(checkout)?);
        let host_root = PathBuf::from(checkout.fs_path());
        candidates.retain(|path| {
            !known(path) && fs::symlink_metadata(host_root.join(path).join(".git")).is_ok()
        });
        candidates.sort();
        candidates.dedup();
        Ok(candidates)
    }

    /// The Git operation that waits to be finished in a checkout. It belongs
    /// to the uncommitted changes, so they cannot leave without it.
    pub(crate) fn operation_in_progress(
        &self,
        checkout: &ProjectLocation,
    ) -> Result<Option<&'static str>, String> {
        let folder = exec_git(checkout, &["rev-parse", "--absolute-git-dir"])?;
        unfinished_operation(&checkout.host_path(folder.trim()))
    }

    // -- Branch repair ------------------------------------------------------

    /// Why `branch` cannot be checked out again without losing something.
    pub(crate) fn switch_blocker(
        &self,
        checkout: &ProjectLocation,
        branch: &str,
        inside: &[String],
    ) -> Result<Option<String>, String> {
        if !self.branch_exists(checkout, branch)? {
            return Ok(Some(format!(
                "The branch {branch} does not exist any more."
            )));
        }
        if let Some(operation) = self.operation_in_progress(checkout)? {
            return Ok(Some(format!("Finish or abort the {operation} first.")));
        }
        let changed = changed_paths(checkout, inside, inside.is_empty())?.len();
        if changed > 0 {
            return Ok(Some(format!(
                "Commit or discard the uncommitted changes first ({changed})."
            )));
        }
        if self.checked_out_branch(checkout)?.is_none() {
            let lost = self.commits_only_here(checkout, None, true)?;
            if lost > 0 {
                return Ok(Some(format!(
                    "{lost} commits are on no branch. Create a branch for them first."
                )));
            }
        }
        Ok(None)
    }

    pub(crate) fn switch_back(
        &self,
        checkout: &ProjectLocation,
        branch: &str,
    ) -> Result<(), String> {
        let options = GitExecOptions {
            timeout: GIT_HOOK_TIMEOUT,
            ..GitExecOptions::default()
        };
        exec_git_opts(
            checkout,
            &["switch", "--quiet", "--no-recurse-submodules", branch],
            &options,
        )
        .map(drop)
    }

    /// Connects worktrees to a repository that was moved.
    pub(crate) fn repair_worktrees(
        &self,
        source: &ProjectLocation,
        checkouts: &[String],
    ) -> Result<(), String> {
        let mut args = vec!["worktree", "repair"];
        args.extend(checkouts.iter().map(String::as_str));
        exec_git(source, &args).map(drop)
    }
}

/// The operation that `git_dir`, the Git folder of one checkout, is in.
pub(crate) fn unfinished_operation(git_dir: &Path) -> Result<Option<&'static str>, String> {
    for (name, operation) in [
        ("MERGE_HEAD", "merge"),
        ("rebase-merge", "rebase"),
        ("rebase-apply", "rebase"),
        ("CHERRY_PICK_HEAD", "cherry-pick"),
        ("REVERT_HEAD", "revert"),
        ("BISECT_LOG", "bisect"),
    ] {
        let found = git_dir.join(name).try_exists();
        if found.map_err(|error| error.to_string())? {
            return Ok(Some(operation));
        }
    }
    Ok(None)
}

/// In the folder that Git keeps for one worktree and deletes with it. A branch
/// that Poracode made can later be checked out by the user, so a mark on the
/// branch would prove nothing.
const WORKTREE_MARK: &str = "poracode-worktree";

/// Remembers that Poracode made this worktree. Without the mark the folder is
/// treated as the user's, so a failure is not an error.
pub(super) fn mark_worktree(location: &ProjectLocation, path: &str) {
    let marked = worktree_git_dir(location, path)
        .ok_or_else(|| "its Git folder was not found".to_owned())
        .and_then(|folder| {
            fs::write(folder.join(WORKTREE_MARK), "Made by Poracode\n")
                .map_err(|error| error.to_string())
        });
    if let Err(error) = marked {
        eprintln!("[repositories] the new worktree could not be marked: {error}");
    }
}

/// The folder in `.git/worktrees` that the worktree at `path` names.
fn worktree_git_dir(location: &ProjectLocation, path: &str) -> Option<PathBuf> {
    let place = location.with_worktree_path(path);
    let text = fs::read_to_string(place.host_path(path).join(".git")).ok()?;
    let named = text.strip_prefix("gitdir:")?.trim();
    let absolute = named.starts_with(['/', '\\']) || named.as_bytes().get(1) == Some(&b':');
    let folder = if absolute {
        place.host_path(named)
    } else {
        place.host_path(path).join(named)
    };
    // A submodule's `.git` file leads somewhere else.
    (folder.parent()?.file_name()? == "worktrees" && folder.is_dir()).then_some(folder)
}

/// Whether the Git that printed `version` gives a worktree its own settings.
fn can_guard(version: &str) -> bool {
    let mut numbers = version
        .trim()
        .trim_start_matches("git version ")
        .split('.')
        .map(|part| part.parse::<u32>().ok());
    match (numbers.next().flatten(), numbers.next().flatten()) {
        (Some(major), Some(minor)) => (major, minor) >= GUARD_GIT_VERSION,
        _ => false,
    }
}

/// Files with changes. With `submodules`, a changed submodule counts as one.
fn changed_paths(
    location: &ProjectLocation,
    exclude: &[String],
    submodules: bool,
) -> Result<Vec<String>, String> {
    let skipped: Vec<String> = exclude.iter().map(|path| exclude_pathspec(path)).collect();
    let mut args = vec![
        "status",
        "--porcelain",
        "-z",
        "--no-renames",
        "--untracked-files=all",
        if submodules {
            "--ignore-submodules=none"
        } else {
            "--ignore-submodules=all"
        },
        "--",
        ".",
    ];
    args.extend(skipped.iter().map(String::as_str));
    let options = GitExecOptions {
        timeout: GIT_STATUS_TIMEOUT,
        ..GitExecOptions::default()
    };
    let listed = exec_git_opts(location, &args, &options)?;
    Ok(listed
        .split_terminator('\0')
        .filter_map(|entry| entry.get(3..))
        .map(str::to_owned)
        .collect())
}

/// Reads `submodule.*` settings, keyed as Git prints them.
fn read_settings(
    location: &ProjectLocation,
    scope: &[&str],
) -> Result<HashMap<String, String>, String> {
    let mut args = vec!["config"];
    args.extend(scope);
    args.extend(["-z", "--get-regexp", r"^submodule\."]);
    let listed = exec_git_accepted(location, &args, &[1])?;
    Ok(listed
        .split_terminator('\0')
        .filter_map(|entry| entry.split_once('\n'))
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
        .collect())
}

fn guard_settings(names: &[String]) -> Vec<(String, &'static str)> {
    let mut settings = vec![("submodule.recurse".to_owned(), "false")];
    for name in names {
        settings.extend(GUARD.map(|(key, value)| (format!("submodule.{name}.{key}"), value)));
    }
    settings
}

/// One setting as text of a Git config file.
fn config_lines(key: &str, value: &str) -> String {
    let rest = key.trim_start_matches("submodule").trim_start_matches('.');
    match rest.rsplit_once('.') {
        None => format!("[submodule]\n\t{rest} = {value}\n"),
        Some((name, key)) => {
            let name = name.replace('\\', r"\\").replace('"', "\\\"");
            format!("[submodule \"{name}\"]\n\t{key} = {value}\n")
        }
    }
}

/// Submodules are configured by name, which can differ from their path. The
/// shared config also names ones that only other branches have.
fn submodule_names(location: &ProjectLocation) -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    let listed = [
        read_gitmodules(location, "path")?,
        exec_git_accepted(
            location,
            &[
                "config",
                "--local",
                "-z",
                "--get-regexp",
                r"^submodule\..*\.url$",
            ],
            &[1],
        )?,
    ];
    for entry in listed.iter().flat_map(|text| text.split_terminator('\0')) {
        let key = entry.split('\n').next().unwrap_or_default();
        if let Some((name, _)) = key
            .strip_prefix("submodule.")
            .and_then(|rest| rest.rsplit_once('.'))
        {
            names.push(name.to_owned());
        }
    }
    names.sort();
    names.dedup();
    Ok(names)
}

/// Where `.gitmodules` puts submodules, relative to the checkout and inside it.
pub(crate) fn submodule_checkout_paths(location: &ProjectLocation) -> Result<Vec<String>, String> {
    let mut paths: Vec<String> = read_gitmodules(location, "path")?
        .split_terminator('\0')
        .filter_map(|entry| entry.split_once('\n'))
        .filter(|(_, path)| !path.starts_with(['/', '\\']) && !path.contains(':'))
        .filter_map(|(_, path)| normalize_project_relative_path(path).ok())
        .filter(|path| !path.is_empty())
        .collect();
    paths.sort();
    paths.dedup();
    Ok(paths)
}

/// The Git folder of a linked worktree and the one it shares with its main
/// checkout. `None` for the main checkout itself.
pub(super) fn linked_git_dirs(root: &ProjectLocation) -> Result<Option<(String, String)>, String> {
    let folders = exec_git(
        root,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-dir",
            "--git-common-dir",
        ],
    )?;
    let (git_dir, common_dir) = folders
        .trim_end()
        .split_once('\n')
        .ok_or("Git did not name its folders.")?;
    let pair = (git_dir.trim().to_owned(), common_dir.trim().to_owned());
    Ok((pair.0 != pair.1).then_some(pair))
}

fn read_gitmodules(location: &ProjectLocation, key: &str) -> Result<String, String> {
    // Git itself refuses a linked `.gitmodules`.
    let file = fs::symlink_metadata(PathBuf::from(location.fs_path()).join(".gitmodules"));
    if !file.is_ok_and(|meta| meta.is_file()) {
        return Ok(String::new());
    }
    let pattern = format!(r"^submodule\..*\.{key}$");
    exec_git_accepted(
        location,
        &[
            "config",
            "-z",
            "--file",
            ".gitmodules",
            "--get-regexp",
            &pattern,
        ],
        // Exit code 1: the file names no submodule.
        &[1],
    )
}

/// Lets each worktree have its own settings, as `git help worktree` describes:
/// `core.worktree` and `core.bare=true` move to the main worktree's own file.
/// They are written there before the switch and leave the shared file after it,
/// so the main checkout works at every moment.
pub(super) fn enable_worktree_config(
    location: &ProjectLocation,
    common_dir: &str,
) -> Result<(), String> {
    let read = |file: Option<&str>, key: &str| {
        let mut args = vec!["config"];
        args.extend(file.map_or_else(|| vec!["--local"], |file| vec!["--file", file]));
        args.extend(["--get", key]);
        exec_git_accepted(location, &args, &[1]).map(|value| value.trim().to_owned())
    };
    let enabled = read(None, "extensions.worktreeConfig")?;
    if matches!(enabled.to_lowercase().as_str(), "true" | "yes" | "on" | "1") {
        return Ok(());
    }
    let shared = format!("{common_dir}/config");
    let main = format!("{common_dir}/config.worktree");
    let mut moved = Vec::new();
    for key in ["core.bare", "core.worktree"] {
        let value = read(Some(&shared), key)?;
        if value.is_empty() || key == "core.bare" && value != "true" {
            continue;
        }
        exec_git(location, &["config", "--file", &main, key, &value])?;
        moved.push(key);
    }
    exec_git(
        location,
        &[
            "config",
            "--file",
            &shared,
            "extensions.worktreeConfig",
            "true",
        ],
    )?;
    for key in moved {
        exec_git(location, &["config", "--file", &shared, "--unset-all", key])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_git_with_worktree_settings_can_guard() {
        for (version, can) in [
            ("git version 2.19.6", false),
            ("git version 1.99.0", false),
            ("git version 2.20.0\n", true),
            ("git version 2.39.5 (Apple Git-154)", true),
            ("git version 3.0.windows.1", true),
            ("something else", false),
        ] {
            assert_eq!(can_guard(version), can, "{version}");
        }
    }
}
