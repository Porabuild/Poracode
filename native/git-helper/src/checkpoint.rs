//! In-process checkpoint snapshots.
//!
//! Mirrors the TypeScript checkpoint sequence (temporary index seeded from the
//! real index, `git add -A -- .`, `git write-tree`, `git commit-tree`, and
//! `git update-ref`) with libgit2 in one request:
//!
//! 1. load the repository's real index in memory (staged changes included);
//! 2. diff it against the worktree, which reuses the index stat cache for
//!    unchanged files, honors `.gitignore`, and lists untracked files;
//! 3. stage every added/modified file and drop every deleted file;
//! 4. write the tree and commit it to the requested ref with `HEAD` as parent.
//!
//! The on-disk index is never written, so the user's staged state is preserved.

use crate::service::attributes;
use git2::{Delta, DiffOptions, ErrorCode, Repository, RepositoryOpenFlags, Signature};
use std::env;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// Fallback identity for repositories that configure no `user.name`/`user.email`.
const FALLBACK_NAME: &str = "Poracode";
const FALLBACK_EMAIL: &str = "checkpoints@poracode.local";

/// One checkpoint write request.
#[derive(Debug, Clone)]
pub struct CheckpointRequest<'a> {
    /// Project/worktree root (inside the repository).
    pub root_path: &'a str,
    /// Ref updated to the new checkpoint commit.
    pub ref_name: &'a str,
    /// Full commit message, including the JSON metadata trailer.
    pub message: &'a str,
    /// Request deadline in milliseconds.
    pub timeout_ms: u64,
}

/// Commit and tree written by a checkpoint request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckpointOutcome {
    /// New checkpoint commit OID, lowercase hex.
    pub commit: String,
    /// Tree OID of the staged worktree, lowercase hex.
    pub tree: String,
}

fn error(message: impl Into<String>) -> String {
    message.into()
}

fn check_deadline(started: Instant, timeout: Duration) -> Result<(), String> {
    if started.elapsed() > timeout {
        return Err("checkpoint timed out".to_owned());
    }
    Ok(())
}

fn env_nonempty(name: &str) -> Option<String> {
    env::var_os(name)
        .and_then(|value| value.into_string().ok())
        .filter(|value| !value.is_empty())
}

/// Mirror `git_signature_default_from_env`: explicit `GIT_{role}_NAME` /
/// `GIT_{role}_EMAIL` win, `EMAIL` is the email fallback, then repository
/// config, then the checkpoint identity.
fn signature(repo: &Repository, role: &str) -> Result<Signature<'static>, String> {
    let name_var = format!("GIT_{role}_NAME");
    let email_var = format!("GIT_{role}_EMAIL");
    if let Some(name) = env_nonempty(&name_var) {
        let email = env_nonempty(&email_var).or_else(|| env_nonempty("EMAIL"));
        if let Some(email) = email {
            return Signature::now(&name, &email).map_err(|err| error(err.to_string()));
        }
    }
    if let Ok(configured) = repo.signature() {
        return Ok(configured);
    }
    Signature::now(FALLBACK_NAME, FALLBACK_EMAIL).map_err(|err| error(err.to_string()))
}

fn open_repository(root_path: &str) -> Result<Repository, String> {
    Repository::open_ext(
        root_path,
        RepositoryOpenFlags::FROM_ENV,
        std::iter::empty::<&Path>(),
    )
    .map_err(|err| error(format!("open checkpoint repository: {err}")))
}

fn head_commit_id(repo: &Repository) -> Result<Option<git2::Oid>, String> {
    let head = match repo.head() {
        Ok(head) => head,
        Err(err) if matches!(err.code(), ErrorCode::UnbornBranch | ErrorCode::NotFound) => {
            return Ok(None);
        }
        Err(err) => return Err(error(format!("resolve checkpoint parent: {err}"))),
    };
    match head.peel_to_commit() {
        Ok(commit) => Ok(Some(commit.id())),
        Err(err) if matches!(err.code(), ErrorCode::UnbornBranch | ErrorCode::NotFound) => Ok(None),
        Err(err) => Err(error(format!("resolve checkpoint parent: {err}"))),
    }
}

/// Write one checkpoint commit and update `request.ref_name`.
pub fn create(request: &CheckpointRequest<'_>) -> Result<CheckpointOutcome, String> {
    let started = Instant::now();
    let timeout = Duration::from_millis(request.timeout_ms.max(250));

    if request.ref_name.is_empty() || !git2::Reference::is_valid_name(request.ref_name) {
        return Err(error(format!(
            "invalid checkpoint ref name: {:?}",
            request.ref_name
        )));
    }
    if env::var_os("GIT_CONFIG_COUNT").is_some()
        || env::var_os("GIT_CONFIG_PARAMETERS").is_some()
        || env::var_os("GIT_INDEX_FILE").is_some()
    {
        return Err(error(
            "inherited Git configuration or index requires the TypeScript checkpoint path",
        ));
    }

    let repo = open_repository(request.root_path)?;
    let Some(workdir) = repo.workdir().filter(|_| !repo.is_bare()) else {
        return Err(error("checkpoint requires a non-bare worktree"));
    };
    // The TypeScript path runs `git add -A -- .` from the project root. A
    // project root inside the worktree therefore stages only that subtree;
    // match it with a pathspec instead of staging the whole repository.
    let requested_root = Path::new(request.root_path);
    let relative_root = match requested_root.strip_prefix(workdir) {
        Ok(relative) => relative.to_path_buf(),
        Err(_) => {
            // Compare physical paths when the project root reached us through
            // a symlinked alias (macOS /var -> /private/var, /tmp aliases).
            let canonical_root = requested_root
                .canonicalize()
                .map_err(|err| error(format!("resolve checkpoint project root: {err}")))?;
            let canonical_workdir = workdir
                .canonicalize()
                .map_err(|err| error(format!("resolve checkpoint worktree: {err}")))?;
            canonical_root
                .strip_prefix(&canonical_workdir)
                .map_err(|_| error("checkpoint project root is outside the repository worktree"))?
                .to_path_buf()
        }
    };
    let relative_root_pathspec = (!relative_root.as_os_str().is_empty())
        .then(|| relative_root.to_string_lossy().replace('\\', "/"));
    let config = repo
        .config()
        .map_err(|err| error(format!("read checkpoint config: {err}")))?;
    if config.get_bool("core.sparsecheckout").unwrap_or(false) {
        return Err(error(
            "sparse checkouts require the TypeScript checkpoint path",
        ));
    }
    let mut index = repo
        .index()
        .map_err(|err| error(format!("read checkpoint index: {err}")))?;
    if index
        .iter()
        .any(|entry| entry.flags_extended & git2::IndexEntryExtendedFlag::INTENT_TO_ADD.bits() != 0)
    {
        return Err(error(
            "intent-to-add index entries require the TypeScript checkpoint path",
        ));
    }
    // `diff_index_to_workdir` reuses index stat data, honors ignore rules, and
    // reports untracked files as `Untracked`, exactly like `git add -A`.
    let changes: Vec<(Delta, PathBuf)> = {
        let mut options = DiffOptions::new();
        options
            .update_index(false)
            .include_untracked(true)
            .recurse_untracked_dirs(true)
            .include_ignored(false);
        if let Some(ref pathspec) = relative_root_pathspec {
            options
                .pathspec(pathspec)
                .map_err(|err| error(format!("set checkpoint pathspec: {err}")))?;
        }
        let diff = repo
            .diff_index_to_workdir(Some(&index), Some(&mut options))
            .map_err(|err| error(format!("diff checkpoint worktree: {err}")))?;
        diff.deltas()
            .filter_map(|delta| {
                delta
                    .new_file()
                    .path()
                    .or_else(|| delta.old_file().path())
                    .map(|path| (delta.status(), path.to_path_buf()))
            })
            .collect()
    };

    for (status, path) in changes {
        check_deadline(started, timeout)?;
        match status {
            Delta::Ignored | Delta::Unmodified => {}
            Delta::Deleted => {
                index
                    .remove_path(&path)
                    .map_err(|err| error(format!("unstage deleted {}: {err}", path.display())))?;
            }
            _ => {
                index
                    .add_path(&path)
                    .map_err(|err| error(format!("stage {}: {err}", path.display())))?;
            }
        }
    }

    // Check attributes after staging the diff so untracked files and untracked
    // `.gitattributes` files are part of the index scan. Otherwise libgit2 would
    // stage a file with a clean filter or working-tree encoding as raw bytes
    // instead of falling back to the Git CLI.
    attributes::check(&repo, &config, &index)
        .map_err(|err| error(format!("checkpoint attributes require fallback: {err}")))?;

    check_deadline(started, timeout)?;
    if index.has_conflicts() {
        return Err(error(
            "unresolved index conflicts require the TypeScript checkpoint path",
        ));
    }
    let tree_oid = index
        .write_tree()
        .map_err(|err| error(format!("write checkpoint tree: {err}")))?;
    let parent = head_commit_id(&repo)?;
    let tree = repo
        .find_tree(tree_oid)
        .map_err(|err| error(format!("load checkpoint tree: {err}")))?;
    let author = signature(&repo, "AUTHOR")?;
    let committer = signature(&repo, "COMMITTER")?;
    let parent_commit = match parent {
        Some(oid) => Some(
            repo.find_commit(oid)
                .map_err(|err| error(format!("load checkpoint parent: {err}")))?,
        ),
        None => None,
    };
    let parents: Vec<&git2::Commit<'_>> = parent_commit.iter().collect();
    // Create the commit first and force the internal ref, because the ref may
    // already hold an earlier snapshot whose tip is not this commit's parent.
    let commit = repo
        .commit(None, &author, &committer, request.message, &tree, &parents)
        .map_err(|err| error(format!("write checkpoint commit: {err}")))?;
    repo.reference(request.ref_name, commit, true, "poracode checkpoint")
        .map_err(|err| error(format!("update checkpoint ref: {err}")))?;

    Ok(CheckpointOutcome {
        commit: commit.to_string(),
        tree: tree_oid.to_string(),
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use git2::Signature;
    use std::fs;
    use std::path::{Path as FsPath, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    struct TempRepo {
        path: PathBuf,
    }

    impl TempRepo {
        fn new(label: &str) -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "poracode-checkpoint-unit-{label}-{}-{id}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp repo");
            Self { path }
        }

        fn repo(&self) -> Repository {
            Repository::init(&self.path).expect("init")
        }
    }

    impl Drop for TempRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn stage_tree(index: &mut git2::Index, root: &FsPath, relative: &FsPath) {
        let entries = fs::read_dir(root.join(relative)).expect("read dir");
        for entry in entries {
            let entry = entry.expect("entry");
            let name = entry.file_name();
            if name == ".git" {
                continue;
            }
            let child = relative.join(name);
            if entry.file_type().expect("file type").is_dir() {
                stage_tree(index, root, &child);
            } else {
                index.add_path(&child).expect("stage path");
            }
        }
    }

    fn commit_all(repo: &Repository, root: &FsPath, message: &str) -> git2::Oid {
        let mut index = repo.index().expect("index");
        stage_tree(&mut index, root, FsPath::new(""));
        index.write().expect("write index");
        let tree_oid = index.write_tree().expect("tree");
        let tree = repo.find_tree(tree_oid).expect("find tree");
        let signature = Signature::now("Test", "test@example.com").expect("signature");
        let parent = repo.head().ok().and_then(|head| head.peel_to_commit().ok());
        let parents: Vec<&git2::Commit<'_>> = parent.iter().collect();
        repo.commit(
            Some("HEAD"),
            &signature,
            &signature,
            message,
            &tree,
            &parents,
        )
        .expect("commit")
    }

    fn tree_paths(repo: &Repository, tree_oid: git2::Oid) -> Vec<String> {
        let tree = repo.find_tree(tree_oid).expect("tree");
        let mut paths = Vec::new();
        tree.walk(git2::TreeWalkMode::PreOrder, |root, entry| {
            let name = entry.name().unwrap_or_default();
            paths.push(format!("{root}{name}"));
            git2::TreeWalkResult::Ok
        })
        .expect("walk");
        paths
    }

    fn index_has(repo: &Repository, path: &str) -> bool {
        repo.index()
            .ok()
            .and_then(|index| index.get_path(FsPath::new(path), 0).map(|entry| entry.id))
            .is_some()
    }

    #[test]
    fn stages_tracked_untracked_deleted_and_ignored_files_like_git_add_all() {
        let fixture = TempRepo::new("stage");
        let repo = fixture.repo();
        fs::write(fixture.path.join(".gitignore"), "ignored/\n").expect("gitignore");
        fs::write(fixture.path.join("keep.txt"), "base\n").expect("keep");
        fs::write(fixture.path.join("delete.txt"), "gone\n").expect("delete");
        commit_all(&repo, &fixture.path, "base");

        fs::write(fixture.path.join("keep.txt"), "base\nchanged\n").expect("modify");
        fs::remove_file(fixture.path.join("delete.txt")).expect("remove");
        fs::write(fixture.path.join("new.txt"), "new\n").expect("new");
        fs::create_dir_all(fixture.path.join("ignored")).expect("ignored dir");
        fs::write(fixture.path.join("ignored/skip.txt"), "skip\n").expect("ignored file");
        fs::create_dir_all(fixture.path.join("nested/deep")).expect("nested");
        fs::write(fixture.path.join("nested/deep/file.txt"), "deep\n").expect("deep file");

        let head_before = repo.head().expect("head").target().expect("head oid");
        let outcome = create(&CheckpointRequest {
            root_path: fixture.path.to_str().expect("utf8"),
            ref_name: "refs/poracode/checkpoints/thread/item",
            message: "Poracode checkpoint\n\n{\"threadId\":\"t\"}\n",
            timeout_ms: 10_000,
        })
        .expect("checkpoint");

        let mut paths = tree_paths(&repo, outcome.tree.parse().expect("tree oid"));
        paths.sort();
        assert_eq!(
            paths,
            [
                ".gitignore",
                "keep.txt",
                "nested",
                "nested/deep",
                "nested/deep/file.txt",
                "new.txt"
            ]
        );

        let checkpoint = repo
            .find_commit(outcome.commit.parse().expect("commit oid"))
            .expect("commit");
        assert_eq!(checkpoint.parent_count(), 1);
        assert_eq!(checkpoint.parent_id(0).expect("parent"), head_before);
        assert_eq!(
            checkpoint.message().expect("message"),
            "Poracode checkpoint\n\n{\"threadId\":\"t\"}\n"
        );
        assert_eq!(
            repo.find_reference("refs/poracode/checkpoints/thread/item")
                .expect("ref")
                .target()
                .expect("ref target"),
            outcome.commit.parse().expect("oid")
        );
        // The real index must stay untouched: new.txt is not staged and the
        // deleted file still has its index entry.
        assert!(!index_has(&repo, "new.txt"));
        assert!(index_has(&repo, "delete.txt"));
        assert!(!index_has(&repo, "ignored/skip.txt"));
    }

    #[test]
    fn falls_back_when_untracked_paths_have_content_attributes() {
        let fixture = TempRepo::new("attributes");
        let repo = fixture.repo();
        fs::create_dir_all(fixture.path.join("docs")).expect("docs");
        fs::write(fixture.path.join("docs/base.md"), "base\n").expect("base");
        commit_all(&repo, &fixture.path, "base");

        fs::create_dir_all(fixture.path.join("src")).expect("src");
        fs::write(
            fixture.path.join("src/.gitattributes"),
            "*.txt working-tree-encoding=UTF-16LE\n",
        )
        .expect("attributes");
        fs::write(fixture.path.join("src/new.txt"), "new\n").expect("new");

        let result = create(&CheckpointRequest {
            root_path: fixture.path.to_str().expect("utf8"),
            ref_name: "refs/poracode/checkpoints/thread/attributes",
            message: "Poracode checkpoint\n\n{}\n",
            timeout_ms: 10_000,
        });
        let message = result.expect_err("untracked content attributes must fall back");
        assert!(
            message.contains("attributes require fallback"),
            "unexpected error: {message}"
        );
        assert!(
            !index_has(&repo, "src/new.txt"),
            "the real index must stay untouched"
        );

        fs::write(
            fixture.path.join("src/.gitattributes"),
            "*.txt filter=normalize\n",
        )
        .expect("filter attributes");
        let filtered = create(&CheckpointRequest {
            root_path: fixture.path.to_str().expect("utf8"),
            ref_name: "refs/poracode/checkpoints/thread/attributes",
            message: "Poracode checkpoint\n\n{}\n",
            timeout_ms: 10_000,
        });
        assert!(
            filtered.is_err(),
            "untracked clean filters must fall back too"
        );

        fs::write(
            fixture.path.join("src/.gitattributes"),
            "*.txt text eol=lf\n",
        )
        .expect("benign attributes");
        let outcome = create(&CheckpointRequest {
            root_path: fixture.path.to_str().expect("utf8"),
            ref_name: "refs/poracode/checkpoints/thread/attributes",
            message: "Poracode checkpoint\n\n{}\n",
            timeout_ms: 10_000,
        })
        .expect("benign attributes checkpoint");
        assert!(
            tree_paths(&repo, outcome.tree.parse().expect("tree oid"))
                .iter()
                .any(|path| path == "src/new.txt")
        );
    }

    #[test]
    fn writes_an_unparented_commit_for_an_unborn_repository() {
        let fixture = TempRepo::new("unborn");
        let repo = fixture.repo();
        fs::write(fixture.path.join("first.txt"), "first\n").expect("first");

        let outcome = create(&CheckpointRequest {
            root_path: fixture.path.to_str().expect("utf8"),
            ref_name: "refs/poracode/checkpoints/thread/first",
            message: "Poracode checkpoint\n\n{}\n",
            timeout_ms: 10_000,
        })
        .expect("checkpoint");

        let checkpoint = repo
            .find_commit(outcome.commit.parse().expect("commit oid"))
            .expect("commit");
        assert_eq!(checkpoint.parent_count(), 0);
        assert!(
            tree_paths(&repo, outcome.tree.parse().expect("tree oid"))
                .iter()
                .any(|path| path == "first.txt")
        );
    }

    fn tree_blob(repo: &Repository, tree_oid: git2::Oid, path: &str) -> Option<String> {
        let tree = repo.find_tree(tree_oid).expect("tree");
        let entry = tree.get_path(FsPath::new(path)).ok()?;
        let blob = repo.find_blob(entry.id()).expect("blob");
        Some(String::from_utf8_lossy(blob.content()).into_owned())
    }

    #[test]
    fn limits_staging_to_the_project_root_subtree() {
        let fixture = TempRepo::new("subtree");
        let repo = fixture.repo();
        fs::create_dir_all(fixture.path.join("sub")).expect("sub");
        fs::write(fixture.path.join("root.txt"), "root\n").expect("root");
        fs::write(fixture.path.join("sub/file.txt"), "old\n").expect("file");
        commit_all(&repo, &fixture.path, "base");

        fs::write(fixture.path.join("root.txt"), "changed\n").expect("root change");
        fs::write(fixture.path.join("sub/file.txt"), "changed\n").expect("file change");
        fs::write(fixture.path.join("sub/new.txt"), "new\n").expect("new");
        let outcome = create(&CheckpointRequest {
            root_path: fixture.path.join("sub").to_str().expect("utf8"),
            ref_name: "refs/poracode/checkpoints/thread/subtree",
            message: "Poracode checkpoint\n\n{}\n",
            timeout_ms: 10_000,
        })
        .expect("checkpoint");

        let tree_oid = outcome.tree.parse().expect("tree oid");
        assert_eq!(
            tree_blob(&repo, tree_oid, "root.txt").as_deref(),
            Some("root\n"),
            "a sibling worktree change must stay out of the project checkpoint"
        );
        assert_eq!(
            tree_blob(&repo, tree_oid, "sub/file.txt").as_deref(),
            Some("changed\n")
        );
        assert_eq!(
            tree_blob(&repo, tree_oid, "sub/new.txt").as_deref(),
            Some("new\n")
        );
    }

    #[test]
    fn updates_an_existing_checkpoint_ref_and_keeps_head() {
        let fixture = TempRepo::new("update");
        let repo = fixture.repo();
        fs::write(fixture.path.join("first.txt"), "first\n").expect("first");
        let head_before = commit_all(&repo, &fixture.path, "base");
        fs::write(fixture.path.join("first.txt"), "second\n").expect("second");

        let first = create(&CheckpointRequest {
            root_path: fixture.path.to_str().expect("utf8"),
            ref_name: "refs/poracode/checkpoints/thread/item",
            message: "Poracode checkpoint\n\n{}\n",
            timeout_ms: 10_000,
        })
        .expect("first checkpoint");
        fs::write(fixture.path.join("first.txt"), "third\n").expect("third");
        let second = create(&CheckpointRequest {
            root_path: fixture.path.to_str().expect("utf8"),
            ref_name: "refs/poracode/checkpoints/thread/item",
            message: "Poracode checkpoint\n\n{}\n",
            timeout_ms: 10_000,
        })
        .expect("second checkpoint");

        assert_ne!(first.commit, second.commit);
        assert_eq!(
            repo.find_reference("refs/poracode/checkpoints/thread/item")
                .expect("ref")
                .target()
                .expect("target"),
            second.commit.parse().expect("oid")
        );
        assert_eq!(repo.head().expect("head").target(), Some(head_before));
    }
}
