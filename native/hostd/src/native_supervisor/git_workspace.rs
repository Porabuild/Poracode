//! Native Git, worktree, checkpoint, project-tree, search, file I/O, and
//! filesystem-watcher service for `poracode-hostd`'s native supervisor.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TrySendError};
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use notify::{Event, EventKind};
use poracode_paths::watch::ignored_tree;
use poracode_watch::{TreeWatcher, git_event_noise};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use super::binary_exec::{ChildWaitError, wait_child_with_timeout};
use super::git_admission::{
    GitProcessClass, GitProcessEnvironment, classify_git_process, first_git_subcommand_token,
    global_git_admission, is_git_admission_error,
};
use crate::events::EventBus;
use crate::upgrade_backup::directory_identity;

const GIT_STATUS_TIMEOUT: Duration = Duration::from_secs(10);
const GIT_DIFF_TIMEOUT: Duration = Duration::from_secs(15);
const GIT_NETWORK_TIMEOUT: Duration = Duration::from_secs(30);
/// Lets a command that is almost done finish when the host stops.
const STOPPED_COMMAND_GRACE: Duration = Duration::from_millis(500);
const GIT_DEFAULT_TIMEOUT: Duration = Duration::from_secs(15);
const GIT_CLONE_TIMEOUT: Duration = Duration::from_secs(600);
const GIT_HOOK_TIMEOUT: Duration = Duration::from_secs(300);
const GIT_WORKTREE_ADD_TIMEOUT: Duration = Duration::from_secs(240);
const GIT_WORKTREE_REMOVE_TIMEOUT: Duration = Duration::from_secs(600);
const CHECKPOINT_TIMEOUT_MS: u64 = 60_000;

const MAX_GIT_STDOUT_BYTES: usize = 50 * 1024 * 1024;
pub(crate) const MAX_EDITABLE_FILE_SIZE: usize = 1_000_000;
const MAX_HOST_DIRECTORY_ENTRIES: usize = 5_000;
const MAX_TREE_SEARCH_INDEX_SIZE: usize = 50_000;
const MAX_FILE_SEARCH_INDEX_SIZE: usize = 100_000;
const TREE_SEARCH_CACHE_TTL: Duration = Duration::from_secs(10);
const FILE_SEARCH_CACHE_TTL: Duration = Duration::from_secs(15);
const MAX_SEARCH_CACHE_ENTRIES: usize = 4;

const MAX_EXPERIMENT_DIFF_LENGTH: usize = 2_000_000;
const MAX_EXPERIMENT_UNTRACKED_FILES: usize = 200;
const MAX_OMITTED_FILE_LIST_LENGTH: usize = 250_000;
const MIN_OMISSION_NOTE_RESERVE: usize = 4_096;

const THREAD_TRANSFER_PACKAGE_MAX_BYTES: u64 = 512 * 1024 * 1024;
const THREAD_TRANSFER_HAVES_MAX: usize = 256;
const THREAD_TRANSFER_REPO_IDENTITIES_MAX: usize = 16;
const TRANSFER_REF_ROOT: &str = "refs/poracode/transfers";

const CHECKPOINT_REF_ROOT: &str = "refs/poracode/checkpoints";
const LEGACY_CHECKPOINT_REF_ROOT: &str = "refs/lightcode/checkpoints";
pub(crate) const REWIND_REF_ROOT: &str = "refs/poracode/rewind";
/// Files that a late rollback replaced. Nothing deletes these refs.
pub(crate) const KEPT_REF_ROOT: &str = "refs/poracode/kept";
pub(crate) const EMPTY_TREE_OID: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const GIT_HELPER_BINARY_NAME: &str = "poracode-git-helper";
const GIT_HELPER_PROTOCOL_VERSION: u32 = 6;
// Includes the trailing newline, matching git-helper's MAX_LINE_BYTES.
const GIT_HELPER_MAX_LINE_BYTES: usize = 2 * 1024 * 1024;
// FSEvents delivers batches. Keep a short fixed coalescing window for
// related paths without adding another full delivery interval on macOS.
#[cfg(target_os = "macos")]
const WATCHER_DEBOUNCE: Duration = Duration::from_millis(80);
#[cfg(not(target_os = "macos"))]
const WATCHER_DEBOUNCE: Duration = Duration::from_millis(150);
const WATCHER_EVENT_QUEUE_CAPACITY: usize = 2048;
const HELPER_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_UNTRACKED_LINE_COUNT_BYTES: usize = 2 * 1024 * 1024;
const LOCK_MAP_PRUNE_THRESHOLD: usize = 64;
const MAX_FETCH_PROBLEMS: usize = 128;
/// A path's worktree can be replaced by another repository's.
const COMMON_DIR_CACHE_TTL: Duration = Duration::from_secs(60);
const FILE_SAVE_CONFLICT_MESSAGE: &str = "The file changed on disk. Reload it before saving.";
const UTF8_BOM: &[u8; 3] = &[0xEF, 0xBB, 0xBF];
const BINARY_SCAN_BYTES: usize = 8000;
const MAX_MERGE_MESSAGE_BYTES: usize = 64 * 1024;
const WORKTREE_OWNER_REFLOG_PREFIX: &str = "poracode experiment owner ";

const HANDLED_METHODS: &[&str] = &[
    // 1. Git status/diff/staging/commit/branches/remotes/sync/merge/log
    "getGitStatus",
    "getGitDiff",
    "getGitDiffBatch",
    "getGitFileContent",
    "gitStage",
    "gitStagePaths",
    "gitUnstage",
    "gitRevert",
    "gitStageAll",
    "gitUnstageAll",
    "gitRevertAll",
    "gitCommit",
    "gitInit",
    "gitAddRemote",
    "gitGetRangeDiff",
    "gitGetLog",
    "gitListBranches",
    "gitFetch",
    "gitReconcileTrackingRef",
    "gitDeleteBranch",
    "gitSwitchBranch",
    "gitPull",
    "gitPullRebase",
    "gitPush",
    "gitSync",
    "gitSyncRebase",
    "gitMergeToSource",
    "gitPullFromSource",
    "gitAbortMerge",
    "gitFinishMerge",
    // 2. Worktrees, Experiments & Thread Transfer
    "gitListWorktrees",
    "gitAddWorktree",
    "gitRemoveWorktree",
    "gitPruneWorktrees",
    "gitGetWorktreeSourceBranch",
    "gitWorktreeSourceBranchBatch",
    "gitGetWorktreeOwner",
    "gitProjectSnapshot",
    "gitWorktreeStatusBatch",
    "createExperimentWorktrees",
    "removeExperimentWorktrees",
    "captureExperimentSnapshot",
    "getExperimentCandidateStats",
    "threadTransferInspectGit",
    "threadTransferRepoProbe",
    "threadTransferGitHaves",
    "threadTransferExportGit",
    "threadTransferImportGit",
    "resolveWslProjectParent",
    "cloneRepo",
    "relocateProject",
    "detectSetupScript",
    // 3. File Checkpoints
    "createFileCheckpoint",
    "finalizeFileCheckpoint",
    "listFileCheckpoints",
    "restoreFileCheckpoint",
    // 4. Watchers
    "gitWatchProject",
    "gitWatchWorktrees",
    "gitUnwatchProject",
    // 5. Project Tree, Search & File I/O
    "listProjectTree",
    "resolveDistroProjectPath",
    "browseHostDirectory",
    "searchProjectTree",
    "searchProjectFiles",
    "readProjectFile",
    "readAbsoluteFile",
    "readExternalFile",
    "writeProjectFile",
    "writeExternalFile",
    "createProjectEntry",
    "renameProjectEntry",
    "moveProjectEntry",
    "deleteProjectEntry",
];

/// Supervisor methods whose errors come from Git, worktree, experiment, or
/// clone/relocate operations (Groups 1–2 of `HANDLED_METHODS`, excluding
/// filesystem watchers, checkpoints, transfer packaging, and project file I/O).
pub(crate) fn is_git_operation_method(method: &str) -> bool {
    matches!(
        method,
        "getGitStatus"
            | "getGitDiff"
            | "getGitDiffBatch"
            | "getGitFileContent"
            | "gitStage"
            | "gitStagePaths"
            | "gitUnstage"
            | "gitRevert"
            | "gitStageAll"
            | "gitUnstageAll"
            | "gitRevertAll"
            | "gitCommit"
            | "gitInit"
            | "gitAddRemote"
            | "gitGetRangeDiff"
            | "gitGetLog"
            | "gitListBranches"
            | "gitFetch"
            | "gitReconcileTrackingRef"
            | "gitDeleteBranch"
            | "gitSwitchBranch"
            | "gitPull"
            | "gitPullRebase"
            | "gitPush"
            | "gitSync"
            | "gitSyncRebase"
            | "gitMergeToSource"
            | "gitPullFromSource"
            | "gitAbortMerge"
            | "gitFinishMerge"
            | "gitListWorktrees"
            | "gitAddWorktree"
            | "gitRemoveWorktree"
            | "gitPruneWorktrees"
            | "gitGetWorktreeSourceBranch"
            | "gitWorktreeSourceBranchBatch"
            | "gitGetWorktreeOwner"
            | "gitProjectSnapshot"
            | "gitWorktreeStatusBatch"
            | "createExperimentWorktrees"
            | "removeExperimentWorktrees"
            | "captureExperimentSnapshot"
            | "getExperimentCandidateStats"
            | "resolveWslProjectParent"
            | "cloneRepo"
            | "relocateProject"
    )
}

// ---------------------------------------------------------------------------
// Project Location & Path Helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum ProjectLocation {
    Posix {
        path: String,
        #[serde(rename = "remoteServerId", skip_serializing_if = "Option::is_none")]
        remote_server_id: Option<String>,
    },
    Windows {
        path: String,
        #[serde(rename = "remoteServerId", skip_serializing_if = "Option::is_none")]
        remote_server_id: Option<String>,
    },
    Wsl {
        distro: String,
        #[serde(rename = "linuxPath")]
        linux_path: String,
        #[serde(rename = "uncPath")]
        unc_path: String,
        #[serde(rename = "remoteServerId", skip_serializing_if = "Option::is_none")]
        remote_server_id: Option<String>,
    },
}

// ---------------------------------------------------------------------------
// Subprocess & Native Helper Execution
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub(crate) struct GitExecOptions<'a> {
    pub(crate) timeout: Duration,
    /// Ends the command soon after this is set.
    pub(crate) stop: Option<&'a AtomicBool>,
    pub(crate) max_buffer: usize,
    pub(crate) accepted_exit_codes: &'a [i32],
    pub(crate) allow_non_zero_with_stdout: bool,
    pub(crate) env: &'a [(&'a str, &'a str)],
    pub(crate) stdin_input: Option<&'a str>,
}

impl Default for GitExecOptions<'_> {
    fn default() -> Self {
        Self {
            timeout: GIT_DEFAULT_TIMEOUT,
            stop: None,
            max_buffer: MAX_GIT_STDOUT_BYTES,
            accepted_exit_codes: &[],
            allow_non_zero_with_stdout: false,
            env: &[],
            stdin_input: None,
        }
    }
}

#[derive(Debug)]
struct GitCommandError {
    #[allow(dead_code)]
    command: String,
    code: Option<i32>,
    stdout: String,
    stderr: String,
    message: String,
}

impl std::fmt::Display for GitCommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

fn acquire_keyed_lock(
    map_mutex: &Mutex<HashMap<String, Arc<Mutex<()>>>>,
    key: String,
) -> Arc<Mutex<()>> {
    let mut map = map_mutex.lock().unwrap_or_else(|p| p.into_inner());
    if map.len() >= LOCK_MAP_PRUNE_THRESHOLD && !map.contains_key(&key) {
        map.retain(|_, arc| Arc::strong_count(arc) > 1);
    }
    Arc::clone(map.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))))
}

fn is_inherited_start_point_upstream(
    branch: &str,
    tracking: &str,
    poracode_source: Option<&str>,
) -> bool {
    let Some(source) = poracode_source else {
        return false;
    };
    if branch.is_empty() || tracking.is_empty() || source.is_empty() || tracking != source {
        return false;
    }
    let Some(slash) = tracking.find('/') else {
        return false;
    };
    &tracking[slash + 1..] != branch
}

#[derive(Debug, Clone)]
struct ForgeRemote {
    host: String,
    path: String,
}

const CHECKPOINT_FALLBACK_ENV: &[(&str, &str)] = &[
    ("GIT_AUTHOR_NAME", "Poracode"),
    ("GIT_AUTHOR_EMAIL", "checkpoints@poracode.local"),
    ("GIT_COMMITTER_NAME", "Poracode"),
    ("GIT_COMMITTER_EMAIL", "checkpoints@poracode.local"),
];

impl GitWorkspaceService {
    fn clear_inherited_start_point_upstream(
        &self,
        location: &ProjectLocation,
        branch: &str,
        tracking: &mut String,
        ahead: &mut usize,
        behind: &mut usize,
    ) {
        if branch.is_empty() || tracking.is_empty() {
            return;
        }
        let Some(slash) = tracking.find('/') else {
            return;
        };
        if &tracking[slash + 1..] == branch {
            return;
        }
        let key = format!("branch.{branch}.poracodeSource");
        let Ok(source) = exec_git_accepted(location, &["config", "--get", &key], &[1]) else {
            return;
        };
        let source_trimmed = source.trim();
        let poracode_source = (!source_trimmed.is_empty()).then_some(source_trimmed);
        if !is_inherited_start_point_upstream(branch, tracking, poracode_source) {
            return;
        }
        let _ = self.write_worktree_config(location, &["branch", "--unset-upstream", branch], &[]);
        tracking.clear();
        *ahead = 0;
        *behind = 0;
    }

    fn write_worktree_config(
        &self,
        location: &ProjectLocation,
        args: &[&str],
        accepted: &[i32],
    ) -> Result<(), String> {
        let common_dir = exec_git(
            location,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )
        .unwrap_or_else(|_| location.fs_path());
        let key = location
            .with_worktree_path(common_dir.trim_end())
            .identity();
        let lock = acquire_keyed_lock(&self.config_locks, key);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        exec_git_accepted(location, args, accepted)?;
        Ok(())
    }

    /// The repository a location belongs to, shared by its linked worktrees.
    fn repository_key(&self, location: &ProjectLocation) -> String {
        let identity = location.identity();
        let cached = {
            let cache = self.common_dirs.lock().unwrap_or_else(|p| p.into_inner());
            cache
                .get(&identity)
                .filter(|(_, at)| at.elapsed() < COMMON_DIR_CACHE_TTL)
                .map(|(key, _)| key.clone())
        };
        if let Some(key) = cached {
            return key;
        }
        let Ok(common) = exec_git(
            location,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        ) else {
            // Not cached: the failure may pass.
            return identity;
        };
        let key = location.with_worktree_path(common.trim_end()).identity();
        let mut cache = self.common_dirs.lock().unwrap_or_else(|p| p.into_inner());
        if cache.len() >= MAX_FETCH_PROBLEMS {
            cache.clear();
        }
        cache.insert(identity, (key.clone(), Instant::now()));
        key
    }

    /// Attaches the failed fetch of the remote this status compares against.
    fn attach_fetch_problem(&self, location: &ProjectLocation, status: &mut GitStatusResult) {
        let none = self
            .fetch_problems
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_empty();
        if none || !status.is_repo {
            return;
        }
        let repository = self.repository_key(location);
        // A remote name may hold `/`, so every prefix of the tracking ref may be it.
        let tracking = status.tracking.as_str();
        let mut remotes: Vec<&str> = tracking
            .rmatch_indices('/')
            .map(|(end, _)| &tracking[..end])
            .filter(|remote| !remote.is_empty())
            .collect();
        if remotes.is_empty() {
            remotes.push(if tracking.is_empty() {
                "origin"
            } else {
                tracking
            });
        }
        let map = self
            .fetch_problems
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        status.remote_fetch_problem = remotes
            .into_iter()
            .find_map(|remote| map.get(&(repository.clone(), remote.to_owned())).cloned());
    }

    fn record_fetch_problem(&self, location: &ProjectLocation, remote: &str, err: &str) {
        // A refused admission means git never ran.
        if is_git_admission_error(err) {
            return;
        }
        let key = (self.repository_key(location), remote.to_owned());
        let mut map = self
            .fetch_problems
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if !map.contains_key(&key) {
            while map.len() >= MAX_FETCH_PROBLEMS {
                let Some(oldest_key) = map
                    .iter()
                    .min_by(|a, b| a.1.failed_at.cmp(&b.1.failed_at))
                    .map(|(k, _)| k.clone())
                else {
                    break;
                };
                map.remove(&oldest_key);
            }
        }
        map.insert(
            key,
            GitRemoteFetchProblem {
                remote: remote.to_owned(),
                message: redact_fetch_problem_message(err),
                failed_at: now_iso_utc(),
            },
        );
    }

    fn clear_fetch_problem(&self, location: &ProjectLocation, remote: &str) {
        let none = self
            .fetch_problems
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_empty();
        if none {
            return;
        }
        let key = (self.repository_key(location), remote.to_owned());
        let mut map = self
            .fetch_problems
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        map.remove(&key);
    }
}

// ---------------------------------------------------------------------------
// Service Struct, Constructor, Dispatch & Shutdown
// ---------------------------------------------------------------------------

#[cfg(windows)]
const PENDING_WORKTREE_REMOVALS: &str = "pending-worktree-removals.v1";

type BeforeWorktreeRemove = dyn Fn(&str) -> Result<(), String> + Send + Sync;

mod live;

mod checkpoints;
pub(crate) use checkpoints::{checkpoint_ref_name, exclude_pathspec};
mod dirty_set;
pub(super) use dirty_set::read_dirty_set;
mod distro_paths;
mod exec;
mod experiments;
mod files;
mod location;
mod parse;
mod reconcile;
mod redaction;
mod remote_identity;
mod repository_set;
pub(crate) use repository_set::{
    NewCheckout, SavedChanges, StepError, WorkAtRisk, submodule_checkout_paths,
    unfinished_operation,
};
mod root_excludes;
mod search;
mod shell_env;
pub(crate) use shell_env::wsl_full_login_env;
#[cfg(windows)]
pub(crate) use shell_env::wsl_login_env;
mod status;
mod sync;
mod transfer;
mod watcher;
pub(crate) use watcher::strip_windows_verbatim;
mod worktrees;
mod wsl_commands;

use super::wsl::{location_unc_path, wsl_drvf_to_windows_path};
use distro_paths::{ContainedRoot, DistroHost, ResolveError, SystemDistroHost};
pub(crate) use exec::GIT_MISSING;
pub(super) use exec::exec_git_untrusted;
use exec::*;
pub(crate) use exec::{exec_git_accepted, exec_git_opts, exec_shell_script};
pub(crate) use files::*;
pub(crate) use location::normalize_project_relative_path;
use location::*;
use parse::*;
use redaction::redact_fetch_problem_message;
pub(crate) use redaction::redact_git_error;
use remote_identity::RemoteIdentity;
use search::*;
use status::*;
use sync::*;
pub(crate) use transfer::*;
use watcher::*;
pub(crate) use worktrees::*;

/// A folder under the data root's worktree directory for a checkout the host
/// removes itself, as the project's own system names it.
pub(in crate::native_supervisor) fn scratch_worktree_path(
    base_dir: &Path,
    location: &Value,
    name: &str,
) -> Result<String, String> {
    let location = ProjectLocation::deserialize(location)
        .map_err(|_| "projectLocation is invalid".to_owned())?;
    location::compute_default_worktree_path(base_dir, &location, name, None, false)
}

pub struct GitWorkspaceService {
    // The folder holding the built-in `worktrees` directory, when it is not
    // `base_dir`.
    worktree_home: OnceLock<PathBuf>,
    live: OnceLock<Arc<live::LiveGit>>,
    watches: Mutex<live::Watches>,
    repositories: OnceLock<Arc<crate::repositories::Repositories>>,
    base_dir: PathBuf,
    before_worktree_remove: Box<BeforeWorktreeRemove>,
    #[cfg(windows)]
    removal_worker: Mutex<Option<mpsc::Sender<()>>>,
    helper: Arc<HelperManager>,
    /// How a WSL project's links are followed.
    distro: Box<dyn DistroHost>,
    config_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    repo_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Failed background fetches, by repository and remote.
    fetch_problems: Mutex<HashMap<(String, String), GitRemoteFetchProblem>>,
    common_dirs: Mutex<HashMap<String, (String, Instant)>>,
    untracked_stats_cache: Mutex<HashMap<String, (String, usize)>>,
    remote_identity: RemoteIdentity,
    watcher: Arc<WatcherCoordinator>,
    background_stopped: AtomicBool,
    shutdown: AtomicBool,
}

impl GitWorkspaceService {
    pub fn new(
        base_dir: PathBuf,
        events: Arc<EventBus>,
        before_worktree_remove: impl Fn(&str) -> Result<(), String> + Send + Sync + 'static,
    ) -> Self {
        let service = Self {
            base_dir,
            worktree_home: OnceLock::new(),
            before_worktree_remove: Box::new(before_worktree_remove),
            #[cfg(windows)]
            removal_worker: Mutex::new(None),
            live: OnceLock::new(),
            watches: Mutex::default(),
            repositories: OnceLock::new(),
            helper: HelperManager::new(),
            distro: Box::new(SystemDistroHost),
            config_locks: Mutex::new(HashMap::new()),
            repo_locks: Mutex::new(HashMap::new()),
            fetch_problems: Mutex::new(HashMap::new()),
            common_dirs: Mutex::new(HashMap::new()),
            untracked_stats_cache: Mutex::new(HashMap::new()),
            remote_identity: RemoteIdentity::default(),
            watcher: WatcherCoordinator::new(events),
            background_stopped: AtomicBool::new(false),
            shutdown: AtomicBool::new(false),
        };
        #[cfg(windows)]
        if service.base_dir.is_absolute()
            && service.base_dir.join(PENDING_WORKTREE_REMOVALS).is_dir()
        {
            let _ = service.wake_removal_worker();
        }
        service
    }

    pub fn handles_method(&self, method: &str) -> bool {
        HANDLED_METHODS.contains(&method)
    }

    /// Set where built-in worktrees go. Without this they stay inside the data
    /// root, so a test never writes into a real home folder.
    pub(crate) fn set_worktree_home(&self, home: PathBuf) {
        let _ = self.worktree_home.set(home);
    }

    /// `~/.poracode`, shared by every channel and data root.
    pub(crate) fn use_user_worktree_home(&self) {
        self.set_worktree_home(location::home_directory().join(".poracode"));
    }

    fn worktree_home(&self) -> &Path {
        self.worktree_home.get().unwrap_or(&self.base_dir)
    }

    /// End the fetches nobody waits for. Whoever stops first calls this.
    pub(crate) fn stop_background(&self) {
        self.background_stopped.store(true, Ordering::Release);
    }

    pub fn clean_shutdown(&self) {
        if self.shutdown.swap(true, Ordering::AcqRel) {
            return;
        }
        self.stop_background();
        #[cfg(windows)]
        self.removal_worker
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        if let Some(live) = self.live.get() {
            live.stop();
        }
        self.watcher.shutdown();
        self.helper.shutdown();
        self.config_locks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.repo_locks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.fetch_problems
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.common_dirs
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.untracked_stats_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.watcher.search.invalidate_prefix("");
    }

    pub fn dispatch(&self, method: &str, payload: &Value) -> Result<Value, String> {
        match method {
            // 1. Git status/diff/staging/commit/branches/remotes/sync/merge/log
            "getGitStatus" => self.handle_get_git_status(payload),
            "getGitDiff" => self.handle_get_git_diff(payload),
            "getGitDiffBatch" => self.handle_get_git_diff_batch(payload),
            "getGitFileContent" => self.handle_get_git_file_content(payload),
            "gitStage" => self.handle_git_stage(payload),
            "gitStagePaths" => self.handle_git_stage_paths(payload),
            "gitUnstage" => self.handle_git_unstage(payload),
            "gitRevert" => self.handle_git_revert(payload),
            "gitStageAll" => self.handle_git_stage_all(payload),
            "gitUnstageAll" => self.handle_git_unstage_all(payload),
            "gitRevertAll" => self.handle_git_revert_all(payload),
            "gitCommit" => self.handle_git_commit(payload),
            "gitInit" => self.handle_git_init(payload),
            "gitAddRemote" => self.handle_git_add_remote(payload),
            "gitGetRangeDiff" => self.handle_git_get_range_diff(payload),
            "gitGetLog" => self.handle_git_get_log(payload),
            "gitListBranches" => self.handle_git_list_branches(payload),
            "gitFetch" => self.handle_git_fetch(payload),
            "gitReconcileTrackingRef" => self.handle_git_reconcile_tracking_ref(payload, None),
            "gitDeleteBranch" => self.handle_git_delete_branch(payload),
            "gitSwitchBranch" => self.handle_git_switch_branch(payload),
            "gitPull" => self.handle_git_pull(payload, false),
            "gitPullRebase" => self.handle_git_pull(payload, true),
            "gitPush" => self.handle_git_push(payload),
            "gitSync" => self.handle_git_sync(payload, false),
            "gitSyncRebase" => self.handle_git_sync(payload, true),
            "gitMergeToSource" => self.handle_git_merge_to_source(payload),
            "gitPullFromSource" => self.handle_git_pull_from_source(payload),
            "gitAbortMerge" => self.handle_git_abort_merge(payload),
            "gitFinishMerge" => self.handle_git_finish_merge(payload),
            // 2. Worktrees, Experiments & Thread Transfer
            "gitListWorktrees" => self.handle_git_list_worktrees(payload),
            "gitAddWorktree" => self.handle_git_add_worktree(payload),
            "gitRemoveWorktree" => self.handle_git_remove_worktree(payload),
            "gitPruneWorktrees" => self.handle_git_prune_worktrees(payload),
            "gitGetWorktreeSourceBranch" => self.handle_git_get_worktree_source_branch(payload),
            "gitWorktreeSourceBranchBatch" => self.handle_git_worktree_source_branch_batch(payload),
            "gitGetWorktreeOwner" => self.handle_git_get_worktree_owner(payload),
            "gitProjectSnapshot" => self.handle_git_project_snapshot(payload, None),
            "gitWorktreeStatusBatch" => self.handle_git_worktree_status_batch(payload),
            "createExperimentWorktrees" => self.handle_create_experiment_worktrees(payload),
            "removeExperimentWorktrees" => self.handle_remove_experiment_worktrees(payload),
            "captureExperimentSnapshot" => self.handle_capture_experiment_snapshot(payload),
            "getExperimentCandidateStats" => self.handle_get_experiment_candidate_stats(payload),
            "threadTransferInspectGit" => self.handle_thread_transfer_inspect_git(payload),
            "threadTransferRepoProbe" => self.handle_thread_transfer_repo_probe(payload),
            "threadTransferGitHaves" => self.handle_thread_transfer_git_haves(payload),
            "threadTransferExportGit" => self.handle_thread_transfer_export_git(payload),
            "threadTransferImportGit" => self.handle_thread_transfer_import_git(payload),
            "resolveWslProjectParent" => {
                let distro = required_str(payload, "distro")?;
                let saved = payload["saved"]
                    .as_str()
                    .and_then(super::wsl::parse_wsl_unc_path)
                    .filter(|(name, _)| name.eq_ignore_ascii_case(distro));
                let path = wsl_project_parent(distro, saved.as_ref().map(|(_, p)| p.as_str()))?;
                Ok(json!(location_unc_path(distro, &path)))
            }
            "cloneRepo" => self.clone_repo(payload, None),
            "relocateProject" => self.handle_relocate_project(payload),
            "detectSetupScript" => self.handle_detect_setup_script(payload),
            // 3. File Checkpoints
            "createFileCheckpoint" => self.handle_create_file_checkpoint(payload),
            "finalizeFileCheckpoint" => self.handle_finalize_file_checkpoint(payload),
            "listFileCheckpoints" => self.handle_list_file_checkpoints(payload),
            "restoreFileCheckpoint" => self.handle_restore_file_checkpoint(payload),
            // 4. Watchers
            "gitWatchProject" => self.handle_git_watch_project(payload),
            "gitWatchWorktrees" => self.handle_git_watch_worktrees(payload),
            "gitUnwatchProject" => self.handle_git_unwatch_project(payload),
            // 5. Project Tree, Search & File I/O
            "listProjectTree" => self.handle_list_project_tree(payload),
            "resolveDistroProjectPath" => self.handle_resolve_distro_project_path(payload),
            "browseHostDirectory" => self.handle_browse_host_directory(payload),
            "searchProjectTree" => self.handle_search_project_tree(payload),
            "searchProjectFiles" => self.handle_search_project_files(payload),
            "readProjectFile" => self.handle_read_project_file(payload),
            "readAbsoluteFile" => self.handle_read_absolute_file(payload),
            "readExternalFile" => self.handle_read_external_file(payload),
            "writeProjectFile" => self.handle_write_project_file(payload),
            "writeExternalFile" => self.handle_write_external_file(payload),
            "createProjectEntry" => self.handle_create_project_entry(payload),
            "renameProjectEntry" => self.handle_rename_project_entry(payload),
            "moveProjectEntry" => self.handle_move_project_entry(payload),
            "deleteProjectEntry" => self.handle_delete_project_entry(payload),
            _ => Err(format!("Unsupported GitWorkspaceService method: {method}")),
        }
    }
}

// ---------------------------------------------------------------------------
// Missing Shared Helpers Referenced by Group 1 & Group 2-5
// ---------------------------------------------------------------------------

fn parse_field<T: for<'de> Deserialize<'de>>(payload: &Value, key: &str) -> Result<T, String> {
    let val = payload
        .get(key)
        .ok_or_else(|| format!("Missing required field: {key}"))?;
    serde_json::from_value(val.clone()).map_err(|err| format!("Invalid {key}: {err}"))
}

fn required_str<'a>(payload: &'a Value, key: &str) -> Result<&'a str, String> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{key} is required"))
}

impl GitWorkspaceService {
    fn with_repo_lock<T>(&self, location: &ProjectLocation, op: impl FnOnce() -> T) -> T {
        let key = location.identity();
        let lock = acquire_keyed_lock(&self.repo_locks, key);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        op()
    }

    fn invalidate_caches_for_location(&self, location: &ProjectLocation) {
        self.watcher
            .search
            .invalidate_prefix(&format!("{}|", location.identity()));
        if !location.is_wsl() {
            let _ = self.helper.query(
                &self.base_dir,
                json!({
                    "kind": "invalidateSearch",
                    "rootPath": location.fs_path(),
                }),
            );
        }
    }

    fn get_current_branch(&self, location: &ProjectLocation) -> Option<String> {
        let out = exec_git(location, &["branch", "--show-current"]).ok()?;
        let trimmed = out.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    }

    fn has_local_changes(&self, location: &ProjectLocation) -> Result<bool, String> {
        let opts = GitExecOptions {
            timeout: GIT_STATUS_TIMEOUT,
            ..GitExecOptions::default()
        };
        let status = exec_git_opts(location, &["status", "--porcelain"], &opts)?;
        Ok(!status.trim().is_empty())
    }

    fn top_stash_sha(&self, location: &ProjectLocation) -> Option<String> {
        let out = exec_git_accepted(
            location,
            &["rev-parse", "--verify", "--quiet", "stash@{0}"],
            &[1],
        )
        .ok()?;
        let trimmed = out.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    }

    fn push_transfer_stash(
        &self,
        location: &ProjectLocation,
        message: &str,
    ) -> Result<Option<String>, String> {
        let before = self.top_stash_sha(location);
        exec_git(location, &["stash", "push", "-u", "-m", message])?;
        let after = self.top_stash_sha(location);
        if after.is_none() || after == before {
            return Ok(None);
        }
        Ok(after)
    }

    fn apply_stash_into(&self, location: &ProjectLocation, stash_sha: &str) -> bool {
        let opts = GitExecOptions {
            timeout: GIT_HOOK_TIMEOUT,
            ..GitExecOptions::default()
        };
        exec_git_opts(location, &["stash", "apply", "--index", stash_sha], &opts).is_ok()
    }

    fn drop_stash_by_sha(&self, location: &ProjectLocation, stash_sha: &str) {
        if let Ok(list) = exec_git(location, &["stash", "list", "--format=%H %gd"]) {
            for line in list.lines() {
                let mut parts = line.trim().splitn(2, ' ');
                if let (Some(hash), Some(stash_ref)) = (parts.next(), parts.next())
                    && hash.eq_ignore_ascii_case(stash_sha)
                    && !stash_ref.is_empty()
                {
                    let _ = exec_git(location, &["stash", "drop", stash_ref]);
                    return;
                }
            }
        }
    }

    fn restore_source_stash(&self, location: &ProjectLocation, stash_sha: &str) {
        if self.apply_stash_into(location, stash_sha) {
            self.drop_stash_by_sha(location, stash_sha);
        }
    }

    fn resolve_source_ref(&self, location: &ProjectLocation, source_branch: &str) -> String {
        if source_branch.starts_with("origin/") {
            return source_branch.to_owned();
        }
        let remote_ref = format!("origin/{source_branch}");
        let full_ref = format!("refs/remotes/{remote_ref}");
        if exec_git(location, &["rev-parse", "--verify", "--quiet", &full_ref]).is_ok() {
            remote_ref
        } else {
            source_branch.to_owned()
        }
    }

    fn branch_exists(&self, location: &ProjectLocation, branch: &str) -> Result<bool, String> {
        if !is_valid_git_branch_name(branch) {
            return Ok(false);
        }
        let branch_ref = format!("refs/heads/{branch}");
        let out = exec_git_accepted(
            location,
            &["rev-parse", "--verify", "--quiet", &branch_ref],
            &[1],
        )?;
        Ok(!out.trim().is_empty())
    }

    fn read_worktree_owner(
        &self,
        location: &ProjectLocation,
        branch: &str,
    ) -> Result<Option<String>, String> {
        if !is_valid_git_branch_name(branch) {
            return Ok(None);
        }
        let key = format!("branch.{branch}.poracodeOwner");
        let configured = exec_git_accepted(location, &["config", "--get", &key], &[1])?;
        let trimmed = configured.trim();
        if !trimmed.is_empty() {
            return Ok(Some(trimmed.to_owned()));
        }
        if !self.branch_exists(location, branch)? {
            return Ok(None);
        }
        let reflog = exec_git(location, &["reflog", "show", branch, "--format=%gs"])?;
        for line in reflog.lines() {
            if let Some(rest) = line.strip_prefix(WORKTREE_OWNER_REFLOG_PREFIX) {
                let tok = rest.trim();
                if !tok.is_empty() {
                    return Ok(Some(tok.to_owned()));
                }
            }
        }
        Ok(None)
    }

    fn assert_worktree_owner(
        &self,
        location: &ProjectLocation,
        branch: &str,
        expected_owner_token: &str,
    ) -> Result<(), String> {
        let actual = self.read_worktree_owner(location, branch)?;
        if actual.as_deref() != Some(expected_owner_token) {
            return Err(format!(
                "Expected worktree owner {expected_owner_token}, but found {}",
                actual.as_deref().unwrap_or("none")
            ));
        }
        Ok(())
    }

    fn clear_worktree_branch_metadata(&self, location: &ProjectLocation, branch: &str) {
        let section = format!("branch.{branch}");
        let _ =
            self.write_worktree_config(location, &["config", "--remove-section", &section], &[5]);
    }

    fn delete_branch_with_prune_retry(
        &self,
        location: &ProjectLocation,
        branch: &str,
        force: bool,
    ) -> Result<(), String> {
        let flag = if force { "-D" } else { "-d" };
        match exec_git(location, &["branch", flag, branch]) {
            Ok(_) => Ok(()),
            Err(err) => {
                let lower = err.to_lowercase();
                if lower.contains("used by worktree")
                    || lower.contains("checked out at")
                    || lower.contains("is already checked out")
                    || lower.contains("worktree")
                {
                    let _ = exec_git(location, &["worktree", "prune"]);
                    exec_git(location, &["branch", flag, branch])?;
                    Ok(())
                } else {
                    Err(err)
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Group 2: Worktrees, Experiments, Thread Transfer, Clone, Relocate & Setup
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeSourceBranchResult {
    source_branch: Option<String>,
    commits_ahead: usize,
    source_ahead: usize,
}

/// Fills the submodule folders that a clone leaves empty.
pub(super) const DOWNLOAD_SUBMODULES: [&str; 6] = [
    "submodule",
    "update",
    "--init",
    "--recursive",
    "--jobs",
    "4",
];

// A reinstalled distro can have the same name and a different user. Check
// permissions as that user, without starting wsl.exe in the unverified folder.
fn wsl_project_parent(distro: &str, preferred: Option<&str>) -> Result<String, String> {
    super::wsl::validate_distro_name(distro)?;
    let root = ProjectLocation::Wsl {
        distro: distro.to_owned(),
        linux_path: "/".to_owned(),
        unc_path: location_unc_path(distro, "/"),
        remote_server_id: None,
    };
    exec_shell_script(
        &root,
        r#"for dir in "$1" "$HOME"; do
  case "$dir" in /*) ;; *) continue ;; esac
  if [ -d "$dir" ] && [ -w "$dir" ] && [ -x "$dir" ]; then
    printf %s "$dir"
    exit 0
  fi
done
exit 1
"#,
        &[preferred.unwrap_or_default()],
    )
}

fn cloned_location(parent: &ProjectLocation, name: &str) -> ProjectLocation {
    if let ProjectLocation::Wsl { linux_path, .. } = parent {
        return parent.with_worktree_path(&format!(
            "{}/{}",
            linux_path.trim_end_matches('/'),
            name
        ));
    }
    parent.with_worktree_path(&resolve_cloned_project_path(parent, name))
}

fn has_submodules(checkout: &ProjectLocation) -> bool {
    repository_set::submodule_checkout_paths(checkout).is_ok_and(|paths| !paths.is_empty())
}

fn download_submodules(checkout: &ProjectLocation, env: &[(&str, &str)]) -> Result<(), String> {
    let options = GitExecOptions {
        timeout: GIT_CLONE_TIMEOUT,
        env,
        ..GitExecOptions::default()
    };
    exec_git_opts(checkout, &DOWNLOAD_SUBMODULES, &options).map(drop)
}

/// The clone itself is complete. The project lists what is not downloaded.
fn submodules_left_out(error: &str) {
    eprintln!("[git] a clone is missing submodules: {error}");
}

impl GitWorkspaceService {
    /// `cloneRepo`. A GitHub source is cloned through the account that listed it.
    pub(super) fn clone_repo(
        &self,
        payload: &Value,
        forges: Option<&super::forges::ForgeService>,
    ) -> Result<Value, String> {
        let parent: ProjectLocation = parse_field(payload, "parentLocation")?;
        let name = validate_entry_name(required_str(payload, "name")?)?;
        let source = payload
            .get("source")
            .ok_or_else(|| "source is required".to_owned())?;
        let kind = source
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| "source.kind is required".to_owned())?;

        let checkout = cloned_location(&parent, &name);
        let destination = if let ProjectLocation::Wsl {
            distro, linux_path, ..
        } = &parent
        {
            // wsl.exe can ignore a failed --cd and still run the command.
            if wsl_project_parent(distro, Some(linux_path))? != *linux_path {
                return Err("The selected WSL project folder is unavailable.".to_owned());
            }
            checkout.posix_path()
        } else {
            &name
        };
        match kind {
            "url" => {
                let url = source
                    .get("url")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "source.url is required".to_owned())?;
                exec_git_opts(
                    &parent,
                    &["clone", "--", url, destination],
                    &GitExecOptions {
                        timeout: GIT_CLONE_TIMEOUT,
                        ..GitExecOptions::default()
                    },
                )?;
                if has_submodules(&checkout)
                    && let Err(error) = download_submodules(&checkout, &[])
                {
                    submodules_left_out(&error);
                }
            }
            "github" => {
                let name_with_owner = source
                    .get("nameWithOwner")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "source.nameWithOwner is required".to_owned())?;
                // gh would read either value as an option.
                if name_with_owner.starts_with('-') || name.starts_with('-') {
                    return Err("The repository or folder name is not valid.".to_owned());
                }
                let forges = forges.ok_or_else(|| "GitHub is not available.".to_owned())?;
                forges.clone_github(
                    &payload["parentLocation"],
                    &source["account"],
                    name_with_owner,
                    destination,
                )?;
                if has_submodules(&checkout)
                    && let Err(error) =
                        forges.download_github_submodules(&json!(checkout), &source["account"])
                {
                    submodules_left_out(&error);
                }
            }
            other => return Err(format!("Unsupported clone source kind: {other}")),
        }

        Ok(json!({ "path": resolve_cloned_project_path(&parent, &name) }))
    }

    fn handle_relocate_project(&self, payload: &Value) -> Result<Value, String> {
        let project_id = required_str(payload, "projectId")?;
        let new_location: ProjectLocation = parse_field(payload, "newLocation")?;
        exec_git(&new_location, &["worktree", "repair"])?;
        let worktrees = self.list_worktrees_internal(&new_location)?;
        let repaired_worktrees = worktrees.into_iter().filter(|w| !w.is_main).count();
        self.watcher.search.invalidate_prefix("");
        self.handle_git_watch_project(
            &json!({"projectId":project_id,"projectLocation":new_location}),
        )?;
        Ok(json!({ "repairedWorktrees": repaired_worktrees }))
    }

    fn handle_detect_setup_script(&self, payload: &Value) -> Result<Value, String> {
        const CANDIDATES: &[(&str, &str)] = &[
            ("pnpm-lock.yaml", "pnpm install"),
            ("bun.lockb", "bun install"),
            ("bun.lock", "bun install"),
            ("yarn.lock", "yarn install"),
            ("package-lock.json", "npm install"),
            ("poetry.lock", "poetry install"),
            ("Pipfile.lock", "pipenv install"),
            ("requirements.txt", "pip install -r requirements.txt"),
            ("Cargo.lock", "cargo fetch"),
            ("go.sum", "go mod download"),
            ("Gemfile.lock", "bundle install"),
            ("composer.lock", "composer install"),
        ];
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let dir = PathBuf::from(location.fs_path());
        for (file, command) in CANDIDATES {
            if dir.join(file).is_file() {
                return Ok(json!({ "setupScript": command }));
            }
        }
        Ok(json!({}))
    }
}

// ---------------------------------------------------------------------------
// Group 5: Project Tree, Host Directory Browse, Search & File I/O
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectTreeEntry {
    path: String,
    name: String,
    #[serde(rename = "type")]
    entry_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    has_children: Option<bool>,
}

// Keep one allocation per indexed path. Only the small result page needs
// the file name and type serialized separately.
#[derive(Debug, Clone)]
struct FileEntry {
    path: String,
    name_start: usize,
    ordinal: u32,
    is_dir: bool,
}

impl FileEntry {
    fn new(path: String, is_dir: bool) -> Self {
        let name_start = path.rfind('/').map_or(0, |i| i + 1);
        Self {
            path,
            name_start,
            ordinal: 0,
            is_dir,
        }
    }
}

impl Serialize for FileEntry {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut entry = serializer.serialize_struct("FileEntry", 3)?;
        entry.serialize_field("path", &self.path)?;
        entry.serialize_field("name", &self.path[self.name_start..])?;
        entry.serialize_field("type", if self.is_dir { "directory" } else { "file" })?;
        entry.end()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostDirectoryEntry {
    name: String,
    path: String,
    #[serde(rename = "type")]
    entry_type: String,
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests;
