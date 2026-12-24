use super::super::stacks::url_of_repository;
use super::*;

const UPSTREAM_REPO: &str = r#"{"nameWithOwner":"team/app","url":"https://github.com/team/app"}"#;

fn view(args: &[String]) -> bool {
    args.iter()
        .map(String::as_str)
        .eq(["repo", "view", "--json", "nameWithOwner,url"])
}

fn env_of<'a>(invocation: &'a Invocation, name: &str) -> Option<&'a str> {
    invocation
        .env
        .iter()
        .rev()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

/// A fork checkout: `origin` is the fork, `upstream` the parent, and `gh`'s
/// default repository is the parent.
fn forked(invocation: &Invocation) -> Result<ToolOutput, RunError> {
    let args = invocation.args.join(" ");
    match invocation.program.as_str() {
        "git" => match args.as_str() {
            "remote -v" => ok(concat!(
                "origin\tgit@github.com:fork/app.git (fetch)\n",
                "upstream\tgit@github.com:team/app.git (fetch)\n",
            )),
            "remote get-url --push --all origin" | "remote get-url --push origin" => {
                ok("git@github.com:fork/app.git\n")
            }
            "config --get branch.topic.remote" => ok("origin\n"),
            _ => fail(1, ""),
        },
        _ if view(&invocation.args) => ok(UPSTREAM_REPO),
        _ if args.starts_with("repo view github.com/fork/app ") => {
            ok(r#"{"nameWithOwner":"fork/app","url":"https://github.com/fork/app"}"#)
        }
        _ if args.starts_with("pr create") => ok("https://github.com/team/app/pull/7\n"),
        _ if args.starts_with("pr view") => ok(r#"{"number":7,"state":"OPEN"}"#),
        _ => ok("[]"),
    }
}

fn gh_calls(runtime: &FakeRuntime) -> Vec<Invocation> {
    let calls = runtime.calls.lock().unwrap();
    calls
        .iter()
        .filter(|(_, call)| call.program == "gh")
        .map(|(_, call)| call.clone())
        .collect()
}

#[test]
fn a_fork_uses_the_repository_gh_names() {
    let (service, runtime, _dir) = fake_gh(|_, invocation| forked(invocation));
    let project = json!({ "projectLocation": wsl_project() });
    let found = service.dispatch("forgeGetRepository", &project).unwrap();
    let repository = &found["repository"];
    assert_eq!(repository["repository"], "team/app");
    assert_eq!(repository["host"], "https://github.com");
    assert_eq!(repository["remote"], "origin");
    // A fix agent pushes to `origin`, which is the fork.
    assert_eq!(repository["capabilities"]["autoFix"], false);

    service.dispatch("forgeListPrs", &project).unwrap();
    let calls = gh_calls(&runtime);
    let asked: Vec<_> = calls.iter().filter(|call| view(&call.args)).collect();
    // Asked once, with nothing naming a repository for `gh`.
    assert_eq!(asked.len(), 1);
    assert_eq!(env_of(asked[0], "GH_REPO"), Some(""));
    assert_eq!(env_of(asked[0], "GH_HOST"), None);
    let listed = calls.iter().find(|call| call.args[0] == "pr").unwrap();
    assert_eq!(env_of(listed, "GH_REPO"), Some("github.com/team/app"));
}

#[test]
fn a_review_opened_for_another_repository_is_refused() {
    let (service, _runtime, _dir) = fake_gh(|_, invocation| forked(invocation));
    let get = |repository: &str| {
        service.dispatch(
            "forgeGetRepository",
            &json!({ "projectLocation": wsl_project(), "forgeRepository": repository }),
        )
    };
    assert!(get("team/app").is_ok());
    assert_eq!(
        get("fork/app").unwrap_err(),
        "The selected repository no longer matches this project's source remote. Refresh before continuing."
    );
}

#[test]
fn an_ssh_alias_is_resolved_by_gh() {
    let (service, runtime, _dir) =
        fake_gh(
            |_, invocation| match (invocation.program.as_str(), invocation.args.join(" ")) {
                ("git", args) if args == "remote -v" => {
                    ok("origin\tgit@work-gh:acme/app.git (fetch)\n")
                }
                ("git", _) => fail(1, ""),
                _ if view(&invocation.args) => {
                    ok(r#"{"nameWithOwner":"acme/app","url":"https://github.com/acme/app"}"#)
                }
                _ => ok("me\n"),
            },
        );
    let found = service
        .dispatch(
            "forgeGetRepository",
            &json!({ "projectLocation": wsl_project() }),
        )
        .unwrap();
    assert_eq!(found["repository"]["host"], "https://github.com");
    assert_eq!(found["repository"]["account"], account("me"));
    let calls = gh_calls(&runtime);
    assert!(
        calls
            .iter()
            .all(|call| env_of(call, "GH_HOST") != Some("work-gh"))
    );
}

#[test]
fn a_selected_account_asks_about_the_default_repository() {
    let (service, runtime, _dir) = fake_gh(|_, invocation| {
        if invocation.args.join(" ") == "repo set-default --view" {
            return ok("team/app\n");
        }
        if invocation.program == "git" {
            return forked(invocation);
        }
        if view(&invocation.args) {
            return ok(UPSTREAM_REPO);
        }
        two_accounts(invocation)
    });
    service
        .dispatch(
            "forgeGetRepository",
            &json!({ "projectLocation": wsl_project(), "forgeAccount": account("work") }),
        )
        .unwrap();
    let calls = gh_calls(&runtime);
    let asked = calls.iter().find(|call| view(&call.args)).unwrap();
    assert_eq!(env_of(asked, "GH_REPO"), Some("github.com/team/app"));
    assert_eq!(env_of(asked, "GH_TOKEN"), Some("work-token"));
}

#[test]
fn a_pull_request_from_a_fork_names_the_forks_branch() {
    let create = |renamed: bool| {
        let (service, runtime, _dir) = fake_gh(move |_, invocation| {
            // A renamed repository answers with its new name.
            if renamed
                && invocation
                    .args
                    .get(2)
                    .is_some_and(|a| a == "github.com/fork/app")
            {
                return ok(UPSTREAM_REPO);
            }
            forked(invocation)
        });
        service
            .dispatch(
                "forgeCreatePr",
                &json!({
                    "projectLocation": wsl_project(),
                    "branch": "topic",
                    "baseBranch": "main",
                    "title": "Change",
                }),
            )
            .unwrap();
        let calls = gh_calls(&runtime);
        let created = calls
            .iter()
            .find(|call| call.args.starts_with(&["pr".into(), "create".into()]))
            .unwrap();
        assert_eq!(env_of(created, "GH_REPO"), Some("github.com/team/app"));
        created.args[3].clone()
    };
    assert_eq!(create(false), "fork:topic");
    assert_eq!(create(true), "topic");
}

#[test]
fn a_new_pull_request_without_checks_yet_is_pending() {
    let created = |view: &'static str| {
        let (service, _runtime, _dir) = fake_gh(move |_, invocation| {
            if invocation.args.starts_with(&["pr".into(), "view".into()]) {
                return ok(view);
            }
            forked(invocation)
        });
        let request = json!({
            "projectLocation": wsl_project(),
            "branch": "topic",
            "baseBranch": "main",
            "title": "Change",
        });
        service.dispatch("forgeCreatePr", &request).unwrap()["checksStatus"].clone()
    };
    assert_eq!(created(r#"{"number":7,"state":"OPEN"}"#), "PENDING");
    assert_eq!(
        created(r#"{"number":7,"state":"OPEN","statusCheckRollup":[{"state":"FAILURE"}]}"#),
        "FAILURE"
    );
    assert!(created(r#"{"number":7,"state":"OPEN","isDraft":true}"#).is_null());
}

#[test]
fn an_unreadable_repository_answer_stops_the_request() {
    let (service, runtime, _dir) = fake_gh(|_, invocation| {
        if view(&invocation.args) {
            return ok(r#"{"nameWithOwner":"../app","url":"https://github.com/x"}"#);
        }
        forked(invocation)
    });
    let error = service
        .dispatch(
            "forgeCreatePr",
            &json!({
                "projectLocation": wsl_project(),
                "branch": "topic",
                "baseBranch": "main",
                "title": "Change",
            }),
        )
        .unwrap_err();
    assert_eq!(
        error,
        "The source host returned an invalid response. Update the integration or open the review on its source host."
    );
    assert!(gh_calls(&runtime).iter().all(|call| call.args[0] != "pr"));
}

#[test]
fn restack_follows_the_pull_requests_repository() {
    let (service, _runtime, _dir) = fake_gh(|_, invocation| forked(invocation));
    let repo = service
        .resolve_repo(&json!({ "projectLocation": wsl_project() }))
        .unwrap()
        .unwrap();
    let url = |from: &str| url_of_repository(from, &repo).unwrap();
    assert_eq!(
        url("git@github.com:fork/app.git"),
        "git@github.com:team/app.git"
    );
    assert_eq!(
        url("https://github.com/fork/app/"),
        "https://github.com/team/app.git"
    );
    assert_eq!(url("git@work-gh:Team/App.git"), "git@work-gh:Team/App.git");
}

#[test]
fn actions_find_the_account_that_can_see_a_private_repository() {
    let (service, runtime, _dir) = fake_gh(|_, invocation| {
        let as_work = env_of(invocation, "GH_TOKEN") == Some("work-token");
        if view(&invocation.args) {
            return if as_work {
                ok(UPSTREAM_REPO)
            } else {
                fail(
                    1,
                    "GraphQL: Could not resolve to a Repository with the name 'team/app'.",
                )
            };
        }
        two_accounts(invocation)
    });
    let listed = service
        .dispatch(
            "ghListWorkflows",
            &json!({ "projectLocation": wsl_project() }),
        )
        .unwrap();
    assert_eq!(
        listed["account"],
        json!({ "host": "github.com", "login": "work" })
    );
    let last = gh_calls(&runtime).pop().unwrap();
    assert_eq!(env_of(&last, "GH_REPO"), Some("github.com/team/app"));
    assert_eq!(env_of(&last, "GH_TOKEN"), Some("work-token"));
}
