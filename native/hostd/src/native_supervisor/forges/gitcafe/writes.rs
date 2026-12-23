//! GitCafe's label, reviewer, reaction and draft review operations, and the
//! diff of one commit. Every pull request write carries the version it read.

use std::collections::HashMap;

use uuid::Uuid;

use super::super::review::*;
use super::super::*;
use super::GitCafe;
use super::metadata::*;

/// Cursor pages read for candidates.
const PAGE_LIMIT: usize = 3;
const MAX_REVIEWERS: usize = 50;
/// Files whose patches one request returns.
const COMPARE_FILES: usize = 64;

/// What `details` shows when it can be read; a failed read leaves it absent.
pub(super) struct Metadata {
    pub(super) labels: Option<Vec<Value>>,
    pub(super) requested_reviewers: Option<Vec<Value>>,
    pub(super) reactions: Option<Reactions>,
}

fn current_labels(cafe: &GitCafe, number: u64) -> Result<Vec<Value>, String> {
    cafe.items(&format!("{}/labels?limit=100", cafe.path(number)))
}

fn current_reviewers(cafe: &GitCafe, number: u64) -> Result<Vec<Value>, String> {
    cafe.items(&format!("{}/reviewers?limit=100", cafe.path(number)))
}

fn current_reactions(cafe: &GitCafe, number: u64) -> Result<Vec<Value>, String> {
    cafe.items(&format!("{}/reactions/?limit=100", cafe.path(number)))
}

pub(super) fn read_metadata(cafe: &GitCafe, number: u64) -> Metadata {
    Metadata {
        labels: current_labels(cafe, number)
            .ok()
            .map(|found| found.iter().filter_map(label_from).collect()),
        requested_reviewers: current_reviewers(cafe, number)
            .ok()
            .map(|found| requested_reviewers(&found)),
        reactions: current_reactions(cafe, number)
            .ok()
            .map(|found| reactions_by_subject(&found)),
    }
}

/// At most `PAGE_LIMIT` cursor pages, and whether the host has more.
fn pages(cafe: &GitCafe, path: &str) -> Result<(Vec<Value>, bool), String> {
    let mut items = Vec::new();
    let mut after = String::new();
    for _ in 0..PAGE_LIMIT {
        let page = if after.is_empty() {
            cafe.api.get(path)?
        } else {
            cafe.api
                .get(&format!("{path}&after={}", url_encode(&after)))?
        };
        items.extend_from_slice(rows(&page["items"]));
        str_of(&page["next"]).clone_into(&mut after);
        if after.is_empty() {
            return Ok((items, false));
        }
    }
    Ok((items, true))
}

pub(super) fn label_candidates(cafe: &GitCafe) -> Result<Value, String> {
    let (found, truncated) = pages(cafe, &format!("{}/labels?limit=100", cafe.repo))?;
    let found: Vec<Value> = found.iter().filter_map(label_from).collect();
    Ok(json!({ "labels": found, "truncated": truncated }))
}

pub(super) fn set_labels(
    cafe: &GitCafe,
    number: u64,
    add: &[String],
    remove: &[String],
) -> Result<(), String> {
    let path = cafe.path(number);
    let pull = cafe.api.get(&path)?;
    let current = current_labels(cafe, number)?;
    let repository = cafe.items(&format!("{}/labels?limit=100", cafe.repo))?;
    let mut ids: Vec<&str> = current
        .iter()
        .filter(|label| !remove.iter().any(|name| label["name"] == name.as_str()))
        .map(|label| str_of(&label["id"]))
        .collect();
    for name in add {
        // A name the repository does not define means a stale list, never a skip.
        let found = repository
            .iter()
            .find(|label| label["name"] == name.as_str())
            .ok_or_else(|| LABEL_UNKNOWN.to_owned())?;
        let id = required_str(&found["id"])?;
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    cafe.api.send(
        "PUT",
        &format!("{path}/labels"),
        &json!({ "expectedVersion": num(&pull["version"]), "labelIds": ids }),
    )?;
    Ok(())
}

/// The candidates are those who may act on this review.
pub(super) fn reviewer_candidates(
    cafe: &GitCafe,
    number: u64,
    query: Option<&str>,
) -> Result<Value, String> {
    let (found, truncated) = pages(
        cafe,
        &format!("{}/assignee-candidates?limit=100", cafe.path(number)),
    )?;
    let needle = query.map(str::to_lowercase);
    let matches: Vec<Value> = found
        .iter()
        .filter_map(reviewer)
        .filter(|candidate| {
            needle.as_ref().is_none_or(|needle| {
                ["login", "name"]
                    .iter()
                    .any(|key| str_of(&candidate[*key]).to_lowercase().contains(needle))
            })
        })
        .collect();
    Ok(json!({
        "truncated": truncated || matches.len() > MAX_REVIEWERS,
        "reviewers": matches.into_iter().take(MAX_REVIEWERS).collect::<Vec<_>>(),
    }))
}

/// The host replaces the whole set, so reviewers who already reviewed are kept.
pub(super) fn request_reviewers(
    cafe: &GitCafe,
    number: u64,
    add: &[Value],
    remove: &[Value],
) -> Result<(), String> {
    let path = cafe.path(number);
    let pull = cafe.api.get(&path)?;
    let current = current_reviewers(cafe, number)?;
    let mut ids: Vec<&str> = current
        .iter()
        .map(|reviewer| str_of(&reviewer["id"]))
        .filter(|id| !id.is_empty() && !remove.iter().any(|removed| removed["id"] == *id))
        .collect();
    for added in add {
        let id = str_of(&added["id"]);
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    cafe.api.send(
        "PUT",
        &format!("{path}/reviewers"),
        &json!({ "expectedVersion": num(&pull["version"]), "actorIds": ids }),
    )?;
    Ok(())
}

pub(super) fn react(
    cafe: &GitCafe,
    number: u64,
    subject: Option<&str>,
    content: &str,
    reacted: bool,
) -> Result<(), String> {
    let emoji = emoji_of(content).ok_or_else(|| http::RESPONSE_INVALID.to_owned())?;
    let path = format!("{}/reactions/", cafe.path(number));
    if reacted {
        let subject = match subject {
            Some(id) => json!({ "kind": "pull_request_comment", "id": id }),
            None => {
                let pull = cafe.api.get(&cafe.path(number))?;
                json!({ "kind": "pull_request", "id": required_str(&pull["id"])? })
            }
        };
        cafe.api.send(
            "POST",
            &path,
            &json!({ "subject": subject, "emoji": { "kind": "unicode", "value": emoji } }),
        )?;
        return Ok(());
    }
    // Removal needs the viewer's own reaction id, which only the list reports.
    for reaction in current_reactions(cafe, number)? {
        let own = str_of(&reaction["viewerReactionId"]);
        if subject_key(&reaction["subject"]) == subject.unwrap_or_default()
            && reaction_content(&reaction["emoji"]) == Some(content)
            && !own.is_empty()
        {
            cafe.api
                .act("DELETE", &format!("{path}{}", url_encode(own)))?;
        }
    }
    Ok(())
}

/// The id and version the next write of a draft must name.
fn draft_version(draft: &Value) -> Result<Value, String> {
    Ok(json!({ "id": required_str(&draft["id"])?, "version": num(&draft["version"]) }))
}

/// Saves the viewer's review draft pinned to the head, adds every comment and
/// publishes it with the decision. Nothing is visible to others until the
/// publish succeeds; a draft written here is discarded on failure.
pub(super) fn submit_draft(
    cafe: &GitCafe,
    number: u64,
    review: &ReviewDraft,
) -> Result<(), String> {
    let path = cafe.path(number);
    let drafts = format!("{path}/review-draft/");
    let pull = cafe.api.get(&path)?;
    let status = cafe.status(number)?;
    let saved = cafe.api.get(&drafts)?;
    let existing = &saved["draft"];
    // A draft with comments of its own was started elsewhere; publishing it
    // would post comments this review never showed.
    if !rows(&existing["comments"]).is_empty() {
        return Err(REVIEW_DRAFT_EXISTS.to_owned());
    }
    let commit = assert_head(str_of(&pull["headOid"]), Some(review.head_sha))?;
    let base = assert_head(str_of(&status["baseOid"]), None)?;
    let verdict = verdict(review.decision);
    let pull_version = num(&pull["version"]);
    let previous = if str_of(&existing["id"]).is_empty() {
        Value::Null
    } else {
        json!({ "id": existing["id"], "version": num(&existing["version"]) })
    };
    let draft = cafe.api.send(
        "PUT",
        &drafts,
        &json!({
            "expected": previous,
            "verdict": verdict,
            "body": review.body,
            "commitOid": commit,
            "baseOid": base,
            "expectedPullVersion": pull_version,
        }),
    )?;
    let mut expected = draft_version(&draft)?;
    let mut publish = || {
        for comment in review.comments {
            let side = if comment["side"] == "LEFT" {
                "left"
            } else {
                "right"
            };
            let mut body = json!({
                "body": comment["body"],
                "path": comment["path"],
                "subjectType": "line",
                "line": comment["line"],
                "side": side,
                "commitOid": commit,
                "expected": expected,
            });
            if !comment["startLine"].is_null() {
                body["startLine"] = comment["startLine"].clone();
                body["startSide"] = json!(side);
            }
            let added = cafe.api.send("POST", &format!("{drafts}comments"), &body)?;
            expected = draft_version(&added["draft"])?;
        }
        cafe.api.send(
            "POST",
            &format!("{path}/reviews"),
            &json!({
                "verdict": verdict,
                "body": review.body,
                "commitOid": commit,
                "expectedVersion": pull_version,
                "draft": expected,
                "requestId": Uuid::new_v4().to_string(),
            }),
        )?;
        Ok::<_, String>(())
    };
    let published = publish();
    if published.is_err() {
        // What cannot be discarded stays an unpublished draft.
        let _ = cafe
            .api
            .send("DELETE", &drafts, &json!({ "expected": expected }));
    }
    published
}

/// The commit against its first parent. A cross-fork review's commits live in
/// the source repository, which the comparison reads instead.
pub(super) fn commit_diff(cafe: &GitCafe, number: u64, oid: &str) -> Result<String, String> {
    let pull = cafe.api.get(&cafe.path(number))?;
    let fork = &pull["sourceRepo"];
    let (owner, name) = (str_of(&fork["owner"]), str_of(&fork["name"]));
    let repo = if pull["isCrossFork"] == true && !owner.is_empty() && !name.is_empty() {
        format!("repos/{}", encode_path(&format!("{owner}/{name}")))
    } else {
        cafe.repo.clone()
    };
    let commit = cafe
        .api
        .get(&format!("{repo}/commit?oid={}", url_encode(oid)))?;
    // A root commit has no parent to compare against.
    let parent = rows(&commit["parents"])
        .first()
        .map(str_of)
        .filter(|parent| !parent.is_empty())
        .ok_or_else(|| DIFF_UNAVAILABLE.to_owned())?;
    let query = format!("base={parent}&baseOid={parent}&head={oid}&headOid={oid}&limit=500");
    let files = cafe.items(&format!("{repo}/compare?{query}"))?;
    let mut patches = HashMap::new();
    for chunk in files.chunks(COMPARE_FILES) {
        let paths: Vec<&Value> = chunk.iter().map(|file| &file["path"]).collect();
        let result = cafe.api.send(
            "POST",
            &format!("{repo}/compare/files"),
            &json!({
                "base": parent,
                "baseOid": parent,
                "head": oid,
                "headOid": oid,
                "paths": paths,
            }),
        )?;
        for file in rows(&result["items"]) {
            patches.insert(str_of(&file["path"]).to_owned(), file.clone());
        }
    }
    let mut diff = String::new();
    for file in &files {
        let path = str_of(&file["path"]);
        let patch = patches
            .get(path)
            .ok_or_else(|| DIFF_UNAVAILABLE.to_owned())?;
        diff.push_str(&file_patch(patch, path)?);
    }
    Ok(diff)
}
