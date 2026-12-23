//! DeepSeek Harness reports a tool call as its bare tool name with `kind:
//! "other"`, and its goal only inside the goal tools' text results. This adds
//! the kind, title and file location the shared mapping reads, and shows the
//! goal.

use std::collections::HashSet;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde::Deserialize;

use super::*;

/// A title holding one of these would read as a file change, a command or a
/// web search.
static TRIGGER_WORDS: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(edit|write|create|delete|patch|move|rename|apply[_-]?patch|web[_ ]search|search(?:ing)? the web|internet search|search online)\b",
    )
    .ok()
});

/// Harness titles are bare tool identifiers. Anything else is its own words.
fn tool_name(value: &Value) -> Option<&str> {
    let name = value.as_str()?.trim();
    let identifier = name.starts_with(|c: char| c.is_ascii_lowercase())
        && name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-');
    identifier.then_some(name)
}

fn mcp_name(name: &str) -> bool {
    name.strip_prefix("mcp__")
        .is_some_and(|rest| rest.find("__").is_some_and(|at| at > 0))
        || name.contains("-mcp-server-")
}

fn string<'a>(args: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .filter_map(|key| args[*key].as_str())
        .map(str::trim)
        .find(|value| !value.is_empty())
}

#[derive(Default)]
struct Presentation {
    kind: Option<&'static str>,
    title: Option<String>,
    location: Option<Value>,
    input: Option<(&'static str, String)>,
}

fn titled(title: impl Into<String>) -> Presentation {
    Presentation {
        title: Some(title.into()),
        ..Presentation::default()
    }
}

fn kinded(kind: &'static str, title: impl Into<String>) -> Presentation {
    Presentation {
        kind: Some(kind),
        ..titled(title)
    }
}

fn on_file(kind: &'static str, verb: &str, path: Option<&str>, line: Option<i64>) -> Presentation {
    let Some(path) = path else {
        return kinded(kind, verb);
    };
    let mut location = json!({"path": path});
    if let Some(line) = line {
        location["line"] = json!(line);
    }
    Presentation {
        location: Some(location),
        ..kinded(kind, format!("{verb} {path}"))
    }
}

/// `prefix`, followed by the model's own words where they are safe in a title.
fn detailed(prefix: &str, detail: Option<&str>) -> Presentation {
    let triggers = |text: &str| {
        TRIGGER_WORDS
            .as_ref()
            .is_none_or(|words| words.is_match(text))
    };
    match detail.filter(|detail| !triggers(detail)) {
        Some(detail) => titled(format!("{prefix}: {detail}")),
        None => titled(prefix),
    }
}

fn with_value(prefix: &str, value: Option<&str>) -> Presentation {
    match value {
        Some(value) => titled(format!("{prefix} {value}")),
        None => titled(prefix),
    }
}

fn patch_title(patch: Option<&str>) -> &'static str {
    let has = |marks: &[&str]| {
        patch.is_some_and(|patch| {
            patch.lines().any(|line| {
                line.strip_prefix("***").is_some_and(|rest| {
                    marks.iter().any(|mark| rest.trim_start().starts_with(mark))
                })
            })
        })
    };
    let adds = has(&["Add File:"]);
    let deletes = has(&["Delete File:"]);
    let updates = has(&["Update File:", "Move File:"]);
    if adds && !deletes && !updates {
        "Create patch"
    } else if deletes && !adds && !updates {
        "Delete patch"
    } else {
        "Apply patch"
    }
}

fn presentation(name: &str, args: &Value) -> Option<Presentation> {
    let file = || string(args, &["file_path"]);
    let positive = |key: &str| args[key].as_i64().filter(|value| *value > 0);
    let found = match name {
        "bash" | "pwsh" => Presentation {
            kind: Some("execute"),
            input: string(args, &["workdir", "cwd"])
                .filter(|_| string(args, &["cwd"]).is_none())
                .map(|cwd| ("cwd", cwd.to_owned())),
            ..Presentation::default()
        },
        "run_code" => detailed("Code execution", string(args, &["description"])),
        "workflow" | "run_workflow" => detailed(
            "Workflow",
            string(&args["meta"], &["description", "name"])
                .or_else(|| string(args, &["description", "name"])),
        ),
        "read" => on_file("read", "Read", file(), positive("offset")),
        "read_image" => on_file("read", "Read image", file(), None),
        "edit" => on_file("edit", "Edit", file(), None),
        "write" => on_file("edit", "Write", file(), None),
        "apply_patch" => kinded("edit", patch_title(string(args, &["input"]))),
        "str_replace_editor" => {
            let path = string(args, &["path"]);
            match string(args, &["command"]) {
                Some("view") => on_file("read", "View", path, None),
                command => {
                    let line = args["insert_line"]
                        .as_i64()
                        .filter(|_| command == Some("insert"))
                        .map(|line| line.saturating_add(1).max(1));
                    let verb = if command == Some("create") {
                        "Create"
                    } else {
                        "Edit"
                    };
                    on_file("edit", verb, path, line)
                }
            }
        }
        "grep" | "glob" => {
            let verb = if name == "grep" { "Grep" } else { "Glob" };
            let title = with_value(verb, string(args, &["pattern"])).title?;
            kinded("search", title)
        }
        "web_search" => {
            let query = match args["queries"].as_array() {
                Some(queries) => {
                    let queries: Vec<&str> = queries
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|query| !query.trim().is_empty())
                        .collect();
                    (!queries.is_empty()).then(|| queries.join(", "))
                }
                None => string(args, &["query"]).map(str::to_owned),
            };
            Presentation {
                input: query.clone().map(|query| ("query", query)),
                ..kinded(
                    "search",
                    query.map_or_else(|| "Web search".to_owned(), |q| format!("Web search: {q}")),
                )
            }
        }
        "web_fetch" => kinded("fetch", with_value("Fetch", string(args, &["url"])).title?),
        "session_search" | "session_event_search" => {
            let fallback = if name == "session_search" {
                "Search prior sessions"
            } else {
                "Search session events"
            };
            kinded(
                "search",
                string(args, &["query"]).map_or_else(
                    || fallback.to_owned(),
                    |query| format!("{fallback}: {query}"),
                ),
            )
        }
        "session_trace" => titled(string(args, &["session_id"]).map_or_else(
            || "Trace current session".to_owned(),
            |id| format!("Trace session {id}"),
        )),
        "session_event_trace" => titled(positive("seq").map_or_else(
            || "Trace session event".to_owned(),
            |seq| format!("Trace event {seq}"),
        )),
        "session_event_read" => titled(positive("seq").map_or_else(
            || "Session event".to_owned(),
            |seq| format!("Session event {seq}"),
        )),
        "todo_write" => titled("Update todo list"),
        "skill" => with_value("Load skill", string(args, &["name"])),
        "subagent" => titled(string(args, &["description"]).map_or_else(
            || "Subagent".to_owned(),
            |description| format!("Subagent: {description}"),
        )),
        "list_agents" => titled("List agents"),
        "list_subagent_models" => titled("List subagent models"),
        "send_message" => with_value("Send message to", string(args, &["agent"])),
        "wait_agent" => titled("Wait for input"),
        "interrupt_agent" => with_value("Interrupt agent", string(args, &["agent"])),
        "team_task_create" => titled("New team task"),
        "team_task_list" => titled("List team tasks"),
        "team_task_get" => with_value("Get team task", string(args, &["task_id"])),
        "team_task_update" => with_value("Update team task", string(args, &["task_id"])),
        "get_goal" => titled("Current goal"),
        "create_goal" => titled("Set goal"),
        "update_goal" => titled("Update goal"),
        "job_output" => with_value("Background job output", string(args, &["job_id"])),
        "job_list" => titled("List background jobs"),
        "job_kill" => with_value("Kill background job", string(args, &["job_id"])),
        "schedule_create" => titled("Schedule new task"),
        "schedule_list" => titled("List scheduled tasks"),
        "schedule_view" => with_value("Scheduled task", string(args, &["id"])),
        "schedule_edit" => with_value("Update scheduled task", string(args, &["id"])),
        "terminal_open" => with_value("Open terminal", string(args, &["name", "type"])),
        "terminal_list" => titled("List terminals"),
        "terminal_read" => with_value("Terminal output", string(args, &["sessionId"])),
        "terminal_send" => with_value("Send to terminal", string(args, &["sessionId"])),
        "terminal_close" => with_value("Close terminal", string(args, &["sessionId"])),
        "terminal_signal" => with_value("Signal terminal", string(args, &["sessionId"])),
        "ask_user_question" => titled("Ask user"),
        "present" => titled("Present"),
        "working_directory" => string(args, &["cd"]).map_or_else(
            || titled("Working directory"),
            |cd| titled(format!("Change working directory to {cd}")),
        ),
        "load_workspace_dependencies" => titled("Load workspace dependencies"),
        "office_render" => string(args, &["input"]).map_or_else(
            || titled("Render document"),
            |input| titled(format!("Render {input}")),
        ),
        "office_convert" => titled(string(args, &["input"]).map_or_else(
            || "Convert document".to_owned(),
            |input| match string(args, &["format"]) {
                Some(format) => format!("Convert {input} to {format}"),
                None => format!("Convert {input}"),
            },
        )),
        "office_recalculate" => titled(string(args, &["input"]).map_or_else(
            || "Recalculate spreadsheet".to_owned(),
            |input| match string(args, &["format"]) {
                Some(format) => format!("Recalculate {input} as {format}"),
                None => format!("Recalculate {input}"),
            },
        )),
        "ralph" => titled("Ralph"),
        _ => return None,
    };
    Some(found)
}

/// Rewrite one session update of a call the harness left undescribed.
pub(super) fn describe(update: &mut Value) {
    if update["sessionUpdate"] != "tool_call"
        || !matches!(update["kind"].as_str(), None | Some("other"))
    {
        return;
    }
    let title = tool_name(&update["title"]);
    if title.is_some_and(mcp_name) {
        return;
    }
    let Some(name) = tool_name(&update["name"])
        .or(title)
        .filter(|name| !mcp_name(name))
        .map(str::to_owned)
    else {
        return;
    };
    let Some(found) = presentation(&name, &update["rawInput"]) else {
        return;
    };
    if update["name"].as_str().is_none_or(|n| n.trim().is_empty()) {
        update["name"] = json!(name);
    }
    if let Some(kind) = found.kind {
        update["kind"] = json!(kind);
    }
    if let Some(title) = found.title {
        update["title"] = json!(title);
    }
    if let Some(location) = found.location {
        update["locations"] = json!([location]);
    }
    if let Some((key, value)) = found.input
        && update["rawInput"].is_object()
    {
        update["rawInput"][key] = json!(value);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalResult {
    // `Option` alone would accept a result that has no goal field at all.
    #[serde(deserialize_with = "Option::deserialize")]
    goal: Option<Goal>,
    activation: Option<Activation>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Activation {
    Armed,
    Disarmed,
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Phase {
    Active,
    Paused,
    Blocked,
    Complete,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Goal {
    id: String,
    revision: u64,
    objective: String,
    phase: Phase,
    rounds_started: u64,
    max_goal_rounds: u64,
    blocked_reason: Option<BlockedReason>,
}

#[derive(Deserialize)]
struct BlockedReason {
    code: String,
    message: String,
}

impl Goal {
    fn valid(&self) -> bool {
        !self.id.is_empty()
            && self.revision > 0
            && !self.objective.trim().is_empty()
            && self.max_goal_rounds > 0
    }
}

/// The goal card, read from the results of the harness's goal tools.
#[derive(Default)]
pub(super) struct Goals {
    calls: HashSet<String>,
    item: Option<String>,
    last: Option<String>,
    revision: u64,
    seconds: f64,
    updated_at: f64,
    active: bool,
}

impl Goals {
    fn observe(&mut self, update: &SessionUpdate, thread: &str, sink: &dyn ProviderEventSink) {
        let payload = &update.payload;
        let id = match &update.kind {
            SessionUpdateKind::ToolCall { tool_call_id } => {
                let name = ["name", "title"]
                    .iter()
                    .find_map(|key| payload[*key].as_str().map(str::trim))
                    .unwrap_or_default();
                if matches!(name, "create_goal" | "get_goal" | "update_goal") {
                    self.calls.insert(tool_call_id.clone());
                }
                tool_call_id
            }
            SessionUpdateKind::ToolCallUpdate { tool_call_id } => tool_call_id,
            _ => return,
        };
        let status = payload["status"].as_str();
        if !matches!(status, Some("completed" | "failed"))
            || !self.calls.remove(id)
            || status != Some("completed")
        {
            return;
        }
        let Some(content) = payload["content"].as_array() else {
            return;
        };
        for text in content
            .iter()
            .filter(|block| block["type"] == "content" && block["content"]["type"] == "text")
            .filter_map(|block| block["content"]["text"].as_str())
        {
            let Ok(result) = serde_json::from_str::<GoalResult>(text) else {
                continue;
            };
            if result.goal.as_ref().is_some_and(|goal| !goal.valid()) {
                continue;
            }
            self.show(result, text, thread, sink);
            return;
        }
    }

    fn show(&mut self, result: GoalResult, text: &str, thread: &str, sink: &dyn ProviderEventSink) {
        if self.last.as_deref() == Some(text) {
            return;
        }
        let item = match &result.goal {
            Some(goal) => format!("deepseek-goal-{thread}-{}", goal.id),
            None => self
                .item
                .clone()
                .unwrap_or_else(|| format!("deepseek-goal-clear-{}", Uuid::new_v4())),
        };
        let starts = self.item.as_deref() != Some(item.as_str());
        if result
            .goal
            .as_ref()
            .is_some_and(|goal| !starts && goal.revision < self.revision)
        {
            return;
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0.0, |elapsed| elapsed.as_secs_f64());
        // Results carry no duration: count the active time seen here.
        let seconds = if starts {
            0.0
        } else if self.active {
            self.seconds + (now - self.updated_at).max(0.0)
        } else {
            self.seconds
        };
        let payload = match &result.goal {
            Some(goal) => {
                let status = match (goal.phase, &result.activation) {
                    (Phase::Blocked, _) => match &goal.blocked_reason {
                        Some(reason) if reason.code == "round-limit" => "budget_limited",
                        _ => "paused",
                    },
                    (Phase::Active, Some(Activation::Disarmed)) => "paused",
                    (Phase::Active, _) => "active",
                    (Phase::Paused, _) => "paused",
                    (Phase::Complete, _) => "complete",
                };
                self.revision = goal.revision;
                self.seconds = seconds;
                self.updated_at = now;
                self.active = status == "active";
                self.item = Some(item.clone());
                json!({
                    "action": if starts { "set" } else { "updated" },
                    "objective": goal.objective.trim(),
                    "status": status,
                    "iterations": goal.rounds_started,
                    "timeUsedSeconds": seconds,
                    "updatedAt": now,
                    "lastReason": goal.blocked_reason.as_ref().map_or("", |r| r.message.as_str()),
                    // ACP has no goal command of its own.
                    "availableActions": [],
                })
            }
            None => {
                self.item = None;
                self.revision = 0;
                json!({"action": "cleared", "availableActions": []})
            }
        };
        self.last = Some(text.to_owned());
        if starts {
            sink.on_runtime_event(
                json!({"type":"item.started","threadId":thread,"itemId":item,
                "itemType":"goal","payload":payload}),
            );
            // A resumed goal may already have this item; the completion carries
            // the state that replaces it.
            sink.on_runtime_event(
                json!({"type":"item.completed","threadId":thread,"itemId":item,
                "payload":payload}),
            );
        } else {
            sink.on_runtime_event(
                json!({"type":"item.updated","threadId":thread,"itemId":item,
                "payload":payload}),
            );
            sink.on_runtime_event(json!({"type":"item.completed","threadId":thread,"itemId":item}));
        }
    }
}

impl acp_profiles::UpdateReader for Goals {
    fn read(
        &mut self,
        update: &SessionUpdate,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) -> bool {
        self.observe(update, &mapper.thread_id, sink);
        false
    }

    fn turn_ended(&mut self, _mapper: &mut CanonicalTurnMapper, _sink: &dyn ProviderEventSink) {
        self.calls.clear();
    }
}

#[cfg(test)]
#[path = "deepseek_acp_shape/tests.rs"]
mod tests;
