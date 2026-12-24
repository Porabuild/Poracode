use super::super::mock_http::MockReply;
use super::rest::Project;
use super::*;

const HEAD: &str = "0123456789abcdef0123456789abcdef01234567";
const BASE: &str = "1111111111111111111111111111111111111111";

fn pull() -> Value {
    json!({
        "id": "pr-1",
        "number": 7,
        "title": "Add feature",
        "description": "Body",
        "state": "open",
        "draft": false,
        "version": 3,
        "headOid": HEAD,
        "isCrossFork": false,
        "sourceBranch": "feature",
        "targetBranch": "main",
        "author": { "handle": "me", "avatarUrl": "" },
        "reviewers": [{ "handle": "you" }],
        "labels": [{ "id": "l1", "name": "bug", "color": "d9534f" }],
        "capabilities": { "edit": true, "merge": true, "review": true },
        "createdAt": "2026-01-01T00:00:00Z",
        "updatedAt": "2026-01-03T00:00:00Z",
        "mergedAt": null,
        "closedAt": null,
    })
}

fn answer(method: &str, target: &str) -> Option<Value> {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let path = path.strip_prefix("/repos/acme/app")?;
    let page = |items: Value| json!({ "items": items });
    if method != "GET" {
        return Some(match path {
            "/pulls/7/comments/" => {
                json!({ "id": "c9", "body": "written", "author": { "handle": "me" }, "createdAt": "2026-01-02T00:00:00Z" })
            }
            "/pulls/7/review-draft/" => json!({ "id": "d1", "version": 1 }),
            "/pulls/7/review-draft/comments" => json!({ "draft": { "id": "d1", "version": 2 } }),
            "/pulls/7/merge" => json!({ "state": "queued" }),
            _ => pull(),
        });
    }
    let value = match path {
        "/" => json!({ "id": "repo-1" }),
        "/pulls/" => page(json!([pull()])),
        "/pulls/7" => pull(),
        "/pulls/7/status" => json!({
            "baseOid": BASE,
            "merge": { "verdict": { "kind": "mergeable" }, "strategies": ["squash", "merge"], "reasons": [] },
            "checks": { "contexts": [{ "context": "unit", "state": "success", "url": "https://ci" }] },
        }),
        "/pulls/7/commits" => page(
            json!([{ "oid": HEAD, "summary": "Add", "message": "Add", "time": 1_767_225_600, "author": { "name": "Me" } }]),
        ),
        "/pulls/7/comments/" => page(json!([
            { "id": "c1", "body": "Looks good", "author": { "handle": "you" }, "createdAt": "2026-01-02T00:00:00Z" },
            { "id": "c2", "body": "Why?", "path": "a.txt", "line": 2, "side": "right", "author": { "handle": "you" }, "createdAt": "2026-01-02T00:00:00Z" },
            { "id": "c3", "threadId": "c2", "body": "Because", "author": { "handle": "me" }, "createdAt": "2026-01-02T01:00:00Z" },
            { "id": "c4", "body": "gone", "deletedAt": "2026-01-02T02:00:00Z" },
        ])),
        "/pulls/7/comments/c1/detail" => json!({ "body": "Looks good", "version": 4 }),
        "/pulls/7/reviews" => page(
            json!([{ "id": "r1", "verdict": "approve", "body": "", "author": { "handle": "you" }, "createdAt": "2026-01-02T00:00:00Z" }]),
        ),
        "/pulls/7/changes" => page(json!([{ "path": "a.txt", "additions": 2, "deletions": 1 }])),
        "/pulls/7/diff-file" => {
            json!({ "file": { "status": "modified", "hunks": [{ "oldStart": 1, "oldLines": 1, "newStart": 1, "newLines": 1, "lines": [{ "origin": "-", "content": "a\n" }, { "origin": "+", "content": "b" }] }] } })
        }
        "/pulls/7/labels" => page(json!([{ "id": "l1", "name": "bug", "color": "d9534f" }])),
        "/pulls/7/review-draft/" => json!({ "draft": null }),
        "/pulls/7/reviewers" => page(json!([
            { "id": "u2", "handle": "you", "latestReview": { "dismissedAt": null } },
            { "id": "u3", "handle": "them", "latestReview": null },
        ])),
        "/pulls/7/reactions/" => page(json!([
            { "subject": { "kind": "pull_request" }, "emoji": { "kind": "unicode", "value": "\u{2764}" }, "count": 2, "viewerReactionId": "x1" },
            { "subject": { "kind": "pull_request_comment", "id": "c1" }, "emoji": { "kind": "unicode", "value": "\u{1F44D}\u{1F3FD}" }, "count": 1 },
        ])),
        "/labels" if query.contains("after=") => page(json!([{ "id": "l2", "name": "docs" }])),
        "/labels" => json!({ "items": [{ "id": "l1", "name": "bug" }], "next": "cursor" }),
        "/pulls/7/assignee-candidates" => {
            page(json!([{ "actor": { "actorId": "u4", "handle": "new", "displayName": "New" } }]))
        }
        _ => return None,
    };
    Some(value)
}

pub(super) fn project() -> Project {
    Project::routed("https://git.cafe/acme/app.git", |method, target| {
        answer(method, target).map(|body| MockReply::json(200, &body))
    })
}

fn call(project: &Project, method: &str, extra: Value) -> Result<Value, String> {
    let mut payload = json!({ "prNumber": 7 });
    payload
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    project.call(method, payload)
}

fn written(project: &Project) -> Vec<(String, Value)> {
    project
        .writes()
        .into_iter()
        .map(|(method, path, mut body)| {
            // Fresh for every request.
            if let Some(body) = body.as_object_mut() {
                body.remove("requestId");
                body.remove("submissionKey");
            }
            (
                format!("{method} {}", path.replace("/repos/acme/app", "")),
                body,
            )
        })
        .collect()
}

#[test]
fn a_review_is_read_with_what_the_viewer_may_do() {
    let project = project();
    let reply = call(&project, "forgeGetPrDetails", json!({})).unwrap();
    let (pr, details) = (&reply["pr"], &reply["details"]);
    assert_eq!(pr["mergeStateStatus"], "CLEAN");
    assert_eq!(pr["checksStatus"], "SUCCESS");
    assert_eq!(
        pr["source"]["capabilities"]["mergeMethods"],
        json!(["merge", "squash"])
    );
    assert_eq!(details["additions"], 2);
    assert_eq!(
        details["commits"][0]["authoredDate"],
        "2026-01-01T00:00:00.000Z"
    );
    assert_eq!(details["comments"].as_array().unwrap().len(), 1);
    assert_eq!(
        details["comments"][0]["reactions"],
        json!([{ "content": "+1", "count": 1, "viewerReacted": false }])
    );
    assert_eq!(
        details["reactions"],
        json!([{ "content": "heart", "count": 2, "viewerReacted": true }])
    );
    assert_eq!(details["requestedReviewers"][0]["id"], "u3");

    let threads = call(&project, "forgeGetPrReviewComments", json!({})).unwrap();
    assert_eq!(
        threads["threads"][1]["comments"].as_array().unwrap().len(),
        2
    );
    let diff = call(&project, "forgeGetPrDiff", json!({})).unwrap();
    assert_eq!(
        diff["diff"],
        "diff --git \"a/a.txt\" \"b/a.txt\"\n--- \"a/a.txt\"\n+++ \"b/a.txt\"\n@@ -1,1 +1,1 @@\n-a\n+b\n"
    );
}

#[test]
fn every_write_names_the_version_it_read() {
    let project = project();
    call(&project, "forgeEditPr", json!({ "title": "New" })).unwrap();
    call(&project, "forgeMergePr", json!({ "method": "squash" })).unwrap();
    call(&project, "forgeClosePr", json!({})).unwrap();
    // The label being added is on the repository's second page.
    call(
        &project,
        "forgeSetPrLabels",
        json!({ "add": ["docs"], "remove": [] }),
    )
    .unwrap();
    call(
        &project,
        "forgeRequestPrReviewers",
        json!({ "add": [{ "id": "u4" }], "remove": [{ "id": "u3" }] }),
    )
    .unwrap();
    call(
        &project,
        "forgeSetPrReaction",
        json!({ "content": "heart", "reacted": false }),
    )
    .unwrap();

    assert_eq!(
        written(&project),
        [
            (
                "PATCH /pulls/7".to_owned(),
                json!({ "expectedVersion": 3, "title": "New" })
            ),
            (
                "POST /pulls/7/merge".to_owned(),
                json!({ "expectedVersion": 3, "headOid": HEAD, "baseOid": BASE, "strategy": "squash" })
            ),
            (
                "POST /pulls/7/close".to_owned(),
                json!({ "expectedVersion": 3 })
            ),
            (
                "PUT /pulls/7/labels".to_owned(),
                json!({ "expectedVersion": 3, "labelIds": ["l1", "l2"] })
            ),
            (
                "PUT /pulls/7/reviewers".to_owned(),
                json!({ "expectedVersion": 3, "actorIds": ["u2", "u4"] })
            ),
            ("DELETE /pulls/7/reactions/x1".to_owned(), Value::Null),
        ]
    );
}

#[test]
fn a_review_draft_is_pinned_and_published() {
    let project = project();
    call(
        &project,
        "forgeSubmitPrReviewDraft",
        json!({
            "decision": "request-changes",
            "body": "Overall",
            "expectedHeadSha": HEAD,
            "comments": [{ "path": "a.txt", "line": 3, "side": "RIGHT", "body": "Here", "startLine": 2 }],
        }),
    )
    .unwrap();

    let writes = written(&project);
    assert_eq!(writes[0].0, "PUT /pulls/7/review-draft/");
    assert_eq!(writes[0].1["expected"], Value::Null);
    assert_eq!(writes[1].1["startSide"], "right");
    assert_eq!(writes[1].1["expected"], json!({ "id": "d1", "version": 1 }));
    assert_eq!(writes[2].0, "POST /pulls/7/reviews");
    assert_eq!(writes[2].1["verdict"], "request_changes");
    assert_eq!(writes[2].1["draft"], json!({ "id": "d1", "version": 2 }));
}
