//! Kimi's detached sub-agents. No ACP message ever ends one: its outcome is in
//! the session's task files, and the model's follow-up reply, which Kimi's ACP
//! server does not forward, only in the session's wire journal.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use poracode_supervisor::acp_client::SessionUpdate;
use serde_json::{Value, json};

use super::acp_meta_tools::{FINISH_CALL_META, FOLLOWED_META, NEW_MESSAGE_META, PARENT_CALL_META};
use super::acp_profiles::UpdateReader;
use super::canonical_mapper::CanonicalTurnMapper;
use super::session_follow::{self, Follower, Outbox, Tail, Watch};
use super::{ProviderEventSink, ProviderSessionConfig};
use crate::native_supervisor::wsl_launch::WslTarget;

/// Where [`super::kimi_acp::Shape`] names the task a detached launch started.
pub(super) const TASK_META: &str = "kimiBackgroundTask";

const EVERY: Duration = Duration::from_millis(500);
/// How long the session's folder may take to appear.
const FOLDER_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a finished task waits for the model to say something about it.
const REPLY_GRACE: Duration = Duration::from_secs(15 * 60);
const TASK_TIMEOUT: Duration = Duration::from_secs(2 * 60 * 60);
const MAX_TASKS: usize = 64;
const MAX_RECORD_BYTES: u64 = 256_000;
const MAX_OUTPUT_BYTES: u64 = 4_000_000;
/// Where reading of the journal starts, and how much one pass reads.
const JOURNAL_BYTES: u64 = 8_000_000;
const JOURNAL_READ: u64 = 4_000_000;
/// Turns, task ids and reply text kept while reading the journal.
const MAX_TURNS: usize = 64;
const MAX_REPLY_BYTES: usize = 256 * 1024;

/// Follows the detached launches of one session.
pub(super) struct Reader {
    follower: Follower<Tasks>,
}

impl Reader {
    pub(super) fn new(config: &ProviderSessionConfig, outbox: Arc<Outbox>) -> Self {
        let tasks = Tasks::new(config.wsl.clone(), config.env.clone());
        Self {
            follower: Follower::new(tasks, outbox, EVERY),
        }
    }
}

impl UpdateReader for Reader {
    fn read(
        &mut self,
        update: &SessionUpdate,
        _mapper: &mut CanonicalTurnMapper,
        _sink: &dyn ProviderEventSink,
    ) -> bool {
        let payload = &update.payload;
        if let Some(task) = payload["_meta"][TASK_META].as_str()
            && let Some(call) = payload["toolCallId"].as_str()
            && session_follow::is_file_name(task)
            && session_follow::is_file_name(&update.session_id)
        {
            let launch = Launch {
                session: update.session_id.clone(),
                call: call.to_owned(),
                task: task.to_owned(),
                arguments: payload["rawInput"].clone(),
                started: Instant::now(),
                ended: None,
            };
            self.follower.change(|tasks| tasks.add(launch));
        }
        false
    }
}

struct Launch {
    session: String,
    call: String,
    task: String,
    arguments: Value,
    started: Instant,
    ended: Option<Ended>,
}

struct Ended {
    seen: Instant,
    /// When the task says it ended, in the journal's milliseconds.
    at: Option<f64>,
    succeeded: bool,
    output: String,
}

struct Tasks {
    wsl: Option<WslTarget>,
    env: BTreeMap<String, String>,
    home: Option<PathBuf>,
    launches: Vec<Launch>,
    launched: HashSet<String>,
    journal: Option<Journal>,
    /// Replies already shown: one may speak of several tasks.
    replied: HashSet<String>,
}

impl Tasks {
    fn new(wsl: Option<WslTarget>, env: BTreeMap<String, String>) -> Self {
        Self {
            wsl,
            env,
            home: None,
            launches: Vec::new(),
            launched: HashSet::new(),
            journal: None,
            replied: HashSet::new(),
        }
    }

    fn add(&mut self, launch: Launch) {
        let key = format!("{}:{}", launch.session, launch.task);
        if self.launches.len() < MAX_TASKS && self.launched.insert(key) {
            self.launches.push(launch);
        }
    }

    /// Kimi keeps sessions under `KIMI_CODE_HOME`, by default `~/.kimi-code`.
    fn home(&mut self) -> Option<PathBuf> {
        if self.home.is_none() {
            let set = self.env.get("KIMI_CODE_HOME").cloned().or_else(|| {
                // The host's own variable says nothing about a distro.
                std::env::var("KIMI_CODE_HOME")
                    .ok()
                    .filter(|_| self.wsl.is_none())
            });
            self.home = Some(match set.filter(|home| !home.trim().is_empty()) {
                Some(home) => match &self.wsl {
                    Some(target) => session_follow::wsl_path(target, &home),
                    None => PathBuf::from(home),
                },
                None => {
                    session_follow::agent_home(self.wsl.as_ref(), &self.env)?.join(".kimi-code")
                }
            });
        }
        self.home.clone()
    }

    /// `sessions/<a key of the working directory>/<session id>` in Kimi's home.
    fn folder(&mut self, session: &str) -> Option<PathBuf> {
        let home = self.home()?;
        session_follow::folders(&home.join("sessions")).find_map(|key| {
            session_follow::inside(&home, &["sessions", &key, session])
                .filter(|folder| folder.is_dir())
        })
    }

    /// The reply the model gave about a task, once its turn is whole.
    fn reply(&mut self, folder: &std::path::Path, task: &str, ended: Option<f64>) -> Option<Turn> {
        let path = session_follow::inside(folder, &["agents", "main", "wire.jsonl"])?;
        let journal = self.journal.get_or_insert_with(|| Journal {
            tail: Tail::near_end(&path, JOURNAL_BYTES),
            ..Journal::default()
        });
        for _ in 0..2 {
            let before = journal.tail.offset();
            for line in journal.tail.lines(&path, JOURNAL_READ, false) {
                journal.feed(&line);
            }
            if journal.tail.offset() == before {
                break;
            }
        }
        journal
            .done
            .iter()
            .filter(|turn| turn.tasks.iter().any(|id| id == task))
            .filter(|turn| ended.is_none_or(|ended| turn.last >= ended))
            .min_by(|a, b| a.first.total_cmp(&b.first))
            .cloned()
    }

    /// What there is to show about one launch; true once it is settled.
    fn advance(&mut self, launch: &mut Launch, now: Instant, made: &mut Vec<Value>) -> bool {
        let age = now.saturating_duration_since(launch.started);
        if age >= TASK_TIMEOUT {
            return true;
        }
        let Some(folder) = self.folder(&launch.session) else {
            return age >= FOLDER_TIMEOUT;
        };
        if launch.ended.is_none() {
            launch.ended = ended(&folder, &launch.task, now);
        }
        let Some(ended) = &launch.ended else {
            return false;
        };
        let turn = self.reply(&folder, &launch.task, ended.at);
        if turn.is_none() && now.saturating_duration_since(ended.seen) < REPLY_GRACE {
            return false;
        }
        let reply = turn
            .filter(|turn| self.replied.insert(turn.key()))
            .map(|turn| turn.text.trim().to_owned())
            .filter(|text| !text.is_empty() && *text != ended.output);
        report(launch, ended, reply.as_deref(), made);
        true
    }
}

impl Watch for Tasks {
    fn poll(&mut self, now: Instant) -> Vec<Value> {
        let mut made = Vec::new();
        for mut launch in std::mem::take(&mut self.launches) {
            if !self.advance(&mut launch, now, &mut made) {
                self.launches.push(launch);
            }
        }
        made
    }

    fn idle(&self) -> bool {
        self.launches.is_empty()
    }
}

/// The outcome in the task's record, once it has one.
fn ended(folder: &std::path::Path, task: &str, now: Instant) -> Option<Ended> {
    let tasks = ["agents", "main", "tasks"];
    let file = format!("{task}.json");
    let path = session_follow::inside(folder, &[tasks[0], tasks[1], tasks[2], &file])?;
    let record: Value =
        serde_json::from_str(&session_follow::read_whole(&path, MAX_RECORD_BYTES)?).ok()?;
    let status = record["status"].as_str()?;
    if !matches!(
        status,
        "completed" | "failed" | "killed" | "timed_out" | "lost" | "cancelled"
    ) {
        return None;
    }
    let output =
        session_follow::inside(folder, &[tasks[0], tasks[1], tasks[2], task, "output.log"])
            .and_then(|path| session_follow::read_end(&path, MAX_OUTPUT_BYTES))
            .map_or_else(String::new, |text| text.trim().to_owned());
    Some(Ended {
        seen: now,
        at: record["endedAt"]
            .as_f64()
            .or_else(|| record["ended_at"].as_f64()),
        succeeded: status == "completed",
        output,
    })
}

/// The task's output under its row, the row's end, then the model's reply.
fn report(launch: &Launch, ended: &Ended, reply: Option<&str>, made: &mut Vec<Value>) {
    let mut send = |update: Value| {
        made.push(json!({ "sessionId": launch.session, "update": update }));
    };
    let chunk = |text: &str, meta: Value| {
        json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": text },
            "_meta": meta,
        })
    };
    if !ended.output.is_empty() {
        let meta = json!({ PARENT_CALL_META: launch.call, FOLLOWED_META: true });
        send(chunk(&ended.output, meta));
    }
    let mut finish = json!({
        "toolCallId": launch.call,
        "status": if ended.succeeded { "completed" } else { "failed" },
        "rawInput": launch.arguments,
    });
    if !ended.output.is_empty() {
        finish["rawOutput"] = json!(ended.output);
    }
    send(json!({
        "sessionUpdate": "session_info_update",
        "_meta": { FINISH_CALL_META: finish },
    }));
    if let Some(reply) = reply {
        let meta = json!({ NEW_MESSAGE_META: true, FOLLOWED_META: true });
        send(chunk(reply, meta.clone()));
        // Whatever the agent says next is another message.
        send(chunk("", meta));
    }
}

#[derive(Clone, Default)]
struct Turn {
    id: String,
    first: f64,
    last: f64,
    text: String,
    tasks: Vec<String>,
}

impl Turn {
    fn key(&self) -> String {
        format!("{}:{}:{}", self.id, self.first, self.last)
    }

    fn speaks_of(&mut self, task: &str) {
        if self.tasks.len() < MAX_TURNS && !self.tasks.iter().any(|id| id == task) {
            self.tasks.push(task.to_owned());
        }
    }
}

/// The wire journal read so far.
#[derive(Default)]
struct Journal {
    tail: Tail,
    open: Vec<Turn>,
    /// Tasks announced to the model since the last turn began.
    announced: Vec<String>,
    /// Ended turns that speak of a task.
    done: VecDeque<Turn>,
}

impl Journal {
    fn feed(&mut self, line: &str) {
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            return;
        };
        if record["type"] == "turn.prompt" {
            if record["origin"]["kind"] == "task"
                && let Some(task) = record["origin"]["taskId"].as_str()
                && self.announced.len() < MAX_TURNS
            {
                self.announced.push(task.to_owned());
            }
            return;
        }
        if record["type"] != "context.append_loop_event" {
            return;
        }
        let event = &record["event"];
        let id = match &event["turnId"] {
            Value::String(id) => id.clone(),
            Value::Number(id) => id.to_string(),
            _ => return,
        };
        let time = record["time"].as_f64().unwrap_or(0.0);
        let at = match self.open.iter().position(|turn| turn.id == id) {
            Some(at) => at,
            None => {
                if self.open.len() >= MAX_TURNS {
                    self.open.remove(0);
                }
                // A turn's first event claims what was announced before it.
                self.open.push(Turn {
                    id,
                    first: time,
                    last: time,
                    text: String::new(),
                    tasks: std::mem::take(&mut self.announced),
                });
                self.open.len() - 1
            }
        };
        let turn = &mut self.open[at];
        turn.first = turn.first.min(time);
        turn.last = turn.last.max(time);
        if event["type"] == "content.part"
            && event["part"]["type"] == "text"
            && let Some(text) = event["part"]["text"].as_str()
            && turn.text.len() + text.len() <= MAX_REPLY_BYTES
        {
            turn.text.push_str(text);
        }
        if event["type"] == "tool.call" {
            let arguments = &event["args"];
            if let Some(task) = arguments["path"].as_str().and_then(output_of) {
                turn.speaks_of(task);
            }
            if event["name"] == "TaskOutput"
                && let Some(task) = arguments["task_id"].as_str()
            {
                turn.speaks_of(task);
            }
        }
        if event["type"] == "step.end" && event["finishReason"] == "end_turn" {
            let turn = self.open.remove(at);
            if !turn.tasks.is_empty() {
                if self.done.len() >= MAX_TURNS {
                    self.done.pop_front();
                }
                self.done.push_back(turn);
            }
        }
    }
}

/// The task whose `.../tasks/<id>/output.log` a path names.
fn output_of(path: &str) -> Option<&str> {
    let mut parts = path.rsplit(['/', '\\']);
    let file = parts.next()?;
    let task = parts.next()?;
    let folder = parts.next()?;
    (file.eq_ignore_ascii_case("output.log")
        && folder.eq_ignore_ascii_case("tasks")
        && parts.next().is_some())
    .then_some(task)
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    fn launch(session: &str, task: &str) -> Launch {
        Launch {
            session: session.to_owned(),
            call: format!("call-{task}"),
            task: task.to_owned(),
            arguments: json!({ "_toolName": "task" }),
            started: Instant::now(),
            ended: None,
        }
    }

    #[test]
    fn a_task_ends_with_the_reply_given_after_it_ended() {
        let dir = tempfile::tempdir().expect("fixture");
        let main = dir.path().join("sessions/wd_x/s1/agents/main");
        std::fs::create_dir_all(main.join("tasks/t1")).expect("folders");
        let home = dir.path().to_string_lossy().into_owned();
        let env = BTreeMap::from([("KIMI_CODE_HOME".to_owned(), home)]);
        let mut tasks = Tasks::new(None, env);
        tasks.add(launch("s1", "t1"));
        tasks.add(launch("s1", "t1"));
        let start = Instant::now();
        assert!(tasks.poll(start).is_empty());
        let event = |turn: u32, time: u32, event: Value| {
            let mut event = event;
            event["turnId"] = json!(turn);
            json!({ "type": "context.append_loop_event", "time": time, "event": event }).to_string()
        };
        let part = |text: &str| json!({ "type": "content.part", "part": { "type": "text", "text": text } });
        let end = || json!({ "type": "step.end", "finishReason": "end_turn" });
        let looked = json!({ "type": "tool.call", "name": "Read",
            "args": { "path": "C:\\x\\tasks\\t1\\output.log" } });
        let lines = [
            event(1, 10, looked),
            event(1, 11, part("Still running.")),
            event(1, 12, end()),
            json!({ "type": "turn.prompt", "origin": { "kind": "task", "taskId": "t1" } })
                .to_string(),
            event(2, 60, part("It is ")),
        ];
        std::fs::write(main.join("wire.jsonl"), lines.join("\n") + "\n").expect("journal");
        std::fs::write(
            main.join("tasks/t1.json"),
            r#"{"status":"failed","endedAt":50}"#,
        )
        .expect("record");
        std::fs::write(main.join("tasks/t1/output.log"), "boom\n").expect("output");
        assert!(tasks.poll(start).is_empty(), "the reply is not whole");

        let rest = [event(2, 61, part("broken.")), event(2, 62, end())].join("\n");
        let journal = std::fs::read_to_string(main.join("wire.jsonl")).expect("journal");
        std::fs::write(main.join("wire.jsonl"), journal + &rest + "\n").expect("journal");
        let made = tasks.poll(start);
        assert_eq!(made[0]["update"]["content"]["text"], "boom");
        assert_eq!(made[0]["update"]["_meta"][PARENT_CALL_META], "call-t1");
        let finish = &made[1]["update"]["_meta"][FINISH_CALL_META];
        assert_eq!(finish["status"], "failed");
        assert_eq!(finish["rawOutput"], "boom");
        assert_eq!(made[2]["update"]["content"]["text"], "It is broken.");
        assert_eq!(made.len(), 4);
        assert!(tasks.idle());
    }

    #[test]
    fn a_silent_model_ends_the_task_after_the_grace_period() {
        let dir = tempfile::tempdir().expect("fixture");
        let tasks_folder = dir.path().join("sessions/wd_x/s1/agents/main/tasks");
        std::fs::create_dir_all(&tasks_folder).expect("folders");
        std::fs::write(tasks_folder.join("t1.json"), r#"{"status":"completed"}"#).expect("record");
        let home = dir.path().to_string_lossy().into_owned();
        let env = BTreeMap::from([("KIMI_CODE_HOME".to_owned(), home)]);
        let mut tasks = Tasks::new(None, env);
        tasks.add(launch("s1", "t1"));
        tasks.add(launch("elsewhere", "t2"));
        let start = Instant::now();
        assert!(tasks.poll(start).is_empty());
        let made = tasks.poll(start + REPLY_GRACE);
        assert_eq!(made.len(), 1);
        assert_eq!(
            made[0]["update"]["_meta"][FINISH_CALL_META]["status"],
            "completed"
        );
        assert!(tasks.idle(), "a session never found is given up");
    }
}
