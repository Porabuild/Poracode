//! A scripted agent whose background tasks end without a status on any message:
//! one only in the task list, one at the boundary after its report.

use super::super::*;
use super::acp_bypass_launch::Sink;
use crate::native_supervisor::ExecdClientConfig;

const AGENT: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 's1', update } });
const launch = (toolCallId, task) => {
  const _meta = { toolName: 'agent' };
  update({ sessionUpdate: 'tool_call', toolCallId, title: 'Agent', kind: 'other',
    status: 'in_progress', _meta, rawInput: { prompt: 'look', description: task } });
  update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', _meta,
    rawOutput: { status: 'background', subagentName: 'scout', taskDescription: task },
    content: [{ type: 'content', content: { type: 'text', text: 'task_id: ' + task } }] });
};
let heartbeat = false;
lines.on('line', (line) => {
  const message = JSON.parse(line);
  const { id, method, params } = message;
  if (method === 'initialize') {
    heartbeat = params._meta?.['qwen.daemon.activeWorkHeartbeat']?.v === 1;
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1' } });
  } else if (method === 'session/prompt') {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' },
      _meta: { goalStatus: { kind: 'set', condition: 'Ship' } } });
    launch('a1', 't1');
    launch('a2', 't2');
    send({ id, result: { stopReason: 'end_turn' } });
    setTimeout(() => {
      if (!heartbeat) return;
      send({ method: 'qwen/notify/channel/active-work',
        params: { v: 1, sessions: [{ sessionId: 's1',
          holds: [{ id: 't2', category: 'notification' }] }] } });
    }, 200);
  } else if (method === 'qwen/status/session/tasks' && params.sessionId === 's1') {
    send({ id, result: { v: 1, sessionId: 's1', tasks: [
      { kind: 'agent', id: 't1', status: 'paused', resumeBlockedReason: 'needs approval',
        label: 'Scouting', runtimeMs: 1200.5, stats: { totalTokens: 40, toolUses: 2 },
        recentActivities: [{ name: 'grep', description: 'grep todo' }] },
      { kind: 'agent', id: 't2', status: 'completed' },
    ] } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Found it.' },
      _meta: { source: 'background_notification_response', backgroundTask: { taskId: 't2' } } });
    send({ method: '_qwencode/end_turn',
      params: { sessionId: 's1', source: 'background_notification', reason: 'end_turn' } });
  }
});
"#;

#[test]
fn background_rows_end_from_the_task_list_and_the_report_boundary() {
    let dir = tempfile::tempdir().expect("fixture");
    let script = dir.path().join("agent.js");
    std::fs::write(&script, AGENT).expect("agent script");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let config = ProviderSessionConfig::new("qwen", "thread", &*dir.path().to_string_lossy())
        .with_command_override("node")
        .with_args_override(vec![script.to_string_lossy().into_owned()]);
    let sink = Arc::new(Sink::default());
    let manifests = default_class1_acp_manifests();
    let session = open_acp_session(
        &execd,
        RuntimeLane::Acp,
        manifests.iter().find(|manifest| manifest.id == "qwen"),
        &config,
        Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
    )
    .expect("session");

    session.start_turn("turn-1", "go", None).expect("enqueue");
    sink.wait("turn end", "turn.completed", 1);
    let row = |description: &str| {
        let events = sink.events();
        let item = events
            .iter()
            .find(|event| event["payload"]["args"]["description"] == description)
            .unwrap_or_else(|| panic!("no {description}: {events:?}"))["itemId"]
            .clone();
        item
    };
    let (first, second) = (row("t1"), row("t2"));
    let ended = |item: &Value| {
        sink.events()
            .into_iter()
            .find(|event| event["type"] == "item.completed" && event["itemId"] == *item)
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    let (paused, reported) = loop {
        if let (Some(paused), Some(reported)) = (ended(&first), ended(&second)) {
            break (paused, reported);
        }
        assert!(std::time::Instant::now() < deadline, "{:?}", sink.events());
        std::thread::sleep(std::time::Duration::from_millis(10));
    };
    assert_eq!(paused["payload"]["result"], "needs approval");
    assert_eq!(paused["payload"]["status"], "success");
    assert_eq!(reported["payload"]["result"], "Found it.");
    assert_eq!(paused["payload"]["subAgentStatus"], "paused");
    assert_eq!(
        paused["payload"]["progress"],
        json!({ "description": "grep todo", "lastToolName": "grep", "summary": "Scouting",
            "tokens": 40, "toolUses": 2, "durationMs": 1200, "stepCount": 2 })
    );
    let goals: Vec<Value> = sink
        .events()
        .into_iter()
        .filter(|event| {
            event["itemId"]
                .as_str()
                .is_some_and(|item| item.starts_with("goal-"))
        })
        .map(|event| event["payload"]["status"].clone())
        .filter(Value::is_string)
        .collect();
    // Paused only after the last background task, not after the first.
    assert_eq!(goals, [json!("active"), json!("paused")]);
    assert_eq!(sink.count("error"), 0);
    drop(session);
}
