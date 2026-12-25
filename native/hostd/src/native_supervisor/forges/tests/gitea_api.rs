use super::super::mock_http::MockReply;
use super::rest::Project;
use super::*;

const HEAD: &str = "0123456789abcdef0123456789abcdef01234567";

fn pull(title: &str) -> Value {
    json!({
        "number": 7,
        "title": title,
        "body": "Body",
        "state": "open",
        "merged": false,
        "mergeable": true,
        "html_url": "https://gitea.com/acme/app/pulls/7",
        "head": { "ref": "feature", "sha": HEAD, "repo": { "id": 1, "full_name": "acme/app" } },
        "base": { "ref": "main", "repo": { "id": 1, "full_name": "acme/app" } },
        "user": { "login": "me", "avatar_url": "" },
        "additions": 3,
        "deletions": 1,
        "changed_files": 1,
        "labels": [{ "id": 4, "name": "bug", "color": "d9534f", "description": "" }],
        "requested_reviewers": [{ "login": "you", "full_name": "You" }, { "login": "me" }],
        "requested_reviewers_teams": [{ "name": "core" }],
        "created_at": "2026-01-01T00:00:00Z",
        "updated_at": "2026-01-03T00:00:00Z",
        "merged_at": null,
        "closed_at": null,
    })
}

fn answer(method: &str, target: &str) -> Option<Value> {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if method != "GET" {
        return Some(match path.rsplit('/').next()? {
            "pulls" => pull("WIP: New work"),
            _ => {
                json!({ "id": 12, "body": "written", "user": { "login": "me" }, "created_at": "2026-01-02T00:00:00Z" })
            }
        });
    }
    let path = path.strip_prefix("/repos/acme/app").unwrap_or(path);
    let value = match path {
        "/pulls/7" => pull("Add feature"),
        "/pulls" => json!([pull("Add feature")]),
        "/pulls/7/reviews" => json!([
            { "id": 1, "state": "REQUEST_CHANGES", "user": { "login": "you" }, "body": "Fix", "submitted_at": "2026-01-02T00:00:00Z", "comments_count": 1 },
            { "id": 2, "state": "REQUEST_REVIEW", "user": { "login": "me" }, "body": "" },
        ]),
        "/pulls/7/reviews/1/comments" => json!([{
            "id": 30, "body": "Why?", "path": "a.txt", "position": 0, "original_position": 4,
            "resolver": null, "user": { "login": "you" }, "created_at": "2026-01-02T00:00:00Z",
        }]),
        "/pulls/7/commits" => {
            json!([{ "sha": HEAD, "commit": { "message": "Add\n\nWhy", "author": { "date": "2026-01-01T00:00:00Z" } }, "author": null }])
        }
        "/pulls/7/files" => json!([{ "filename": "a.txt", "additions": 3, "deletions": 1 }]),
        "/issues/7/comments" => {
            json!([{ "id": 10, "body": "Looks good", "user": { "login": "you" }, "created_at": "2026-01-02T00:00:00Z", "html_url": "https://gitea.com/c" }])
        }
        "/issues/comments/10/reactions" => {
            json!([{ "content": "+1", "user": { "login": "me" } }, { "content": "custom" }])
        }
        "/issues/7/reactions" => json!([{ "content": "eyes", "user": { "login": "you" } }]),
        "/issues/7/timeline" => json!([
            { "id": 1, "type": "change_title", "old_title": "WIP: Add", "new_title": "Add", "created_at": "2026-01-02T00:00:00Z", "user": { "login": "me" } },
            { "id": 2, "type": "label", "body": "1", "label": { "name": "bug", "color": "d9534f" }, "created_at": "2026-01-02T00:00:00Z" },
            { "id": 3, "type": "pull_push", "body": "{\"is_force_push\":true,\"commit_ids\":[\"a\",\"b\"]}", "created_at": "2026-01-02T00:00:00Z" },
            { "id": 4, "type": "comment", "created_at": "2026-01-02T00:00:00Z" },
        ]),
        "/statuses/0123456789abcdef0123456789abcdef01234567" => json!([
            { "id": 1, "context": "unit", "status": "failure" },
            { "id": 2, "context": "unit", "status": "success", "target_url": "https://ci" },
        ]),
        // Two pages of one label each.
        "/labels" if query.ends_with("page=1") => {
            json!([{ "id": 4, "name": "bug", "color": "d9534f" }])
        }
        "/labels" if query.ends_with("page=2") => json!([{ "id": 5, "name": "docs" }]),
        "/labels" => json!([]),
        "/reviewers" => json!([{ "login": "me" }, { "login": "you", "full_name": "You" }]),
        "/teams" => json!([{ "name": "core" }]),
        _ => return None,
    };
    Some(value)
}

pub(super) fn project() -> Project {
    Project::routed("https://gitea.com/acme/app.git", |method, target| {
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
        .map(|(method, path, body)| {
            (
                format!("{method} {}", path.replace("/repos/acme/app", "")),
                body,
            )
        })
        .collect()
}

#[test]
fn a_pull_request_is_read_with_its_review() {
    let project = project();
    let reply = call(&project, "forgeGetPrDetails", json!({})).unwrap();
    let (pr, details) = (&reply["pr"], &reply["details"]);
    assert_eq!(pr["reviewDecision"], "CHANGES_REQUESTED");
    assert_eq!(pr["mergeStateStatus"], "BLOCKED");
    assert_eq!(pr["checksStatus"], "SUCCESS");
    // Only the newest status of a context counts.
    assert_eq!(details["checks"].as_array().unwrap().len(), 1);
    assert_eq!(details["reviews"].as_array().unwrap().len(), 1);
    // "you" has reviewed; "me" and the team are still asked.
    let asked: Vec<_> = details["requestedReviewers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap())
        .collect();
    assert_eq!(asked, ["me", "core"]);
    assert_eq!(
        details["comments"][0]["reactions"],
        json!([{ "content": "+1", "count": 1, "viewerReacted": true }])
    );
    let timeline: Vec<_> = details["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect();
    assert_eq!(timeline, ["opened", "ready", "labeled", "force-pushed"]);

    let threads = call(&project, "forgeGetPrReviewComments", json!({})).unwrap();
    assert_eq!(threads["threads"][0]["side"], "LEFT");
    assert_eq!(threads["threads"][0]["line"], 4);
}

#[test]
fn reviewers_and_labels_are_offered_and_set() {
    let project = project();
    let reviewers = call(&project, "forgeListPrReviewerCandidates", json!({})).unwrap();
    let offered: Vec<_> = reviewers["reviewers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap())
        .collect();
    // The author cannot review their own pull request.
    assert_eq!(offered, ["you", "core"]);
    let labels = call(&project, "forgeListPrLabelCandidates", json!({})).unwrap();
    assert_eq!(labels["labels"].as_array().unwrap().len(), 2);

    call(
        &project,
        "forgeSetPrLabels",
        json!({ "add": ["docs"], "remove": ["bug"] }),
    )
    .unwrap();
    call(
        &project,
        "forgeRequestPrReviewers",
        json!({ "add": [{ "id": "you" }], "remove": [{ "id": "core", "team": true }] }),
    )
    .unwrap();
    call(
        &project,
        "forgeSetPrReaction",
        json!({ "content": "eyes", "reacted": false }),
    )
    .unwrap();

    assert_eq!(
        written(&project),
        [
            ("POST /issues/7/labels".to_owned(), json!({ "labels": [5] })),
            ("DELETE /issues/7/labels/4".to_owned(), Value::Null),
            (
                "POST /pulls/7/requested_reviewers".to_owned(),
                json!({ "reviewers": ["you"], "team_reviewers": [] })
            ),
            (
                "DELETE /pulls/7/requested_reviewers".to_owned(),
                json!({ "reviewers": [], "team_reviewers": ["core"] })
            ),
            (
                "DELETE /issues/7/reactions".to_owned(),
                json!({ "content": "eyes" })
            ),
        ]
    );
}

#[test]
fn a_pull_request_is_drafted_reviewed_and_merged_at_its_head() {
    let project = project();
    call(&project, "forgeConvertPrToDraft", json!({})).unwrap();
    call(
        &project,
        "forgeSubmitPrReviewDraft",
        json!({
            "decision": "approve",
            "body": "",
            "expectedHeadSha": HEAD,
            "comments": [{ "path": "a.txt", "line": 4, "side": "LEFT", "body": "Here" }],
        }),
    )
    .unwrap();
    call(&project, "forgeMergePr", json!({ "method": "squash" })).unwrap();
    let moved = call(
        &project,
        "forgeMergePrAtHead",
        json!({ "method": "squash", "expectedHeadSha": "f".repeat(40) }),
    );
    assert!(moved.unwrap_err().contains("head changed"));

    let writes = written(&project);
    assert_eq!(writes[0].1, json!({ "title": "WIP: Add feature" }));
    assert_eq!(
        writes[1].1,
        json!({
            "commit_id": HEAD,
            "event": "APPROVED",
            "body": "",
            "comments": [{ "path": "a.txt", "body": "Here", "old_position": 4 }],
        })
    );
    assert_eq!(writes[2].0, "POST /pulls/7/merge");
    assert_eq!(writes[2].1["head_commit_id"], HEAD);
    assert_eq!(writes.len(), 3);
}
