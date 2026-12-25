//! Tracking-ref repair against a real checkout and a fake `gh`.

use std::path::Path;
use std::process::Command;

use super::*;
use crate::events::EventBus;
use crate::native_supervisor::git_workspace::GitWorkspaceService;

fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .expect("run git");
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

/// `feat` is one commit ahead of the tracking ref it follows.
struct Checkout {
    dir: tempfile::TempDir,
    pushed: String,
    head: String,
}

impl Checkout {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        git(path, &["init", "-q", "-b", "feat"]);
        for (key, value) in [
            ("user.name", "Test User"),
            ("user.email", "test@example.com"),
            ("remote.origin.url", "https://github.com/acme/app.git"),
            ("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"),
            ("branch.feat.remote", "origin"),
            ("branch.feat.merge", "refs/heads/feat"),
        ] {
            git(path, &["config", key, value]);
        }
        git(path, &["commit", "-q", "--allow-empty", "-m", "pushed"]);
        let pushed = git(path, &["rev-parse", "HEAD"]);
        git(path, &["update-ref", "refs/remotes/origin/feat", &pushed]);
        git(path, &["commit", "-q", "--allow-empty", "-m", "merged"]);
        let head = git(path, &["rev-parse", "HEAD"]);
        Self { dir, pushed, head }
    }

    fn location(&self) -> Value {
        json!({ "kind": "posix", "path": self.dir.path() })
    }

    fn tracking(&self) -> String {
        git(
            self.dir.path(),
            &[
                "for-each-ref",
                "--format=%(objectname)",
                "refs/remotes/origin/feat",
            ],
        )
    }

    /// What `gh` answers when asked for the branch; `None` fails the call.
    fn reconcile(&self, mut payload: Value, reply: Option<Value>) -> Value {
        let (forges, _, _forges_dir) = fake(move |_, invocation| {
            match (invocation.program.as_str(), invocation.args[0].as_str()) {
                ("git", _) => github_git(invocation),
                (_, "api") if invocation.args.get(1).is_some_and(|a| a == "graphql") => {
                    match &reply {
                        Some(reply) => ok(&reply.to_string()),
                        None => fail(1, "HTTP 502"),
                    }
                }
                _ => ok("[]"),
            }
        });
        let data = tempfile::tempdir().unwrap();
        let service =
            GitWorkspaceService::new(data.path().to_path_buf(), Arc::new(EventBus::new()), |_| {
                Ok(())
            });
        payload["projectLocation"] = self.location();
        payload["branch"] = json!("feat");
        payload["remote"] = json!("origin");
        let result = service
            .handle_git_reconcile_tracking_ref(&payload, Some(&forges))
            .unwrap();
        service.clean_shutdown();
        result
    }

    fn pull_request(&self, state: &str) -> Value {
        json!({ "mode": "pull-request",
            "repository": { "host": "https://github.com", "repository": "acme/app" },
            "pr": { "state": state, "headSha": self.head, "isCrossRepository": false } })
    }
}

fn branch(oid: Option<&str>) -> Value {
    let reference = oid.map(|oid| json!({ "target": { "oid": oid } }));
    json!({ "data": { "repository": { "ref": reference } } })
}

#[test]
fn a_merged_pull_request_whose_branch_is_gone_prunes_the_tracking_ref() {
    let checkout = Checkout::new();

    let result = checkout.reconcile(checkout.pull_request("merged"), Some(branch(None)));

    assert_eq!(result["action"], "pruned", "{result}");
    assert_eq!(result["from"], json!(checkout.pushed));
    assert_eq!(checkout.tracking(), "");
}

#[test]
fn work_that_is_not_in_the_merged_head_keeps_the_tracking_ref() {
    let checkout = Checkout::new();
    let path = checkout.dir.path();
    git(path, &["commit", "-q", "--allow-empty", "-m", "not pushed"]);

    let result = checkout.reconcile(checkout.pull_request("merged"), Some(branch(None)));

    assert_eq!(result["reason"], "local-not-in-merged-head", "{result}");
    assert_eq!(checkout.tracking(), checkout.pushed);
}

#[test]
fn a_closed_pull_request_never_prunes_and_a_failed_read_changes_nothing() {
    let checkout = Checkout::new();

    let closed = checkout.reconcile(checkout.pull_request("closed"), Some(branch(None)));
    let failed = checkout.reconcile(checkout.pull_request("merged"), None);
    let unreadable = checkout.reconcile(
        checkout.pull_request("merged"),
        Some(json!({ "data": { "repository": null } })),
    );

    assert_eq!(closed["reason"], "not-merged", "{closed}");
    assert_eq!(failed["reason"], "head-unknown", "{failed}");
    assert_eq!(unreadable["reason"], "head-unknown", "{unreadable}");
    assert_eq!(checkout.tracking(), checkout.pushed);
}

#[test]
fn the_forges_branch_head_fast_forwards_a_stale_tracking_ref() {
    let checkout = Checkout::new();

    let result = checkout.reconcile(
        json!({ "mode": "branch-head" }),
        Some(branch(Some(&checkout.head))),
    );

    assert_eq!(result["action"], "fast-forwarded", "{result}");
    assert_eq!(checkout.tracking(), checkout.head);
}

#[test]
fn another_repositorys_reading_is_not_trusted() {
    let checkout = Checkout::new();
    let mut payload = checkout.pull_request("merged");
    payload["repository"]["repository"] = json!("someone/else");

    let result = checkout.reconcile(payload, Some(branch(None)));

    assert_eq!(result["reason"], "repository-mismatch", "{result}");
    assert_eq!(checkout.tracking(), checkout.pushed);
}
