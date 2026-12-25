//! A scripted agent that leaves `session/prompt` unanswered while a
//! background command runs, and says so only in its transcript.

use super::super::*;
use super::acp_bypass_launch::{Sink, said};
use crate::native_supervisor::ExecdClientConfig;

/// The first prompt starts a command and finishes its reply without answering.
/// The next one answers it, ends the command and is answered at once.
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
const logs = path.join(__dirname, '.gemini', 'antigravity-acp', 'brain', 's1',
  '.system_generated', 'logs');
const step = (step_index, type, status, more) =>
  JSON.stringify({ step_index, type, status, ...more });
let held;
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1' } });
  } else if (method === 'session/prompt' && held === undefined) {
    held = id;
    update({ sessionUpdate: 'tool_call', toolCallId: 'c', title: 'Run server',
      kind: 'execute', status: 'in_progress', rawInput: { command: 'serve' } });
    say('Started.');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'transcript_full.jsonl'), [
      step(1, 'USER_INPUT', 'DONE', { content: 'go' }),
      step(2, 'RUN_COMMAND', 'RUNNING', {}),
      'not json',
      step(3, 'PLANNER_RESPONSE', 'DONE', { content: 'Started.' }),
    ].join('\n'));
  } else if (method === 'session/prompt') {
    send({ id: held, result: { stopReason: 'end_turn' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'c', status: 'completed' });
    say('Stopped.');
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
"#;

#[test]
fn a_reply_ends_while_a_background_command_holds_the_prompt() {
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
    assert_eq!(said(&sink, 1), "Started.");
    let ended = sink.wait("first turn end", "turn.completed", 1);
    assert_eq!(ended["state"], "completed");
    let command = sink.wait("command row", "item.started", 1);
    assert_eq!(command["itemType"], "command_execution", "{command}");
    let completions = |sink: &Sink| {
        (1..=sink.count("item.completed"))
            .map(|nth| sink.wait("completion", "item.completed", nth))
            .filter(|event| event["itemId"] == command["itemId"])
            .count()
    };
    assert_eq!(completions(&sink), 0, "the command is still running");

    session
        .start_turn("turn-2", "stop it", None)
        .expect("enqueue");
    assert_eq!(said(&sink, 2), "Stopped.");
    let ended = sink.wait("second turn end", "turn.completed", 2);
    assert_eq!(ended["state"], "completed");
    assert_eq!(completions(&sink), 1);
    assert_eq!(sink.count("error"), 0);
}
