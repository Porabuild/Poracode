use super::*;

/// What a GitHub project is offered when `gh` answers `reply`.
fn offered(
    method: &str,
    extra: Value,
    reply: impl Fn(&str) -> Result<ToolOutput, RunError> + Send + Sync + 'static,
) -> Result<Value, String> {
    let (service, _runtime, dir) = fake(move |_, invocation| {
        let args = invocation.args.join(" ");
        match invocation.program.as_str() {
            "git" if args == "remote -v" => ok("origin\thttps://github.com/acme/app.git (fetch)\n"),
            "gh" if args.starts_with("auth status") => ok("{\"hosts\":{}}"),
            "gh" if args.starts_with("api user") => ok("me\n"),
            "gh" => reply(&args),
            _ => fail(128, "no upstream"),
        }
    });
    let mut payload = json!({
        "projectLocation": { "kind": "windows", "path": dir.path().to_str().unwrap() },
        "prNumber": 7,
    });
    payload
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    service.dispatch(method, &payload)
}

const USERS: &str = r#"{"data":{"repository":{
    "pullRequest":{"author":{"login":"me"}},
    "assignableUsers":{"totalCount":2,"nodes":[{"login":"me"},{"login":"you","name":"You","avatarUrl":"https://a"}]}}}}"#;
const TEAMS: &str = r#"{"data":{"organization":{"teams":{"totalCount":11,"nodes":[{"combinedSlug":"acme/core","name":"Core","avatarUrl":null}]}}}}"#;

#[test]
fn reviewers_are_searched_on_github_with_teams_and_without_the_author() {
    let reply = offered(
        "forgeListPrReviewerCandidates",
        json!({ "query": " yo " }),
        |args| {
            assert!(args.contains("-f search=yo "), "{args}");
            if args.contains("assignableUsers") {
                ok(USERS)
            } else {
                ok(TEAMS)
            }
        },
    )
    .unwrap();
    assert_eq!(
        reply,
        json!({
            "reviewers": [
                { "id": "you", "login": "you", "name": "You", "avatarUrl": "https://a" },
                { "id": "acme/core", "login": "acme/core", "name": "Core", "team": true },
            ],
            "truncated": true,
        })
    );
}

#[test]
fn a_failed_reviewer_search_is_an_error_but_unreadable_teams_are_not() {
    let without_teams = offered("forgeListPrReviewerCandidates", json!({}), |args| {
        if args.contains("assignableUsers") {
            ok(USERS)
        } else {
            fail(1, "missing read:org")
        }
    })
    .unwrap();
    assert_eq!(without_teams["reviewers"].as_array().unwrap().len(), 1);
    let failed = offered("forgeListPrReviewerCandidates", json!({}), |_| {
        fail(1, "HTTP 502")
    });
    assert!(failed.is_err(), "{failed:?}");
}

#[test]
fn labels_past_the_first_hundred_are_offered() {
    let page = |from: usize, count: usize| {
        let labels: Vec<Value> = (from..from + count)
            .map(|i| json!({ "name": format!("l{i}"), "color": "ffffff" }))
            .collect();
        Value::Array(labels).to_string()
    };
    let reply = offered("forgeListPrLabelCandidates", json!({}), move |args| {
        if args.ends_with("page=1") {
            ok(&page(0, 100))
        } else {
            ok(&page(100, 5))
        }
    })
    .unwrap();
    assert_eq!(reply["labels"].as_array().unwrap().len(), 105);
    assert_eq!(reply["truncated"], false);
}
