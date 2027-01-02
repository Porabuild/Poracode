//! The approval card for an ACP permission request.
//!
//! The user decides from this card, so it shows what the agent will run: the
//! request's own arguments, else what was reported for the same call, else the
//! command its text names. With none of those the agent's text is shown.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Map;

use super::*;

/// Arguments of the calls still running, by tool call id.
pub(super) type ReportedArgs = Arc<Mutex<HashMap<String, Value>>>;

fn pattern(source: &str) -> Regex {
    Regex::new(source).unwrap_or_else(|_| unreachable!("static pattern"))
}

static COMMAND_TITLE: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(run|exec|shell)\b"));
static PATCH_TITLE: LazyLock<Regex> = LazyLock::new(|| pattern(r"\b(edit|patch)\b"));
static APPLY_PATCH: LazyLock<Regex> = LazyLock::new(|| pattern(r"^apply[_-]?patch$"));
static WRITE_TITLE: LazyLock<Regex> = LazyLock::new(|| pattern(r"\bwrite\b"));
static COMMAND_TEXT: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?is)^requesting approval to\s+(?:run|running):\s*(.+)$"));
static TRAILING_REQUEST: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?i)\n+requesting approval to [^\n]*$"));
static SAVED_PLAN: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?s)^Plan saved to:\s*(\S[^\n]*?)\s*\r?\n\r?\n(.*)$"));

/// Command values that only label a call.
const PLACEHOLDER_COMMANDS: [&str; 7] = [
    "running command",
    "shell",
    "execute",
    "exec",
    "run",
    "run command",
    "shell exec",
];

fn trimmed(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

/// The request's arguments, completed by what the same call already reported.
fn arguments(request: &Value, reported: Option<&Value>) -> Value {
    let Some(reported) = reported.filter(|value| value.is_object()) else {
        return request.clone();
    };
    if request.is_null() {
        return reported.clone();
    }
    let Some(mut merged) = request.as_object().cloned() else {
        return request.clone();
    };
    for key in ["command", "cwd", "path", "file_path"] {
        let missing = merged.get(key).is_none_or(|value| {
            value.is_null() || value.as_str().is_some_and(|text| text.trim().is_empty())
        });
        let placeholder = key == "command"
            && trimmed(&reported[key])
                .is_some_and(|text| PLACEHOLDER_COMMANDS.contains(&&*text.to_lowercase()));
        if missing && !placeholder && !reported[key].is_null() {
            merged.insert(key.to_owned(), reported[key].clone());
        }
    }
    Value::Object(merged)
}

/// The command line the arguments name, with any separate argument list.
fn command_line(input: &Value) -> Option<String> {
    let words = |value: &Value| -> Option<Vec<String>> {
        value
            .as_array()?
            .iter()
            .map(|word| word.as_str().map(str::to_owned))
            .collect()
    };
    let mut line = match trimmed(&input["command"]) {
        Some(command) => command.to_owned(),
        None => words(&input["command"])?.join(" "),
    };
    for word in words(&input["args"]).into_iter().flatten() {
        line.push(' ');
        line.push_str(&word);
    }
    (!line.is_empty()).then_some(line)
}

fn content_text(content: &Value) -> Option<String> {
    let parts: Vec<&str> = content
        .as_array()?
        .iter()
        .filter(|entry| entry["type"] == "content")
        .filter_map(|entry| entry["content"]["text"].as_str())
        .filter(|text| !text.is_empty())
        .collect();
    let joined = parts.join("\n").trim().to_owned();
    (!joined.is_empty()).then_some(joined)
}

fn request_type(kind: Option<&str>, title: Option<&str>) -> &'static str {
    let kind = kind.unwrap_or("").to_lowercase();
    let title = title.unwrap_or("").to_lowercase();
    if kind == "execute" || kind == "shell" || COMMAND_TITLE.is_match(&title) {
        "command_execution_approval"
    } else if kind == "edit"
        || APPLY_PATCH.is_match(&kind)
        || PATCH_TITLE.is_match(&title)
        || APPLY_PATCH.is_match(&title)
    {
        "apply_patch_approval"
    } else if kind == "write" || WRITE_TITLE.is_match(&title) {
        "file_change_approval"
    } else {
        "tool_call_approval"
    }
}

/// A title is kept only where it cannot describe a different command.
fn command_summary(title: Option<&str>, command: &str) -> String {
    match title {
        Some(title) => match title.split_once(':') {
            Some((label, rest)) if rest.trim() == command && !label.trim().is_empty() => {
                label.trim().to_owned()
            }
            _ if title == command || !title.contains(char::is_whitespace) => title.to_owned(),
            _ => "Run command".to_owned(),
        },
        None => "Run command".to_owned(),
    }
}

fn plan_review(call: &Value, input: &Value) -> Value {
    let mut review = Map::new();
    let text = content_text(&call["content"]);
    let body = text
        .as_deref()
        .map(|text| TRAILING_REQUEST.replace(text, "").trim().to_owned());
    let body = body.filter(|body| {
        !body.is_empty() && !body.to_lowercase().starts_with("requesting approval to ")
    });
    let saved = body.as_deref().and_then(|body| SAVED_PLAN.captures(body));
    let mut path = trimmed(&input["planFilePath"]).map(str::to_owned);
    let mut plan = trimmed(&input["plan"]).map(str::to_owned);
    match saved {
        Some(saved) => {
            path = path.or_else(|| Some(saved[1].to_owned()));
            plan = plan.or_else(|| Some(saved[2].trim().to_owned()));
        }
        None => plan = plan.or(body),
    }
    if let Some(plan) = plan.filter(|plan| !plan.is_empty()) {
        review.insert("plan".to_owned(), json!(plan));
    }
    if let Some(path) = path {
        review.insert("planFilePath".to_owned(), json!(path));
    }
    Value::Object(review)
}

/// The request type and `request.opened` payload for a permission request.
pub(super) fn approval(params: &Value, reported: Option<&Value>) -> (&'static str, Value) {
    let call = &params["toolCall"];
    let title = trimmed(&call["title"]);
    let kind = trimmed(&call["kind"]);
    let input = arguments(&call["rawInput"], reported);
    let options: Vec<Value> = params["options"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|option| {
            let id = option["optionId"].as_str()?;
            let label = option["name"].as_str().unwrap_or(id);
            Some(json!({ "optionId": id, "label": label }))
        })
        .collect();

    let exits_plan = [title, kind].iter().flatten().any(|name| {
        matches!(
            name.to_lowercase().as_str(),
            "exitplanmode" | "exit_plan_mode"
        )
    });
    if exits_plan {
        let payload = json!({
            "summary": "Proposed plan",
            "details": {
                "toolName": title.unwrap_or("ExitPlanMode"),
                "input": plan_review(call, &input),
            },
            "options": options,
        });
        return ("tool_call_approval", payload);
    }

    let text = content_text(&call["content"]);
    let command = command_line(&input).or_else(|| {
        let found = COMMAND_TEXT.captures(text.as_deref()?)?;
        Some(found[1].trim().to_owned()).filter(|command| !command.is_empty())
    });
    let request_type = if command.is_some() {
        "command_execution_approval"
    } else {
        request_type(kind, title)
    };
    let mut summary = title.or(kind).unwrap_or("Approval requested").to_owned();
    let mut details = match (&command, request_type) {
        (Some(command), _) => {
            summary = command_summary(title, command);
            let mut shown = json!({ "command": command });
            if let Some(cwd) = trimmed(&input["cwd"]) {
                shown["cwd"] = json!(cwd);
            }
            json!({
                "toolName": kind.or(title).unwrap_or("execute"),
                "displayName": "command",
                "input": shown,
            })
        }
        (None, "tool_call_approval") => {
            let name = trimmed(&input["tool_name"])
                .or(title)
                .or(kind)
                .unwrap_or("tool");
            let mut details = json!({
                "toolName": name,
                "input": input.get("tool_input").unwrap_or(&input),
            });
            if let Some(title) = title.filter(|title| *title != name) {
                details["displayName"] = json!(title);
            }
            details
        }
        (None, _) if !input.is_null() => input.clone(),
        (None, _) => {
            let path = call["locations"][0]["path"].as_str().or_else(|| {
                call["content"]
                    .as_array()?
                    .iter()
                    .find(|entry| entry["type"] == "diff")?["path"]
                    .as_str()
            });
            path.map_or(Value::Null, |path| json!({ "path": path }))
        }
    };
    if let Some(reason) = trimmed(&params["_meta"]["decisionReason"])
        .or_else(|| trimmed(&call["_meta"]["decisionReason"]))
        && let Some(object) = details.as_object_mut()
    {
        object
            .entry("decisionReason".to_owned())
            .or_insert_with(|| json!(reason));
    }
    // Nothing on the card says what will run: fall back to the agent's words.
    let unexplained =
        command.is_none() && (input.is_null() || request_type == "command_execution_approval");
    if unexplained && let Some(text) = text {
        summary = format!("{summary}\n{text}");
    }
    let mut payload = json!({ "summary": summary, "options": options });
    if !details.is_null() {
        payload["details"] = details;
    }
    (request_type, payload)
}
