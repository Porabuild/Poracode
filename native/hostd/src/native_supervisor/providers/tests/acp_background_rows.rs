//! Rows of work that goes on after the turn that started it, and Grok's
//! server-side web search.

use super::super::*;
use super::acp_bypass_launch::Sink;
use crate::native_supervisor::ExecdClientConfig;

const AGENT: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 's1', update } });
const call = (toolCallId, more) => update({ sessionUpdate: 'tool_call', toolCallId, ...more });
const end = (toolCallId, more) =>
  update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', ...more });
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1' } });
  } else if (method === 'session/prompt') {
    call('w', { title: 'Web search:', status: 'in_progress',
      rawInput: { variant: 'WebSearch', backend: true } });
    end('w', { rawOutput: { action: { type: 'search', query: 'rust',
      sources: [{ url: 'https://example.com/a' }] } } });
    call('a', { title: 'spawn_subagent', status: 'in_progress',
      rawInput: { description: 'Scout', background: true } });
    const extended = update => send({method: '_x.ai/session_notification', params: {sessionId: 's1', update}});
    extended({ sessionUpdate: 'subagent_spawned', child_session_id: 'c1', description: 'Scout' });
    end('a', { rawOutput: 'started' });
    send({ id, result: { stopReason: 'end_turn', _meta: {usage: {
      inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheCreationTokens: 2, costUsdTicks: 5000000000
    }} } });
    setTimeout(() => extended({ sessionUpdate: 'subagent_finished', child_session_id: 'c1',
      status: 'completed', output: 'Found it' }), 200);
  }
});
"#;

/// Qwen's background agent: the launch ends at once, the outcome comes with a
/// later message.
const QWEN: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 's1', update } });
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1' } });
  } else if (method === 'session/prompt') {
    update({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'Scout', kind: 'other',
      status: 'in_progress', _meta: { toolName: 'agent' },
      rawInput: { description: 'Scout', prompt: 'look' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed',
      _meta: { toolName: 'agent' }, rawOutput: { status: 'background' },
      content: [{ type: 'content', content: { type: 'text', text: 'task_id: t1 (running)' } }] });
    send({ id, result: { stopReason: 'end_turn' } });
    setTimeout(() => update({ sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'It found it.' },
      _meta: { source: 'background_notification_response',
        backgroundTask: { taskId: 't1', status: 'failed' } } }), 200);
  }
});
"#;

/// Kimi names its `Agent` calls in the title and streams the arguments as text.
const KIMI: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 's1', update } });
const text = (value) => [{ type: 'content', content: { type: 'text', text: value } }];
const agent = (toolCallId, title, args, more) => {
  update({ sessionUpdate: 'tool_call', toolCallId, title: 'Agent', status: 'pending',
    content: text('{"descr') });
  update({ sessionUpdate: 'tool_call_update', toolCallId, title, status: 'in_progress',
    content: text(JSON.stringify(args)) });
  update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', ...more });
};
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1' } });
  } else if (method === 'session/prompt') {
    agent('a', 'Launching coder agent: Build', { prompt: 'build' },
      { rawOutput: 'agent_id: x\n\n[summary]\nBuilt it' });
    agent('b', 'Launching background explore agent: Scout', { prompt: 'look' },
      { content: text('task_id: t1\nstatus: running\nautomatic_notification: true') });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
"#;

/// One turn against `agent` on `provider`, returning once it has ended.
fn turn(
    agent: &str,
    provider: &str,
    lane: RuntimeLane,
) -> (Arc<Sink>, Arc<dyn ProviderSessionHandle>, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("fixture");
    let script = dir.path().join("agent.js");
    std::fs::write(&script, agent).expect("agent script");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let config = ProviderSessionConfig::new(provider, "thread", &*dir.path().to_string_lossy())
        .with_command_override("node")
        .with_args_override(vec![script.to_string_lossy().into_owned()])
        // Kimi writes and reads beside its sessions; never the real folder.
        .with_env("KIMI_CODE_HOME", dir.path().to_string_lossy());
    let sink = Arc::new(Sink::default());
    let manifests = default_class1_acp_manifests();
    let session = open_acp_session(
        &execd,
        lane,
        manifests.iter().find(|manifest| manifest.id == provider),
        &config,
        Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
    )
    .expect("session");
    session.start_turn("turn-1", "go", None).expect("enqueue");
    sink.wait("turn end", "turn.completed", 1);
    (sink, session, dir)
}

/// The completions of the row, once `total` rows have completed.
fn ends(sink: &Sink, row: &Value, total: usize) -> Vec<Value> {
    sink.wait("the agent's report", "item.completed", total);
    sink.events()
        .into_iter()
        .filter(|event| event["type"] == "item.completed" && event["itemId"] == row["itemId"])
        .collect()
}

#[test]
fn a_background_sub_agent_reports_into_its_row_after_the_turn() {
    let (sink, _session, _dir) = turn(AGENT, "grok", RuntimeLane::GrokAcp);
    let events = sink.events();
    let row = |name: &str| {
        events
            .iter()
            .find(|event| event["type"] == "item.started" && event["payload"]["name"] == name)
            .unwrap_or_else(|| panic!("no {name}: {events:?}"))
            .clone()
    };
    let usage: Vec<_> = events
        .iter()
        .filter(|event| event["type"] == "usage.spent")
        .collect();
    assert_eq!(usage.len(), 1);
    assert_eq!(usage[0]["usage"]["counterKind"], "per-call");
    assert_eq!(usage[0]["usage"]["tokens"]["cacheWrite"], 2);
    assert_eq!(usage[0]["usage"]["cost"]["amount"], 0.5);
    assert!(!events.iter().any(|e| e["type"] == "context.updated"));
    let search = row("Web search");
    assert_eq!(search["itemType"], "web_search", "{search}");
    assert!(
        events.iter().any(|event| {
            event["itemId"] == search["itemId"]
                && event["payload"]["query"] == "rust"
                && event["payload"]["result"]["contents"][0]["text"] == "https://example.com/a"
        }),
        "{events:?}"
    );

    let scout = row("Scout");
    let ended = ends(&sink, &scout, 2);
    assert_eq!(ended.len(), 1, "{:?}", sink.events());
    assert_eq!(ended[0]["payload"]["result"], "Found it");
    assert_eq!(ended[0]["payload"]["status"], "success");
    let events = sink.events();
    let at = |found: &dyn Fn(&Value) -> bool| events.iter().position(found);
    assert!(
        at(&|event| event["type"] == "turn.completed")
            < at(&|event| event["type"] == "item.completed" && event["itemId"] == scout["itemId"]),
        "the row outlives the turn: {events:?}"
    );
    assert_eq!(sink.count("turn.started"), 1);
}

#[test]
fn a_qwen_background_agent_row_ends_with_its_task() {
    let (sink, _session, _dir) = turn(QWEN, "qwen", RuntimeLane::Acp);
    let scout = sink.wait("agent row", "item.started", 1);
    assert_eq!(scout["payload"]["isSubAgent"], true, "{scout}");
    let ended = ends(&sink, &scout, 1);
    assert_eq!(ended.len(), 1, "{:?}", sink.events());
    assert_eq!(ended[0]["payload"]["status"], "error");
    assert_eq!(ended[0]["payload"]["result"], "It found it.");
    let events = sink.events();
    let at = |found: &dyn Fn(&Value) -> bool| events.iter().position(found);
    assert!(
        at(&|event| event["type"] == "turn.completed")
            < at(&|event| event["type"] == "item.completed" && event["itemId"] == scout["itemId"]),
        "the row outlives the turn: {events:?}"
    );
}

#[test]
fn kimi_agent_calls_are_sub_agent_rows() {
    let (sink, _session, _dir) = turn(KIMI, "kimi", RuntimeLane::Acp);
    let build = sink.wait("first row", "item.started", 1);
    let scout = sink.wait("second row", "item.started", 2);
    for row in [&build, &scout] {
        assert_eq!(row["payload"]["isSubAgent"], true, "{row}");
    }
    let events = sink.events();
    let args = |row: &Value| {
        events
            .iter()
            .filter(|event| event["itemId"] == row["itemId"])
            .rfind(|event| event["payload"]["args"].is_object())
            .map(|event| event["payload"]["args"].clone())
            .expect("arguments")
    };
    assert_eq!(args(&build)["subagent_type"], "coder");
    assert_eq!(args(&build)["description"], "Build");
    assert_eq!(args(&scout)["background"], true);
    assert_eq!(ends(&sink, &build, 1)[0]["payload"]["result"], "Built it");
    assert!(
        !sink
            .events()
            .iter()
            .any(|event| event["type"] == "item.completed" && event["itemId"] == scout["itemId"]),
        "the detached agent is still running: {:?}",
        sink.events()
    );
    assert!(
        !sink
            .events()
            .iter()
            .any(|event| event.to_string().contains("automatic_notification")),
        "the launch receipt is not a result: {:?}",
        sink.events()
    );
}
