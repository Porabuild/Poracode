//! A review's history. Bitbucket's activity feed carries whole pull request
//! snapshots, so events come from comparing consecutive ones; Azure has no
//! structured feed, only timestamps and its system notices.

use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::{azure_author, bitbucket_author, bitbucket_reviewer};
use crate::native_supervisor::forges::lifecycle_events;

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

/// The event a change of Bitbucket state stands for.
fn state_event(state: &str) -> Option<&'static str> {
    match state {
        "MERGED" => Some("merged"),
        "DECLINED" | "SUPERSEDED" => Some("closed"),
        "OPEN" => Some("reopened"),
        _ => None,
    }
}

/// Snapshot `author` is not documented as whoever acted, so these name no actor.
fn changes(before: &Value, after: &Value, index: usize, events: &mut Vec<Value>) {
    let at = text(&after["date"]);
    let mut add = |kind: &str, suffix: &str, mut event: Value| {
        event["id"] = json!(format!("activity-{index}-{kind}{suffix}"));
        event["kind"] = json!(kind);
        event["createdAt"] = json!(at);
        events.push(event);
    };
    let (from, to) = (text(&before["state"]), text(&after["state"]));
    if !from.is_empty()
        && from != to
        && let Some(kind) = state_event(to)
    {
        add(kind, "", json!({}));
    }
    if let (Some(was), Some(is)) = (before["draft"].as_bool(), after["draft"].as_bool())
        && was != is
    {
        add(if is { "draft" } else { "ready" }, "", json!({}));
    }
    for (kind, was, is) in [
        ("renamed", &before["title"], &after["title"]),
        (
            "base-changed",
            &before["destination"]["branch"]["name"],
            &after["destination"]["branch"]["name"],
        ),
    ] {
        let (was, is) = (text(was), text(is));
        if !was.is_empty() && !is.is_empty() && was != is {
            add(kind, "", json!({ "fromRef": was, "toRef": is }));
        }
    }
    let (Some(had), Some(has)) = (
        before["reviewers"].as_array(),
        after["reviewers"].as_array(),
    ) else {
        return;
    };
    for (kind, now, earlier) in [
        ("review-requested", has, had),
        ("review-request-removed", had, has),
    ] {
        let known: BTreeSet<&str> = earlier.iter().map(|r| text(&r["uuid"])).collect();
        for reviewer in now.iter().filter_map(bitbucket_reviewer) {
            let id = text(&reviewer["id"]).to_owned();
            if !known.contains(id.as_str()) {
                add(kind, &format!("-{id}"), json!({ "reviewer": reviewer }));
            }
        }
    }
}

/// `activity` is the newest-first feed. Comments and approvals are listed
/// elsewhere, so only its `update` snapshots become events.
pub(super) fn bitbucket(pr: &Value, activity: &[Value]) -> Vec<Value> {
    let mut events = lifecycle_events(
        text(&pr["created_on"]),
        Some(&bitbucket_author(&pr["author"])),
        "",
        None,
        "",
    );
    let mut updates: Vec<&Value> = activity
        .iter()
        .map(|entry| &entry["update"])
        .filter(|update| !text(&update["date"]).is_empty())
        .rev()
        .collect();
    updates.sort_by_key(|update| text(&update["date"]));
    for (index, pair) in updates.windows(2).enumerate() {
        changes(pair[0], pair[1], index + 1, &mut events);
    }
    // `closed_by` identifies who made the final merge or decline.
    if !pr["closed_by"].is_null()
        && let Some(last) = events
            .iter_mut()
            .rev()
            .find(|event| matches!(event["kind"].as_str(), Some("merged" | "closed")))
        && state_event(text(&pr["state"])) == last["kind"].as_str()
    {
        last["actor"] = bitbucket_author(&pr["closed_by"]);
    }
    events
}

pub(super) fn azure(pr: &Value, threads: &[Value]) -> Vec<Value> {
    let closed_at = text(&pr["closedDate"]);
    let status = text(&pr["status"]);
    let merged = status == "completed";
    let closed_by = (!pr["closedBy"].is_null()).then(|| azure_author(&pr["closedBy"]));
    let mut events = lifecycle_events(
        text(&pr["creationDate"]),
        Some(&azure_author(&pr["createdBy"])),
        if merged { closed_at } else { "" },
        closed_by.as_ref(),
        if status == "abandoned" { closed_at } else { "" },
    );
    for thread in threads {
        let kind = text(&thread["properties"]["CodeReviewThreadType"]["$value"]);
        // Votes and pushes are already shown as reviews and commits.
        if thread["isDeleted"] == true || matches!(kind, "VoteUpdate" | "RefUpdate") {
            continue;
        }
        for comment in thread["comments"].as_array().into_iter().flatten() {
            if comment["commentType"] != "system" || comment["isDeleted"] == true {
                continue;
            }
            let body = text(&comment["content"]);
            let at = Some(text(&comment["publishedDate"]))
                .filter(|at| !at.is_empty())
                .unwrap_or_else(|| text(&thread["publishedDate"]));
            if !body.is_empty() && !at.is_empty() {
                events.push(json!({
                    "id": format!("system:{}:{}", thread["id"], comment["id"]),
                    "kind": "system",
                    "createdAt": at,
                    "text": body,
                }));
            }
        }
    }
    events.sort_by(|a, b| text(&a["createdAt"]).cmp(text(&b["createdAt"])));
    events
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    fn kinds(events: &[Value]) -> Vec<&str> {
        events.iter().map(|e| text(&e["kind"])).collect()
    }

    #[test]
    fn bitbucket_history_comes_from_consecutive_snapshots() {
        let pr = json!({ "created_on": "2026-01-01T00:00:00Z", "state": "MERGED",
            "author": { "uuid": "{a}" }, "closed_by": { "uuid": "{m}" } });
        let snapshot = |day: u8, state: &str, draft: bool, title: &str, reviewers: Value| {
            json!({ "update": { "date": format!("2026-01-0{day}T00:00:00Z"), "state": state,
                "draft": draft, "title": title, "reviewers": reviewers,
                "destination": { "branch": { "name": "main" } } } })
        };
        // Newest first, with an entry that is not an update.
        let activity = [
            snapshot(3, "MERGED", false, "New", json!([])),
            json!({ "comment": {} }),
            snapshot(2, "OPEN", false, "New", json!([{ "uuid": "{r}" }])),
            snapshot(1, "OPEN", true, "Old", json!([])),
        ];

        let events = bitbucket(&pr, &activity);

        assert_eq!(
            kinds(&events),
            [
                "opened",
                "ready",
                "renamed",
                "review-requested",
                "merged",
                "review-request-removed"
            ]
        );
        assert_eq!(events[2]["fromRef"], "Old");
        assert_eq!(events[4]["actor"]["login"], "{m}");
    }

    #[test]
    fn azure_history_keeps_notices_the_review_does_not_show_elsewhere() {
        let pr = json!({ "creationDate": "2026-01-01T00:00:00Z", "status": "abandoned",
            "closedDate": "2026-01-04T00:00:00Z", "createdBy": { "id": "a" } });
        let notice = |id: u8, kind: &str, kind_of_comment: &str| {
            json!({ "id": id, "publishedDate": "2026-01-02T00:00:00Z",
                "properties": { "CodeReviewThreadType": { "$value": kind } },
                "comments": [{ "id": 1, "commentType": kind_of_comment, "content": "changed" }] })
        };
        let threads = [
            notice(1, "VoteUpdate", "system"),
            notice(2, "", "text"),
            notice(3, "", "system"),
        ];

        let events = azure(&pr, &threads);

        assert_eq!(kinds(&events), ["opened", "system", "closed"]);
        assert_eq!(events[1]["id"], "system:3:1");
    }
}
