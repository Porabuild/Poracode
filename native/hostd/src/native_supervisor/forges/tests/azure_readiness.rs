use super::super::mock_http::MockReply;
use super::rest::Project;
use super::*;

/// An Azure DevOps pull request with no conflicts, whose one blocking policy
/// reports `policy`, or cannot be read.
fn project(policy: Option<&'static str>, required_vote: Option<i64>) -> Project {
    Project::routed(
        "https://dev.azure.com/acme/app/_git/app",
        move |_, target| {
            let path = target.split('?').next().unwrap_or(target);
            let reviewers: Vec<Value> = required_vote
                .iter()
                .map(|vote| json!({ "id": "u1", "uniqueName": "you", "isRequired": true, "vote": vote }))
                .collect();
            let body = if path.ends_with("/pullRequests/7") {
                json!({
                    "pullRequestId": 7,
                    "title": "Add feature",
                    "status": "active",
                    "mergeStatus": "succeeded",
                    "sourceRefName": "refs/heads/feature",
                    "targetRefName": "refs/heads/main",
                    "lastMergeSourceCommit": { "commitId": "abc123" },
                    "lastMergeTargetCommit": { "commitId": "def456" },
                    "repository": { "project": { "id": "p1" } },
                    "createdBy": { "uniqueName": "me" },
                    "reviewers": reviewers,
                })
            } else if path.ends_with("/policy/evaluations") {
                let status = policy?;
                json!({ "value": [{ "status": status, "configuration": { "isBlocking": true, "type": { "displayName": "Build" } } }] })
            } else if path.ends_with("/connectionData") {
                json!({ "authenticatedUser": { "id": "me", "properties": { "Account": { "$value": "me" } } } })
            } else if path.ends_with("/diffs/commits") {
                json!({ "commonCommit": "def456", "allChangesIncluded": true, "changes": [] })
            } else {
                json!({ "value": [] })
            };
            Some(MockReply::json(200, &body))
        },
    )
}

fn details(project: &Project) -> Result<Value, String> {
    project.call("forgeGetPrDetails", json!({ "prNumber": 7 }))
}

#[test]
fn an_azure_pull_request_reports_whether_it_may_merge_by_itself() {
    let ready = details(&project(Some("approved"), None)).unwrap();
    assert_eq!(ready["pr"]["source"]["capabilities"]["autoMerge"], true);
    assert_eq!(ready["pr"]["checksStatus"], "SUCCESS");
    assert_eq!(ready["pr"]["mergeStateStatus"], "CLEAN");

    let building = details(&project(Some("running"), None)).unwrap();
    assert_eq!(building["pr"]["checksStatus"], "PENDING");
    assert_eq!(building["pr"]["mergeStateStatus"], "BLOCKED");

    let unreviewed = details(&project(Some("approved"), Some(0))).unwrap();
    assert_eq!(unreviewed["pr"]["reviewDecision"], "REVIEW_REQUIRED");
    assert_eq!(unreviewed["pr"]["mergeStateStatus"], "BLOCKED");
}

#[test]
fn policies_that_cannot_be_read_are_not_taken_as_passed() {
    let read = details(&project(None, None));
    assert!(read.is_err(), "{read:?}");
}
