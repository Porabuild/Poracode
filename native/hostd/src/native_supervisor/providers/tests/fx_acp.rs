//! A scripted fx agent: its settings, envelopes, notices and approvals reach
//! the host in the shared shape.

use serde_json::Map;

use super::super::*;
use crate::native_supervisor::ExecdClientConfig;

/// Lists a `provider` select ahead of the model, as fx does, in every place it
/// reports its options.
const AGENT: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 's1', update } });
const chunk = (messageId, text) =>
  update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });
const output = (toolCallId, value, status = 'completed') =>
  update({ sessionUpdate: 'tool_call_update', toolCallId, status,
    content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(value) } }] });
const current = { model: 'spacexai/grok-4.7', effort: 'low', fast: 'false' };
const select = (id, category, values) => ({
  id, category, type: 'select', currentValue: current[id],
  options: values.map((value) => ({ value, name: value })),
});
const options = () => [
  { id: 'provider', category: 'model', type: 'select', currentValue: 'gateway',
    options: [{ value: 'gateway', name: 'Vercel AI Gateway' }] },
  select('model', 'model', ['anthropic/claude-sonnet-5.5', 'anthropic/claude-opus-5.5',
    'spacexai/grok-4.7']),
  select('effort', 'thought_level', ['low', 'high']),
  select('fast', 'model_config', ['false', 'true']),
];
const calls = [];
let prompt;
lines.on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1', configOptions: options() } });
  } else if (method === 'session/set_config_option') {
    calls.push(`${params.configId}=${params.value}`);
    current[params.configId] = params.value;
    send({ id, result: { configOptions: options() } });
  } else if (method === 'session/prompt') {
    prompt = id;
    chunk('n1', '[context] budget notice  ');
    chunk('m1', 'first');
    chunk('n2', '[context] schema truncated');
    chunk('m1', ' continued');
    chunk('m2', 'second');
    update({ sessionUpdate: 'tool_call', toolCallId: 'sub', name: 'subagent',
      title: 'Subagent · Inspect README', status: 'in_progress',
      rawInput: { action: 'run', task: 'Inspect README closely' } });
    output('sub', { ok: true, result: '3 lines.', error_code: null });
    update({ sessionUpdate: 'tool_call', toolCallId: 'mcp', name: 'mcp_fx-smoke_echo',
      title: 'echo', status: 'in_progress',
      _meta: { fx: { toolCall: { mcp: { server: 'fx-smoke', tool: 'echo' } } } } });
    output('mcp', { server: 'fx-smoke', tool: 'echo',
      result: { content: [{ type: 'text', text: 'echo: RAW3' }] } });
    send({ id: 'ask', method: 'session/request_permission', params: {
      sessionId: 's1',
      toolCall: { toolCallId: 'edit', name: 'write_file', title: 'file_mutation', kind: 'edit',
        rawInput: { path: 'run/build.ts', content: 'x' } },
      options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' }],
    } });
  } else if (id === 'ask') {
    update({ sessionUpdate: 'tool_call', toolCallId: 'denied', title: 'shell', kind: 'execute',
      status: 'in_progress', rawInput: { command: 'rm' } });
    output('denied', { error: { type: 'tool_permission_denied', tool_name: 'shell',
      message: 'Permission denied by user' } }, 'failed');
    chunk('m3', calls.join(' '));
    current.model = 'anthropic/claude-sonnet-5.5';
    update({ sessionUpdate: 'config_option_update', configOptions: options() });
    send({ id: prompt, result: { stopReason: 'end_turn' } });
  }
});
"#;

#[derive(Default)]
struct Seen {
    events: Vec<Value>,
    inventories: Vec<Value>,
    config: Map<String, Value>,
}

#[derive(Default)]
struct Sink(Mutex<Seen>, Condvar);

impl ProviderEventSink for Sink {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.0).events.push(event);
        self.1.notify_all();
    }
    fn on_session_config_options(&self, options: Value) {
        lock_unpoisoned(&self.0).inventories.push(options);
    }
    fn update_config(&self, change: &mut dyn FnMut(&mut Map<String, Value>)) {
        change(&mut lock_unpoisoned(&self.0).config);
    }
}

impl Sink {
    fn wait(&self, kind: &str) -> Value {
        let found = |seen: &Seen| {
            seen.events
                .iter()
                .find(|event| event["type"] == kind)
                .cloned()
        };
        let (seen, result) = self
            .1
            .wait_timeout_while(lock_unpoisoned(&self.0), Duration::from_secs(20), |seen| {
                found(seen).is_none()
            })
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert!(!result.timed_out(), "no {kind}: {:?}", seen.events);
        found(&seen).expect("event")
    }
}

/// The text each assistant item ended up with, in the order they opened.
fn replies(events: &[Value]) -> Vec<String> {
    events
        .iter()
        .filter(|event| event["itemType"] == "assistant_message")
        .map(|item| {
            events
                .iter()
                .filter(|event| {
                    event["type"] == "content.delta" && event["itemId"] == item["itemId"]
                })
                .filter_map(|event| event["delta"].as_str())
                .collect()
        })
        .collect()
}

/// The last payload of the row whose first one matches.
fn row(events: &[Value], name: &str) -> Value {
    let id = &events
        .iter()
        .find(|event| event["type"] == "item.started" && event["payload"]["name"] == name)
        .unwrap_or_else(|| panic!("no row {name}: {events:?}"))["itemId"];
    let mut payload = Map::new();
    for event in events.iter().filter(|event| &event["itemId"] == id) {
        payload.extend(event["payload"].as_object().cloned().unwrap_or_default());
    }
    Value::Object(payload)
}

#[test]
fn fx_traffic_is_normalized_at_the_provider_boundary() {
    let dir = tempfile::tempdir().expect("fixture");
    let script = dir.path().join("agent.js");
    std::fs::write(&script, AGENT).expect("agent script");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let mut config =
        ProviderSessionConfig::new("fx", "thread", dir.path().to_string_lossy().as_ref())
            .with_command_override("node")
            .with_args_override(vec![script.to_string_lossy().into_owned()]);
    config.approval_mode = Some("ask".to_owned());
    let manifests = default_class1_acp_manifests();
    let manifest = manifests.iter().find(|m| m.id == "fx").expect("fx");
    let sink = Arc::new(Sink::default());
    let session = open_acp_session(
        &execd,
        RuntimeLane::Acp,
        Some(manifest),
        &config,
        Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
    )
    .expect("session");

    session
        .start_turn(
            "one",
            "go",
            Some(
                &json!({"model":"anthropic/claude-opus-5.5", "effort":"high",
                "fast":true, "approvalPolicy":"ask"}),
            ),
        )
        .expect("enqueue");
    let request = sink.wait("request.opened");
    assert_eq!(request["payload"]["summary"], "write_file run/build.ts");
    session
        .respond_server_request(
            request["requestId"].as_str().expect("request id"),
            json!({"optionId": "allow_once"}),
        )
        .expect("respond");
    assert_eq!(sink.wait("turn.completed")["state"], "completed");

    let seen = lock_unpoisoned(&sink.0);
    let events = &seen.events;
    for inventory in &seen.inventories {
        let listed: Vec<_> = inventory
            .as_array()
            .expect("inventory")
            .iter()
            .map(|option| (option["id"].as_str(), option["role"].as_str()))
            .collect();
        assert_eq!(
            listed,
            [
                (Some("model"), Some("model")),
                (Some("effort"), Some("effort")),
                (Some("fast"), Some("fast")),
            ]
        );
        assert_eq!(
            inventory[0]["values"][0],
            json!({"value":"anthropic/claude-sonnet-5.5", "group":"anthropic"})
        );
    }
    assert!(seen.inventories.len() >= 2);
    assert_eq!(seen.config["model"], "anthropic/claude-sonnet-5.5");

    assert_eq!(
        replies(events),
        [
            "first continued",
            "second",
            "model=anthropic/claude-opus-5.5 effort=high fast=true",
        ]
    );
    let warnings: Vec<_> = events
        .iter()
        .filter(|event| event["type"] == "warning")
        .map(|event| event["message"].as_str().unwrap_or_default())
        .collect();
    assert_eq!(
        warnings,
        ["[context] budget notice", "[context] schema truncated"]
    );

    let agent = row(events, "Inspect README");
    assert_eq!(agent["isSubAgent"], true);
    assert_eq!(agent["args"]["prompt"], "Inspect README closely");
    assert_eq!(agent["result"], "3 lines.");
    assert_eq!(row(events, "echo")["result"], "echo: RAW3");
    assert_eq!(row(events, "shell")["result"], "Permission denied by user");
}
