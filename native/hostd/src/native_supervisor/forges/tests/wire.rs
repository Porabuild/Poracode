use super::rest::Project;
use super::*;

/// What the host sends for these `gh` answers. `forge.test.ts` reads the same
/// file with the wire schemas, which reject `null` where a field is optional.
const EXPECTED: &str =
    include_str!("../../../../../../src/shared/fixtures/forge-host-replies.json");

const PR_LIST: &str = r#"[{"additions":10,"author":{"id":"MDQ6VXNlcjE=","is_bot":false,"login":"octo","name":"Octo Cat"},"baseRefName":"main","deletions":2,"headRefName":"feature","headRefOid":"0123456789abcdef0123456789abcdef01234567","isCrossRepository":false,"isDraft":false,"labels":[{"id":"LA_1","name":"bug","description":"","color":"D73A4A"}],"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE","number":7,"reviewDecision":"","reviewRequests":[],"state":"OPEN","statusCheckRollup":[],"title":"Add feature","updatedAt":"2026-01-01T00:00:00Z","url":"https://github.com/acme/app/pull/7"}]"#;

/// An older `gh` leaves the step times out.
const RUN: &str = r#"{"attempt":1,"conclusion":"success","createdAt":"2026-01-01T00:00:00Z","databaseId":41,"displayTitle":"Add feature","event":"push","headBranch":"feature","headSha":"0123456789abcdef0123456789abcdef01234567","name":"CI","number":3,"startedAt":"2026-01-01T00:00:00Z","status":"completed","updatedAt":"2026-01-01T00:01:00Z","url":"https://github.com/acme/app/actions/runs/41","workflowDatabaseId":9,"workflowName":"CI","jobs":[{"databaseId":51,"name":"test","status":"completed","conclusion":"success","startedAt":"2026-01-01T00:00:00Z","completedAt":"2026-01-01T00:01:00Z","url":"","steps":[{"number":1,"name":"checkout","status":"completed","conclusion":"success"}]}]}"#;

#[test]
fn replies_match_the_wire_fixture() {
    let (service, _runtime, _dir) = fake(|_, invocation| {
        let args = invocation.args.join(" ");
        match invocation.program.as_str() {
            "git" => github_git(invocation),
            _ if args.starts_with("api user") => ok("octo\n"),
            _ if args.starts_with("pr list") => ok(PR_LIST),
            _ if args.starts_with("run view") => ok(RUN),
            _ => fail(1, "unexpected"),
        }
    });
    let call = |method: &str, extra: Value| {
        let mut payload = json!({ "projectLocation": wsl_project() });
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        service.dispatch(method, &payload).unwrap()
    };
    let capabilities: Map<String, Value> = [
        ForgeKind::GitHub,
        ForgeKind::GitLab,
        ForgeKind::Forgejo,
        ForgeKind::Gitea,
        ForgeKind::Bitbucket,
        ForgeKind::AzureDevOps,
        ForgeKind::GitCafe,
    ]
    .into_iter()
    .map(|kind| (kind.as_str().to_owned(), kind.capabilities_json(true)))
    .collect();

    let replies = json!({
        "repository": call("forgeGetRepository", json!({})),
        "capabilities": capabilities,
        "pullRequests": call("ghListPullRequests", json!({})),
        "workflowRun": call("ghGetWorkflowRun", json!({ "runId": 41 })),
        "adapters": {
            "gitlab": adapter_replies(&gitlab_api::project()),
            "gitea": adapter_replies(&gitea_api::project()),
            "gitcafe": adapter_replies(&gitcafe_api::project()),
        },
    });

    let expected: Value = serde_json::from_str(EXPECTED).unwrap();
    assert_eq!(
        replies,
        expected,
        "{}",
        serde_json::to_string_pretty(&replies).unwrap()
    );
}

/// Every kind of review reply one of the REST adapters produces.
fn adapter_replies(project: &Project) -> Value {
    let call = |method: &str, extra: Value| {
        let mut payload = json!({ "prNumber": 7, "branch": "feature" });
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        project.call(method, payload).unwrap()
    };
    json!({
        "pullRequests": call("forgeListPullRequests", json!({})),
        "details": call("forgeGetPrDetails", json!({})),
        "reviewComments": call("forgeGetPrReviewComments", json!({})),
        "checks": call("forgeGetPrChecks", json!({})),
        "files": call("forgeGetPrFiles", json!({})),
        "labelCandidates": call("forgeListPrLabelCandidates", json!({})),
        "reviewerCandidates": call("forgeListPrReviewerCandidates", json!({})),
        "comment": call("forgePostPrComment", json!({ "body": "written" })),
        "created": call(
            "forgeCreatePr",
            json!({ "baseBranch": "main", "title": "New work", "body": "", "isDraft": true }),
        ),
    })
}
