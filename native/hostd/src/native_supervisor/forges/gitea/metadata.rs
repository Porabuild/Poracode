//! Forgejo and Gitea labels, reviewers, reactions, drafts and timeline rows.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;

use super::super::review::*;
use super::super::*;

/// A review row in this state is a pending request, not a review.
pub(super) const REQUEST_ROW: &str = "REQUEST_REVIEW";

/// Title prefixes the host treats as work in progress by default.
static WIP_TITLE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:\[wip\]|wip:)\s*").ok());
/// An operator can configure more, such as "Draft:"; the host reports whether
/// one matched.
static READY_TITLE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:\[wip\]|wip:|draft:)\s*").ok());

/// The length of a work-in-progress prefix.
pub(super) fn wip_prefix(title: &str) -> Option<usize> {
    Some(WIP_TITLE.as_ref()?.find(title)?.end())
}

pub(super) fn without_draft_prefix(title: &str) -> &str {
    let prefix = READY_TITLE.as_ref().and_then(|p| p.find(title));
    &title[prefix.map_or(0, |found| found.end())..]
}

/// The host's own flag wins over title prefixes, which only a default install
/// shares.
pub(super) fn is_draft(pull: &Value) -> bool {
    pull["draft"]
        .as_bool()
        .unwrap_or_else(|| wip_prefix(str_of(&pull["title"])).is_some())
}

pub(super) fn author(raw: &Value) -> Value {
    let mut author = json!({ "login": str_of(&raw["login"]) });
    put_text(&mut author, "avatarUrl", str_of(&raw["avatar_url"]));
    author
}

pub(super) fn labels(raw: &Value) -> Vec<Value> {
    rows(raw).iter().filter_map(label_from).collect()
}

/// `id` is the user or team name that a review request takes.
pub(super) fn reviewer(raw: &Value) -> Option<Value> {
    let login = raw["login"].as_str().filter(|login| !login.is_empty())?;
    let mut reviewer = json!({ "id": login, "login": login });
    put_text(&mut reviewer, "name", str_of(&raw["full_name"]));
    put_text(&mut reviewer, "avatarUrl", str_of(&raw["avatar_url"]));
    Some(reviewer)
}

pub(super) fn team_reviewer(raw: &Value) -> Option<Value> {
    let name = raw["name"].as_str().filter(|name| !name.is_empty())?;
    Some(json!({ "id": name, "login": name, "team": true }))
}

/// The host keeps listing a reviewer as requested after they review; the newest
/// row for that user or team says whether it is still the request.
pub(super) fn requested_reviewers(pull: &Value, reviews: &[Value]) -> Vec<Value> {
    let mut ordered: Vec<&Value> = reviews.iter().collect();
    ordered.sort_by_key(|review| num(&review["id"]));
    let mut latest = HashMap::new();
    for row in ordered {
        for (team, name) in [(false, &row["user"]["login"]), (true, &row["team"]["name"])] {
            if !str_of(name).is_empty() {
                latest.insert((team, str_of(name)), str_of(&row["state"]));
                break;
            }
        }
    }
    let pending = |team: bool, name: &Value| {
        latest
            .get(&(team, str_of(name)))
            .is_none_or(|state| *state == REQUEST_ROW)
    };
    let users = rows(&pull["requested_reviewers"])
        .iter()
        .filter(|user| pending(false, &user["login"]))
        .filter_map(reviewer);
    let teams = rows(&pull["requested_reviewers_teams"])
        .iter()
        .filter(|team| pending(true, &team["name"]))
        .filter_map(team_reviewer);
    users.chain(teams).collect()
}

/// One row per user reaction; names outside the shared set are dropped.
pub(super) fn reactions(raw: &[Value], viewer: Option<&str>) -> Vec<Value> {
    REACTIONS
        .iter()
        .filter_map(|content| {
            let matching: Vec<&Value> = raw.iter().filter(|r| r["content"] == *content).collect();
            (!matching.is_empty()).then(|| {
                let mine = viewer
                    .is_some_and(|viewer| matching.iter().any(|r| r["user"]["login"] == viewer));
                json!({ "content": content, "count": matching.len(), "viewerReacted": mine })
            })
        })
        .collect()
}

fn with_refs(mut event: Value, from: &str, to: &str) -> Value {
    put_text(&mut event, "fromRef", from);
    put_text(&mut event, "toRef", to);
    event
}

/// Comments, reviews, commit references and bookkeeping rows carry no text
/// worth a system row, so they have no event.
pub(super) fn timeline_event(raw: &Value) -> Option<Value> {
    let id = match num(&raw["id"]) {
        0 => str_of(&raw["id"]).to_owned(),
        id => id.to_string(),
    };
    if id.is_empty() {
        return None;
    }
    let mut event = json!({ "id": id, "createdAt": str_of(&raw["created_at"]) });
    if !str_of(&raw["user"]["login"]).is_empty() {
        event["actor"] = author(&raw["user"]);
    }
    let kind = match str_of(&raw["type"]) {
        "close" => "closed",
        "reopen" => "reopened",
        "merge_pull" => "merged",
        "label" => {
            event["label"] = label_from(&raw["label"])?;
            // The body is "1" for an added label and empty for a removed one.
            if raw["body"] == "1" {
                "labeled"
            } else {
                "unlabeled"
            }
        }
        "review_request" => {
            event["reviewer"] =
                reviewer(&raw["assignee"]).or_else(|| team_reviewer(&raw["assignee_team"]))?;
            if raw["removed_assignee"] == true {
                "review-request-removed"
            } else {
                "review-requested"
            }
        }
        "change_title" => {
            let (from, to) = (str_of(&raw["old_title"]), str_of(&raw["new_title"]));
            let (was, now) = (wip_prefix(from), wip_prefix(to));
            // Toggling the prefix is how these hosts mark drafts.
            if from[was.unwrap_or(0)..] == to[now.unwrap_or(0)..] && was.is_some() != now.is_some()
            {
                if now.is_some() { "draft" } else { "ready" }
            } else {
                event = with_refs(event, from, to);
                "renamed"
            }
        }
        "change_target_branch" => {
            event = with_refs(event, str_of(&raw["old_ref"]), str_of(&raw["new_ref"]));
            "base-changed"
        }
        "pull_push" => {
            // Ordinary pushes are already listed as commits.
            let push: Value = serde_json::from_str(str_of(&raw["body"])).ok()?;
            if push["is_force_push"] != true {
                return None;
            }
            // A force push records the old and the new head.
            let commits = rows(&push["commit_ids"]);
            let commit = |index: usize| commits.get(index).map_or("", str_of);
            event = with_refs(event, commit(0), commit(1));
            "force-pushed"
        }
        _ => return None,
    };
    event["kind"] = json!(kind);
    Some(event)
}
