//! Create an internal WSL Git checkpoint through the native process owner.

use serde_json::{Value, json};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

const EMPTY_GIT_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const GIT_TIMEOUT_MS: u64 = 600_000;

const FALLBACK_IDENT: &[(&str, &str)] = &[
    ("GIT_AUTHOR_NAME", "Poracode"),
    ("GIT_AUTHOR_EMAIL", "checkpoints@poracode.local"),
    ("GIT_COMMITTER_NAME", "Poracode"),
    ("GIT_COMMITTER_EMAIL", "checkpoints@poracode.local"),
];

#[derive(Debug)]
struct GitFailure {
    stderr: String,
    message: String,
}

impl GitFailure {
    fn details(&self) -> String {
        if self.stderr.is_empty() {
            self.message.clone()
        } else {
            format!("{} {}", self.stderr, self.message)
        }
    }
}

fn is_cancelled(cancelled: &AtomicBool) -> bool {
    cancelled.load(Ordering::Acquire)
}

fn git(
    root: &str,
    args: &[&str],
    env: &[(&str, &str)],
    input: Option<&str>,
    cancelled: &AtomicBool,
) -> Result<String, GitFailure> {
    if is_cancelled(cancelled) {
        return Err(GitFailure {
            stderr: String::new(),
            message: "ECANCELED: checkpoint operation cancelled".into(),
        });
    }

    let mut command_env = serde_json::Map::new();
    for (key, value) in env {
        command_env.insert((*key).to_owned(), Value::String((*value).to_owned()));
    }
    command_env.insert("LC_ALL".into(), Value::String("C".into()));
    let mut body = json!({
        "cwd": root,
        "args": args,
        "env": command_env,
        "loginEnv": false,
        "timeoutMs": GIT_TIMEOUT_MS,
    });
    if let Some(input) = input {
        body["input"] = Value::String(input.to_owned());
    }

    let result = crate::commands::execute("/v1/git/exec", body, cancelled);
    if is_cancelled(cancelled) {
        return Err(GitFailure {
            stderr: String::new(),
            message: "ECANCELED: checkpoint operation cancelled".into(),
        });
    }
    let result = result.map_err(|message| GitFailure {
        stderr: String::new(),
        message,
    })?;

    let ok = result.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let stdout = result
        .get("stdout")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if ok {
        return Ok(stdout);
    }
    let stderr = result
        .get("stderr")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_owned();
    let message = result
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| result.get("error").and_then(Value::as_str))
        .map(str::to_owned)
        .unwrap_or_else(|| {
            let code = result
                .get("exitCode")
                .and_then(Value::as_i64)
                .map(|code| code.to_string())
                .unwrap_or_else(|| "unknown".into());
            format!("git exited with code {code}")
        });
    Err(GitFailure { stderr, message })
}

fn git_maybe(
    root: &str,
    args: &[&str],
    env: &[(&str, &str)],
    cancelled: &AtomicBool,
) -> Result<String, GitFailure> {
    match git(root, args, env, None, cancelled) {
        Ok(value) => Ok(value.trim().to_owned()),
        Err(error) if is_cancelled(cancelled) => Err(error),
        Err(_) => Ok(String::new()),
    }
}

fn normalize_absolute_path(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.contains('\0') || !Path::new(raw).is_absolute() {
        return None;
    }
    let mut normalized = PathBuf::new();
    for component in Path::new(raw).components() {
        match component {
            Component::RootDir => normalized.push("/"),
            Component::CurDir => {}
            Component::ParentDir => {
                if normalized != Path::new("/") {
                    normalized.pop();
                }
            }
            Component::Normal(part) => normalized.push(part),
            Component::Prefix(_) => return None,
        }
    }
    Some(normalized.to_string_lossy().into_owned())
}

fn valid_checkpoint_ref(value: &str) -> bool {
    let Some(suffix) = value.strip_prefix("refs/poracode/checkpoints/") else {
        return false;
    };
    let mut components = suffix.split('/');
    let valid_component = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    };
    matches!((components.next(), components.next(), components.next()),
        (Some(owner), Some(name), None) if valid_component(owner) && valid_component(name))
}

fn temp_index_path(index_path: &str) -> Result<String, String> {
    for _ in 0..8 {
        let mut random = [0_u8; 16];
        std::fs::File::open("/dev/urandom")
            .and_then(|mut file| file.read_exact(&mut random))
            .map_err(|error| format!("EGIT: could not generate temporary index name: {error}"))?;
        let suffix = random
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let candidate = format!("{index_path}.poracode-{suffix}");
        if !Path::new(&candidate).exists() {
            return Ok(candidate);
        }
    }
    Err("EGIT: could not allocate a unique temporary index path".into())
}

fn git_error(error: GitFailure) -> String {
    let details = error.details();
    let details = details.trim();
    if details.starts_with("ECANCELED:") {
        details.to_owned()
    } else {
        format!("EGIT: {details}")
    }
}

fn missing_identity(error: &GitFailure) -> bool {
    let details = error.details().to_ascii_lowercase();
    [
        "identity unknown",
        "unable to auto-detect email",
        "empty ident name",
        "no name was given",
        "no email was given",
    ]
    .iter()
    .any(|pattern| details.contains(pattern))
}

/// Create a checkpoint commit and update the requested checkpoint ref.
pub fn snapshot(body: Value, cancelled: &AtomicBool) -> Result<Value, String> {
    let Some(object) = body.as_object() else {
        return Err("EINVAL: body object required".into());
    };
    let root_input = object
        .get("projectRoot")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let Some(root) = normalize_absolute_path(root_input) else {
        return Err("ESCAPE: projectRoot is invalid".into());
    };
    let Some(ref_name) = object.get("ref").and_then(Value::as_str) else {
        return Err("EINVAL: invalid checkpoint ref".into());
    };
    if !valid_checkpoint_ref(ref_name) {
        return Err("EINVAL: invalid checkpoint ref".into());
    }
    let Some(metadata) = object.get("metadata").filter(|value| value.is_object()) else {
        return Err("EINVAL: metadata object required".into());
    };
    if is_cancelled(cancelled) {
        return Err("ECANCELED: checkpoint operation cancelled".into());
    }

    let result = (|| {
        git(
            &root,
            &["rev-parse", "--is-inside-work-tree"],
            &[],
            None,
            cancelled,
        )
        .map_err(git_error)?;
        let index_path = git(
            &root,
            &["rev-parse", "--path-format=absolute", "--git-path", "index"],
            &[],
            None,
            cancelled,
        )
        .map_err(git_error)?
        .trim()
        .to_owned();
        if index_path.is_empty() || !Path::new(&index_path).is_absolute() {
            return Err("EGIT: Git returned an invalid index path".into());
        }

        let temp_index = temp_index_path(&index_path)?;
        let env = [("GIT_INDEX_FILE", temp_index.as_str())];
        let snapshot = (|| {
            let base_tree = git_maybe(
                &root,
                &["rev-parse", "--verify", "HEAD^{tree}"],
                &[],
                cancelled,
            )
            .map_err(git_error)?;
            let base_tree = if base_tree.is_empty() {
                EMPTY_GIT_TREE
            } else {
                base_tree.as_str()
            };
            git(&root, &["read-tree", base_tree], &env, None, cancelled).map_err(git_error)?;
            git(&root, &["add", "-A", "--", "."], &env, None, cancelled).map_err(git_error)?;
            let tree = git(&root, &["write-tree"], &env, None, cancelled)
                .map_err(git_error)?
                .trim()
                .to_owned();
            let head = git_maybe(&root, &["rev-parse", "--verify", "HEAD"], &[], cancelled)
                .map_err(git_error)?;
            let mut commit_args = vec!["commit-tree", &tree];
            if !head.is_empty() {
                commit_args.extend(["-p", head.as_str()]);
            }
            commit_args.extend(["-F", "-"]);
            let metadata = serde_json::to_string(metadata).map_err(|error| {
                format!("EGIT: could not serialize checkpoint metadata: {error}")
            })?;
            let message = format!("Poracode checkpoint\n\n{metadata}\n");
            let commit_output = match git(&root, &commit_args, &env, Some(&message), cancelled) {
                Ok(output) => output,
                Err(error) => {
                    if !missing_identity(&error) {
                        return Err(git_error(error));
                    }
                    let mut retry_env = env.to_vec();
                    retry_env.extend(FALLBACK_IDENT.iter().copied());
                    git(&root, &commit_args, &retry_env, Some(&message), cancelled)
                        .map_err(git_error)?
                }
            };
            let commit = commit_output.trim().to_owned();
            if commit.is_empty() {
                return Err("EGIT: git returned an empty checkpoint commit".into());
            }
            git(
                &root,
                &["update-ref", ref_name, &commit],
                &[],
                None,
                cancelled,
            )
            .map_err(git_error)?;
            Ok(commit)
        })();
        let _ = std::fs::remove_file(&temp_index);
        snapshot
    })();

    result.map(|commit| json!({ "commit": commit }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use std::sync::atomic::AtomicU64;

    static TEST_SEQUENCE: AtomicU64 = AtomicU64::new(1);

    struct TestDirectory(PathBuf);

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn create_test_directory() -> Option<TestDirectory> {
        let base = std::env::temp_dir();
        for _ in 0..32 {
            let sequence = TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let path = base.join(format!(
                "poracode-wsl-checkpoint-{}-{sequence}",
                std::process::id()
            ));
            match std::fs::create_dir(&path) {
                Ok(()) => return Some(TestDirectory(path)),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(_) => return None,
            }
        }
        None
    }

    fn git(root: &Path, args: &[&str]) -> Option<Vec<u8>> {
        let output = Command::new("git")
            .arg("-C")
            .arg(root)
            .args(args)
            .output()
            .ok()?;
        output.status.success().then_some(output.stdout)
    }

    #[test]
    fn validates_root_ref_and_metadata() {
        let cancelled = AtomicBool::new(false);
        let invalid_root = snapshot(
            json!({"projectRoot":"relative","ref":"refs/poracode/checkpoints/a/b","metadata":{}}),
            &cancelled,
        )
        .err();
        assert!(invalid_root.is_some_and(|error| error.starts_with("ESCAPE:")));
        let invalid_ref = snapshot(
            json!({"projectRoot":"/tmp","ref":"refs/heads/main","metadata":{}}),
            &cancelled,
        )
        .err();
        assert!(invalid_ref.is_some_and(|error| error.starts_with("EINVAL:")));
        let invalid_metadata = snapshot(
            json!({"projectRoot":"/tmp","ref":"refs/poracode/checkpoints/a/b","metadata":[]}),
            &cancelled,
        )
        .err();
        assert!(invalid_metadata.is_some_and(|error| error.starts_with("EINVAL:")));
    }

    #[test]
    fn normalizes_absolute_project_root_and_restricts_ref_components() {
        assert_eq!(
            normalize_absolute_path("/tmp/a/../repo"),
            Some("/tmp/repo".into())
        );
        assert_eq!(normalize_absolute_path("../repo"), None);
        assert!(valid_checkpoint_ref(
            "refs/poracode/checkpoints/thread-1/snapshot_2"
        ));
        assert!(!valid_checkpoint_ref(
            "refs/poracode/checkpoints/thread/snapshot/extra"
        ));
        assert!(!valid_checkpoint_ref(
            "refs/poracode/checkpoints/../snapshot"
        ));
    }

    #[test]
    fn detects_missing_git_identity_from_localized_safe_error_text() {
        let missing = GitFailure {
            stderr: "Author identity unknown".into(),
            message: "git exited with code 128".into(),
        };
        let other = GitFailure {
            stderr: "fatal: reference already exists".into(),
            message: "git exited with code 128".into(),
        };
        assert!(missing_identity(&missing));
        assert!(!missing_identity(&other));
    }

    #[test]
    fn metadata_is_encoded_as_compact_json_trailer() {
        let metadata = json!({"threadId":"thread","version":1});
        let encoded = serde_json::to_string(&metadata).ok();
        assert_eq!(
            encoded.as_deref(),
            Some("{\"threadId\":\"thread\",\"version\":1}")
        );
        assert_eq!(
            encoded
                .map(|json| format!("Poracode checkpoint\n\n{json}\n"))
                .as_deref(),
            Some("Poracode checkpoint\n\n{\"threadId\":\"thread\",\"version\":1}\n")
        );
    }

    #[test]
    fn snapshots_worktree_without_rewriting_the_user_index_or_head() {
        let directory = create_test_directory();
        assert!(
            directory.is_some(),
            "could not create temporary Git fixture"
        );
        let Some(directory) = directory else {
            return;
        };
        let root = &directory.0;
        assert!(git(root, &["init", "--quiet"]).is_some());
        assert!(git(root, &["config", "user.name", "Checkpoint Test"]).is_some());
        assert!(git(root, &["config", "user.email", "checkpoint@example.test"]).is_some());
        assert!(std::fs::write(root.join("tracked.txt"), "before\n").is_ok());
        assert!(git(root, &["add", "tracked.txt"]).is_some());
        assert!(git(root, &["commit", "--quiet", "-m", "initial"]).is_some());

        assert!(std::fs::write(root.join("tracked.txt"), "after\n").is_ok());
        assert!(std::fs::write(root.join("staged.txt"), "staged\n").is_ok());
        assert!(git(root, &["add", "staged.txt"]).is_some());
        assert!(std::fs::write(root.join("untracked.txt"), "untracked\n").is_ok());

        let index_path = git(
            root,
            &["rev-parse", "--path-format=absolute", "--git-path", "index"],
        )
        .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_owned());
        assert!(index_path.is_some(), "could not locate fixture index");
        let Some(index_path) = index_path else {
            return;
        };
        let index_before = std::fs::read(&index_path).ok();
        assert!(index_before.is_some(), "could not read fixture index");
        let Some(index_before) = index_before else {
            return;
        };
        let head_before = git(root, &["rev-parse", "HEAD"])
            .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_owned());
        assert!(head_before.is_some(), "could not resolve fixture HEAD");
        let Some(head_before) = head_before else {
            return;
        };

        let cancelled = AtomicBool::new(false);
        let result = snapshot(
            json!({
                "projectRoot": root.to_string_lossy(),
                "ref": "refs/poracode/checkpoints/thread/snapshot",
                "metadata": {"threadId":"thread","snapshot":1}
            }),
            &cancelled,
        );
        let commit = result.ok().and_then(|value| {
            value
                .get("commit")
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
        assert!(
            commit.is_some(),
            "checkpoint snapshot did not return a commit"
        );
        let Some(commit) = commit else {
            return;
        };

        let head_after = git(root, &["rev-parse", "HEAD"])
            .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_owned());
        assert!(
            head_after.is_some(),
            "could not resolve fixture HEAD after snapshot"
        );
        let Some(head_after) = head_after else {
            return;
        };
        assert_eq!(head_after, head_before);
        assert_eq!(
            std::fs::read(&index_path).ok().as_deref(),
            Some(index_before.as_slice())
        );
        assert_eq!(
            git(root, &["show", &format!("{commit}:tracked.txt")])
                .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                .as_deref(),
            Some("after\n")
        );
        assert_eq!(
            git(root, &["show", &format!("{commit}:staged.txt")])
                .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                .as_deref(),
            Some("staged\n")
        );
        assert_eq!(
            git(root, &["show", &format!("{commit}:untracked.txt")])
                .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                .as_deref(),
            Some("untracked\n")
        );
    }
}
