//! A scripted `agy` whose sub-agents, background command and timer outlive the
//! reply. It writes the transcripts `agy` would, in the scratch home.

use std::time::{Duration, Instant};

use super::super::*;
use super::acp_bypass_launch::Sink;
use crate::native_supervisor::ExecdClientConfig;

const AGENT: &str = r#"
const fs = require('fs');
const path = require('path');
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 's1', update } });
const say = (text) =>
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const call = (toolCallId, more) => update({ sessionUpdate: 'tool_call', toolCallId, ...more });
const after = (toolCallId, more) =>
  update({ sessionUpdate: 'tool_call_update', toolCallId, ...more });
const home = process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'];
const append = (conversation, step) => {
  const logs = path.join(home, '.gemini', 'antigravity-acp', 'brain', conversation,
    '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.appendFileSync(path.join(logs, 'transcript_full.jsonl'),
    JSON.stringify({ status: 'DONE', ...step }) + '\n');
};
const receipt = (step_index, ids) => append('s1', { step_index, type: 'GENERIC',
  content: 'Created the following subagents:\n' +
    ids.map((conversationId) => JSON.stringify({ conversationId })).join('\n') });
const report = (step_index, sender, text) => append('s1', { step_index,
  type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] timestamp=now sender=' +
    sender + ' priority=HIGH content=' + text + '\n</SYSTEM_MESSAGE>' });
const launch = (id, input) => {
  call(id, { title: 'Run invoke_subagent', kind: 'other', status: 'in_progress',
    rawInput: input });
  after(id, { status: 'completed', rawOutput: 'Created the following subagents' });
};
const background = (task) => 'Tool is running as a background task with task id: ' + task;
let prompts = 0;
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    append('s1', { step_index: 0, type: 'USER_INPUT', content: 'earlier' });
    send({ id, result: { sessionId: 's1' } });
  } else if (method === 'session/prompt' && ++prompts === 1) {
    launch('s1:2', { Subagents: [{ Role: 'Alpha' }, { Role: 'Beta' }] });
    receipt(3, ['child-a', 'child-b']);
    append('child-a', { step_index: 1, type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'view_file', args: { AbsolutePath: 'a.rs' } }] });
    call('child-a:1', { title: 'Run list_dir', name: 'list_dir', kind: 'other',
      status: 'completed' });
    call('d', { title: 'npm run dev', kind: 'execute', status: 'in_progress',
      rawInput: { CommandLine: 'npm run dev', IsDaemon: true } });
    after('d', { status: 'completed', rawOutput: background('s1/task-1') });
    call('t', { title: 'Run schedule', name: 'schedule', kind: 'other', status: 'in_progress',
      rawInput: { DurationSeconds: 60, Prompt: 'check CI' } });
    after('t', { status: 'completed', rawOutput: background('s1/task-2') });
    say('Delegated.');
    send({ id, result: { stopReason: 'end_turn' } });
    setTimeout(() => {
      call('child-b:1', { title: 'Run list_dir', name: 'list_dir', kind: 'other',
        status: 'completed' });
      report(4, 'child-a', 'Alpha is done');
      report(5, 'child-b', 'Beta is done');
    }, 200);
  } else if (method === 'session/prompt') {
    say('<received_message>\nTask s1/task-2 finished with the following output:\nfired\n');
    say('</received_message>');
    launch('s1:9', { Role: 'Gamma' });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
"#;

fn waited(sink: &Sink, what: &str, found: impl Fn(&[Value]) -> Option<Value>) -> Value {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(event) = found(&sink.events()) {
            return event;
        }
        assert!(Instant::now() < deadline, "no {what}: {:?}", sink.events());
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn started<'a>(events: &'a [Value], title: &str) -> Vec<&'a Value> {
    events
        .iter()
        .filter(|event| event["type"] == "item.started")
        .filter(|event| event["payload"]["name"] == title)
        .collect()
}

fn completed(sink: &Sink, item: &Value) -> Value {
    waited(sink, "completion", |events| {
        events
            .iter()
            .find(|event| event["type"] == "item.completed" && event["itemId"] == *item)
            .cloned()
    })
}

/// The dock as last reported, as categories and descriptions.
fn dock(events: &[Value]) -> Vec<(String, String)> {
    let last = events
        .iter()
        .rfind(|event| event["type"] == "background_tasks.changed");
    last.and_then(|event| event["tasks"].as_array())
        .into_iter()
        .flatten()
        .map(|task| {
            let field = |key: &str| task[key].as_str().unwrap_or_default().to_owned();
            (field("category"), field("description"))
        })
        .collect()
}

#[test]
fn sub_agents_commands_and_timers_outlive_the_reply() {
    let dir = tempfile::tempdir().expect("fixture");
    let script = dir.path().join("agent.js");
    std::fs::write(&script, AGENT).expect("agent script");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let home = dir.path().to_string_lossy().into_owned();
    let mut config = ProviderSessionConfig::new("antigravity", "thread", &home)
        .with_command_override("node")
        .with_args_override(vec![script.to_string_lossy().into_owned()]);
    for key in ["HOME", "USERPROFILE"] {
        config.env.insert(key.to_owned(), home.clone());
    }
    let sink = Arc::new(Sink::default());
    let session = open_acp_session(
        &execd,
        RuntimeLane::AntigravityAcp,
        None,
        &config,
        Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
    )
    .expect("session");

    session.start_turn("turn-1", "go", None).expect("enqueue");
    sink.wait("turn end", "turn.completed", 1);
    let events = sink.events();
    let alpha = started(&events, "Alpha")[0]["itemId"].clone();
    let beta = started(&events, "Beta")[0]["itemId"].clone();
    let command = ("command".to_owned(), "npm run dev".to_owned());
    let timer = ("monitor".to_owned(), "Timer (1m): check CI".to_owned());
    assert_eq!(dock(&events), [command.clone(), timer], "{events:?}");

    // Both report after the prompt ended.
    let ended = completed(&sink, &alpha);
    assert_eq!(ended["payload"]["result"], "Alpha is done", "{ended}");
    assert_eq!(completed(&sink, &beta)["payload"]["result"], "Beta is done");
    let events = sink.events();
    let read = started(&events, "Read a.rs");
    assert_eq!(read[0]["parentItemId"], alpha, "{events:?}");
    // The children's wire calls show nowhere else and open no turn.
    assert!(started(&events, "list_dir").is_empty(), "{events:?}");
    assert_eq!(sink.count("turn.started"), 1, "{events:?}");

    session.start_turn("turn-2", "more", None).expect("enqueue");
    sink.wait("second turn end", "turn.completed", 2);
    let events = sink.events();
    assert_eq!(dock(&events), [command], "the timer fired: {events:?}");
    let gamma = started(&events, "Gamma")[0]["itemId"].clone();

    drop(session);
    let cut = completed(&sink, &gamma);
    assert_eq!(cut["payload"]["subAgentStatus"], "cancelled", "{cut}");
    waited(&sink, "empty dock", |events| {
        dock(events).is_empty().then_some(Value::Null)
    });
}
