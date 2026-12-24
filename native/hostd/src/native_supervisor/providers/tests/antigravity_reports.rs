//! A scripted agent whose background command reports after its turn, as `agy`
//! streams it: reply text the model writes about the finished task.

use super::super::*;
use super::acp_bypass_launch::Sink;
use crate::native_supervisor::ExecdClientConfig;

/// The first prompt backgrounds a command and replies. Each report follows the
/// turn, split across chunks.
const AGENT: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 's1', update } });
const say = (text) =>
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const task = '286e9bdd-4a17-46e8-92a9-1736a13640e3/task-890';
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1' } });
  } else if (method === 'session/prompt') {
    update({ sessionUpdate: 'tool_call', toolCallId: 'c', title: 'cargo test',
      kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'cargo test' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'c', status: 'completed',
      rawOutput: 'Tool is running as a background task with task id: ' + task });
    say('Waiting for the background task to complete.');
    say('Started the tests.');
    send({ id, result: { stopReason: 'end_turn' } });
    setTimeout(() => {
      say('<received_message>\nTask ' + task + ' finished with the following output:\n');
      say('The command exited with code 0.\nOutput:\ntest result: ok. 43 passed\n</received_mes');
      say('sage>\n**Background task completed:** lint (task id: other/task-1).\n');
      say('Exit code: 1.\n\nOutput:\n```\nwarnings\n```\nAll done.');
    }, 200);
  }
});
"#;

#[test]
fn a_background_report_ends_its_command_row_instead_of_showing_as_reply_text() {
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
    let command = sink.wait("command row", "item.started", 1);
    assert_eq!(command["itemType"], "command_execution", "{command}");
    let completions = |item: &Value| {
        sink.events()
            .into_iter()
            .filter(|event| event["type"] == "item.completed" && event["itemId"] == item["itemId"])
            .collect::<Vec<_>>()
    };
    assert!(
        completions(&command).is_empty(),
        "the command is still running: {:?}",
        sink.events()
    );

    // Its own turn, opened by the report; the next prompt ends it.
    sink.wait("the report's turn", "turn.started", 2);
    let text = || {
        sink.events()
            .iter()
            .filter(|event| event["stream"] == "assistant_text")
            .filter_map(|event| event["delta"].as_str())
            .collect::<String>()
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while !text().contains("All done.") {
        assert!(std::time::Instant::now() < deadline, "{:?}", sink.events());
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert_eq!(text(), "Started the tests.All done.");
    let done = completions(&command);
    assert_eq!(done.len(), 1, "{:?}", sink.events());
    assert_eq!(done[0]["payload"]["status"], "success");
    assert_eq!(done[0]["payload"]["exitCode"], 0);
    assert_eq!(done[0]["payload"]["result"], "test result: ok. 43 passed");

    // A task no row is known by gets one of its own.
    let other = sink
        .events()
        .into_iter()
        .find(|event| event["type"] == "item.started" && event["payload"]["command"] == "lint")
        .expect("standalone row");
    let done = completions(&other);
    assert_eq!(done.len(), 1, "{other}");
    assert_eq!(done[0]["payload"]["status"], "error");
    assert_eq!(done[0]["payload"]["result"], "warnings");
    drop(session);
}
