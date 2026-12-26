#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::collections::BTreeMap;
use std::fs;

use super::*;

type Reply = dyn Fn(&Place, &Invocation) -> Result<ToolOutput, RunError> + Send + Sync;

/// Stands in for git and the source-host tools, and records what ran.
struct FakeRuntime {
    calls: Mutex<Vec<(Place, Invocation)>>,
    reply: Box<Reply>,
    env: BTreeMap<String, String>,
    files: BTreeMap<String, String>,
    /// Whether the test answers which repository `gh` acts on itself.
    names_repository: bool,
}

impl ForgeRuntime for FakeRuntime {
    fn run(&self, place: &Place, invocation: &Invocation) -> Result<ToolOutput, RunError> {
        self.calls
            .lock()
            .unwrap()
            .push((place.clone(), invocation.clone()));
        // Unless a test says otherwise, `gh` names `github.com/acme/app`, or what
        // the machine's `GH_REPOSITORY` entry holds.
        let asks_repository = invocation.program == "gh"
            && invocation.args.iter().map(String::as_str).eq([
                "repo",
                "view",
                "--json",
                "nameWithOwner,url,viewerPermission",
            ]);
        if asks_repository && !self.names_repository {
            let default = r#"{"nameWithOwner":"acme/app","url":"https://github.com/acme/app"}"#;
            return ok(self
                .files
                .get(GH_REPOSITORY)
                .map_or(default, String::as_str));
        }
        (self.reply)(place, invocation)
    }

    fn environment(&self, _place: &Place) -> BTreeMap<String, String> {
        self.env.clone()
    }

    fn read_file(&self, _place: &Place, path: &str) -> Result<Option<String>, String> {
        Ok(self.files.get(path).cloned())
    }
}

fn ok(stdout: &str) -> Result<ToolOutput, RunError> {
    Ok(ToolOutput {
        code: Some(0),
        stdout: stdout.to_owned(),
        stderr: String::new(),
    })
}

fn fail(code: i32, stderr: &str) -> Result<ToolOutput, RunError> {
    Ok(ToolOutput {
        code: Some(code),
        stdout: String::new(),
        stderr: stderr.to_owned(),
    })
}

fn fake(
    reply: impl Fn(&Place, &Invocation) -> Result<ToolOutput, RunError> + Send + Sync + 'static,
) -> (ForgeService, Arc<FakeRuntime>, tempfile::TempDir) {
    fake_machine(&[], &[], reply)
}

const GH_REPOSITORY: &str = "gh repo view";

/// A fake whose reply also names the repository `gh` acts on.
fn fake_gh(
    reply: impl Fn(&Place, &Invocation) -> Result<ToolOutput, RunError> + Send + Sync + 'static,
) -> (ForgeService, Arc<FakeRuntime>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FakeRuntime {
        calls: Mutex::new(Vec::new()),
        reply: Box::new(reply),
        env: BTreeMap::new(),
        files: BTreeMap::new(),
        names_repository: true,
    });
    let service = ForgeService::with_runtime(dir.path().to_path_buf(), runtime.clone());
    (service, runtime, dir)
}

/// A machine with these environment variables and files.
fn fake_machine(
    env: &[(&str, &str)],
    files: &[(&str, &str)],
    reply: impl Fn(&Place, &Invocation) -> Result<ToolOutput, RunError> + Send + Sync + 'static,
) -> (ForgeService, Arc<FakeRuntime>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let pairs = |list: &[(&str, &str)]| {
        list.iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect()
    };
    let runtime = Arc::new(FakeRuntime {
        calls: Mutex::new(Vec::new()),
        reply: Box::new(reply),
        env: pairs(env),
        files: pairs(files),
        names_repository: false,
    });
    let service = ForgeService::with_runtime(dir.path().to_path_buf(), runtime.clone());
    (service, runtime, dir)
}

fn wsl_project() -> Value {
    json!({
        "kind": "wsl",
        "distro": "Ubuntu",
        "linuxPath": "/home/me/repo",
        "uncPath": r"\\wsl.localhost\Ubuntu\home\me\repo",
    })
}

/// A checkout of `github.com/acme/app` with no upstream.
fn github_git(invocation: &Invocation) -> Result<ToolOutput, RunError> {
    match invocation.args[0].as_str() {
        "remote" if invocation.args[1] == "-v" => {
            ok("origin\tgit@github.com:acme/app.git (fetch)\n")
        }
        "remote" => ok("git@github.com:acme/app.git\n"),
        _ => fail(128, "fatal: no upstream configured"),
    }
}

#[test]
fn a_wsl_project_runs_git_and_gh_in_its_distro() {
    let (service, runtime, _dir) = fake(|_, invocation| match invocation.program.as_str() {
        "git" => github_git(invocation),
        _ => ok("[]"),
    });

    let listed = service
        .dispatch("ghListPrs", &json!({ "projectLocation": wsl_project() }))
        .unwrap();

    assert_eq!(listed, json!({ "prs": {} }));
    let calls = runtime.calls.lock().unwrap();
    assert!(calls.iter().any(|(_, call)| call.program == "gh"));
    assert!(calls.iter().all(|(place, _)| *place
        == Place::Wsl {
            distro: "Ubuntu".into(),
            cwd: "/home/me/repo".into()
        }));
}

#[test]
fn a_git_failure_is_an_error_and_not_a_missing_repository() {
    let (service, _runtime, _dir) =
        fake(|_, _| fail(128, "fatal: detected dubious ownership in repository"));
    let error = service
        .dispatch(
            "forgeGetRepository",
            &json!({ "projectLocation": wsl_project() }),
        )
        .unwrap_err();
    assert!(error.contains("dubious ownership"), "{error}");

    let (service, _runtime, _dir) = fake(|_, _| {
        fail(
            128,
            "fatal: not a git repository (or any of the parent directories)",
        )
    });
    let found = service
        .dispatch(
            "forgeGetRepository",
            &json!({ "projectLocation": wsl_project() }),
        )
        .unwrap();
    assert_eq!(found, json!({ "repository": null }));

    let (service, _runtime, _dir) = fake(|_, _| Err(RunError::Missing));
    assert!(
        service
            .dispatch(
                "forgeGetRepository",
                &json!({ "projectLocation": wsl_project() })
            )
            .unwrap_err()
            .contains("Git is not installed")
    );
}

#[test]
fn parses_git_remote_urls_across_forges() {
    let gh = parse_forge_remote("git@github.com:Porabuild/Poracode.git", "origin").unwrap();
    assert_eq!(gh.host, "https://github.com");
    assert_eq!(gh.path, "Porabuild/Poracode");
    assert_eq!(known_forge(&gh.host), Some(ForgeKind::GitHub));

    let gl = parse_forge_remote("https://gitlab.com/org/team/sub/repo.git", "origin").unwrap();
    assert_eq!(gl.host, "https://gitlab.com");
    assert_eq!(gl.path, "org/team/sub/repo");
    assert_eq!(known_forge(&gl.host), Some(ForgeKind::GitLab));

    let gitea = parse_forge_remote("ssh://git@gitea.com:2222/alice/demo.git", "upstream").unwrap();
    assert_eq!(gitea.host, "https://gitea.com");
    assert_eq!(gitea.path, "alice/demo");
    assert_eq!(gitea.remote, "upstream");
    assert_eq!(known_forge(&gitea.host), Some(ForgeKind::Gitea));

    let bb = parse_forge_remote("https://bitbucket.org/acme/widget.git", "origin").unwrap();
    assert_eq!(bb.host, "https://bitbucket.org");
    assert_eq!(bb.path, "acme/widget");
    assert_eq!(known_forge(&bb.host), Some(ForgeKind::Bitbucket));

    let az_https =
        parse_forge_remote("https://dev.azure.com/myorg/myproj/_git/myrepo", "origin").unwrap();
    assert_eq!(az_https.host, "https://dev.azure.com/myorg");
    assert_eq!(az_https.path, "myproj/myrepo");
    assert_eq!(known_forge(&az_https.host), Some(ForgeKind::AzureDevOps));

    let az_ssh =
        parse_forge_remote("git@ssh.dev.azure.com:v3/myorg/myproj/myrepo", "origin").unwrap();
    assert_eq!(az_ssh.host, "https://dev.azure.com/myorg");
    assert_eq!(az_ssh.path, "myproj/myrepo");

    let line =
        parse_git_remote_fetch_line("origin\tgit@github.com:a/b.git (fetch) [blob:none]").unwrap();
    assert_eq!(
        line,
        ("origin".to_owned(), "git@github.com:a/b.git".to_owned())
    );
    assert!(parse_git_remote_fetch_line("origin\tgit@github.com:a/b.git (push)").is_none());
}

#[test]
fn maps_pr_states_accurately() {
    assert_eq!(map_pr_state("MERGED", false), "merged");
    assert_eq!(map_pr_state("MERGED", true), "merged");
    assert_eq!(map_pr_state("CLOSED", false), "closed");
    assert_eq!(map_pr_state("DECLINED", false), "closed");
    assert_eq!(map_pr_state("OPEN", true), "draft");
    assert_eq!(map_pr_state("OPEN", false), "open");
    assert_eq!(map_pr_state("opened", false), "open");
}

#[test]
fn forge_get_repository_on_temp_git_repo() {
    let dir = tempfile::tempdir().expect("tempdir");
    let repo_path = dir.path().join("repo");
    fs::create_dir_all(&repo_path).expect("mkdir");
    let init = Command::new("git")
        .current_dir(&repo_path)
        .args(["init"])
        .output()
        .expect("git init");
    assert!(init.status.success());
    let add_remote = Command::new("git")
        .current_dir(&repo_path)
        .args([
            "remote",
            "add",
            "origin",
            "https://gitlab.com/acme/sub/proj.git",
        ])
        .output()
        .expect("git remote add");
    assert!(add_remote.status.success());

    // A listener that hangs up stands in for the host, so no real login is asked about.
    let host = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
    let address = host.local_addr().expect("address");
    std::thread::spawn(move || host.incoming().for_each(drop));
    let svc = ForgeService::new_with_api_override(
        dir.path().to_path_buf(),
        format!("http://{address}"),
        "Bearer test".to_owned(),
    );
    assert!(svc.handles_method("forgeGetRepository"));
    assert!(svc.handles_method("ghListPullRequests"));
    assert!(!svc.handles_method("unknownMethod"));

    let res = svc
        .dispatch(
            "forgeGetRepository",
            &json!({
                "projectLocation": {
                    "kind": "posix",
                    "path": repo_path.to_string_lossy()
                }
            }),
        )
        .expect("dispatch forgeGetRepository");

    let repository = &res["repository"];
    assert_eq!(repository["forge"], "gitlab");
    assert_eq!(repository["host"], "https://gitlab.com");
    assert_eq!(repository["repository"], "acme/sub/proj");
    assert_eq!(repository["remote"], "origin");
    assert_eq!(repository["capabilities"]["viewedFiles"], "host");
}

/// The token a command was given. `None` leaves the choice to `gh`.
fn token_of(invocation: &Invocation) -> Option<&str> {
    let mut tokens = invocation.env.iter().rev();
    tokens
        .find(|(key, _)| key == "GH_TOKEN")
        .map(|(_, token)| token.as_str())
        .filter(|token| !token.is_empty())
}

/// `gh` with two signed-in accounts, `me` (active) and `work`, over `git`.
/// Each account's token is its login with a `-token` suffix.
fn two_accounts(invocation: &Invocation) -> Result<ToolOutput, RunError> {
    if invocation.program == "git" {
        return github_git(invocation);
    }
    let token = token_of(invocation);
    let args: Vec<&str> = invocation.args.iter().map(String::as_str).collect();
    match args.as_slice() {
        [
            "auth",
            "token",
            "--hostname",
            "github.com",
            "--user",
            login @ ("me" | "work"),
        ] => ok(&format!("{login}-token\n")),
        ["auth", "token", ..] => fail(1, "no oauth token found for secret-in-stderr"),
        ["auth", "status"] => ok(concat!(
            "github.com\n",
            "  \u{2713} Logged in to github.com account me (keyring)\n",
            "  - Active account: true\n",
            "  \u{2713} Logged in to github.com account work (keyring)\n",
            "  - Active account: false\n",
        )),
        ["api", "user", ..] => ok(&format!(
            "{}\n",
            token.map_or("me", |token| token.trim_end_matches("-token"))
        )),
        _ => ok("[]"),
    }
}

fn account(login: &str) -> Value {
    json!({ "forge": "github", "host": "https://github.com", "login": login })
}

fn pr_calls(runtime: &FakeRuntime) -> Vec<Invocation> {
    let calls = runtime.calls.lock().unwrap();
    calls
        .iter()
        .filter(|(_, call)| call.program == "gh" && call.args[0] == "pr")
        .map(|(_, call)| call.clone())
        .collect()
}

#[test]
fn a_selected_account_acts_with_its_own_token_and_never_shows_it() {
    let (service, runtime, _dir) = fake(|_, invocation| two_accounts(invocation));
    service
        .dispatch(
            "forgePostPrComment",
            &json!({
                "projectLocation": wsl_project(),
                "forgeAccount": account("work"),
                "prNumber": 7,
                "body": "hello",
            }),
        )
        .unwrap();

    let calls = runtime.calls.lock().unwrap();
    let posted = &calls.last().unwrap().1;
    assert_eq!(posted.args[0], "api");
    assert!(
        posted
            .env
            .contains(&("GH_TOKEN".to_owned(), "work-token".to_owned()))
    );
    assert!(
        calls
            .iter()
            .all(|(_, call)| call.args.iter().all(|arg| !arg.contains("-token")))
    );
}

#[test]
fn an_unavailable_or_mismatched_account_is_refused_without_a_fallback() {
    let list = json!({ "projectLocation": wsl_project(), "forgeAccount": account("ghost") });

    let (service, runtime, _dir) = fake(|_, invocation| two_accounts(invocation));
    let error = service.dispatch("forgeListPrs", &list).unwrap_err();
    assert!(error.contains("\"ghost\""), "{error}");
    assert!(!error.contains("secret-in-stderr"), "{error}");
    assert!(pr_calls(&runtime).is_empty());

    // The environment's token belongs to somebody else.
    let (service, runtime, _dir) =
        fake(
            |_, invocation| match invocation.args.first().map(String::as_str) {
                Some("auth") => ok("me-token"),
                _ => two_accounts(invocation),
            },
        );
    let error = service.dispatch("forgeListPrs", &list).unwrap_err();
    assert!(error.contains("different account"), "{error}");
    assert!(pr_calls(&runtime).is_empty());

    let (service, _runtime, _dir) = fake(|_, invocation| two_accounts(invocation));
    let error = service
        .dispatch(
            "forgeListPrs",
            &json!({
                "projectLocation": wsl_project(),
                "forgeAccount": {
                    "forge": "github",
                    "host": "https://corp.ghe.com",
                    "login": "work",
                },
            }),
        )
        .unwrap_err();
    assert!(error.contains("does not match"), "{error}");
}

#[test]
fn a_repository_reports_the_account_that_would_be_used() {
    let (service, _runtime, _dir) = fake(|_, invocation| two_accounts(invocation));
    let found = service
        .dispatch(
            "forgeGetRepository",
            &json!({ "projectLocation": wsl_project() }),
        )
        .unwrap();
    assert_eq!(found["repository"]["account"], account("me"));
}

#[test]
fn an_account_of_another_host_is_refused() {
    let resolve = |remote: &'static str, host: &str| {
        let (service, _runtime, _dir) = fake(move |_, invocation| {
            if invocation.program == "git" && invocation.args[0] == "remote" {
                return ok(&format!("origin\t{remote} (fetch)\n"));
            }
            two_accounts(invocation)
        });
        service.dispatch(
            "forgeGetRepository",
            &json!({
                "projectLocation": wsl_project(),
                "forgeAccount": { "forge": "github", "host": host, "login": "work" },
            }),
        )
    };
    let github = "https://github.com";
    for (remote, host) in [
        ("https://git.corp.example/acme/app.git", github),
        (
            "https://github.com/acme/app.git",
            "https://github.com.example",
        ),
    ] {
        let error = resolve(remote, host).unwrap_err();
        assert_eq!(error, HOST_MISMATCH, "{remote} as {host}");
    }
    for remote in [
        "https://github.com/acme/app.git",
        "git@github.com-work:acme/app.git",
    ] {
        assert!(resolve(remote, github).is_ok(), "{remote}");
    }
}

/// A GitHub pull request as `gh` prints it, seen through a branch and its details.
fn auto_fix_of(is_fork: Option<bool>, push_url: &'static str) -> [Value; 2] {
    let (service, _runtime, _dir) = fake(move |_, invocation| {
        if invocation.args.iter().any(|arg| arg == "--push") {
            return ok(push_url);
        }
        if invocation.args.first().is_some_and(|arg| arg == "pr") {
            let mut raw = json!({
                "number": 7, "state": "OPEN", "headRefOid": "abc",
                "headRefName": "main", "baseRefName": "main",
            });
            if let Some(is_fork) = is_fork {
                raw["isCrossRepository"] = json!(is_fork);
            }
            let list = invocation.args[1] == "list";
            return ok(&if list { json!([raw]) } else { raw }.to_string());
        }
        two_accounts(invocation)
    });
    let call = |method: &str| {
        service
            .dispatch(method, &on_host(json!({ "prNumber": 7, "branch": "main" })))
            .unwrap()
    };
    let capability = |source: &Value| source["capabilities"]["autoFix"].clone();
    [
        capability(&call("forgeGetPrForBranch")["source"]),
        capability(&call("forgeGetPrDetails")["details"]["source"]),
    ]
}

#[test]
fn only_a_branch_of_this_repository_can_be_fixed_automatically() {
    let origin = "git@github.com:acme/app.git\n";
    assert_eq!(auto_fix_of(Some(false), origin), [true, true]);
    assert_eq!(auto_fix_of(Some(true), origin), [false, false]);
    assert_eq!(auto_fix_of(None, origin), [false, false]);
    let elsewhere = "https://git.example/acme/app.git\n";
    assert_eq!(auto_fix_of(Some(false), elsewhere), [false, false]);
}

#[test]
fn an_unknown_merge_method_is_refused() {
    let (service, runtime, _dir) = fake(|_, invocation| two_accounts(invocation));
    let merged = service.dispatch(
        "forgeMergePr",
        &on_host(json!({ "prNumber": 7, "method": "fast-forward" })),
    );
    assert!(merged.is_err());
    assert!(pr_calls(&runtime).is_empty());
}

#[test]
fn a_workflow_is_read_from_the_default_branch_not_the_checkout() {
    let (service, _runtime, _dir) = fake(|_, invocation| {
        if invocation.program == "git" {
            return github_git(invocation);
        }
        match invocation.args.get(1).map(String::as_str) {
            Some("repos/acme/app") => ok("trunk\n"),
            Some("repos/acme/app/actions/workflows/3") => ok(r#"{"path": "ci.yml"}"#),
            _ => ok("{}"),
        }
    });
    let result = service
        .dispatch(
            "ghGetWorkflowDefinition",
            &json!({ "projectLocation": wsl_project(), "workflowId": 3 }),
        )
        .unwrap();
    assert_eq!(result["definition"]["defaultBranch"], "trunk");
    assert_eq!(result["definition"]["ref"], "trunk");
}

#[test]
fn a_clone_uses_the_account_that_listed_the_repository() {
    let (service, runtime, _dir) = fake(|_, invocation| two_accounts(invocation));
    service
        .clone_github(
            &json!({"kind": "posix", "path": "/home/me"}),
            &json!({ "host": "github.com", "login": "work" }),
            "acme/app",
            "app",
        )
        .unwrap();
    let calls = runtime.calls.lock().unwrap();
    let (place, clone) = calls.last().unwrap();
    assert_eq!(clone.args, ["repo", "clone", "acme/app", "app"]);
    assert!(
        clone
            .env
            .contains(&("GH_TOKEN".to_owned(), "work-token".to_owned()))
    );
    assert!(matches!(place, Place::Host(_)));
}

#[test]
fn wsl_clone_uses_the_selected_account_over_https_without_an_ssh_prompt() {
    let (service, runtime, _dir) = fake(|_, invocation| match invocation.program.as_str() {
        "git" => ok(""),
        _ => two_accounts(invocation),
    });
    let clone = |repo| service.clone_github(&wsl_project(), &account("work"), repo, "/home/me/app");
    for invalid in ["acme/../app", "acme/app?x", "https://other.test/acme/app"] {
        assert!(clone(invalid).is_err());
    }
    assert!(runtime.calls.lock().unwrap().is_empty());
    clone("acme/app").unwrap();
    let calls = runtime.calls.lock().unwrap();
    let (place, clone) = calls.last().unwrap();
    assert!(matches!(place, Place::Wsl { .. }));
    assert_eq!(clone.program, "git");
    assert_eq!(
        clone.args,
        [
            "-c",
            "credential.https://github.com.helper=",
            "-c",
            "credential.https://github.com.helper=!gh auth git-credential",
            "clone",
            "--",
            "https://github.com/acme/app.git",
            "/home/me/app",
        ]
    );
    assert!(
        clone
            .env
            .contains(&("GH_TOKEN".to_owned(), "work-token".to_owned()))
    );
    assert!(
        clone
            .env
            .contains(&("GIT_TERMINAL_PROMPT".to_owned(), "0".to_owned()))
    );
}

#[test]
fn submodules_of_a_clone_use_the_same_account_on_its_host_only() {
    let (service, runtime, _dir) = fake(|_, invocation| match invocation.program.as_str() {
        "git" => ok(""),
        _ => two_accounts(invocation),
    });
    service
        .download_github_submodules(
            &wsl_project(),
            &json!({ "host": "github.com", "login": "work" }),
        )
        .unwrap();
    let calls = runtime.calls.lock().unwrap();
    let (_, update) = calls.last().unwrap();
    assert_eq!(update.program, "git");
    assert_eq!(
        update.args[..7],
        [
            "-c",
            "credential.https://github.com.helper=",
            "-c",
            "credential.https://github.com.helper=!gh auth git-credential",
            "submodule",
            "update",
            "--init",
        ]
    );
    let has = |key: &str, value: &str| update.env.contains(&(key.to_owned(), value.to_owned()));
    assert!(has("GH_TOKEN", "work-token") && has("GIT_TERMINAL_PROMPT", "0"));
}

#[test]
fn attachments_are_uploaded_only_from_inside_the_checkout() {
    let outside = tempfile::tempdir().unwrap();
    let checkout = outside.path().join("repo");
    fs::create_dir_all(checkout.join("shots")).unwrap();
    fs::write(checkout.join("shots/after.PNG"), b"image").unwrap();
    fs::write(checkout.join("notes.txt"), b"text").unwrap();
    fs::write(outside.path().join("secret.png"), b"image").unwrap();
    let (service, runtime, _dir) = fake(|_, invocation| two_accounts(invocation));
    let attach = |path: &str| {
        service.dispatch(
            "forgeAttachPrFiles",
            &json!({
                "projectLocation": { "kind": "posix", "path": checkout.to_string_lossy() },
                "prNumber": 4,
                "attachments": [{ "path": path, "alt": "After" }],
            }),
        )
    };

    attach("shots/after.PNG").unwrap();
    assert_eq!(
        pr_calls(&runtime)[0].args,
        ["pr", "edit", "4", "--attach", "./shots/after.PNG#After"]
    );

    for refused in [
        "../secret.png",
        "shots/../../secret.png",
        "/etc/passwd.png",
        "C:secret.png",
        "notes.txt",
        "shots",
        "missing.png",
    ] {
        attach(refused).unwrap_err();
    }
    assert_eq!(pr_calls(&runtime).len(), 1);
}

#[test]
fn a_wsl_attachment_that_links_outside_the_checkout_is_refused() {
    let (service, runtime, _dir) = fake(|_, invocation| match invocation.program.as_str() {
        "/bin/sh" => ok("/home/me/repo\n/home/me/.ssh/key.png\n"),
        _ => two_accounts(invocation),
    });
    service
        .dispatch(
            "forgeAttachPrFiles",
            &json!({
                "projectLocation": wsl_project(),
                "prNumber": 4,
                "attachments": [{ "path": "link.png" }],
            }),
        )
        .unwrap_err();
    assert!(pr_calls(&runtime).is_empty());
}

fn on_host(payload: Value) -> Value {
    let mut payload = payload;
    payload["projectLocation"] = wsl_project();
    payload
}

#[test]
fn details_carry_checks_and_queue_state() {
    let (service, _runtime, _dir) = fake(|_, invocation| {
        if invocation.args.first().is_some_and(|arg| arg == "pr") {
            return ok(&json!({
                "number": 7,
                "state": "OPEN",
                "headRefOid": "abc",
                "baseRefName": "main",
                "createdAt": "2026-01-01T00:00:00Z",
                "statusCheckRollup": [
                    { "name": "unit", "status": "COMPLETED", "conclusion": "FAILURE" },
                    { "context": "legacy", "state": "PENDING", "targetUrl": "https://ci" },
                ],
                "comments": [{ "id": "C1", "author": { "login": "you" }, "body": "hi" }],
            })
            .to_string());
        }
        if invocation.args.get(1).is_some_and(|arg| arg == "graphql") {
            return ok(&json!({ "data": { "repository": { "pullRequest": {
                "headRefOid": "abc",
                "baseRefName": "main",
                "isMergeQueueEnabled": true,
                "isInMergeQueue": false,
                "reactionGroups": [{ "content": "ROCKET", "viewerHasReacted": true,
                    "reactors": { "totalCount": 2 } }],
                "comments": { "nodes": [] },
                "timelineItems": { "nodes": [
                    { "__typename": "MergedEvent", "id": "M", "createdAt": "2026-01-02T00:00:00Z" },
                    { "__typename": "ClosedEvent", "id": "X", "createdAt": "2026-01-02T00:00:00Z" },
                ] },
            } } } })
            .to_string());
        }
        two_accounts(invocation)
    });
    let result = service
        .dispatch("forgeGetPrDetails", &on_host(json!({ "prNumber": 7 })))
        .unwrap();
    assert_eq!(result["pr"]["checksStatus"], "FAILURE");
    assert_eq!(result["details"]["checks"][1]["name"], "legacy");
    assert_eq!(result["details"]["checks"][1]["url"], "https://ci");
    assert_eq!(result["isInMergeQueue"], false);
    assert_eq!(result["details"]["reactions"][0]["content"], "rocket");
    let kinds: Vec<&str> = result["details"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .map(|event| event["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["opened", "merged"]);
}

#[test]
fn resolved_review_threads_stay_resolved() {
    let (service, _runtime, _dir) = fake(|_, invocation| {
        if invocation.args.get(1).is_some_and(|arg| arg == "graphql") {
            return ok(concat!(
                r#"{"id":"T1","isResolved":true,"isOutdated":false,"path":"a.rs","line":3,"diffSide":"RIGHT","comments":{"nodes":[]}}"#,
                "\n",
                r#"{"id":"T2","isResolved":false,"isOutdated":true,"line":null,"comments":{"nodes":[]}}"#,
                "\n",
            ));
        }
        two_accounts(invocation)
    });
    let result = service
        .dispatch(
            "forgeGetPrReviewComments",
            &on_host(json!({ "prNumber": 7 })),
        )
        .unwrap();
    assert_eq!(result["threads"][0]["isResolved"], true);
    assert_eq!(result["threads"][0]["side"], "RIGHT");
    assert_eq!(result["threads"][1]["isResolved"], false);
    assert!(result["threads"][1].get("line").is_none());
}

#[test]
fn pending_checks_are_listed_and_failures_are_reported() {
    let checks = on_host(json!({ "branch": "feature" }));
    let run = |reply: fn() -> Result<ToolOutput, RunError>| {
        let (service, _runtime, _dir) = fake(move |_, invocation| {
            if invocation.args.first().is_some_and(|arg| arg == "pr") {
                return reply();
            }
            two_accounts(invocation)
        });
        service.dispatch("forgeGetPrChecks", &checks)
    };
    let pending = run(|| {
        Ok(ToolOutput {
            code: Some(8),
            stdout: r#"[{"name":"unit","state":"QUEUED","bucket":"pending"}]"#.to_owned(),
            stderr: String::new(),
        })
    })
    .unwrap();
    assert_eq!(pending["checks"][0]["state"], "QUEUED");
    let none = run(|| fail(1, "no checks reported on the 'feature' branch")).unwrap();
    assert_eq!(none["checks"], json!([]));
    run(|| fail(1, "HTTP 502")).unwrap_err();
}

#[test]
fn only_your_own_unchanged_comment_can_be_edited() {
    let (service, runtime, _dir) = fake(|_, invocation| {
        if invocation.args.first().is_some_and(|arg| arg == "pr") {
            return ok(&json!({ "number": 7, "comments": [
                { "id": "MINE", "author": { "login": "me" }, "body": "old" },
                { "id": "THEIRS", "author": { "login": "other" }, "body": "old" },
            ] })
            .to_string());
        }
        two_accounts(invocation)
    });
    let edit = |id: &str, expected: &str| {
        service.dispatch(
            "forgeEditPrComment",
            &on_host(json!({
                "prNumber": 7,
                "commentId": id,
                "body": "new",
                "expectedBody": expected,
            })),
        )
    };
    let writes = || {
        let calls = runtime.calls.lock().unwrap();
        calls
            .iter()
            .filter(|(_, call)| call.input == b"new")
            .count()
    };
    assert!(edit("THEIRS", "old").unwrap_err().contains("own comments"));
    assert!(edit("MINE", "stale").unwrap_err().contains("changed"));
    assert_eq!(writes(), 0);
    edit("MINE", "old").unwrap();
    assert_eq!(writes(), 1);
}

#[test]
fn descriptions_go_through_stdin_and_auto_merge_guards_the_head() {
    let (service, runtime, _dir) = fake(|_, invocation| two_accounts(invocation));
    service
        .dispatch(
            "forgeEditPr",
            &on_host(json!({ "prNumber": 7, "body": "long text" })),
        )
        .unwrap();
    service
        .dispatch(
            "forgeSetPrAutoMerge",
            &on_host(json!({
                "prNumber": 7,
                "enabled": true,
                "method": "squash",
                "expectedHeadSha": "abc123",
            })),
        )
        .unwrap();
    service
        .dispatch(
            "forgeListPullRequestsInState",
            &on_host(json!({ "state": "closed" })),
        )
        .unwrap();
    let calls = pr_calls(&runtime);
    assert_eq!(calls[0].input, b"long text");
    assert!(!calls[0].args.iter().any(|arg| arg == "long text"));
    assert_eq!(
        calls[1].args,
        [
            "pr",
            "merge",
            "7",
            "--auto",
            "--squash",
            "--match-head-commit",
            "abc123"
        ]
    );
    assert!(
        calls[2]
            .args
            .windows(2)
            .any(|pair| pair == ["--search", "is:unmerged"])
    );
}

/// A GitLab checkout in WSL, whose requests are answered by the distro helper.
fn gitlab(invocation: &Invocation) -> Result<ToolOutput, RunError> {
    match invocation.program.as_str() {
        "git" if invocation.args[0] == "remote" => ok(concat!(
            "origin\thttps://gitlab.com/acme/app.git (fetch)\n",
            "origin\thttps://gitlab.com/acme/app.git (push)\n",
        )),
        "git" => fail(1, ""),
        "/bin/sh" => ok(&json!({
            "ok": true,
            "status": 200,
            "headers": {},
            "bodyBase64": base64::engine::general_purpose::STANDARD.encode(r#"{"username":"me","sha":"abc123"}"#),
        })
        .to_string()),
        _ => ok("stored-token"),
    }
}

fn sent(runtime: &FakeRuntime) -> Vec<Value> {
    let calls = runtime.calls.lock().unwrap();
    calls
        .iter()
        .filter(|(_, call)| call.program == "/bin/sh")
        .map(|(_, call)| serde_json::from_slice(&call.input).unwrap())
        .collect()
}

#[test]
fn what_a_host_cannot_do_is_refused_and_not_reported_as_done() {
    let (service, runtime, _dir) = fake(|_, invocation| gitlab(invocation));
    for (method, payload) in [
        // GitLab has no group reviewers and no such reaction.
        (
            "forgeRequestPrReviewers",
            json!({ "prNumber": 2, "add": [{ "id": "1", "team": true }], "remove": [] }),
        ),
        (
            "forgeSetPrReaction",
            json!({ "prNumber": 2, "content": "+100", "reacted": true }),
        ),
        ("forgeUpdatePrBranch", json!({ "prNumber": 2 })),
        (
            "forgeSetPrAutoMerge",
            json!({ "prNumber": 2, "enabled": true }),
        ),
        (
            "forgeMergePr",
            json!({ "prNumber": 2, "method": "merge", "admin": true }),
        ),
        ("forgeMergePr", json!({ "prNumber": 2, "method": "rebase" })),
        (
            "forgeMergePrAtHead",
            json!({ "prNumber": 2, "method": "merge" }),
        ),
        (
            "forgeSubmitPrReview",
            json!({ "prNumber": 2, "decision": "request-changes", "body": "no" }),
        ),
    ] {
        service
            .dispatch(method, &on_host(payload))
            .expect_err(method);
    }
    assert!(
        sent(&runtime)
            .iter()
            .all(|request| request["method"] == "GET")
    );
}

#[test]
fn a_guarded_merge_names_the_reviewed_head() {
    let (service, runtime, _dir) = fake(|_, invocation| gitlab(invocation));
    service
        .dispatch(
            "forgeMergePrAtHead",
            &on_host(json!({ "prNumber": 2, "method": "squash", "expectedHeadSha": "abc123" })),
        )
        .unwrap();
    let merge = sent(&runtime).pop().unwrap();
    assert_eq!(merge["method"], "PUT");
    assert!(merge["body"].to_string().contains("abc123"), "{merge}");
}

#[test]
fn review_drafts_and_commit_diffs_stay_within_the_reviewed_pull_request() {
    let (service, runtime, _dir) = fake(|_, invocation| {
        match invocation
            .args
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>()[..]
        {
            ["pr", "view", _, "--json", "headRefOid", ..] => ok("bbbbbbb\n"),
            ["pr", "view", _, "--json", "commits", ..] => ok("aaaaaaaaaa\nbbbbbbbbbb\n"),
            _ => two_accounts(invocation),
        }
    });
    let stale = service
        .dispatch(
            "forgeSubmitPrReviewDraft",
            &on_host(json!({
                "prNumber": 7,
                "decision": "comment",
                "body": "x",
                "expectedHeadSha": "aaaaaaa",
                "comments": [],
            })),
        )
        .unwrap_err();
    assert!(stale.contains("changed"), "{stale}");
    service
        .dispatch(
            "forgeGetPrCommitDiff",
            &on_host(json!({ "prNumber": 7, "commit": "ccccccc" })),
        )
        .unwrap_err();
    let calls = runtime.calls.lock().unwrap();
    let posted = |arg: &String| arg.ends_with("/reviews") || arg.contains("/commits/");
    assert!(!calls.iter().any(|(_, call)| call.args.iter().any(posted)));
}

#[test]
fn viewed_marks_from_earlier_releases_are_read_and_kept() {
    let (service, _runtime, dir) = fake(|_, invocation| gitlab(invocation));
    let stored = dir.path().join("review-viewed-files.json");
    let key = r#"["gitlab","https://gitlab.com","me","acme/app",2]"#;
    fs::write(
        &stored,
        json!({ "version": 1, "reviews": { key: [["a.rs", "ready:1:0:3:00000000"]], "other": [["b", "c"]] } })
            .to_string(),
    )
    .unwrap();

    let read = service
        .dispatch("forgeGetPrViewedFiles", &on_host(json!({ "prNumber": 2 })))
        .unwrap();
    assert_eq!(read["files"][0]["path"], "a.rs");
    service
        .dispatch(
            "forgeSetPrFileViewed",
            &on_host(json!({ "prNumber": 2, "path": "d.rs", "fingerprint": "pending:1:1" })),
        )
        .unwrap();
    let written: Value = serde_json::from_slice(&fs::read(&stored).unwrap()).unwrap();
    assert_eq!(written["version"], 1);
    assert_eq!(written["reviews"][key][1], json!(["d.rs", "pending:1:1"]));
    assert_eq!(written["reviews"]["other"], json!([["b", "c"]]));

    // A newer document is never written over.
    fs::write(&stored, r#"{"version":2}"#).unwrap();
    service
        .dispatch(
            "forgeSetPrFileViewed",
            &on_host(json!({ "prNumber": 2, "path": "d.rs", "fingerprint": null })),
        )
        .unwrap_err();
    assert_eq!(fs::read_to_string(&stored).unwrap(), r#"{"version":2}"#);
}

#[test]
fn only_an_unusable_login_blocks_polling() {
    let poll = on_host(json!({}));
    let run = |stderr: &'static str| {
        let (service, runtime, _dir) = fake(move |_, invocation| {
            if invocation.args.first().is_some_and(|arg| arg == "pr") {
                return fail(1, stderr);
            }
            two_accounts(invocation)
        });
        let first = service.dispatch("ghPollPullRequests", &poll);
        let second = service.dispatch("ghPollPullRequests", &poll);
        (first, second, pr_calls(&runtime).len())
    };
    let (first, second, calls) = run("To get started with GitHub CLI, please run: gh auth login");
    assert_eq!(first.unwrap()["problem"]["kind"], "authentication");
    assert_eq!(second.unwrap()["status"], "blocked");
    assert_eq!(calls, 1);

    let (first, second, calls) = run("HTTP 502: Bad Gateway");
    first.unwrap_err();
    second.unwrap_err();
    assert_eq!(calls, 2);
}

#[test]
fn a_slow_source_host_does_not_hold_up_a_bounded_lookup() {
    let (release, blocked) = std::sync::mpsc::channel::<()>();
    let blocked = Mutex::new(blocked);
    let (service, _runtime, _dir) = fake(move |_, invocation| {
        let _ = blocked.lock().unwrap().recv();
        github_git(invocation)
    });
    let params = json!({ "projectLocation": wsl_project(), "branch": "feature" });
    let error = Arc::new(service)
        .get_pr_for_branch_within(&params, Duration::from_millis(20))
        .unwrap_err();
    assert!(error.contains("in time"), "{error}");
    drop(release);
}

#[test]
fn enriches_open_pr_summaries_and_details_with_merge_queue_and_ejection() {
    let sha = "a".repeat(40);
    let sha_details = sha.clone();
    let (service, _runtime, _dir) = fake(move |_, invocation| match invocation.program.as_str() {
        "git" => github_git(invocation),
        "gh" if invocation.args.first().map(String::as_str) == Some("pr")
            && invocation.args.get(1).map(String::as_str) == Some("list") =>
        {
            ok(&json!([{
                "number": 42,
                "headRefName": "feat/queue",
                "headRefOid": sha,
                "url": "https://github.com/acme/app/pull/42",
                "state": "OPEN",
                "title": "Queue me",
                "baseRefName": "main",
                "isDraft": false,
                "updatedAt": "2026-12-22T00:00:00Z",
                "isCrossRepository": false,
                "additions": 10,
                "deletions": 2,
                "reviewRequests": [],
                "labels": []
            }])
            .to_string())
        }
        "gh" if invocation.args.first().map(String::as_str) == Some("pr")
            && invocation.args.get(1).map(String::as_str) == Some("view") =>
        {
            ok(&json!({
                "number": 42,
                "url": "https://github.com/acme/app/pull/42",
                "state": "OPEN",
                "title": "Queue me",
                "body": "",
                "baseRefName": "main",
                "headRefName": "feat/queue",
                "headRefOid": sha_details,
                "isDraft": false,
                "updatedAt": "2026-12-22T00:00:00Z",
                "isCrossRepository": false,
                "additions": 10,
                "deletions": 2,
                "changedFiles": 1,
                "commits": [],
                "comments": [],
                "reviews": [],
                "statusCheckRollup": []
            })
            .to_string())
        }
        "gh" if invocation.args.get(1).map(String::as_str) == Some("graphql") => {
            let query = invocation.args.last().cloned().unwrap_or_default();
            if query.contains("mergeQueueEvents") {
                ok(&json!({
                    "data": { "repository": { "pullRequest": {
                        "baseRefName": "main",
                        "headRefOid": sha_details,
                        "isMergeQueueEnabled": true,
                        "isInMergeQueue": false,
                        "reactionGroups": [],
                        "comments": { "nodes": [] },
                        "mergeQueueEvents": { "nodes": [
                            { "__typename": "AddedToMergeQueueEvent", "id": "add1", "createdAt": "2026-12-22T01:00:00Z" },
                            { "__typename": "RemovedFromMergeQueueEvent", "id": "rem1", "createdAt": "2026-12-22T02:00:00Z", "reason": "CHECKS_FAILED" }
                        ]},
                        "timelineItems": { "nodes": [
                            { "__typename": "AddedToMergeQueueEvent", "id": "add1", "createdAt": "2026-12-22T01:00:00Z" },
                            { "__typename": "RemovedFromMergeQueueEvent", "id": "rem1", "createdAt": "2026-12-22T02:00:00Z", "reason": "CHECKS_FAILED" }
                        ]}
                    }}}
                }).to_string())
            } else {
                ok(&json!({
                    "data": { "repository": { "pullRequests": { "nodes": [{
                        "number": 42,
                        "headRefOid": sha,
                        "isMergeQueueEnabled": true,
                        "isInMergeQueue": true,
                        "mergeQueueEntry": { "state": "AWAITING_CHECKS", "position": 2, "estimatedTimeToMerge": 600 }
                    }]}}}
                }).to_string())
            }
        }
        _ => ok("{}"),
    });

    let listed = service
        .dispatch("forgeListPullRequests", &on_host(json!({})))
        .unwrap();
    let pr = &listed["pullRequests"][0]["pr"];
    assert_eq!(pr["isMergeQueueEnabled"], true);
    assert_eq!(pr["isInMergeQueue"], true);
    assert_eq!(pr["mergeQueue"]["state"], "awaiting-checks");
    assert_eq!(pr["mergeQueue"]["position"], 2);
    assert_eq!(pr["mergeQueue"]["estimatedTimeToMerge"], 600);

    let details = service
        .dispatch("forgeGetPrDetails", &on_host(json!({ "prNumber": 42 })))
        .unwrap();
    assert_eq!(details["mergeQueueRemoval"]["id"], "rem1");
    assert_eq!(details["mergeQueueRemoval"]["reason"], "checks-failed");
    assert_eq!(
        details["details"]["mergeQueueRemoval"]["reason"],
        "checks-failed"
    );
    let timeline = details["details"]["timeline"].as_array().unwrap();
    assert!(timeline.iter().any(|e| e["kind"] == "queued"));
    assert!(
        timeline
            .iter()
            .any(|e| e["kind"] == "dequeued" && e["text"] == "checks-failed")
    );
}

#[test]
fn merge_pr_auto_enqueues_on_merge_queue_enabled_repo_and_enqueue_checks_head() {
    let sha = "b".repeat(40);
    let sha_copy = sha.clone();
    let (service, runtime, _dir) = fake(move |_, invocation| match invocation.program.as_str() {
        "git" => github_git(invocation),
        "gh" if invocation.args.get(1).map(String::as_str) == Some("graphql") => {
            let query = invocation.args.last().cloned().unwrap_or_default();
            if query.contains("enqueuePullRequest") {
                ok(&json!({ "data": { "enqueuePullRequest": { "mergeQueueEntry": { "state": "QUEUED", "position": 1 } } } }).to_string())
            } else {
                ok(&json!({
                    "data": { "repository": { "pullRequest": {
                        "id": "PR_node_1",
                        "headRefOid": sha_copy,
                        "isMergeQueueEnabled": true,
                        "isInMergeQueue": false
                    }}}
                })
                .to_string())
            }
        }
        _ => fail(1, "unexpected CLI merge"),
    });

    service
        .dispatch(
            "forgeMergePr",
            &on_host(json!({ "prNumber": 7, "method": "squash", "expectedHeadSha": sha })),
        )
        .unwrap();
    let calls = runtime.calls.lock().unwrap();
    assert!(
        calls
            .iter()
            .any(|(_, c)| c.args.iter().any(|a| a.contains("enqueuePullRequest")))
    );
    drop(calls);

    let err = service
        .dispatch(
            "forgeEnqueuePr",
            &on_host(json!({ "prNumber": 7, "expectedHeadSha": "c".repeat(40) })),
        )
        .unwrap_err();
    assert!(err.contains("head changed"), "{err}");
}

#[test]
fn derives_stacks_falls_back_from_404_and_stops_stack_merge_when_queued() {
    let sha1 = "1".repeat(40);
    let sha2 = "2".repeat(40);
    let (s1, s2) = (sha1.clone(), sha2.clone());
    let (service, _runtime, _dir) = fake(move |_, invocation| {
        match invocation.program.as_str() {
        "git" => github_git(invocation),
        "gh" if invocation.args.first().map(String::as_str) == Some("api")
            && invocation.args.get(1).is_some_and(|a| a.contains("/stacks?")) =>
        {
            fail(1, "HTTP 404: Not Found")
        }
        "gh" if invocation.args.first().map(String::as_str) == Some("pr")
            && invocation.args.get(1).map(String::as_str) == Some("list") =>
        {
            ok(&json!([
                {
                    "number": 1, "headRefName": "stack/base", "headRefOid": s1, "baseRefName": "main",
                    "url": "https://github.com/acme/app/pull/1", "state": "OPEN", "title": "Base layer",
                    "isDraft": false, "updatedAt": "2026-12-22T00:00:00Z", "isCrossRepository": false,
                    "additions": 1, "deletions": 0, "reviewRequests": [], "labels": []
                },
                {
                    "number": 2, "headRefName": "stack/top", "headRefOid": s2, "baseRefName": "stack/base",
                    "url": "https://github.com/acme/app/pull/2", "state": "OPEN", "title": "Top layer",
                    "isDraft": false, "updatedAt": "2026-12-22T00:00:00Z", "isCrossRepository": false,
                    "additions": 2, "deletions": 0, "reviewRequests": [], "labels": []
                }
            ])
            .to_string())
        }
        "gh" if invocation.args.first().map(String::as_str) == Some("pr")
            && invocation.args.get(1).map(String::as_str) == Some("view") =>
        {
            ok(&json!({
                "number": 1, "headRefName": "stack/base", "headRefOid": s1, "baseRefName": "main",
                "url": "https://github.com/acme/app/pull/1", "state": "OPEN", "title": "Base layer",
                "body": "", "isDraft": false, "updatedAt": "2026-12-22T00:00:00Z", "isCrossRepository": false,
                "additions": 1, "deletions": 0, "changedFiles": 1,
                "commits": [], "comments": [], "reviews": [], "statusCheckRollup": []
            })
            .to_string())
        }
        "gh" if invocation.args.get(1).map(String::as_str) == Some("graphql") => {
            let query = invocation.args.last().cloned().unwrap_or_default();
            if query.contains("enqueuePullRequest") {
                ok(&json!({ "data": { "enqueuePullRequest": { "mergeQueueEntry": { "state": "QUEUED", "position": 1 } } } }).to_string())
            } else if query.contains("mergeQueueEvents") {
                ok(&json!({
                    "data": { "repository": { "pullRequest": {
                        "baseRefName": "main", "headRefOid": s1,
                        "isMergeQueueEnabled": true, "isInMergeQueue": true,
                        "reactionGroups": [], "comments": { "nodes": [] },
                        "mergeQueueEvents": { "nodes": [] }, "timelineItems": { "nodes": [] }
                    }}}
                }).to_string())
            } else if query.contains("pullRequests(states: [OPEN]") {
                ok(&json!({ "data": { "repository": { "pullRequests": { "nodes": [] } } } }).to_string())
            } else {
                ok(&json!({
                    "data": { "repository": { "pullRequest": {
                        "id": "PR_1", "headRefOid": s1, "isMergeQueueEnabled": true, "isInMergeQueue": false
                    }}}
                }).to_string())
            }
        }
        _ => ok("{}"),
    }
    });

    let stack_res = service
        .dispatch("forgeGetPrStack", &on_host(json!({ "prNumber": 2 })))
        .unwrap();
    assert_eq!(stack_res["stack"]["kind"], "derived");
    assert_eq!(stack_res["stack"]["base"], "main");
    let layers = stack_res["stack"]["layers"].as_array().unwrap();
    assert_eq!(layers.len(), 2);
    assert_eq!(layers[0]["number"], 1);
    assert_eq!(layers[1]["number"], 2);

    let merged = service
        .dispatch(
            "forgeMergePrStack",
            &on_host(json!({
                "prNumber": 2,
                "method": "squash",
                "expectedLayers": [
                    { "number": 1, "headBranch": "stack/base", "headSha": sha1 },
                    { "number": 2, "headBranch": "stack/top", "headSha": sha2 }
                ]
            })),
        )
        .unwrap();
    assert_eq!(merged["status"], "queued");
    assert_eq!(merged["queuedNumber"], 1);
    assert_eq!(merged["completedNumbers"], json!([]));
}

#[test]
fn restack_fails_closed_when_expected_head_changed() {
    let (service, _runtime, _dir) = fake(move |_, invocation| {
        match invocation.program.as_str() {
        "git" => github_git(invocation),
        "gh" if invocation.args.first().map(String::as_str) == Some("pr")
            && invocation.args.get(1).map(String::as_str) == Some("list") =>
        {
            ok(&json!([{
                "number": 1, "headRefName": "stack/base", "headRefOid": "d".repeat(40), "baseRefName": "main",
                "url": "https://github.com/acme/app/pull/1", "state": "OPEN", "title": "Base",
                "isDraft": false, "updatedAt": "2026-12-22T00:00:00Z", "isCrossRepository": false,
                "additions": 1, "deletions": 0, "reviewRequests": [], "labels": []
            }])
            .to_string())
        }
        _ => ok("{}"),
    }
    });

    let err = service
        .dispatch(
            "forgeRestackPr",
            &on_host(json!({
                "prNumber": 1,
                "expectedLayers": [{ "number": 1, "headBranch": "stack/base", "headSha": "e".repeat(40) }]
            })),
        )
        .unwrap_err();
    assert!(err.contains("changed on the remote"), "{err}");
}

#[test]
fn restack_rejects_cross_repository_pr() {
    let (service, _runtime, _dir) = fake(move |_, invocation| {
        match invocation.program.as_str() {
        "git" => github_git(invocation),
        "gh" if invocation.args.first().map(String::as_str) == Some("pr")
            && invocation.args.get(1).map(String::as_str) == Some("list") =>
        {
            ok(&json!([{
                "number": 7, "headRefName": "fork/branch", "headRefOid": "a".repeat(40), "baseRefName": "main",
                "url": "https://github.com/acme/app/pull/7", "state": "OPEN", "title": "Fork PR",
                "isDraft": false, "updatedAt": "2026-12-22T00:00:00Z", "isCrossRepository": true,
                "additions": 1, "deletions": 0, "reviewRequests": [], "labels": []
            }])
            .to_string())
        }
        _ => ok("{}"),
    }
    });

    let err = service
        .dispatch(
            "forgeRestackPr",
            &on_host(json!({
                "prNumber": 7,
                "expectedLayers": [{ "number": 7, "headBranch": "fork/branch", "headSha": "a".repeat(40) }]
            })),
        )
        .unwrap_err();
    assert!(err.contains("fork"), "{err}");
}

mod account_picker;
/// GitHub Actions through `gh`.
mod actions;
/// Azure DevOps merge readiness against a local server.
mod azure_readiness;
/// GitHub's label and reviewer lists through `gh`.
mod candidates;
/// Which repository `gh` acts on.
mod gh_repository;
/// The GitCafe adapter against a local server.
mod gitcafe_api;
/// The Forgejo and Gitea adapter against a local server.
mod gitea_api;
/// The GitLab adapter against a local server.
mod gitlab_api;
/// Which forge a self-hosted remote is.
mod logins;
/// Self-contained REST forges against a local server.
mod rest;
mod review_guide;
/// Tracking-ref repair from what a forge reports.
mod tracking_refs;
/// Replies as clients receive them, checked against the wire schemas.
mod wire;

#[test]
fn review_availability_follows_the_forge_of_the_remote() {
    // `gh` works, but one of its accounts has expired.
    let available = |remote: &'static str, gh: bool| {
        let (service, _runtime, _dir) = fake(move |_, invocation| {
            let args = invocation.args.join(" ");
            match invocation.program.as_str() {
                "git" if args == "remote -v" => ok(remote),
                "git" => fail(128, "fatal: no upstream configured"),
                "gh" if args == "--version" && gh => ok("gh version 2.0.0"),
                "gh" if args == "auth status" => fail(1, "token expired"),
                _ => Err(RunError::Missing),
            }
        });
        service
            .dispatch(
                "ghCheckAvailable",
                &json!({ "projectLocation": wsl_project() }),
            )
            .unwrap()["available"]
            == true
    };
    assert!(available(
        "origin\tgit@github.com:acme/app.git (fetch)\n",
        true
    ));
    assert!(!available(
        "origin\tgit@github.com:acme/app.git (fetch)\n",
        false
    ));
    assert!(available(
        "origin\tgit@gitlab.com:acme/app.git (fetch)\n",
        false
    ));
    assert!(!available("", true));
}

#[test]
fn every_source_host_offers_review_guides() {
    for forge in [
        ForgeKind::GitHub,
        ForgeKind::GitLab,
        ForgeKind::Forgejo,
        ForgeKind::Gitea,
        ForgeKind::Bitbucket,
        ForgeKind::AzureDevOps,
        ForgeKind::GitCafe,
    ] {
        assert_eq!(
            forge.capabilities_json(false)["reviewGuides"],
            true,
            "{}",
            forge.as_str()
        );
    }
}

fn changed_files(pages: Result<ToolOutput, RunError>) -> (Result<Value, String>, Arc<FakeRuntime>) {
    let pages = Mutex::new(Some(pages));
    let (service, runtime, _dir) = fake(move |_, invocation| match invocation.program.as_str() {
        "git" => github_git(invocation),
        _ if invocation.args.iter().any(|arg| arg == "--paginate") => {
            pages.lock().unwrap().take().unwrap()
        }
        // What `gh pr view --json files` knows: the first page only.
        _ => ok(&json!({ "files": file_rows(0..100) }).to_string()),
    });
    let listed = service.dispatch(
        "forgeGetPrFiles",
        &json!({ "projectLocation": wsl_project(), "prNumber": 7 }),
    );
    (listed, runtime)
}

fn file_rows(numbers: std::ops::Range<usize>) -> Vec<Value> {
    numbers
        .map(|number| json!({ "path": format!("f{number}.rs"), "additions": 2, "deletions": 1 }))
        .collect()
}

#[test]
fn every_changed_file_of_a_large_pull_request_is_listed() {
    // `gh api graphql --paginate` writes one filtered document per page.
    let pages = format!(
        "{}\n{}\n",
        json!(file_rows(0..100)),
        json!(file_rows(100..101))
    );
    let (listed, runtime) = changed_files(ok(&pages));

    assert_eq!(listed, Ok(json!({ "files": file_rows(0..101) })));
    let calls = runtime.calls.lock().unwrap();
    let query = calls
        .iter()
        .flat_map(|(_, call)| &call.args)
        .find(|arg| arg.starts_with("query="))
        .unwrap();
    assert!(query.contains("after: $endCursor"), "{query}");
}

#[test]
fn a_file_list_that_cannot_be_read_is_an_error_and_not_an_empty_list() {
    let first = json!(file_rows(0..100)).to_string();
    for pages in [
        ok("<html>Bad gateway</html>"),
        ok(&format!("{first}\n{{")),
        // No such pull request.
        ok("null\n"),
        ok(""),
        fail(
            1,
            "GraphQL: Could not resolve to a PullRequest with the number of 7.",
        ),
    ] {
        let (listed, _) = changed_files(pages);
        assert!(listed.is_err(), "{listed:?}");
    }
}

#[test]
fn a_wsl_distro_answers_for_every_file_of_one_question() {
    let ask = |answer: &'static str| {
        let (service, runtime, _dir) = fake(move |_, _| ok(answer));
        let reply = service.dispatch(
            "containDistroProjectFiles",
            &json!({ "projectLocation": wsl_project(), "paths": ["shots/a.png", "link.png"] }),
        );
        let calls = runtime.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert!(
            calls[0]
                .1
                .args
                .ends_with(&["./shots/a.png".to_owned(), "./link.png".to_owned()])
        );
        reply
    };
    assert_eq!(ask("1\n0\n"), Ok(json!([true, false])));
    // An answer that does not cover every file proves nothing.
    ask("1\n").unwrap_err();
    ask("").unwrap_err();

    let (service, runtime, _dir) = fake(|_, _| fail(1, "No such distribution"));
    let posix = json!({ "kind": "posix", "path": "/repo" });
    for (location, paths) in [
        (wsl_project(), json!(["a.png"])),
        (wsl_project(), json!(["a.png", "../a.png"])),
        (wsl_project(), json!(["/etc/hosts"])),
        (wsl_project(), json!([])),
        (posix, json!(["a.png"])),
    ] {
        service
            .dispatch(
                "containDistroProjectFiles",
                &json!({ "projectLocation": location, "paths": paths }),
            )
            .unwrap_err();
    }
    assert_eq!(runtime.calls.lock().unwrap().len(), 1);
}

#[cfg(target_os = "linux")]
#[test]
fn containment_follows_links_before_it_judges() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("repo");
    std::fs::create_dir_all(project.join("sub")).unwrap();
    std::fs::create_dir(dir.path().join("repo-other")).unwrap();
    std::fs::write(project.join("sub/a file.png"), "a").unwrap();
    std::fs::write(dir.path().join("repo-other/b.png"), "b").unwrap();
    std::os::unix::fs::symlink("sub/a file.png", project.join("inside")).unwrap();
    std::os::unix::fs::symlink("../repo-other/b.png", project.join("outside")).unwrap();
    std::os::unix::fs::symlink("../repo-other", project.join("folder")).unwrap();
    let output = std::process::Command::new("/bin/sh")
        .args(["-c", attachments::CONTAINED, "sh"])
        .args([
            "./sub/a file.png",
            "./inside",
            "./outside",
            "./folder/b.png",
            "./sub",
            "./gone",
        ])
        .current_dir(&project)
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        "1\n1\n0\n0\n0\n0\n"
    );
}

#[test]
fn a_tool_that_fails_without_saying_why_speaks_the_message_catalog() {
    let refusal = "Source control command gh failed. Check its installation and host login.";
    let (service, _runtime, _dir) = fake(|_, _| fail(1, ""));
    let place = Place::Host(PathBuf::from("."));
    let error = service
        .run_tool(&place, &Invocation::new("gh", &["pr", "list"]))
        .unwrap_err();
    assert_eq!(error, refusal);

    // A tool that could not be run at all: its folder is gone.
    let dir = tempfile::tempdir().unwrap();
    let gone = Place::Host(dir.path().join("gone"));
    let run = SystemRuntime::default().run(&gone, &Invocation::new("git", &["--version"]));
    let message = match run {
        Err(RunError::Failed(message)) => Some(message),
        _ => None,
    };
    assert_eq!(
        message.as_deref(),
        Some("Source control command git failed. Check its installation and host login.")
    );

    let catalog = include_str!("../../../../../src/shared/messages.ts");
    for message in [
        "Source control command {command} failed. Check its installation and host login.",
        "WSL bridge unavailable for source control.",
    ] {
        assert!(catalog.contains(message), "{message}");
    }
}

#[cfg(not(windows))]
#[test]
fn a_wsl_project_on_a_host_without_wsl_speaks_the_message_catalog() {
    let place = Place::Wsl {
        distro: "Ubuntu".into(),
        cwd: "/home/me/repo".into(),
    };
    let run = SystemRuntime::default().run(&place, &Invocation::new("git", &["--version"]));
    let message = match run {
        Err(RunError::Failed(message)) => Some(message),
        _ => None,
    };
    assert_eq!(
        message.as_deref(),
        Some("WSL bridge unavailable for source control.")
    );
}

#[test]
fn a_failed_request_from_a_distro_keeps_what_the_shell_printed() {
    let (service, _runtime, _dir) = fake(|_, invocation| match invocation.program.as_str() {
        "/bin/sh" => fail(2, "sh: 1: /home/me/.poracode/forge-http: not found"),
        _ => gitlab(invocation),
    });
    let error = service
        .dispatch("forgeGetPrDetails", &on_host(json!({ "prNumber": 2 })))
        .unwrap_err();
    assert_eq!(
        error,
        "Source host request failed. Check its connection and login."
    );
}
