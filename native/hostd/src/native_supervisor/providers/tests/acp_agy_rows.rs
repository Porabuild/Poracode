//! A scripted `agy` whose tool names, paths, goal markers and file reads need
//! the provider's reading before the transcript can show them.

use super::super::*;
use super::acp_bypass_launch::{Sink, said};
use crate::native_supervisor::ExecdClientConfig;

const AGENT: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 's1', update } });
const say = (text) =>
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const call = (toolCallId, more) => update({ sessionUpdate: 'tool_call', toolCallId, ...more });
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1' } });
  } else if (method === 'session/prompt') {
    call('r', { title: 'File /E:/a.txt', kind: 'read', status: 'in_progress',
      locations: [{ path: '/E:/a.txt' }] });
    say('Read it. <!-- GOAL_');
    say('COMPLETE -->Bye.');
    call('m', { name: 'mcp_crossagents_run', title: 'Run mcp_crossagents_run',
      kind: 'other', status: 'completed', rawInput: { toolSummary: 'Delegate' } });
    call('w', { name: 'call_mcp_tool', title: 'MCP Tool fetch', kind: 'other',
      status: 'completed',
      rawInput: { ServerName: 'docs', ToolName: 'fetch', Arguments: { id: 1 } } });
    call('c', { name: 'run_command', title: 'Run make', kind: 'execute',
      status: 'in_progress', rawInput: { CommandLine: 'make all' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'c', status: 'completed',
      rawOutput: { output: 'built', exit_code: 2 } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'r', status: 'completed' });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
"#;

/// A launch `agy` closes at once, then a call of the sub-agent it started.
const LAUNCH: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 's1', update } });
const call = (toolCallId, more) => update({ sessionUpdate: 'tool_call', toolCallId, ...more });
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1' } });
  } else if (method === 'session/prompt') {
    call('s1:2', { title: 'Run invoke_subagent', kind: 'other', status: 'in_progress',
      rawInput: { Subagents: [{ Role: 'Scout', TypeName: 'research', Prompt: 'look' }] } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 's1:2', status: 'completed',
      rawOutput: 'Created the following subagent: ...' });
    call('child-conversation:1', { title: 'Run list_dir', name: 'list_dir', kind: 'other',
      status: 'completed' });
    call('s1:3', { title: 'Run view', name: 'view', kind: 'other', status: 'completed' });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
"#;

/// The events of one turn against `agent`.
fn turn(agent: &str, prompt: &str) -> Arc<Sink> {
    let dir = tempfile::tempdir().expect("fixture");
    let script = dir.path().join("agent.js");
    std::fs::write(&script, agent).expect("agent script");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let home = dir.path().to_string_lossy().into_owned();
    let mut config = ProviderSessionConfig::new("antigravity", "thread", &home)
        .with_command_override("node")
        .with_args_override(vec![script.to_string_lossy().into_owned()]);
    // Transcripts are looked for here, never in the real home.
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

    session.start_turn("turn-1", prompt, None).expect("enqueue");
    sink.wait("turn end", "turn.completed", 1);
    sink
}

#[test]
fn goals_reads_and_tool_names_reach_the_transcript() {
    let sink = turn(AGENT, "/goal ship it");

    let all = |kind: &str| -> Vec<Value> {
        (1..=sink.count(kind))
            .map(|nth| sink.wait(kind, kind, nth))
            .collect()
    };
    let started = all("item.started");
    let goal = started
        .iter()
        .find(|event| event["itemType"] == "goal")
        .expect("goal card");
    assert_eq!(goal["payload"]["objective"], "ship it", "{goal}");
    assert!(
        all("item.updated")
            .iter()
            .any(|event| event["payload"]["status"] == "complete"),
        "goal finished"
    );
    let text: String = all("content.delta")
        .iter()
        .filter_map(|event| event["delta"].as_str().map(str::to_owned))
        .collect();
    assert_eq!(text, "Read it. Bye.");
    assert_eq!(said(&sink, 1), "Read it. ");

    let named = |name: &str| {
        started
            .iter()
            .find(|event| event["payload"]["name"] == name)
            .unwrap_or_else(|| panic!("no {name}: {started:?}"))
            .clone()
    };
    let read = named("File E:/a.txt");
    assert_eq!(read["payload"]["locations"][0]["path"], "E:/a.txt");
    let reads: Vec<Value> = all("item.completed")
        .into_iter()
        .filter(|event| event["itemId"] == read["itemId"])
        .collect();
    assert_eq!(reads.len(), 1, "{reads:?}");
    assert_eq!(reads[0]["payload"]["status"], "success");

    assert_eq!(
        named("mcp__crossagents__run")["payload"]["title"],
        "Delegate"
    );
    assert_eq!(
        named("mcp__docs__fetch")["payload"]["args"],
        json!({ "id": 1 })
    );
    let command = started
        .iter()
        .find(|event| event["itemType"] == "command_execution")
        .expect("command row");
    assert_eq!(command["payload"]["command"], "make all");
    let finished = all("item.completed")
        .into_iter()
        .find(|event| event["itemId"] == command["itemId"])
        .expect("command finished");
    assert_eq!(finished["payload"]["result"], "built", "{finished}");
    assert_eq!(finished["payload"]["exitCode"], 2);
    // The read finished when the agent spoke, not when `agy` got to saying so.
    let events = sink.events();
    let at = |found: &dyn Fn(&Value) -> bool| events.iter().position(found);
    assert!(
        at(&|event| event["type"] == "item.completed" && event["itemId"] == read["itemId"])
            < at(&|event| event["delta"] == "Bye."),
        "{events:?}"
    );
}

#[test]
fn a_launched_sub_agent_keeps_its_row_and_its_calls() {
    let sink = turn(LAUNCH, "scout");
    let events = sink.events();
    let row = |name: &str| {
        events
            .iter()
            .find(|event| event["type"] == "item.started" && event["payload"]["name"] == name)
            .unwrap_or_else(|| panic!("no {name}: {events:?}"))
    };
    let launch = row("Scout");
    assert_eq!(launch["itemType"], "tool_call", "{launch}");
    assert_eq!(launch["payload"]["isSubAgent"], true);
    assert_eq!(launch["payload"]["args"]["subagent_type"], "research");
    assert_eq!(launch["payload"]["args"]["prompt"], "look");
    assert_eq!(row("list_dir")["parentItemId"], launch["itemId"]);
    assert!(row("view").get("parentItemId").is_none());
    let position = |found: &dyn Fn(&Value) -> bool| events.iter().position(found);
    let closed =
        position(&|event| event["type"] == "item.completed" && event["itemId"] == launch["itemId"]);
    let child = position(&|event| event["parentItemId"] == launch["itemId"]);
    assert!(child < closed, "{events:?}");
}
