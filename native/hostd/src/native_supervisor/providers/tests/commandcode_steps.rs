//! Command Code reports a sub-agent's work only as text on its `agent` call.

use std::fs;

use tempfile::TempDir;

use super::muse_msp::Events;
use super::*;
use crate::native_supervisor::execd_client::ExecdClientConfig;
use crate::native_supervisor::sidecar_host::SidecarHostConfig;

const AGENT: &str = r#"
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (fields) =>
  send({ method: 'session/update', params: { sessionId: 's1', update: fields } });
const progress = (text) => update({
  sessionUpdate: 'tool_call_update', toolCallId: 'a1',
  content: [{ type: 'content', content: { type: 'text', text } }],
});
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'session/prompt') {
    update({ sessionUpdate: 'tool_call', toolCallId: 'a1', title: 'agent', kind: 'other',
      status: 'in_progress', rawInput: { prompt: 'look', model: 'small' } });
    progress('read_file(src/a.rs)');
    progress('grep(TODO)');
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'a1', status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'done' } }] });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  send({ id, result: method === 'initialize'
    ? { protocolVersion: 1, agentCapabilities: {} }
    : { sessionId: 's1' } });
});
"#;

#[test]
fn progress_lines_of_a_sub_agent_become_its_steps() {
    let dir = TempDir::new().expect("tempdir");
    let script = dir.path().join("agent.js");
    fs::write(&script, AGENT).expect("script");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let executor = ProviderExecutor::new(
        execd,
        Arc::new(SidecarManager::new(SidecarHostConfig::new())),
        Arc::new(
            ProviderRuntimeDispatcher::from_manifests(default_class1_acp_manifests())
                .expect("valid default manifests"),
        ),
    );
    let config = ProviderSessionConfig::new(
        "commandcode",
        "thread",
        dir.path().to_string_lossy().as_ref(),
    )
    .with_command_override("node")
    .with_args_override(vec![script.to_string_lossy().into_owned()]);
    let events = Arc::new(Events::default());
    let session = executor
        .open_session(config, events.clone())
        .expect("session");
    session
        .start_turn("one", "go", Some(&json!({})))
        .expect("enqueue");
    assert_eq!(events.turn_ended("one"), "completed");

    let all = events.all();
    let rows: Vec<_> = all
        .iter()
        .filter(|event| event["itemType"] == "tool_call" && event["type"] == "item.started")
        .collect();
    let [agent, first, second] = rows.as_slice() else {
        unreachable!("expected the agent and two steps: {all:#?}");
    };
    assert_eq!(agent["payload"]["isSubAgent"], true);
    assert_eq!(agent["payload"]["args"]["_toolName"], "task");
    assert_eq!(first["parentItemId"], agent["itemId"]);
    assert_eq!(first["payload"]["name"], "read_file(src/a.rs)");
    assert_eq!(second["parentItemId"], agent["itemId"]);

    let done = all
        .iter()
        .find(|event| event["type"] == "item.completed" && event["itemId"] == agent["itemId"])
        .expect("agent finished");
    assert_eq!(done["payload"]["status"], "success");
    assert_eq!(done["payload"]["isSubAgent"], true);
    assert_eq!(
        done["payload"]["progress"],
        json!({"description":"grep(TODO)", "summary":"grep(TODO)",
            "lastToolName":"grep", "toolUses":2, "model":"small"})
    );
}
