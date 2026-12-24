//! Sub-agents an agent reports only in the files beside its session: scripted
//! agents, with those files written into a scratch folder.

use super::super::*;
use super::acp_bypass_launch::Sink;
use crate::native_supervisor::ExecdClientConfig;
use std::path::PathBuf;

/// Longer than any follower waits between two looks.
const SEVERAL_LOOKS: Duration = Duration::from_millis(1500);

const KIMI: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 's1', update } });
const text = (value) => [{ type: 'content', content: { type: 'text', text: value } }];
const launch = (toolCallId, name, task) => {
  update({ sessionUpdate: 'tool_call', toolCallId, title: 'Agent', status: 'pending' });
  update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress',
    title: 'Launching background explore agent: ' + name,
    content: text(JSON.stringify({ prompt: 'look' })) });
  update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed',
    content: text('task_id: ' + task + '\nstatus: running\nautomatic_notification: true') });
};
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1' } });
  } else if (method === 'session/prompt') {
    launch('a', 'Scout', 't1');
    launch('b', 'Escape', '../../t2');
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
"#;

/// A foreground `Task` whose child launches a sub-agent of its own, a child id
/// that points out of the sessions folder, and a background `Task`.
const FACTORY: &str = r#"
const fs = require('fs');
const path = require('path');
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 's1', update } });
const task = (toolCallId, description) => update({ sessionUpdate: 'tool_call', toolCallId,
  title: 'Task', kind: 'other', status: 'in_progress',
  rawInput: { subagent_type: 'explore', description, prompt: 'look' } });
const home = path.join(__dirname, '.factory');
const sessions = path.join(home, 'sessions', 'group');
const record = (role, ...content) =>
  JSON.stringify({ type: 'message', message: { role, content } }) + '\n';
const invocation = (parentSessionId, parentToolUseId, childSessionId, more) =>
  ({ parentSessionId, parentToolUseId, childSessionId, status: 'running', ...more });
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1' } });
  } else if (method === 'session/prompt') {
    fs.mkdirSync(path.join(home, 'state'), { recursive: true });
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(__dirname, 'outside.jsonl'),
      record('assistant', { type: 'text', text: 'SECRET' }));
    fs.writeFileSync(path.join(home, 'state', 'task-invocations.json'),
      JSON.stringify({ invocations: [
        invocation('s1', 'fg', 'c1'),
        invocation('c1', 'nested', 'c3'),
        invocation('s1', 'evil', '../../../outside'),
        invocation('s1', 'bg', 'c2', { runInBackground: true }),
      ] }));
    fs.writeFileSync(path.join(sessions, 'c3.jsonl'),
      record('assistant', { type: 'text', text: 'From the grandchild' }));
    const last = record('assistant', { type: 'text', text: 'Done looking' }).trim();
    fs.writeFileSync(path.join(sessions, 'c1.jsonl'),
      record('assistant', { type: 'thinking', thinking: 'Plan' },
        { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'a.rs' } }) +
      record('user', { type: 'tool_result', tool_use_id: 'r1', content: 'source' }) +
      record('assistant', { type: 'tool_use', id: 'nested', name: 'Task',
        input: { subagent_type: 'worker', description: 'Dig' } }) +
      last.slice(0, 20));
    task('fg', 'Scout');
    task('evil', 'Escape');
    task('bg', 'Watch');
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'bg', status: 'in_progress',
      content: [{ type: 'content', content: { type: 'text', text: 'Running in background' } }] });
    setTimeout(() => {
      fs.appendFileSync(path.join(sessions, 'c1.jsonl'), last.slice(20));
      for (const toolCallId of ['fg', 'evil']) {
        update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed',
          rawOutput: 'finished ' + toolCallId });
      }
      send({ id, result: { stopReason: 'end_turn' } });
    }, 1500);
  }
});
"#;

struct Scripted {
    sink: Arc<Sink>,
    session: Arc<dyn ProviderSessionHandle>,
    dir: tempfile::TempDir,
    _execd: Arc<ExecdClient>,
}

impl Drop for Scripted {
    fn drop(&mut self) {
        // Ends the agent before its scratch folder is removed.
        let _ = self.session.close();
    }
}

impl Scripted {
    /// Opens `agent` with every home it could read set to a scratch folder,
    /// and runs one turn.
    fn turn(provider: &str, agent: &str) -> Self {
        let dir = tempfile::tempdir().expect("fixture");
        let script = dir.path().join("agent.js");
        std::fs::write(&script, agent).expect("agent script");
        let execd = Arc::new(
            ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
                .expect("direct execd"),
        );
        let home = dir.path().to_string_lossy().into_owned();
        let config = ProviderSessionConfig::new(provider, "thread", home.as_str())
            .with_command_override("node")
            .with_args_override(vec![script.to_string_lossy().into_owned()])
            .with_env("HOME", home.as_str())
            .with_env("USERPROFILE", home.as_str())
            .with_env("KIMI_CODE_HOME", home.as_str());
        let sink = Arc::new(Sink::default());
        let manifests = default_class1_acp_manifests();
        let session = open_acp_session(
            &execd,
            RuntimeLane::Acp,
            manifests.iter().find(|manifest| manifest.id == provider),
            &config,
            Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
        )
        .expect("session");
        session.start_turn("turn-1", "go", None).expect("enqueue");
        sink.wait("turn end", "turn.completed", 1);
        Self {
            sink,
            session,
            dir,
            _execd: execd,
        }
    }

    /// The row of the call described so.
    fn row(&self, description: &str) -> Value {
        let events = self.sink.events();
        events
            .iter()
            .find(|event| event["payload"]["args"]["description"] == description)
            .unwrap_or_else(|| panic!("no {description}: {events:?}"))["itemId"]
            .clone()
    }

    fn completion(&self, row: &Value) -> Option<Value> {
        self.sink
            .events()
            .into_iter()
            .find(|event| event["type"] == "item.completed" && event["itemId"] == *row)
    }

    fn until(&self, what: &str, found: impl Fn(&[Value]) -> bool) -> Vec<Value> {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let events = self.sink.events();
            if found(&events) {
                return events;
            }
            assert!(Instant::now() < deadline, "no {what}: {events:?}");
            thread::sleep(Duration::from_millis(10));
        }
    }

    /// The text streamed into items under `parent`, or outside any when null.
    fn said(events: &[Value], parent: &Value) -> String {
        events
            .iter()
            .filter(|event| event["type"] == "content.delta" && event["parentItemId"] == *parent)
            .filter_map(|event| event["delta"].as_str())
            .collect()
    }

    fn main_folder(&self) -> PathBuf {
        self.dir.path().join("sessions/wd_x/s1/agents/main")
    }

    fn write(&self, path: &std::path::Path, text: &str) {
        use std::io::Write as _;
        std::fs::create_dir_all(path.parent().expect("folder")).expect("folders");
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .expect("open");
        file.write_all(text.as_bytes()).expect("write");
    }
}

fn journal_event(time: u32, event: Value) -> String {
    let mut event = event;
    event["turnId"] = json!(7);
    json!({ "type": "context.append_loop_event", "time": time, "event": event }).to_string()
}

#[test]
fn a_kimi_detached_agent_ends_with_its_task_and_the_reply_about_it() {
    let agent = Scripted::turn("kimi", KIMI);
    let (scout, escape) = (agent.row("Scout"), agent.row("Escape"));
    // An id that would leave the tasks folder is not followed.
    assert!(agent.completion(&escape).is_some());
    let main = agent.main_folder();
    thread::sleep(SEVERAL_LOOKS);
    assert!(
        agent.completion(&scout).is_none(),
        "{:?}",
        agent.sink.events()
    );

    let prompt = json!({ "type": "turn.prompt", "origin": { "kind": "task", "taskId": "t1" } });
    let part = json!({ "type": "content.part",
        "part": { "type": "text", "text": "Scout found it." } });
    let end = journal_event(
        62,
        json!({ "type": "step.end", "finishReason": "end_turn" }),
    );
    agent.write(
        &main.join("wire.jsonl"),
        &format!("{prompt}\n{}\n{}", journal_event(60, part), &end[..30]),
    );
    agent.write(&main.join("tasks/t1/output.log"), "the report\n");
    agent.write(
        &main.join("tasks/t1.json"),
        r#"{"status":"completed","endedAt":50}"#,
    );
    thread::sleep(SEVERAL_LOOKS);
    assert!(agent.completion(&scout).is_none(), "half a line");
    agent.write(&main.join("wire.jsonl"), &format!("{}\n", &end[30..]));

    let events = agent.until("the reply's turn", |events| {
        events
            .iter()
            .filter(|event| event["type"] == "turn.completed")
            .count()
            == 2
    });
    let done = agent.completion(&scout).expect("the row");
    assert_eq!(done["payload"]["status"], "success", "{done}");
    assert_eq!(done["payload"]["result"], "the report");
    assert_eq!(Scripted::said(&events, &scout), "the report");
    assert_eq!(Scripted::said(&events, &Value::Null), "Scout found it.");
    assert_eq!(agent.sink.count("turn.started"), 2);
    assert_eq!(agent.sink.count("error"), 0);
}

#[test]
fn a_session_closed_while_a_task_runs_stops_following_it() {
    let agent = Scripted::turn("kimi", KIMI);
    let scout = agent.row("Scout");
    assert!(
        agent.completion(&scout).is_none(),
        "the row outlives the turn"
    );
    agent.session.close().expect("close");
    assert_eq!(
        agent.completion(&scout).expect("closed")["payload"]["status"],
        "error"
    );
    let shown = agent.sink.events().len();
    let tasks = agent.main_folder().join("tasks");
    agent.write(&tasks.join("t1/output.log"), "too late");
    agent.write(&tasks.join("t1.json"), r#"{"status":"completed"}"#);
    thread::sleep(SEVERAL_LOOKS);
    assert_eq!(agent.sink.events().len(), shown);
}

#[test]
fn factory_sub_agent_transcripts_show_under_their_task_rows() {
    let agent = Scripted::turn("factory", FACTORY);
    let (scout, watch) = (agent.row("Scout"), agent.row("Watch"));
    let events = agent.sink.events();
    let position = |found: &dyn Fn(&Value) -> bool| events.iter().position(found);
    let ended = position(&|event| event["type"] == "item.completed" && event["itemId"] == scout)
        .expect("the foreground row");
    assert_eq!(events[ended]["payload"]["result"], "finished fg");
    let read = events
        .iter()
        .find(|event| event["payload"]["title"] == "Read a.rs")
        .expect("the child's step");
    assert_eq!(read["parentItemId"], scout);
    let last = position(&|event| event["delta"] == "Done looking").expect("the last line");
    assert!(last < ended, "{events:?}");
    let dig = agent.row("Dig");
    assert_eq!(Scripted::said(&events, &dig), "From the grandchild");
    assert!(events.iter().any(|event| {
        event["itemId"] == scout && event["payload"]["progress"]["lastToolName"] == "Task"
    }));
    let whole = json!(events).to_string();
    assert!(!whole.contains("SECRET"), "{whole}");
    assert!(!whole.contains("Running in background"), "{whole}");

    // The background task outlives the prompt and ends by the registry.
    assert!(agent.completion(&watch).is_none());
    let home = agent.dir.path().join(".factory");
    let transcript = home.join("sessions/group/c2.jsonl");
    let line = json!({ "type": "message", "message": { "role": "assistant",
        "content": [{ "type": "text", "text": "Watched" }] } })
    .to_string();
    agent.write(&transcript, &line[..25]);
    thread::sleep(SEVERAL_LOOKS);
    assert_eq!(Scripted::said(&agent.sink.events(), &watch), "");
    agent.write(&transcript, &format!("{}\n", &line[25..]));
    agent.until("the background step", |events| {
        Scripted::said(events, &watch) == "Watched"
    });
    assert!(agent.completion(&watch).is_none());
    std::fs::write(
        home.join("state/task-invocations.json"),
        json!({ "invocations": [{ "parentSessionId": "s1", "parentToolUseId": "bg",
            "childSessionId": "c2", "status": "failed", "runInBackground": true }] })
        .to_string(),
    )
    .expect("registry");
    agent.until("the background row's end", |events| {
        events
            .iter()
            .any(|event| event["type"] == "item.completed" && event["itemId"] == watch)
    });
    let done = agent.completion(&watch).expect("row");
    assert_eq!(done["payload"]["status"], "error");
    assert_eq!(done["payload"]["subAgentStatus"], "failed");
    assert_eq!(agent.sink.count("turn.started"), 1);
    assert_eq!(agent.sink.count("error"), 0);
}
