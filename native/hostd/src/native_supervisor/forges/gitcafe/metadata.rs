//! GitCafe's labels, reviewers, reactions and file comparisons as the wire
//! payloads.

use std::collections::HashMap;

use super::super::review::*;
use super::super::*;

/// The emoji of each shared reaction name, in the order of `REACTIONS`.
const EMOJI: [&str; 8] = [
    "\u{1F44D}",
    "\u{1F44E}",
    "\u{1F604}",
    "\u{1F389}",
    "\u{1F615}",
    "\u{2764}\u{FE0F}",
    "\u{1F680}",
    "\u{1F440}",
];

/// Reactions by comment id; the description is under `""`.
pub(super) type Reactions = HashMap<String, Vec<Value>>;

pub(super) fn verdict(decision: &str) -> &str {
    if decision == "request-changes" {
        "request_changes"
    } else {
        decision
    }
}

fn first_text<'a>(values: &[&'a Value]) -> &'a str {
    values
        .iter()
        .map(|value| str_of(value))
        .find(|text| !text.is_empty())
        .unwrap_or_default()
}

pub(super) fn author(raw: &Value) -> Value {
    let login = first_text(&[&raw["handle"], &raw["login"], &raw["actorId"]]);
    let mut author = json!({ "login": login });
    put_text(&mut author, "avatarUrl", str_of(&raw["avatarUrl"]));
    author
}

pub(super) fn labels(raw: &Value) -> Vec<Value> {
    rows(raw).iter().filter_map(label_from).collect()
}

/// An assignment actor; `id` is what the reviewer list accepts.
pub(super) fn reviewer(raw: &Value) -> Option<Value> {
    let actor = &raw["actor"];
    let id = first_text(&[&raw["id"], &actor["actorId"]]);
    let writer = author(actor);
    let handle = first_text(&[&raw["handle"], &writer["login"]]);
    if id.is_empty() || handle.is_empty() {
        return None;
    }
    let mut reviewer = json!({ "id": id, "login": handle });
    put_text(
        &mut reviewer,
        "name",
        first_text(&[&raw["displayName"], &actor["displayName"]]),
    );
    put_text(
        &mut reviewer,
        "avatarUrl",
        first_text(&[&raw["avatarUrl"], &actor["avatarUrl"]]),
    );
    Some(reviewer)
}

/// Reviewers stay listed after reviewing; those without a standing review are
/// outstanding.
pub(super) fn requested_reviewers(raw: &[Value]) -> Vec<Value> {
    raw.iter()
        .filter(|r| {
            r["latestReview"].is_null() || !str_of(&r["latestReview"]["dismissedAt"]).is_empty()
        })
        .filter_map(reviewer)
        .collect()
}

/// Variation selectors and skin tones do not change which reaction it is.
fn bare_emoji(value: &str) -> String {
    value
        .chars()
        .filter(|c| !matches!(c, '\u{FE0F}' | '\u{1F3FB}'..='\u{1F3FF}'))
        .collect()
}

pub(super) fn reaction_content(emoji: &Value) -> Option<&'static str> {
    if emoji["kind"] != "unicode" {
        return None;
    }
    let value = bare_emoji(str_of(&emoji["value"]));
    let index = EMOJI.iter().position(|emoji| bare_emoji(emoji) == value)?;
    Some(REACTIONS[index])
}

pub(super) fn emoji_of(content: &str) -> Option<&'static str> {
    let index = REACTIONS.iter().position(|name| *name == content)?;
    Some(EMOJI[index])
}

/// The list belongs to one pull request, so its own subject needs no id.
pub(super) fn subject_key(subject: &Value) -> &str {
    match str_of(&subject["kind"]) {
        "pull_request" => "",
        "pull_request_comment" => str_of(&subject["id"]),
        _ => "-",
    }
}

pub(super) fn reactions_by_subject(raw: &[Value]) -> Reactions {
    let mut totals: HashMap<(&str, &str), (u64, bool)> = HashMap::new();
    for reaction in raw {
        if let Some(content) = reaction_content(&reaction["emoji"]) {
            let total = totals
                .entry((subject_key(&reaction["subject"]), content))
                .or_default();
            total.0 += num(&reaction["count"]);
            total.1 |= !str_of(&reaction["viewerReactionId"]).is_empty();
        }
    }
    let mut subjects = Reactions::new();
    for content in REACTIONS {
        for ((subject, name), (count, mine)) in &totals {
            if *name == content {
                subjects
                    .entry((*subject).to_owned())
                    .or_default()
                    .push(json!({ "content": content, "count": count, "viewerReacted": mine }));
            }
        }
    }
    subjects
}

pub(super) fn reactions_of<'a>(reactions: &'a Reactions, subject: &str) -> &'a [Value] {
    reactions.get(subject).map_or(&[], Vec::as_slice)
}

/// One file of a comparison as a git patch.
pub(super) fn file_patch(file: &Value, path: &str) -> Result<String, String> {
    if file["tooLarge"] == true || file["hunksOmitted"] == true {
        return Err(DIFF_UNAVAILABLE.to_owned());
    }
    let old = file["oldPath"]
        .as_str()
        .filter(|old| !old.is_empty())
        .unwrap_or(path);
    let a = json!(format!("a/{old}")).to_string();
    let b = json!(format!("b/{path}")).to_string();
    if file["binary"] == true {
        return Ok(format!(
            "diff --git {a} {b}\nBinary files {a} and {b} differ\n"
        ));
    }
    let side = |absent: &str, name: &str| {
        if file["status"] == absent {
            "/dev/null".to_owned()
        } else {
            name.to_owned()
        }
    };
    let mut patch = format!(
        "diff --git {a} {b}\n--- {}\n+++ {}\n",
        side("added", &a),
        side("deleted", &b)
    );
    for hunk in rows(&file["hunks"]) {
        patch.push_str(&format!(
            "@@ -{},{} +{},{} @@\n",
            num(&hunk["oldStart"]),
            num(&hunk["oldLines"]),
            num(&hunk["newStart"]),
            num(&hunk["newLines"])
        ));
        for line in rows(&hunk["lines"]) {
            let content = str_of(&line["content"]);
            patch.push_str(str_of(&line["origin"]));
            patch.push_str(content);
            if !content.ends_with('\n') {
                patch.push('\n');
            }
        }
    }
    Ok(patch)
}
