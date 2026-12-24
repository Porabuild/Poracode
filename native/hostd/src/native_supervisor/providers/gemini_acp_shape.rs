//! Gemini CLI's ACP shape: its mode echoes, sub-agent, todo and plan-mode
//! calls in the form the shared mapping reads.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value, json};

use super::ProviderSessionConfig;
use crate::native_supervisor::wsl_launch::WslTarget;

const MODE_UPDATE_PREFIX: &str = "[MODE_UPDATE]";
const MAX_PLAN_BYTES: u64 = 512 * 1024;

fn pattern(source: &str) -> Regex {
    Regex::new(source).unwrap_or_else(|_| unreachable!("static pattern"))
}

static SUBAGENT_TITLE: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^Running subagent '([^']+)' with inputs:\s*\{([\s\S]*)\}\s*$"));
static DELEGATE_TITLE: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^Delegating to agent '([^']+)'\s*$"));
static EXIT_PLAN_TITLE: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^Requesting plan approval for:\s*(.+)$"));
static ENTER_PLAN_ID: LazyLock<Regex> = LazyLock::new(|| pattern(r"^enter_plan_mode-\d+-\d+$"));
static EXIT_PLAN_ID: LazyLock<Regex> = LazyLock::new(|| pattern(r"^exit_plan_mode-\d+-\d+$"));
static TODOS_ID: LazyLock<Regex> = LazyLock::new(|| pattern(r"^write_todos-\d+-\d+$"));
static INPUT_KEY: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?:^|,\s*)([a-zA-Z_][a-zA-Z0-9_]*):\s*"));
static LINUX_HOME: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^(/(?:home/[^/]+|Users/[^/]+|root))(?:/|$)"));

/// Where a plan file may be read from, to show it with its approval.
#[derive(Clone)]
pub(super) struct PlanFiles {
    project: PathBuf,
    roots: Vec<PathBuf>,
    wsl: Option<WslTarget>,
}

impl PlanFiles {
    pub(super) fn of(config: &ProviderSessionConfig) -> Self {
        let host = |path: &str| match &config.wsl {
            Some(wsl) => wsl.host_path(path).ok().map(PathBuf::from),
            None => Some(PathBuf::from(path)),
        };
        let user_home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let profile = config.env.get("GEMINI_CLI_HOME").cloned();
        let home = match &config.wsl {
            Some(wsl) => LINUX_HOME
                .captures(&wsl.cwd)
                .map(|found| found[1].to_owned()),
            None => std::env::var(user_home).ok(),
        };
        let agent_dirs = [profile, home]
            .into_iter()
            .flatten()
            .filter(|home| !home.is_empty())
            .filter_map(|home| host(&format!("{home}/.gemini")));
        let project = config.wsl.as_ref().map_or(&config.cwd, |wsl| &wsl.cwd);
        let project = host(project).unwrap_or_else(|| PathBuf::from(&config.cwd));
        Self {
            roots: std::iter::once(project.clone()).chain(agent_dirs).collect(),
            project,
            wsl: config.wsl.clone(),
        }
    }

    /// The plan's text, when the file is a small one inside the project or the
    /// agent's own directory.
    fn read(&self, path: &str) -> Option<String> {
        let named = match &self.wsl {
            Some(wsl) => PathBuf::from(wsl.host_path(path).ok()?),
            None => self.project.join(path),
        };
        let real = std::fs::canonicalize(named).ok()?;
        let inside =
            |root: &PathBuf| std::fs::canonicalize(root).is_ok_and(|root| real.starts_with(root));
        if !self.roots.iter().any(inside) {
            return None;
        }
        let file = std::fs::metadata(&real).ok()?;
        if !file.is_file() || file.len() > MAX_PLAN_BYTES {
            return None;
        }
        let text = std::fs::read_to_string(&real).ok()?;
        Some(text.trim().to_owned()).filter(|text| !text.is_empty())
    }

    /// The arguments of a plan approval, with the plan when it can be read.
    fn exit_input(&self, raw: &Value, path: Option<&str>) -> (Value, Option<String>) {
        let mut input = raw.as_object().cloned().unwrap_or_default();
        let plan = path.and_then(|path| self.read(path));
        if let Some(path) = path {
            input.insert("planFilePath".to_owned(), json!(path));
        }
        if let Some(plan) = &plan {
            input.insert("plan".to_owned(), json!(plan));
        }
        (Value::Object(input), plan)
    }
}

struct Subagent {
    kind: String,
    description: Option<String>,
    prompt: Option<String>,
}

/// The calls of one session that later updates refer back to by id alone.
pub(super) struct Shape {
    plans: PlanFiles,
    subagents: HashMap<String, Subagent>,
    exits: HashMap<String, String>,
    enters: HashSet<String>,
    todos: HashSet<String>,
}

/// `key: value, key: value`, where a value may itself hold commas.
fn subagent_inputs(body: &str) -> Map<String, Value> {
    let body = body.trim();
    let keys: Vec<_> = INPUT_KEY
        .captures_iter(body)
        .filter_map(|found| Some((found.get(1)?.as_str(), found.get(0)?)))
        .collect();
    let mut inputs = Map::new();
    if keys.is_empty() && !body.is_empty() {
        inputs.insert("prompt".to_owned(), json!(body));
    }
    for (index, (key, at)) in keys.iter().enumerate() {
        let end = keys
            .get(index + 1)
            .map_or(body.len(), |(_, next)| next.start());
        let value = body[at.end()..end].trim();
        if !value.is_empty() {
            inputs.insert((*key).to_owned(), json!(value));
        }
    }
    inputs
}

fn first_text(inputs: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    keys.iter()
        .filter_map(|key| inputs.get(*key)?.as_str())
        .map(str::trim)
        .find(|text| !text.is_empty())
        .map(str::to_owned)
}

impl Shape {
    pub(super) fn new(plans: PlanFiles) -> Self {
        Self {
            plans,
            subagents: HashMap::new(),
            exits: HashMap::new(),
            enters: HashSet::new(),
            todos: HashSet::new(),
        }
    }

    /// Rewrite one session update. `false` drops it.
    pub(super) fn update(&mut self, update: &mut Value) -> bool {
        let kind = update["sessionUpdate"].as_str().unwrap_or("");
        if kind == "agent_message_chunk" {
            return !update["content"]["text"]
                .as_str()
                .is_some_and(|text| text.trim_start().starts_with(MODE_UPDATE_PREFIX));
        }
        if !matches!(kind, "tool_call" | "tool_call_update") {
            return true;
        }
        let Some(id) = update["toolCallId"].as_str().map(str::to_owned) else {
            return true;
        };
        let title = update["title"].as_str().map(str::to_owned);
        let title = title.as_deref();
        let done = matches!(
            update["status"].as_str(),
            Some("completed" | "failed" | "cancelled" | "canceled")
        );
        if self.subagent(update, &id, title, done) {
            return true;
        }
        let has_todos = update["rawInput"]["todos"].is_array();
        if self.todos.contains(&id)
            || (has_todos
                && (TODOS_ID.is_match(&id) || matches!(title, Some("write_todos" | "WriteTodos"))))
        {
            if done {
                self.todos.remove(&id);
            } else {
                self.todos.insert(id);
            }
            update["title"] = json!("todo_write");
            return true;
        }
        let path = title
            .and_then(|title| EXIT_PLAN_TITLE.captures(title))
            .map(|found| found[1].trim().to_owned())
            .or_else(|| self.exits.get(&id).cloned());
        if path.is_some() || EXIT_PLAN_ID.is_match(&id) {
            let (input, _) = self.plans.exit_input(&update["rawInput"], path.as_deref());
            update["title"] = json!("ExitPlanMode");
            update["rawInput"] = input;
            if let Some(path) = path {
                if update["locations"].as_array().is_none_or(Vec::is_empty) {
                    update["locations"] = json!([{ "path": path }]);
                }
                if done {
                    self.exits.remove(&id);
                } else {
                    self.exits.insert(id, path);
                }
            }
            return true;
        }
        let entering = self.enters.contains(&id)
            || ENTER_PLAN_ID.is_match(&id)
            || (title == Some("Initiating Plan Mode") && update["kind"] == "other");
        if entering {
            if done {
                self.enters.remove(&id);
            } else {
                self.enters.insert(id);
            }
            if let Some(reason) =
                title.filter(|title| !matches!(*title, "Initiating Plan Mode" | "EnterPlanMode"))
            {
                update["rawInput"]["reason"] = json!(reason);
            }
            update["title"] = json!("EnterPlanMode");
        }
        true
    }

    fn subagent(&mut self, update: &mut Value, id: &str, title: Option<&str>, done: bool) -> bool {
        let launched = title.and_then(|title| SUBAGENT_TITLE.captures(title));
        let delegated = title.and_then(|title| DELEGATE_TITLE.captures(title));
        if launched.is_none() && delegated.is_none() && !self.subagents.contains_key(id) {
            return false;
        }
        let known = self.subagents.remove(id);
        let kind = launched
            .as_ref()
            .or(delegated.as_ref())
            .map(|found| found[1].trim().to_owned())
            .or_else(|| known.as_ref().map(|known| known.kind.clone()))
            .unwrap_or_else(|| "agent".to_owned());
        let parsed = match &launched {
            Some(found) => subagent_inputs(&found[2]),
            None => update["rawInput"].as_object().cloned().unwrap_or_default(),
        };
        let keys = [
            "description",
            "objective",
            "query",
            "task",
            "prompt",
            "request",
            "topic",
        ];
        let description = first_text(&parsed, &keys)
            .or_else(|| known.as_ref().and_then(|known| known.description.clone()));
        let keys = [
            "prompt",
            "objective",
            "query",
            "task",
            "request",
            "description",
        ];
        let prompt = first_text(&parsed, &keys)
            .or_else(|| description.clone())
            .or_else(|| known.and_then(|known| known.prompt));
        let mut input = update["rawInput"].as_object().cloned().unwrap_or_default();
        input.extend(parsed);
        input.insert("_toolName".to_owned(), json!("task"));
        input.insert("subagent_type".to_owned(), json!(kind));
        if let Some(description) = &description {
            input.insert("description".to_owned(), json!(description));
        }
        if let Some(prompt) = &prompt {
            input.insert("prompt".to_owned(), json!(prompt));
        }
        update["rawInput"] = Value::Object(input);
        update["title"] = json!(description.as_deref().unwrap_or(&kind));
        if !done {
            let subagent = Subagent {
                kind,
                description,
                prompt,
            };
            self.subagents.insert(id.to_owned(), subagent);
        }
        true
    }
}

/// Give a plan approval its plan and the name the approval card knows.
pub(super) fn plan_request(plans: &PlanFiles, request: &mut Value) {
    let call = &request["toolCall"];
    let titled = call["title"]
        .as_str()
        .and_then(|title| EXIT_PLAN_TITLE.captures(title.trim()))
        .map(|found| found[1].trim().to_owned());
    let by_id = call["toolCallId"]
        .as_str()
        .is_some_and(|id| EXIT_PLAN_ID.is_match(id));
    if titled.is_none() && !by_id {
        return;
    }
    let path = titled.or_else(|| {
        call["locations"]
            .as_array()?
            .iter()
            .filter_map(|location| location["path"].as_str())
            .find(|path| !path.trim().is_empty())
            .map(str::to_owned)
    });
    let (input, plan) = plans.exit_input(&call["rawInput"], path.as_deref());
    let review = match (&path, plan) {
        (Some(path), Some(plan)) => Some(format!("Plan saved to: {path}\n\n{plan}")),
        (Some(path), None) => Some(format!("Plan saved to: {path}")),
        (None, _) => None,
    };
    let call = &mut request["toolCall"];
    call["title"] = json!("ExitPlanMode");
    if let Some(path) = path {
        call["rawInput"] = input;
        call["locations"] = json!([{ "path": path }]);
    }
    if let Some(review) = review {
        let mut content = vec![json!({
            "type": "content",
            "content": { "type": "text", "text": review }
        })];
        content.extend(call["content"].as_array().cloned().unwrap_or_default());
        call["content"] = Value::Array(content);
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    fn session(project: &std::path::Path) -> ProviderSessionConfig {
        ProviderSessionConfig::new("gemini", "thread", project.to_string_lossy().as_ref())
    }

    #[test]
    fn mode_echoes_are_dropped_and_calls_are_named_for_the_shared_mapping() {
        let dir = tempfile::tempdir().expect("fixture");
        let mut shape = Shape::new(PlanFiles::of(&session(dir.path())));
        let chunk = |text: &str| json!({"sessionUpdate":"agent_message_chunk", "content":{"type":"text","text":text}});
        assert!(!shape.update(&mut chunk("[MODE_UPDATE] plan")));
        assert!(shape.update(&mut chunk("Plain reply")));

        let mut start = json!({"sessionUpdate":"tool_call", "toolCallId":"a",
            "title":"Running subagent 'scout' with inputs: { task: find it, then report, depth: 2 }"});
        shape.update(&mut start);
        assert_eq!(start["title"], "find it, then report");
        assert_eq!(start["rawInput"]["subagent_type"], "scout");
        assert_eq!(start["rawInput"]["depth"], "2");
        let mut end =
            json!({"sessionUpdate":"tool_call_update", "toolCallId":"a", "status":"completed"});
        shape.update(&mut end);
        assert_eq!(end["rawInput"]["subagent_type"], "scout");

        let mut todos = json!({"sessionUpdate":"tool_call", "toolCallId":"write_todos-1-2",
            "rawInput":{"todos":[]}});
        shape.update(&mut todos);
        assert_eq!(todos["title"], "todo_write");
        let mut enter = json!({"sessionUpdate":"tool_call", "toolCallId":"enter_plan_mode-1-2",
            "title":"Look before editing"});
        shape.update(&mut enter);
        assert_eq!(enter["title"], "EnterPlanMode");
        assert_eq!(enter["rawInput"]["reason"], "Look before editing");
    }

    #[test]
    fn a_plan_is_shown_only_from_inside_the_project() {
        let dir = tempfile::tempdir().expect("fixture");
        let outside = tempfile::tempdir().expect("outside");
        std::fs::write(dir.path().join("plan.md"), "Do the thing\n").expect("plan");
        let secret = outside.path().join("plan.md");
        std::fs::write(&secret, "not for the card").expect("outside file");
        let plans = PlanFiles::of(&session(dir.path()));
        let request = |path: &str| {
            json!({"toolCall":{"toolCallId":"x",
                "title":format!("Requesting plan approval for: {path}")}})
        };
        let mut inside = request("plan.md");
        plan_request(&plans, &mut inside);
        assert_eq!(inside["toolCall"]["title"], "ExitPlanMode");
        assert_eq!(inside["toolCall"]["rawInput"]["plan"], "Do the thing");
        let mut escaped = request(&secret.to_string_lossy());
        plan_request(&plans, &mut escaped);
        assert_eq!(escaped["toolCall"]["rawInput"]["plan"], Value::Null);
        assert!(!escaped.to_string().contains("not for the card"));
    }
}
