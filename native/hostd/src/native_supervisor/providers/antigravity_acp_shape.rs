//! `agy` tool calls in the shape the shared mapping reads.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value, json};

use super::acp_meta_tools::{BACKGROUND_META, EXIT_CODE_META, TOOL_NAME_META};
use super::antigravity_background;
use super::antigravity_dock;
use super::antigravity_subagents::Spec;

/// On an `invoke_subagent` call: what it launches and the status `agy` gave.
pub(super) const LAUNCH_META: &str = "poracodeAgyLaunch";

/// Poracode's own MCP servers, which `agy` names `mcp_<server>_<tool>`.
const MCP_SERVERS: [&str; 5] = [
    "computer_use",
    "crossagents",
    "poracode",
    "browser",
    "chrome",
];

/// `agy`'s own phase tools, which must not look like a plan asking for approval.
const PHASE_TOOLS: [(&str, &str, &str, &str); 2] = [
    (
        "exit_plan_mode",
        "exitplanmode",
        "plan_handoff",
        "Plan handoff",
    ),
    (
        "enter_plan_mode",
        "enterplanmode",
        "plan_review",
        "Plan review",
    ),
];

static DRIVE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^(File\s+)?/([A-Za-z]:[\\/])").ok());

#[derive(Default)]
pub(super) struct ToolNames {
    /// The name given to each running call: later updates need it again.
    given: HashMap<String, String>,
    /// `invoke_subagent` calls: later updates may not say what they are.
    launches: HashSet<String>,
}

/// The title and arguments of a launch row. 1.5.2 and older report neither.
fn launch_arguments(specs: &[Spec]) -> Option<(String, Value)> {
    let roles: Vec<&str> = specs.iter().filter_map(Spec::title).collect();
    let first = specs.first()?;
    let title = if roles.is_empty() {
        "Subagent".to_owned()
    } else {
        roles.join(", ")
    };
    let arguments = first.arguments(&title);
    Some((title, arguments))
}

/// The browser sub-agent names its task instead of saying it is one.
fn browser_launch(input: &mut Value) {
    if !input["_toolName"].is_null() || !input["subagent_type"].is_null() {
        return;
    }
    let Some(task) = text(input, "Task").map(str::to_owned) else {
        return;
    };
    let Some(name) = text(input, "TaskName")
        .or_else(|| text(input, "RecordingName"))
        .map(str::to_owned)
    else {
        return;
    };
    input["_toolName"] = json!("task");
    input["subagent_type"] = json!("browser");
    input["name"] = json!(name);
    input["description"] = json!(name);
    input["prompt"] = json!(task);
}

/// `/E:/x`, a URI path, as the Windows path `E:/x`.
fn drive_path(text: &str) -> Option<String> {
    let fixed = DRIVE.as_ref()?.replace(text, "$1$2");
    (fixed != text).then(|| fixed.into_owned())
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn fix_paths(update: &mut Value) {
    for (list, diffs_only) in [("locations", false), ("content", true)] {
        let Some(entries) = update.get_mut(list).and_then(Value::as_array_mut) else {
            continue;
        };
        for entry in entries {
            if diffs_only && entry["type"] != "diff" {
                continue;
            }
            if let Some(path) = entry["path"].as_str().and_then(drive_path) {
                entry["path"] = json!(path);
            }
        }
    }
    let title = update["title"].as_str();
    if let Some(title) = title
        .filter(|title| title.starts_with("File"))
        .and_then(drive_path)
    {
        update["title"] = json!(title);
    }
}

/// `agy`'s argument names under the ones the transcript reads.
pub(super) fn mirror_arguments(input: &mut Value) {
    let Some(input) = input.as_object_mut() else {
        return;
    };
    for (from, to) in [
        ("Path", "path"),
        ("CommandLine", "command"),
        ("Content", "content"),
        ("Target", "oldString"),
        ("Replacement", "newString"),
        ("Query", "query"),
    ] {
        if input.contains_key(to) {
            continue;
        }
        let Some(value) = input.get(from).and_then(Value::as_str) else {
            continue;
        };
        let value = match to {
            "path" => drive_path(value).unwrap_or_else(|| value.to_owned()),
            _ => value.to_owned(),
        };
        input.insert(to.to_owned(), json!(value));
    }
    if input.contains_key("edits") {
        return;
    }
    let edits: Vec<Value> = input
        .get("Edits")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|edit| {
            let mut mirrored = serde_json::Map::new();
            for (from, to) in [("Target", "oldText"), ("Replacement", "newText")] {
                if let Some(value) = edit[from].as_str().or_else(|| edit[to].as_str()) {
                    mirrored.insert(to.to_owned(), json!(value));
                }
            }
            (!mirrored.is_empty()).then_some(Value::Object(mirrored))
        })
        .collect();
    if !edits.is_empty() {
        input.insert("edits".to_owned(), Value::Array(edits));
    }
}

fn own_mcp_name(name: &str) -> Option<String> {
    MCP_SERVERS.iter().find_map(|server| {
        let prefix = format!("mcp_{server}_");
        let head = name.get(..prefix.len())?;
        let tool = &name[prefix.len()..];
        (head.eq_ignore_ascii_case(&prefix) && !tool.is_empty())
            .then(|| format!("mcp__{server}__{tool}"))
    })
}

fn is_mcp_title(title: &str) -> Option<&str> {
    let head = title.get(..9)?;
    let rest = &title[9..];
    (head.eq_ignore_ascii_case("MCP Tool ") && !rest.trim().is_empty()).then(|| rest.trim())
}

impl ToolNames {
    pub(super) fn update(&mut self, update: &mut Value) {
        let opening = match update["sessionUpdate"].as_str() {
            Some("tool_call") => true,
            Some("tool_call_update") => false,
            _ => return,
        };
        fix_paths(update);
        mirror_arguments(&mut update["rawInput"]);
        if update["rawInput"].is_object() {
            browser_launch(&mut update["rawInput"]);
        }
        if self.launch(update, opening) {
            return;
        }

        let owned = |key: &str| text(update, key).map(str::to_owned);
        let name = owned("name");
        let lower = name.as_deref().map(str::to_ascii_lowercase);
        let kind = owned("kind").map(|kind| kind.to_ascii_lowercase());
        let title = owned("title");
        let summary = text(&update["rawInput"], "toolSummary").map(str::to_owned);
        let mcp = self.mcp_call(update, lower.as_deref(), title.as_deref(), opening);

        let phase = PHASE_TOOLS.iter().find(|(raw, pascal, ..)| {
            let titles = [
                (*raw).to_owned(),
                (*pascal).to_owned(),
                format!("run {raw}"),
                format!("run {raw}?"),
                format!("running {raw}"),
            ];
            lower
                .as_deref()
                .is_some_and(|lower| lower == *raw || lower == *pascal)
                || kind.as_deref() == Some(*raw)
                || title
                    .as_deref()
                    .is_some_and(|title| titles.contains(&title.to_ascii_lowercase()))
        });

        let mut given = None;
        if let Some((_, _, canonical, shown)) = phase {
            given = Some((*canonical).to_owned());
            update["title"] = json!(shown);
            update["kind"] = json!("other");
        } else if let Some((canonical, arguments)) = mcp {
            update["title"] = json!(summary.or(title).unwrap_or_else(|| canonical.clone()));
            update["kind"] = json!("other");
            match arguments {
                Some(arguments) => update["rawInput"] = arguments,
                None => {
                    if let Some(update) = update.as_object_mut() {
                        update.remove("rawInput");
                    }
                }
            }
            given = Some(canonical);
        } else if lower.as_deref() == Some("search_web") {
            update["kind"] = json!("search");
            if let Some(query) = text(&update["rawInput"], "query") {
                update["title"] = json!(format!("Web search: {query}"));
            } else if opening {
                update["title"] = json!("Web search");
            } else if title.as_deref().is_some_and(|title| {
                title.eq_ignore_ascii_case("search_web")
                    || title.eq_ignore_ascii_case("run search_web")
            }) && let Some(update) = update.as_object_mut()
            {
                update.remove("title");
            }
        } else if let Some((name, lower)) = name.as_deref().zip(lower.as_deref()) {
            let run_title = title
                .as_deref()
                .is_some_and(|title| title.to_ascii_lowercase() == format!("run {lower}"));
            if let Some(canonical) = own_mcp_name(name) {
                update["kind"] = json!("other");
                if let Some(summary) = summary {
                    update["title"] = json!(summary);
                } else if title
                    .as_deref()
                    .is_some_and(|title| title.to_ascii_lowercase().starts_with("run "))
                {
                    update["title"] = json!(canonical);
                }
                given = Some(canonical);
            } else if lower != "invoke_subagent"
                && matches!(kind.as_deref(), None | Some("other"))
                && run_title
            {
                // A title starting with "Run" reads as a shell command.
                update["title"] = json!(summary.unwrap_or_else(|| name.to_owned()));
                given = Some(name.to_owned());
            }
        }
        if given.is_none()
            && let Some(tool) = text(update, "title").and_then(is_mcp_title)
        {
            let safe: String = tool
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
                .collect();
            update["kind"] = json!("other");
            update["title"] = json!(format!("mcp__mcp__{safe}"));
        }

        let command = phase.is_none()
            && text(update, "kind") != Some("other")
            && (kind.as_deref() == Some("execute")
                || lower.as_deref() == Some("run_command")
                || (!opening && kind.is_none() && lower.is_none()));
        // A receipt ends the call on the wire while the work runs on.
        if (command || antigravity_dock::is_schedule(update))
            && antigravity_background::keeps_running(update)
        {
            update["status"] = json!("in_progress");
            update["_meta"][BACKGROUND_META] = json!(true);
        }
        if command {
            command_output(update);
        }
        self.remember(update, given);
    }

    /// Shows an `invoke_subagent` call as a sub-agent row. Returns whether it is
    /// one.
    fn launch(&mut self, update: &mut Value, opening: bool) -> bool {
        let Some(id) = update["toolCallId"].as_str().map(str::to_owned) else {
            return false;
        };
        let titled = text(update, "title").is_some_and(|title| {
            matches!(
                title,
                "invoke_subagent"
                    | "Run invoke_subagent"
                    | "Run invoke_subagent?"
                    | "Running invoke_subagent"
            )
        });
        let named =
            text(update, "name").is_some_and(|name| name.eq_ignore_ascii_case("invoke_subagent"));
        let other = matches!(text(update, "kind"), None | Some("other"));
        if !self.launches.contains(&id) && !(other && (named || titled)) {
            return false;
        }
        let first = self.launches.insert(id);
        let specs = Spec::list(&update["rawInput"]);
        let listed: Vec<Value> = specs.iter().map(Spec::to_value).collect();
        update["_meta"][LAUNCH_META] = json!({ "specs": listed, "status": update["status"] });
        if let Some((title, arguments)) = launch_arguments(&specs) {
            update["title"] = json!(title);
            update["rawInput"] = arguments;
        } else if first || opening {
            update["title"] = json!("Subagent");
            update["rawInput"] = json!({ "_toolName": "task", "subagent_type": "research" });
        } else if let Some(update) = update.as_object_mut() {
            update.remove("title");
            update.remove("rawInput");
        }
        // The launch closes at once with a receipt while the sub-agent works on,
        // so the row stays open for its calls until the turn ends.
        if update["status"] == "completed"
            && let Some(update) = update.as_object_mut()
        {
            update.insert("status".to_owned(), json!("in_progress"));
            update.remove("rawOutput");
            update.remove("content");
        }
        true
    }

    /// The canonical name and arguments of a call made through `agy`'s MCP
    /// wrapper. No arguments leaves those already reported in place.
    fn mcp_call(
        &self,
        update: &Value,
        lower: Option<&str>,
        title: Option<&str>,
        opening: bool,
    ) -> Option<(String, Option<Value>)> {
        let input = &update["rawInput"];
        let wrapped = lower == Some("call_mcp_tool")
            || text(input, "_toolName")
                .is_some_and(|name| name.eq_ignore_ascii_case("call_mcp_tool"))
            || title.and_then(is_mcp_title).is_some();
        if !wrapped {
            return None;
        }
        let field = |keys: [&str; 3]| keys.iter().find_map(|key| text(input, key));
        let server = field(["ServerName", "serverName", "server_name"])?;
        let tool = field(["ToolName", "toolName", "tool_name"])?;
        let arguments = input.get("Arguments").or_else(|| input.get("arguments"));
        let arguments = match arguments {
            Some(Value::Null) => Some(json!({})),
            Some(arguments) => Some(arguments.clone()),
            None => opening.then(|| json!({})),
        };
        Some((format!("mcp__{server}__{tool}"), arguments))
    }

    fn remember(&mut self, update: &mut Value, given: Option<String>) {
        let Some(id) = update["toolCallId"].as_str().map(str::to_owned) else {
            return;
        };
        let name = given.or_else(|| self.given.get(&id).cloned());
        if matches!(update["status"].as_str(), Some("completed" | "failed")) {
            self.given.remove(&id);
        } else if let Some(name) = &name {
            self.given.insert(id, name.clone());
        }
        if let Some(name) = name {
            update["_meta"][TOOL_NAME_META] = json!(name);
        }
    }
}

/// A command's `{ output, exit_code }` as its text and exit code.
fn command_output(update: &mut Value) {
    let raw = &update["rawOutput"];
    let code = ["exit_code", "exitCode"]
        .iter()
        .find_map(|key| raw[*key].as_i64());
    let output = raw["output"].as_str().map(str::to_owned);
    let plain = raw.as_object().is_some_and(|raw| {
        raw.keys()
            .all(|key| matches!(key.as_str(), "output" | "exit_code" | "exitCode"))
    });
    if let Some(output) = output {
        if plain {
            update["rawOutput"] = json!(output);
        } else if update["rawOutput"]["text"].is_null() {
            update["rawOutput"]["text"] = json!(output);
        }
    }
    if let Some(code) = code {
        update["_meta"][EXIT_CODE_META] = json!(code);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agy_calls_are_renamed_without_reading_as_shell_commands() {
        let mut names = ToolNames::default();
        let mut shape = |mut update: Value| {
            update["toolCallId"] = json!("c");
            names.update(&mut update);
            update
        };
        let handoff = shape(json!({"sessionUpdate":"tool_call","title":"Run exit_plan_mode"}));
        assert_eq!(handoff["title"], "Plan handoff");
        assert_eq!(handoff["_meta"][TOOL_NAME_META], "plan_handoff");
        let done = shape(json!({"sessionUpdate":"tool_call_update","status":"completed"}));
        assert_eq!(done["_meta"][TOOL_NAME_META], "plan_handoff");
        let search = shape(json!({"sessionUpdate":"tool_call","name":"search_web",
            "title":"Run search_web","rawInput":{"Query":"rust"}}));
        assert_eq!(search["title"], "Web search: rust");
        assert_eq!(search["kind"], "search");
        let other = shape(json!({"sessionUpdate":"tool_call","name":"list_dir",
            "title":"Run list_dir","kind":"other","status":"completed"}));
        assert_eq!(other["title"], "list_dir");
        let edit = shape(json!({"sessionUpdate":"tool_call","title":"File /E:/x.rs",
            "kind":"edit","status":"completed",
            "content":[{"type":"diff","path":"/E:/x.rs"}],
            "rawInput":{"Path":"/E:/x.rs","Edits":[{"Target":"a","Replacement":"b"}]}}));
        assert_eq!(edit["title"], "File E:/x.rs");
        assert_eq!(edit["content"][0]["path"], "E:/x.rs");
        assert_eq!(edit["rawInput"]["path"], "E:/x.rs");
        assert_eq!(
            edit["rawInput"]["edits"],
            json!([{"oldText":"a","newText":"b"}])
        );
    }
}
