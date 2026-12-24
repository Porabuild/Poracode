//! GitLab's review metadata as the wire payloads.

use std::sync::LazyLock;

use regex::Regex;

use super::super::review::*;
use super::super::*;

/// Shared reaction names and GitLab's award emoji names.
pub(super) const AWARDS: [(&str, &str); 8] = [
    ("+1", "thumbsup"),
    ("-1", "thumbsdown"),
    ("laugh", "laughing"),
    ("hooray", "tada"),
    ("confused", "confused"),
    ("heart", "heart"),
    ("rocket", "rocket"),
    ("eyes", "eyes"),
];

/// System notes that repeat commits, approvals or state events.
static DUPLICATE_NOTES: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:added \d+ (?:new )?commits?\b|changed this line in |(?:approved|unapproved) this merge request$|(?:closed|reopened|merged)$)",
    )
    .ok()
});
static DRAFT_NOTE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)^marked (?:this merge request )?as (?:a )?\*\*(?:draft|work in progress)\*\*$")
        .ok()
});
static READY_NOTE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:marked this merge request as \*\*ready\*\*|unmarked as a \*\*work in progress\*\*)$")
        .ok()
});
static HUNK: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@").ok());

fn matches(pattern: &LazyLock<Option<Regex>>, text: &str) -> bool {
    pattern.as_ref().is_some_and(|p| p.is_match(text))
}

pub(super) fn author(raw: &Value) -> Value {
    let login = raw["username"]
        .as_str()
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| str_of(&raw["name"]));
    let mut author = json!({ "login": login });
    put_text(&mut author, "avatarUrl", str_of(&raw["avatar_url"]));
    author
}

/// Labels arrive as names, or as objects with `with_labels_details`.
fn label(raw: &Value) -> Option<Value> {
    match raw.as_str() {
        Some(name) => (!name.is_empty()).then(|| json!({ "name": name })),
        None => label_from(raw),
    }
}

pub(super) fn labels(raw: &Value) -> Vec<Value> {
    rows(raw).iter().filter_map(label).collect()
}

/// `id` is the numeric user id that `reviewer_ids` takes.
pub(super) fn reviewers(raw: &Value) -> Vec<Value> {
    rows(raw)
        .iter()
        .filter_map(|user| {
            let login = user["username"].as_str().filter(|name| !name.is_empty())?;
            let id = num(&user["id"]);
            (id > 0).then(|| {
                let mut reviewer = json!({ "id": id.to_string(), "login": login });
                put_text(&mut reviewer, "name", str_of(&user["name"]));
                put_text(&mut reviewer, "avatarUrl", str_of(&user["avatar_url"]));
                reviewer
            })
        })
        .collect()
}

pub(super) fn reactions(awards: &[Value], viewer: Option<&str>) -> Vec<Value> {
    AWARDS
        .iter()
        .filter_map(|(content, name)| {
            let matching: Vec<&Value> = awards.iter().filter(|a| a["name"] == *name).collect();
            (!matching.is_empty()).then(|| {
                let mine = viewer.is_some_and(|viewer| {
                    matching
                        .iter()
                        .any(|a| author(&a["user"])["login"] == viewer)
                });
                json!({ "content": content, "count": matching.len(), "viewerReacted": mine })
            })
        })
        .collect()
}

fn with_actor(mut event: Value, raw: &Value) -> Value {
    let actor = author(raw);
    if !str_of(&actor["login"]).is_empty() {
        event["actor"] = actor;
    }
    event
}

pub(super) fn timeline(
    merge_request: &Value,
    state_events: &[Value],
    label_events: &[Value],
    notes: &[Value],
) -> Vec<Value> {
    let mut events = Vec::new();
    let event = |source: &str, raw: &Value, kind: &str| {
        json!({
            "id": format!("{source}:{}", id_of(&raw["id"])),
            "kind": kind,
            "createdAt": str_of(&raw["created_at"]),
        })
    };
    for raw in state_events {
        let state = str_of(&raw["state"]);
        if matches!(state, "closed" | "reopened" | "merged") {
            events.push(with_actor(event("state", raw, state), &raw["user"]));
        }
    }
    for raw in label_events {
        let kind = match str_of(&raw["action"]) {
            "add" => "labeled",
            "remove" => "unlabeled",
            _ => continue,
        };
        if let Some(label) = label(&raw["label"]) {
            let mut event = with_actor(event("label", raw, kind), &raw["user"]);
            event["label"] = label;
            events.push(event);
        }
    }
    for note in notes {
        let text = str_of(&note["body"]).trim();
        if note["system"] != true || text.is_empty() || matches(&DUPLICATE_NOTES, text) {
            continue;
        }
        let kind = if matches(&DRAFT_NOTE, text) {
            "draft"
        } else if matches(&READY_NOTE, text) {
            "ready"
        } else {
            "system"
        };
        let mut event = with_actor(event("note", note, kind), &note["author"]);
        if kind == "system" {
            event["text"] = json!(text);
        }
        events.push(event);
    }
    // GitLab has no "opened" event; merged and closed come from timestamps only
    // when the state events predate them.
    let merged_by = match &merge_request["merge_user"] {
        Value::Null => &merge_request["merged_by"],
        user => user,
    };
    let merged_by = (!str_of(&merged_by["username"]).is_empty()).then(|| author(merged_by));
    let mut timeline: Vec<Value> = lifecycle_events(
        str_of(&merge_request["created_at"]),
        Some(&author(&merge_request["author"])),
        str_of(&merge_request["merged_at"]),
        merged_by.as_ref(),
        str_of(&merge_request["closed_at"]),
    )
    .into_iter()
    .filter(|derived| {
        derived["kind"] == "opened" || !events.iter().any(|e| e["kind"] == derived["kind"])
    })
    .collect();
    timeline.append(&mut events);
    timeline.sort_by_key(|event| {
        str_of(&event["createdAt"])
            .parse::<jiff::Timestamp>()
            .map_or(0, |at| at.as_millisecond())
    });
    timeline
}

/// The diff position of a line on one side. A context line needs both line
/// numbers; a line outside every hunk is offset by the hunks before it. Without
/// hunks (a collapsed diff) only the commented side is known.
pub(super) fn line_position(diff: &str, right: bool, line: u64) -> Value {
    let (mut old_line, mut new_line, mut in_hunk) = (0_u64, 0_u64, false);
    let both = |old: u64, new: u64| json!({ "old_line": old, "new_line": new });
    let own = || {
        if right {
            json!({ "new_line": line })
        } else {
            json!({ "old_line": line })
        }
    };
    for text in diff.split('\n') {
        if let Some(hunk) = HUNK.as_ref().and_then(|hunk| hunk.captures(text)) {
            let start = |group: usize| hunk[group].parse::<u64>().unwrap_or(0);
            if line < start(if right { 2 } else { 1 }) {
                break;
            }
            (old_line, new_line, in_hunk) = (start(1), start(2), true);
            continue;
        }
        if !in_hunk {
            continue;
        }
        if text.starts_with('+') {
            if right && new_line == line {
                return own();
            }
            new_line += 1;
        } else if text.starts_with('-') {
            if !right && old_line == line {
                return own();
            }
            old_line += 1;
        } else if text.starts_with(' ') {
            if (if right { new_line } else { old_line }) == line {
                return both(old_line, new_line);
            }
            old_line += 1;
            new_line += 1;
        }
    }
    // Lines before the first hunk are unchanged, so the offset starts at zero.
    let offset = i128::from(new_line) - i128::from(old_line);
    let other = if right {
        i128::from(line) - offset
    } else {
        i128::from(line) + offset
    };
    match u64::try_from(other) {
        Ok(other) if other >= 1 && !diff.trim().is_empty() => {
            if right {
                both(other, line)
            } else {
                both(line, other)
            }
        }
        _ => own(),
    }
}

/// Git's C quoting for paths with quotes, backslashes, control or non-ASCII
/// characters.
fn git_path(path: &str) -> String {
    if path
        .bytes()
        .all(|b| (b' '..=b'~').contains(&b) && b != b'"' && b != b'\\')
    {
        return path.to_owned();
    }
    let mut quoted = String::from("\"");
    for byte in path.bytes() {
        match byte {
            b'\t' => quoted.push_str("\\t"),
            b'\n' => quoted.push_str("\\n"),
            b'\r' => quoted.push_str("\\r"),
            b'"' => quoted.push_str("\\\""),
            b'\\' => quoted.push_str("\\\\"),
            b' '..=b'~' => quoted.push(char::from(byte)),
            _ => quoted.push_str(&format!("\\{byte:03o}")),
        }
    }
    quoted.push('"');
    quoted
}

/// A `---`/`+++` path: Git appends a tab when an unquoted path has a space.
fn header_path(path: &str) -> String {
    let mut value = git_path(path);
    if !value.starts_with('"') && value.contains(' ') {
        value.push('\t');
    }
    value
}

/// Git patch text from per-file JSON diffs, whose hunks have no file headers.
pub(super) fn unified_diff(files: &[Value]) -> String {
    let mut patch = String::new();
    for file in files {
        let path = |key: &str| file[key].as_str().filter(|path| !path.is_empty());
        let old = path("old_path").or(path("new_path")).unwrap_or_default();
        let new = path("new_path").unwrap_or(old);
        let (added, deleted) = (file["new_file"] == true, file["deleted_file"] == true);
        let (a_mode, b_mode) = (str_of(&file["a_mode"]), str_of(&file["b_mode"]));
        let or_regular = |mode: &str| {
            if mode.is_empty() {
                "100644".to_owned()
            } else {
                mode.to_owned()
            }
        };
        let mut lines = vec![format!(
            "diff --git {} {}",
            git_path(&format!("a/{old}")),
            git_path(&format!("b/{new}"))
        )];
        if added {
            lines.push(format!("new file mode {}", or_regular(b_mode)));
        } else if deleted {
            lines.push(format!("deleted file mode {}", or_regular(a_mode)));
        } else if !a_mode.is_empty() && !b_mode.is_empty() && a_mode != b_mode {
            lines.push(format!("old mode {a_mode}"));
            lines.push(format!("new mode {b_mode}"));
        }
        if file["renamed_file"] == true {
            lines.push(format!("rename from {}", git_path(old)));
            lines.push(format!("rename to {}", git_path(new)));
        }
        let body = str_of(&file["diff"]);
        if !body.is_empty() && !body.starts_with("Binary files ") {
            let side = |exists: bool, path: String| {
                if exists {
                    header_path(&path)
                } else {
                    "/dev/null".to_owned()
                }
            };
            lines.push(format!("--- {}", side(!added, format!("a/{old}"))));
            lines.push(format!("+++ {}", side(!deleted, format!("b/{new}"))));
        }
        patch.push_str(&lines.join("\n"));
        patch.push('\n');
        patch.push_str(body);
        if !patch.ends_with('\n') {
            patch.push('\n');
        }
    }
    patch
}
