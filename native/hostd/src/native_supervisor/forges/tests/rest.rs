use super::super::mock_http::{MockHttpServer, MockReply};
use super::*;

/// A project whose origin is `remote`, on a forge that answers from a local
/// server.
pub(super) struct Project {
    pub(super) service: ForgeService,
    pub(super) host: MockHttpServer,
    dir: tempfile::TempDir,
}

/// The account lookup's answer on any host.
fn account() -> MockReply {
    MockReply::json(
        200,
        &json!({ "username": "me", "login": "me", "handle": "me", "authenticatedUser": { "id": "me" } }),
    )
}

impl Project {
    /// The account lookup comes first, then `replies` in order.
    fn new(remote: &'static str, replies: Vec<MockReply>) -> Self {
        let replies = std::iter::once(account()).chain(replies).collect();
        Self::on(remote, MockHttpServer::start_replies(replies))
    }

    /// Answers by request, for reads that run at once.
    pub(super) fn routed(
        remote: &'static str,
        answer: impl Fn(&str, &str) -> Option<MockReply> + Send + 'static,
    ) -> Self {
        let host = MockHttpServer::start_routed(move |request| {
            let target = request.target.as_str();
            if ["/user", "/auth/principal"].contains(&target) {
                return Some(account());
            }
            Some(
                answer(&request.method, target)
                    .unwrap_or_else(|| MockReply::json(404, &json!({ "message": "not found" }))),
            )
        });
        Self::on(remote, host)
    }

    fn on(remote: &'static str, host: MockHttpServer) -> Self {
        let (mut service, _runtime, dir) = fake(move |_, invocation| {
            let args = invocation.args.join(" ");
            match invocation.program.as_str() {
                "git" if args == "remote -v" => ok(&format!("origin\t{remote} (fetch)\n")),
                "git" if args.starts_with("remote get-url") => ok(remote),
                _ => fail(128, "fatal: no upstream configured"),
            }
        });
        service.api_root_override = Some(host.base_url.clone());
        service.api_auth_override = Some("Bearer test".to_owned());
        Self { service, host, dir }
    }

    pub(super) fn call(&self, method: &str, extra: Value) -> Result<Value, String> {
        let mut payload =
            json!({ "projectLocation": { "kind": "posix", "path": self.dir.path() } });
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        self.service.dispatch(method, &payload)
    }

    /// The requests but for the account lookup, as `METHOD target`.
    fn requests(&self) -> Vec<String> {
        self.writes_and_reads()
            .iter()
            .map(|request| format!("{} {}", request.0, request.1))
            .collect()
    }

    fn writes_and_reads(&self) -> Vec<(String, String, Value)> {
        self.host
            .requests()
            .into_iter()
            // The account lookup.
            .skip(1)
            .map(|request| {
                let body = serde_json::from_str(&request.body).unwrap_or(Value::Null);
                (request.method, request.target, body)
            })
            .collect()
    }

    /// Everything that was not a read, with its JSON body.
    pub(super) fn writes(&self) -> Vec<(String, String, Value)> {
        let mut writes = self.writes_and_reads();
        writes.retain(|(method, _, _)| method != "GET");
        writes
    }
}

fn reply(body: Value) -> MockReply {
    MockReply::json(200, &body)
}

fn gitea_pull(number: u64, state: &str, merged: bool) -> Value {
    json!({
        "number": number,
        "state": state,
        "merged": merged,
        "title": format!("Change {number}"),
        "html_url": format!("https://gitea.com/acme/app/pulls/{number}"),
        "draft": false,
        "head": { "ref": format!("feature-{number}"), "sha": "a".repeat(40), "repo": { "id": 1, "full_name": "acme/app" } },
        "base": { "ref": "main", "repo": { "id": 1, "full_name": "acme/app" } },
        "user": { "login": "me" },
        "updated_at": "2026-01-01T00:00:00Z",
    })
}

#[test]
fn a_merged_gitea_pull_request_is_merged_and_not_closed() {
    let listed = || {
        reply(json!([
            gitea_pull(1, "closed", true),
            gitea_pull(2, "closed", false)
        ]))
    };
    let project = Project::new(
        "https://gitea.com/acme/app.git",
        vec![listed(), listed(), listed()],
    );
    let states = |state: &str| {
        let found = project
            .call("forgeListPullRequestsInState", json!({ "state": state }))
            .unwrap();
        found["pullRequests"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                (
                    item["pr"]["number"].as_u64().unwrap(),
                    item["pr"]["state"].clone(),
                )
            })
            .collect::<Vec<_>>()
    };

    assert_eq!(states("merged"), [(1, json!("merged"))]);
    assert_eq!(states("closed"), [(2, json!("closed"))]);
    let branch = project
        .call("forgeGetPrForBranch", json!({ "branch": "feature-1" }))
        .unwrap();
    assert_eq!(branch["state"], "merged");
    // The host only filters open and closed.
    assert!(project.requests()[0].contains("state=closed"));
    assert!(project.requests()[1].contains("state=closed"));
}

const BITBUCKET: &str = "https://bitbucket.org/acme/app.git";

fn redirect(location: &str) -> MockReply {
    MockReply::text(302, "").header("Location", location)
}

#[test]
fn a_redirected_read_is_followed_inside_the_api() {
    let project = Project::new(
        BITBUCKET,
        vec![
            redirect("{base}/repositories/acme/app/diff/spec"),
            MockReply::text(200, "diff --git a/x b/x\n"),
        ],
    );

    let diff = project
        .call("forgeGetPrDiff", json!({ "prNumber": 7 }))
        .unwrap();

    assert_eq!(diff["diff"], "diff --git a/x b/x\n");
    assert_eq!(
        project.requests(),
        [
            "GET /repositories/acme/app/pullrequests/7/diff",
            "GET /repositories/acme/app/diff/spec"
        ]
    );
}

#[test]
fn a_redirect_outside_the_api_is_refused_before_the_credential_is_sent() {
    let elsewhere = MockHttpServer::start(vec![(200, json!({}))]);
    let outside = "The source host returned a link outside the selected API.";

    let project = Project::new(BITBUCKET, vec![redirect(&elsewhere.base_url)]);
    let other_origin = project.call("forgeGetPrDiff", json!({ "prNumber": 7 }));
    assert_eq!(other_origin, Err(outside.to_owned()));
    assert!(elsewhere.requests().is_empty());

    // The same server, but not under the API's path.
    let mut project = Project::new(BITBUCKET, vec![redirect("/elsewhere")]);
    project.service.api_root_override = Some(format!("{}/2.0", project.host.base_url));
    let other_path = project.call("forgeGetPrDiff", json!({ "prNumber": 7 }));
    assert_eq!(other_path, Err(outside.to_owned()));
    assert_eq!(project.requests().len(), 1);
}

#[test]
fn a_redirected_write_is_an_error_and_is_not_repeated() {
    let project = Project::new(BITBUCKET, vec![redirect("{base}/moved")]);

    let posted = project.call("forgePostPrComment", json!({ "prNumber": 7, "body": "hi" }));

    let host = project.host.base_url.trim_start_matches("http://");
    assert_eq!(
        posted,
        Err(format!("Source host {host} returned HTTP 302."))
    );
    assert_eq!(project.requests().len(), 1);
}

#[test]
fn a_list_is_read_to_its_last_page() {
    let linked = reply(json!([gitea_pull(1, "open", false)])).header(
        "Link",
        r#"<{base}/repos/acme/app/pulls?page=2&x=a,b>; rel="next", <{base}/last>; rel="last""#,
    );
    let project = Project::new(
        "https://gitea.com/acme/app.git",
        vec![linked, reply(json!([gitea_pull(2, "open", false)]))],
    );

    let found = project.call("forgeListPullRequests", json!({})).unwrap();

    assert_eq!(found["pullRequests"].as_array().unwrap().len(), 2);
    assert_eq!(
        project.requests()[1],
        "GET /repos/acme/app/pulls?page=2&x=a,b"
    );
}

#[test]
fn a_next_page_named_in_the_body_is_read() {
    let file = |path: &str| json!({ "new": { "path": path }, "lines_added": 1 });
    let project = Project::new(
        BITBUCKET,
        vec![
            reply(json!({ "values": [file("a")], "next": "diffstat?page=2" })),
            reply(json!({ "values": [file("b")] })),
        ],
    );

    let found = project
        .call("forgeGetPrFiles", json!({ "prNumber": 7 }))
        .unwrap();

    assert_eq!(found["files"].as_array().unwrap().len(), 2);
    assert_eq!(
        project.requests()[1],
        "GET /repositories/acme/app/pullrequests/7/diffstat?page=2"
    );
}

#[test]
fn a_continuation_token_reads_the_next_page() {
    let thread = |id: u64| json!({ "id": id, "comments": [] });
    let project = Project::new(
        "https://dev.azure.com/acme/project/_git/app",
        vec![
            reply(json!({ "value": [thread(1)] })).header("x-ms-continuationtoken", "more"),
            reply(json!({ "value": [thread(2)] })),
        ],
    );

    let found = project
        .call("forgeGetPrReviewComments", json!({ "prNumber": 7 }))
        .unwrap();

    assert_eq!(found["threads"].as_array().unwrap().len(), 2);
    assert!(project.requests()[1].contains("continuationToken=more"));
}

#[test]
fn a_next_page_outside_the_api_is_not_requested() {
    let elsewhere = MockHttpServer::start(vec![(200, json!({}))]);
    let next = format!("{}/more", elsewhere.base_url);
    let project = Project::new(
        BITBUCKET,
        vec![reply(json!({ "values": [], "next": next }))],
    );

    let found = project.call("forgeGetPrFiles", json!({ "prNumber": 7 }));

    assert_eq!(
        found,
        Err("The source host returned a link outside the selected API.".to_owned())
    );
    assert!(elsewhere.requests().is_empty());
}

#[test]
fn a_list_that_returns_to_a_page_is_incomplete() {
    let again = || reply(json!({ "values": [], "next": "diffstat?page=2" }));
    let project = Project::new(BITBUCKET, vec![again(), again()]);

    let found = project.call("forgeGetPrFiles", json!({ "prNumber": 7 }));

    assert_eq!(
        found,
        Err("Source host pagination did not complete. Narrow the review query.".to_owned())
    );
    assert_eq!(project.requests().len(), 2);
}

#[test]
fn a_response_over_the_size_limit_is_an_error_not_a_shorter_diff() {
    let project = Project::routed("https://gitea.com/acme/app.git", |_, target| {
        target
            .ends_with(".diff")
            .then(|| MockReply::text(200, &"+".repeat(MAX_HTTP_RESPONSE_BYTES + 1)))
    });

    let error = project
        .call("ghGetPrDiff", json!({ "prNumber": 7 }))
        .unwrap_err();

    assert_eq!(
        error,
        "Source host request failed. Check its connection and login."
    );
}

#[test]
fn a_stale_bitbucket_comment_edit_speaks_the_message_catalog() {
    let project = Project::new(
        BITBUCKET,
        vec![reply(json!({ "content": { "raw": "edited elsewhere" } }))],
    );

    let refused = project.call(
        "forgeEditPrComment",
        json!({ "prNumber": 7, "commentId": "1", "body": "mine", "expectedBody": "old" }),
    );

    assert_eq!(
        refused,
        Err("This comment changed while you were editing it. Refresh before saving.".to_owned())
    );
    assert!(project.writes().is_empty());
}
