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
use notify::{
    Config as NotifyConfig, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher,
};
use poracode_paths::watch::{git_noise, ignored_tree};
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
const EMPTY_TREE_OID: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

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

// ---------------------------------------------------------------------------
// Project Location & Path Helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum ProjectLocation {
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

impl ProjectLocation {
    fn kind_str(&self) -> &'static str {
        match self {
            Self::Posix { .. } => "posix",
            Self::Windows { .. } => "windows",
            Self::Wsl { .. } => "wsl",
        }
    }

    fn is_wsl(&self) -> bool {
        matches!(self, Self::Wsl { .. })
    }

    fn fs_path(&self) -> String {
        match self {
            Self::Posix { path, .. } | Self::Windows { path, .. } => path.clone(),
            Self::Wsl {
                linux_path,
                unc_path,
                ..
            } => wsl_drvf_to_windows_path(linux_path).unwrap_or_else(|| unc_path.clone()),
        }
    }

    fn posix_path(&self) -> &str {
        match self {
            Self::Posix { path, .. } | Self::Windows { path, .. } => path,
            Self::Wsl { linux_path, .. } => linux_path,
        }
    }

    fn identity(&self) -> String {
        match self {
            Self::Wsl {
                distro, linux_path, ..
            } => format!("wsl:{distro}:{linux_path}"),
            Self::Windows { path, .. } => {
                format!("windows:{}", to_forward_slash(path).to_lowercase())
            }
            Self::Posix { path, .. } => format!("posix:{path}"),
        }
    }

    fn with_worktree_path(&self, worktree_path: &str) -> Self {
        match self {
            Self::Posix {
                remote_server_id, ..
            } => Self::Posix {
                path: worktree_path.to_owned(),
                remote_server_id: remote_server_id.clone(),
            },
            Self::Windows {
                remote_server_id, ..
            } => Self::Windows {
                path: worktree_path.to_owned(),
                remote_server_id: remote_server_id.clone(),
            },
            Self::Wsl {
                distro,
                remote_server_id,
                ..
            } => Self::Wsl {
                distro: distro.clone(),
                linux_path: worktree_path.to_owned(),
                unc_path: to_wsl_unc_path(distro, worktree_path),
                remote_server_id: remote_server_id.clone(),
            },
        }
    }

    fn project_name(&self) -> String {
        let raw = self.posix_path();
        raw.split(['/', '\\'])
            .rfind(|s| !s.is_empty())
            .unwrap_or(raw)
            .to_owned()
    }
}

fn to_forward_slash(path: &str) -> String {
    if path.contains('\\') {
        path.replace('\\', "/")
    } else {
        path.to_owned()
    }
}

fn to_wsl_unc_path(distro: &str, linux_path: &str) -> String {
    let trimmed = linux_path.trim_start_matches('/').replace('/', "\\");
    format!("\\\\wsl.localhost\\{distro}\\{trimmed}")
}

fn wsl_drvf_to_windows_path(linux_path: &str) -> Option<String> {
    let rest = linux_path.strip_prefix("/mnt/")?;
    let mut chars = rest.chars();
    let drive = chars.next()?;
    if !drive.is_ascii_lowercase() {
        return None;
    }
    let tail = match chars.next() {
        None => "",
        Some('/') => &rest[2..],
        Some(_) => return None,
    };
    let joined = tail
        .split('/')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\\");
    Some(format!("{}:\\{joined}", drive.to_ascii_uppercase()))
}

fn normalize_project_relative_path(input: &str) -> Result<String, String> {
    if input.contains('\0') {
        return Err("Invalid null byte in path.".to_owned());
    }
    let normalized = to_forward_slash(input);
    let trimmed = normalized.trim_matches('/');
    let mut parts = Vec::new();
    for part in trimmed.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err("Path traversal is not allowed.".to_owned());
        }
        parts.push(part);
    }
    Ok(parts.join("/"))
}

fn resolve_lexical_entry_path(root: &Path, normalized_rel: &str) -> Result<PathBuf, String> {
    let mut target = root.to_path_buf();
    if !normalized_rel.is_empty() {
        for part in normalized_rel.split('/') {
            if part.is_empty() || part == "." {
                continue;
            }
            if part == ".." {
                return Err("Path traversal is not allowed.".to_owned());
            }
            target.push(part);
        }
    }
    Ok(target)
}

fn resolve_contained_existing_path(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let normalized = normalize_project_relative_path(relative)?;
    let canonical_root = fs::canonicalize(root)
        .map_err(|err| format!("Failed to resolve project root {}: {err}", root.display()))?;
    if normalized.is_empty() {
        return Ok(canonical_root);
    }
    let lexical = resolve_lexical_entry_path(&canonical_root, &normalized)?;
    let canonical_target = fs::canonicalize(&lexical)
        .map_err(|err| format!("Failed to resolve path {relative}: {err}"))?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err("Path escapes the project root.".to_owned());
    }
    Ok(canonical_target)
}

fn assert_safe_mutation_path(
    root: &Path,
    normalized_rel: &str,
    include_target: bool,
) -> Result<(PathBuf, PathBuf), String> {
    let canonical_root = fs::canonicalize(root)
        .map_err(|err| format!("Failed to resolve project root {}: {err}", root.display()))?;
    let parts: Vec<&str> = normalized_rel
        .split('/')
        .filter(|p| !p.is_empty())
        .collect();
    let check_len = if include_target {
        parts.len()
    } else {
        parts.len().saturating_sub(1)
    };
    let mut current = canonical_root.clone();
    for (idx, part) in parts.iter().enumerate() {
        current.push(part);
        if idx < check_len {
            match fs::symlink_metadata(&current) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        return Err(
                            "Symbolic links are not allowed for project mutations.".to_owned()
                        );
                    }
                    let deepest_existing = fs::canonicalize(&current)
                        .map_err(|err| format!("Failed to resolve path: {err}"))?;
                    if !deepest_existing.starts_with(&canonical_root) {
                        return Err("Path escapes the project root.".to_owned());
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => break,
                Err(err) => return Err(format!("Failed to inspect path: {err}")),
            }
        }
    }
    let lexical = resolve_lexical_entry_path(&canonical_root, normalized_rel)?;
    Ok((canonical_root, lexical))
}

fn validate_entry_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Name cannot be empty.".to_owned());
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err("Name cannot contain path separators.".to_owned());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("Invalid name.".to_owned());
    }
    Ok(trimmed.to_owned())
}

fn sanitize_worktree_branch_name(branch: &str) -> String {
    let stripped = branch.strip_prefix("origin/").unwrap_or(branch);
    let replaced = stripped.replace('/', "-");
    let mut out = String::with_capacity(replaced.len());
    let mut prev_dash = false;
    for ch in replaced.chars() {
        let mapped = if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            ch
        } else {
            '-'
        };
        if mapped == '-' {
            if !prev_dash {
                out.push('-');
            }
            prev_dash = true;
        } else {
            out.push(mapped);
            prev_dash = false;
        }
    }
    let trimmed = out.trim_matches(['-', '.']);
    if trimmed.is_empty() {
        "worktree".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn sanitize_worktree_path_segment(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut prev_dash = false;
    for ch in value.trim().chars() {
        let mapped = if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            ch
        } else {
            '-'
        };
        if mapped == '-' {
            if !prev_dash {
                out.push('-');
            }
            prev_dash = true;
        } else {
            out.push(mapped);
            prev_dash = false;
        }
    }
    let trimmed = out.trim_matches(['-', '.']);
    if trimmed.is_empty() {
        "project".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn worktree_repo_dir_name(location: &ProjectLocation) -> String {
    let repo_name = sanitize_worktree_path_segment(&location.project_name());
    let digest = Sha256::digest(location.identity().as_bytes());
    let hex = digest
        .iter()
        .take(2)
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    format!("{repo_name}-{hex}")
}

fn home_directory() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return PathBuf::from(profile);
        }
    }
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(home);
    }
    PathBuf::from("/")
}

fn resolve_built_in_worktree_root(base_dir: &Path) -> PathBuf {
    if base_dir.as_os_str().is_empty() {
        home_directory().join(".poracode").join("worktrees")
    } else {
        base_dir.join("worktrees")
    }
}

fn compute_default_worktree_path(
    base_dir: &Path,
    location: &ProjectLocation,
    branch: &str,
    root_override: Option<&str>,
    omit_repo_dir: bool,
) -> String {
    let branch_dir = sanitize_worktree_branch_name(branch);
    let root = root_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| resolve_built_in_worktree_root(base_dir));
    if location.is_wsl() {
        let root_str = to_forward_slash(&root.to_string_lossy());
        let root_trimmed = root_str.trim_end_matches('/');
        if omit_repo_dir {
            format!("{root_trimmed}/{branch_dir}")
        } else {
            format!(
                "{root_trimmed}/{}/{}",
                worktree_repo_dir_name(location),
                branch_dir
            )
        }
    } else if omit_repo_dir {
        root.join(branch_dir).to_string_lossy().into_owned()
    } else {
        root.join(worktree_repo_dir_name(location))
            .join(branch_dir)
            .to_string_lossy()
            .into_owned()
    }
}

fn normalize_worktree_path(location: &ProjectLocation, path: &str) -> String {
    if location.is_wsl() {
        return path.to_owned();
    }
    lexical_normalize(path).to_lowercase()
}

fn lexical_normalize(path: &str) -> String {
    let forward = to_forward_slash(path);
    let (prefix, rest) = if let Some(rest) = forward.strip_prefix("//?/UNC/") {
        ("//?/UNC/", rest)
    } else if let Some(rest) = forward.strip_prefix("//?/") {
        ("//?/", rest)
    } else if let Some(rest) = forward.strip_prefix("//") {
        ("//", rest)
    } else if let Some(rest) = forward.strip_prefix('/') {
        ("/", rest)
    } else {
        ("", forward.as_str())
    };
    let mut parts: Vec<&str> = Vec::new();
    let rooted = !prefix.is_empty() || rest.as_bytes().get(1) == Some(&b':');
    let protected = if prefix == "//" || prefix == "//?/UNC/" {
        2
    } else if rooted && (rest.as_bytes().get(1) == Some(&b':')) {
        1
    } else {
        0
    };
    for seg in rest.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if parts.len() > protected && parts.last().copied() != Some("..") {
                parts.pop();
            } else if !rooted {
                parts.push("..");
            }
        } else {
            parts.push(seg);
        }
    }
    let joined = parts.join("/");
    if joined.is_empty() {
        if prefix.is_empty() {
            ".".to_owned()
        } else {
            prefix.to_owned()
        }
    } else if protected == 1 && parts.len() == 1 {
        format!("{prefix}{joined}/")
    } else {
        format!("{prefix}{joined}")
    }
}

fn resolve_cloned_project_path(parent: &ProjectLocation, name: &str) -> String {
    match parent {
        ProjectLocation::Posix { path, .. } => {
            format!("{}/{}", path.trim_end_matches('/'), name)
        }
        ProjectLocation::Windows { path, .. } => {
            format!("{}\\{}", path.trim_end_matches(['\\', '/']), name)
        }
        ProjectLocation::Wsl { unc_path, .. } => {
            format!("{}\\{}", unc_path.trim_end_matches(['\\', '/']), name)
        }
    }
}

fn is_valid_git_branch_name(branch: &str) -> bool {
    if branch.is_empty() || branch == "@" || branch == "HEAD" || branch.starts_with('-') {
        return false;
    }
    if branch.starts_with('/') || branch.ends_with('/') || branch.ends_with('.') {
        return false;
    }
    if branch.contains("//") || branch.contains("..") || branch.contains("@{") {
        return false;
    }
    for ch in branch.chars() {
        let code = ch as u32;
        if code <= 32 || code == 127 {
            return false;
        }
        if matches!(ch, '~' | '^' | ':' | '?' | '*' | '[' | '\\') {
            return false;
        }
    }
    branch
        .split('/')
        .all(|seg| !seg.is_empty() && !seg.starts_with('.') && !seg.ends_with(".lock"))
}

fn is_full_commit_oid(value: &str) -> bool {
    (value.len() == 40 || value.len() == 64) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_valid_git_revision(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && !value.starts_with('-')
        && !value.chars().any(char::is_whitespace)
}

fn is_valid_transfer_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    (8..=64).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

// ---------------------------------------------------------------------------
// Subprocess & Native Helper Execution
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct GitExecOptions<'a> {
    timeout: Duration,
    max_buffer: usize,
    accepted_exit_codes: &'a [i32],
    allow_non_zero_with_stdout: bool,
    env: &'a [(&'a str, &'a str)],
    stdin_input: Option<&'a str>,
}

impl Default for GitExecOptions<'_> {
    fn default() -> Self {
        Self {
            timeout: GIT_DEFAULT_TIMEOUT,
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

fn read_bounded_stream<R: Read>(mut reader: R, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        let n = reader.read(&mut buf).map_err(|err| err.to_string())?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > max_bytes {
            return Err(format!("Git output exceeded the {max_bytes}-byte limit"));
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

fn run_command_bounded(
    program: &str,
    args: &[String],
    cwd: &Path,
    extra_env: &[(&str, &str)],
    stdin_input: Option<&str>,
    timeout: Duration,
    max_buffer: usize,
) -> Result<(ExitStatus, String, String), GitCommandError> {
    let mut cmd = super::binary_exec::hidden_command(program);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(if stdin_input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    for (k, v) in extra_env {
        cmd.env(k, v);
    }

    let mut child = cmd.spawn().map_err(|err| GitCommandError {
        command: args.first().cloned().unwrap_or_else(|| program.to_owned()),
        code: None,
        stdout: String::new(),
        stderr: String::new(),
        message: format!("Failed to run {program}: {err}"),
    })?;

    if let Some(input) = stdin_input
        && let Some(mut stdin) = child.stdin.take()
    {
        let input_bytes = input.as_bytes().to_vec();
        thread::spawn(move || {
            let _ = stdin.write_all(&input_bytes);
        });
    }

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stdout_handle = thread::spawn(move || -> Result<Vec<u8>, String> {
        match stdout_pipe {
            Some(pipe) => read_bounded_stream(pipe, max_buffer),
            None => Ok(Vec::new()),
        }
    });
    let stderr_handle = thread::spawn(move || -> Result<Vec<u8>, String> {
        match stderr_pipe {
            Some(pipe) => read_bounded_stream(pipe, 1024 * 1024),
            None => Ok(Vec::new()),
        }
    });

    let status = match wait_child_with_timeout(&mut child, timeout, true) {
        Ok(status) => status,
        Err(ChildWaitError::TimedOut) => {
            let _ = stdout_handle.join();
            let _ = stderr_handle.join();
            return Err(GitCommandError {
                command: args.first().cloned().unwrap_or_else(|| program.to_owned()),
                code: None,
                stdout: String::new(),
                stderr: String::new(),
                message: format!("{program} timed out after {}ms", timeout.as_millis()),
            });
        }
        Err(ChildWaitError::Failed(err)) => {
            let _ = stdout_handle.join();
            let _ = stderr_handle.join();
            return Err(GitCommandError {
                command: args.first().cloned().unwrap_or_else(|| program.to_owned()),
                code: None,
                stdout: String::new(),
                stderr: String::new(),
                message: format!("Failed waiting on {program}: {err}"),
            });
        }
    };

    let stdout_res = stdout_handle
        .join()
        .unwrap_or_else(|_| Err("stdout reader panicked".to_owned()));
    let stderr_res = stderr_handle
        .join()
        .unwrap_or_else(|_| Err("stderr reader panicked".to_owned()));

    let stdout_bytes = stdout_res.map_err(|err| GitCommandError {
        command: args.first().cloned().unwrap_or_else(|| program.to_owned()),
        code: status.code(),
        stdout: String::new(),
        stderr: String::new(),
        message: err,
    })?;
    let stderr_bytes = stderr_res.unwrap_or_default();

    let stdout = String::from_utf8(stdout_bytes)
        .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned());
    let stderr = String::from_utf8_lossy(&stderr_bytes).into_owned();
    Ok((status, stdout, stderr))
}

fn exec_git_detailed(
    location: &ProjectLocation,
    args: &[&str],
    opts: &GitExecOptions<'_>,
) -> Result<String, GitCommandError> {
    let subcommand = args.first().copied().unwrap_or("git").to_owned();
    let mut full_args: Vec<String> = Vec::with_capacity(args.len() + 2);
    full_args.push("-c".to_owned());
    full_args.push("core.quotepath=false".to_owned());
    for arg in args {
        full_args.push((*arg).to_owned());
    }

    let mut env_pairs: Vec<(&str, &str)> = Vec::with_capacity(opts.env.len() + 1);
    env_pairs.push(("GIT_OPTIONAL_LOCKS", "0"));
    env_pairs.extend_from_slice(opts.env);

    let _admission_guard = global_git_admission()
        .admit(
            classify_git_process(args),
            1,
            GitProcessEnvironment::from_kind(location.kind_str()),
            first_git_subcommand_token(args),
        )
        .map_err(|message| GitCommandError {
            command: subcommand.clone(),
            code: None,
            stdout: String::new(),
            stderr: String::new(),
            message,
        })?;

    let (status, stdout, stderr) = match location {
        ProjectLocation::Wsl {
            distro, linux_path, ..
        } => {
            #[cfg(windows)]
            {
                let mut wsl_args = vec![
                    "-d".to_owned(),
                    distro.clone(),
                    "--cd".to_owned(),
                    linux_path.clone(),
                    "--exec".to_owned(),
                    "git".to_owned(),
                ];
                wsl_args.extend(full_args);
                run_command_bounded(
                    "wsl.exe",
                    &wsl_args,
                    Path::new("."),
                    &env_pairs,
                    opts.stdin_input,
                    opts.timeout,
                    opts.max_buffer,
                )?
            }
            #[cfg(not(windows))]
            {
                let _ = (distro, linux_path);
                return Err(GitCommandError {
                    command: subcommand,
                    code: None,
                    stdout: String::new(),
                    stderr: String::new(),
                    message: format!(
                        "WSL execution is only supported on Windows (distro: {distro})"
                    ),
                });
            }
        }
        ProjectLocation::Posix { path, .. } | ProjectLocation::Windows { path, .. } => {
            run_command_bounded(
                "git",
                &full_args,
                Path::new(path),
                &env_pairs,
                opts.stdin_input,
                opts.timeout,
                opts.max_buffer,
            )?
        }
    };

    if status.success() {
        return Ok(stdout);
    }
    if let Some(code) = status.code()
        && opts.accepted_exit_codes.contains(&code)
    {
        return Ok(stdout);
    }
    if opts.allow_non_zero_with_stdout && !stdout.is_empty() {
        return Ok(stdout);
    }

    let detail = if !stderr.trim().is_empty() {
        stderr.trim().to_owned()
    } else if let Some(code) = status.code() {
        format!("git {subcommand} exited with code {code}")
    } else {
        format!("git {subcommand} terminated by signal")
    };
    Err(GitCommandError {
        command: subcommand,
        code: status.code(),
        stdout,
        stderr,
        message: detail,
    })
}

fn exec_git(location: &ProjectLocation, args: &[&str]) -> Result<String, String> {
    exec_git_detailed(location, args, &GitExecOptions::default()).map_err(|e| e.message)
}

fn exec_git_opts(
    location: &ProjectLocation,
    args: &[&str],
    opts: &GitExecOptions<'_>,
) -> Result<String, String> {
    exec_git_detailed(location, args, opts).map_err(|e| e.message)
}

fn exec_git_accepted(
    location: &ProjectLocation,
    args: &[&str],
    accepted: &[i32],
) -> Result<String, String> {
    let opts = GitExecOptions {
        accepted_exit_codes: accepted,
        ..GitExecOptions::default()
    };
    exec_git_detailed(location, args, &opts).map_err(|e| e.message)
}

// ---------------------------------------------------------------------------
// Optional poracode-git-helper Client (--serve-v3)
// ---------------------------------------------------------------------------

fn git_helper_target_id() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", _) => Some("darwin-universal"),
        ("windows", "x86_64") => Some("win32-x64"),
        ("windows", "aarch64") => Some("win32-arm64"),
        ("linux", "x86_64") => Some("linux-x64"),
        ("linux", "aarch64") => Some("linux-arm64"),
        _ => None,
    }
}

fn packaged_wsl_helpers(exe: &Path) -> Option<PathBuf> {
    if exe.parent()?.file_name()? != git_helper_target_id()? {
        return None;
    }
    crate::packaged_assets::helpers_dir(Some(exe), None)
}

fn discover_git_helper_binary(base_dir: &Path) -> Option<PathBuf> {
    if let Ok(override_path) = std::env::var("PORACODE_GIT_HELPER_BIN") {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                return Some(p);
            }
            return None;
        }
    }

    let exe_name = if cfg!(windows) {
        format!("{GIT_HELPER_BINARY_NAME}.exe")
    } else {
        GIT_HELPER_BINARY_NAME.to_owned()
    };

    let mut candidates = Vec::new();
    if !base_dir.as_os_str().is_empty() {
        candidates.push(base_dir.join("bin").join(&exe_name));
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        candidates.push(exe_dir.join(&exe_name));
        if let Some(target_id) = git_helper_target_id() {
            if let Some(helpers) = packaged_wsl_helpers(&exe) {
                candidates.push(helpers.join("git-helper").join(target_id).join(&exe_name));
            }
            candidates.push(
                exe_dir
                    .join("resources")
                    .join("wsl-helpers")
                    .join("git-helper")
                    .join(target_id)
                    .join(&exe_name),
            );
            candidates.push(
                exe_dir
                    .join("..")
                    .join("resources")
                    .join("wsl-helpers")
                    .join("git-helper")
                    .join(target_id)
                    .join(&exe_name),
            );
        }
    }
    if let Ok(helpers_dir) = std::env::var("PORACODE_WSL_HELPERS_DIR")
        && let Some(target_id) = git_helper_target_id()
    {
        candidates.push(
            PathBuf::from(helpers_dir)
                .join("git-helper")
                .join(target_id)
                .join(&exe_name),
        );
    }

    candidates
        .into_iter()
        .find(|p| p.is_file() && verify_git_helper_hello(p))
}

fn verify_git_helper_hello(path: &Path) -> bool {
    let Ok(output) = poracode_hello::probe(path, 16 * 1024) else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().next().unwrap_or("").trim();
    let Ok(parsed) = serde_json::from_str::<Value>(line) else {
        return false;
    };
    parsed.get("helper").and_then(Value::as_str) == Some(GIT_HELPER_BINARY_NAME)
        && parsed.get("protocolVersion").and_then(Value::as_u64)
            == Some(u64::from(GIT_HELPER_PROTOCOL_VERSION))
}

struct HelperDaemon {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
    last_used: Instant,
}

impl HelperDaemon {
    fn spawn(path: &Path) -> Result<Self, String> {
        let mut child = super::binary_exec::hidden_command(path)
            .arg("--serve-v3")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|err| format!("Failed to start git-helper: {err}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Missing git-helper stdin".to_owned())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Missing git-helper stdout".to_owned())?;
        Ok(Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
            last_used: Instant::now(),
        })
    }

    fn request_line(mut payload: Value, id: u64) -> Option<String> {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert(
                "protocolVersion".to_owned(),
                json!(GIT_HELPER_PROTOCOL_VERSION),
            );
            obj.insert("id".to_owned(), json!(id));
        }
        let line = format!("{payload}\n");
        (line.len() <= GIT_HELPER_MAX_LINE_BYTES).then_some(line)
    }

    fn request(&mut self, payload: Value) -> Result<Option<Value>, String> {
        let id = self.next_id;
        let Some(line) = Self::request_line(payload, id) else {
            return Ok(None);
        };
        self.last_used = Instant::now();
        self.next_id = self.next_id.saturating_add(1);
        self.stdin
            .write_all(line.as_bytes())
            .map_err(|err| format!("git-helper write failed: {err}"))?;
        self.stdin
            .flush()
            .map_err(|err| format!("git-helper flush failed: {err}"))?;

        let mut resp_line = String::new();
        let bytes = self
            .stdout
            .read_line(&mut resp_line)
            .map_err(|err| format!("git-helper read failed: {err}"))?;
        if bytes == 0 {
            return Err("git-helper closed stdout".to_owned());
        }
        let parsed: Value = serde_json::from_str(resp_line.trim())
            .map_err(|err| format!("git-helper invalid JSON: {err}"))?;
        if parsed.get("protocolVersion").and_then(Value::as_u64)
            != Some(u64::from(GIT_HELPER_PROTOCOL_VERSION))
            || parsed.get("id").and_then(Value::as_u64) != Some(id)
        {
            return Err("git-helper response mismatch".to_owned());
        }
        if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
            let msg = parsed
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("git-helper error");
            return Err(msg.to_owned());
        }
        self.last_used = Instant::now();
        Ok(Some(parsed))
    }

    fn shutdown(mut self) {
        drop(self.stdin);
        drop(self.stdout);
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

struct HelperState {
    probed: bool,
    binary: Option<PathBuf>,
    daemon: Option<HelperDaemon>,
    stopped: bool,
    reaper_active: bool,
}

impl HelperState {
    fn new() -> Self {
        Self {
            probed: false,
            binary: None,
            daemon: None,
            stopped: false,
            reaper_active: false,
        }
    }

    fn resolve_binary(&mut self, base_dir: &Path) -> Option<PathBuf> {
        if !self.probed {
            self.probed = true;
            self.binary = discover_git_helper_binary(base_dir);
        }
        self.binary.clone()
    }

    fn take_idle_or_exited_daemon(&mut self, max_idle: Duration) -> Option<HelperDaemon> {
        let should_reap = match self.daemon.as_mut() {
            Some(daemon) => {
                daemon.last_used.elapsed() >= max_idle
                    || matches!(daemon.child.try_wait(), Ok(Some(_)))
            }
            None => false,
        };
        if should_reap {
            self.daemon.take()
        } else {
            None
        }
    }
}

struct HelperManager {
    state: Mutex<HelperState>,
    wakeup: Condvar,
    reaper_handle: Mutex<Option<JoinHandle<()>>>,
    idle_timeout: Duration,
}

impl HelperManager {
    fn new() -> Arc<Self> {
        Self::with_idle_timeout(HELPER_IDLE_TIMEOUT)
    }

    fn with_idle_timeout(idle_timeout: Duration) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(HelperState::new()),
            wakeup: Condvar::new(),
            reaper_handle: Mutex::new(None),
            idle_timeout,
        })
    }

    fn ensure_reaper_started(self: &Arc<Self>) {
        // Lock `reaper_handle` before `state` to match `shutdown()` and prevent ABBA deadlock.
        let mut handle_guard = self.reaper_handle.lock().unwrap_or_else(|p| p.into_inner());
        if handle_guard.as_ref().is_some_and(JoinHandle::is_finished)
            && let Some(finished) = handle_guard.take()
        {
            let _ = finished.join();
        }
        let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if st.stopped || st.reaper_active || st.daemon.is_none() {
            return;
        }
        if let Some(prev) = handle_guard.take() {
            drop(st);
            let _ = prev.join();
            st = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if st.stopped || st.reaper_active || st.daemon.is_none() {
                return;
            }
        }
        st.reaper_active = true;
        let me = Arc::clone(self);
        match thread::Builder::new()
            .name("poracode-git-helper-reaper".to_owned())
            .stack_size(512 * 1024)
            .spawn(move || me.reaper_loop())
        {
            Ok(join) => {
                *handle_guard = Some(join);
            }
            Err(_) => {
                st.reaper_active = false;
            }
        }
    }

    fn reaper_loop(self: Arc<Self>) {
        loop {
            let expired = {
                let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
                loop {
                    if st.stopped {
                        st.reaper_active = false;
                        return;
                    }
                    if let Some(daemon) = st.take_idle_or_exited_daemon(self.idle_timeout) {
                        break Some(daemon);
                    }
                    let Some(daemon) = st.daemon.as_ref() else {
                        st.reaper_active = false;
                        return;
                    };
                    let remaining = self
                        .idle_timeout
                        .saturating_sub(daemon.last_used.elapsed())
                        .max(Duration::from_millis(1));
                    let (guard, _) = self
                        .wakeup
                        .wait_timeout(st, remaining)
                        .unwrap_or_else(|p| p.into_inner());
                    st = guard;
                }
            };
            if let Some(daemon) = expired {
                daemon.shutdown();
            }
        }
    }

    fn query(self: &Arc<Self>, base_dir: &Path, payload: Value) -> Option<Value> {
        if std::env::var_os("GIT_CONFIG_COUNT").is_some()
            || std::env::var_os("GIT_CONFIG_PARAMETERS").is_some()
            || std::env::var_os("GIT_INDEX_FILE").is_some()
        {
            return None;
        }
        let (result, stale_daemon, failed_daemon, spawned_new) = {
            let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if st.stopped {
                return None;
            }
            let stale_daemon = st.take_idle_or_exited_daemon(self.idle_timeout);
            let Some(bin) = st.resolve_binary(base_dir) else {
                drop(st);
                if let Some(old) = stale_daemon {
                    old.shutdown();
                }
                return None;
            };
            let spawned_new = if st.daemon.is_none() {
                st.daemon = HelperDaemon::spawn(&bin).ok();
                st.daemon.is_some()
            } else {
                false
            };
            let Some(daemon) = st.daemon.as_mut() else {
                drop(st);
                if let Some(old) = stale_daemon {
                    old.shutdown();
                }
                return None;
            };
            match daemon.request(payload) {
                Ok(resp) => (resp, stale_daemon, None, spawned_new),
                Err(_) => (None, stale_daemon, st.daemon.take(), spawned_new),
            }
        };
        if let Some(old) = stale_daemon {
            old.shutdown();
        }
        if let Some(old) = failed_daemon {
            old.shutdown();
        }
        if spawned_new {
            self.ensure_reaper_started();
        }
        result
    }

    fn shutdown(&self) {
        let (daemon, join) = {
            let mut handle_guard = self.reaper_handle.lock().unwrap_or_else(|p| p.into_inner());
            let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
            st.stopped = true;
            let daemon = st.daemon.take();
            self.wakeup.notify_all();
            drop(st);
            let join = handle_guard.take();
            (daemon, join)
        };
        if let Some(d) = daemon {
            d.shutdown();
        }
        if let Some(join) = join {
            let _ = join.join();
        }
    }
}

// ---------------------------------------------------------------------------
// Git Status & Diff Parsing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct GitRemoteInfo {
    url: String,
    platform: String,
    owner: String,
    repo: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct GitFileChange {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    old_path: Option<String>,
    status: String,
    staged: bool,
    insertions: usize,
    deletions: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitRemoteFetchProblem {
    remote: String,
    message: String,
    failed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitStatusResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
    is_repo: bool,
    branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    head_sha: Option<String>,
    tracking: String,
    has_remote: bool,
    remote_info: Option<GitRemoteInfo>,
    ahead: usize,
    behind: usize,
    staged: Vec<GitFileChange>,
    unstaged: Vec<GitFileChange>,
    total_insertions: usize,
    total_deletions: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    merge_in_progress: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    merge_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    conflict_files: Option<Vec<GitFileChange>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    remote_fetch_problem: Option<GitRemoteFetchProblem>,
}

struct ParsedPorcelainStatus {
    branch: String,
    head_sha: String,
    tracking: String,
    ahead: usize,
    behind: usize,
    staged: Vec<GitFileChange>,
    unstaged: Vec<GitFileChange>,
    conflict_files: Vec<String>,
    merge_in_progress: bool,
}

#[derive(Debug, Clone)]
struct DiffStatEntry {
    path: String,
    insertions: usize,
    deletions: usize,
}

fn unquote_git_path(raw: &str) -> String {
    if raw.len() < 2 || !raw.starts_with('"') || !raw.ends_with('"') {
        return raw.to_owned();
    }
    let body = &raw[1..raw.len() - 1];
    let bytes = body.as_bytes();
    let mut out = Vec::with_capacity(body.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            let mut octal_len = 0usize;
            let mut octal_val: u32 = 0;
            while octal_len < 3 && i + 1 + octal_len < bytes.len() {
                let b = bytes[i + 1 + octal_len];
                if (b'0'..=b'7').contains(&b) {
                    octal_val = octal_val * 8 + u32::from(b - b'0');
                    octal_len += 1;
                } else {
                    break;
                }
            }
            if octal_len > 0 {
                out.push((octal_val & 0xFF) as u8);
                i += 1 + octal_len;
                continue;
            }
            let rest = &body[i + 1..];
            if let Some(ch) = rest.chars().next() {
                match ch {
                    'n' => out.push(b'\n'),
                    'r' => out.push(b'\r'),
                    't' => out.push(b'\t'),
                    '"' => out.push(b'"'),
                    '\\' => out.push(b'\\'),
                    other => {
                        let mut buf = [0u8; 4];
                        out.extend_from_slice(other.encode_utf8(&mut buf).as_bytes());
                    }
                }
                i += 1 + ch.len_utf8();
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_status_porcelain_v2(output: &str) -> ParsedPorcelainStatus {
    let mut branch = String::new();
    let mut head_sha = String::new();
    let mut tracking = String::new();
    let mut ahead = 0usize;
    let mut behind = 0usize;
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut conflict_files = Vec::new();
    let mut merge_in_progress = false;

    for raw_line in output.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("# ") {
            if let Some(oid) = rest.strip_prefix("branch.oid ") {
                let trimmed = oid.trim();
                if trimmed != "(initial)" {
                    head_sha = trimmed.to_owned();
                }
            } else if let Some(head) = rest.strip_prefix("branch.head ") {
                branch = head.trim().to_owned();
            } else if let Some(up) = rest.strip_prefix("branch.upstream ") {
                tracking = up.trim().to_owned();
            } else if let Some(ab) = rest.strip_prefix("branch.ab ") {
                let mut parts = ab.split_whitespace();
                if let (Some(a), Some(b)) = (parts.next(), parts.next()) {
                    ahead = a
                        .strip_prefix('+')
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0);
                    behind = b
                        .strip_prefix('-')
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0);
                }
            }
            continue;
        }

        if line.starts_with("u ") {
            merge_in_progress = true;
            let parts: Vec<&str> = line.split(' ').collect();
            if parts.len() > 10 {
                let path = to_forward_slash(&unquote_git_path(&parts[10..].join(" ")));
                conflict_files.push(path);
            }
            continue;
        }

        if let Some(raw_path) = line.strip_prefix("? ") {
            unstaged.push(GitFileChange {
                path: to_forward_slash(&unquote_git_path(raw_path)),
                old_path: None,
                status: "?".to_owned(),
                staged: false,
                insertions: 0,
                deletions: 0,
            });
            continue;
        }

        let kind = line.as_bytes().first().copied();
        if kind != Some(b'1') && kind != Some(b'2') {
            continue;
        }
        let mut tab_parts = line.splitn(2, '\t');
        let head_part = tab_parts.next().unwrap_or("");
        let old_part = tab_parts.next();
        let fields: Vec<&str> = head_part.split(' ').collect();
        let Some(xy) = fields.get(1) else {
            continue;
        };
        let xy_bytes = xy.as_bytes();
        if xy_bytes.len() < 2 {
            continue;
        }
        let index_status = xy_bytes[0] as char;
        let worktree_status = xy_bytes[1] as char;
        let path_start = if kind == Some(b'2') { 9 } else { 8 };
        if fields.len() <= path_start {
            continue;
        }
        let path = to_forward_slash(&unquote_git_path(&fields[path_start..].join(" ")));
        let old_path = if kind == Some(b'2') {
            old_part.map(|p| to_forward_slash(&unquote_git_path(p)))
        } else {
            None
        };

        if index_status != '.' {
            staged.push(GitFileChange {
                path: path.clone(),
                old_path: old_path.clone(),
                status: index_status.to_string(),
                staged: true,
                insertions: 0,
                deletions: 0,
            });
        }
        if worktree_status != '.' {
            unstaged.push(GitFileChange {
                path,
                old_path,
                status: worktree_status.to_string(),
                staged: false,
                insertions: 0,
                deletions: 0,
            });
        }
    }

    ParsedPorcelainStatus {
        branch,
        head_sha,
        tracking,
        ahead,
        behind,
        staged,
        unstaged,
        conflict_files,
        merge_in_progress,
    }
}

fn resolve_numstat_rename_path(raw_path: &str) -> String {
    if let Some(arrow) = raw_path.find(" => ")
        && !raw_path.contains('{')
    {
        return unquote_git_path(&raw_path[arrow + 4..]);
    }
    let decoded = unquote_git_path(raw_path);
    if let Some(brace_start) = decoded.find('{')
        && let Some(rel_end) = decoded[brace_start..].find('}')
        && let Some(rel_arrow) = decoded[brace_start..brace_start + rel_end].find(" => ")
    {
        let brace_end = brace_start + rel_end;
        let arrow = brace_start + rel_arrow;
        let prefix = &decoded[..brace_start];
        let suffix = &decoded[brace_end + 1..];
        let new_inner = &decoded[arrow + 4..brace_end];
        let combined = format!("{prefix}{new_inner}{suffix}");
        let mut collapsed = String::with_capacity(combined.len());
        let mut prev_slash = false;
        for ch in combined.chars() {
            if ch == '/' {
                if !prev_slash {
                    collapsed.push('/');
                }
                prev_slash = true;
            } else {
                collapsed.push(ch);
                prev_slash = false;
            }
        }
        return collapsed;
    }
    decoded
}

fn parse_diff_numstat(output: &str) -> Vec<DiffStatEntry> {
    let mut entries = Vec::new();
    for raw_line in output.trim().lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let mut parts = line.splitn(3, '\t');
        let (Some(ins_raw), Some(del_raw), Some(raw_path)) =
            (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if raw_path.is_empty() {
            continue;
        }
        entries.push(DiffStatEntry {
            path: to_forward_slash(&resolve_numstat_rename_path(raw_path)),
            insertions: ins_raw.parse::<usize>().unwrap_or(0),
            deletions: del_raw.parse::<usize>().unwrap_or(0),
        });
    }
    entries
}

fn apply_numstat_to_side(files: Vec<GitFileChange>, numstat: Option<&str>) -> Vec<GitFileChange> {
    let Some(raw) = numstat else {
        return files;
    };
    let stats: HashMap<String, DiffStatEntry> = parse_diff_numstat(raw)
        .into_iter()
        .map(|e| (e.path.clone(), e))
        .collect();
    let mut out = Vec::with_capacity(files.len());
    for mut file in files {
        if file.status == "?" {
            out.push(file);
            continue;
        }
        if let Some(stat) = stats.get(&file.path) {
            file.insertions = stat.insertions;
            file.deletions = stat.deletions;
            out.push(file);
        }
    }
    out
}

fn apply_numstat_counts(
    parsed: &mut ParsedPorcelainStatus,
    staged_numstat: Option<&str>,
    unstaged_numstat: Option<&str>,
) {
    let staged = std::mem::take(&mut parsed.staged);
    let unstaged = std::mem::take(&mut parsed.unstaged);
    parsed.staged = apply_numstat_to_side(staged, staged_numstat);
    parsed.unstaged = apply_numstat_to_side(unstaged, unstaged_numstat);
}

fn sum_change_totals(parsed: &ParsedPorcelainStatus) -> (usize, usize) {
    let ins = parsed
        .staged
        .iter()
        .chain(parsed.unstaged.iter())
        .map(|f| f.insertions)
        .sum();
    let del = parsed
        .staged
        .iter()
        .chain(parsed.unstaged.iter())
        .map(|f| f.deletions)
        .sum();
    (ins, del)
}

fn expand_untracked_entries(parsed: &mut ParsedPorcelainStatus, ls_files_output: &str) {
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

fn count_untracked_file_insertions(path: &Path, max_bytes: usize) -> usize {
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

fn collect_worktree_status_batch(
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

fn non_repo_status() -> GitStatusResult {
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

fn non_repo_summary_status() -> GitStatusResult {
    let mut res = non_repo_status();
    res.detail = Some("summary".to_owned());
    res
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

fn percent_decode_segment(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            )
        {
            out.push(((hi << 4) | lo) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_scp_remote(value: &str) -> Option<(&str, &str)> {
    let without_user = match value.find('@') {
        Some(at) => {
            let before_colon = value.find(':')?;
            if at < before_colon && !value[..at].contains('/') {
                &value[at + 1..]
            } else {
                value
            }
        }
        None => value,
    };
    let colon = without_user.find(':')?;
    let host = &without_user[..colon];
    let path = &without_user[colon + 1..];
    if host.is_empty() || host.contains('/') || path.is_empty() {
        return None;
    }
    Some((host, path))
}

fn parse_forge_remote(value: &str) -> Option<ForgeRemote> {
    let trimmed = value.trim();
    let candidate = if trimmed.contains("://") {
        trimmed.to_owned()
    } else if let Some((host, path)) = parse_scp_remote(trimmed) {
        format!("ssh://{host}/{path}")
    } else {
        return None;
    };
    let url = url::Url::parse(&candidate).ok()?;
    if !matches!(url.scheme(), "https" | "http" | "ssh") {
        return None;
    }
    let hostname = url.host_str()?;
    let raw_path = url.path().trim_matches('/');
    let stripped_git = raw_path.strip_suffix(".git").unwrap_or(raw_path);
    let parts: Vec<String> = stripped_git
        .split('/')
        .map(percent_decode_segment)
        .collect();
    if parts
        .iter()
        .any(|p| p.is_empty() || p == "." || p == ".." || p.contains(['\\', '\0', '\r', '\n', '/']))
    {
        return None;
    }
    if hostname == "ssh.dev.azure.com" && parts.len() == 4 && parts[0] == "v3" {
        return Some(ForgeRemote {
            host: format!("https://dev.azure.com/{}", parts[1]),
            path: format!("{}/{}", parts[2], parts[3]),
        });
    }
    if hostname == "dev.azure.com" && parts.len() == 4 && parts[2] == "_git" {
        return Some(ForgeRemote {
            host: format!("https://dev.azure.com/{}", parts[0]),
            path: format!("{}/{}", parts[1], parts[3]),
        });
    }
    if hostname.ends_with(".visualstudio.com")
        && let Some(idx) = parts.iter().position(|p| p == "_git")
        && idx >= 1
        && idx + 1 < parts.len()
    {
        let host_with_port = match url.port() {
            Some(p) => format!("{hostname}:{p}"),
            None => hostname.to_owned(),
        };
        return Some(ForgeRemote {
            host: format!("https://{host_with_port}"),
            path: format!("{}/{}", parts[idx - 1], parts[idx + 1]),
        });
    }
    if parts.len() < 2 {
        return None;
    }
    let host_part = if url.scheme() == "ssh" {
        hostname.to_owned()
    } else {
        match url.port() {
            Some(p) => format!("{hostname}:{p}"),
            None => hostname.to_owned(),
        }
    };
    Some(ForgeRemote {
        host: format!("https://{host_part}"),
        path: parts.join("/"),
    })
}

fn detect_platform(hostname: &str) -> &'static str {
    let lower = hostname.to_lowercase();
    if lower == "github.com" || lower.contains("github") {
        "github"
    } else if lower == "gitlab.com" || lower.contains("gitlab") {
        "gitlab"
    } else if lower == "bitbucket.org" || lower.contains("bitbucket") {
        "bitbucket"
    } else {
        "unknown"
    }
}

fn parse_remote_url(raw_url: &str) -> Option<GitRemoteInfo> {
    let parsed = parse_forge_remote(raw_url)?;
    let mut segments: Vec<&str> = parsed.path.split('/').collect();
    let repo = segments.pop()?.to_owned();
    let owner = segments.join("/");
    let hostname = url::Url::parse(&parsed.host)
        .ok()
        .and_then(|u| u.host_str().map(str::to_owned))
        .unwrap_or_default();
    Some(GitRemoteInfo {
        url: raw_url.to_owned(),
        platform: detect_platform(&hostname).to_owned(),
        owner,
        repo,
    })
}

fn parse_remote_info(remote_output: &str) -> (bool, Option<GitRemoteInfo>) {
    let lines: Vec<&str> = remote_output
        .trim()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .collect();
    let has_remote = !lines.is_empty();
    let mut remote_info = None;
    if has_remote {
        let origin_line = lines
            .iter()
            .find(|l| l.starts_with("origin\t") && l.contains("(fetch)"))
            .or_else(|| lines.iter().find(|l| l.contains("(fetch)")));
        if let Some(line) = origin_line
            && let Some(tab) = line.find('\t')
        {
            let rest = &line[tab + 1..];
            if let Some(url_token) = rest.split_whitespace().next() {
                remote_info = parse_remote_url(url_token);
            }
        }
    }
    (has_remote, remote_info)
}

fn strip_commit_message_comments(raw: &str) -> String {
    raw.lines()
        .filter(|line| !line.trim_start().starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned()
}

fn is_non_repo_error(location: &ProjectLocation, err: &GitCommandError) -> bool {
    if is_git_admission_error(&err.message) {
        return false;
    }
    let combined = format!("{}\n{}", err.stderr, err.message);
    let lower = combined.to_lowercase();
    if lower.contains("not a git repository") || lower.contains("must be run in a work tree") {
        return true;
    }
    if err.stderr.trim().is_empty() && err.code == Some(128) {
        return true;
    }
    if !location.is_wsl() && !Path::new(&location.fs_path()).exists() {
        return true;
    }
    false
}

fn redact_fetch_problem_message(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(1000));
    for token in raw.split_whitespace() {
        if !cleaned.is_empty() {
            cleaned.push(' ');
        }
        if let Ok(mut parsed) = url::Url::parse(token)
            && !parsed.username().is_empty()
        {
            let _ = parsed.set_username("redacted");
            let _ = parsed.set_password(None);
            cleaned.push_str(parsed.as_str());
            continue;
        }
        cleaned.push_str(token);
    }
    if cleaned.len() > 1000 {
        cleaned.truncate(1000);
    }
    cleaned
}

fn now_iso_utc() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs();
    let millis = dur.subsec_millis();
    format_unix_iso(secs, millis)
}

fn format_unix_iso(secs: u64, millis: u32) -> String {
    // Civil date conversion from Unix days (Howard Hinnant's algorithm).
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn split_combined_diff(raw: &str) -> Map<String, Value> {
    let mut map = Map::new();
    if raw.trim().is_empty() {
        return map;
    }
    let mut chunks: Vec<&str> = Vec::new();
    let mut start = 0usize;
    let bytes = raw.as_bytes();
    let mut idx = 0usize;
    while idx < bytes.len() {
        let at_line_start = idx == 0 || bytes[idx - 1] == b'\n';
        if at_line_start && raw[idx..].starts_with("diff --git ") {
            if idx > start {
                chunks.push(&raw[start..idx]);
            }
            start = idx;
        }
        idx += 1;
    }
    if start < raw.len() {
        chunks.push(&raw[start..]);
    }
    for chunk in chunks {
        if chunk.trim().is_empty() {
            continue;
        }
        if let Some(first_line) = chunk.lines().next()
            && let Some(path) = extract_b_path_from_diff_header(first_line)
        {
            map.insert(to_forward_slash(&path), Value::String(chunk.to_owned()));
        }
    }
    map
}

fn extract_b_path_from_diff_header(line: &str) -> Option<String> {
    let rest = line.strip_prefix("diff --git ")?;
    if rest.starts_with('"') {
        let mut escaped = false;
        let mut end_first = None;
        for (idx, ch) in rest.char_indices().skip(1) {
            if escaped {
                escaped = false;
                continue;
            }
            if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                end_first = Some(idx);
                break;
            }
        }
        let end = end_first?;
        let after = rest[end + 1..].trim_start();
        let unquoted = unquote_git_path(after);
        return Some(unquoted.strip_prefix("b/").unwrap_or(&unquoted).to_owned());
    }
    if let Some(pos) = rest.rfind(" b/") {
        return Some(rest[pos + 3..].to_owned());
    }
    None
}

// ---------------------------------------------------------------------------
// Core Git Status, Diff, Stage, Commit, Branches, Remotes, Sync & Merge
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitBranchInfo {
    name: String,
    current: bool,
    commit: String,
    is_remote: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    remote: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitBranchListResult {
    current: String,
    branches: Vec<GitBranchInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitWorktreeInfo {
    path: String,
    branch: String,
    commit: String,
    is_main: bool,
}

fn parse_branch_list_output(output: &str) -> GitBranchListResult {
    let mut current = String::new();
    let mut origin_default: Option<String> = None;
    let mut other_default: Option<String> = None;
    let mut has_origin = false;
    let mut branches = Vec::new();

    for raw_line in output.trim().lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\t').collect();
        let ref_name = parts.first().copied().unwrap_or("");
        let commit = parts.get(1).copied().unwrap_or("").to_owned();
        let is_current = parts.get(2).copied() == Some("*");
        let symref = parts.get(3).copied().unwrap_or("").trim();

        if ref_name.starts_with("refs/remotes/origin/") {
            has_origin = true;
        }
        if ref_name.ends_with("/HEAD") {
            if let Some(target) = symref.strip_prefix("refs/remotes/")
                && !target.is_empty()
            {
                if ref_name == "refs/remotes/origin/HEAD" {
                    origin_default = Some(target.to_owned());
                } else if other_default.is_none() {
                    other_default = Some(target.to_owned());
                }
            }
            continue;
        }

        let is_remote = ref_name.starts_with("refs/remotes/");
        let mut remote = None;
        let name = if is_remote {
            let trimmed = ref_name.strip_prefix("refs/remotes/").unwrap_or(ref_name);
            if let Some(slash) = trimmed.find('/') {
                remote = Some(trimmed[..slash].to_owned());
                trimmed[slash + 1..].to_owned()
            } else {
                trimmed.to_owned()
            }
        } else {
            ref_name
                .strip_prefix("refs/heads/")
                .unwrap_or(ref_name)
                .to_owned()
        };

        if is_current {
            current = name.clone();
        }
        branches.push(GitBranchInfo {
            name,
            current: is_current,
            commit,
            is_remote,
            remote,
        });
    }

    let default_branch = origin_default.or(if has_origin { None } else { other_default });
    GitBranchListResult {
        current,
        branches,
        default_branch,
    }
}

fn normalize_worktree_listed_path(raw_path: &str, location: &ProjectLocation) -> String {
    match location {
        ProjectLocation::Wsl { .. } => raw_path.to_owned(),
        ProjectLocation::Windows { .. } => raw_path.replace('/', "\\"),
        ProjectLocation::Posix { .. } => lexical_normalize(raw_path),
    }
}

fn parse_worktree_list_output(raw: &str, location: &ProjectLocation) -> Vec<GitWorktreeInfo> {
    let mut worktrees = Vec::new();
    let normalized = raw.replace("\r\n", "\n");
    for block in normalized.split("\n\n") {
        let block = block.trim();
        if block.is_empty() {
            continue;
        }
        let mut path = String::new();
        let mut commit = String::new();
        let mut branch = String::new();
        for line in block.lines() {
            if let Some(p) = line.strip_prefix("worktree ") {
                path = normalize_worktree_listed_path(p, location);
            } else if let Some(h) = line.strip_prefix("HEAD ") {
                commit = h.to_owned();
            } else if let Some(b) = line.strip_prefix("branch ") {
                branch = b.strip_prefix("refs/heads/").unwrap_or(b).to_owned();
            }
        }
        if !path.is_empty() {
            let is_main = worktrees.is_empty();
            worktrees.push(GitWorktreeInfo {
                path,
                branch,
                commit,
                is_main,
            });
        }
    }
    worktrees
}

fn extract_conflict_files(detail: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in detail.lines() {
        if !line.contains("CONFLICT") {
            continue;
        }
        if let Some(colon) = line.find(':') {
            let after = line[colon + 1..].trim();
            let path = after
                .strip_prefix("Merge conflict in ")
                .unwrap_or(after)
                .trim();
            if !path.is_empty() {
                out.push(path.to_owned());
            }
        }
    }
    out
}

fn extract_commit_hash_from_output(output: &str) -> String {
    for line in output.lines() {
        if let Some(open) = line.find('[')
            && let Some(rel_close) = line[open + 1..].find(']')
        {
            let inner = &line[open + 1..open + 1 + rel_close];
            if let Some(last_tok) = inner.split_whitespace().last()
                && !last_tok.is_empty()
                && last_tok.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return last_tok.to_owned();
            }
        }
    }
    String::new()
}

fn is_missing_git_identity_error(err: &str) -> bool {
    let lower = err.to_lowercase();
    lower.contains("identity unknown")
        || lower.contains("unable to auto-detect email")
        || lower.contains("empty ident name")
        || lower.contains("no name was given")
        || lower.contains("no email was given")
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

    fn attach_fetch_problem(&self, location: &ProjectLocation, status: &mut GitStatusResult) {
        let map = self
            .fetch_problems
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(problem) = map.get(&location.identity()) {
            status.remote_fetch_problem = Some(problem.clone());
        }
    }

    fn record_fetch_problem(&self, location: &ProjectLocation, remote: &str, err: &str) {
        let mut map = self
            .fetch_problems
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let key = location.identity();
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

    fn clear_fetch_problem(&self, location: &ProjectLocation) {
        let mut map = self
            .fetch_problems
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        map.remove(&location.identity());
    }

    fn get_status_internal(
        &self,
        location: &ProjectLocation,
        detail: &str,
    ) -> Result<GitStatusResult, String> {
        // Try native helper for single local checkout if available
        if !location.is_wsl() {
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
        self.get_status_without_helper(location, detail)
    }

    fn decode_helper_status(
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
        obj.remove("hasSshOverrides");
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

    fn get_status_without_helper(
        &self,
        location: &ProjectLocation,
        detail: &str,
    ) -> Result<GitStatusResult, String> {
        if detail == "summary" {
            let status_opts = GitExecOptions {
                timeout: GIT_STATUS_TIMEOUT,
                ..GitExecOptions::default()
            };
            let status_out = match exec_git_detailed(
                location,
                &["status", "--porcelain=v2", "-b"],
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

        let status_out =
            exec_git_opts(location, &["status", "--porcelain=v2", "-b"], &status_opts)?;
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
        let unstaged_numstat = match exec_git_opts(location, &["diff", "--numstat"], &status_opts) {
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
            let root_fs = location.fs_path();
            for entry in &mut parsed.unstaged {
                if entry.status == "?" {
                    entry.insertions =
                        self.read_untracked_insertions(location, &root_fs, &entry.path);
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

    fn read_untracked_insertions(
        &self,
        location: &ProjectLocation,
        root_fs: &str,
        rel_path: &str,
    ) -> usize {
        let Ok(full) = resolve_contained_existing_path(Path::new(root_fs), rel_path) else {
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

    fn read_merge_message(&self, location: &ProjectLocation) -> Option<String> {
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
        let meta = fs::metadata(trimmed_path).ok()?;
        if meta.len() > MAX_MERGE_MESSAGE_BYTES as u64 {
            return None;
        }
        let raw = fs::read_to_string(trimmed_path).ok()?;
        let cleaned = strip_commit_message_comments(&raw);
        (!cleaned.is_empty()).then_some(cleaned)
    }

    fn get_diff_internal(
        &self,
        location: &ProjectLocation,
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
                let root = location.fs_path();
                if resolve_contained_existing_path(Path::new(&root), fp).is_ok() {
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

    fn handle_get_git_status(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let detail = payload
            .get("detail")
            .and_then(Value::as_str)
            .unwrap_or("full");
        let status = self.get_status_internal(&location, detail)?;
        serde_json::to_value(status).map_err(|e| e.to_string())
    }

    fn handle_get_git_diff(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let file_path = payload.get("filePath").and_then(Value::as_str);
        let staged = payload
            .get("staged")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let diff = self.get_diff_internal(&location, file_path, staged, None)?;
        Ok(json!({ "diff": diff }))
    }

    fn handle_get_git_diff_batch(&self, payload: &Value) -> Result<Value, String> {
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
            let raw = exec_git_opts(&location, &["diff"], &opts).unwrap_or_default();
            split_combined_diff(&raw)
        };
        for file_path in untracked_paths {
            if let Ok(diff) = self.get_diff_internal(&location, Some(&file_path), false, None)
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

    fn handle_get_git_file_content(&self, payload: &Value) -> Result<Value, String> {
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
        let root = location.fs_path();
        let new_content = resolve_contained_existing_path(Path::new(&root), &file_path)
            .ok()
            .and_then(|p| fs::read_to_string(p).ok())
            .unwrap_or_default();
        Ok(json!({ "oldContent": old_content, "newContent": new_content }))
    }

    fn handle_git_stage(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let file_path = required_str(payload, "filePath")?;
        exec_git(&location, &["add", "--", &format!(":(literal){file_path}")])?;
        Ok(Value::Null)
    }

    fn handle_git_stage_paths(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_git_unstage(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let file_path = required_str(payload, "filePath")?;
        exec_git(
            &location,
            &["reset", "HEAD", "--", &format!(":(literal){file_path}")],
        )?;
        Ok(Value::Null)
    }

    fn handle_git_revert(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_git_stage_all(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        exec_git(&location, &["add", "."])?;
        Ok(Value::Null)
    }

    fn handle_git_unstage_all(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        exec_git(&location, &["reset", "HEAD"])?;
        Ok(Value::Null)
    }

    fn handle_git_revert_all(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        exec_git(&location, &["checkout", "--", "."])?;
        exec_git(&location, &["clean", "-fd"])?;
        Ok(Value::Null)
    }

    fn handle_git_commit(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_git_init(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        exec_git(&location, &["init"])?;
        Ok(Value::Null)
    }

    fn handle_git_add_remote(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_git_get_range_diff(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_git_get_log(&self, payload: &Value) -> Result<Value, String> {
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

    fn list_branches_internal(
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

    fn handle_git_list_branches(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let include_remote = payload
            .get("includeRemote")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let result = self.list_branches_internal(&location, include_remote)?;
        serde_json::to_value(result).map_err(|e| e.to_string())
    }

    fn fetch_internal(
        &self,
        location: &ProjectLocation,
        remote: &str,
        prune: bool,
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
            ..GitExecOptions::default()
        };
        if let Err(err) = exec_git_opts(location, &args, &opts) {
            self.record_fetch_problem(location, remote, &err);
            return Err(err);
        }
        self.clear_fetch_problem(location);
        Ok(())
    }

    fn handle_git_fetch(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let remote = payload
            .get("remote")
            .and_then(Value::as_str)
            .unwrap_or("origin");
        let prune = payload
            .get("prune")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.fetch_internal(&location, remote, prune)?;
        Ok(Value::Null)
    }

    fn handle_git_reconcile_tracking_ref(&self, payload: &Value) -> Result<Value, String> {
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

    fn upstream_matches(&self, location: &ProjectLocation, branch: &str, remote: &str) -> bool {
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

    fn read_ref(&self, location: &ProjectLocation, rev: &str) -> Option<String> {
        let out =
            exec_git_accepted(location, &["rev-parse", "--verify", "--quiet", rev], &[1]).ok()?;
        let trimmed = out.trim().to_lowercase();
        (!trimmed.is_empty()).then_some(trimmed)
    }

    fn reconcile_fast_forward(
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

    fn handle_git_delete_branch(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_git_switch_branch(&self, payload: &Value) -> Result<Value, String> {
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

    fn pull_internal(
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

    fn push_internal(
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

    fn handle_git_pull(&self, payload: &Value, rebase: bool) -> Result<Value, String> {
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

    fn handle_git_push(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_git_sync(&self, payload: &Value, rebase: bool) -> Result<Value, String> {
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

    fn reapply_pull_stash(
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

    fn handle_git_merge_to_source(&self, payload: &Value) -> Result<Value, String> {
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
        let temp_path =
            compute_default_worktree_path(&self.base_dir, &repo_location, &temp_name, None, false);
        if let Some(parent) = Path::new(&temp_path).parent() {
            let _ = fs::create_dir_all(parent);
        }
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

    fn merge_branch_into_source_location(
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

    fn find_worktree_for_branch(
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

    fn ensure_worktree_clean_for_merge(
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

    fn validate_expected_worktree_commit(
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

    fn handle_git_pull_from_source(&self, payload: &Value) -> Result<Value, String> {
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

        Ok(self.pull_from_source_clean(&worktree_location, source_branch))
    }

    fn pull_from_source_clean(&self, location: &ProjectLocation, source_branch: &str) -> Value {
        let _ = self.fetch_internal(location, "origin", true);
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

    fn handle_git_abort_merge(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_git_finish_merge(&self, payload: &Value) -> Result<Value, String> {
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

enum StashReapplyOutcome {
    Reapplied,
    Conflict(Vec<String>),
    Missing,
    Failed,
}

fn same_repository_identity(host_a: &str, repo_a: &str, host_b: &str, repo_b: &str) -> bool {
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

// ---------------------------------------------------------------------------
// Service Struct, Constructor, Dispatch & Shutdown
// ---------------------------------------------------------------------------

#[cfg(windows)]
const PENDING_WORKTREE_REMOVALS: &str = "pending-worktree-removals.v1";

type BeforeWorktreeRemove = dyn Fn(&str) -> Result<(), String> + Send + Sync;

mod live;

pub struct GitWorkspaceService {
    live: OnceLock<Arc<live::LiveGit>>,
    watches: Mutex<live::Watches>,
    base_dir: PathBuf,
    before_worktree_remove: Box<BeforeWorktreeRemove>,
    #[cfg(windows)]
    removal_worker: Mutex<Option<mpsc::Sender<()>>>,
    helper: Arc<HelperManager>,
    config_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    repo_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    fetch_problems: Mutex<HashMap<String, GitRemoteFetchProblem>>,
    untracked_stats_cache: Mutex<HashMap<String, (String, usize)>>,
    watcher: Arc<WatcherCoordinator>,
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
            before_worktree_remove: Box::new(before_worktree_remove),
            #[cfg(windows)]
            removal_worker: Mutex::new(None),
            live: OnceLock::new(),
            watches: Mutex::default(),
            helper: HelperManager::new(),
            config_locks: Mutex::new(HashMap::new()),
            repo_locks: Mutex::new(HashMap::new()),
            fetch_problems: Mutex::new(HashMap::new()),
            untracked_stats_cache: Mutex::new(HashMap::new()),
            watcher: WatcherCoordinator::new(events),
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

    pub fn clean_shutdown(&self) {
        if self.shutdown.swap(true, Ordering::AcqRel) {
            return;
        }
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
            "gitReconcileTrackingRef" => self.handle_git_reconcile_tracking_ref(payload),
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
            "gitProjectSnapshot" => self.handle_git_project_snapshot(payload),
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
            "cloneRepo" => self.handle_clone_repo(payload),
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
                "Worktree owner mismatch for branch '{branch}': expected '{expected_owner_token}', found '{}'.",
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExperimentWorktreeCandidate {
    thread_id: String,
    branch: String,
    owner_token: String,
    worktree_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateExperimentWorktreesPayload {
    project_location: ProjectLocation,
    source_branch: String,
    base_commit: String,
    candidates: Vec<ExperimentWorktreeCandidate>,
    worktree_root: Option<String>,
    worktree_omit_repo_dir: Option<bool>,
    copy_ignored_patterns: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoveExperimentWorktreesPayload {
    project_location: ProjectLocation,
    candidates: Vec<ExperimentWorktreeCandidate>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaptureExperimentSnapshotPayload {
    #[allow(dead_code)]
    experiment_id: String,
    project_location: ProjectLocation,
    base_commit: String,
    candidates: Vec<ExperimentWorktreeCandidate>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExperimentWorktreeBatchItemResult {
    thread_id: String,
    branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExperimentSnapshotCandidateResult {
    thread_id: String,
    head_commit: String,
    files: usize,
    insertions: usize,
    deletions: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    omitted_files: Option<usize>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ThreadTransferGitState {
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    head: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    worktree_commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    index_commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_branch: Option<String>,
    basis: Vec<String>,
    changed_files: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadTransferExportGitPayload {
    project_location: ProjectLocation,
    transfer_id: String,
    haves: Vec<String>,
    bundle_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadTransferImportGitPayload {
    project_location: ProjectLocation,
    transfer_id: String,
    bundle_path: Option<String>,
    git: ThreadTransferGitState,
    worktree_root: Option<String>,
    worktree_omit_repo_dir: Option<bool>,
}

const NON_CODE_ASSET_EXTENSIONS: &[&str] = &[
    "7z", "avi", "avif", "bmp", "eot", "flac", "gif", "gz", "heic", "ico", "jpeg", "jpg", "m4a",
    "mkv", "mov", "mp3", "mp4", "ogg", "otf", "pdf", "png", "psd", "rar", "sketch", "svg", "tar",
    "tgz", "tif", "tiff", "ttf", "wav", "webm", "webp", "woff", "woff2", "zip",
];

fn is_non_code_asset(path: &str) -> bool {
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
enum OmissionReason {
    Asset,
    Count,
    Size,
}

fn format_omitted_file_list(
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

fn count_unified_diff_stats(diff: &str) -> (usize, usize, usize) {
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

fn thread_transfer_repo_identity(url: &str) -> Option<String> {
    let parsed = parse_forge_remote(url.trim())?;
    let host = parsed
        .host
        .strip_prefix("https://")
        .or_else(|| parsed.host.strip_prefix("http://"))
        .unwrap_or(&parsed.host);
    Some(format!("{host}/{}", parsed.path).to_lowercase())
}

fn count_porcelain_v1_z_entries(output: &str) -> usize {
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

pub(super) fn worktree_contains(root: &str, cwd: &str) -> bool {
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

fn is_path_under_root(path: &str, root: &str) -> bool {
    if path == root {
        return true;
    }
    let Some(rest) = path.strip_prefix(root) else {
        return false;
    };
    rest.starts_with('/') || rest.starts_with('\\')
}

fn canonicalize_preserving_tail(raw: &Path) -> PathBuf {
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

fn comparable_worktree_path(location: &ProjectLocation, path: &str) -> String {
    if location.is_wsl() {
        return path.to_owned();
    }
    let resolved = canonicalize_preserving_tail(Path::new(path));
    normalize_worktree_path(location, &resolved.to_string_lossy())
}

fn ensure_worktree_parent_exists(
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
                    "wsl.exe",
                    &[
                        "-d".to_owned(),
                        distro.clone(),
                        "--exec".to_owned(),
                        "mkdir".to_owned(),
                        "-p".to_owned(),
                        parent_str,
                    ],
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

fn copy_dir_recursive_no_overwrite(src: &Path, dst: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(src)
        .map_err(|err| format!("Failed to inspect {}: {err}", src.display()))?;
    if meta.file_type().is_symlink() {
        return Ok(());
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

impl GitWorkspaceService {
    fn list_worktrees_internal(
        &self,
        location: &ProjectLocation,
    ) -> Result<Vec<GitWorktreeInfo>, String> {
        let raw = exec_git(location, &["worktree", "list", "--porcelain"])?;
        Ok(parse_worktree_list_output(&raw, location))
    }

    fn handle_git_list_worktrees(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let worktrees = self.list_worktrees_internal(&location)?;
        Ok(json!({ "worktrees": worktrees }))
    }

    fn ref_resolves(&self, location: &ProjectLocation, rev: &str) -> bool {
        exec_git(location, &["rev-parse", "--verify", "--quiet", rev]).is_ok()
    }

    fn resolve_start_point_ref(&self, location: &ProjectLocation, start_point: &str) -> String {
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

    fn validate_frozen_source_branch(
        &self,
        location: &ProjectLocation,
        source_branch: &str,
        start_point: Option<&str>,
    ) -> Result<String, String> {
        let Some(sp) = start_point.filter(|s| is_full_commit_oid(s)) else {
            return Err(
                "A frozen source branch requires a full commit hash start point.".to_owned(),
            );
        };
        if !self.branch_exists(location, source_branch)? {
            return Err(format!(
                "Frozen source branch '{source_branch}' is not a local branch."
            ));
        }
        let source_ref = format!("refs/heads/{source_branch}^{{commit}}");
        let start_ref = format!("{sp}^{{commit}}");
        let source_commit = exec_git(location, &["rev-parse", "--verify", &source_ref])?;
        let start_commit = exec_git(location, &["rev-parse", "--verify", &start_ref])?;
        if source_commit.trim() != start_commit.trim() {
            return Err(format!("Source branch '{source_branch}' moved from {sp}."));
        }
        Ok(source_branch.to_owned())
    }

    fn write_worktree_source_branch_strict(
        &self,
        location: &ProjectLocation,
        branch: &str,
        source_branch: &str,
    ) -> Result<(), String> {
        let key = format!("branch.{branch}.poracodeSource");
        self.write_worktree_config(location, &["config", &key, source_branch], &[])
    }

    fn write_worktree_owner_strict(
        &self,
        location: &ProjectLocation,
        branch: &str,
        owner_token: &str,
    ) -> Result<(), String> {
        let key = format!("branch.{branch}.poracodeOwner");
        self.write_worktree_config(location, &["config", &key, owner_token], &[])
    }

    fn prepare_owned_branch(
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
                    "{err}; rollback of branch '{branch}' also failed: {rollback_err}"
                ));
            }
            return Err(err);
        }
        Ok(())
    }

    fn copy_ignored_files_into_worktree(
        &self,
        location: &ProjectLocation,
        worktree_path: &str,
        patterns: &[String],
    ) {
        if patterns.is_empty() || location.is_wsl() {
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
        let dest_root = PathBuf::from(worktree_path);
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
            let _ = copy_dir_recursive_no_overwrite(&src, &dst);
        }
    }

    fn handle_git_add_worktree(&self, payload: &Value) -> Result<Value, String> {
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
            return Err("A worktree owner token requires a frozen source branch.".to_owned());
        }

        let resolved_path = match explicit_path {
            Some(p) if !p.is_empty() => p.to_owned(),
            _ => match branch {
                Some(b) if !b.is_empty() => compute_default_worktree_path(
                    &self.base_dir,
                    &location,
                    b,
                    worktree_root,
                    worktree_omit_repo_dir,
                ),
                _ => return Err("A branch name or worktree path is required.".to_owned()),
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

        self.with_repo_lock(&location, || {
            let owned_branch_prepared = owner_token.is_some();
            if let Some(token) = owner_token {
                let (Some(b), true, Some(sp), Some(sb)) = (
                    branch,
                    create_branch,
                    resolved_start_point.as_deref(),
                    validated_source_branch.as_deref(),
                ) else {
                    return Err(
                        "A worktree owner token requires a frozen source branch.".to_owned()
                    );
                };
                self.prepare_owned_branch(&location, b, sp, sb, token)?;
            }

            let carry_changes = transfer_uncommitted && self.has_local_changes(&location)?;
            let stash_sha = if carry_changes {
                let verb = if keep_changes_in_source {
                    "copy"
                } else {
                    "move"
                };
                let target_label = branch.unwrap_or(&resolved_path);
                let msg = format!("Poracode: {verb} changes to {target_label}");
                self.push_transfer_stash(&location, &msg)?
            } else {
                None
            };

            let mut args: Vec<&str> = vec!["worktree", "add"];
            if create_branch
                && let Some(b) = branch
                && !owned_branch_prepared
            {
                args.extend(["--no-track", "-b", b, &resolved_path]);
                if let Some(ref sp) = resolved_start_point {
                    args.push(sp.as_str());
                }
            } else {
                args.push(&resolved_path);
                if let Some(b) = branch {
                    args.push(b);
                }
            }

            let add_opts = GitExecOptions {
                timeout: GIT_WORKTREE_ADD_TIMEOUT,
                ..GitExecOptions::default()
            };
            if let Err(err) = exec_git_opts(&location, &args, &add_opts) {
                if let Some(ref sha) = stash_sha {
                    self.restore_source_stash(&location, sha);
                }
                if owned_branch_prepared
                    && let Some(b) = branch
                    && let Err(rb_err) = self.delete_branch_with_prune_retry(&location, b, true)
                {
                    return Err(format!("{err}; rollback of branch '{b}' failed: {rb_err}"));
                }
                return Err(err);
            }

            let mut changes_transferred: Option<bool> = None;
            if let Some(ref sha) = stash_sha {
                let wt_loc = location.with_worktree_path(&resolved_path);
                let applied = self.apply_stash_into(&wt_loc, sha);
                changes_transferred = Some(applied);
                if keep_changes_in_source {
                    self.restore_source_stash(&location, sha);
                } else if applied {
                    self.drop_stash_by_sha(&location, sha);
                }
            }

            if create_branch
                && let Some(b) = branch
                && !owned_branch_prepared
            {
                let source_branch = validated_source_branch
                    .clone()
                    .or_else(|| resolved_start_point.clone())
                    .or_else(|| self.get_current_branch(&location));
                if let Some(ref sb) = source_branch
                    && sb != b
                {
                    if validated_source_branch.is_some() {
                        if let Err(meta_err) =
                            self.write_worktree_source_branch_strict(&location, b, sb)
                        {
                            let _ = exec_git(
                                &location,
                                &["worktree", "remove", "--force", &resolved_path],
                            );
                            let _ = self.delete_branch_with_prune_retry(&location, b, true);
                            return Err(meta_err);
                        }
                    } else {
                        let _ = self.write_worktree_source_branch_strict(&location, b, sb);
                    }
                }
                let _ =
                    self.write_worktree_config(&location, &["branch", "--unset-upstream", b], &[]);
            }

            if !copy_ignored_patterns.is_empty() {
                self.copy_ignored_files_into_worktree(
                    &location,
                    &resolved_path,
                    &copy_ignored_patterns,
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
    fn wake_removal_worker(&self) -> Result<(), String> {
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
    fn remove_windows_remnants(path: &Path, original: (u64, u64)) -> std::io::Result<bool> {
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
    fn retry_worktree_removals(root: &Path) -> bool {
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
    fn defer_worktree_removal(&self, path: &Path, original: (u64, u64)) -> Result<(), String> {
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
        let tmp = record.with_extension("tmp");
        let bytes = serde_json::to_vec(&(path, original)).map_err(|err| err.to_string())?;
        fs::write(&tmp, bytes)
            .and_then(|()| fs::rename(&tmp, &record))
            .map_err(|err| err.to_string())?;
        self.wake_removal_worker()
    }

    fn remove_worktree_directory(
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

    fn remove_worktree_internal(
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
                            "Expected worktree branch '{exp}', found '{}'.",
                            wt.branch
                        ));
                    }
                    if let Some(token) = expected_owner_token {
                        let Some(exp_branch) = expected_branch else {
                            return Err("An expected worktree owner requires an expected branch."
                                .to_owned());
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

    fn handle_git_remove_worktree(&self, payload: &Value) -> Result<Value, String> {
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
            return Err("An expected worktree owner requires an expected branch.".to_owned());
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
        Ok(Value::Null)
    }

    fn handle_git_prune_worktrees(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let active_paths: Vec<String> = payload
            .get("activeWorktreePaths")
            .and_then(Value::as_array)
            .ok_or_else(|| "activeWorktreePaths is required".to_owned())?
            .iter()
            .filter_map(Value::as_str)
            .map(|p| comparable_worktree_path(&location, p))
            .collect();
        let managed_roots: Vec<String> = payload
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
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| {
                let default_root = resolve_built_in_worktree_root(&self.base_dir);
                let normalized =
                    comparable_worktree_path(&location, &default_root.to_string_lossy());
                vec![normalized.trim_end_matches(['/', '\\']).to_owned()]
            });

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
            let is_active = active_paths.iter().any(|p| p == &norm_wt);
            if is_managed && !is_active {
                self.watcher.unwatch_worktree(&wt.path);
                if let Err(err) = self.with_repo_lock(&location, || {
                    self.remove_worktree_internal(&location, &wt.path, true, false, None, None)
                }) {
                    failures.push(err);
                }
            }
        }
        if !failures.is_empty() {
            return Err(failures.join("\n"));
        }
        Ok(Value::Null)
    }

    fn infer_worktree_source_branch(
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

    fn read_worktree_source_branch(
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

    fn compute_source_branch_counts(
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

    fn handle_git_get_worktree_source_branch(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_git_worktree_source_branch_batch(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_git_get_worktree_owner(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let branch = required_str(payload, "branch")?;
        let owner_token = self.read_worktree_owner(&location, branch)?;
        Ok(json!({ "ownerToken": owner_token }))
    }

    fn handle_git_project_snapshot(&self, payload: &Value) -> Result<Value, String> {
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
        let gh_available = if include_gh {
            Some(self.check_gh_available(&location))
        } else {
            None
        };

        Ok(json!({
            "status": status,
            "branches": branches,
            "worktrees": worktrees,
            "ghAvailable": gh_available,
        }))
    }

    fn check_gh_available(&self, location: &ProjectLocation) -> bool {
        if location.is_wsl() {
            #[cfg(windows)]
            {
                if let ProjectLocation::Wsl {
                    distro, linux_path, ..
                } = location
                {
                    return run_command_bounded(
                        "wsl.exe",
                        &[
                            "-d".to_owned(),
                            distro.clone(),
                            "--cd".to_owned(),
                            linux_path.clone(),
                            "--exec".to_owned(),
                            "gh".to_owned(),
                            "--version".to_owned(),
                        ],
                        Path::new("."),
                        &[],
                        None,
                        GIT_STATUS_TIMEOUT,
                        64 * 1024,
                    )
                    .is_ok_and(|(st, _, _)| st.success());
                }
            }
            return false;
        }
        let cwd = Path::new(location.posix_path());
        let dir = if cwd.is_dir() { cwd } else { Path::new(".") };
        run_command_bounded(
            "gh",
            &["--version".to_owned()],
            dir,
            &[],
            None,
            GIT_STATUS_TIMEOUT,
            64 * 1024,
        )
        .is_ok_and(|(st, _, _)| st.success())
    }

    fn handle_git_worktree_status_batch(&self, payload: &Value) -> Result<Value, String> {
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
                self.decode_helper_status(&location.with_worktree_path(path), detail, entry)
            },
            |path| self.get_status_without_helper(&location.with_worktree_path(path), detail),
        )?;
        Ok(json!({ "statuses": statuses }))
    }

    fn handle_create_experiment_worktrees(&self, payload: &Value) -> Result<Value, String> {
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
                    &self.base_dir,
                    &location,
                    &cand.branch,
                    root_override,
                    omit_repo_dir,
                );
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
                                    "{err}; rollback of branch '{}' failed: {rb_err}",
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

    fn handle_remove_experiment_worktrees(&self, payload: &Value) -> Result<Value, String> {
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
                            "Expected worktree branch '{}', found '{}'.",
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

    fn get_untracked_file_changes(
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

    fn get_head_commit_oid(&self, location: &ProjectLocation) -> Result<String, String> {
        let commit = exec_git(location, &["rev-parse", "--verify", "HEAD^{commit}"])?;
        let trimmed = commit.trim().to_lowercase();
        if !is_full_commit_oid(&trimmed) {
            return Err("Failed to resolve HEAD commit OID.".to_owned());
        }
        Ok(trimmed)
    }

    fn capture_candidate_diff_once(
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
            return Err("Candidate HEAD does not descend from experiment base commit.".to_owned());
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
                return Err(format!("Failed to read untracked file diff: {}", file.path));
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
            return Err("Candidate repository changed during snapshot capture.".to_owned());
        }
        let omitted = (!omission_reasons.is_empty()).then_some(omission_reasons.len());
        Ok((final_diff, head_commit, omitted))
    }

    fn handle_capture_experiment_snapshot(&self, payload: &Value) -> Result<Value, String> {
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
                    "Expected worktree branch '{}', found '{}'.",
                    cand.branch, wt.branch
                ));
            }
            let wt = at_recorded
                .or_else(|| worktrees.iter().find(|w| w.branch == cand.branch))
                .filter(|w| !w.is_main)
                .ok_or_else(|| "Experiment worktree is unavailable.".to_owned())?;
            self.assert_worktree_owner(&parsed.project_location, &cand.branch, &cand.owner_token)?;

            let wt_loc = parsed.project_location.with_worktree_path(&wt.path);
            let status = self.get_status_internal(&wt_loc, "summary")?;
            if status.branch != cand.branch {
                return Err(format!(
                    "Expected worktree branch '{}', found '{}'.",
                    cand.branch, status.branch
                ));
            }

            let first = self.capture_candidate_diff_once(&wt_loc, &parsed.base_commit)?;
            let second = self.capture_candidate_diff_once(&wt_loc, &parsed.base_commit)?;
            if first != second {
                return Err("Candidate changed while capturing experiment diff.".to_owned());
            }
            let (diff, head_commit, omitted_files) = second;
            let (files, insertions, deletions) = count_unified_diff_stats(&diff);

            hasher.update(cand.thread_id.as_bytes());
            hasher.update(b"\0");
            hasher.update(diff.as_bytes());
            hasher.update(b"\0");
            hasher.update(omitted_files.unwrap_or(0).to_string().as_bytes());
            hasher.update(b"\0");

            results.push(ExperimentSnapshotCandidateResult {
                thread_id: cand.thread_id,
                head_commit,
                files,
                insertions,
                deletions,
                omitted_files,
            });
        }

        let digest = hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        Ok(json!({ "hash": digest, "candidates": results }))
    }

    fn handle_get_experiment_candidate_stats(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let base_ref = required_str(payload, "baseRef")?;
        if !is_full_commit_oid(base_ref) {
            return Err("baseRef must be a full commit OID.".to_owned());
        }
        let head_commit = self.get_head_commit_oid(&location)?;
        if exec_git(
            &location,
            &["merge-base", "--is-ancestor", base_ref, &head_commit],
        )
        .is_err()
        {
            return Err("Candidate HEAD does not descend from experiment base commit.".to_owned());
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
            return Err("Candidate repository changed during stats capture.".to_owned());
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

    fn is_git_repository(&self, location: &ProjectLocation) -> bool {
        exec_git(location, &["rev-parse", "--is-inside-work-tree"])
            .map(|s| s.trim() == "true")
            .unwrap_or(false)
    }

    fn resolve_commit_oid(&self, location: &ProjectLocation, rev: &str) -> Option<String> {
        let spec = format!("{rev}^{{commit}}");
        let out =
            exec_git_accepted(location, &["rev-parse", "--verify", "--quiet", &spec], &[1]).ok()?;
        let trimmed = out.trim().to_lowercase();
        (!trimmed.is_empty()).then_some(trimmed)
    }

    fn symbolic_current_branch(&self, location: &ProjectLocation) -> Option<String> {
        let out = exec_git_accepted(
            location,
            &["symbolic-ref", "--quiet", "--short", "HEAD"],
            &[1],
        )
        .ok()?;
        let trimmed = out.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    }

    fn read_transfer_repo_identities(&self, location: &ProjectLocation) -> Vec<String> {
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

    fn count_transfer_changed_files(&self, location: &ProjectLocation) -> Result<usize, String> {
        let out = exec_git(
            location,
            &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        )?;
        Ok(count_porcelain_v1_z_entries(&out))
    }

    fn commit_tree_with_fallback(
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

    fn delete_refs_under(&self, location: &ProjectLocation, prefix: &str) {
        let pattern = format!("{prefix}/");
        if let Ok(out) = exec_git(location, &["for-each-ref", "--format=%(refname)", &pattern]) {
            for r in out.lines().map(str::trim).filter(|s| !s.is_empty()) {
                let _ = exec_git(location, &["update-ref", "-d", r]);
            }
        }
    }

    fn handle_thread_transfer_inspect_git(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_thread_transfer_repo_probe(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_thread_transfer_git_haves(&self, payload: &Value) -> Result<Value, String> {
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

    fn existing_commits(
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

    fn handle_thread_transfer_export_git(&self, payload: &Value) -> Result<Value, String> {
        let parsed: ThreadTransferExportGitPayload =
            serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
        let location = parsed.project_location;
        if location.is_wsl() {
            return Err("Thread transfer is not supported for WSL locations.".to_owned());
        }
        if !is_valid_transfer_id(&parsed.transfer_id) {
            return Err("Invalid transferId.".to_owned());
        }
        let head = self
            .resolve_commit_oid(&location, "HEAD")
            .ok_or_else(|| "Repository has no commits to transfer.".to_owned())?;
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
                    return Err(format!(
                        "Transfer bundle exceeds {} MB limit.",
                        THREAD_TRANSFER_PACKAGE_MAX_BYTES / 1024 / 1024
                    ));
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

    fn handle_thread_transfer_import_git(&self, payload: &Value) -> Result<Value, String> {
        let parsed: ThreadTransferImportGitPayload =
            serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
        let location = parsed.project_location;
        let git_state = parsed.git;
        if location.is_wsl() {
            return Err("Thread transfer is not supported for WSL locations.".to_owned());
        }
        if !is_valid_transfer_id(&parsed.transfer_id) {
            return Err("Invalid transferId.".to_owned());
        }
        if !self.is_git_repository(&location) {
            return Err("Target location is not a Git repository.".to_owned());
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
                exec_git_opts(
                    &location,
                    &["bundle", "verify", "--quiet", bundle_path],
                    &long_opts,
                )?;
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
                    return Err(format!("Missing required transfer commit {sha}."));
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
                        return Err(format!("Invalid branch name '{b}'."));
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
                            let next = found.ok_or_else(|| {
                                format!("No available branch name derived from '{b}'.")
                            })?;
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
                    &self.base_dir,
                    &location,
                    &candidate_name,
                    root_override,
                    omit_repo_dir,
                );
                if !Path::new(&candidate_path).exists() {
                    chosen_path = Some(candidate_path);
                    break;
                }
            }
            let wt_path = chosen_path
                .ok_or_else(|| format!("No available worktree directory for '{wt_base_name}'."))?;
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

    fn handle_clone_repo(&self, payload: &Value) -> Result<Value, String> {
        let parent: ProjectLocation = parse_field(payload, "parentLocation")?;
        let name = validate_entry_name(required_str(payload, "name")?)?;
        let source = payload
            .get("source")
            .ok_or_else(|| "source is required".to_owned())?;
        let kind = source
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| "source.kind is required".to_owned())?;

        match kind {
            "url" => {
                let url = source
                    .get("url")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "source.url is required".to_owned())?;
                exec_git_opts(
                    &parent,
                    &["clone", "--", url, &name],
                    &GitExecOptions {
                        timeout: GIT_CLONE_TIMEOUT,
                        ..GitExecOptions::default()
                    },
                )?;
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
                let args = vec![
                    "repo".to_owned(),
                    "clone".to_owned(),
                    name_with_owner.to_owned(),
                    name.clone(),
                ];
                let (status, _, stderr) = run_command_bounded(
                    "gh",
                    &args,
                    Path::new(&parent.fs_path()),
                    &[],
                    None,
                    GIT_CLONE_TIMEOUT,
                    1024 * 1024,
                )
                .map_err(|e| e.message)?;
                if !status.success() {
                    let msg = stderr.trim();
                    return Err(if msg.is_empty() {
                        format!("gh repo clone exited with status {status}")
                    } else {
                        msg.to_owned()
                    });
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
// Group 3: File Checkpoints
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileCheckpointChangedFile {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    old_path: Option<String>,
    status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileCheckpointMetadata {
    thread_id: String,
    checkpoint_item_id: String,
    ref_name: String,
    commit: String,
    captured_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    base_checkpoint_item_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    base_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    changed_files: Option<Vec<FileCheckpointChangedFile>>,
}

impl FileCheckpointMetadata {
    fn to_record_value(&self) -> Value {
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

    fn to_turn_value(&self) -> Option<Value> {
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

fn checkpoint_ref_segment(value: &str) -> String {
    URL_SAFE_NO_PAD.encode(value.as_bytes())
}

fn checkpoint_ref(thread_id: &str, item_id: &str, root: &str) -> String {
    format!(
        "{root}/{}/{}",
        checkpoint_ref_segment(thread_id),
        checkpoint_ref_segment(item_id)
    )
}

fn parse_checkpoint_metadata(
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

fn parse_name_status_line(line: &str) -> Option<FileCheckpointChangedFile> {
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
    fn write_checkpoint_snapshot(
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

        if !location.is_wsl()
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
            return Ok(FileCheckpointMetadata {
                thread_id: thread_id.to_owned(),
                checkpoint_item_id: checkpoint_item_id.to_owned(),
                ref_name,
                commit: commit.to_owned(),
                captured_at,
                base_checkpoint_item_id: base_checkpoint_item_id.map(str::to_owned),
                base_ref: base_ref.map(str::to_owned),
                changed_files: changed_files.map(<[FileCheckpointChangedFile]>::to_vec),
            });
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
            if fs::copy(&real_index, &temp_index).is_err() {
                let base_tree = exec_git(location, &["rev-parse", "--verify", "HEAD^{tree}"])
                    .map(|s| s.trim().to_owned())
                    .unwrap_or_else(|_| EMPTY_TREE_OID.to_owned());
                exec_git_opts(location, &["read-tree", &base_tree], &idx_opts)?;
            }
            exec_git_opts(location, &["add", "-A", "--", "."], &idx_opts)?;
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
                stdin_input: Some(&message),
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
                        stdin_input: Some(&message),
                        ..GitExecOptions::default()
                    };
                    exec_git_opts(location, &commit_args, &fb_opts)?
                        .trim()
                        .to_owned()
                }
            };
            exec_git(location, &["update-ref", &ref_name, &commit])?;
            Ok(commit)
        })();

        let _ = fs::remove_file(&temp_index);
        let commit = write_res?;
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

    fn read_checkpoint_metadata(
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

    fn read_checkpoint_for_item(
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

    fn handle_create_file_checkpoint(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_finalize_file_checkpoint(&self, payload: &Value) -> Result<Value, String> {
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
        let diff_out = exec_git(
            &location,
            &[
                "diff",
                "--name-status",
                "-M",
                &base.ref_name,
                &initial.ref_name,
            ],
        )?;
        let changed_files: Vec<FileCheckpointChangedFile> = diff_out
            .lines()
            .filter_map(parse_name_status_line)
            .collect();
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

    fn handle_list_file_checkpoints(&self, payload: &Value) -> Result<Value, String> {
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

    fn handle_restore_file_checkpoint(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = required_str(payload, "threadId")?;
        let checkpoint_item_id = required_str(payload, "checkpointItemId")?;
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;

        let meta = self.read_checkpoint_for_item(&location, thread_id, checkpoint_item_id)?;
        exec_git(&location, &["clean", "-fd"])?;
        exec_git(&location, &["read-tree", "--reset", "-u", &meta.ref_name])?;
        if self.resolve_commit_oid(&location, "HEAD").is_some() {
            exec_git(&location, &["reset", "--mixed", "--quiet", "HEAD"])?;
        }
        Ok(Value::Null)
    }
}

// ---------------------------------------------------------------------------
// Group 4: Filesystem Watchers & Clean Shutdown
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum WatchScope {
    Git,
    Tree,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum WatchTargetKey {
    Project(String),
    Worktree {
        project_id: String,
        worktree_path: String,
    },
}

struct WatchedTarget {
    key: WatchTargetKey,
    project_id: String,
    worktree_path: Option<String>,
    root: PathBuf,
    search_prefix: String,
    git_dirs: Vec<PathBuf>,
    paths: HashSet<PathBuf>,
    pending: HashMap<WatchScope, Instant>,
}

enum WatcherCommand {
    WatchProject {
        project_id: String,
        location: ProjectLocation,
        ack: mpsc::SyncSender<()>,
    },
    WatchWorktrees {
        project_id: String,
        worktree_paths: Vec<String>,
        ack: mpsc::SyncSender<()>,
    },
    UnwatchProject {
        project_id: String,
    },
    UnwatchWorktree {
        path: String,
        ack: mpsc::SyncSender<()>,
    },
    Shutdown,
}

enum WatcherInput {
    Event(notify::Result<Event>),
    Wake,
}

fn strip_windows_verbatim(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

fn relative_watch_name(base: &Path, path: &Path) -> Option<String> {
    let base_clean = strip_windows_verbatim(base);
    let path_clean = strip_windows_verbatim(path);
    if let Ok(rel) = path_clean.strip_prefix(&base_clean) {
        let s = rel.to_string_lossy().replace('\\', "/");
        return (!s.is_empty()).then_some(s);
    }
    #[cfg(windows)]
    {
        let base_str = to_forward_slash(&base_clean.to_string_lossy());
        let path_str = to_forward_slash(&path_clean.to_string_lossy());
        let base_trim = base_str.trim_end_matches('/');
        if path_str.len() > base_trim.len()
            && path_str.as_bytes()[..base_trim.len()].eq_ignore_ascii_case(base_trim.as_bytes())
            && path_str.as_bytes()[base_trim.len()] == b'/'
        {
            let rest = &path_str[base_trim.len() + 1..];
            return (!rest.is_empty()).then(|| rest.to_owned());
        }
    }
    None
}

fn path_starts_with_norm(path: &Path, parent: &Path) -> bool {
    #[cfg(not(windows))]
    {
        path.starts_with(parent)
            || strip_windows_verbatim(path).starts_with(strip_windows_verbatim(parent))
    }
    #[cfg(windows)]
    {
        if path.starts_with(parent) {
            return true;
        }
        let p_clean = strip_windows_verbatim(path);
        let par_clean = strip_windows_verbatim(parent);
        if p_clean.starts_with(&par_clean) {
            return true;
        }
        let p_str = to_forward_slash(&p_clean.to_string_lossy());
        let par_str = to_forward_slash(&par_clean.to_string_lossy());
        let par_trim = par_str.trim_end_matches('/');
        p_str.eq_ignore_ascii_case(par_trim)
            || (p_str.len() > par_trim.len()
                && p_str.as_bytes()[..par_trim.len()].eq_ignore_ascii_case(par_trim.as_bytes())
                && p_str.as_bytes()[par_trim.len()] == b'/')
    }
}

fn resolve_git_dirs_for_watch(root: &Path) -> Vec<PathBuf> {
    let dot_git = root.join(".git");
    let Ok(meta) = fs::symlink_metadata(&dot_git) else {
        return Vec::new();
    };
    if meta.is_dir() {
        return fs::canonicalize(&dot_git)
            .map(|p| strip_windows_verbatim(&p))
            .into_iter()
            .collect();
    }
    if meta.is_file() {
        let Ok(content) = fs::read_to_string(&dot_git) else {
            return Vec::new();
        };
        let Some(raw) = content
            .lines()
            .next()
            .map(str::trim)
            .and_then(|l| l.strip_prefix("gitdir:"))
            .map(str::trim)
        else {
            return Vec::new();
        };
        let joined = if Path::new(raw).is_absolute() {
            PathBuf::from(raw)
        } else {
            root.join(raw)
        };
        let Ok(git_dir) = fs::canonicalize(&joined).map(|p| strip_windows_verbatim(&p)) else {
            return Vec::new();
        };
        let mut dirs = vec![git_dir.clone()];
        if let Ok(pointer) = fs::read_to_string(git_dir.join("commondir"))
            && let Ok(common_dir) =
                fs::canonicalize(git_dir.join(pointer.trim())).map(|p| strip_windows_verbatim(&p))
            && common_dir != git_dir
        {
            dirs.push(common_dir);
        }
        return dirs;
    }
    Vec::new()
}

fn publish_notify_event(
    sender: &SyncSender<WatcherInput>,
    overflow: &AtomicU8,
    event: notify::Result<Event>,
) {
    if event
        .as_ref()
        .is_ok_and(|ev| matches!(ev.kind, EventKind::Access(_)) && !ev.need_rescan())
    {
        return;
    }
    let is_error = event.is_err();
    if let Err(TrySendError::Full(_)) = sender.try_send(WatcherInput::Event(event)) {
        overflow.fetch_or(if is_error { 2 } else { 1 }, Ordering::Relaxed);
        let _ = sender.try_send(WatcherInput::Wake);
    }
}

fn watch_route(path: &Path) -> PathBuf {
    let path = strip_windows_verbatim(path);
    #[cfg(windows)]
    let path = PathBuf::from(path.as_os_str().to_ascii_lowercase());
    path
}

struct WatcherActor {
    events: Arc<EventBus>,
    watcher: RecommendedWatcher,
    targets: HashMap<WatchTargetKey, WatchedTarget>,
    path_refs: HashMap<PathBuf, usize>,
    routes: HashMap<PathBuf, Vec<WatchTargetKey>>,
    pending_at: Option<Instant>,
    pending_targets: HashSet<WatchTargetKey>,
    paths_dirty: bool,
    registered: HashSet<PathBuf>,
    retry_at: Option<Instant>,
    retry_delay: Duration,
    rebuild: bool,
}

impl WatcherActor {
    fn new(events: Arc<EventBus>, watcher: RecommendedWatcher) -> Self {
        Self {
            events,
            watcher,
            targets: HashMap::new(),
            path_refs: HashMap::new(),
            routes: HashMap::new(),
            pending_at: None,
            pending_targets: HashSet::new(),
            paths_dirty: false,
            registered: HashSet::new(),
            retry_at: None,
            retry_delay: Duration::from_millis(250),
            rebuild: false,
        }
    }

    fn add_path(&mut self, path: &Path, key: &WatchTargetKey) {
        self.routes
            .entry(watch_route(path))
            .or_default()
            .push(key.clone());
        if let Some(count) = self.path_refs.get_mut(path) {
            *count += 1;
            return;
        }
        self.path_refs.insert(path.to_path_buf(), 1);
        self.paths_dirty = true;
    }

    fn remove_path(&mut self, path: &Path, key: &WatchTargetKey) {
        let route = watch_route(path);
        if let Some(keys) = self.routes.get_mut(&route) {
            if let Some(index) = keys.iter().position(|k| k == key) {
                keys.swap_remove(index);
            }
            if keys.is_empty() {
                self.routes.remove(&route);
            }
        }
        let Some(count) = self.path_refs.get_mut(path) else {
            return;
        };
        *count -= 1;
        if *count == 0 {
            self.path_refs.remove(path);
            self.paths_dirty = true;
        }
    }

    fn schedule_retry(&mut self) {
        if !self.path_refs.is_empty() {
            self.retry_at
                .get_or_insert_with(|| Instant::now() + self.retry_delay);
        }
    }

    fn request_rebuild(&mut self) {
        self.rebuild = true;
        self.schedule_retry();
    }

    fn retry_due(&mut self) {
        if !self.retry_at.is_some_and(|at| at <= Instant::now()) {
            return;
        }
        self.retry_at = None;
        self.retry_delay = (self.retry_delay * 2).min(Duration::from_secs(30));
        if self.rebuild {
            self.rebuild = false;
            for path in self.registered.drain() {
                let _ = self.watcher.unwatch(&path);
            }
        }
        if self.sync_paths() {
            self.mark_targets_dirty();
        }
    }

    fn sync_paths(&mut self) -> bool {
        self.paths_dirty = false;
        // Roots are canonical and stripped of Windows verbatim prefixes at insertion.
        #[cfg(windows)]
        let folded: HashSet<PathBuf> = self
            .path_refs
            .keys()
            .cloned()
            .map(|mut path| {
                path.as_mut_os_str().make_ascii_lowercase();
                path
            })
            .collect();
        let desired: HashSet<PathBuf> = self
            .path_refs
            .keys()
            .filter(|path| {
                #[cfg(windows)]
                {
                    let mut key = (*path).clone();
                    key.as_mut_os_str().make_ascii_lowercase();
                    !key.ancestors()
                        .skip(1)
                        .any(|parent| folded.contains(parent))
                }
                #[cfg(not(windows))]
                {
                    !path
                        .ancestors()
                        .skip(1)
                        .any(|parent| self.path_refs.contains_key(parent))
                }
            })
            .cloned()
            .collect();
        let removed: Vec<PathBuf> = self.registered.difference(&desired).cloned().collect();
        for path in &removed {
            let _ = self.watcher.unwatch(path);
            self.registered.remove(path);
        }
        let added: Vec<PathBuf> = desired.difference(&self.registered).cloned().collect();
        let mut registered_any = false;
        for path in added {
            if path.is_dir() && self.watcher.watch(&path, RecursiveMode::Recursive).is_ok() {
                self.registered.insert(path);
                registered_any = true;
            } else {
                // A recursive watch can fail after registering some descendants.
                let _ = self.watcher.unwatch(&path);
            }
        }
        if desired.is_empty() {
            self.retry_at = None;
            self.rebuild = false;
            self.retry_delay = Duration::from_millis(250);
        } else if self.registered != desired || self.rebuild {
            self.schedule_retry();
        } else {
            self.retry_at = None;
            self.retry_delay = Duration::from_millis(250);
        }
        registered_any
    }

    fn insert_target(
        &mut self,
        key: WatchTargetKey,
        project_id: String,
        worktree_path: Option<String>,
        fs_path: &Path,
    ) {
        let Ok(root) = fs::canonicalize(fs_path).map(|p| strip_windows_verbatim(&p)) else {
            self.remove_target(&key);
            return;
        };
        if !root.is_dir() {
            self.remove_target(&key);
            return;
        }
        if self
            .targets
            .get(&key)
            .is_some_and(|target| target.root == root)
        {
            if self.refresh_target_metadata(&key) {
                self.mark_target_dirty(key, WatchScope::Git, Instant::now() + WATCHER_DEBOUNCE);
            }
            return;
        }
        self.remove_target(&key);
        let git_dirs = resolve_git_dirs_for_watch(&root);
        let mut paths = HashSet::from([root.clone()]);
        paths.extend(
            git_dirs
                .iter()
                .filter(|dir| !path_starts_with_norm(dir, &root))
                .cloned(),
        );
        for p in &paths {
            self.add_path(p, &key);
        }
        self.targets.insert(
            key.clone(),
            WatchedTarget {
                key,
                project_id,
                worktree_path,
                root,
                search_prefix: if cfg!(windows) {
                    format!(
                        "windows:{}|",
                        to_forward_slash(&fs_path.to_string_lossy()).to_lowercase()
                    )
                } else {
                    format!("posix:{}|", fs_path.display())
                },
                git_dirs,
                paths,
                pending: HashMap::new(),
            },
        );
    }

    fn remove_target(&mut self, key: &WatchTargetKey) {
        if let Some(target) = self.targets.remove(key) {
            self.pending_targets.remove(key);
            if self.targets.is_empty() {
                self.pending_at = None;
            }
            for p in &target.paths {
                self.remove_path(p, key);
            }
        }
    }

    fn refresh_target_metadata(&mut self, key: &WatchTargetKey) -> bool {
        let Some(target) = self.targets.get(key) else {
            return false;
        };
        let dirs = resolve_git_dirs_for_watch(&target.root);
        if dirs == target.git_dirs {
            return false;
        }
        let mut desired = HashSet::from([target.root.clone()]);
        desired.extend(
            dirs.iter()
                .filter(|dir| !path_starts_with_norm(dir, &target.root))
                .cloned(),
        );
        let old = target.paths.clone();
        for p in desired.difference(&old) {
            self.add_path(p, key);
        }
        for p in old.difference(&desired) {
            self.remove_path(p, key);
        }
        if let Some(target) = self.targets.get_mut(key) {
            target.git_dirs = dirs;
            target.paths = desired;
        }
        true
    }

    fn handle_command(&mut self, cmd: WatcherCommand) -> bool {
        let mut project_watch = None;
        let ack = match cmd {
            WatcherCommand::WatchProject {
                project_id,
                location,
                ack,
            } => {
                let key = WatchTargetKey::Project(project_id.clone());
                if location.is_wsl() {
                    self.remove_target(&key);
                } else {
                    let fs_path = PathBuf::from(location.fs_path());
                    self.insert_target(key.clone(), project_id, None, &fs_path);
                    if let Some(target) = self.targets.get_mut(&key) {
                        target.search_prefix = format!("{}|", location.identity());
                    }
                }
                project_watch = Some(key);
                Some(ack)
            }
            WatcherCommand::WatchWorktrees {
                project_id,
                worktree_paths,
                ack,
            } => {
                let desired: HashSet<String> = worktree_paths.iter().cloned().collect();
                let to_remove: Vec<WatchTargetKey> = self
                    .targets
                    .keys()
                    .filter(|k| match k {
                        WatchTargetKey::Worktree {
                            project_id: pid,
                            worktree_path,
                        } => pid == &project_id && !desired.contains(worktree_path),
                        WatchTargetKey::Project(_) => false,
                    })
                    .cloned()
                    .collect();
                for k in to_remove {
                    self.remove_target(&k);
                }
                for wt_path in worktree_paths {
                    let key = WatchTargetKey::Worktree {
                        project_id: project_id.clone(),
                        worktree_path: wt_path.clone(),
                    };
                    if !self.targets.contains_key(&key) {
                        self.insert_target(
                            key,
                            project_id.clone(),
                            Some(wt_path.clone()),
                            Path::new(&wt_path),
                        );
                    }
                }
                Some(ack)
            }
            WatcherCommand::UnwatchProject { project_id } => {
                let to_remove: Vec<WatchTargetKey> = self
                    .targets
                    .values()
                    .filter(|t| t.project_id == project_id)
                    .map(|t| t.key.clone())
                    .collect();
                for k in to_remove {
                    self.remove_target(&k);
                }
                None
            }
            WatcherCommand::UnwatchWorktree { path, ack } => {
                let target_norm = to_forward_slash(&path).to_lowercase();
                let to_remove: Vec<WatchTargetKey> = self
                    .targets
                    .values()
                    .filter_map(|t| {
                        t.worktree_path.as_deref().and_then(|wp| {
                            (to_forward_slash(wp).to_lowercase() == target_norm)
                                .then(|| t.key.clone())
                        })
                    })
                    .collect();
                for k in to_remove {
                    self.remove_target(&k);
                }
                Some(ack)
            }
            WatcherCommand::Shutdown => return true,
        };
        if self.paths_dirty {
            self.sync_paths();
        }
        // Acknowledge only after the checkout and any external Git dirs
        // are covered. A dropped ack keeps the caller's recovery path active.
        if let Some(ack) = ack
            && project_watch.is_none_or(|key| {
                self.targets.get(&key).is_some_and(|target| {
                    // Status can discover a parent repository. Watching only a
                    // subdirectory misses its index, refs and sibling changes.
                    if target.git_dirs.is_empty()
                        && target
                            .root
                            .ancestors()
                            .skip(1)
                            .any(|parent| parent.join(".git").exists())
                    {
                        return false;
                    }
                    target.paths.iter().all(|path| {
                        self.registered
                            .iter()
                            .any(|root| path_starts_with_norm(path, root))
                    })
                })
            })
        {
            let _ = ack.send(());
        }
        false
    }

    fn handle_event(&mut self, event: Event) {
        if matches!(event.kind, EventKind::Access(_)) && !event.need_rescan() {
            return;
        }
        if event.need_rescan() {
            self.mark_all_rescan();
            return;
        }
        let deadline = Instant::now() + WATCHER_DEBOUNCE;
        let mut refresh_keys: Vec<WatchTargetKey> = Vec::new();
        let mut dirty: Vec<(WatchTargetKey, WatchScope)> = Vec::new();
        let mut rebuild = false;
        let mut candidates: HashSet<&WatchTargetKey> = HashSet::new();
        for path in &event.paths {
            let route = watch_route(path);
            if matches!(
                event.kind,
                EventKind::Remove(_) | EventKind::Modify(notify::event::ModifyKind::Name(_))
            ) && self.routes.contains_key(&route)
                && self
                    .registered
                    .iter()
                    .any(|root| watch_route(root) == route)
            {
                rebuild = true;
            }
            for ancestor in route.ancestors() {
                if let Some(keys) = self.routes.get(ancestor) {
                    candidates.extend(keys.iter());
                }
            }
            for key in candidates.drain() {
                let Some(target) = self.targets.get(key) else {
                    continue;
                };
                if let Some(name) = relative_watch_name(&target.root, path) {
                    if name == ".git" {
                        refresh_keys.push(target.key.clone());
                        if path.is_file()
                            || matches!(
                                event.kind,
                                EventKind::Create(_)
                                    | EventKind::Remove(_)
                                    | EventKind::Modify(notify::event::ModifyKind::Name(_))
                            )
                        {
                            dirty.push((target.key.clone(), WatchScope::Git));
                        }
                    } else if let Some(git_rel) = name.strip_prefix(".git/") {
                        if target.git_dirs.is_empty() || git_rel == "commondir" {
                            refresh_keys.push(target.key.clone());
                        }
                        if !git_noise(git_rel) {
                            dirty.push((target.key.clone(), WatchScope::Git));
                        }
                    } else if !ignored_tree(&name) {
                        dirty.push((target.key.clone(), WatchScope::Tree));
                    }
                }
                for (index, git_dir) in target.git_dirs.iter().enumerate() {
                    if path_starts_with_norm(git_dir, &target.root) {
                        continue;
                    }
                    let Some(git_rel) = relative_watch_name(git_dir, path) else {
                        if route == watch_route(git_dir) {
                            refresh_keys.push(target.key.clone());
                            dirty.push((target.key.clone(), WatchScope::Git));
                        }
                        continue;
                    };
                    if index > 0 && git_rel.starts_with("worktrees/") {
                        continue;
                    }
                    if git_noise(&git_rel) {
                        continue;
                    }
                    if git_rel == "commondir" {
                        refresh_keys.push(target.key.clone());
                    }
                    dirty.push((target.key.clone(), WatchScope::Git));
                }
            }
        }

        if rebuild {
            self.mark_all_rescan();
        }
        for key in refresh_keys {
            if self.refresh_target_metadata(&key) {
                dirty.push((key, WatchScope::Git));
            }
        }
        if self.paths_dirty {
            self.sync_paths();
        }
        for (key, scope) in dirty {
            self.mark_target_dirty(key, scope, deadline);
        }
    }

    fn mark_target_dirty(&mut self, key: WatchTargetKey, scope: WatchScope, deadline: Instant) {
        if let Some(target) = self.targets.get_mut(&key) {
            target.pending.entry(scope).or_insert(deadline);
            self.pending_targets.insert(key);
            self.pending_at.get_or_insert(deadline);
        }
    }

    fn mark_all_rescan(&mut self) {
        self.request_rebuild();
        self.mark_targets_dirty();
        for key in self.targets.keys().cloned().collect::<Vec<_>>() {
            self.refresh_target_metadata(&key);
        }
        if self.paths_dirty {
            self.sync_paths();
        }
    }

    fn mark_targets_dirty(&mut self) {
        let deadline = Instant::now() + WATCHER_DEBOUNCE;
        for target in self.targets.values_mut() {
            self.pending_targets.insert(target.key.clone());
            target.pending.entry(WatchScope::Git).or_insert(deadline);
            target.pending.entry(WatchScope::Tree).or_insert(deadline);
            self.pending_at.get_or_insert(deadline);
        }
    }

    fn next_deadline(&self) -> Option<Instant> {
        self.pending_at.into_iter().chain(self.retry_at).min()
    }

    fn flush_due(&mut self, search: &SearchCaches) {
        let Some(deadline) = self.pending_at else {
            return;
        };
        let now = Instant::now();
        if deadline > now {
            return;
        }
        self.pending_at = None;
        let mut emit_events: Vec<Value> = Vec::new();
        for key in std::mem::take(&mut self.pending_targets) {
            let Some(target) = self.targets.get_mut(&key) else {
                continue;
            };
            let due: Vec<WatchScope> = target
                .pending
                .iter()
                .filter(|(_, ts)| **ts <= now)
                .map(|(scope, _)| *scope)
                .collect();
            if let Some(at) = target
                .pending
                .values()
                .copied()
                .filter(|&at| at > now)
                .min()
            {
                self.pending_targets.insert(key);
                self.pending_at = Some(self.pending_at.map_or(at, |previous| previous.min(at)));
            }
            // Both indexes use git ls-files. Staging an ignored file can change
            // search results without touching anything in the working tree.
            if !due.is_empty() {
                search.invalidate_prefix(&target.search_prefix);
            }
            for scope in due {
                target.pending.remove(&scope);
                let event_type = match scope {
                    WatchScope::Git => "git-changed",
                    WatchScope::Tree => "project-tree-changed",
                };
                let mut obj = Map::new();
                obj.insert("type".to_owned(), json!(event_type));
                obj.insert("projectId".to_owned(), json!(target.project_id));
                if let Some(ref wp) = target.worktree_path {
                    obj.insert("worktreePath".to_owned(), json!(wp));
                }
                emit_events.push(Value::Object(obj));
            }
        }
        for ev in emit_events {
            self.events.publish(ev);
        }
    }
}

// Select the guest architecture inside WSL and exec the watcher on the same
// pipes. Its existing handshake deadline and cancellation cover staging too.
const WSL_WATCH_START: &str = r#"
set -eu
umask 077
PATH=/usr/bin:/bin
case "$(uname -m)" in
    x86_64) src=$1; hash=$2 ;;
    aarch64) src=$3; hash=$4 ;;
    *) exit 1 ;;
esac
[ -n "$hash" ]
case "$HOME" in /*) ;; *) exit 1 ;; esac
base=$HOME/.poracode/wsl-helpers
dir=$base/$hash
dst=$dir/poracode-wslexec
[ ! -L "$base" ] && [ ! -L "$dir" ] && [ ! -L "$dst" ] || exit 1
mkdir -p "$dir"
if [ -e "$dst" ]; then
    [ -f "$dst" ] || exit 1
    if [ -x "$dst" ] && [ -r "$dst" ]; then
        exec 3< "$dst"
        digest=$(sha256sum < /proc/self/fd/3)
        if [ "${digest%% *}" = "$hash" ]; then exec /proc/self/fd/3 --watch-v1; fi
    fi
fi
tmp=$(mktemp "$dir/.wslexec.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
source_path=$(wslpath -a -u "$src")
cp -- "$source_path" "$tmp"
chmod 700 "$tmp"
exec 3< "$tmp"
digest=$(sha256sum < /proc/self/fd/3)
[ "${digest%% *}" = "$hash" ]
mv -fT -- "$tmp" "$dst"
exec /proc/self/fd/3 --watch-v1

"#;

fn wsl_watch_command(distro: &str) -> Result<Command, String> {
    super::wsl::validate_distro_name(distro)?;
    let base = std::env::var_os("PORACODE_WSL_HELPERS_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::current_exe().ok().and_then(|p| {
                packaged_wsl_helpers(&p)
                    .or_else(|| p.parent().map(|d| d.join("resources/wsl-helpers")))
            })
        })
        .ok_or("WSL helpers unavailable")?;
    let mut command = super::wsl::command_from_wsl_spec(&super::wsl::WslCommandSpec {
        program: "wsl.exe".into(),
        args: Vec::new(),
    });
    command.args([
        "-d",
        distro,
        "--exec",
        "/bin/sh",
        "-c",
        WSL_WATCH_START,
        "poracode-watch",
    ]);
    let mut available = false;
    for target in ["linux-x64", "linux-arm64"] {
        let binary = base.join("wslexec").join(target).join("poracode-wslexec");
        if binary.is_file() {
            let (_, hash) = super::wsl::sha256_file_hex(&binary)?;
            command.arg(binary).arg(hash);
            available = true;
        } else {
            command.args(["", ""]);
        }
    }
    if !available {
        return Err("WSL watch helper unavailable".into());
    }
    Ok(command)
}

struct WslProjectWatch {
    distro: String,
    stopped: Arc<AtomicBool>,
    wakeup: Arc<(Mutex<()>, Condvar)>,
    child: Arc<Mutex<Option<Child>>>,
    worker: Option<JoinHandle<()>>,
}

impl WslProjectWatch {
    fn start(
        search: Arc<SearchCaches>,
        events: Arc<EventBus>,
        project_id: String,
        distro: String,
        root: String,
        worktree_path: Option<String>,
    ) -> Self {
        let watch_distro = distro.clone();
        let stopped = Arc::new(AtomicBool::new(false));
        let wakeup = Arc::new((Mutex::new(()), Condvar::new()));
        let wait = Arc::clone(&wakeup);
        let child = Arc::new(Mutex::new(None));
        let stop = Arc::clone(&stopped);
        let process = Arc::clone(&child);
        let worker = thread::Builder::new().name("poracode-wsl-watch".into()).spawn(move || {
            let publish = |scope: &str, ready: bool| {
                let mut event = json!({
                    "type": if scope == "git" { "git-changed" } else { "project-tree-changed" },
                    "projectId": project_id,
                });
                if let Some(path) = &worktree_path {
                    event["worktreePath"] = json!(path);
                }
                search.invalidate_prefix(&format!("wsl:{distro}:{root}|"));
                if scope != "git" {
                    event["wslWatch"] = json!(if ready && !root.starts_with("/mnt/") { "native-v1" } else { "unavailable" });
                }
                events.publish(event);
            };
            let mut retry_delay = 1u64;
            while !stop.load(Ordering::Acquire) {
                let result = (|| -> Result<(), String> {
                    let mut cmd = wsl_watch_command(&distro)?;

                    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
                    let mut proc = cmd.spawn().map_err(|e| e.to_string())?;
                    let mut stdin = proc.stdin.take().ok_or("missing WSL watch input")?;
                    let stdout = proc.stdout.take().ok_or("missing WSL watch output")?;
                    {
                        let mut guard = process.lock().unwrap_or_else(|p| p.into_inner());
                        if stop.load(Ordering::Acquire) { let _ = proc.kill(); let _ = proc.wait(); return Ok(()); }
                        *guard = Some(proc);
                    }
                    let (hello_tx, hello_rx) = mpsc::sync_channel(1);
                    thread::spawn(move || {
                        let mut reader = BufReader::new(stdout);
                        let mut line = String::new();
                        let result = reader.by_ref().take(4096).read_line(&mut line).map(|_| (reader, line));
                        let _ = hello_tx.send(result);
                    });
                    let (mut reader, hello) = hello_rx.recv_timeout(Duration::from_secs(10))
                        .map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
                    let hello: Value = serde_json::from_str(&hello).map_err(|e| e.to_string())?;
                    if hello.get("mode").and_then(Value::as_str) != Some("watch")
                        || hello.get("protocolVersion").and_then(Value::as_u64) != Some(1)
                    {
                        return Err("Invalid WSL watch helper handshake".into());
                    }
                    // Older staged v1 helpers filter out Git index changes.
                    let git_index_events = hello["gitIndexEvents"] == true;
                    let subscription = json!({"id":"subscribe","op":"/v1/watch/subscribe","body":{
                        "subscriptionId":project_id,"projectRoot":root,
                        "paths":[{"path":root,"scope":"worktree"}]
                    }});
                    writeln!(stdin, "{subscription}").map_err(|e| e.to_string())?;
                    stdin.flush().map_err(|e| e.to_string())?;
                    let mut line = String::new();
                    loop {
                        line.clear();
                        let count = reader.by_ref().take(256 * 1024).read_line(&mut line).map_err(|e| e.to_string())?;
                        if count == 0 { break; }
                        if !line.ends_with('\n') { return Err("Invalid WSL watch frame".into()); }
                        let frame = serde_json::from_str::<Value>(&line).map_err(|e| e.to_string())?;
                        if frame.get("id").and_then(Value::as_str) == Some("subscribe")
                            && frame.get("ok").and_then(Value::as_bool) == Some(false)
                        {
                            return Err("WSL watch subscription failed".into());
                        }
                        if frame.get("type").and_then(Value::as_str) == Some("watch") {
                            retry_delay = 1;
                            publish(frame.get("scope").and_then(Value::as_str).unwrap_or("worktree"), git_index_events);
                        }
                    }
                    Ok(())
                })();
                if let Some(mut proc) = process.lock().unwrap_or_else(|p| p.into_inner()).take() {
                    let _ = proc.kill();
                    let _ = proc.wait();
                }
                if stop.load(Ordering::Acquire) { break; }
                let _ = result;
                publish("git", false);
                publish("worktree", false);
                let guard = wait.0.lock().unwrap_or_else(|p| p.into_inner());
                let _ = wait.1.wait_timeout_while(guard, Duration::from_secs(retry_delay), |_| {
                    !stop.load(Ordering::Acquire)
                });
                retry_delay = (retry_delay * 2).min(30);
            }
        }).ok();
        Self {
            distro: watch_distro,
            stopped,
            wakeup,
            child,
            worker,
        }
    }
}

impl Drop for WslProjectWatch {
    fn drop(&mut self) {
        {
            let _guard = self.wakeup.0.lock().unwrap_or_else(|p| p.into_inner());
            self.stopped.store(true, Ordering::Release);
            self.wakeup.1.notify_all();
        }
        if let Some(mut child) = self.child.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

struct WatcherCoordinator {
    search: Arc<SearchCaches>,
    wsl_watches: Mutex<HashMap<String, WslProjectWatch>>,
    wsl_worktrees: Mutex<HashMap<(String, String), WslProjectWatch>>,
    events: Arc<EventBus>,
    stopped: AtomicBool,
    commands: Mutex<VecDeque<WatcherCommand>>,
    sender: Mutex<Option<SyncSender<WatcherInput>>>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

impl WatcherCoordinator {
    fn new(events: Arc<EventBus>) -> Arc<Self> {
        Arc::new(Self {
            search: Arc::new(SearchCaches::new()),
            wsl_watches: Mutex::new(HashMap::new()),
            wsl_worktrees: Mutex::new(HashMap::new()),
            events,
            stopped: AtomicBool::new(false),
            commands: Mutex::new(VecDeque::new()),
            sender: Mutex::new(None),
            handle: Mutex::new(None),
        })
    }

    fn ensure_started(self: &Arc<Self>) -> Option<SyncSender<WatcherInput>> {
        if self.stopped.load(Ordering::Acquire) {
            return None;
        }
        let mut sender_guard = self.sender.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(existing) = sender_guard.as_ref() {
            return Some(existing.clone());
        }
        let (tx, rx) = mpsc::sync_channel::<WatcherInput>(WATCHER_EVENT_QUEUE_CAPACITY);
        let event_tx = tx.clone();
        let overflow = Arc::new(AtomicU8::new(0));
        let event_overflow = Arc::clone(&overflow);
        let Ok(watcher) = RecommendedWatcher::new(
            move |event| publish_notify_event(&event_tx, &event_overflow, event),
            NotifyConfig::default().with_follow_symlinks(false),
        ) else {
            return None;
        };

        let me = Arc::clone(self);
        let Ok(join) = thread::Builder::new()
            .name("poracode-git-watcher".to_owned())
            .spawn(move || me.run_loop(watcher, rx, overflow))
        else {
            return None;
        };
        *sender_guard = Some(tx.clone());
        *self.handle.lock().unwrap_or_else(|p| p.into_inner()) = Some(join);
        Some(tx)
    }

    fn enqueue(&self, cmd: WatcherCommand) {
        self.commands
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push_back(cmd);
        if let Some(tx) = self
            .sender
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
        {
            let _ = tx.try_send(WatcherInput::Wake);
        }
    }

    fn watch_project(self: &Arc<Self>, project_id: &str, location: ProjectLocation) -> bool {
        if let ProjectLocation::Wsl {
            distro, linux_path, ..
        } = location
        {
            if !cfg!(windows) {
                return false;
            }
            self.unwatch_project(project_id);
            let watch = WslProjectWatch::start(
                Arc::clone(&self.search),
                Arc::clone(&self.events),
                project_id.to_owned(),
                distro,
                linux_path,
                None,
            );
            self.wsl_watches
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .insert(project_id.to_owned(), watch);
            return true;
        }
        if self.ensure_started().is_some() {
            let (ack_tx, ack_rx) = mpsc::sync_channel(1);
            self.enqueue(WatcherCommand::WatchProject {
                project_id: project_id.to_owned(),
                location,
                ack: ack_tx,
            });
            return ack_rx.recv_timeout(Duration::from_secs(2)).is_ok();
        }
        false
    }

    fn watch_worktrees(self: &Arc<Self>, project_id: &str, worktree_paths: Vec<String>) {
        let distro = self
            .wsl_watches
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(project_id)
            .map(|watch| watch.distro.clone());
        if let Some(distro) = distro {
            let mut watches = self.wsl_worktrees.lock().unwrap_or_else(|p| p.into_inner());
            watches.retain(|(id, path), _| id != project_id || worktree_paths.contains(path));
            for path in worktree_paths {
                let key = (project_id.to_owned(), path.clone());
                if let std::collections::hash_map::Entry::Vacant(slot) = watches.entry(key) {
                    let forward = to_forward_slash(&path);
                    let unc_prefix = format!("//wsl.localhost/{distro}/");
                    let legacy_prefix = format!("//wsl$/{distro}/");
                    let linux = forward
                        .strip_prefix(&unc_prefix)
                        .or_else(|| forward.strip_prefix(&legacy_prefix))
                        .map(|p| format!("/{p}"))
                        .unwrap_or(forward);
                    if !linux.starts_with('/') {
                        continue;
                    }
                    slot.insert(WslProjectWatch::start(
                        Arc::clone(&self.search),
                        Arc::clone(&self.events),
                        project_id.to_owned(),
                        distro.clone(),
                        linux,
                        Some(path),
                    ));
                }
            }
            return;
        }
        if worktree_paths.is_empty()
            && self
                .sender
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .is_none()
        {
            return;
        }
        if self.ensure_started().is_some() {
            let (ack_tx, ack_rx) = mpsc::sync_channel(1);
            self.enqueue(WatcherCommand::WatchWorktrees {
                project_id: project_id.to_owned(),
                worktree_paths,
                ack: ack_tx,
            });
            let _ = ack_rx.recv_timeout(Duration::from_secs(2));
        }
    }

    fn unwatch_project(&self, project_id: &str) {
        self.wsl_worktrees
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|(id, _), _| id != project_id);
        self.wsl_watches
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(project_id);
        if self
            .sender
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some()
        {
            self.enqueue(WatcherCommand::UnwatchProject {
                project_id: project_id.to_owned(),
            });
        }
    }

    fn unwatch_worktree(&self, path: &str) {
        self.wsl_worktrees
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|(_, p), _| p != path);
        if self
            .sender
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some()
        {
            let (ack, done) = mpsc::sync_channel(1);
            self.enqueue(WatcherCommand::UnwatchWorktree {
                path: path.to_owned(),
                ack,
            });
            let _ = done.recv_timeout(Duration::from_secs(2));
        }
    }

    fn shutdown(&self) {
        self.wsl_worktrees
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.wsl_watches
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.stopped.store(true, Ordering::Release);
        self.enqueue(WatcherCommand::Shutdown);
        if let Some(join) = self.handle.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = join.join();
        }
        *self.sender.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    fn run_loop(
        self: Arc<Self>,
        watcher: RecommendedWatcher,
        rx: Receiver<WatcherInput>,
        overflow: Arc<AtomicU8>,
    ) {
        let mut actor = WatcherActor::new(Arc::clone(&self.events), watcher);
        loop {
            loop {
                let next_cmd = self
                    .commands
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .pop_front();
                let Some(cmd) = next_cmd else {
                    break;
                };
                if actor.handle_command(cmd) || self.stopped.load(Ordering::Acquire) {
                    return;
                }
            }
            if self.stopped.load(Ordering::Acquire) {
                return;
            }
            if overflow.swap(0, Ordering::Relaxed) != 0 {
                actor.mark_all_rescan();
            }
            actor.retry_due();
            actor.flush_due(&self.search);

            let msg = match actor.next_deadline() {
                Some(deadline) => {
                    rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                }
                None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            match msg {
                Ok(WatcherInput::Wake) | Err(RecvTimeoutError::Timeout) => {}
                Ok(WatcherInput::Event(Ok(event))) => actor.handle_event(event),
                Ok(WatcherInput::Event(Err(_))) => actor.mark_all_rescan(),
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    }
}

impl GitWorkspaceService {
    fn handle_git_watch_project(&self, payload: &Value) -> Result<Value, String> {
        let project_id = required_str(payload, "projectId")?;
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let mut watches = self.watches.lock().unwrap_or_else(|e| e.into_inner());
        watches.local.insert(project_id.to_owned(), location);
        if !watches.apply(&self.watcher, project_id) {
            return Err("Git project watch unavailable".into());
        }
        Ok(Value::Null)
    }

    fn handle_git_watch_worktrees(&self, payload: &Value) -> Result<Value, String> {
        let project_id = required_str(payload, "projectId")?;
        let worktree_paths: Vec<String> = payload
            .get("worktreePaths")
            .and_then(Value::as_array)
            .ok_or_else(|| "worktreePaths is required".to_owned())?
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let mut watches = self.watches.lock().unwrap_or_else(|e| e.into_inner());
        watches
            .local_paths
            .insert(project_id.to_owned(), worktree_paths);
        watches.apply_paths(&self.watcher, project_id);
        Ok(Value::Null)
    }

    fn handle_git_unwatch_project(&self, payload: &Value) -> Result<Value, String> {
        let project_id = required_str(payload, "projectId")?;
        let mut watches = self.watches.lock().unwrap_or_else(|e| e.into_inner());
        watches.local.remove(project_id);
        watches.local_paths.remove(project_id);
        watches.apply(&self.watcher, project_id);
        Ok(Value::Null)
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

struct SearchCaches {
    tree: Mutex<SearchIndexCache<ProjectTreeEntry>>,
    files: Mutex<SearchIndexCache<FileEntry>>,
}

impl SearchCaches {
    fn new() -> Self {
        Self {
            tree: Mutex::new(SearchIndexCache::new(TREE_SEARCH_CACHE_TTL)),
            files: Mutex::new(SearchIndexCache::new(FILE_SEARCH_CACHE_TTL)),
        }
    }

    fn invalidate_prefix(&self, prefix: &str) {
        self.tree
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .invalidate_prefix(prefix);
        self.files
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .invalidate_prefix(prefix);
    }
}

struct CachedSearchEntry<T> {
    created_at: Instant,
    entries: Arc<[T]>,
}

struct SearchIndexCache<T> {
    ttl: Duration,
    order: VecDeque<String>,
    slots: HashMap<String, CachedSearchEntry<T>>,
    in_flight: HashMap<String, Weak<OnceLock<Arc<[T]>>>>,
}

impl<T> SearchIndexCache<T> {
    fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            order: VecDeque::new(),
            slots: HashMap::new(),
            in_flight: HashMap::new(),
        }
    }

    fn get_or_build(cache: &Mutex<Self>, key: String, build: impl FnOnce() -> Vec<T>) -> Arc<[T]> {
        let flight = {
            let mut index = cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = index.get(&key) {
                return hit;
            }
            index
                .in_flight
                .retain(|_, flight| flight.strong_count() > 0);
            index
                .in_flight
                .get(&key)
                .and_then(Weak::upgrade)
                .unwrap_or_else(|| {
                    let flight = Arc::new(OnceLock::new());
                    index.in_flight.insert(key.clone(), Arc::downgrade(&flight));
                    flight
                })
        };
        let entries = Arc::clone(flight.get_or_init(|| build().into()));
        let mut index = cache.lock().unwrap_or_else(|p| p.into_inner());
        // A filesystem event during the scan must not repopulate stale results.
        if index
            .in_flight
            .get(&key)
            .is_some_and(|current| current.ptr_eq(&Arc::downgrade(&flight)))
        {
            index.in_flight.remove(&key);
            index.insert(key, Arc::clone(&entries));
        }
        entries
    }

    fn get(&mut self, key: &str) -> Option<Arc<[T]>> {
        let now = Instant::now();
        let valid = self
            .slots
            .get(key)
            .is_some_and(|e| now.duration_since(e.created_at) < self.ttl);
        if !valid {
            self.slots.remove(key);
            self.order.retain(|k| k != key);
            return None;
        }
        self.order.retain(|k| k != key);
        self.order.push_back(key.to_owned());
        self.slots.get(key).map(|e| e.entries.clone())
    }

    fn insert(&mut self, key: String, entries: Arc<[T]>) {
        if self.slots.contains_key(&key) {
            self.order.retain(|k| k != &key);
        } else if self.slots.len() >= MAX_SEARCH_CACHE_ENTRIES
            && let Some(oldest) = self.order.pop_front()
        {
            self.slots.remove(&oldest);
        }
        self.order.push_back(key.clone());
        self.slots.insert(
            key,
            CachedSearchEntry {
                created_at: Instant::now(),
                entries,
            },
        );
    }

    fn invalidate_prefix(&mut self, prefix: &str) {
        self.in_flight.retain(|k, _| !k.starts_with(prefix));
        self.slots.retain(|k, _| !k.starts_with(prefix));
        self.order.retain(|k| !k.starts_with(prefix));
    }
}

fn git_search_paths(raw: &str) -> impl Iterator<Item = &str> {
    // Git uses slash separators. A literal backslash in a Unix filename
    // would resolve to a different file through normalize_project_relative_path.
    let mut previous = None;
    raw.split('\0').filter(move |path| {
        // Unmerged index stages emit the same path consecutively.
        let duplicate = previous == Some(*path);
        previous = Some(*path);
        !duplicate && !path.is_empty() && !path.contains('\\')
    })
}

fn collect_search_directories(path: &str, directories: &mut HashSet<String>) {
    for (index, _) in path.match_indices('/') {
        let directory = &path[..index];
        if !directories.contains(directory) {
            directories.insert(directory.to_owned());
        }
    }
}

const MAX_FILE_SEARCH_RESULTS: usize = 200;

// Keep case-equivalent paths in Git order even after partitioning the index.
#[derive(Eq, PartialEq)]
struct NaturalPath<'a>(&'a str, usize);

impl Ord for NaturalPath<'_> {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        natural_cmp_ignore_case(self.0, other.0)
            .then_with(|| self.1.cmp(&other.1))
            .then_with(|| self.0.cmp(other.0))
    }
}

impl PartialOrd for NaturalPath<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

fn rank_file_entries<'a>(
    entries: &'a [FileEntry],
    query: &str,
    limit: usize,
) -> Vec<&'a FileEntry> {
    let query = query.to_lowercase();
    let mut best = std::collections::BinaryHeap::with_capacity(limit);
    let mut folded = String::new();
    for (index, entry) in entries.iter().enumerate() {
        let path = &entry.path;
        let ascii = path.is_ascii();
        let name = if ascii {
            folded.clear();
            folded.push_str(path);
            folded.make_ascii_lowercase();
            &folded[entry.name_start..]
        } else {
            &path[entry.name_start..].to_lowercase()
        };
        let rank = if name.starts_with(&query) {
            0
        } else if name.contains(&query) {
            1
        } else {
            let path_matches = if ascii {
                folded.contains(&query)
            } else {
                path.to_lowercase().contains(&query)
            };
            if !path_matches {
                continue;
            }
            2
        };
        // Compare paths only for ties after JavaScript string length.
        let len = if ascii {
            path.len()
        } else {
            path.encode_utf16().count()
        };
        let key = (
            rank,
            entry.is_dir,
            len,
            NaturalPath(&entry.path, entry.ordinal as usize),
            index,
        );
        if best.len() < limit {
            best.push(key);
        } else if let Some(mut worst) = best.peek_mut()
            && key < *worst
        {
            *worst = key;
        }
    }
    best.into_sorted_vec()
        .into_iter()
        .map(|(_, _, _, _, i)| &entries[i])
        .collect()
}

fn select_ranked<T>(
    scored: &mut Vec<T>,
    limit: usize,
    compare: impl Fn(&T, &T) -> std::cmp::Ordering,
) {
    if scored.len() > limit {
        scored.select_nth_unstable_by(limit, &compare);
        scored.truncate(limit);
    }
    scored.sort_by(compare);
}

fn natural_cmp_ignore_case(a: &str, b: &str) -> std::cmp::Ordering {
    // Compare digit runs in place. Sorting a project otherwise allocates two
    // strings per numeric component for every pair of entries compared.
    fn digits(input: &str) -> (&str, &str) {
        let len = input.bytes().take_while(u8::is_ascii_digit).count();
        input.split_at(len)
    }
    let (mut a, mut b) = (a, b);
    while let (Some(&ca), Some(&cb)) = (a.as_bytes().first(), b.as_bytes().first()) {
        if ca.is_ascii_digit() && cb.is_ascii_digit() {
            let (na, rest_a) = digits(a);
            let (nb, rest_b) = digits(b);
            let trimmed_a = na.trim_start_matches('0');
            let trimmed_b = nb.trim_start_matches('0');
            let ord = trimmed_a
                .len()
                .cmp(&trimmed_b.len())
                .then_with(|| trimmed_a.cmp(trimmed_b))
                .then_with(|| nb.len().cmp(&na.len()));
            if !ord.is_eq() {
                return ord;
            }
            (a, b) = (rest_a, rest_b);
        } else if ca.is_ascii() && cb.is_ascii() {
            let ord = ca.to_ascii_lowercase().cmp(&cb.to_ascii_lowercase());
            if !ord.is_eq() {
                return ord;
            }
            (a, b) = (&a[1..], &b[1..]);
        } else {
            let (Some(ca), Some(cb)) = (a.chars().next(), b.chars().next()) else {
                break;
            };
            let ord = ca.to_lowercase().next().cmp(&cb.to_lowercase().next());
            if !ord.is_eq() {
                return ord;
            }
            (a, b) = (&a[ca.len_utf8()..], &b[cb.len_utf8()..]);
        }
    }
    a.len().cmp(&b.len())
}

fn sort_project_tree_entries(entries: &mut [ProjectTreeEntry]) {
    entries.sort_by(|a, b| {
        if a.entry_type != b.entry_type {
            return if a.entry_type == "directory" {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            };
        }
        natural_cmp_ignore_case(&a.name, &b.name)
    });
}

fn sort_host_directory_entries(entries: &mut [HostDirectoryEntry]) {
    entries.sort_by(|a, b| {
        if a.entry_type != b.entry_type {
            return if a.entry_type == "directory" {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            };
        }
        natural_cmp_ignore_case(&a.name, &b.name)
    });
}

#[derive(Debug, Clone)]
enum GlobSegment {
    Literal(String),
    Wildcard(String),
    Globstar,
}

#[derive(Debug, Clone)]
struct CompiledGlob {
    negated: bool,
    match_base: bool,
    segments: Vec<GlobSegment>,
    dir_only_prefix: Option<Vec<GlobSegment>>,
}

fn glob_segment_matches(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if pi < p.len() && p[pi] == '[' {
            if let Some((matched, next_pi)) = match_char_class(&p, pi, t[ti])
                && matched
            {
                pi = next_pi;
                ti += 1;
                continue;
            }
            if let Some(sp) = star_pi {
                pi = sp + 1;
                star_ti += 1;
                ti = star_ti;
            } else {
                return false;
            }
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn match_char_class(p: &[char], start: usize, ch: char) -> Option<(bool, usize)> {
    let mut i = start + 1;
    if i >= p.len() {
        return None;
    }
    let negate = p[i] == '!' || p[i] == '^';
    if negate {
        i += 1;
    }
    let mut matched = false;
    let mut first = true;
    while i < p.len() {
        if p[i] == ']' && !first {
            return Some((matched != negate, i + 1));
        }
        first = false;
        if i + 2 < p.len() && p[i + 1] == '-' && p[i + 2] != ']' {
            if ch >= p[i] && ch <= p[i + 2] {
                matched = true;
            }
            i += 3;
        } else {
            if p[i] == ch {
                matched = true;
            }
            i += 1;
        }
    }
    None
}

fn match_glob_segments(segs: &[GlobSegment], path_parts: &[&str]) -> bool {
    let n = segs.len();
    let m = path_parts.len();
    let mut dp = vec![vec![false; m + 1]; n + 1];
    dp[0][0] = true;
    for i in 1..=n {
        if matches!(segs[i - 1], GlobSegment::Globstar) {
            dp[i][0] = dp[i - 1][0];
        }
        for j in 1..=m {
            dp[i][j] = match &segs[i - 1] {
                GlobSegment::Globstar => dp[i - 1][j] || dp[i][j - 1],
                GlobSegment::Literal(lit) => dp[i - 1][j - 1] && lit == path_parts[j - 1],
                GlobSegment::Wildcard(pat) => {
                    dp[i - 1][j - 1] && glob_segment_matches(pat, path_parts[j - 1])
                }
            };
        }
    }
    dp[n][m]
}

fn parse_glob_segments(glob: &str) -> Vec<GlobSegment> {
    glob.split('/')
        .filter(|s| !s.is_empty())
        .map(|seg| {
            if seg == "**" {
                GlobSegment::Globstar
            } else if !seg.contains(['*', '?', '[']) {
                GlobSegment::Literal(seg.to_owned())
            } else {
                GlobSegment::Wildcard(seg.to_owned())
            }
        })
        .collect()
}

fn compile_single_glob(raw: &str, match_base: bool) -> Option<CompiledGlob> {
    if raw.is_empty() {
        return None;
    }
    let mut negated = false;
    let mut s = raw;
    while let Some(rest) = s.strip_prefix('!') {
        if rest.starts_with('(') {
            break;
        }
        negated = !negated;
        s = rest;
    }
    let glob = s.strip_prefix("./").unwrap_or(s);
    let segments = parse_glob_segments(glob);
    if segments.is_empty() {
        return None;
    }
    let dir_only_prefix = glob.strip_suffix("/**").map(parse_glob_segments);
    let has_slash = glob.contains('/');
    Some(CompiledGlob {
        negated,
        match_base: match_base && !has_slash,
        segments,
        dir_only_prefix,
    })
}

impl CompiledGlob {
    fn matches_path(&self, path: &str) -> bool {
        let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        if self.match_base
            && let Some(last) = parts.last()
            && match_glob_segments(&self.segments, &[*last])
        {
            return true;
        }
        if match_glob_segments(&self.segments, &parts) {
            return true;
        }
        if let Some(ref prefix) = self.dir_only_prefix {
            return match_glob_segments(prefix, &parts);
        }
        false
    }
}

fn compile_glob_matcher(patterns: &[String], match_base: bool) -> impl Fn(&str) -> bool {
    let compiled: Vec<CompiledGlob> = patterns
        .iter()
        .filter_map(|p| compile_single_glob(p, match_base))
        .collect();
    move |path: &str| compiled.iter().any(|g| g.matches_path(path) != g.negated)
}

fn compile_ordered_glob_matcher(patterns: &[String]) -> impl Fn(&str) -> bool {
    let compiled: Vec<CompiledGlob> = patterns
        .iter()
        .filter_map(|p| compile_single_glob(p, false))
        .collect();
    let all_negated = !compiled.is_empty() && compiled.iter().all(|g| g.negated);
    move |path: &str| {
        let mut matched = all_negated;
        for g in &compiled {
            if g.negated {
                if !g.matches_path(path) {
                    matched = false;
                }
            } else if g.matches_path(path) {
                matched = true;
            }
        }
        matched
    }
}

fn expand_directory_globs(patterns: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(patterns.len() * 2);
    for p in patterns {
        out.push(p.clone());
        if !p.ends_with('*') {
            out.push(format!("{p}/**"));
        }
    }
    out
}

fn partition_exclude_patterns(patterns: &[String]) -> (HashSet<String>, Vec<String>) {
    let mut ignore_names = HashSet::new();
    let mut residual = Vec::new();
    for p in patterns {
        if let Some(inner) = p.strip_prefix("**/") {
            let trimmed = inner.strip_suffix("/**").unwrap_or(inner);
            if !trimmed.is_empty() && !trimmed.contains(['/', '*', '?', '[']) {
                ignore_names.insert(trimmed.to_owned());
                continue;
            }
        }
        residual.push(p.clone());
    }
    (ignore_names, residual)
}

fn fold_search_text(input: &str) -> String {
    input.to_lowercase()
}

fn match_search_term(text: &str, term: &str, fuzzy: bool) -> Option<f64> {
    if let Some(start) = text.find(term) {
        let boundary = start == 0
            || text[..start]
                .chars()
                .next_back()
                .is_none_or(|c| !c.is_alphanumeric());
        let base = if text == term {
            240.0
        } else if start == 0 {
            200.0
        } else if boundary {
            160.0
        } else {
            140.0
        };
        let start_chars = text[..start].chars().count().min(30) as f64;
        return Some(base - start_chars);
    }
    if !fuzzy || term.chars().count() < 2 {
        return None;
    }
    let mut first: Option<usize> = None;
    let mut cursor = 0usize;
    let mut term_len = 0usize;
    for ch in term.chars() {
        term_len += 1;
        let rest = &text[cursor..];
        let rel = rest.find(ch)?;
        let abs_byte = cursor + rel;
        if first.is_none() {
            first = Some(text[..abs_byte].chars().count());
        }
        cursor = abs_byte + ch.len_utf8();
    }
    let first_char = first.unwrap_or(0);
    let end_char = text[..cursor].chars().count();
    let gap = end_char.saturating_sub(first_char).saturating_sub(term_len);
    if gap > 32 {
        return None;
    }
    let bonus = if first_char == 0 { 10.0 } else { 0.0 };
    let penalty = (first_char + gap).min(40) as f64;
    Some(60.0 + bonus - penalty)
}

fn score_file_search_entry(
    entry: &ProjectTreeEntry,
    query_text: &str,
    terms: &[&str],
) -> Option<f64> {
    if terms.is_empty() {
        return Some(0.0);
    }
    let name_l = fold_search_text(&entry.name);
    let path_l = fold_search_text(&entry.path);
    let mut total = 0.0f64;
    for &term in terms {
        let mut best = 0.0f64;
        if let Some(s) = match_search_term(&name_l, term, true) {
            best = best.max(s);
        }
        if let Some(s) = match_search_term(&path_l, term, true) {
            best = best.max(s * 0.4);
        }
        if best == 0.0 {
            return None;
        }
        total += best;
    }
    let phrase_bonus = if name_l == query_text {
        200.0
    } else if name_l.starts_with(query_text) {
        60.0
    } else {
        0.0
    };
    Some(total + phrase_bonus)
}

pub(crate) fn is_media_or_pdf_path(path: &str) -> bool {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    matches!(
        ext.as_deref(),
        Some(
            "pdf"
                | "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "webp"
                | "bmp"
                | "ico"
                | "avif"
                | "mp3"
                | "wav"
                | "m4a"
                | "ogg"
                | "oga"
                | "flac"
                | "aac"
                | "opus"
                | "mp4"
                | "webm"
                | "mov"
                | "ogv"
                | "mkv"
        )
    )
}

fn metadata_mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn build_editor_write_bytes(existing: &[u8], next_content: &str) -> Result<Vec<u8>, String> {
    let has_bom = existing.starts_with(UTF8_BOM);
    let content_bytes = if has_bom {
        &existing[UTF8_BOM.len()..]
    } else {
        existing
    };
    let existing_text = std::str::from_utf8(content_bytes)
        .map_err(|_| "This file uses an unsupported encoding.".to_owned())?;
    let use_crlf = existing_text.contains("\r\n");
    let lf = next_content.replace("\r\n", "\n").replace('\r', "\n");
    let formatted = if use_crlf {
        lf.replace('\n', "\r\n")
    } else {
        lf
    };
    let mut out = Vec::with_capacity(formatted.len() + if has_bom { UTF8_BOM.len() } else { 0 });
    if has_bom {
        out.extend_from_slice(UTF8_BOM);
    }
    out.extend_from_slice(formatted.as_bytes());
    Ok(out)
}

fn read_text_file_payload(
    full_path: &Path,
    display_path: Option<&str>,
    include_line_ending: bool,
) -> Result<Value, String> {
    let meta = fs::metadata(full_path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            "ENOENT".to_owned()
        } else {
            format!("Failed to stat {}: {err}", full_path.display())
        }
    })?;
    if !meta.is_file() {
        return Err("Only files can be opened in the editor.".to_owned());
    }
    let modified_at_ms = metadata_mtime_ms(&meta);
    let size_bytes = meta.len();

    if let Some(dp) = display_path
        && is_media_or_pdf_path(dp)
    {
        return Ok(json!({
            "path": dp,
            "status": "binary",
            "modifiedAtMs": modified_at_ms,
            "sizeBytes": size_bytes,
        }));
    }

    if size_bytes > MAX_EDITABLE_FILE_SIZE as u64 {
        let mut obj = Map::new();
        if let Some(dp) = display_path {
            obj.insert("path".to_owned(), json!(dp));
        }
        obj.insert("status".to_owned(), json!("too_large"));
        obj.insert("modifiedAtMs".to_owned(), json!(modified_at_ms));
        obj.insert("sizeBytes".to_owned(), json!(size_bytes));
        return Ok(Value::Object(obj));
    }

    let bytes = fs::read(full_path)
        .map_err(|err| format!("Failed to read {}: {err}", full_path.display()))?;
    if bytes.contains(&0) {
        let mut obj = Map::new();
        if let Some(dp) = display_path {
            obj.insert("path".to_owned(), json!(dp));
        }
        obj.insert("status".to_owned(), json!("binary"));
        obj.insert("modifiedAtMs".to_owned(), json!(modified_at_ms));
        obj.insert("sizeBytes".to_owned(), json!(bytes.len()));
        return Ok(Value::Object(obj));
    }

    let has_bom = bytes.starts_with(UTF8_BOM);
    let content_bytes = if has_bom {
        &bytes[UTF8_BOM.len()..]
    } else {
        &bytes
    };
    let Ok(content) = std::str::from_utf8(content_bytes) else {
        let mut obj = Map::new();
        if let Some(dp) = display_path {
            obj.insert("path".to_owned(), json!(dp));
        }
        obj.insert("status".to_owned(), json!("unsupported"));
        obj.insert("modifiedAtMs".to_owned(), json!(modified_at_ms));
        return Ok(Value::Object(obj));
    };

    let mut obj = Map::new();
    if let Some(dp) = display_path {
        obj.insert("path".to_owned(), json!(dp));
    }
    obj.insert("status".to_owned(), json!("ready"));
    obj.insert("modifiedAtMs".to_owned(), json!(modified_at_ms));
    obj.insert("content".to_owned(), json!(content));
    if include_line_ending {
        let line_ending = if content.contains("\r\n") {
            "crlf"
        } else {
            "lf"
        };
        obj.insert("lineEnding".to_owned(), json!(line_ending));
        obj.insert("hasBom".to_owned(), json!(has_bom));
    }
    Ok(Value::Object(obj))
}

fn editor_file_lock(identity: (u64, u64)) -> Arc<Mutex<()>> {
    // All project and external editors in this host share the same write queue.
    static LOCKS: std::sync::LazyLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
        std::sync::LazyLock::new(Mutex::default);
    acquire_keyed_lock(&LOCKS, format!("{}:{}", identity.0, identity.1))
}

impl GitWorkspaceService {
    fn write_editor_file_native(
        &self,
        full_path: &Path,
        content: &str,
        base_modified_at_ms: f64,
        invalidate_loc: Option<&ProjectLocation>,
    ) -> Result<Value, String> {
        use crate::managed_listener::file_media::identity;

        let stat_error = |err| format!("Failed to stat {}: {err}", full_path.display());
        let write_error = |err| format!("Failed to write {}: {err}", full_path.display());
        if !fs::metadata(full_path).map_err(stat_error)?.is_file() {
            return Err("Only files can be saved from the editor.".to_owned());
        }
        let original = fs::File::open(full_path).map_err(stat_error)?;
        let expected =
            identity(&original, &original.metadata().map_err(stat_error)?).map_err(stat_error)?;
        let lock = editor_file_lock(expected);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        {
            let mut file = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(full_path)
                .map_err(write_error)?;
            let meta = file.metadata().map_err(stat_error)?;
            if !meta.is_file() || identity(&file, &meta).map_err(stat_error)? != expected {
                return Err(FILE_SAVE_CONFLICT_MESSAGE.to_owned());
            }
            drop(original);
            let current_mtime = metadata_mtime_ms(&meta);
            if (current_mtime - base_modified_at_ms).abs() > 1.0 {
                return Err(FILE_SAVE_CONFLICT_MESSAGE.to_owned());
            }
            if meta.len() > MAX_EDITABLE_FILE_SIZE as u64 {
                return Err("This file is too large to save from the editor.".to_owned());
            }
            let mut existing = Vec::with_capacity(meta.len() as usize);
            (&mut file)
                .take(MAX_EDITABLE_FILE_SIZE as u64 + 1)
                .read_to_end(&mut existing)
                .map_err(|err| format!("Failed to read {}: {err}", full_path.display()))?;
            if existing.len() > MAX_EDITABLE_FILE_SIZE {
                return Err("This file is too large to save from the editor.".to_owned());
            }
            if existing.contains(&0) {
                return Err("Binary files cannot be saved from the editor.".to_owned());
            }
            let next_bytes = build_editor_write_bytes(&existing, content)?;
            file.rewind().map_err(write_error)?;
            file.write_all(&next_bytes).map_err(write_error)?;
            file.set_len(next_bytes.len() as u64).map_err(write_error)?;
        }
        if let Some(loc) = invalidate_loc {
            self.invalidate_caches_for_location(loc);
        }
        let after_meta = fs::metadata(full_path).map_err(stat_error)?;
        Ok(json!({ "modifiedAtMs": metadata_mtime_ms(&after_meta) }))
    }

    fn handle_list_project_tree(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_dir = payload
            .get("directoryPath")
            .and_then(Value::as_str)
            .unwrap_or("");
        let directory_path = normalize_project_relative_path(raw_dir)?;

        if !location.is_wsl()
            && let Some(resp) = self.helper.query(
                &self.base_dir,
                json!({
                    "kind": "listTree",
                    "rootPath": location.fs_path(),
                    "directoryPath": directory_path,
                    "timeoutMs": GIT_DEFAULT_TIMEOUT.as_millis() as u64,
                }),
            )
            && let Some(entries_val) = resp.get("treeEntries")
            && let Ok(mut entries) =
                serde_json::from_value::<Vec<ProjectTreeEntry>>(entries_val.clone())
        {
            sort_project_tree_entries(&mut entries);
            return Ok(json!({
                "directoryPath": directory_path,
                "entries": entries,
            }));
        }

        let root_path = PathBuf::from(location.fs_path());
        let canonical_root = fs::canonicalize(&root_path)
            .map_err(|err| format!("Failed to resolve project root: {err}"))?;
        let target_dir = resolve_contained_existing_path(&root_path, &directory_path)?;

        let mut entries = Vec::new();
        for dirent in fs::read_dir(&target_dir)
            .map_err(|err| format!("Failed to read directory {}: {err}", target_dir.display()))?
        {
            let dirent = dirent.map_err(|err| err.to_string())?;
            let name = dirent.file_name().to_string_lossy().into_owned();
            if name == ".git" {
                continue;
            }
            let child_path = dirent.path();
            let is_contained_dir = match fs::symlink_metadata(&child_path) {
                Ok(meta) if meta.file_type().is_symlink() => fs::canonicalize(&child_path)
                    .ok()
                    .is_some_and(|canon| canon.starts_with(&canonical_root) && canon.is_dir()),
                Ok(meta) => meta.is_dir(),
                Err(_) => false,
            };
            let rel_path = if directory_path.is_empty() {
                name.clone()
            } else {
                format!("{directory_path}/{name}")
            };
            if is_contained_dir {
                let has_children = fs::read_dir(&child_path).ok().is_some_and(|rd| {
                    rd.filter_map(Result::ok)
                        .any(|c| c.file_name().to_string_lossy() != ".git")
                });
                entries.push(ProjectTreeEntry {
                    path: rel_path,
                    name,
                    entry_type: "directory".to_owned(),
                    has_children: Some(has_children),
                });
            } else {
                entries.push(ProjectTreeEntry {
                    path: rel_path,
                    name,
                    entry_type: "file".to_owned(),
                    has_children: None,
                });
            }
        }

        sort_project_tree_entries(&mut entries);
        Ok(json!({
            "directoryPath": directory_path,
            "entries": entries,
        }))
    }

    fn handle_browse_host_directory(&self, payload: &Value) -> Result<Value, String> {
        let home = home_directory();
        let home_str = home.to_string_lossy().into_owned();
        let requested = payload
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let target = if requested == "::drives::" {
            "::drives::".to_owned()
        } else if requested.is_empty() {
            home_str.clone()
        } else {
            let p = Path::new(requested);
            if !p.is_absolute() {
                return Err("Host directory path must be absolute.".to_owned());
            }
            let normalized = lexical_normalize(requested);
            if cfg!(windows) {
                normalized.replace('/', "\\")
            } else {
                normalized
            }
        };

        if target == "::drives::" {
            let entries: Vec<HostDirectoryEntry> = if cfg!(windows) {
                (b'A'..=b'Z')
                    .map(|letter| format!("{}:\\", char::from(letter)))
                    .filter(|root| Path::new(root).is_dir())
                    .map(|root| HostDirectoryEntry {
                        name: root.clone(),
                        path: root,
                        entry_type: "directory".to_owned(),
                    })
                    .collect()
            } else {
                Vec::new()
            };
            return Ok(json!({
                "path": target,
                "parentPath": Value::Null,
                "homePath": home_str,
                "entries": entries,
                "truncated": false,
            }));
        }

        let target_path = Path::new(&target);
        if !target_path.is_dir() {
            return Err(format!("Not a directory: {target}"));
        }

        let mut entries = Vec::new();
        let mut truncated = false;
        for dirent in fs::read_dir(target_path)
            .map_err(|err| format!("Failed to read directory {target}: {err}"))?
        {
            if entries.len() >= MAX_HOST_DIRECTORY_ENTRIES {
                truncated = true;
                break;
            }
            let dirent = dirent.map_err(|err| err.to_string())?;
            let name = dirent.file_name().to_string_lossy().into_owned();
            let entry_path = dirent.path();
            let is_dir = fs::metadata(&entry_path).is_ok_and(|m| m.is_dir());
            entries.push(HostDirectoryEntry {
                name,
                path: entry_path.to_string_lossy().into_owned(),
                entry_type: if is_dir { "directory" } else { "file" }.to_owned(),
            });
        }
        sort_host_directory_entries(&mut entries);

        let parent_path = match target_path.parent() {
            Some(p) if p != target_path => Some(p.to_string_lossy().into_owned()),
            _ => {
                if cfg!(windows) {
                    Some("::drives::".to_owned())
                } else {
                    None
                }
            }
        };

        Ok(json!({
            "path": target,
            "parentPath": parent_path,
            "homePath": home_str,
            "entries": entries,
            "truncated": truncated,
        }))
    }

    fn build_tree_search_index(
        &self,
        location: &ProjectLocation,
        use_ignore_files: bool,
        exclude_patterns: &[String],
    ) -> Vec<ProjectTreeEntry> {
        let (ignore_names, residual) = partition_exclude_patterns(exclude_patterns);
        let mut ignore_set = ignore_names;
        ignore_set.insert(".git".to_owned());

        let mut raw_entries = if use_ignore_files {
            self.build_tree_index_from_git(location, &ignore_set)
        } else {
            None
        };
        if raw_entries.is_none() {
            raw_entries = Some(self.build_tree_index_from_walk(location, &ignore_set));
        }
        let entries = raw_entries.unwrap_or_default();
        if residual.is_empty() {
            return entries;
        }
        let expanded = expand_directory_globs(&residual);
        let exclude = compile_glob_matcher(&expanded, false);
        entries.into_iter().filter(|e| !exclude(&e.path)).collect()
    }

    fn build_tree_index_from_git(
        &self,
        location: &ProjectLocation,
        ignore_set: &HashSet<String>,
    ) -> Option<Vec<ProjectTreeEntry>> {
        let raw = exec_git(
            location,
            &[
                "ls-files",
                "-z",
                "--cached",
                "--others",
                "--exclude-standard",
            ],
        )
        .ok()?;
        let mut entries = Vec::new();
        let mut dir_set = HashSet::new();
        for fp in git_search_paths(&raw) {
            if fp.split('/').any(|seg| ignore_set.contains(seg)) {
                continue;
            }
            let name = fp.rsplit('/').next().unwrap_or(fp).to_owned();
            collect_search_directories(fp, &mut dir_set);
            entries.push(ProjectTreeEntry {
                path: fp.to_owned(),
                name,
                entry_type: "file".to_owned(),
                has_children: None,
            });
            if entries.len() >= MAX_TREE_SEARCH_INDEX_SIZE {
                break;
            }
        }
        for dp in dir_set {
            let name = dp.rsplit('/').next().unwrap_or(&dp).to_owned();
            entries.push(ProjectTreeEntry {
                path: dp,
                name,
                entry_type: "directory".to_owned(),
                has_children: Some(true),
            });
        }
        Some(entries)
    }

    fn build_tree_index_from_walk(
        &self,
        location: &ProjectLocation,
        ignore_set: &HashSet<String>,
    ) -> Vec<ProjectTreeEntry> {
        let root_path = PathBuf::from(location.fs_path());
        let mut stack = vec![String::new()];
        let mut results = Vec::new();
        while let Some(dir_rel) = stack.pop() {
            if results.len() >= MAX_TREE_SEARCH_INDEX_SIZE {
                break;
            }
            let full = if dir_rel.is_empty() {
                root_path.clone()
            } else {
                root_path.join(&dir_rel)
            };
            let Ok(rd) = fs::read_dir(&full) else {
                continue;
            };
            for dirent in rd.filter_map(Result::ok) {
                let name = dirent.file_name().to_string_lossy().into_owned();
                if ignore_set.contains(&name) {
                    continue;
                }
                let rel = if dir_rel.is_empty() {
                    name.clone()
                } else {
                    format!("{dir_rel}/{name}")
                };
                let is_dir = dirent.file_type().is_ok_and(|ft| ft.is_dir());
                if is_dir {
                    results.push(ProjectTreeEntry {
                        path: rel.clone(),
                        name,
                        entry_type: "directory".to_owned(),
                        has_children: Some(true),
                    });
                    stack.push(rel);
                } else {
                    results.push(ProjectTreeEntry {
                        path: rel,
                        name,
                        entry_type: "file".to_owned(),
                        has_children: None,
                    });
                }
                if results.len() >= MAX_TREE_SEARCH_INDEX_SIZE {
                    break;
                }
            }
        }
        results
    }

    fn handle_search_project_tree(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_query = payload
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if raw_query.is_empty() {
            return Ok(json!({ "entries": [] }));
        }
        let limit = payload
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(50)
            .clamp(1, 200) as usize;
        let entry_type = payload.get("entryType").and_then(Value::as_str);
        let (use_ignore_files, exclude_patterns) = parse_search_config(payload);

        let mut sorted_excludes = exclude_patterns.clone();
        sorted_excludes.sort();
        let cache_key = format!(
            "{}|{use_ignore_files}|{}",
            location.identity(),
            serde_json::to_string(&sorted_excludes).unwrap_or_default()
        );

        let entries = SearchIndexCache::get_or_build(&self.watcher.search.tree, cache_key, || {
            self.build_tree_search_index(&location, use_ignore_files, &exclude_patterns)
        });

        let folded_query = fold_search_text(raw_query);
        let terms: Vec<&str> = folded_query.split_whitespace().collect();
        let mut scored: Vec<(&ProjectTreeEntry, f64, usize)> = Vec::new();
        for (index, entry) in entries.iter().enumerate() {
            if let Some(et) = entry_type
                && entry.entry_type != et
            {
                continue;
            }
            if let Some(score) = score_file_search_entry(entry, &folded_query, &terms) {
                scored.push((entry, score, index));
            }
        }
        let compare = |a: &(&ProjectTreeEntry, f64, usize), b: &(&ProjectTreeEntry, f64, usize)| {
            b.1.total_cmp(&a.1)
                .then_with(|| {
                    if a.0.entry_type == b.0.entry_type {
                        std::cmp::Ordering::Equal
                    } else if a.0.entry_type == "file" {
                        std::cmp::Ordering::Less
                    } else {
                        std::cmp::Ordering::Greater
                    }
                })
                .then_with(|| {
                    crate::scrollback::utf16_len(&a.0.path)
                        .cmp(&crate::scrollback::utf16_len(&b.0.path))
                })
                .then_with(|| natural_cmp_ignore_case(&a.0.path, &b.0.path))
                .then_with(|| a.2.cmp(&b.2))
        };
        select_ranked(&mut scored, limit, compare);

        let out: Vec<&ProjectTreeEntry> = scored.into_iter().map(|(e, _, _)| e).collect();
        Ok(json!({ "entries": out }))
    }

    fn build_file_search_index(
        &self,
        location: &ProjectLocation,
        use_ignore_files: bool,
        exclude_patterns: &[String],
    ) -> Vec<FileEntry> {
        let mut args = vec!["ls-files", "-z", "--cached", "--others"];
        if use_ignore_files {
            args.push("--exclude-standard");
        }
        let Ok(raw) = exec_git(location, &args) else {
            return Vec::new();
        };
        let expanded = expand_directory_globs(exclude_patterns);
        let exclude = compile_ordered_glob_matcher(&expanded);
        let mut seen = HashSet::new();
        let mut dir_set = HashSet::new();
        let mut entries = Vec::new();
        for fp in git_search_paths(&raw) {
            if entries.len() >= MAX_FILE_SEARCH_INDEX_SIZE {
                break;
            }
            if !exclude_patterns.is_empty() && (exclude(fp) || !seen.insert(fp)) {
                continue;
            }
            collect_search_directories(fp, &mut dir_set);
            entries.push(FileEntry::new(fp.to_owned(), false));
        }
        entries.extend(dir_set.into_iter().map(|path| FileEntry::new(path, true)));
        // Only empty queries use a sorted prefix. No caller can request
        // more than this page, so skip sorting the rest of the index.
        for (i, entry) in entries.iter_mut().enumerate() {
            entry.ordinal = i as u32;
        }
        let compare = |a: &FileEntry, b: &FileEntry| {
            natural_cmp_ignore_case(&a.path, &b.path).then_with(|| a.ordinal.cmp(&b.ordinal))
        };
        let keep = entries.len().min(MAX_FILE_SEARCH_RESULTS);
        if keep < entries.len() {
            entries.select_nth_unstable_by(keep, compare);
        }
        entries[..keep].sort_unstable_by(compare);
        entries
    }

    fn handle_search_project_files(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let query = payload.get("query").and_then(Value::as_str).unwrap_or("");
        let limit = payload
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(50)
            .clamp(1, MAX_FILE_SEARCH_RESULTS as u64) as usize;
        let (use_ignore_files, exclude_patterns) = parse_search_config(payload);
        let cache_key = format!(
            "{}|{use_ignore_files}|{}",
            location.identity(),
            serde_json::to_string(&exclude_patterns).unwrap_or_default()
        );

        let entries = SearchIndexCache::get_or_build(&self.watcher.search.files, cache_key, || {
            self.build_file_search_index(&location, use_ignore_files, &exclude_patterns)
        });
        let total_indexed = entries.len();
        if query.is_empty() {
            let sliced: Vec<&FileEntry> = entries.iter().take(limit).collect();
            return Ok(json!({
                "entries": sliced,
                "totalIndexed": total_indexed,
            }));
        }

        let out = rank_file_entries(&entries, query, limit);
        Ok(json!({
            "entries": out,
            "totalIndexed": total_indexed,
        }))
    }

    fn handle_read_project_file(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "path")?;
        let rel = normalize_project_relative_path(raw_path)?;
        let root = PathBuf::from(location.fs_path());
        let full = resolve_contained_existing_path(&root, &rel)?;
        read_text_file_payload(&full, Some(&rel), true)
    }

    fn handle_read_absolute_file(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "absolutePath")?;
        let full = if Path::new(raw_path).is_absolute() {
            PathBuf::from(raw_path)
        } else {
            let root = PathBuf::from(location.fs_path());
            match resolve_contained_existing_path(&root, raw_path) {
                Ok(p) => p,
                Err(err) if err.contains("No such file") || err.contains("os error 2") => {
                    return Ok(json!({ "status": "missing" }));
                }
                Err(err) => return Err(err),
            }
        };
        match read_text_file_payload(&full, None, false) {
            Ok(v) => Ok(v),
            Err(err) if err == "ENOENT" => Ok(json!({ "status": "missing" })),
            Err(err) => Err(err),
        }
    }

    fn handle_read_external_file(&self, payload: &Value) -> Result<Value, String> {
        let _location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "absolutePath")?;
        if !Path::new(raw_path).is_absolute() && !raw_path.starts_with('/') {
            return Err("Path must be absolute.".to_owned());
        }
        match read_text_file_payload(Path::new(raw_path), Some(raw_path), true) {
            Ok(v) => Ok(v),
            Err(err) if err == "ENOENT" => Ok(json!({
                "path": raw_path,
                "status": "missing",
                "modifiedAtMs": 0.0,
            })),
            Err(err) => Err(err),
        }
    }

    fn handle_write_project_file(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "path")?;
        let content = payload
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(|| "content is required".to_owned())?;
        let base_modified_at_ms = payload
            .get("baseModifiedAtMs")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0)
            .ok_or_else(|| "baseModifiedAtMs is required".to_owned())?;

        let rel = normalize_project_relative_path(raw_path)?;
        let root = PathBuf::from(location.fs_path());
        let full = resolve_contained_existing_path(&root, &rel)?;
        self.write_editor_file_native(&full, content, base_modified_at_ms, Some(&location))
    }

    fn handle_write_external_file(&self, payload: &Value) -> Result<Value, String> {
        let _location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "absolutePath")?;
        if !Path::new(raw_path).is_absolute() && !raw_path.starts_with('/') {
            return Err("Path must be absolute.".to_owned());
        }
        let content = payload
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(|| "content is required".to_owned())?;
        let base_modified_at_ms = payload
            .get("baseModifiedAtMs")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0)
            .ok_or_else(|| "baseModifiedAtMs is required".to_owned())?;

        self.write_editor_file_native(Path::new(raw_path), content, base_modified_at_ms, None)
    }

    fn handle_create_project_entry(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "path")?;
        let entry_type = required_str(payload, "type")?;
        if entry_type != "file" && entry_type != "directory" {
            return Err(format!("Invalid entry type: {entry_type}"));
        }
        let rel = normalize_project_relative_path(raw_path)?;
        if rel.is_empty() {
            return Err("A new entry must have a path.".to_owned());
        }
        let root = PathBuf::from(location.fs_path());
        let (_canon_root, full_path) = assert_safe_mutation_path(&root, &rel, false)?;
        if let Some(parent) = full_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|err| format!("Failed to create parent directories: {err}"))?;
        }
        if entry_type == "directory" {
            fs::create_dir(&full_path)
                .map_err(|err| format!("Failed to create directory {rel}: {err}"))?;
        } else {
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&full_path)
                .map_err(|err| format!("Failed to create file {rel}: {err}"))?;
        }
        self.invalidate_caches_for_location(&location);
        Ok(Value::Null)
    }

    fn assert_entry_missing(path: &Path, rel: &str) -> Result<(), String> {
        match fs::symlink_metadata(path) {
            Ok(_) => Err(format!("An entry already exists at {rel}.")),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("Failed to inspect destination {rel}: {err}")),
        }
    }

    fn move_entry_no_replace(src: &Path, dst: &Path) -> Result<(), String> {
        Self::assert_entry_missing(dst, &dst.to_string_lossy())?;
        if fs::rename(src, dst).is_ok() {
            return Ok(());
        }
        copy_dir_recursive_no_overwrite(src, dst)?;
        let meta = fs::symlink_metadata(src)
            .map_err(|err| format!("Failed to inspect source {}: {err}", src.display()))?;
        if meta.is_dir() {
            fs::remove_dir_all(src)
                .map_err(|err| format!("Failed to remove source {}: {err}", src.display()))?;
        } else {
            fs::remove_file(src)
                .map_err(|err| format!("Failed to remove source {}: {err}", src.display()))?;
        }
        Ok(())
    }

    fn handle_rename_project_entry(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "path")?;
        let next_name = validate_entry_name(required_str(payload, "nextName")?)?;
        let rel = normalize_project_relative_path(raw_path)?;
        if rel.is_empty() {
            return Err("The project root cannot be renamed.".to_owned());
        }
        let parent_rel = rel.rsplit_once('/').map_or("", |(p, _)| p);
        let next_rel = if parent_rel.is_empty() {
            next_name
        } else {
            format!("{parent_rel}/{next_name}")
        };
        if next_rel == rel {
            return Ok(Value::Null);
        }

        let root = PathBuf::from(location.fs_path());
        let (_canon_root, src_path) = assert_safe_mutation_path(&root, &rel, true)?;
        let (_canon_root, dst_path) = assert_safe_mutation_path(&root, &next_rel, false)?;
        Self::assert_entry_missing(&dst_path, &next_rel)?;
        Self::move_entry_no_replace(&src_path, &dst_path)?;
        self.invalidate_caches_for_location(&location);
        Ok(Value::Null)
    }

    fn handle_move_project_entry(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "path")?;
        let raw_parent = payload
            .get("nextParentPath")
            .and_then(Value::as_str)
            .unwrap_or("");
        let rel = normalize_project_relative_path(raw_path)?;
        if rel.is_empty() {
            return Err("The project root cannot be moved.".to_owned());
        }
        let next_parent = normalize_project_relative_path(raw_parent)?;
        let current_name = rel
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Invalid path.".to_owned())?;
        let next_rel = if next_parent.is_empty() {
            current_name.to_owned()
        } else {
            format!("{next_parent}/{current_name}")
        };
        if next_rel == rel {
            return Ok(Value::Null);
        }

        let root = PathBuf::from(location.fs_path());
        let (_canon_root, src_path) = assert_safe_mutation_path(&root, &rel, true)?;
        let (_canon_root, dst_path) = assert_safe_mutation_path(&root, &next_rel, false)?;
        Self::assert_entry_missing(&dst_path, &next_rel)?;

        let meta =
            fs::metadata(&src_path).map_err(|err| format!("Failed to inspect {rel}: {err}"))?;
        if meta.is_dir() && (next_parent == rel || next_parent.starts_with(&format!("{rel}/"))) {
            return Err("Folders cannot be moved into themselves.".to_owned());
        }

        Self::move_entry_no_replace(&src_path, &dst_path)?;
        self.invalidate_caches_for_location(&location);
        Ok(Value::Null)
    }

    fn handle_delete_project_entry(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "path")?;
        let rel = normalize_project_relative_path(raw_path)?;
        if rel.is_empty() {
            return Err("The project root cannot be deleted.".to_owned());
        }
        let root = PathBuf::from(location.fs_path());
        let (_canon_root, full_path) = assert_safe_mutation_path(&root, &rel, true)?;
        let meta = fs::symlink_metadata(&full_path)
            .map_err(|err| format!("Failed to inspect {rel}: {err}"))?;
        if meta.is_dir() {
            fs::remove_dir_all(&full_path)
                .map_err(|err| format!("Failed to delete directory {rel}: {err}"))?;
        } else {
            fs::remove_file(&full_path)
                .map_err(|err| format!("Failed to delete file {rel}: {err}"))?;
        }
        self.invalidate_caches_for_location(&location);
        Ok(Value::Null)
    }
}

fn parse_search_config(payload: &Value) -> (bool, Vec<String>) {
    let Some(cfg) = payload.get("searchConfig").and_then(Value::as_object) else {
        return (true, Vec::new());
    };
    let use_ignore = cfg
        .get("useIgnoreFiles")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let excludes = cfg
        .get("excludePatterns")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    (use_ignore, excludes)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    #[test]
    fn lexical_normalize_preserves_windows_roots() {
        assert_eq!(super::lexical_normalize(r"C:\"), "C:/");
        assert_eq!(super::lexical_normalize(r"C:\folder\.."), "C:/");
        assert_eq!(
            super::lexical_normalize(r"\\server\share\folder"),
            "//server/share/folder"
        );
        assert_eq!(
            super::lexical_normalize(r"\\server\share\.."),
            "//server/share"
        );
        assert_eq!(super::lexical_normalize(r"\\?\C:\folder"), "//?/C:/folder");
        assert_eq!(super::lexical_normalize("/a/../b"), "/b");
    }

    use super::*;
    use crate::events::BusMessage;
    use tempfile::TempDir;

    fn posix_loc(path: &Path) -> Value {
        json!({ "kind": "posix", "path": path.to_string_lossy() })
    }

    fn init_git_repo(dir: &Path) {
        let run = |args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(dir)
                .output()
                .expect("git command failed to spawn");
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run(&["init", "-b", "main"]);
        run(&["config", "user.name", "Test User"]);
        run(&["config", "user.email", "test@example.com"]);
        run(&["config", "core.autocrlf", "false"]);
        fs::write(dir.join("README.md"), "# Hello\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-m", "initial commit"]);
    }

    fn make_service(base: &Path) -> (GitWorkspaceService, Arc<EventBus>) {
        let bus = Arc::new(EventBus::new());
        let svc = GitWorkspaceService::new(base.to_path_buf(), Arc::clone(&bus), |_| Ok(()));
        (svc, bus)
    }

    #[test]
    fn oversized_git_batch_falls_back_before_writing_a_frame() {
        let batch = |path: &str| json!({"kind":"statusBatch","paths":[path]});
        let envelope = HelperDaemon::request_line(batch(""), 1).unwrap();
        let boundary = "a".repeat(GIT_HELPER_MAX_LINE_BYTES - envelope.len());
        let line = HelperDaemon::request_line(batch(&boundary), 1).unwrap();
        assert_eq!(line.len(), GIT_HELPER_MAX_LINE_BYTES);
        assert!(line.ends_with('\n'));
        assert!(HelperDaemon::request_line(batch(&boundary), 10).is_none());
    }

    #[test]
    fn worktree_status_batch_queries_once_and_falls_back_per_missing_path() {
        let tmp = TempDir::new().unwrap();
        let (svc, _) = make_service(tmp.path());
        let paths = ["one", "two", "one", "three", "four"].map(str::to_owned);
        let mut fallbacks = Vec::new();
        let statuses = collect_worktree_status_batch(
            &paths,
            |paths, concurrency| {
                assert_eq!(paths, ["one", "two", "three", "four"]);
                assert_eq!(concurrency, 4);
                Ok(Some(json!({"statuses": {
                    "one": {"isRepo": false},
                    "two": {"isRepo": true}
                }})))
            },
            |_, entry| {
                let location = ProjectLocation::Posix {
                    path: tmp.path().to_string_lossy().into_owned(),
                    remote_server_id: None,
                };
                svc.decode_helper_status(&location, "summary", entry)
            },
            |path| {
                fallbacks.push(path.to_owned());
                if path == "four" {
                    return Err("temporary failure".to_owned());
                }
                let mut status = non_repo_summary_status();
                status.branch = path.to_owned();
                Ok(status)
            },
        )
        .unwrap();
        assert_eq!(fallbacks, ["two", "three", "four"]);
        assert_eq!(statuses.len(), 3);
        assert_eq!(statuses["one"]["isRepo"], false);
        assert_eq!(statuses["two"]["branch"], "two");
        assert_eq!(statuses["three"]["branch"], "three");
        svc.clean_shutdown();
    }

    #[test]
    fn worktree_status_batch_propagates_admission_errors() {
        let paths = ["one".to_owned(), "two".to_owned()];
        let query_error = "git_admission_queue_full: test".to_owned();
        let result = collect_worktree_status_batch(
            &paths,
            |_, _| Err(query_error.clone()),
            |_, _| None,
            |_| unreachable!(),
        );
        assert_eq!(result.unwrap_err(), query_error);
        let result = collect_worktree_status_batch(
            &paths,
            |_, _| Ok(None),
            |_, _| None,
            |_| Err(query_error.clone()),
        );
        assert_eq!(result.unwrap_err(), query_error);
    }

    #[test]
    fn handles_all_declared_methods() {
        let tmp = TempDir::new().unwrap();
        let (svc, _) = make_service(tmp.path());
        for method in HANDLED_METHODS {
            assert!(
                svc.handles_method(method),
                "missing handles_method for {method}"
            );
        }
        assert!(!svc.handles_method("unknownNonexistentMethod"));
        let err = svc
            .dispatch("unknownNonexistentMethod", &json!({}))
            .unwrap_err();
        assert!(err.contains("Unsupported"));
        svc.clean_shutdown();
    }

    #[test]
    fn status_stage_commit_and_diff_lifecycle() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        let (svc, _) = make_service(tmp.path());
        let loc = posix_loc(&repo);

        fs::write(repo.join("README.md"), "# Hello\nline2\n").unwrap();
        fs::write(repo.join("notes.txt"), "alpha\nbeta\n").unwrap();

        let status = svc
            .dispatch("getGitStatus", &json!({ "projectLocation": loc }))
            .unwrap();
        assert_eq!(status["isRepo"], json!(true));
        assert_eq!(status["branch"], json!("main"));
        assert_eq!(status["staged"].as_array().unwrap().len(), 0);
        assert_eq!(status["unstaged"].as_array().unwrap().len(), 2);

        let diff = svc
            .dispatch(
                "getGitDiff",
                &json!({ "projectLocation": loc, "filePath": "README.md", "staged": false }),
            )
            .unwrap();
        assert!(diff["diff"].as_str().unwrap().contains("+line2"));

        let untracked_diff = svc
            .dispatch(
                "getGitDiff",
                &json!({ "projectLocation": loc, "filePath": "notes.txt", "staged": false }),
            )
            .unwrap();
        assert!(untracked_diff["diff"].as_str().unwrap().contains("+alpha"));
        let batch = svc
            .dispatch(
                "getGitDiffBatch",
                &json!({"projectLocation":loc, "untrackedPaths":["notes.txt"]}),
            )
            .unwrap();
        assert_eq!(batch["unstaged"]["README.md"], diff["diff"]);
        assert_eq!(batch["unstaged"]["notes.txt"], untracked_diff["diff"]);
        assert_eq!(batch["staged"], json!({}));

        svc.dispatch(
            "gitStagePaths",
            &json!({ "projectLocation": loc, "filePaths": ["README.md", "notes.txt"] }),
        )
        .unwrap();

        let staged_status = svc
            .dispatch("getGitStatus", &json!({ "projectLocation": loc }))
            .unwrap();
        assert_eq!(staged_status["staged"].as_array().unwrap().len(), 2);
        assert_eq!(staged_status["unstaged"].as_array().unwrap().len(), 0);
        let staged_batch = svc
            .dispatch("getGitDiffBatch", &json!({"projectLocation":loc}))
            .unwrap();
        assert_eq!(staged_batch["staged"]["README.md"], diff["diff"]);
        assert!(
            staged_batch["staged"]["notes.txt"]
                .as_str()
                .unwrap()
                .contains("+alpha")
        );
        assert_eq!(staged_batch["unstaged"], json!({}));

        let commit = svc
            .dispatch(
                "gitCommit",
                &json!({ "projectLocation": loc, "message": "add notes" }),
            )
            .unwrap();
        assert!(!commit["hash"].as_str().unwrap().is_empty());
        assert_eq!(commit["message"], json!("add notes"));

        let log = svc
            .dispatch(
                "gitGetLog",
                &json!({ "projectLocation": loc, "maxCount": 5 }),
            )
            .unwrap();
        assert_eq!(log["commits"].as_array().unwrap().len(), 2);
        svc.clean_shutdown();
    }

    #[test]
    fn branch_switch_list_and_delete() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        let (svc, _) = make_service(tmp.path());
        let loc = posix_loc(&repo);

        let sw = svc
            .dispatch(
                "gitSwitchBranch",
                &json!({ "projectLocation": loc, "branch": "feat/demo", "createNew": true }),
            )
            .unwrap();
        assert_eq!(sw["branch"], json!("feat/demo"));
        assert_eq!(sw["created"], json!(true));

        let listed = svc
            .dispatch("gitListBranches", &json!({ "projectLocation": loc }))
            .unwrap();
        assert_eq!(listed["current"], json!("feat/demo"));
        let names: Vec<&str> = listed["branches"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|b| b["name"].as_str())
            .collect();
        assert!(names.contains(&"main"));
        assert!(names.contains(&"feat/demo"));

        svc.dispatch(
            "gitSwitchBranch",
            &json!({ "projectLocation": loc, "branch": "main", "createNew": false }),
        )
        .unwrap();
        svc.dispatch(
            "gitDeleteBranch",
            &json!({ "projectLocation": loc, "branch": "feat/demo", "force": false }),
        )
        .unwrap();

        let after = svc
            .dispatch("gitListBranches", &json!({ "projectLocation": loc }))
            .unwrap();
        let after_names: Vec<&str> = after["branches"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|b| b["name"].as_str())
            .collect();
        assert!(!after_names.contains(&"feat/demo"));
        svc.clean_shutdown();
    }

    #[test]
    fn worktrees_add_list_source_batch_and_remove() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        let (svc, _) = make_service(tmp.path());
        let loc = posix_loc(&repo);

        let added = svc
            .dispatch(
                "gitAddWorktree",
                &json!({
                    "projectLocation": loc,
                    "branch": "wt-feature",
                    "createBranch": true,
                    "startPoint": "main",
                }),
            )
            .unwrap();
        let wt_path = added["path"].as_str().unwrap().to_owned();
        assert!(Path::new(&wt_path).is_dir());

        let listed = svc
            .dispatch("gitListWorktrees", &json!({ "projectLocation": loc }))
            .unwrap();
        let wts = listed["worktrees"].as_array().unwrap();
        assert_eq!(wts.len(), 2);
        assert!(wts.iter().any(|w| w["branch"] == json!("wt-feature")));

        let src = svc
            .dispatch(
                "gitGetWorktreeSourceBranch",
                &json!({ "projectLocation": loc, "branch": "wt-feature" }),
            )
            .unwrap();
        assert_eq!(src["sourceBranch"], json!("main"));

        let batch = svc
            .dispatch(
                "gitWorktreeStatusBatch",
                &json!({
                    "projectLocation": loc,
                    "worktreePaths": [wt_path, "/nonexistent/worktree"],
                    "detail": "summary",
                }),
            )
            .unwrap();
        assert!(batch["statuses"][&wt_path]["isRepo"].as_bool().unwrap());

        svc.dispatch(
            "gitRemoveWorktree",
            &json!({
                "projectLocation": loc,
                "path": wt_path,
                "force": true,
                "deleteBranch": true,
            }),
        )
        .unwrap();

        let listed_after = svc
            .dispatch("gitListWorktrees", &json!({ "projectLocation": loc }))
            .unwrap();
        assert_eq!(listed_after["worktrees"].as_array().unwrap().len(), 1);
        assert!(!Path::new(&wt_path).exists());

        fs::create_dir(&wt_path).unwrap();
        let unrelated = Path::new(&wt_path).join("unrelated");
        fs::write(&unrelated, "keep").unwrap();
        assert!(
            svc.dispatch(
                "gitRemoveWorktree",
                &json!({ "projectLocation": loc, "path": wt_path, "force": true }),
            )
            .is_err()
        );
        assert_eq!(fs::read_to_string(unrelated).unwrap(), "keep");
        svc.clean_shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn worktree_removal_stops_only_owned_terminals_before_git() {
        use super::super::execd_client::{ExecdClient, ExecdClientConfig, ExecdStartParams};
        use super::super::terminal::{ProjectLocation as TerminalLocation, TerminalAndCoreService};

        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir(&repo).unwrap();
        init_git_repo(&repo);
        let bus = Arc::new(EventBus::new());
        let execd = Arc::new(ExecdClient::new(ExecdClientConfig::direct_only(tmp.path())).unwrap());
        let terminals = Arc::new(TerminalAndCoreService::new(
            Arc::clone(&execd),
            Arc::clone(&bus),
            None,
            None,
        ));
        let svc = GitWorkspaceService::new(tmp.path().to_owned(), bus, {
            let terminals = Arc::clone(&terminals);
            move |path| {
                assert!(Path::new(path).join(".git").is_file());
                terminals.close_worktree_terminals(path)
            }
        });
        let loc = json!({ "kind": "windows", "path": repo });
        let added = svc.dispatch("gitAddWorktree", &json!({
            "projectLocation": loc, "branch": "owned", "createBranch": true, "startPoint": "main",
        })).unwrap();
        let path = added["path"].as_str().unwrap();
        for (id, cwd) in [("owned", path), ("other", repo.to_str().unwrap())] {
            let mut params = ExecdStartParams::new(id, "cmd.exe", cwd);
            params.args = vec!["/d".into(), "/q".into()];
            terminals
                .start_thread_terminal(
                    id,
                    params,
                    Some(TerminalLocation::Windows {
                        path: cwd.to_owned(),
                        remote_server_id: None,
                    }),
                    None,
                )
                .unwrap();
            assert!(!execd.thread_scopes_clear(id));
        }
        let mut remove = json!({ "projectLocation": loc, "path": path, "force": true, "expectedBranch": "wrong" });
        assert!(svc.dispatch("gitRemoveWorktree", &remove).is_err());
        assert!(!execd.thread_scopes_clear("owned"));
        remove["expectedBranch"] = json!("owned");
        svc.dispatch("gitRemoveWorktree", &remove).unwrap();
        assert!(!Path::new(path).exists());
        assert!(execd.thread_scopes_clear("owned"));
        assert!(!execd.thread_scopes_clear("other"));
        terminals.clean_shutdown();
        svc.clean_shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn worktree_removal_skips_reused_paths_after_restart() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join(PENDING_WORKTREE_REMOVALS);
        fs::create_dir(&root).unwrap();
        for name in ["replacement", "new-checkout", "original"] {
            let path = tmp.path().join(name);
            fs::create_dir(&path).unwrap();
            let id = directory_identity(&path).unwrap();
            fs::write(
                root.join(format!("{name}.json")),
                serde_json::to_vec(&(&path, id)).unwrap(),
            )
            .unwrap();
            if name == "replacement" {
                fs::rename(&path, tmp.path().join("old")).unwrap();
                fs::create_dir(&path).unwrap();
            } else if name == "new-checkout" {
                fs::write(path.join(".git"), "new").unwrap();
            }
            fs::write(path.join("data"), "keep").unwrap();
        }
        assert!(!GitWorkspaceService::retry_worktree_removals(&root));
        assert!(tmp.path().join("replacement/data").exists());
        assert!(tmp.path().join("new-checkout/data").exists());
        assert!(!tmp.path().join("original").exists());
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);
    }

    #[cfg(windows)]
    #[test]
    fn worktree_removal_cleans_dangling_skill_junctions() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir(&repo).unwrap();
        init_git_repo(&repo);
        let (svc, _) = make_service(tmp.path());
        let loc = json!({ "kind": "windows", "path": repo });
        let added = svc.dispatch("gitAddWorktree", &json!({
            "projectLocation": loc, "branch": "skills", "createBranch": true, "startPoint": "main",
        })).unwrap();
        let path = PathBuf::from(added["path"].as_str().unwrap());
        let skills = path.join(".factory/skills");
        fs::create_dir_all(&skills).unwrap();
        for name in ["dangling", "live"] {
            let target = tmp.path().join(name);
            fs::create_dir(&target).unwrap();
            assert!(
                Command::new("cmd.exe")
                    .current_dir(&skills)
                    .args(["/d", "/c", "mklink", "/J", name])
                    .arg(&target)
                    .output()
                    .unwrap()
                    .status
                    .success()
            );
            if name == "dangling" {
                fs::remove_dir(&target).unwrap();
            } else {
                fs::write(target.join("sentinel"), "keep").unwrap();
            }
        }
        svc.watcher
            .watch_worktrees("project", vec![path.to_string_lossy().into_owned()]);
        svc.dispatch(
            "gitRemoveWorktree",
            &json!({
                "projectLocation": loc, "path": path, "force": true,
            }),
        )
        .unwrap();
        assert!(!path.exists());
        assert_eq!(
            fs::read_to_string(tmp.path().join("live/sentinel")).unwrap(),
            "keep"
        );
        svc.clean_shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn worktree_removal_handles_locked_files_in_one_request() {
        use std::os::windows::fs::OpenOptionsExt;

        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir(&repo).unwrap();
        init_git_repo(&repo);
        let (svc, _) = make_service(tmp.path());
        let loc = json!({ "kind": "windows", "path": repo });
        for branch in ["temporary-lock", "persistent-lock", "host-restart"] {
            let added = svc.dispatch(
                "gitAddWorktree",
                &json!({ "projectLocation": loc, "branch": branch, "createBranch": true, "startPoint": "main" }),
            ).unwrap();
            let path = PathBuf::from(added["path"].as_str().unwrap());
            let lock = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .share_mode(0)
                .open(path.join("locked.txt"))
                .unwrap();
            let request = json!({ "projectLocation": loc, "path": path, "force": true, "deleteBranch": true });
            let remove = || svc.dispatch("gitRemoveWorktree", &request);
            if branch == "temporary-lock" {
                let marker = path.join(".git");
                let release = thread::spawn(move || {
                    let start = Instant::now();
                    while marker.exists() && start.elapsed() < Duration::from_secs(10) {
                        thread::sleep(Duration::from_millis(10));
                    }
                    thread::sleep(Duration::from_millis(350));
                    drop(lock);
                });
                let result = remove();
                release.join().unwrap();
                result.unwrap();
                assert!(!path.exists());
                let listed = svc
                    .dispatch("gitListWorktrees", &json!({ "projectLocation": loc }))
                    .unwrap();
                assert_eq!(listed["worktrees"].as_array().unwrap().len(), 1);
            } else {
                remove().unwrap();
                assert!(path.join("locked.txt").exists());
                assert!(
                    !svc.branch_exists(&serde_json::from_value(loc.clone()).unwrap(), branch)
                        .unwrap()
                );
                let restarted = (branch == "host-restart").then(|| {
                    svc.clean_shutdown();
                    make_service(tmp.path()).0
                });
                drop(lock);
                let start = Instant::now();
                while path.exists() && start.elapsed() < Duration::from_secs(10) {
                    thread::sleep(Duration::from_millis(50));
                }
                assert!(!path.exists(), "{branch} left the directory behind");
                if let Some(restarted) = restarted {
                    restarted.clean_shutdown();
                }
            }
        }
        svc.clean_shutdown();
    }

    #[test]
    fn file_checkpoints_create_finalize_list_and_restore() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        let (svc, _) = make_service(tmp.path());
        let loc = posix_loc(&repo);

        let c0 = svc
            .dispatch(
                "createFileCheckpoint",
                &json!({
                    "threadId": "thread-1",
                    "checkpointItemId": "cp-0",
                    "projectLocation": loc,
                }),
            )
            .unwrap();
        assert_eq!(c0["checkpoint"]["checkpointItemId"], json!("cp-0"));

        fs::write(repo.join("README.md"), "# Modified\n").unwrap();
        fs::write(repo.join("new_file.txt"), "added\n").unwrap();

        let c1 = svc
            .dispatch(
                "finalizeFileCheckpoint",
                &json!({
                    "threadId": "thread-1",
                    "checkpointItemId": "cp-1",
                    "baseCheckpointItemId": "cp-0",
                    "projectLocation": loc,
                }),
            )
            .unwrap();
        let changed = c1["checkpoint"]["changedFiles"].as_array().unwrap();
        assert_eq!(changed.len(), 2);

        let list = svc
            .dispatch(
                "listFileCheckpoints",
                &json!({ "threadId": "thread-1", "projectLocation": loc }),
            )
            .unwrap();
        assert_eq!(list["checkpoints"].as_array().unwrap().len(), 2);
        assert_eq!(list["turns"].as_array().unwrap().len(), 1);

        svc.dispatch(
            "restoreFileCheckpoint",
            &json!({
                "threadId": "thread-1",
                "checkpointItemId": "cp-0",
                "projectLocation": loc,
            }),
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(repo.join("README.md")).unwrap(),
            "# Hello\n"
        );
        assert!(!repo.join("new_file.txt").exists());
        svc.clean_shutdown();
    }

    #[test]
    fn git_stage_and_revert_treat_file_paths_literally() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        fs::write(repo.join("file[1].txt"), "one").unwrap();
        fs::write(repo.join("file1.txt"), "two").unwrap();
        let (svc, _) = make_service(tmp.path());
        let payload = json!({ "projectLocation": posix_loc(&repo), "filePath": "file[1].txt" });
        let tracked = || {
            Command::new("git")
                .current_dir(&repo)
                .args(["ls-files", "-z"])
                .output()
                .unwrap()
                .stdout
        };
        svc.handle_git_stage(&payload).unwrap();
        assert_eq!(tracked(), b"README.md\0file[1].txt\0");
        svc.handle_git_stage(&json!({
            "projectLocation": posix_loc(&repo), "filePath": "file1.txt"
        }))
        .unwrap();
        svc.handle_git_unstage(&payload).unwrap();
        assert_eq!(tracked(), b"README.md\0file1.txt\0");
        svc.handle_git_revert(&payload).unwrap();
        assert!(!repo.join("file[1].txt").exists());
        assert_eq!(fs::read_to_string(repo.join("file1.txt")).unwrap(), "two");
        fs::write(repo.join("é🦀.txt"), "unicode").unwrap();
        svc.handle_git_revert(&json!({
            "projectLocation": posix_loc(&repo), "filePath": "é🦀.txt"
        }))
        .unwrap();
        assert!(!repo.join("é🦀.txt").exists());
        svc.clean_shutdown();
    }

    #[test]
    fn git_search_lists_unmerged_paths_once() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        fs::write(repo.join("conflict.txt"), "conflict").unwrap();
        let hash = Command::new("git")
            .current_dir(&repo)
            .args(["hash-object", "-w", "conflict.txt"])
            .output()
            .unwrap();
        assert!(hash.status.success());
        let hash = String::from_utf8(hash.stdout).unwrap();
        let mut index = Command::new("git")
            .current_dir(&repo)
            .args(["update-index", "--index-info"])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        for stage in 1..=3 {
            writeln!(
                index.stdin.as_mut().unwrap(),
                "100644 {} {stage}\tconflict.txt",
                hash.trim()
            )
            .unwrap();
        }
        drop(index.stdin.take());
        assert!(index.wait().unwrap().success());
        let (svc, _) = make_service(tmp.path());
        let loc: ProjectLocation = serde_json::from_value(posix_loc(&repo)).unwrap();
        let files = svc.build_file_search_index(&loc, true, &[]);
        let tree = svc.build_tree_search_index(&loc, true, &[]);
        assert_eq!(
            files
                .iter()
                .filter(|entry| entry.path == "conflict.txt")
                .count(),
            1
        );
        assert_eq!(
            tree.iter()
                .filter(|entry| entry.path == "conflict.txt")
                .count(),
            1
        );
        svc.clean_shutdown();
    }

    #[test]
    fn git_search_preserves_quoted_paths_and_filters_before_indexing() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(repo.join("dir/sub")).unwrap();
        init_git_repo(&repo);
        fs::write(repo.join("dir/sub/keep.rs"), "").unwrap();
        fs::write(repo.join("dir/sub/omit.txt"), "").unwrap();
        #[cfg(unix)]
        {
            fs::write(repo.join("dir/sub/with\nline.rs"), "").unwrap();
            fs::write(repo.join(r"dir/sub\keep.rs"), "").unwrap();
        }
        let (svc, _) = make_service(tmp.path());
        let loc: ProjectLocation = serde_json::from_value(posix_loc(&repo)).unwrap();
        let files = svc.build_file_search_index(&loc, true, &["**/*.txt".to_owned()]);
        assert_eq!(
            files
                .iter()
                .filter(|entry| entry.path == "dir/sub/keep.rs")
                .count(),
            1
        );
        assert!(!files.iter().any(|entry| entry.path.ends_with(".txt")));
        assert_eq!(
            files.iter().filter(|entry| entry.path == "dir/sub").count(),
            1
        );
        #[cfg(unix)]
        {
            assert!(
                files
                    .iter()
                    .any(|entry| entry.path == "dir/sub/with\nline.rs")
            );
            let tree = svc.build_tree_search_index(&loc, true, &[]);
            assert_eq!(
                tree.iter()
                    .filter(|entry| entry.path == "dir/sub/keep.rs")
                    .count(),
                1
            );
            assert!(
                tree.iter()
                    .any(|entry| entry.path == "dir/sub/with\nline.rs")
            );
        }
        svc.clean_shutdown();
    }

    #[test]
    fn search_ranks_unicode_paths_by_utf16_length_before_truncating() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        for name in ["xabc.rs", "xéé.rs", "x🦀.rs"] {
            fs::write(repo.join(name), "").unwrap();
        }
        let (svc, _) = make_service(tmp.path());
        for command in ["searchProjectFiles", "searchProjectTree"] {
            let result = svc
                .dispatch(
                    command,
                    &json!({
                        "projectLocation": posix_loc(&repo), "query": "X", "limit": 2
                    }),
                )
                .unwrap();
            let paths: Vec<_> = result["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["path"].as_str().unwrap())
                .collect();
            assert_eq!(paths, ["xéé.rs", "x🦀.rs"], "{command}");
        }
        svc.clean_shutdown();
    }

    #[test]
    fn compact_search_entries_preserve_file_and_directory_wire_shape() {
        for (path, name, is_dir, kind) in [
            ("src/é/🦀.rs", "🦀.rs", false, "file"),
            ("src/é", "é", true, "directory"),
            ("README", "README", false, "file"),
        ] {
            assert_eq!(
                json!(FileEntry::new(path.into(), is_dir)),
                json!({"path":path,"name":name,"type":kind})
            );
        }
    }

    #[test]
    fn natural_path_order_preserves_numeric_runs_and_unicode_boundaries() {
        use std::cmp::Ordering::{Equal, Less};
        for (a, b, expected) in [
            ("src/A2", "SRC/a2", Equal),
            ("src/A02", "src/a2", Less),
            ("00", "0", Less),
            ("a99999999999999999999", "a100000000000000000000", Less),
            ("x2/É10", "X2/é11", Less),
            ("K1", "K1", Equal),
            ("🦀0", "🦀0x", Less),
        ] {
            assert_eq!(natural_cmp_ignore_case(a, b), expected);
            assert_eq!(natural_cmp_ignore_case(b, a), expected.reverse());
        }
    }

    #[test]
    fn bounded_file_ranking_preserves_categories_and_natural_order() {
        let entries: Vec<_> = ["a/x", "bx", "X", "x/other", "x3", "x2", "x10", "xÉ/a"]
            .into_iter()
            .map(|path| FileEntry::new(path.into(), path == "X"))
            .collect();
        let expected = ["x2", "x3", "a/x", "x10", "X", "bx", "xÉ/a", "x/other"];
        for limit in 1..=entries.len() {
            let ranked = rank_file_entries(&entries, "X", limit);
            assert_eq!(
                ranked
                    .iter()
                    .map(|entry| entry.path.as_str())
                    .collect::<Vec<_>>(),
                expected[..limit]
            );
        }
    }

    #[test]
    fn empty_search_orders_the_entire_page_without_losing_later_matches() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        for i in 0..=MAX_FILE_SEARCH_RESULTS {
            fs::write(repo.join(format!("file{i}")), "").unwrap();
        }
        let (svc, _) = make_service(tmp.path());
        let loc: ProjectLocation = serde_json::from_value(posix_loc(&repo)).unwrap();
        let entries = svc.build_file_search_index(&loc, true, &[]);
        for (i, entry) in entries.iter().take(MAX_FILE_SEARCH_RESULTS).enumerate() {
            assert_eq!(entry.path, format!("file{i}"));
        }
        let last = format!("file{MAX_FILE_SEARCH_RESULTS}");
        assert_eq!(rank_file_entries(&entries, &last, 1)[0].path, last);
        svc.clean_shutdown();
    }

    #[test]
    fn invalidation_during_search_does_not_cache_stale_results() {
        let search = SearchCaches::new();
        let files = SearchIndexCache::get_or_build(&search.files, "project|files".into(), || {
            search.invalidate_prefix("project|");
            vec![FileEntry::new("gone.rs".into(), false)]
        });
        assert_eq!(files.len(), 1);
        assert!(search.files.lock().unwrap().get("project|files").is_none());
    }

    #[test]
    fn concurrent_cold_searches_share_one_build() {
        let cache = Mutex::new(SearchIndexCache::<u8>::new(Duration::from_secs(60)));
        let key = "project|files".to_owned();
        // Another caller finished scanning, but has yet to publish the shared result.
        let first = Arc::new(OnceLock::new());
        cache
            .lock()
            .unwrap()
            .in_flight
            .insert(key.clone(), Arc::downgrade(&first));
        let snapshot = first.get_or_init(|| Arc::from([1_u8]));
        let second = SearchIndexCache::get_or_build(&cache, key.clone(), || {
            panic!("duplicate search build")
        });
        assert!(Arc::ptr_eq(snapshot, &second));
        let mut index = cache.lock().unwrap();
        assert!(index.in_flight.is_empty());
        assert!(Arc::ptr_eq(snapshot, &index.get(&key).unwrap()));
    }

    #[test]
    fn search_snapshots_share_storage_and_survive_invalidation() {
        let mut cache = SearchIndexCache::new(Duration::from_secs(60));
        let snapshot: Arc<[FileEntry]> = vec![FileEntry::new("src/a.rs".into(), false)].into();
        cache.insert("project|files".to_owned(), Arc::clone(&snapshot));
        let Some(hit) = cache.get("project|files") else {
            panic!("missing cached snapshot");
        };
        assert!(Arc::ptr_eq(&snapshot, &hit));
        cache.invalidate_prefix("project|");
        assert!(cache.get("project|files").is_none());
        assert_eq!(hit[0].path, "src/a.rs");
    }

    #[test]
    fn ranked_selection_matches_stable_full_sort() {
        let scored: Vec<(usize, usize)> = (0..1000).map(|index| (index % 7, index)).collect();
        let compare =
            |a: &(usize, usize), b: &(usize, usize)| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1));
        let mut expected = scored.clone();
        expected.sort_by(compare);
        for limit in [0, 1, 50, 200, 1000, 1001] {
            let mut selected = scored.clone();
            select_ranked(&mut selected, limit, compare);
            assert_eq!(selected, expected[..limit.min(expected.len())]);
        }
    }

    #[test]
    #[ignore = "opt-in synthetic 100k-entry snapshot acquisition benchmark"]
    fn benchmark_search_snapshot_acquisition() {
        let entries: Vec<FileEntry> = (0..100_000)
            .map(|index| FileEntry::new(format!("src/group{}/file{index}.rs", index / 100), false))
            .collect();
        let snapshot: Arc<[FileEntry]> = entries.clone().into();
        let start = Instant::now();
        for _ in 0..20 {
            drop(std::hint::black_box(entries.clone()));
        }
        let deep_clone = start.elapsed();
        let start = Instant::now();
        for _ in 0..20 {
            drop(std::hint::black_box(Arc::clone(&snapshot)));
        }
        let shared = start.elapsed();
        eprintln!("20 acquisitions of 100k entries: deep clone {deep_clone:?}, shared {shared:?}");
    }

    #[test]
    fn concurrent_editor_saves_share_a_baseline_across_hard_links() {
        let tmp = TempDir::new().unwrap();
        let file = tmp.path().join("shared.txt");
        let alias = tmp.path().join("alias.txt");
        fs::write(&file, "original content").unwrap();
        fs::hard_link(&file, &alias).unwrap();
        fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(946684800))
            .unwrap();
        let baseline = metadata_mtime_ms(&fs::metadata(&file).unwrap());
        let (first, _) = make_service(tmp.path());
        let (second, _) = make_service(tmp.path());
        let barrier = std::sync::Barrier::new(2);
        let (a, b) = thread::scope(|scope| {
            let a = scope.spawn(|| {
                barrier.wait();
                first.write_editor_file_native(&file, "A", baseline, None)
            });
            barrier.wait();
            let b = second.write_editor_file_native(&alias, "B", baseline, None);
            (a.join().unwrap(), b)
        });
        let (winner, loser) = if a.is_ok() { ("A", b) } else { ("B", a) };
        assert_eq!(loser.unwrap_err(), FILE_SAVE_CONFLICT_MESSAGE);
        assert_eq!(fs::read_to_string(&file).unwrap(), winner);
        let refreshed = metadata_mtime_ms(&fs::metadata(&alias).unwrap());
        second
            .write_editor_file_native(&alias, "retry", refreshed, None)
            .unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "retry");
        first.clean_shutdown();
        second.clean_shutdown();
    }

    #[test]
    fn project_tree_search_write_read_and_traversal_rejection() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(repo.join("src")).unwrap();
        init_git_repo(&repo);
        fs::write(repo.join("src/main.rs"), "fn main() {}\n").unwrap();
        let (svc, _) = make_service(tmp.path());
        let loc = posix_loc(&repo);

        // Traversal rejection
        assert!(
            svc.dispatch(
                "listProjectTree",
                &json!({ "projectLocation": loc, "directoryPath": "../outside" }),
            )
            .is_err()
        );
        assert!(
            svc.dispatch(
                "readProjectFile",
                &json!({ "projectLocation": loc, "path": "../../etc/passwd" }),
            )
            .is_err()
        );
        assert!(
            svc.dispatch(
                "createProjectEntry",
                &json!({ "projectLocation": loc, "path": "../escape.txt", "type": "file" }),
            )
            .is_err()
        );

        let tree = svc
            .dispatch(
                "listProjectTree",
                &json!({ "projectLocation": loc, "directoryPath": "" }),
            )
            .unwrap();
        let names: Vec<&str> = tree["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|e| e["name"].as_str())
            .collect();
        assert!(names.contains(&"src"));
        assert!(names.contains(&"README.md"));
        assert!(!names.contains(&".git"));

        svc.dispatch(
            "createProjectEntry",
            &json!({ "projectLocation": loc, "path": "src/lib.rs", "type": "file" }),
        )
        .unwrap();
        let read_res = svc
            .dispatch(
                "readProjectFile",
                &json!({ "projectLocation": loc, "path": "src/lib.rs" }),
            )
            .unwrap();
        assert_eq!(read_res["status"], json!("ready"));
        let mtime = read_res["modifiedAtMs"].as_f64().unwrap();

        let write_res = svc
            .dispatch(
                "writeProjectFile",
                &json!({
                    "projectLocation": loc,
                    "path": "src/lib.rs",
                    "content": "pub fn hi() {}\n",
                    "baseModifiedAtMs": mtime,
                }),
            )
            .unwrap();
        assert!(write_res["modifiedAtMs"].as_f64().unwrap() >= 0.0);

        // Stale mtime conflict check
        let stale_err = svc
            .dispatch(
                "writeProjectFile",
                &json!({
                    "projectLocation": loc,
                    "path": "src/lib.rs",
                    "content": "overwrite",
                    "baseModifiedAtMs": 1.0,
                }),
            )
            .unwrap_err();
        assert_eq!(stale_err, FILE_SAVE_CONFLICT_MESSAGE);

        let search = svc
            .dispatch(
                "searchProjectTree",
                &json!({ "projectLocation": loc, "query": "lib", "limit": 10 }),
            )
            .unwrap();
        assert!(
            search["entries"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["path"] == json!("src/lib.rs"))
        );

        let files_search = svc
            .dispatch(
                "searchProjectFiles",
                &json!({ "projectLocation": loc, "query": "main", "limit": 10 }),
            )
            .unwrap();
        assert!(
            files_search["entries"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["path"] == json!("src/main.rs"))
        );

        let setup = svc
            .dispatch("detectSetupScript", &json!({ "projectLocation": loc }))
            .unwrap();
        assert_eq!(setup, json!({}));
        fs::write(repo.join("Cargo.lock"), "").unwrap();
        let setup_cargo = svc
            .dispatch("detectSetupScript", &json!({ "projectLocation": loc }))
            .unwrap();
        assert_eq!(setup_cargo["setupScript"], json!("cargo fetch"));
        svc.clean_shutdown();
    }

    #[test]
    fn packaged_host_finds_sibling_helpers_only_in_the_installed_layout() {
        let Some(target) = git_helper_target_id() else {
            return;
        };
        let root = TempDir::new().unwrap();
        let resources = root.path().join("release").join("resources");
        let binary = Path::new(target).join("poracode-hostd");
        assert_eq!(
            packaged_wsl_helpers(&resources.join("hostd").join(&binary)),
            Some(resources.join("wsl-helpers"))
        );
        assert!(packaged_wsl_helpers(&resources.join("other").join(&binary)).is_none());
        let bundle = root.path().join("Poracode Nightly.app/Contents/Resources");
        assert_eq!(
            packaged_wsl_helpers(&bundle.join("hostd").join(&binary)),
            cfg!(target_os = "macos").then(|| bundle.join("wsl-helpers"))
        );
        assert!(packaged_wsl_helpers(&Path::new("target/Resources/hostd").join(&binary)).is_none());
        assert!(packaged_wsl_helpers(&Path::new("target").join("hostd").join(binary)).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn watcher_unrelated_unicode_paths_do_not_split_utf8() {
        let base = Path::new(r"C:\a");
        let other = Path::new(r"C:\é\file");
        assert_eq!(relative_watch_name(base, other), None);
        assert!(!path_starts_with_norm(other, base));
        assert_eq!(
            relative_watch_name(base, Path::new(r"c:\A\é")),
            Some("é".into())
        );
    }

    #[test]
    fn watcher_routes_nested_and_shared_paths_until_last_unwatch() {
        let tmp = TempDir::new().unwrap();
        let base = strip_windows_verbatim(&fs::canonicalize(tmp.path()).unwrap());
        let root = base.join("root");
        let nested = root.join("nested");
        let external = base.join("external");
        let replacement = base.join("replacement");
        fs::create_dir_all(&nested).unwrap();
        fs::create_dir(&external).unwrap();
        fs::create_dir(&replacement).unwrap();
        for path in [&root, &nested] {
            fs::write(path.join(".git"), format!("gitdir: {}", external.display())).unwrap();
        }
        let mut actor = WatcherActor::new(
            Arc::new(EventBus::new()),
            notify::recommended_watcher(|_| {}).unwrap(),
        );
        let parent = WatchTargetKey::Project("parent".into());
        let child = WatchTargetKey::Project("child".into());
        actor.insert_target(parent.clone(), "parent".into(), None, &root);
        actor.insert_target(child.clone(), "child".into(), None, &nested);
        actor.sync_paths();
        let change =
            |path| Event::new(EventKind::Modify(notify::event::ModifyKind::Any)).add_path(path);
        actor.handle_event(change(nested.join("node_modules/pkg/file")));
        assert!(actor.next_deadline().is_none());
        let source = nested.join("src/file");
        #[cfg(windows)]
        let source = PathBuf::from(source.as_os_str().to_ascii_uppercase());
        actor.handle_event(change(source));
        let first = actor.next_deadline().unwrap();
        actor.handle_event(change(external.join("HEAD")));
        for key in [&parent, &child] {
            let pending = &actor.targets[key].pending;
            assert_eq!(pending[&WatchScope::Tree], first);
            assert!(pending.contains_key(&WatchScope::Git));
        }
        fs::write(
            nested.join(".git"),
            format!("gitdir: {}", replacement.display()),
        )
        .unwrap();
        actor.handle_event(change(nested.join(".git")));
        assert_eq!(actor.routes[&watch_route(&external)], vec![parent.clone()]);
        assert_eq!(
            actor.routes[&watch_route(&replacement)],
            vec![child.clone()]
        );
        actor.remove_target(&parent);
        assert!(!actor.routes.contains_key(&watch_route(&external)));
        let now = Instant::now();
        let later = now + Duration::from_secs(60);
        let pending = &mut actor.targets.get_mut(&child).unwrap().pending;
        pending.insert(WatchScope::Tree, now);
        pending.insert(WatchScope::Git, later);
        actor.pending_targets.insert(child.clone());
        actor.pending_at = Some(now);
        actor.flush_due(&SearchCaches::new());
        assert_eq!(actor.next_deadline(), Some(later));
        assert_eq!(actor.targets[&child].pending.len(), 1);
        assert_eq!(actor.targets[&child].pending[&WatchScope::Git], later);
        actor.remove_target(&child);
        assert!(actor.routes.is_empty());
        assert!(actor.next_deadline().is_none());
    }

    #[test]
    fn watcher_rescan_refreshes_git_paths_without_losing_pending_changes() {
        let tmp = TempDir::new().unwrap();
        let base = strip_windows_verbatim(&fs::canonicalize(tmp.path()).unwrap());
        let root = base.join("repo");
        let old_git = base.join("old-git");
        let new_git = base.join("new-git");
        for dir in [&root, &old_git, &new_git] {
            fs::create_dir(dir).unwrap();
        }
        fs::write(root.join(".git"), format!("gitdir: {}", old_git.display())).unwrap();
        let mut actor = WatcherActor::new(
            Arc::new(EventBus::new()),
            notify::recommended_watcher(|_| {}).unwrap(),
        );
        let key = WatchTargetKey::Project("project".into());
        actor.insert_target(key.clone(), "project".into(), None, &root);
        actor.sync_paths();
        actor.handle_event(
            Event::new(EventKind::Modify(notify::event::ModifyKind::Any))
                .add_path(root.join("source.rs")),
        );
        let deadline = actor.next_deadline().unwrap();
        fs::write(root.join(".git"), format!("gitdir: {}", new_git.display())).unwrap();

        // Overflow and notify errors both enter through mark_all_rescan.
        actor.mark_all_rescan();
        assert_eq!(actor.targets[&key].git_dirs, vec![new_git.clone()]);
        assert!(!actor.routes.contains_key(&watch_route(&old_git)));
        assert_eq!(actor.routes[&watch_route(&new_git)], vec![key.clone()]);
        assert!(actor.rebuild);
        assert_eq!(actor.next_deadline(), Some(deadline));
        assert!(actor.targets[&key].pending.contains_key(&WatchScope::Tree));
        assert!(actor.targets[&key].pending.contains_key(&WatchScope::Git));
    }

    #[test]
    fn watcher_repeated_project_watch_preserves_pending_changes() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("repo");
        fs::create_dir(&root).unwrap();
        let watcher = notify::recommended_watcher(|_| {}).unwrap();
        let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
        let key = WatchTargetKey::Project("project".into());
        actor.insert_target(key.clone(), "project".into(), None, &root);
        let root = actor.targets[&key].root.clone();
        actor.handle_event(
            Event::new(EventKind::Modify(notify::event::ModifyKind::Any))
                .add_path(root.join("src.rs")),
        );
        let deadline = actor.next_deadline().unwrap();
        fs::create_dir(root.join(".git")).unwrap();
        actor.insert_target(key.clone(), "project".into(), None, &root);
        assert_eq!(actor.targets[&key].git_dirs, vec![root.join(".git")]);
        assert!(actor.targets[&key].pending.contains_key(&WatchScope::Git));
        assert_eq!(actor.next_deadline(), Some(deadline));
        assert!(actor.targets[&key].pending.contains_key(&WatchScope::Tree));
        assert!(actor.pending_targets.contains(&key));
    }

    #[test]
    fn git_index_event_refreshes_search_for_force_added_files() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir(&repo).unwrap();
        init_git_repo(&repo);
        fs::write(repo.join(".gitignore"), "hidden.txt\n").unwrap();
        fs::write(repo.join("hidden.txt"), "hidden").unwrap();
        let (svc, bus) = make_service(tmp.path());
        let mut actor = WatcherActor::new(bus, notify::recommended_watcher(|_| {}).unwrap());
        actor.handle_command(WatcherCommand::WatchProject {
            project_id: "project".into(),
            location: serde_json::from_value(posix_loc(&repo)).unwrap(),
            ack: mpsc::sync_channel(1).0,
        });
        let query = json!({"projectLocation": posix_loc(&repo), "query": "hidden.txt"});
        let matches = || {
            [
                svc.handle_search_project_files(&query).unwrap(),
                svc.handle_search_project_tree(&query).unwrap(),
            ]
            .map(|result| result["entries"].as_array().unwrap().len())
        };
        assert_eq!(matches(), [0, 0]);
        assert!(
            Command::new("git")
                .current_dir(&repo)
                .args(["add", "-f", "hidden.txt"])
                .output()
                .unwrap()
                .status
                .success()
        );

        let key = WatchTargetKey::Project("project".into());
        let index = actor.targets[&key].root.join(".git/index");
        actor.handle_event(
            Event::new(EventKind::Modify(notify::event::ModifyKind::Any)).add_path(index),
        );
        let pending = &mut actor.targets.get_mut(&key).unwrap().pending;
        assert_eq!(pending.len(), 1);
        let now = Instant::now();
        *pending.get_mut(&WatchScope::Git).unwrap() = now;
        actor.pending_at = Some(now);
        actor.flush_due(&svc.watcher.search);
        assert_eq!(matches(), [1, 1]);
        svc.clean_shutdown();
    }

    #[test]
    fn watcher_flush_only_visits_pending_targets() {
        let tmp = TempDir::new().unwrap();
        let watcher = notify::recommended_watcher(|_| {}).unwrap();
        let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
        let mut changed = PathBuf::new();
        let mut changed_key = None;
        for index in 0..128 {
            let root = tmp.path().join(format!("worktree-{index}"));
            fs::create_dir(&root).unwrap();
            let key = WatchTargetKey::Project(format!("project-{index}"));
            actor.insert_target(key.clone(), format!("project-{index}"), None, &root);
            if index == 0 {
                changed = fs::canonicalize(root)
                    .map(|p| strip_windows_verbatim(&p))
                    .unwrap();
                changed_key = Some(key);
            }
        }
        let key = changed_key.unwrap();
        actor.handle_event(
            Event::new(EventKind::Modify(notify::event::ModifyKind::Any))
                .add_path(changed.join("file")),
        );
        assert_eq!(actor.pending_targets.len(), 1);
        assert!(actor.pending_targets.contains(&key));
        let now = Instant::now();
        actor
            .targets
            .get_mut(&key)
            .unwrap()
            .pending
            .insert(WatchScope::Tree, now);
        actor.pending_at = Some(now);
        actor.flush_due(&SearchCaches::new());
        assert!(actor.pending_targets.is_empty());
        assert!(
            actor
                .targets
                .values()
                .all(|target| target.pending.is_empty())
        );

        actor.mark_targets_dirty();
        assert_eq!(actor.pending_targets.len(), 128);
        actor.remove_target(&key);
        assert_eq!(actor.pending_targets.len(), 127);
    }

    #[test]
    #[ignore = "manual watcher hot-path microbenchmark"]
    fn watcher_event_routing_microbenchmark() {
        let tmp = TempDir::new().unwrap();
        let base = strip_windows_verbatim(&fs::canonicalize(tmp.path()).unwrap());
        let watcher = notify::recommended_watcher(|_| {}).unwrap();
        let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
        let search = SearchCaches::new();
        let mut ignored = Vec::new();
        let mut normal = Vec::new();
        let mut external_git = Vec::new();
        let event =
            |path| Event::new(EventKind::Modify(notify::event::ModifyKind::Any)).add_path(path);
        for index in 0..128 {
            let parent = base.join(format!("project-{}", index / 2));
            let root = if index % 2 == 0 {
                parent
            } else {
                parent.join("nested")
            };
            let common = base.join(format!("git-{index}"));
            let git_dir = common.join("worktrees").join("work");
            fs::create_dir_all(&root).unwrap();
            fs::create_dir_all(&git_dir).unwrap();
            fs::write(root.join(".git"), format!("gitdir: {}", git_dir.display())).unwrap();
            fs::write(git_dir.join("commondir"), "../..").unwrap();
            let id = format!("project-{index}");
            actor.insert_target(WatchTargetKey::Project(id.clone()), id, None, &root);
            ignored.push(event(
                root.join("node_modules").join("pkg").join("index.js"),
            ));
            normal.push(event(root.join("src").join("main.rs")));
            external_git.push(event(common.join("refs").join("heads").join("main")));
        }
        assert_eq!(actor.targets.len(), 128);
        assert!(
            actor
                .targets
                .values()
                .all(|target| target.git_dirs.len() == 2)
        );
        actor.sync_paths();
        for (name, events) in [
            ("ignored", ignored),
            ("normal", normal),
            ("external-git", external_git),
        ] {
            let count = events.len();
            let start = Instant::now();
            for event in events {
                actor.handle_event(event);
                actor.flush_due(&search);
                std::hint::black_box(actor.next_deadline());
            }
            eprintln!("128 targets, {count} {name} events: {:?}", start.elapsed());
        }
    }

    #[test]
    fn watcher_batch_worktrees_promote_and_demote_roots() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("repo");
        let child = root.join("child");
        fs::create_dir_all(&child).unwrap();
        let root = strip_windows_verbatim(&fs::canonicalize(root).unwrap());
        let child = strip_windows_verbatim(&fs::canonicalize(child).unwrap());
        let watcher = notify::recommended_watcher(|_| {}).unwrap();
        let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
        let parent_key = WatchTargetKey::Project("parent".into());
        actor.insert_target(parent_key.clone(), "parent".into(), None, &root);
        actor.insert_target(
            WatchTargetKey::Project("child".into()),
            "child".into(),
            None,
            &child,
        );
        actor.sync_paths();
        assert!(actor.registered.contains(&root));
        assert!(!actor.registered.contains(&child));
        actor.remove_target(&parent_key);
        actor.sync_paths();
        assert!(actor.registered.contains(&child));
        actor.insert_target(parent_key.clone(), "parent".into(), None, &root);
        actor.sync_paths();
        assert!(actor.registered.contains(&root));
        assert!(!actor.registered.contains(&child));
        actor.remove_target(&parent_key);
        actor.remove_target(&WatchTargetKey::Project("child".into()));

        let paths: Vec<String> = (0..128)
            .map(|index| {
                let path = tmp.path().join(format!("worktree-{index}"));
                fs::create_dir(&path).unwrap();
                strip_windows_verbatim(&fs::canonicalize(path).unwrap())
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        let (ack, received) = mpsc::sync_channel(1);
        let start = Instant::now();
        actor.handle_command(WatcherCommand::WatchWorktrees {
            project_id: "batch".into(),
            worktree_paths: paths,
            ack,
        });
        let add = start.elapsed();
        received.recv().unwrap();
        assert_eq!(actor.targets.len(), 128);
        assert_eq!(actor.registered.len(), 128);
        let start = Instant::now();
        actor.handle_command(WatcherCommand::UnwatchProject {
            project_id: "batch".into(),
        });
        let remove = start.elapsed();
        assert!(actor.targets.is_empty());
        assert!(actor.registered.is_empty());
        assert!(actor.path_refs.is_empty());
        assert!(actor.retry_at.is_none());
        eprintln!("128 worktrees: add {add:?}, remove {remove:?}");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn wsl_watch_staging_rejects_changed_source_and_cache() {
        let home = tempfile::tempdir().expect("home");
        let binary = home.path().join("source with spaces");
        fs::write(&binary, "#!/bin/sh\nprintf '%s' \"$1\"\n").expect("watch helper");
        let (_, digest) = super::super::wsl::sha256_file_hex(&binary).expect("hash");
        let run = || {
            Command::new("/bin/sh")
                .env("HOME", home.path())
                .arg("-c")
                .arg(format!(
                    "wslpath() {{ printf '%s' \"$3\"; }}\n{}",
                    super::WSL_WATCH_START
                ))
                .arg("watch-test")
                .arg(&binary)
                .arg(&digest)
                .arg(&binary)
                .arg(&digest)
                .output()
                .expect("launch")
        };
        let cache = home
            .path()
            .join(".poracode/wsl-helpers")
            .join(&digest)
            .join("poracode-wslexec");
        let first = run();
        assert!(
            first.status.success(),
            "{}",
            String::from_utf8_lossy(&first.stderr)
        );
        assert_eq!(first.stdout, b"--watch-v1");
        fs::write(&binary, "#!/bin/sh\necho changed\n").expect("change source");
        assert_eq!(run().stdout, b"--watch-v1");
        fs::write(&cache, "#!/bin/sh\necho changed\n").expect("change cache");
        assert!(!run().status.success());
        fs::remove_file(&cache).expect("remove fixture cache");
        assert!(!run().status.success());
        assert!(!cache.exists());
        fs::write(&binary, "#!/bin/sh\nprintf '%s' \"$1\"\n").expect("restore source");
        fs::write(&cache, "damaged").expect("bad cached copy");
        assert_eq!(run().stdout, b"--watch-v1");
        assert_eq!(
            fs::read(&cache).expect("cache"),
            fs::read(&binary).expect("source")
        );
        fs::remove_file(&cache).expect("remove cache");
        std::os::unix::fs::symlink(&binary, &cache).expect("aliased cache");
        assert!(!run().status.success());
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires Ubuntu WSL and PORACODE_WSL_HELPERS_DIR with a Linux wslexec helper"]
    fn wsl_watcher_large_project_and_external_worktree() {
        struct Fixture(String);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = Command::new("wsl.exe")
                    .args([
                        "-d",
                        "Ubuntu",
                        "--exec",
                        "python3",
                        "-c",
                        "import shutil,sys; shutil.rmtree(sys.argv[1], ignore_errors=True)",
                        &self.0,
                    ])
                    .status();
            }
        }
        let fixture = Fixture(format!("/tmp/poracode-watch-test-{}", Uuid::new_v4()));
        let root = format!("{}/project", fixture.0);
        let worktree = format!("{}/external", fixture.0);
        let script = "import os,sys,time; base=sys.argv[1]; root=base+'/project'; os.makedirs(root); os.makedirs(base+'/external'); t=time.monotonic(); [os.makedirs(root+'/d'+str(i)) for i in range(100)]; [(open(root+'/d'+str(i//1000)+'/f'+str(i),'w').close()) for i in range(100000)]; print('fixture seconds',time.monotonic()-t)";
        let output = Command::new("wsl.exe")
            .args([
                "-d", "Ubuntu", "--exec", "python3", "-c", script, &fixture.0,
            ])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        eprintln!("{}", String::from_utf8_lossy(&output.stdout));
        let bus = Arc::new(EventBus::new());
        let (_, rx) = bus.subscribe_v3(true);
        let watcher = super::WatcherCoordinator::new(bus);
        watcher.watch_project(
            "wsl-test",
            super::ProjectLocation::Wsl {
                distro: "Ubuntu".into(),
                linux_path: root.clone(),
                unc_path: format!(r"\\wsl.localhost\Ubuntu{}", root.replace('/', r"\")),
                remote_server_id: None,
            },
        );
        watcher.watch_worktrees("wsl-test", vec![worktree.clone()]);
        let deadline = Instant::now() + Duration::from_secs(60);
        let mut project_ready = false;
        let mut worktree_ready = false;
        while Instant::now() < deadline && !(project_ready && worktree_ready) {
            if let Ok(BusMessage::Desktop(_, ev)) = rx.recv_timeout(Duration::from_millis(200))
                && ev["type"] == json!("project-tree-changed")
                && ev["wslWatch"] == "native-v1"
            {
                if ev.get("worktreePath").is_some() {
                    worktree_ready = ev["worktreePath"] == worktree;
                } else {
                    project_ready = true;
                }
            }
        }
        assert!(
            project_ready && worktree_ready,
            "WSL watches did not initialize"
        );
        for (path, is_worktree) in [
            (format!("{root}/d20/f20999"), false),
            (format!("{root}/d99/f99999"), false),
            (format!("{worktree}/changed"), true),
        ] {
            let start = Instant::now();
            let status = Command::new("wsl.exe")
                .args([
                    "-d",
                    "Ubuntu",
                    "--exec",
                    "python3",
                    "-c",
                    "import sys; open(sys.argv[1],'a').write('change')",
                    &path,
                ])
                .status()
                .unwrap();
            assert!(status.success());
            let deadline = Instant::now() + Duration::from_secs(15);
            let mut found = false;
            while Instant::now() < deadline {
                if let Ok(BusMessage::Desktop(_, ev)) = rx.recv_timeout(Duration::from_millis(200))
                    && ev["type"] == json!("project-tree-changed")
                    && ev["wslWatch"] == "native-v1"
                    && ev.get("worktreePath").is_some() == is_worktree
                {
                    found = true;
                    break;
                }
            }
            assert!(found, "missing change for {path}");
            eprintln!("change {path}: {:?}", start.elapsed());
        }
        {
            let watches = watcher.wsl_watches.lock().unwrap();
            let project = watches.get("wsl-test").unwrap();
            project
                .child
                .lock()
                .unwrap()
                .as_mut()
                .unwrap()
                .kill()
                .unwrap();
        }
        for expected in ["unavailable", "native-v1"] {
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                let message = rx
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .expect("WSL watcher recovery");
                if let BusMessage::Desktop(_, event) = message
                    && event["type"] == "project-tree-changed"
                    && event.get("worktreePath").is_none()
                    && event["wslWatch"] == expected
                {
                    break;
                }
            }
        }
        let start = Instant::now();
        watcher.shutdown();
        assert!(
            start.elapsed() < Duration::from_secs(15),
            "shutdown took {:?}",
            start.elapsed()
        );
        eprintln!("shutdown: {:?}", start.elapsed());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn watcher_reattaches_recreated_root_and_releases_it() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("repo");
        fs::create_dir(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let (tx, rx) = mpsc::channel();
        let watcher = notify::recommended_watcher(move |event| {
            let _ = tx.send(event);
        })
        .unwrap();
        let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
        let key = WatchTargetKey::Project("project".into());
        actor.insert_target(key.clone(), "project".into(), None, &root);
        actor.sync_paths();
        assert!(actor.registered.contains(&root));

        fs::rename(&root, tmp.path().join("moved")).unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while actor.retry_at.is_none() {
            let event: notify::Result<Event> = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap();
            actor.handle_event(event.unwrap());
        }
        actor.retry_at = Some(Instant::now());
        actor.retry_due();
        assert!(actor.retry_at.is_some());
        fs::create_dir(&root).unwrap();
        actor.retry_at = Some(Instant::now());
        actor.retry_due();
        assert!(actor.registered.contains(&root));
        assert!(actor.retry_at.is_none());

        let file = root.join("new.txt");
        fs::write(&file, "new").unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let event: notify::Result<Event> = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap();
            if event.unwrap().paths.contains(&file) {
                break;
            }
        }
        actor.remove_target(&key);
        actor.sync_paths();
        assert!(actor.registered.is_empty());
        assert!(actor.path_refs.is_empty());
        assert!(actor.retry_at.is_none());
    }

    #[test]
    fn watcher_retries_failed_registration_only_while_referenced() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("missing");
        let watcher = notify::recommended_watcher(|_| {}).unwrap();
        let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
        let key = WatchTargetKey::Project("missing".into());
        actor.add_path(&root, &key);
        actor.sync_paths();
        assert!(actor.retry_at.is_some());
        fs::create_dir(&root).unwrap();
        actor.retry_at = Some(Instant::now());
        actor.retry_due();
        assert!(actor.registered.contains(&root));
        assert!(actor.retry_at.is_none());
        actor.remove_path(&root, &key);
        actor.sync_paths();
        assert!(actor.registered.is_empty());
        assert!(actor.retry_at.is_none());
    }

    #[test]
    fn watcher_rescans_recovered_roots_even_while_another_root_is_missing() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("repo");
        fs::create_dir(&root).unwrap();
        let root = strip_windows_verbatim(&fs::canonicalize(root).unwrap());
        let missing = tmp.path().join("missing");
        let watcher = notify::recommended_watcher(|_| {}).unwrap();
        let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
        let key = WatchTargetKey::Project("project".into());
        actor.insert_target(key.clone(), "project".into(), None, &root);
        actor.add_path(&missing, &key);
        actor.request_rebuild();
        actor.retry_at = Some(Instant::now());
        actor.retry_due();
        assert!(actor.registered.contains(&root));
        assert!(actor.retry_at.is_some());
        assert!(!actor.targets.get(&key).unwrap().pending.is_empty());

        actor.targets.get_mut(&key).unwrap().pending.clear();
        actor.retry_at = Some(Instant::now());
        actor.retry_due();
        assert!(actor.targets.get(&key).unwrap().pending.is_empty());
        actor.remove_path(&missing, &key);
        actor.sync_paths();
        assert!(actor.retry_at.is_none());
        assert_eq!(actor.retry_delay, Duration::from_millis(250));
    }

    #[test]
    fn watcher_publishes_tree_and_git_events_and_clean_shutdown() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        let (svc, bus) = make_service(tmp.path());
        let (_conn_id, rx) = bus.subscribe_v3(true);
        let loc = posix_loc(&repo);

        svc.dispatch(
            "gitWatchProject",
            &json!({ "projectId": "proj-1", "projectLocation": loc }),
        )
        .unwrap();

        let search = |command| {
            let response = svc
                .dispatch(
                    command,
                    &json!({"projectLocation":loc, "query":"watched.txt"}),
                )
                .unwrap();
            response["entries"]
                .as_array()
                .unwrap()
                .iter()
                .any(|entry| entry["path"] == "watched.txt")
        };
        assert!(!search("searchProjectTree"));
        assert!(!search("searchProjectFiles"));
        fs::write(repo.join("watched.txt"), "hello").unwrap();

        let deadline = Instant::now() + Duration::from_secs(3);
        let mut saw_tree = false;
        while Instant::now() < deadline && !saw_tree {
            if let Ok(BusMessage::Desktop(_, ev)) = rx.recv_timeout(Duration::from_millis(200))
                && ev["type"] == json!("project-tree-changed")
                && ev["projectId"] == json!("proj-1")
            {
                saw_tree = true;
            }
        }
        assert!(saw_tree, "expected project-tree-changed event from watcher");
        assert!(search("searchProjectTree"));
        assert!(search("searchProjectFiles"));

        // Trigger a commit so .git/refs/heads/main updates -> git-changed
        let out = Command::new("git")
            .args(["add", "watched.txt"])
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(out.status.success());
        let out2 = Command::new("git")
            .args(["commit", "-m", "watched commit"])
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(out2.status.success());

        let deadline2 = Instant::now() + Duration::from_secs(3);
        let mut saw_git = false;
        while Instant::now() < deadline2 && !saw_git {
            if let Ok(BusMessage::Desktop(_, ev)) = rx.recv_timeout(Duration::from_millis(200))
                && ev["type"] == json!("git-changed")
                && ev["projectId"] == json!("proj-1")
            {
                saw_git = true;
            }
        }
        assert!(saw_git, "expected git-changed event from watcher");

        svc.dispatch("gitUnwatchProject", &json!({ "projectId": "proj-1" }))
            .unwrap();
        svc.clean_shutdown();
        svc.clean_shutdown();
    }

    #[test]
    fn watcher_shares_live_status_until_last_remote_disconnects() {
        use crate::events::BusMessage;
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        let (svc, bus) = make_service(tmp.path());
        let svc = Arc::new(svc);
        let db = Arc::new(crate::db::EmbeddedDb::open(&tmp.path().join("db.sqlite")).unwrap());
        db.upsert_project(&json!({"id":"p","name":"Project","location":posix_loc(&repo),"createdAt":"2026-01-01T00:00:00.000Z"}),0,&bus).unwrap();
        svc.enable_live_git(db);
        let (a, first) = bus.subscribe_v3(false);
        let (b, second) = bus.subscribe_v3(false);
        let (_, desktop) = bus.subscribe_v3(true);
        let interest = vec![json!({"kind":"target","projectId":"p"})];
        let next = |rx: &Receiver<BusMessage>| {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                if let BusMessage::Shared(_, e) = rx
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .unwrap()
                    && e["type"] == "remote-git-state"
                {
                    return e;
                }
            }
        };
        let host = crate::remote_profile::identity(tmp.path(), "test").unwrap()["desktopId"]
            .as_str()
            .unwrap()
            .to_owned();
        let key = format!("target\0{}:{host}\x001:p\x000:", host.len());
        let status = |e: &Value| e["patch"]["targets"][&key]["status"].clone();
        bus.record_git_interests(&a, interest.clone());
        bus.record_git_interests(&b, interest.clone());
        let initial = next(&first);
        assert_eq!(status(&initial)["branch"], "main");
        assert!(Arc::ptr_eq(&initial, &next(&second)));
        assert!(Arc::ptr_eq(&initial, &next(&desktop)));
        fs::write(repo.join("README.md"), "edit\n").unwrap();
        let edit = next(&first);
        assert!(Arc::ptr_eq(&edit, &next(&second)));
        assert_eq!(status(&edit)["unstaged"][0]["path"], "README.md");
        assert!(edit["patch"]["revision"].as_u64() > initial["patch"]["revision"].as_u64());
        // A file-only update never retransmits the Git list.
        bus.publish(json!({"type":"project-tree-changed","projectId":"p","gitChanged":false}));
        let files = next(&first);
        assert_eq!(files["patch"]["treeChanged"]["projectId"], "p");
        assert!(files["patch"].get("targets").is_none());
        assert!(Arc::ptr_eq(&files, &next(&second)));
        bus.publish(json!({"type":"git-changed","projectId":"p"}));
        assert!(first.recv_timeout(Duration::from_millis(500)).is_err());
        bus.unsubscribe(&a);
        assert!(
            Command::new("git")
                .args(["add", "README.md"])
                .current_dir(&repo)
                .status()
                .unwrap()
                .success()
        );
        let stage = next(&second);
        assert_eq!(status(&stage)["staged"][0]["path"], "README.md");
        let local = json!({"projectId":"p","projectLocation":posix_loc(&repo)});
        svc.dispatch("gitWatchProject", &local).unwrap();
        bus.unsubscribe(&b);
        let until = Instant::now() + Duration::from_secs(3);
        while !svc.watches.lock().unwrap().remote.is_empty() {
            assert!(Instant::now() < until);
            thread::sleep(Duration::from_millis(10));
        }
        assert!(svc.watches.lock().unwrap().registered.contains_key("p"));
        svc.dispatch("gitUnwatchProject", &local).unwrap();
        let until = Instant::now() + Duration::from_secs(3);
        while !svc.watches.lock().unwrap().registered.is_empty() {
            assert!(Instant::now() < until);
            thread::sleep(Duration::from_millis(10));
        }
        fs::write(repo.join("README.md"), "unobserved\n").unwrap();
        assert!(second.recv_timeout(Duration::from_millis(500)).is_err());
        let (c, reconnected) = bus.subscribe_v3(false);
        bus.record_git_interests(&c, interest);
        let latest = next(&reconnected);
        assert_eq!(status(&latest)["unstaged"][0]["path"], "README.md");
        bus.unsubscribe(&c);
        svc.clean_shutdown();
    }

    #[test]
    fn watcher_does_not_confirm_missing_roots_or_partial_checkouts() {
        let tmp = TempDir::new().unwrap();
        let (svc, _) = make_service(tmp.path());
        let repo = tmp.path().join("repo");
        fs::create_dir_all(repo.join("nested")).unwrap();
        init_git_repo(&repo);
        for name in ["missing", "nested"] {
            let location = posix_loc(&repo.join(name));
            assert!(
                svc.dispatch(
                    "gitWatchProject",
                    &json!({"projectId":name, "projectLocation":location})
                )
                .is_err()
            );
        }
        svc.clean_shutdown();
    }

    #[test]
    fn watcher_ignores_noisy_paths_and_emits_nothing_when_idle() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
        // An initial commit can start background Git maintenance and lock
        // refs while the test is measuring the absence of metadata changes.
        assert!(
            Command::new("git")
                .args(["init", "-q"])
                .current_dir(&repo)
                .status()
                .unwrap()
                .success()
        );
        fs::create_dir_all(repo.join(".git/worktrees/topic")).unwrap();
        // FSEvents can replay setup on the first mutation and can batch
        // delivery past the idle window. Observe a sibling marker before
        // registration and after the ignored writes, without draining the
        // project's event receiver or introducing changes under its root.
        #[cfg(target_os = "macos")]
        let sync_events = {
            let (tx, rx) = mpsc::channel();
            let mut fence = notify::recommended_watcher(move |event: notify::Result<Event>| {
                let _ = tx.send(event);
            })
            .unwrap();
            fence
                .watch(tmp.path(), RecursiveMode::NonRecursive)
                .unwrap();
            let parent = tmp.path();
            move |marker: &str| {
                let _keep_watching = &fence;
                fs::write(parent.join(marker), "ready").unwrap();
                let deadline = Instant::now() + Duration::from_secs(3);
                loop {
                    let event = rx
                        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                        .expect("missing filesystem marker")
                        .unwrap();
                    if event.paths.iter().any(|p| p.ends_with(marker)) {
                        break;
                    }
                }
            }
        };
        #[cfg(target_os = "macos")]
        sync_events("setup-complete");
        let (svc, bus) = make_service(tmp.path());
        let (_conn_id, rx) = bus.subscribe_v3(true);
        let loc = posix_loc(&repo);

        svc.dispatch(
            "gitWatchProject",
            &json!({ "projectId": "proj-noise", "projectLocation": loc }),
        )
        .unwrap();

        fs::write(repo.join("node_modules/pkg/index.js"), "console.log(1);").unwrap();
        fs::write(repo.join(".git/index.lock"), "lock").unwrap();
        for dir in [".git", ".git/worktrees/topic"] {
            let cookies = repo.join(dir).join("fsmonitor--daemon/cookies");
            fs::create_dir_all(&cookies).unwrap();
            fs::write(cookies.join("123-4"), "").unwrap();
            fs::remove_file(cookies.join("123-4")).unwrap();
        }

        #[cfg(target_os = "macos")]
        sync_events("writes-complete");
        let idle_deadline = Instant::now() + Duration::from_millis(450);
        while Instant::now() < idle_deadline {
            if let Ok(BusMessage::Desktop(_, ev)) = rx.recv_timeout(Duration::from_millis(50)) {
                let kind = ev["type"].as_str().unwrap_or("");
                assert!(
                    kind != "project-tree-changed" && kind != "git-changed",
                    "unexpected watcher event for ignored/idle repo: {ev}"
                );
            }
        }

        // gitWatchProject acknowledges registration. Exercise both scopes
        // after the quiet assertion so marker writes cannot pollute it.
        fs::write(repo.join("ready.txt"), "ready").unwrap();
        fs::write(repo.join(".git/ORIG_HEAD"), "ready").unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut tree = false;
        let mut git = false;
        while !(tree && git) {
            let event = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("watcher did not publish both readiness events");
            if let BusMessage::Desktop(_, ev) = event {
                tree |= ev["type"] == "project-tree-changed";
                git |= ev["type"] == "git-changed";
            }
        }

        svc.dispatch("gitUnwatchProject", &json!({ "projectId": "proj-noise" }))
            .unwrap();
        svc.clean_shutdown();
    }

    #[test]
    fn clone_sources_are_never_read_as_options() {
        let tmp = TempDir::new().unwrap();
        let (svc, _) = make_service(tmp.path());
        let clone = |source: Value| {
            let payload = json!({ "parentLocation": posix_loc(tmp.path()), "name": "copy", "source": source });
            svc.dispatch("cloneRepo", &payload).unwrap_err()
        };
        // Without the separator git reports an unknown option instead.
        let refused = clone(json!({ "kind": "url", "url": "--no-such-option" }));
        assert!(refused.contains("does not exist"), "{refused}");
        let refused = clone(json!({ "kind": "github", "nameWithOwner": "--help" }));
        assert!(refused.contains("not valid"), "{refused}");
    }

    #[test]
    fn experiments_snapshot_stats_and_removal() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        let (svc, _) = make_service(tmp.path());
        let loc = posix_loc(&repo);

        let base_commit = exec_git(
            &ProjectLocation::Posix {
                path: repo.to_string_lossy().into_owned(),
                remote_server_id: None,
            },
            &["rev-parse", "HEAD"],
        )
        .unwrap()
        .trim()
        .to_owned();

        let created = svc
            .dispatch(
                "createExperimentWorktrees",
                &json!({
                    "projectLocation": loc,
                    "sourceBranch": "main",
                    "baseCommit": base_commit,
                    "candidates": [
                        { "threadId": "t1", "branch": "exp/cand-1", "ownerToken": "tok-1" },
                        { "threadId": "t2", "branch": "exp/cand-2", "ownerToken": "tok-2" },
                    ],
                }),
            )
            .unwrap();
        let cands = created["candidates"].as_array().unwrap();
        assert_eq!(cands.len(), 2);
        let p1 = cands[0]["path"].as_str().unwrap().to_owned();
        let p2 = cands[1]["path"].as_str().unwrap().to_owned();

        let owner = svc
            .dispatch(
                "gitGetWorktreeOwner",
                &json!({ "projectLocation": loc, "branch": "exp/cand-1" }),
            )
            .unwrap();
        assert_eq!(owner["ownerToken"], json!("tok-1"));

        fs::write(Path::new(&p1).join("README.md"), "# Candidate 1\nextra\n").unwrap();
        fs::write(Path::new(&p2).join("extra.rs"), "pub fn two() {}\n").unwrap();

        let stats = svc
            .dispatch(
                "getExperimentCandidateStats",
                &json!({ "projectLocation": posix_loc(Path::new(&p2)), "baseRef": base_commit }),
            )
            .unwrap();
        assert_eq!(stats["files"], json!(1));
        assert_eq!(stats["insertions"], json!(1));

        let snapshot = svc
            .dispatch(
                "captureExperimentSnapshot",
                &json!({
                    "experimentId": "exp-1",
                    "projectLocation": loc,
                    "baseCommit": base_commit,
                    "candidates": [
                        { "threadId": "t1", "branch": "exp/cand-1", "ownerToken": "tok-1", "worktreePath": p1 },
                        { "threadId": "t2", "branch": "exp/cand-2", "ownerToken": "tok-2", "worktreePath": p2 },
                    ],
                }),
            )
            .unwrap();
        assert!(!snapshot["hash"].as_str().unwrap().is_empty());
        assert_eq!(snapshot["candidates"].as_array().unwrap().len(), 2);

        let removed = svc
            .dispatch(
                "removeExperimentWorktrees",
                &json!({
                    "projectLocation": loc,
                    "candidates": [
                        { "threadId": "t1", "branch": "exp/cand-1", "ownerToken": "tok-1", "worktreePath": p1 },
                        { "threadId": "t2", "branch": "exp/cand-2", "ownerToken": "tok-2", "worktreePath": p2 },
                    ],
                }),
            )
            .unwrap();
        assert!(
            removed["candidates"]
                .as_array()
                .unwrap()
                .iter()
                .all(|c| c.get("error").is_none())
        );
        svc.clean_shutdown();
    }

    #[test]
    fn thread_transfer_export_and_import_git() {
        let tmp = TempDir::new().unwrap();
        let src_repo = tmp.path().join("src_repo");
        let dst_repo = tmp.path().join("dst_repo");
        fs::create_dir_all(&src_repo).unwrap();
        fs::create_dir_all(&dst_repo).unwrap();
        init_git_repo(&src_repo);

        // Clone src into dst so they share initial history
        let clone_out = Command::new("git")
            .args([
                "clone",
                "-c",
                "core.autocrlf=false",
                src_repo.to_string_lossy().as_ref(),
                dst_repo.to_string_lossy().as_ref(),
            ])
            .output()
            .unwrap();
        assert!(clone_out.status.success());

        let (svc, _) = make_service(tmp.path());
        let src_loc = posix_loc(&src_repo);
        let dst_loc = posix_loc(&dst_repo);

        // Make a new commit + dirty file on src
        fs::write(src_repo.join("README.md"), "# Updated on src\n").unwrap();
        let c_out = Command::new("git")
            .args(["commit", "-am", "src change"])
            .current_dir(&src_repo)
            .output()
            .unwrap();
        assert!(c_out.status.success());
        fs::write(src_repo.join("untracked.txt"), "wip\n").unwrap();

        let inspected = svc
            .dispatch(
                "threadTransferInspectGit",
                &json!({ "projectLocation": src_loc }),
            )
            .unwrap();
        assert_eq!(inspected["repository"], json!(true));
        assert_eq!(inspected["changedFiles"], json!(1));

        let haves = svc
            .dispatch(
                "threadTransferGitHaves",
                &json!({ "projectLocation": dst_loc }),
            )
            .unwrap();
        assert_eq!(haves["repository"], json!(true));

        let bundle_path = tmp.path().join("transfer.bundle");
        let exported = svc
            .dispatch(
                "threadTransferExportGit",
                &json!({
                    "projectLocation": src_loc,
                    "transferId": "transfer-1234",
                    "haves": haves["haves"],
                    "bundlePath": bundle_path.to_string_lossy(),
                }),
            )
            .unwrap();
        assert!(exported["bundleBytes"].as_u64().unwrap() > 0);
        assert!(exported["worktreeCommit"].as_str().is_some());

        let imported = svc
            .dispatch(
                "threadTransferImportGit",
                &json!({
                    "projectLocation": dst_loc,
                    "transferId": "transfer-1234",
                    "bundlePath": bundle_path.to_string_lossy(),
                    "git": {
                        "branch": exported["branch"],
                        "head": exported["head"],
                        "worktreeCommit": exported["worktreeCommit"],
                        "basis": exported["basis"],
                        "changedFiles": exported["changedFiles"],
                    },
                }),
            )
            .unwrap();
        let imported_wt = PathBuf::from(imported["worktreePath"].as_str().unwrap());
        assert_eq!(
            fs::read_to_string(imported_wt.join("untracked.txt")).unwrap(),
            "wip\n"
        );
        svc.clean_shutdown();
    }

    #[test]
    fn merge_to_source_and_entry_mutations_and_browse() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        let (svc, _) = make_service(tmp.path());
        let loc = posix_loc(&repo);

        // Browse host directory
        let browsed = svc
            .dispatch(
                "browseHostDirectory",
                &json!({ "path": tmp.path().to_string_lossy() }),
            )
            .unwrap();
        assert!(
            browsed["entries"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["name"] == json!("repo"))
        );

        // External file read/write + rename/move/delete
        let ext_path = tmp.path().join("external.txt");
        fs::write(&ext_path, "ext\r\n").unwrap();
        let ext_read = svc
            .dispatch(
                "readExternalFile",
                &json!({ "projectLocation": loc, "absolutePath": ext_path.to_string_lossy() }),
            )
            .unwrap();
        assert_eq!(ext_read["lineEnding"], json!("crlf"));
        svc.dispatch(
            "writeExternalFile",
            &json!({
                "projectLocation": loc,
                "absolutePath": ext_path.to_string_lossy(),
                "content": "next\nline",
                "baseModifiedAtMs": ext_read["modifiedAtMs"],
            }),
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&ext_path).unwrap(), "next\r\nline");

        svc.dispatch(
            "createProjectEntry",
            &json!({ "projectLocation": loc, "path": "dir/a.txt", "type": "file" }),
        )
        .unwrap();
        svc.dispatch(
            "renameProjectEntry",
            &json!({ "projectLocation": loc, "path": "dir/a.txt", "nextName": "b.txt" }),
        )
        .unwrap();
        svc.dispatch(
            "moveProjectEntry",
            &json!({ "projectLocation": loc, "path": "dir/b.txt", "nextParentPath": "" }),
        )
        .unwrap();
        assert!(repo.join("b.txt").is_file());
        svc.dispatch(
            "deleteProjectEntry",
            &json!({ "projectLocation": loc, "path": "b.txt" }),
        )
        .unwrap();
        assert!(!repo.join("b.txt").exists());
        svc.dispatch(
            "deleteProjectEntry",
            &json!({ "projectLocation": loc, "path": "dir" }),
        )
        .unwrap();

        // Snapshot & mergeToSource
        let snap = svc
            .dispatch("gitProjectSnapshot", &json!({ "projectLocation": loc }))
            .unwrap();
        assert_eq!(snap["status"]["isRepo"], json!(true));
        assert!(!snap["worktrees"].as_array().unwrap().is_empty());

        let wt = svc
            .dispatch(
                "gitAddWorktree",
                &json!({
                    "projectLocation": loc,
                    "branch": "merge-feat",
                    "createBranch": true,
                    "startPoint": "main",
                }),
            )
            .unwrap();
        let wt_path = wt["path"].as_str().unwrap();
        let wt_loc = posix_loc(Path::new(wt_path));
        fs::write(Path::new(wt_path).join("feature.txt"), "feat\n").unwrap();
        svc.dispatch(
            "gitCommit",
            &json!({ "projectLocation": wt_loc, "message": "feature commit", "addAll": true }),
        )
        .unwrap();

        let merged = svc
            .dispatch(
                "gitMergeToSource",
                &json!({
                    "projectLocation": loc,
                    "worktreeLocation": wt_loc,
                    "worktreeBranch": "merge-feat",
                    "sourceBranch": "main",
                }),
            )
            .unwrap();
        assert_eq!(merged["merged"], json!(true));
        assert_eq!(merged["fastForward"], json!(true));
        assert!(repo.join("feature.txt").is_file());

        svc.dispatch(
            "gitRemoveWorktree",
            &json!({ "projectLocation": loc, "path": wt_path, "force": true, "deleteBranch": true }),
        )
        .unwrap();
        svc.clean_shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn windows_git_wait_reports_exit_and_reaps_timed_out_child() {
        let mut quick = Command::new("cmd.exe")
            .args(["/d", "/c", "exit 7"])
            .spawn()
            .unwrap();
        let status = super::wait_child_with_timeout(&mut quick, Duration::from_secs(10), false);
        assert!(matches!(status, Ok(status) if status.code() == Some(7)));

        let mut slow = Command::new("ping.exe")
            .args(["-n", "30", "127.0.0.1"])
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let result = super::wait_child_with_timeout(&mut slow, Duration::from_millis(50), false);
        assert!(matches!(result, Err(super::ChildWaitError::TimedOut)));
        assert!(slow.try_wait().unwrap().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn run_command_bounded_kills_descendant_process_group_on_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let started = Instant::now();
        let err = run_command_bounded(
            "sh",
            &["-c".to_owned(), "sleep 10 & wait".to_owned()],
            dir.path(),
            &[],
            None,
            Duration::from_millis(80),
            64 * 1024,
        )
        .expect_err("expected timeout");
        assert!(
            err.message.contains("timed out"),
            "unexpected error: {}",
            err.message
        );
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "timeout hung on grandchild holding pipes: {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn read_untracked_insertions_streams_text_binary_and_large_files() {
        let tmp = TempDir::new().unwrap();
        let (svc, _) = make_service(tmp.path());
        let loc = ProjectLocation::Posix {
            path: tmp.path().to_string_lossy().into_owned(),
            remote_server_id: None,
        };
        let root_fs = tmp.path().to_string_lossy().into_owned();

        // Empty file -> 0 insertions
        fs::write(tmp.path().join("empty.txt"), b"").unwrap();
        assert_eq!(
            svc.read_untracked_insertions(&loc, &root_fs, "empty.txt"),
            0
        );

        // Trailing newline and non-trailing newline across >8 KiB chunks
        fs::write(tmp.path().join("two.txt"), "a\nb\n").unwrap();
        assert_eq!(svc.read_untracked_insertions(&loc, &root_fs, "two.txt"), 2);

        fs::write(tmp.path().join("no_eol.txt"), "a\nb\nc").unwrap();
        assert_eq!(
            svc.read_untracked_insertions(&loc, &root_fs, "no_eol.txt"),
            3
        );

        // Multi-chunk text file (> 16 KiB)
        let mut big_text = String::new();
        for i in 0..1000 {
            big_text.push_str(&format!("line {i:04} padding_text_for_chunking\n"));
        }
        fs::write(tmp.path().join("multi_chunk.txt"), &big_text).unwrap();
        assert_eq!(
            svc.read_untracked_insertions(&loc, &root_fs, "multi_chunk.txt"),
            1000
        );

        // Early NUL byte -> treated as binary (0)
        let mut bin = b"line1\nline2\n".to_vec();
        bin.push(0);
        bin.extend_from_slice(b"line3\n");
        fs::write(tmp.path().join("bin.dat"), &bin).unwrap();
        assert_eq!(svc.read_untracked_insertions(&loc, &root_fs, "bin.dat"), 0);

        // Large file exceeding MAX_UNTRACKED_LINE_COUNT_BYTES -> skipped (0)
        let oversized = vec![b'x'; MAX_UNTRACKED_LINE_COUNT_BYTES + 128];
        fs::write(tmp.path().join("oversized.txt"), &oversized).unwrap();
        assert_eq!(
            svc.read_untracked_insertions(&loc, &root_fs, "oversized.txt"),
            0
        );
        // Also verify direct helper caps at custom max_bytes
        assert_eq!(
            count_untracked_file_insertions(&tmp.path().join("multi_chunk.txt"), 1024),
            0
        );

        svc.clean_shutdown();
    }

    #[test]
    fn lock_map_and_fetch_problems_prune_idle_and_bounded_entries() {
        let tmp = TempDir::new().unwrap();
        let (svc, _) = make_service(tmp.path());

        let pinned = acquire_keyed_lock(&svc.repo_locks, "pinned-key".to_owned());
        for i in 0..(LOCK_MAP_PRUNE_THRESHOLD + 25) {
            let guard = acquire_keyed_lock(&svc.repo_locks, format!("idle-{i}"));
            drop(guard);
        }
        {
            let map = svc.repo_locks.lock().unwrap();
            assert!(
                map.len() <= LOCK_MAP_PRUNE_THRESHOLD,
                "expected idle locks pruned, got len {}",
                map.len()
            );
            assert!(map.contains_key("pinned-key"), "in-use lock must remain");
        }
        drop(pinned);

        for i in 0..(MAX_FETCH_PROBLEMS + 30) {
            let loc = ProjectLocation::Posix {
                path: format!("/tmp/repo-{i}"),
                remote_server_id: None,
            };
            svc.record_fetch_problem(&loc, "origin", "auth failed");
        }
        {
            let problems = svc.fetch_problems.lock().unwrap();
            assert_eq!(problems.len(), MAX_FETCH_PROBLEMS);
        }
        svc.clean_shutdown();
    }

    #[cfg(unix)]
    #[test]
    fn helper_manager_reaps_idle_daemon_without_zombie() {
        let manager = HelperManager::with_idle_timeout(Duration::from_millis(50));
        let mut child = Command::new("sh")
            .args(["-c", "sleep 30"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        {
            let mut st = manager.state.lock().unwrap();
            st.daemon = Some(HelperDaemon {
                child,
                stdin,
                stdout: BufReader::new(stdout),
                next_id: 1,
                last_used: Instant::now(),
            });
        }
        manager.ensure_reaper_started();

        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if manager.state.lock().unwrap().daemon.is_none() {
                break;
            }
            thread::sleep(Duration::from_millis(15));
        }
        assert!(
            manager.state.lock().unwrap().daemon.is_none(),
            "expected idle helper daemon to be reaped"
        );
        manager.shutdown();
    }
}
