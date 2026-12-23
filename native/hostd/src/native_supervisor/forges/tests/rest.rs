use super::super::mock_http::{MockHttpServer, MockReply};
use super::*;

/// A project whose origin is `remote`, on a forge that answers with `replies`.
/// The first reply names the signed-in account.
struct Project {
    service: ForgeService,
    host: MockHttpServer,
    dir: tempfile::TempDir,
}

impl Project {
    fn new(remote: &'static str, replies: Vec<MockReply>) -> Self {
        let account = MockReply::json(200, &json!({ "username": "me", "login": "me" }));
        let host = MockHttpServer::start_replies(std::iter::once(account).chain(replies).collect());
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

    fn call(&self, method: &str, extra: Value) -> Result<Value, String> {
        let mut payload =
            json!({ "projectLocation": { "kind": "posix", "path": self.dir.path() } });
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        self.service.dispatch(method, &payload)
    }

    /// The requests after the account lookup, as `METHOD target`.
    fn requests(&self) -> Vec<String> {
        self.host
            .requests()
            .iter()
            .skip(1)
            .map(|request| format!("{} {}", request.method, request.target))
            .collect()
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
