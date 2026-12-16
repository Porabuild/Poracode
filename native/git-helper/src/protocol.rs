//! NDJSON wire protocol and version handshake for `poracode-git-helper`.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Helper identifier emitted by `--hello` and validated by staging.
pub const HELLO_HELPER: &str = "poracode-git-helper";

/// Must match `GIT_HELPER_PROTOCOL_VERSION` in
/// `src/supervisor/git/gitNativeHelperProtocol.ts`.
// v4 adds listTree; v5 adds the in-process checkpoint snapshot; v6 adds host
// directory browsing. Older helpers
// fail closed; hosts retain the TS fallback. The --serve-v3 / --watch-v3 launch
// modes still negotiate this envelope version.
pub const GIT_HELPER_PROTOCOL_VERSION: u32 = 6;

/// Detail level requested for a status query.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StatusDetail {
    /// Lightweight summary (`status --porcelain=v2 -b` + `ls-files --others`).
    Summary,
    /// Full status including staged/unstaged numstat, untracked line counts, and merge state.
    Full,
}

/// One changed or untracked file entry, matching `GitFileChange` in TypeScript.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileChange {
    /// Normalized forward-slash repository-relative path.
    pub path: String,
    /// Previous path when `status` represents a rename/copy.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    /// Single-character porcelain v2 status (`M`, `A`, `D`, `R`, `C`, `?`, `U`, ...).
    pub status: String,
    /// Whether this entry belongs to the staged index side.
    pub staged: bool,
    /// Line insertions (`0` for binaries, summary queries, or deleted files).
    pub insertions: usize,
    /// Line deletions (`0` for binaries, summary queries, or untracked files).
    pub deletions: usize,
}

/// Raw status result returned per worktree by the helper before optional
/// host-side SSH remote alias resolution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeGitStatusEntry {
    /// Detail marker (`"summary"` for summary queries, omitted for full queries).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// True when `git status` succeeded inside a valid worktree.
    pub is_repo: bool,
    /// Current branch name (or `(detached)` / empty).
    pub branch: String,
    /// Current `HEAD` commit OID when present.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    /// Upstream tracking ref (after clearing inherited fork start-points).
    pub tracking: String,
    /// Whether at least one remote (or tracking branch in summary mode) exists.
    pub has_remote: bool,
    /// Raw `git remote -v` output on full queries so TypeScript can apply
    /// `parseRemoteInfo` + `resolveGitRemoteInfo` identically.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_output: Option<String>,
    /// Whether the full query found SSH URL/config overrides requiring host resolution.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_ssh_overrides: Option<bool>,
    /// Commits ahead of upstream.
    pub ahead: usize,
    /// Commits behind upstream.
    pub behind: usize,
    /// Staged index changes.
    pub staged: Vec<GitFileChange>,
    /// Unstaged working-tree changes (including expanded untracked files).
    pub unstaged: Vec<GitFileChange>,
    /// Sum of insertions across `staged` and `unstaged`.
    pub total_insertions: usize,
    /// Sum of deletions across `staged` and `unstaged`.
    pub total_deletions: usize,
    /// Set to `true` when unmerged (`u `) entries exist.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_in_progress: Option<bool>,
    /// Unmerged conflict entries when `merge_in_progress == Some(true)`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflict_files: Option<Vec<GitFileChange>>,
    /// Cleaned `MERGE_MSG` body when `merge_in_progress == Some(true)` and non-empty.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_message: Option<String>,
}

/// One tree search entry matching `ProjectTreeEntry` in TypeScript.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeProjectTreeEntry {
    /// Forward-slash relative path.
    pub path: String,
    /// Basename of the entry.
    pub name: String,
    /// `"file"` or `"directory"`.
    #[serde(rename = "type")]
    pub entry_type: String,
    /// Directory child presence for listings; always true for tree search results.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_children: Option<bool>,
}

/// One `@file` mention entry matching `FileEntry` in TypeScript.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeFileEntry {
    /// Forward-slash relative path.
    pub path: String,
    /// Basename of the entry.
    pub name: String,
    /// `"file"` or `"directory"`.
    #[serde(rename = "type")]
    pub entry_type: String,
}

/// One absolute host directory entry returned by `browseHostDirectory`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeHostDirectoryEntry {
    /// Absolute path suitable for another browse request.
    pub path: String,
    /// Basename of the entry, including hidden names.
    pub name: String,
    /// `directory` when the entry itself is a directory or a symlink to one.
    #[serde(rename = "type")]
    pub entry_type: String,
}

/// Request envelope sent over stdin NDJSON.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperRequest {
    /// Wire protocol version; anything other than [`GIT_HELPER_PROTOCOL_VERSION`] fails closed.
    pub protocol_version: u32,
    /// Caller correlation ID echoed back in [`HelperResponse`].
    pub id: u64,
    /// Request kind (`"statusBatch"`, `"listTree"`, `"searchTree"`, `"searchFiles"`, `"invalidateSearch"`, `"checkpoint"`, `"browseHostDirectory"`, `"ping"`).
    pub kind: String,
    /// Worktree filesystem paths to inspect (for `"statusBatch"`).
    #[serde(default)]
    pub paths: Vec<String>,
    /// Requested detail level (`"summary"` or `"full"`).
    #[serde(default = "default_detail")]
    pub detail: StatusDetail,
    /// Per-command Git execution timeout in milliseconds.
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    /// Maximum concurrent `git` subprocesses spawned for this request.
    #[serde(default = "default_max_concurrency")]
    pub max_concurrency: usize,
    /// Project/worktree root path for listing, searching, or invalidation.
    #[serde(default)]
    pub root_path: Option<String>,
    /// Project-relative directory for `"listTree"`; empty lists the root.
    #[serde(default)]
    pub directory_path: String,
    /// Search query string for `"searchTree"` or `"searchFiles"`.
    #[serde(default)]
    pub query: String,
    /// Result limit for `"searchTree"` or `"searchFiles"`.
    #[serde(default = "default_search_limit")]
    pub limit: usize,
    /// Optional `"file"` or `"directory"` filter for `"searchTree"`.
    #[serde(default)]
    pub entry_type: Option<String>,
    /// Whether `.gitignore` (`--exclude-standard`) applies on `"searchTree"` / `"searchFiles"`.
    #[serde(default = "default_true")]
    pub use_ignore_files: bool,
    /// Exclude glob patterns for `"searchTree"` / `"searchFiles"`.
    #[serde(default)]
    pub exclude_patterns: Vec<String>,
    /// Target ref updated by `"checkpoint"`.
    #[serde(default)]
    pub ref_name: String,
    /// Full commit message (subject, blank line, JSON metadata) for `"checkpoint"`.
    #[serde(default)]
    pub message: String,
}

fn default_detail() -> StatusDetail {
    StatusDetail::Full
}

fn default_timeout_ms() -> u64 {
    10_000
}

fn default_max_concurrency() -> usize {
    8
}

fn default_search_limit() -> usize {
    50
}

fn default_true() -> bool {
    true
}

/// Response envelope written as a single JSON line to stdout.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperResponse {
    /// Wire protocol version (must match the client).
    pub protocol_version: u32,
    /// Correlation ID matching [`HelperRequest::id`].
    pub id: u64,
    /// Whether the request succeeded.
    pub ok: bool,
    /// Per-path status map when `ok == true` on `"statusBatch"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub statuses: Option<BTreeMap<String, NativeGitStatusEntry>>,
    /// Tree entries when `ok == true` on `"searchTree"` or `"listTree"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree_entries: Option<Vec<NativeProjectTreeEntry>>,
    /// Ranked file entries when `ok == true` on `"searchFiles"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_entries: Option<Vec<NativeFileEntry>>,
    /// Total indexed count when `ok == true` on `"searchFiles"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_indexed: Option<usize>,
    /// Written commit OID when `ok == true` on `"checkpoint"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    /// Written tree OID when `ok == true` on `"checkpoint"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree: Option<String>,
    /// Absolute host directory entries when `ok == true` on `browseHostDirectory`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_entries: Option<Vec<NativeHostDirectoryEntry>>,
    /// Whether the host directory listing was capped at the configured maximum.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    /// Error description when `ok == false`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl HelperResponse {
    /// Construct a successful `statusBatch` response.
    #[must_use]
    pub fn ok_statuses(id: u64, statuses: BTreeMap<String, NativeGitStatusEntry>) -> Self {
        Self {
            protocol_version: GIT_HELPER_PROTOCOL_VERSION,
            id,
            ok: true,
            statuses: Some(statuses),
            tree_entries: None,
            file_entries: None,
            total_indexed: None,
            commit: None,
            tree: None,
            host_entries: None,
            truncated: None,
            error: None,
        }
    }

    /// Construct a successful `searchTree` response.
    #[must_use]
    pub fn ok_tree_search(id: u64, entries: Vec<NativeProjectTreeEntry>) -> Self {
        Self {
            protocol_version: GIT_HELPER_PROTOCOL_VERSION,
            id,
            ok: true,
            statuses: None,
            tree_entries: Some(entries),
            file_entries: None,
            total_indexed: None,
            commit: None,
            tree: None,
            host_entries: None,
            truncated: None,
            error: None,
        }
    }

    /// Construct a successful `searchFiles` response.
    #[must_use]
    pub fn ok_files_search(id: u64, entries: Vec<NativeFileEntry>, total_indexed: usize) -> Self {
        Self {
            protocol_version: GIT_HELPER_PROTOCOL_VERSION,
            id,
            ok: true,
            statuses: None,
            tree_entries: None,
            file_entries: Some(entries),
            total_indexed: Some(total_indexed),
            commit: None,
            tree: None,
            host_entries: None,
            truncated: None,
            error: None,
        }
    }

    /// Construct a successful `checkpoint` response with the written commit and tree.
    #[must_use]
    pub fn ok_checkpoint(id: u64, commit: String, tree: String) -> Self {
        Self {
            protocol_version: GIT_HELPER_PROTOCOL_VERSION,
            id,
            ok: true,
            statuses: None,
            tree_entries: None,
            file_entries: None,
            total_indexed: None,
            commit: Some(commit),
            tree: Some(tree),
            host_entries: None,
            truncated: None,
            error: None,
        }
    }

    /// Construct an absolute host directory browse response.
    #[must_use]
    pub fn ok_host_directory(
        id: u64,
        entries: Vec<NativeHostDirectoryEntry>,
        truncated: bool,
    ) -> Self {
        Self {
            protocol_version: GIT_HELPER_PROTOCOL_VERSION,
            id,
            ok: true,
            statuses: None,
            tree_entries: None,
            file_entries: None,
            total_indexed: None,
            commit: None,
            tree: None,
            host_entries: Some(entries),
            truncated: Some(truncated),
            error: None,
        }
    }

    /// Construct a successful empty response (e.g. `ping`, `invalidateSearch`).
    #[must_use]
    pub fn ok_empty(id: u64) -> Self {
        Self {
            protocol_version: GIT_HELPER_PROTOCOL_VERSION,
            id,
            ok: true,
            statuses: None,
            tree_entries: None,
            file_entries: None,
            total_indexed: None,
            commit: None,
            tree: None,
            host_entries: None,
            truncated: None,
            error: None,
        }
    }

    /// Construct an error response.
    #[must_use]
    pub fn err(id: u64, message: impl Into<String>) -> Self {
        Self {
            protocol_version: GIT_HELPER_PROTOCOL_VERSION,
            id,
            ok: false,
            statuses: None,
            tree_entries: None,
            file_entries: None,
            total_indexed: None,
            commit: None,
            tree: None,
            host_entries: None,
            truncated: None,
            error: Some(message.into()),
        }
    }
}
