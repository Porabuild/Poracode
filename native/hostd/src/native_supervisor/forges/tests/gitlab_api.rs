use super::super::mock_http::MockReply;
use super::rest::Project;
use super::*;

const HEAD: &str = "0123456789abcdef0123456789abcdef01234567";
const MR: &str = "/projects/acme%2Fapp/merge_requests/7";

fn merge_request(title: &str) -> Value {
    json!({
        "iid": 7,
        "title": title,
        "description": "Body",
        "state": "opened",
        "draft": title.starts_with("Draft:"),
        "web_url": "https://gitlab.com/acme/app/-/merge_requests/7",
        "source_branch": "feature",
        "target_branch": "main",
        "source_project_id": 1,
        "target_project_id": 1,
        "sha": HEAD,
        "diff_refs": { "base_sha": "base", "start_sha": "start", "head_sha": HEAD },
        "detailed_merge_status": "mergeable",
        "has_conflicts": false,
        "author": { "id": 5, "username": "me", "avatar_url": null },
        "reviewers": [{ "id": 9, "username": "you", "name": "You" }],
        "labels": ["bug"],
        "head_pipeline": { "id": 3, "project_id": 1, "status": "success", "web_url": "https://gitlab.com/p/3" },
        "created_at": "2026-01-01T00:00:00.000Z",
        "updated_at": "2026-01-03T00:00:00.000Z",
        "merged_at": null,
        "closed_at": null,
    })
}

const NOTE_DIFF: &str = "@@ -1,2 +1,3 @@\n one\n+two\n three\n";

pub(super) fn answer(method: &str, target: &str) -> Option<Value> {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let note = |id: u64, system: bool, body: &str| {
        json!({
            "id": id,
            "system": system,
            "body": body,
            "author": { "username": "you" },
            "created_at": "2026-01-02T00:00:00+01:00",
        })
    };
    if method != "GET" {
        return Some(match path.rsplit('/').next()? {
            "draft_notes" => json!({ "id": 31 }),
            "merge_requests" => merge_request("Draft: New work"),
            _ => note(12, false, "written"),
        });
    }
    let value = match path.strip_prefix(MR).unwrap_or(path) {
        "" => merge_request("Add feature"),
        "/notes" => json!([
            note(10, false, "Looks good"),
            note(11, true, "marked this merge request as **ready**"),
            note(13, true, "added 1 commit"),
        ]),
        "/commits" => json!([{
            "id": HEAD, "short_id": "01234567", "title": "Add", "message": "Add\n",
            "authored_date": "2026-01-01T00:00:00Z", "author_name": "Me", "web_url": "https://gitlab.com/c",
        }]),
        "/diffs" => json!([{ "old_path": "a.txt", "new_path": "a.txt", "diff": NOTE_DIFF }]),
        "/approvals" => {
            json!({ "approvals_left": 1, "approved_by": [{ "user": { "id": 9, "username": "you" } }] })
        }
        "/discussions" => json!([{
            "id": "d1",
            "individual_note": false,
            "notes": [{
                "id": 20, "system": false, "body": "Why?", "resolvable": true, "resolved": false,
                "author": { "username": "you" }, "created_at": "2026-01-02T00:00:00Z",
                "position": { "new_path": "a.txt", "old_path": "a.txt", "new_line": 2, "head_sha": HEAD },
            }],
        }]),
        "/resource_state_events" => {
            json!([{ "id": 1, "state": "reopened", "created_at": "2026-01-02T12:00:00Z", "user": { "username": "you" } }])
        }
        "/resource_label_events" => {
            json!([{ "id": 2, "action": "add", "label": { "name": "bug" }, "created_at": "2026-01-01T12:00:00Z", "user": { "username": "me" } }])
        }
        "/award_emoji" => json!([{ "id": 40, "name": "rocket", "user": { "username": "me" } }]),
        "/notes/10/award_emoji" => {
            json!([{ "id": 41, "name": "thumbsup", "user": { "username": "you" } }])
        }
        "/draft_notes" => json!([]),
        "/projects/1/pipelines/3/jobs" => json!([
            { "name": "test", "status": "success", "web_url": "https://gitlab.com/j/1", "started_at": "2026-01-01T00:00:00Z", "finished_at": null },
            { "name": "deploy", "status": "manual", "allow_failure": true },
        ]),
        "/projects/acme%2Fapp/merge_requests" if query.contains("iids") => {
            json!([{ "iid": 7, "labels": [{ "name": "bug", "color": "#D9534F", "description": null }] }])
        }
        "/projects/acme%2Fapp/merge_requests" => {
            let mut listed = merge_request("Add feature");
            listed["labels"] = json!([{ "name": "bug", "color": "#d9534f" }]);
            json!([listed])
        }
        "/projects/acme%2Fapp/labels" => json!([{ "name": "bug", "color": "#d9534f" }]),
        "/projects/acme%2Fapp/members/all" => json!([
            { "id": 9, "username": "you", "name": "You", "state": "active" },
            { "id": 8, "username": "gone", "state": "blocked" },
        ]),
        _ => return None,
    };
    Some(value)
}

pub(super) fn project() -> Project {
    Project::routed("https://gitlab.com/acme/app.git", |method, target| {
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

#[test]
fn a_merge_request_is_read_with_its_review() {
    let project = project();
    let reply = call(&project, "forgeGetPrDetails", json!({})).unwrap();
    let (pr, details) = (&reply["pr"], &reply["details"]);
    assert_eq!(pr["reviewDecision"], "REVIEW_REQUIRED");
    assert_eq!(pr["mergeStateStatus"], "BLOCKED");
    assert_eq!(pr["checksStatus"], "SUCCESS");
    assert_eq!(pr["source"]["capabilities"]["checks"], true);
    assert_eq!(details["additions"], 1);
    assert_eq!(
        details["labels"],
        json!([{ "name": "bug", "color": "d9534f" }])
    );
    assert_eq!(details["reviews"][0]["id"], "approval:9");
    assert_eq!(details["comments"].as_array().unwrap().len(), 1);
    assert_eq!(
        details["comments"][0]["reactions"],
        json!([{ "content": "+1", "count": 1, "viewerReacted": false }])
    );
    assert_eq!(
        details["reactions"],
        json!([{ "content": "rocket", "count": 1, "viewerReacted": true }])
    );
    let checks: Vec<_> = details["checks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            (
                c["name"].as_str().unwrap(),
                c["conclusion"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        checks,
        [
            ("Pipeline", "SUCCESS"),
            ("test", "SUCCESS"),
            ("deploy", "SKIPPED")
        ]
    );
    // By time, across offsets; the commit note repeats the commit list.
    let timeline: Vec<_> = details["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect();
    assert_eq!(timeline, ["opened", "labeled", "ready", "reopened"]);

    let threads = call(&project, "forgeGetPrReviewComments", json!({})).unwrap();
    assert_eq!(threads["threads"][0]["line"], 2);
    assert_eq!(threads["threads"][0]["side"], "RIGHT");
    assert_eq!(threads["comments"][0]["body"], "Why?");
}

#[test]
fn a_merge_request_is_changed_with_the_methods_gitlab_accepts() {
    let project = project();
    call(
        &project,
        "forgeEditPr",
        json!({ "title": "New", "body": "Text" }),
    )
    .unwrap();
    call(
        &project,
        "forgeSubmitPrReview",
        json!({ "decision": "approve", "body": "Ship it" }),
    )
    .unwrap();
    call(&project, "forgeConvertPrToDraft", json!({})).unwrap();
    call(
        &project,
        "forgeSetPrReaction",
        json!({ "content": "rocket", "reacted": false }),
    )
    .unwrap();
    call(
        &project,
        "forgeRequestPrReviewers",
        json!({ "add": [{ "id": "8" }], "remove": [] }),
    )
    .unwrap();

    let writes: Vec<_> = project
        .writes()
        .into_iter()
        .map(|(method, path, body)| (format!("{method} {}", path.replace(MR, "!")), body))
        .collect();
    assert_eq!(
        writes,
        [
            (
                "PUT !".to_owned(),
                json!({ "title": "New", "description": "Text" })
            ),
            ("POST !/approve".to_owned(), json!({ "sha": HEAD })),
            ("POST !/notes".to_owned(), json!({ "body": "Ship it" })),
            ("PUT !".to_owned(), json!({ "title": "Draft: Add feature" })),
            ("DELETE !/award_emoji/40".to_owned(), Value::Null),
            ("PUT !".to_owned(), json!({ "reviewer_ids": [9, 8] })),
        ]
    );
}

#[test]
fn a_review_draft_is_published_with_its_line_positions() {
    let project = project();
    call(
        &project,
        "forgeSubmitPrReviewDraft",
        json!({
            "decision": "comment",
            "body": "Overall",
            "expectedHeadSha": HEAD,
            "comments": [{ "path": "a.txt", "line": 3, "side": "RIGHT", "body": "Here" }],
        }),
    )
    .unwrap();

    let writes = project.writes();
    assert_eq!(writes[0].2, json!({ "note": "Overall" }));
    // A context line needs both line numbers.
    assert_eq!(writes[1].2["position"]["old_line"], 2);
    assert_eq!(writes[1].2["position"]["new_line"], 3);
    assert_eq!(writes[1].2["position"]["base_sha"], "base");
    assert!(writes[2].1.ends_with("/draft_notes/bulk_publish"));
}

#[test]
fn an_unknown_label_is_not_created() {
    let project = project();
    let set = call(
        &project,
        "forgeSetPrLabels",
        json!({ "add": ["nope"], "remove": [] }),
    );
    assert_eq!(
        set,
        Err(
            "That label does not exist in this repository. Refresh the label list and try again."
                .to_owned()
        )
    );
    assert!(project.writes().is_empty());
}
