//! Parallel multi-worktree Git status collection without Git subprocesses.

pub(crate) mod attributes;
mod browse;
mod config;
mod remotes;
mod status;
mod tree;

use crate::git_exec::SubprocessLimiter;
use crate::protocol::{
    NativeFileEntry, NativeGitStatusEntry, NativeHostDirectoryEntry, NativeProjectTreeEntry,
    StatusDetail,
};
use crate::search::{NativeSearchCache, SearchParams};
use crate::untracked::UntrackedStatsCache;
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

/// Ignore-only bursts still refresh file views, but need no Git status scan.
pub(crate) fn changes_may_affect_status(
    root: &Path,
    paths: &HashSet<String>,
    previous_config: &mut Option<u64>,
) -> bool {
    if paths.is_empty()
        || [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_CONFIG_COUNT",
            "GIT_CONFIG_PARAMETERS",
            "GIT_CONFIG_GLOBAL",
            "GIT_CONFIG_SYSTEM",
            "GIT_CONFIG_NOSYSTEM",
        ]
        .iter()
        .any(|name| std::env::var_os(name).is_some())
    {
        return true;
    }
    let mut check = || -> Result<bool, git2::Error> {
        let repo = git2::Repository::open(root)?;
        if repo
            .workdir()
            .and_then(|path| std::fs::canonicalize(path).ok())
            .as_deref()
            != Some(root)
        {
            return Ok(true);
        }
        let (config, fingerprint) = config::resolved_for_watch(&repo)?;
        if previous_config.replace(fingerprint) != Some(fingerprint) {
            return Ok(true);
        }
        match config.get_bool("core.sparsecheckout") {
            Ok(true) => return Ok(true),
            Err(error) if error.code() != git2::ErrorCode::NotFound => return Err(error),
            _ => {}
        }
        let index = repo.index()?;
        for name in paths {
            let path = Path::new(name);
            if matches!(
                path.file_name().and_then(|name| name.to_str()),
                Some(".gitignore" | ".gitattributes" | ".gitmodules" | ".gitconfig")
            ) || name == "git/ignore"
                || name.ends_with("/git/ignore")
                || name == "git/config"
                || name.ends_with("/git/config")
                || (0..=3).any(|stage| index.get_path(path, stage).is_some())
                || index.find_prefix(format!("{name}/")).is_ok()
                || path
                    .ancestors()
                    .skip(1)
                    .filter(|parent| !parent.as_os_str().is_empty())
                    .any(|parent| index.get_path(parent, 0).is_some())
                || !repo.is_path_ignored(path)?
            {
                return Ok(true);
            }
        }
        Ok(false)
    };
    // Config, index, non-repository and topology uncertainty must refresh Git.
    check().unwrap_or(true)
}

const MAX_CONCURRENT_STATUS_SCANS: usize = 8;

/// Stateful service owning untracked-file statistics and project search indexes.
#[derive(Debug)]
pub struct GitHelperService {
    untracked_cache: UntrackedStatsCache,
    search_cache: NativeSearchCache,
    status_limiter: SubprocessLimiter,
}

impl Default for GitHelperService {
    fn default() -> Self {
        Self {
            untracked_cache: UntrackedStatsCache::new(),
            search_cache: NativeSearchCache::new(),
            status_limiter: SubprocessLimiter::new(MAX_CONCURRENT_STATUS_SCANS),
        }
    }
}

impl GitHelperService {
    /// Construct a new service with empty, process-local caches.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Drop expired search indexes and return whether any slot was evicted.
    #[must_use]
    pub fn sweep_expired_search(&self) -> bool {
        self.search_cache.sweep_expired()
    }

    /// True when either search index cache currently retains at least one slot.
    #[must_use]
    pub fn has_cached_search(&self) -> bool {
        self.search_cache.has_cached_entries()
    }

    /// List a contained directory without spawning Git or using the host's IO pool.
    pub fn list_tree(
        &self,
        root_path: &str,
        directory_path: &str,
        timeout_ms: u64,
    ) -> Result<Vec<NativeProjectTreeEntry>, String> {
        tree::list(root_path, directory_path, timeout_ms).map_err(|error| error.to_string())
    }

    /// Browse an absolute host directory for a folder picker. Hidden entries
    /// are included and symlinks to directories remain navigable.
    pub fn browse_host_directory(
        &self,
        root_path: &str,
        timeout_ms: u64,
    ) -> Result<(Vec<NativeHostDirectoryEntry>, bool), String> {
        browse::list(root_path, timeout_ms).map_err(|error| error.to_string())
    }

    /// Execute tree search; this independent route can still start Git.
    pub fn search_tree(&self, params: &SearchParams<'_>) -> Vec<NativeProjectTreeEntry> {
        self.search_cache
            .search_tree(params, &SubprocessLimiter::new(2))
    }

    /// Execute file search; this independent route can still start Git.
    pub fn search_files(&self, params: &SearchParams<'_>) -> (Vec<NativeFileEntry>, usize) {
        self.search_cache
            .search_files(params, &SubprocessLimiter::new(2))
    }

    /// Invalidate search indexes for one root, or all roots when absent.
    pub fn invalidate_search(&self, root_path: Option<&str>) {
        self.search_cache.invalidate(root_path);
    }

    /// Write one in-process checkpoint commit and update its internal ref.
    pub fn checkpoint(
        &self,
        root_path: &str,
        ref_name: &str,
        message: &str,
        timeout_ms: u64,
    ) -> Result<crate::checkpoint::CheckpointOutcome, String> {
        crate::checkpoint::create(&crate::checkpoint::CheckpointRequest {
            root_path,
            ref_name,
            message,
            timeout_ms,
        })
    }

    /// Collect a bounded parallel batch. Transient repository failures are
    /// omitted, allowing single-path callers to use the TypeScript fallback and
    /// batch callers to preserve prior rows rather than report a clean/non-repo.
    /// The client still owns the request deadline and helper process lifetime.
    pub fn status_batch(
        &self,
        paths: &[String],
        detail: StatusDetail,
        timeout_ms: u64,
        max_concurrency: usize,
    ) -> Result<BTreeMap<String, NativeGitStatusEntry>, String> {
        let worker_count = bounded_status_worker_count(paths.len(), max_concurrency);
        let mut results = BTreeMap::new();
        let mut unsupported = false;
        if worker_count <= 1 {
            for path in paths {
                let outcome = self.collect_status_entry(path, detail, timeout_ms);
                apply_status_outcome(path, outcome, &mut results, &mut unsupported);
            }
        } else {
            let queue = Mutex::new(0usize);
            let collected = Mutex::new(&mut results);
            let needs_fallback = AtomicBool::new(false);
            thread::scope(|scope| {
                for _ in 0..worker_count {
                    scope.spawn(|| {
                        let mut local = BTreeMap::new();
                        let mut local_unsupported = false;
                        loop {
                            let index = {
                                let mut next = queue
                                    .lock()
                                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                                if *next >= paths.len() {
                                    break;
                                }
                                let current = *next;
                                *next += 1;
                                current
                            };
                            let path = &paths[index];
                            let outcome = self.collect_status_entry(path, detail, timeout_ms);
                            apply_status_outcome(path, outcome, &mut local, &mut local_unsupported);
                        }
                        if local_unsupported {
                            needs_fallback.store(true, Ordering::Relaxed);
                        }
                        if !local.is_empty() {
                            collected
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .extend(local);
                        }
                    });
                }
            });
            unsupported = needs_fallback.load(Ordering::Relaxed);
        }
        if unsupported {
            Err("Native Git repository or configuration requires TypeScript fallback".to_owned())
        } else {
            Ok(results)
        }
    }

    fn collect_status_entry(
        &self,
        path: &str,
        detail: StatusDetail,
        timeout_ms: u64,
    ) -> Result<Option<NativeGitStatusEntry>, ()> {
        let outcome = {
            let _permit = self.status_limiter.acquire();
            status::collect(path, detail, &self.untracked_cache, timeout_ms)
        };
        match outcome {
            Ok(entry) => Ok(Some(entry)),
            Err(error) if requires_fallback(&error) => Err(()),
            Err(_) => Ok(None),
        }
    }
}

fn bounded_status_worker_count(path_count: usize, max_concurrency: usize) -> usize {
    path_count.min(max_concurrency.clamp(1, MAX_CONCURRENT_STATUS_SCANS))
}

fn apply_status_outcome(
    path: &str,
    outcome: Result<Option<NativeGitStatusEntry>, ()>,
    results: &mut BTreeMap<String, NativeGitStatusEntry>,
    unsupported: &mut bool,
) {
    match outcome {
        Ok(Some(entry)) => {
            results.insert(path.to_owned(), entry);
        }
        Ok(None) => {}
        Err(()) => *unsupported = true,
    }
}

fn requires_fallback(error: &git2::Error) -> bool {
    use git2::ErrorClass;
    match error.class() {
        ErrorClass::Config => true,
        // These pinned libgit2 diagnostics identify persistent format limits,
        // unlike corrupt/missing indexes or transient filesystem failures.
        ErrorClass::Repository => {
            error.message().starts_with("unknown object format ")
                || error.message().starts_with("unsupported extension name ")
                || error
                    .message()
                    .starts_with("unsupported repository version ")
        }
        ErrorClass::Index => error
            .message()
            .starts_with("unsupported mandatory extension:"),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]
    use super::{
        GitHelperService, MAX_CONCURRENT_STATUS_SCANS, bounded_status_worker_count,
        requires_fallback,
    };
    use crate::protocol::StatusDetail;
    use git2::{Error, ErrorClass, ErrorCode};

    #[test]
    fn status_worker_count_is_bounded_and_handles_empty_and_single_batches() {
        assert_eq!(bounded_status_worker_count(0, 8), 0);
        assert_eq!(bounded_status_worker_count(1, 8), 1);
        assert_eq!(bounded_status_worker_count(7, 8), 7);
        assert_eq!(
            bounded_status_worker_count(16, 16),
            MAX_CONCURRENT_STATUS_SCANS
        );

        let service = GitHelperService::new();
        assert!(
            service
                .status_batch(&[], StatusDetail::Summary, 1_000, 8)
                .expect("empty batch")
                .is_empty()
        );
        let missing =
            std::env::temp_dir().join(format!("poracode-service-missing-{}", std::process::id()));
        let single_path = missing.to_string_lossy().into_owned();
        let single = service
            .status_batch(
                std::slice::from_ref(&single_path),
                StatusDetail::Summary,
                1_000,
                8,
            )
            .expect("single path");
        assert!(!single[&single_path].is_repo);

        let multi = service
            .status_batch(
                &[single_path.clone(), format!("{single_path}-two")],
                StatusDetail::Summary,
                1_000,
                8,
            )
            .expect("multi path");
        assert_eq!(multi.len(), 2);
    }

    #[test]
    fn persistent_format_limits_require_fallback_but_corruption_remains_transient() {
        for (class, message) in [
            (ErrorClass::Repository, "unknown object format 'sha256'"),
            (
                ErrorClass::Repository,
                "unsupported extension name extensions.refstorage",
            ),
            (
                ErrorClass::Repository,
                "unsupported repository version 2; only versions up to 1 are supported",
            ),
            (ErrorClass::Index, "unsupported mandatory extension: 'link'"),
            (ErrorClass::Index, "unsupported mandatory extension: 'sdir'"),
        ] {
            assert!(requires_fallback(&Error::new(
                ErrorCode::Invalid,
                class,
                message
            )));
        }
        assert!(!requires_fallback(&Error::new(
            ErrorCode::Invalid,
            ErrorClass::Index,
            "invalid data in index - incorrect header signature",
        )));
    }
}
