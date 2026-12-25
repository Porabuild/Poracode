//! ACP `tool_call` and `tool_call_update` as transcript items.
//!
//! ACP sends one `(title, kind, rawInput, rawOutput, content)` shape for every
//! tool. The transcript renders commands, file changes and web searches from
//! their own fields, so those are read out of it here.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Map;

use super::*;

/// Larger before and after snapshots stay out of the item: the unified diff
/// and the line counts already describe the edit.
const MAX_SNAPSHOT_UNITS: usize = 128 * 1024;

fn pattern(source: &str) -> Regex {
    Regex::new(source).unwrap_or_else(|_| unreachable!("static pattern"))
}

static WEB_SEARCH: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"\b(web[_ ]search|search(?:ing)? the web|internet search|search online)\b")
});
static COMMAND_TITLE: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(run|exec|shell)\b"));
static EDIT_TITLE: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"\b(edit|write|create|delete|patch|move|rename)\b"));
static APPLY_PATCH: LazyLock<Regex> = LazyLock::new(|| pattern(r"^apply[_-]?patch$"));
static GENERIC_COMMAND: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^(shell|execute|exec|run|run\s+command|shell\s+exec)$"));
static PATCH_FILE: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?m)^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+(.+?)\s*$"));
static DIFF_NEW_PATH: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?m)^\+\+\+\s+b/(.+?)\s*$"));
static DIFF_OLD_PATH: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?m)^---\s+a/(.+?)\s*$"));
static DIFF_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r#"(?m)^diff --git\s+(?:"a/(.+?)"|a/(\S+))\s+(?:"b/(.+?)"|b/(\S+))\s*$"#)
});
static WRITE_TARGET: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?i)\b(?:to|file)\s+([^\s]+\.[^\s:]+)(?::|\s|$)"));
static FILE_NAME: LazyLock<Regex> =
    LazyLock::new(|| pattern(r#"^[^\\/\s:*?"<>|]+\.[^\\/\s:*?"<>|]+$"#));
static ADDED_FILE: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?m)^\*\*\*\s+Add File:|^(?:new file mode|--- /dev/null\b)"));
static DELETED_FILE: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"(?m)^\*\*\*\s+Delete File:|^(?:deleted file mode|\+\+\+ /dev/null\b)")
});
static EDITED_FILE: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?m)^\*\*\*\s+Update File:|^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@"));

fn trimmed(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn field<'a>(source: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| trimmed(&source[*key]))
}

/// The fields of one notification.
struct Call<'a> {
    title: Option<&'a str>,
    kind: Option<&'a str>,
    raw_input: &'a Value,
    raw_output: &'a Value,
    content: &'a Value,
    locations: Vec<Value>,
    /// Set by a provider hook; see [`acp_meta_tools::TOOL_NAME_META`].
    tool_name: Option<&'a str>,
    exit_code: Option<i64>,
    /// Filled by [`images`] once the call's tracked kind and places are known.
    images: Vec<String>,
}

impl<'a> Call<'a> {
    fn read(update: &'a Value) -> Self {
        let locations = update["locations"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|location| {
                let mut entry = json!({ "path": trimmed(&location["path"])? });
                if location["line"].is_number() {
                    entry["line"] = location["line"].clone();
                }
                Some(entry)
            })
            .collect();
        Self {
            title: trimmed(&update["title"]),
            kind: trimmed(&update["kind"]),
            raw_input: &update["rawInput"],
            raw_output: &update["rawOutput"],
            content: &update["content"],
            locations,
            tool_name: trimmed(&update["_meta"][acp_meta_tools::TOOL_NAME_META]),
            exit_code: update["_meta"][acp_meta_tools::EXIT_CODE_META].as_i64(),
            images: Vec::new(),
        }
    }

    fn has_output(&self) -> bool {
        match self.raw_output {
            Value::Null => false,
            Value::String(text) => !text.is_empty(),
            Value::Array(values) => !values.is_empty(),
            Value::Object(object) => !object.is_empty(),
            _ => true,
        }
    }

    /// The content blocks, without diffs and terminal references.
    fn blocks(&self) -> impl Iterator<Item = &'a Value> {
        self.content
            .as_array()
            .into_iter()
            .flatten()
            .filter(|entry| entry["type"] == "content" && entry["content"].is_object())
            .map(|entry| &entry["content"])
    }
}

/// The kind the agent states wins over words in the title: a search query or
/// a read path can contain "patch" or "edit".
fn item_type(call: &Call) -> &'static str {
    // An MCP call is one whatever words its summary title uses.
    if call.tool_name.is_some_and(|name| name.starts_with("mcp__")) {
        return "tool_call";
    }
    let kind = call.kind.unwrap_or("").to_lowercase();
    let title = call.title.unwrap_or("").to_lowercase();
    match kind.as_str() {
        "execute" | "shell" => "command_execution",
        "edit" | "delete" | "move" => "file_change",
        _ if APPLY_PATCH.is_match(&kind) => "file_change",
        "search" if call.locations.is_empty() && WEB_SEARCH.is_match(&title) => "web_search",
        "search" | "read" | "fetch" | "think" | "switch_mode" => "tool_call",
        _ if COMMAND_TITLE.is_match(&title) => "command_execution",
        _ if WEB_SEARCH.is_match(&title) => "web_search",
        _ if EDIT_TITLE.is_match(&title) || APPLY_PATCH.is_match(title.trim()) => "file_change",
        _ => "tool_call",
    }
}

/// Embedded resources and videos are rendered from their blocks, so those
/// results are not flattened to text.
fn resource_result(call: &Call) -> Option<Value> {
    let search = call.kind.is_some_and(|k| k.eq_ignore_ascii_case("search"));
    let renderable = call.blocks().any(|block| {
        block["type"] == "resource"
            || (!search
                && block["type"] == "resource_link"
                && block["mimeType"]
                    .as_str()
                    .is_some_and(|mime| mime.starts_with("video/")))
    });
    if !renderable {
        return None;
    }
    let mut result = call.raw_output.as_object().cloned().unwrap_or_default();
    let mut content = result
        .get("content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    match call.raw_output {
        Value::Array(values) => content.extend(values.iter().cloned()),
        Value::String(text) if !text.is_empty() => {
            content.push(json!({ "type": "text", "text": text }));
        }
        _ => {}
    }
    content.extend(call.blocks().cloned());
    result.insert("content".to_owned(), Value::Array(content));
    Some(Value::Object(result))
}

fn percent_decoded(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let escaped = (bytes[at] == b'%')
            .then(|| text.get(at + 1..at + 3))
            .flatten()
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        out.push(escaped.unwrap_or(bytes[at]));
        at += if escaped.is_some() { 3 } else { 1 };
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The files a search reports as resource links.
fn search_hits(call: &Call) -> Option<String> {
    let targets: Vec<String> = call
        .blocks()
        .filter(|block| block["type"] == "resource_link")
        .filter_map(|block| {
            let uri = trimmed(&block["uri"]);
            let target = match uri.and_then(|uri| Url::parse(uri).ok()) {
                Some(url) if url.scheme() == "file" => {
                    let path = percent_decoded(url.path());
                    match url.host_str() {
                        Some(host) if !host.eq_ignore_ascii_case("localhost") => {
                            format!("//{host}{path}")
                        }
                        _ if path.as_bytes().get(2) == Some(&b':') => path[1..].to_owned(),
                        _ => path,
                    }
                }
                _ => uri.or_else(|| block["name"].as_str())?.to_owned(),
            };
            (!target.trim().is_empty()).then_some(target)
        })
        .collect();
    (!targets.is_empty()).then(|| targets.join("\n"))
}

/// The images of one notification: those sent inline, those named by `uri`, and
/// for a finished read without either, the image files it read. `known` is the
/// row so far, since an update often repeats neither `kind` nor `locations`.
fn images(
    call: &Call,
    status: &str,
    known: Option<&Map<String, Value>>,
    local: impl Fn(&str) -> Option<String>,
) -> Vec<String> {
    let mut images: Vec<String> = Vec::new();
    let mut push = |url: Option<String>| {
        if let Some(url) = url
            && !images.contains(&url)
        {
            images.push(url);
        }
    };
    for block in call.blocks().filter(|block| block["type"] == "image") {
        if let Some(data) = block["data"].as_str().filter(|data| !data.is_empty()) {
            let mime = block["mimeType"].as_str().unwrap_or("image/png");
            push(Some(format!("data:{mime};base64,{data}")));
        } else if let Some(uri) = trimmed(&block["uri"]) {
            push(local(uri));
        }
    }
    let kind = call
        .kind
        .or_else(|| known.and_then(|known| known.get("kind")?.as_str()));
    if images.is_empty()
        && status == "success"
        && kind.is_some_and(|kind| kind.eq_ignore_ascii_case("read"))
    {
        let places = if call.locations.is_empty() {
            known
                .and_then(|known| known.get("locations")?.as_array())
                .map_or(&[][..], Vec::as_slice)
        } else {
            &call.locations
        };
        // The user's own attachment is already in the transcript.
        for path in places
            .iter()
            .filter_map(|place| place["path"].as_str())
            .filter(|path| !codex_items::is_attachment_path(path))
        {
            if let Some(url) = local(path)
                && !images.contains(&url)
            {
                images.push(url);
            }
        }
    }
    images
}

/// The text blocks, joined.
fn content_text(call: &Call) -> Option<String> {
    let parts: Vec<&str> = call
        .blocks()
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .filter(|text| !text.is_empty())
        .collect();
    (!parts.is_empty()).then(|| parts.join("\n"))
}

/// A command an agent gives only as the title of its call.
fn command_title<'a>(call: &Call<'a>) -> Option<&'a str> {
    let title = call.title?;
    let lower = title.to_lowercase();
    let generic = call.kind.is_some_and(|kind| kind.to_lowercase() == lower)
        || GENERIC_COMMAND.is_match(&lower);
    (!generic).then_some(title)
}

/// The `{type:"diff"}` entries: path, old text, new text.
fn content_diffs<'a>(call: &Call<'a>) -> Vec<(&'a str, &'a str, &'a str)> {
    call.content
        .as_array()
        .into_iter()
        .flatten()
        .filter(|entry| entry["type"] == "diff")
        .filter_map(|entry| {
            Some((
                trimmed(&entry["path"])?,
                entry["oldText"].as_str().unwrap_or(""),
                entry["newText"].as_str()?,
            ))
        })
        .collect()
}

fn joined_diff(diffs: &[(&str, &str, &str)]) -> Option<String> {
    let parts: Vec<String> = diffs
        .iter()
        .map(|(path, old, new)| line_diff::unified(path, old, new).trim_end().to_owned())
        .collect();
    (!parts.is_empty()).then(|| parts.join("\n"))
}

pub(super) type Counts = (u64, u64);

fn patch_counts(text: &str) -> Option<Counts> {
    let mut counts = (0, 0);
    for line in text.lines() {
        if line.starts_with("+++") || line.starts_with("---") {
            continue;
        }
        counts.0 += u64::from(line.starts_with('+'));
        counts.1 += u64::from(line.starts_with('-'));
    }
    (counts != (0, 0)).then_some(counts)
}

fn replacement_counts(source: &Value) -> Option<Counts> {
    let text = |keys: [&str; 4]| keys.iter().find_map(|key| source[*key].as_str());
    let old = text(["oldText", "oldString", "old_string", "old_text"])?;
    let new = text(["newText", "newString", "new_string", "new_text"])?;
    let (added, removed) = line_diff::stats(old, new);
    Some((added as u64, removed as u64))
}

fn record_counts(source: &Value) -> Option<Counts> {
    let count = |a: &str, b: &str| {
        let value = if source[a].is_null() { b } else { a };
        source[value].as_u64()
    };
    if let (Some(added), Some(removed)) =
        (count("added", "additions"), count("removed", "deletions"))
    {
        return Some((added, removed));
    }
    let (added, removed) = (&source["linesAdded"], &source["linesRemoved"]);
    if !added.is_null() || !removed.is_null() {
        let read = |value: &Value| {
            if value.is_null() {
                Some(0)
            } else {
                value.as_u64()
            }
        };
        if let (Some(added), Some(removed)) = (read(added), read(removed)) {
            return Some((added, removed));
        }
    }
    source["linesCreated"].as_u64().map(|added| (added, 0))
}

/// Line counts from whatever an edit tool's input or output carries.
pub(super) fn diff_counts(source: &Value) -> Option<Counts> {
    if let Some(text) = source.as_str() {
        return patch_counts(text);
    }
    if !source.is_object() {
        return None;
    }
    let changes = || {
        let diffs: Vec<&str> = source["changes"]
            .as_array()?
            .iter()
            .filter_map(|change| change["diff"].as_str())
            .filter(|diff| !diff.is_empty())
            .collect();
        (!diffs.is_empty()).then(|| {
            diffs
                .iter()
                .filter_map(|diff| patch_counts(diff))
                .fold((0, 0), |total, counts| {
                    (total.0 + counts.0, total.1 + counts.1)
                })
        })
    };
    let patch = || {
        [
            "diffString",
            "diff_string",
            "unifiedDiff",
            "unified_diff",
            "diff",
            "patchText",
            "patch_text",
            "patch",
            "patchContent",
            "patch_content",
        ]
        .iter()
        .find_map(|key| source[*key].as_str().and_then(patch_counts))
    };
    let edits = || {
        let counted: Vec<Counts> = source["edits"]
            .as_array()?
            .iter()
            .filter_map(replacement_counts)
            .collect();
        (!counted.is_empty()).then(|| {
            counted.iter().fold((0, 0), |total, counts| {
                (total.0 + counts.0, total.1 + counts.1)
            })
        })
    };
    let created = || {
        path_field(source)?;
        let content = source["content"]
            .as_str()
            .or_else(|| source["fileText"].as_str())?;
        let added = line_diff::stats("", content).0 as u64;
        (added > 0).then_some((added, 0))
    };
    record_counts(&source["diffSummary"])
        .or_else(|| record_counts(&source["diff_summary"]))
        .or_else(changes)
        .or_else(patch)
        .or_else(|| replacement_counts(source))
        .or_else(edits)
        .or_else(created)
        .or_else(|| record_counts(source))
}

fn path_field(source: &Value) -> Option<&str> {
    field(
        source,
        &[
            "path",
            "file_path",
            "filePath",
            "filepath",
            "relative_path",
            "relativePath",
            "notebook_path",
            "notebookPath",
        ],
    )
}

fn likely_path(candidate: &str) -> bool {
    !candidate.is_empty()
        && !candidate.contains(char::is_whitespace)
        && !candidate.contains(['*', '?', '<', '>', '|'])
        && !candidate.ends_with(['/', '\\'])
        && (candidate.contains(['/', '\\']) || FILE_NAME.is_match(candidate))
}

/// A path named by a title, patch text or diff.
fn path_in_text(text: &str) -> Option<String> {
    let capture = |regex: &Regex| {
        regex
            .captures(text)
            .and_then(|found| found.iter().skip(1).flatten().next())
            .map(|found| found.as_str().trim_matches('"').trim().to_owned())
    };
    if let Some(path) = capture(&PATCH_FILE)
        .or_else(|| capture(&DIFF_NEW_PATH))
        .or_else(|| capture(&DIFF_OLD_PATH))
    {
        return Some(path);
    }
    if let Some(header) = DIFF_HEADER.captures(text)
        && let Some(path) = [3, 4, 1, 2].iter().find_map(|group| header.get(*group))
    {
        return Some(path.as_str().trim().to_owned());
    }
    let title = text.trim();
    let leading = std::iter::once(title)
        .chain(
            [": ", " => ", " -> "]
                .iter()
                .filter_map(|delimiter| title.split_once(delimiter).map(|(head, _)| head.trim())),
        )
        .find(|candidate| likely_path(candidate));
    if let Some(path) = leading {
        return Some(path.to_owned());
    }
    if let Some(path) = capture(&WRITE_TARGET) {
        return Some(path);
    }
    let mut lines = text.lines().map(str::trim).filter(|line| !line.is_empty());
    lines.find(|line| line.to_lowercase().contains("following files:"))?;
    lines.find_map(|line| {
        let mut chars = line.chars();
        let status = chars
            .next()
            .is_some_and(|c| c.is_ascii_uppercase() || c == '?');
        match chars.as_str() {
            "" if status => None,
            rest if status && rest.starts_with(char::is_whitespace) => Some(rest.trim().to_owned()),
            _ => Some(line.to_owned()),
        }
    })
}

fn patch_path(source: &Value) -> Option<String> {
    let mut paths: Vec<&str> = PATCH_FILE
        .captures_iter(source.as_str()?)
        .filter_map(|found| found.get(1))
        .map(|found| found.as_str().trim())
        .collect();
    paths.dedup();
    (paths.len() == 1).then(|| paths[0].to_owned())
}

fn source_path(source: &Value) -> Option<String> {
    if let Some(text) = source.as_str() {
        return path_in_text(text);
    }
    if !source.is_object() {
        return None;
    }
    let changed = || {
        source["changes"].as_array()?.iter().find_map(|change| {
            trimmed(&change["kind"]["move_path"])
                .or_else(|| path_field(change))
                .map(str::to_owned)
        })
    };
    path_field(source)
        .map(str::to_owned)
        .or_else(changed)
        .or_else(|| {
            [
                "patchText",
                "patch_text",
                "patch",
                "patchContent",
                "patch_content",
            ]
            .iter()
            .find_map(|key| patch_path(&source[*key]))
        })
        .or_else(|| {
            ["args", "input", "rawInput", "output", "result", "rawOutput"]
                .iter()
                .find_map(|key| source_path(&source[*key]))
        })
        .or_else(|| {
            ["title", "name"]
                .iter()
                .find_map(|key| source[*key].as_str().and_then(path_in_text))
        })
}

fn changed_path(source: &Value, call: &Call) -> Option<String> {
    let moved = call.kind.is_some_and(|k| k.eq_ignore_ascii_case("move"));
    let location = if moved {
        call.locations.last()
    } else {
        call.locations.first()
    };
    source_path(source)
        .or_else(|| location.and_then(|entry| entry["path"].as_str().map(str::to_owned)))
        .or_else(|| call.title.and_then(path_in_text))
}

fn change_type(value: &str) -> Option<&'static str> {
    match value.to_lowercase().as_str() {
        "create" | "add" => Some("create"),
        "delete" | "remove" => Some("delete"),
        "edit" | "update" | "modify" | "move" => Some("edit"),
        _ => None,
    }
}

/// Create, edit or delete, from what an input, output or diff says.
fn kind_in(source: &Value) -> Option<&'static str> {
    if let Some(text) = source.as_str() {
        return if ADDED_FILE.is_match(text) {
            Some("create")
        } else if DELETED_FILE.is_match(text) {
            Some("delete")
        } else {
            EDITED_FILE.is_match(text).then_some("edit")
        };
    }
    if !source.is_object() {
        return None;
    }
    let kinds: Vec<_> = source["changes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|change| {
            let record = if change["kind"].is_object() {
                &change["kind"]
            } else {
                change
            };
            field(record, &["type", "changeKind", "change_kind"]).and_then(change_type)
        })
        .collect();
    if let Some(first) = kinds.first() {
        // Mixed operations across files summarize as an edit.
        return Some(if kinds.iter().all(|kind| kind == first) {
            first
        } else {
            "edit"
        });
    }
    let nested = |keys: &[&str]| keys.iter().find_map(|key| kind_in(&source[*key]));
    if let Some(kind) = nested(&["diff", "patchText", "patch_text", "patch"])
        .or_else(|| field(source, &["changeKind", "change_kind", "type"]).and_then(change_type))
    {
        return Some(kind);
    }
    let text = |a: &str, b: &str| source[a].as_str().or_else(|| source[b].as_str());
    let old = text("oldText", "old_text");
    let new = text("newText", "new_text");
    if let (Some(old), Some(new)) = (old, new) {
        if old.trim().is_empty() && !new.is_empty() {
            return Some("create");
        }
        if new.trim().is_empty() && !old.is_empty() {
            return Some("delete");
        }
    }
    nested(&["args", "input"])
}

fn has_file_content(source: &Value) -> bool {
    source.is_object()
        && ((source["content"].is_string() && source_path(source).is_some())
            || has_file_content(&source["args"])
            || has_file_content(&source["input"]))
}

fn change_kind(call: &Call, sources: &[&Value]) -> &'static str {
    if let Some(found) = sources.iter().find_map(|source| kind_in(source)) {
        return found;
    }
    let kind = call.kind.unwrap_or("").to_lowercase();
    let title = call.title.unwrap_or("").to_lowercase();
    let says = |word: &str| {
        title
            .split(|c: char| !c.is_alphanumeric() && c != '_')
            .any(|part| part == word)
    };
    if kind == "delete" || says("delete") {
        "delete"
    } else if kind == "create"
        || says("create")
        || says("add")
        || ((kind == "write" || says("write"))
            && sources.iter().any(|source| has_file_content(source)))
    {
        "create"
    } else {
        "edit"
    }
}

fn summary(kind: &str, (added, removed): Counts) -> Value {
    json!({
        "added": if kind == "delete" { 0 } else { added },
        "removed": if kind == "create" { 0 } else { removed },
    })
}

fn diff_value(diffs: &[(&str, &str, &str)]) -> Value {
    diffs.first().map_or(
        Value::Null,
        |(path, old, new)| json!({ "path": path, "oldText": old, "newText": new }),
    )
}

fn content_counts(diffs: &[(&str, &str, &str)]) -> Option<Counts> {
    let total = diffs.iter().fold((0, 0), |total, (_, old, new)| {
        let (added, removed) = line_diff::stats(old, new);
        (total.0 + added as u64, total.1 + removed as u64)
    });
    (total != (0, 0)).then_some(total)
}

fn fits_snapshot(old: &str, new: &str) -> bool {
    old.encode_utf16().count() + new.encode_utf16().count() <= MAX_SNAPSHOT_UNITS
}

/// Whether a call's arguments are those of launching a sub-agent.
pub(super) fn is_sub_agent(input: &Value) -> bool {
    let named = |key: &str| trimmed(&input[key]).is_some();
    input["_toolName"] == "task"
        || named("agent_type")
        || named("subagent_type")
        || (named("prompt") && named("name") && named("description"))
}

/// What every notification of a call may carry.
fn common(call: &Call, status: &str) -> Map<String, Value> {
    let mut payload = Map::new();
    let mut put = |key: &str, value: Value| {
        payload.insert(key.to_owned(), value);
    };
    put("status", json!(status));
    if is_sub_agent(call.raw_input) {
        put("isSubAgent", json!(true));
    }
    if !call.images.is_empty() {
        put("images", json!(call.images));
    }
    if let Some(title) = call.title {
        put("title", json!(title));
    }
    if let Some(kind) = call.kind {
        put("kind", json!(kind));
    }
    if !call.locations.is_empty() {
        put("locations", json!(call.locations));
    }
    payload
}

/// The payload of a new item. `output` is the call's text and terminal output.
fn opening(
    item_type: &str,
    call: &Call,
    status: &str,
    output: Option<String>,
) -> Map<String, Value> {
    let mut payload = common(call, status);
    let mut put = |key: &str, value: Value| {
        payload.insert(key.to_owned(), value);
    };
    // A call with neither title nor kind stays unnamed, and so hidden, until a
    // later update names it.
    if let Some(name) = call.tool_name.or(call.title).or(call.kind) {
        put("name", json!(name));
    }
    if !call.raw_input.is_null() {
        put("args", call.raw_input.clone());
    }
    let hits = (item_type == "tool_call"
        && call.kind.is_some_and(|k| k.eq_ignore_ascii_case("search"))
        && output.is_none())
    .then(|| search_hits(call))
    .flatten();
    if let Some(result) = resource_result(call)
        .or_else(|| call.has_output().then(|| call.raw_output.clone()))
        .or_else(|| output.or(hits).map(Value::String))
    {
        put("result", result);
    }
    match item_type {
        "command_execution" => {
            let command = field(call.raw_input, &["command"])
                .or_else(|| command_title(call))
                .unwrap_or("");
            put("command", json!(command));
            if let Some(code) = call.exit_code {
                put("exitCode", json!(code));
            }
            if let Some(cwd) = field(call.raw_input, &["cwd"]) {
                put("cwd", json!(cwd));
            }
        }
        "file_change" => {
            let diffs = content_diffs(call);
            let text = joined_diff(&diffs);
            let path = changed_path(call.raw_input, call)
                .or_else(|| diffs.first().map(|(path, ..)| (*path).to_owned()));
            let text_value = text.clone().map_or(Value::Null, Value::String);
            let change = change_kind(call, &[call.raw_input, &diff_value(&diffs), &text_value]);
            let counts = content_counts(&diffs)
                .or_else(|| diff_counts(call.raw_input))
                .or_else(|| diff_counts(&text_value));
            put("path", json!(path.unwrap_or_default()));
            put("changeKind", json!(change));
            if let Some(counts) = counts {
                put("diffSummary", summary(change, counts));
            }
            if let Some((_, old, new)) = diffs.first()
                && fits_snapshot(old, new)
            {
                put("editOldText", json!(old));
                put("editNewText", json!(new));
            }
            if let Some(text) = text {
                put("result", json!(text));
            }
        }
        "web_search" => {
            if let Some(query) = field(call.raw_input, &["query"])
                .or(call.title)
                .or(call.kind)
            {
                put("query", json!(query));
            }
        }
        _ => {}
    }
    payload
}

/// The fields an update changes on the item `known`.
fn changes(
    item_type: &str,
    call: &Call,
    status: &str,
    output: Option<String>,
    known: &Map<String, Value>,
) -> Map<String, Value> {
    let mut payload = common(call, status);
    let mut put = |key: &str, value: Value| {
        payload.insert(key.to_owned(), value);
    };
    let kind = call
        .kind
        .or_else(|| known.get("kind").and_then(Value::as_str));
    let search = kind.is_some_and(|k| k.eq_ignore_ascii_case("search"));
    let named = known.get("name").and_then(Value::as_str).is_some();
    if let Some(name) = call
        .tool_name
        .or(call.title)
        .or(call.kind.filter(|_| !named))
    {
        put("name", json!(name));
    }
    if !call.raw_input.is_null() {
        put("args", call.raw_input.clone());
    }
    let file_change = item_type == "file_change";
    let diffs = if file_change {
        content_diffs(call)
    } else {
        Vec::new()
    };
    let text = joined_diff(&diffs);
    let hits = (item_type == "tool_call" && search && output.is_none() && !call.has_output())
        .then(|| search_hits(call))
        .flatten();
    let result = resource_result(call)
        .or_else(|| text.clone().map(Value::String))
        .or_else(|| call.has_output().then(|| call.raw_output.clone()))
        .or_else(|| output.or(hits).map(Value::String))
        .or_else(|| {
            (item_type == "tool_call" && search)
                .then(|| known.get("result").cloned())
                .flatten()
        });
    if let Some(result) = result {
        put("result", result);
    }
    match item_type {
        "command_execution" => {
            if let Some(code) = call.exit_code {
                put("exitCode", json!(code));
            }
            for key in ["command", "cwd"] {
                if let Some(value) = field(call.raw_input, &[key]) {
                    put(key, json!(value));
                }
            }
        }
        "file_change" => {
            if let Some(path) = changed_path(call.raw_output, call)
                .or_else(|| diffs.first().map(|(path, ..)| (*path).to_owned()))
            {
                put("path", json!(path));
            }
            let text_value = text.map_or(Value::Null, Value::String);
            let change = change_kind(
                call,
                &[
                    call.raw_output,
                    &diff_value(&diffs),
                    &text_value,
                    &Value::Object(known.clone()),
                ],
            );
            if let Some(counts) = content_counts(&diffs)
                .or_else(|| diff_counts(call.raw_output))
                .or_else(|| diff_counts(&text_value))
            {
                put("diffSummary", summary(change, counts));
            }
            put("changeKind", json!(change));
            if let Some((_, old, new)) = diffs.first() {
                if fits_snapshot(old, new) {
                    put("editOldText", json!(old));
                    put("editNewText", json!(new));
                } else if ["editOldText", "editNewText"]
                    .iter()
                    .any(|key| known.get(*key).is_some_and(Value::is_string))
                {
                    put("editOldText", Value::Null);
                    put("editNewText", Value::Null);
                }
            }
        }
        "web_search" => {
            if let Some(query) = field(call.raw_input, &["query"]).or(call.title) {
                put("query", json!(query));
            }
        }
        _ => {}
    }
    payload
}

/// A result that arrives after its call ended completes the same row.
fn update_ended_row(
    call: &Call,
    said: &str,
    output: Option<String>,
    mut row: EndedRow,
    tool_call_id: &str,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) {
    let has_result =
        !call.raw_output.is_null() || call.content.as_array().is_some_and(|list| !list.is_empty());
    let status = match said {
        "running" if !has_result && row.payload.get("status") == Some(&json!("error")) => "error",
        "running" => "success",
        said => said,
    };
    let mut delta = changes(row.item_type, call, status, output, &row.payload);
    row.payload.extend(delta.clone());
    if let Some(name) = row.payload.get("name") {
        delta.insert("name".to_owned(), name.clone());
    }
    sink.on_runtime_event(json!({
        "type": "item.updated",
        "threadId": mapper.thread_id,
        "itemId": row.item_id,
        "payload": delta,
    }));
    mapper.remember_ended(tool_call_id, row);
}

/// Map one `tool_call` or `tool_call_update` to its transcript item.
pub(super) fn map_tool_call(
    update: &Value,
    tool_call_id: &str,
    is_update: bool,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    terminals: &AcpTerminalRegistry,
) {
    // A call that ended takes a late result on its row, or nothing at all.
    let ended = if mapper.reports_ended_call(tool_call_id, is_update) {
        let Some(row) = mapper.acp_ended.take_row(tool_call_id) else {
            return;
        };
        Some(row)
    } else {
        mapper.acp_ended.forget(tool_call_id);
        None
    };
    let mut call = Call::read(update);
    let status = match update["status"].as_str() {
        Some("completed" | "success") => "success",
        Some("failed" | "error" | "cancelled") => "error",
        _ => "running",
    };
    let workspace = acp_paths::AcpWorkspace {
        root: &terminals.default_cwd,
        wsl: terminals.wsl.as_ref(),
        agent_dirs: &mapper.acp_agent_dirs,
    };
    call.images = images(
        &call,
        status,
        ended
            .as_ref()
            .map(|row| &row.payload)
            .or_else(|| mapper.acp_tools.get(tool_call_id).map(|(_, item)| item)),
        |source| acp_local_images::data_url(&workspace, source),
    );
    let terminal = call
        .content
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|entry| {
            (entry["type"] == "terminal")
                .then(|| trimmed(&entry["terminalId"]))
                .flatten()
        });
    if let Some(id) = terminal {
        mapper
            .acp_tool_terminals
            .insert(tool_call_id.to_owned(), id.to_owned());
    }
    // Some agents name the terminal only on the opening call.
    let output = acp_terminal_result(
        Some(call.content),
        mapper
            .acp_tool_terminals
            .get(tool_call_id)
            .map(String::as_str),
        |id| terminals.terminal_text(id),
    )
    .or_else(|| content_text(&call));

    if let Some(row) = ended {
        update_ended_row(&call, status, output, row, tool_call_id, mapper, sink);
        return;
    }

    let aside = update["_meta"][acp_meta_tools::ASIDE_META] == true
        && mapper.open_tools.contains_key(tool_call_id);
    if !aside {
        mapper.close_assistant(sink);
        mapper.close_reasoning(sink);
    }
    let done = status != "running";
    if done {
        mapper.close_child(tool_call_id, sink, status == "error");
    }
    let open = mapper.open_tools.get(tool_call_id).cloned();
    let is_new = open.is_none();
    let (item_id, item_type, mut item, mut delta) = if let Some((item_id, _)) = open {
        let (item_type, mut item) = mapper
            .acp_tools
            .remove(tool_call_id)
            .unwrap_or(("tool_call", Map::new()));
        let delta = changes(item_type, &call, status, output, &item);
        item.extend(delta.clone());
        (item_id, item_type, item, delta)
    } else {
        let item_type = item_type(&call);
        let item = opening(item_type, &call, status, output);
        let item_id = format!("tool-{}", Uuid::new_v4());
        sink.on_runtime_event(json!({
            "type": "item.started",
            "threadId": mapper.thread_id,
            "itemId": item_id,
            "itemType": item_type,
            "payload": item,
        }));
        (item_id, item_type, item.clone(), item)
    };
    if item.get("isSubAgent") == Some(&Value::Bool(true)) {
        for key in ["progress", "subAgentStatus"] {
            let said = &update["_meta"][acp_meta_tools::SUB_AGENT_META][key];
            if said.is_null() {
                continue;
            }
            // Progress arrives in parts.
            let value = match (item.get(key).and_then(Value::as_object), said.as_object()) {
                (Some(known), Some(news)) => {
                    let mut merged = known.clone();
                    merged.extend(news.clone());
                    Value::Object(merged)
                }
                _ => said.clone(),
            };
            item.insert(key.to_owned(), value.clone());
            delta.insert(key.to_owned(), value);
        }
    }
    let fallback = item
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("Tool")
        .to_owned();
    // A finished row is never left unnamed, which would hide it.
    if done && !item.contains_key("name") {
        item.insert("name".to_owned(), json!(fallback));
    }
    if let Some(name) = item.get("name") {
        delta.insert("name".to_owned(), name.clone());
    }
    let name = item
        .get("name")
        .and_then(Value::as_str)
        .map_or(fallback, str::to_owned);
    if done || !is_new {
        sink.on_runtime_event(json!({
            "type": if done { "item.completed" } else { "item.updated" },
            "threadId": mapper.thread_id,
            "itemId": item_id,
            "payload": delta,
        }));
    }
    let mut reported = lock_unpoisoned(&mapper.acp_call_args);
    match item.get("args") {
        Some(args) if !done => reported.insert(tool_call_id.to_owned(), args.clone()),
        _ => reported.remove(tool_call_id),
    };
    drop(reported);
    if done {
        mapper.open_tools.remove(tool_call_id);
        mapper.acp_tool_terminals.remove(tool_call_id);
        mapper.remember_ended(
            tool_call_id,
            EndedRow {
                item_id,
                item_type,
                payload: item,
            },
        );
    } else {
        mapper
            .open_tools
            .insert(tool_call_id.to_owned(), (item_id, name));
        mapper
            .acp_tools
            .insert(tool_call_id.to_owned(), (item_type, item));
    }
}
