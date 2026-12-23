//! Factory Droid's sub-agents. ACP reports only the launch and the end of a
//! `Task` call: the child's steps are in its own session transcript, found
//! through Droid's registry of task invocations. A background task also ends
//! only there.

use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use poracode_supervisor::acp_client::SessionUpdate;
use serde_json::{Value, json};

use super::acp_meta_tools::{
    ASIDE_META, BACKGROUND_META, FINISH_CALL_META, FOLLOWED_META, PARENT_CALL_META, SUB_AGENT_META,
};
use super::acp_profiles::UpdateReader;
use super::canonical_mapper::CanonicalTurnMapper;
use super::session_follow::{self, Follower, Outbox, Tail, Watch};
use super::{ProviderEventSink, ProviderSessionConfig};
use crate::native_supervisor::wsl_launch::WslTarget;

const EVERY: Duration = Duration::from_millis(250);
const MAX_TASKS: usize = 64;
const MAX_CHILDREN: usize = 32;
const MAX_REGISTRY_BYTES: u64 = 2 * 1024 * 1024;
/// How much of one transcript a pass reads, and how much of it is followed.
const READ_BYTES: u64 = 1024 * 1024;
const MAX_TRANSCRIPT_BYTES: u64 = 16 * 1024 * 1024;

/// Follows the `Task` calls of one session.
pub(super) struct Reader {
    follower: Follower<Tasks>,
    /// The session's own `Task` calls that may still be running.
    calls: HashSet<String>,
}

impl Reader {
    pub(super) fn new(config: &ProviderSessionConfig, outbox: Arc<Outbox>) -> Self {
        let tasks = Tasks::new(config.wsl.clone(), config.env.clone());
        Self {
            follower: Follower::new(tasks, outbox, EVERY),
            calls: HashSet::new(),
        }
    }
}

impl UpdateReader for Reader {
    fn before(&mut self, update: &SessionUpdate) -> Vec<Value> {
        let payload = &update.payload;
        let Some(call) = payload["toolCallId"].as_str() else {
            return Vec::new();
        };
        if !self.calls.contains(call)
            || !matches!(payload["status"].as_str(), Some("completed" | "failed"))
            || keeps_running(payload).is_some()
        {
            return Vec::new();
        }
        self.calls.remove(call);
        // The child's last steps go in before its row ends.
        self.follower.flush(|tasks| tasks.end(call))
    }

    fn read(
        &mut self,
        update: &SessionUpdate,
        mapper: &mut CanonicalTurnMapper,
        _sink: &dyn ProviderEventSink,
    ) -> bool {
        let payload = &update.payload;
        // A child's own steps were already read for what they launch.
        let Some(call) = payload["toolCallId"]
            .as_str()
            .filter(|_| payload["_meta"][FOLLOWED_META] != true)
        else {
            return false;
        };
        if payload["sessionUpdate"] == "tool_call" {
            if is_task(payload) && session_follow::is_file_name(&update.session_id) {
                let task = Task::new(&update.session_id, &update.session_id, call, None);
                if self.follower.change(|tasks| tasks.add(task)) {
                    self.calls.insert(call.to_owned());
                }
            }
            return false;
        }
        if !self.calls.contains(call) {
            return false;
        }
        let Some(child) = keeps_running(payload) else {
            return false;
        };
        // Only the launch ended. Droid's words for it are no result.
        mapper.acp_background.insert(call.to_owned());
        self.follower.change(|tasks| tasks.detach(call, child));
        true
    }

    fn turn_ended(&mut self, mapper: &mut CanonicalTurnMapper, _sink: &dyn ProviderEventSink) {
        if self.calls.is_empty() {
            return;
        }
        // A foreground task ends with its turn, even one cut short.
        let background = self.follower.change(Tasks::turn_ended);
        self.calls.retain(|call| background.contains(call));
        mapper.acp_background.extend(background);
    }
}

/// Whether an update says a `Task` call goes on after its launch, and the child
/// session it then names.
fn keeps_running(update: &Value) -> Option<Option<String>> {
    let text = result_text(update)?;
    if text.trim() == "Running in background" {
        return Some(None);
    }
    if update["status"] != "completed" {
        return None;
    }
    launched_session(&text).map(Some)
}

/// The child session a background launch receipt names.
fn launched_session(text: &str) -> Option<String> {
    text.starts_with("Task launched in background.")
        .then(|| {
            text.lines()
                .find_map(|line| line.strip_prefix("session_id:"))
        })
        .flatten()
        .map(|id| id.trim().to_owned())
        .filter(|id| session_follow::is_file_name(id))
}

fn result_text(update: &Value) -> Option<String> {
    let output = &update["rawOutput"];
    output
        .as_str()
        .or_else(|| output["text"].as_str())
        .map(str::to_owned)
        .or_else(|| {
            let text: Vec<&str> = update["content"]
                .as_array()?
                .iter()
                .filter_map(|entry| entry["content"]["text"].as_str())
                .collect();
            (!text.is_empty()).then(|| text.join("\n"))
        })
}

fn is_task(update: &Value) -> bool {
    ["title", "name"].iter().any(|key| {
        update[*key]
            .as_str()
            .is_some_and(|name| name.eq_ignore_ascii_case("task"))
    }) || update["rawInput"]["subagent_type"]
        .as_str()
        .is_some_and(|kind| !kind.is_empty())
}

struct Task {
    /// The session the updates are shown in.
    shown_in: String,
    /// The session that made the call, which the registry names as parent.
    session: String,
    call: String,
    /// The task whose child made the call.
    owner: Option<String>,
    background: bool,
    /// The child a background launch receipt named.
    child: Option<String>,
    last_tool: Option<String>,
}

impl Task {
    fn new(shown_in: &str, session: &str, call: &str, owner: Option<&str>) -> Self {
        Self {
            shown_in: shown_in.to_owned(),
            session: session.to_owned(),
            call: call.to_owned(),
            owner: owner.map(str::to_owned),
            background: false,
            child: None,
            last_tool: None,
        }
    }

    fn update(&self, update: Value) -> Value {
        json!({ "sessionId": self.shown_in, "update": update })
    }

    /// News of the task's own row, which is dropped once the row is gone.
    fn row(&self, mut fields: Value) -> Value {
        fields["toolCallId"] = json!(self.call);
        self.update(json!({
            "sessionUpdate": "session_info_update",
            "_meta": { FINISH_CALL_META: fields },
        }))
    }
}

/// One entry of Droid's `task-invocations.json`.
struct Invocation {
    parent: String,
    call: String,
    child: String,
    status: Option<String>,
    background: bool,
}

impl Invocation {
    fn read(value: &Value) -> Option<Self> {
        let text = |key: &str| {
            value[key]
                .as_str()
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        };
        Some(Self {
            parent: text("parentSessionId")?,
            call: text("parentToolUseId")?,
            child: text("childSessionId").filter(|id| session_follow::is_file_name(id))?,
            status: text("status"),
            background: value["runInBackground"] == true,
        })
    }

    fn of(&self, task: &Task) -> bool {
        self.parent == task.session && self.call == task.call
    }

    fn ended(&self) -> Option<&str> {
        self.status
            .as_deref()
            .filter(|status| matches!(*status, "completed" | "failed" | "cancelled"))
    }
}

struct Child {
    session: String,
    /// The call whose row shows this child's steps.
    owner: String,
    path: Option<PathBuf>,
    tail: Tail,
}

struct Tasks {
    wsl: Option<WslTarget>,
    env: BTreeMap<String, String>,
    home: Option<PathBuf>,
    tasks: Vec<Task>,
    children: Vec<Child>,
}

impl Tasks {
    fn new(wsl: Option<WslTarget>, env: BTreeMap<String, String>) -> Self {
        Self {
            wsl,
            env,
            home: None,
            tasks: Vec::new(),
            children: Vec::new(),
        }
    }

    fn add(&mut self, task: Task) -> bool {
        if self.tasks.len() >= MAX_TASKS || self.tasks.iter().any(|t| t.call == task.call) {
            return false;
        }
        self.tasks.push(task);
        true
    }

    fn detach(&mut self, call: &str, child: Option<String>) {
        if let Some(task) = self.tasks.iter_mut().find(|task| task.call == call) {
            task.background = true;
            task.child = child.or_else(|| task.child.take());
        }
    }

    fn home(&mut self) -> Option<PathBuf> {
        if self.home.is_none() {
            let home = session_follow::agent_home(self.wsl.as_ref(), &self.env)?;
            self.home = Some(home.join(".factory"));
        }
        self.home.clone()
    }

    fn registry(&mut self) -> Vec<Invocation> {
        let Some(home) = self.home() else {
            return Vec::new();
        };
        let text = [
            &["state", "task-invocations.json"][..],
            &["task-invocations.json"],
        ]
        .iter()
        .find_map(|names| {
            let path = session_follow::inside(&home, names)?;
            session_follow::read_whole(&path, MAX_REGISTRY_BYTES)
        });
        let parsed: Value = text
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        parsed["invocations"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Invocation::read)
            .collect()
    }

    /// Notes which tasks the registry knows, and their children.
    fn discover(&mut self, registry: &[Invocation], made: &mut Vec<Value>) {
        for invocation in registry {
            let Some(task) = self.tasks.iter_mut().find(|task| invocation.of(task)) else {
                continue;
            };
            if invocation.background && !task.background {
                task.background = true;
                made.push(task.row(json!({
                    "status": "in_progress",
                    "_meta": { BACKGROUND_META: true, ASIDE_META: true },
                })));
            }
            let known = self
                .children
                .iter()
                .any(|child| child.session == invocation.child);
            if !known && self.children.len() < MAX_CHILDREN {
                self.children.push(Child {
                    session: invocation.child.clone(),
                    owner: invocation.call.clone(),
                    path: None,
                    tail: Tail::default(),
                });
            }
        }
    }

    /// Shows what the children wrote since the last pass. `done` names a call
    /// to read alone and to its end, where an unterminated line counts.
    fn read_children(&mut self, done: Option<&str>, made: &mut Vec<Value>) {
        let Some(home) = self.home() else {
            return;
        };
        let mut index = 0;
        while index < self.children.len() {
            let child = &mut self.children[index];
            index += 1;
            if done.is_some_and(|owner| owner != child.owner) {
                continue;
            }
            if child.path.is_none() {
                let file = format!("{}.jsonl", child.session);
                child.path = session_follow::folders(&home.join("sessions")).find_map(|group| {
                    session_follow::inside(&home, &["sessions", &group, &file])
                        .filter(|path| path.is_file())
                });
            }
            let Some(path) = child.path.clone() else {
                continue;
            };
            let last = done.is_some();
            let mut lines = Vec::new();
            while child.tail.offset() < MAX_TRANSCRIPT_BYTES {
                let before = child.tail.offset();
                lines.extend(child.tail.lines(&path, READ_BYTES, last));
                if !last || child.tail.offset() == before {
                    break;
                }
            }
            let (session, owner) = (child.session.clone(), child.owner.clone());
            let mut tool = None;
            for line in lines {
                self.read_record(&session, &owner, &line, &mut tool, made);
            }
            // One label a pass, not one for every step replayed.
            if let Some(tool) = tool
                && let Some(task) = self.tasks.iter_mut().find(|task| task.call == owner)
                && task.last_tool.as_ref() != Some(&tool)
            {
                made.push(task.row(json!({ "_meta": {
                    ASIDE_META: true,
                    SUB_AGENT_META: { "progress": { "lastToolName": tool } },
                } })));
                task.last_tool = Some(tool);
            }
        }
    }

    /// One record of a child's transcript.
    fn read_record(
        &mut self,
        child: &str,
        owner: &str,
        line: &str,
        tool: &mut Option<String>,
        made: &mut Vec<Value>,
    ) {
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            return;
        };
        if record["type"] != "message" {
            return;
        }
        let Some(shown_in) = self
            .tasks
            .iter()
            .find(|task| task.call == owner)
            .map(|task| task.shown_in.clone())
        else {
            return;
        };
        let message = &record["message"];
        let meta = json!({ PARENT_CALL_META: owner, FOLLOWED_META: true });
        let blocks = message["content"].as_array().into_iter().flatten();
        let show = |mut update: Value, made: &mut Vec<Value>| {
            update["_meta"] = meta.clone();
            made.push(json!({ "sessionId": shown_in, "update": update }));
        };
        for block in blocks {
            let text = |key: &str| block[key].as_str().filter(|text| !text.is_empty());
            match (message["role"].as_str(), block["type"].as_str()) {
                (Some("assistant"), Some(kind @ ("thinking" | "text"))) => {
                    if let Some(text) = text(kind) {
                        let update = if kind == "text" {
                            "agent_message_chunk"
                        } else {
                            "agent_thought_chunk"
                        };
                        let content = json!({ "type": "text", "text": text });
                        show(json!({ "sessionUpdate": update, "content": content }), made);
                    }
                }
                (Some("assistant"), Some("tool_use")) => {
                    let (Some(call), Some(name)) = (text("id"), text("name")) else {
                        continue;
                    };
                    let input = &block["input"];
                    let update = json!({
                        "sessionUpdate": "tool_call", "toolCallId": call, "name": name,
                        "title": title(name, input), "kind": kind(name),
                        "status": "in_progress", "rawInput": input,
                    });
                    if is_task(&update) {
                        self.add(Task::new(&shown_in, child, call, Some(owner)));
                    }
                    *tool = Some(name.to_owned());
                    show(update, made);
                }
                (Some("user"), Some("tool_result")) => {
                    let Some(call) = text("tool_use_id") else {
                        continue;
                    };
                    let failed = block["is_error"] == true;
                    let output = block_text(&block["content"]);
                    if let Some(task) = self.tasks.iter_mut().find(|task| task.call == call) {
                        let launched = output
                            .as_deref()
                            .filter(|_| !failed)
                            .and_then(launched_session);
                        if let Some(launched) = launched {
                            task.background = true;
                            task.child = Some(launched);
                            continue;
                        }
                        made.extend(self.end(call));
                    }
                    let mut update = json!({
                        "sessionUpdate": "tool_call_update", "toolCallId": call,
                        "status": if failed { "failed" } else { "completed" },
                    });
                    if let Some(output) = output {
                        update["rawOutput"] = json!({ "text": output });
                    }
                    show(update, made);
                }
                _ => {}
            }
        }
    }

    /// Reads what is left of a task's child, then stops following the task.
    fn end(&mut self, call: &str) -> Vec<Value> {
        let mut made = Vec::new();
        let registry = self.registry();
        self.discover(&registry, &mut made);
        self.read_children(Some(call), &mut made);
        self.release(call);
        made
    }

    /// A call's row takes its children's work with it, so nothing below it is
    /// followed further.
    fn release(&mut self, call: &str) {
        self.tasks.retain(|task| task.call != call);
        self.children.retain(|child| child.owner != call);
        let below: Vec<String> = self
            .tasks
            .iter()
            .filter(|task| task.owner.as_deref() == Some(call))
            .map(|task| task.call.clone())
            .collect();
        for call in below {
            self.release(&call);
        }
    }

    /// Drops the foreground tasks, and returns the calls that go on.
    fn turn_ended(&mut self) -> HashSet<String> {
        let registry = self.registry();
        for task in &mut self.tasks {
            task.background |= registry
                .iter()
                .any(|invocation| invocation.background && invocation.of(task));
        }
        let foreground: Vec<String> = self
            .tasks
            .iter()
            .filter(|task| !task.background && task.owner.is_none())
            .map(|task| task.call.clone())
            .collect();
        for call in foreground {
            self.release(&call);
        }
        self.tasks.iter().map(|task| task.call.clone()).collect()
    }
}

impl Watch for Tasks {
    fn poll(&mut self, _now: Instant) -> Vec<Value> {
        let mut made = Vec::new();
        let registry = self.registry();
        // A child's transcript can name further tasks.
        for _ in 0..4 {
            let known = (self.tasks.len(), self.children.len());
            self.discover(&registry, &mut made);
            self.read_children(None, &mut made);
            if known == (self.tasks.len(), self.children.len()) {
                break;
            }
        }
        let ended: Vec<(String, String)> = self
            .tasks
            .iter()
            .filter(|task| task.background)
            .filter_map(|task| {
                let status = registry
                    .iter()
                    .filter(|invocation| invocation.of(task))
                    .filter(|invocation| {
                        task.child
                            .as_ref()
                            .is_none_or(|child| *child == invocation.child)
                    })
                    .find_map(Invocation::ended)?;
                Some((task.call.clone(), status.to_owned()))
            })
            .collect();
        for (call, status) in ended {
            self.read_children(Some(&call), &mut made);
            let Some(task) = self.tasks.iter().find(|task| task.call == call) else {
                continue;
            };
            made.push(task.row(json!({
                "status": if status == "completed" { "completed" } else { "failed" },
                "_meta": { SUB_AGENT_META: { "subAgentStatus": status } },
            })));
            self.release(&call);
        }
        made
    }

    fn idle(&self) -> bool {
        self.tasks.is_empty()
    }
}

fn block_text(content: &Value) -> Option<String> {
    if let Some(text) = content.as_str() {
        return Some(text.to_owned());
    }
    let parts: Vec<&str> = content
        .as_array()?
        .iter()
        .filter_map(|block| block["text"].as_str())
        .filter(|text| !text.is_empty())
        .collect();
    (!parts.is_empty()).then(|| parts.join("\n"))
}

fn kind(name: &str) -> String {
    let name = name.to_ascii_lowercase();
    match name.as_str() {
        "execute" | "exec" | "shell" | "bash" => "execute".to_owned(),
        "edit" | "write" | "applypatch" | "apply_patch" => "edit".to_owned(),
        "grep" | "glob" | "search" | "websearch" => "search".to_owned(),
        _ => name,
    }
}

fn title(name: &str, input: &Value) -> String {
    let text = |key: &str| input[key].as_str().filter(|text| !text.is_empty());
    let described = match name.to_ascii_lowercase().as_str() {
        "task" => text("description").map(str::to_owned),
        "read" => text("file_path")
            .or_else(|| text("path"))
            .map(|path| format!("Read {path}")),
        "grep" => text("pattern").map(|pattern| match text("path") {
            Some(path) => format!("Grep {pattern} in {path}"),
            None => format!("Grep {pattern}"),
        }),
        "glob" => input["patterns"]
            .as_array()
            .map(|patterns| {
                let patterns: Vec<&str> = patterns.iter().filter_map(Value::as_str).collect();
                patterns.join(", ")
            })
            .or_else(|| text("pattern").map(str::to_owned))
            .filter(|patterns| !patterns.is_empty())
            .map(|patterns| format!("Glob {patterns}")),
        _ => text("command").map(str::to_owned),
    };
    described.unwrap_or_else(|| name.to_owned())
}
