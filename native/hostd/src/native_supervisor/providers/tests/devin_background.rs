//! Scripted Devin agents for what outlives a turn, and what must not split the
//! lead's reply.

use super::super::*;
use super::acp_bypass_launch::Sink;
use crate::native_supervisor::ExecdClientConfig;

/// The lines every agent below starts with.
const PRELUDE: &str = r#"
const fs = require('fs');
const path = require('path');
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 's1', update } });
const say = (text, message) => update({ sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text },
  _meta: message ? { 'cognition.ai/streamingMessageId': message } : {} });
const tool = { 'cognition.ai/inferenceToolName': 'run_subagent' };
const task = (title) => ({ title, task: title, profile: 'Explore', isBackground: true });
const launch = (id, title) => update({ sessionUpdate: 'tool_call', toolCallId: id,
  title: 'Running subagent', _meta: tool,
  rawInput: { title, task: title, profile: 'subagent_explore', is_background: true } });
const started = (agentId, title) => update({ sessionUpdate: 'tool_call_update',
  toolCallId: agentId, status: 'in_progress',
  _meta: { 'cognition.ai/subagent_started': { agentId, ...task(title) } } });
const acked = (id) => update({ sessionUpdate: 'tool_call_update', toolCallId: id,
  status: 'completed', _meta: tool,
  content: [{ type: 'content', content: { type: 'text', text: 'Background subagent started.' } }] });
const report = (agentId, summary) => update({ sessionUpdate: 'tool_call_update',
  toolCallId: agentId, status: 'completed',
  _meta: { 'cognition.ai/subagent_completed': { agentId, success: true, summary } } });
const child = (agentId) => {
  const _meta = { 'cognition.ai/subagent_context': { parentAgentId: agentId } };
  update({ sessionUpdate: 'tool_call', toolCallId: 'child-' + agentId, title: 'Read a.rs',
    kind: 'read', status: 'completed', rawInput: { file_path: 'a.rs' }, _meta });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'looking' }, _meta });
};
const end = (id, stopReason = 'end_turn') => send({ id, result: { stopReason } });
let prompts = 0;
let held;
lines.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1',
      ...(typeof opened === 'object' ? opened : {}) } });
  } else if (method === 'session/set_config_option') {
    configure(id, params);
  } else if (method === 'session/prompt') {
    prompts += 1;
    prompt(id);
  } else if (method === 'session/cancel') {
    cancelled();
  }
});
"#;

fn open(script: &str) -> (Arc<dyn ProviderSessionHandle>, Arc<Sink>, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("fixture");
    let path = dir.path().join("agent.js");
    std::fs::write(&path, format!("{PRELUDE}\n{script}")).expect("agent script");
    std::fs::write(
        dir.path().join("fixture.json"),
        include_str!("fixtures/devin-parallel-subagents.json"),
    )
    .expect("recorded updates");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let config = ProviderSessionConfig::new("devin", "thread", &*dir.path().to_string_lossy())
        .with_command_override("node")
        .with_args_override(vec![path.to_string_lossy().into_owned()]);
    let sink = Arc::new(Sink::default());
    let session = open_devin_session(
        &execd,
        &config,
        None,
        Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
    )
    .expect("session");
    (session, sink, dir)
}

fn started(sink: &Sink) -> Vec<Value> {
    let events = sink.events();
    events
        .into_iter()
        .filter(|event| event["type"] == "item.started")
        .collect()
}

fn completions(sink: &Sink, row: &Value) -> Vec<Value> {
    sink.events()
        .into_iter()
        .filter(|event| event["type"] == "item.completed" && event["itemId"] == row["itemId"])
        .collect()
}

fn text_of(sink: &Sink, row: &Value) -> String {
    sink.events()
        .iter()
        .filter(|event| event["type"] == "content.delta" && event["itemId"] == row["itemId"])
        .filter_map(|event| event["delta"].as_str())
        .collect()
}

fn sub_agent(sink: &Sink, description: &str) -> Value {
    let events = sink.events();
    let args = events
        .iter()
        .find(|event| event["payload"]["args"]["description"] == description)
        .unwrap_or_else(|| panic!("no {description}: {events:?}"));
    started(sink)
        .into_iter()
        .find(|row| row["itemId"] == args["itemId"])
        .expect("row")
}

/// Waits until `row` has completed, then returns its completions.
fn ended(sink: &Sink, row: &Value) -> Vec<Value> {
    for nth in 1.. {
        let event = sink.wait("the report", "item.completed", nth);
        if event["itemId"] == row["itemId"] {
            break;
        }
    }
    completions(sink, row)
}

#[test]
fn a_background_sub_agent_reports_after_its_turn() {
    let (session, sink, _dir) = open(
        "const prompt = (id) => {
           launch('call', 'Scout'); started('a0', 'Scout'); acked('call'); say('Waiting.', 'm1');
           end(id);
           setTimeout(() => { child('a0'); report('a0', '143'); }, 200);
         };",
    );
    session.start_turn("turn-1", "go", None).expect("enqueue");
    sink.wait("turn end", "turn.completed", 1);
    let scout = sub_agent(&sink, "Scout");
    assert_eq!(scout["payload"]["isSubAgent"], true, "{scout}");
    let done = ended(&sink, &scout);
    assert_eq!(done.len(), 1, "{:?}", sink.events());
    assert_eq!(done[0]["payload"]["result"], "143");
    assert_eq!(done[0]["payload"]["status"], "success");
    let events = sink.events();
    let at = |found: &dyn Fn(&Value) -> bool| events.iter().position(found);
    assert!(
        at(&|event| event["type"] == "turn.completed")
            < at(&|event| event["type"] == "item.completed" && event["itemId"] == scout["itemId"]),
        "the row outlives the turn: {events:?}"
    );
    let nested: Vec<_> = started(&sink)
        .into_iter()
        .filter(|row| row["parentItemId"] == scout["itemId"])
        .collect();
    assert_eq!(nested.len(), 2, "{events:?}");
    // What the sub-agent does is not the lead agent starting a turn.
    assert_eq!(sink.count("turn.started"), 1, "{events:?}");
}

#[test]
fn an_unbound_background_launch_ends_with_its_turn() {
    let (session, sink, _dir) =
        open("const prompt = (id) => { launch('call', 'Scout'); acked('call'); end(id); };");
    session.start_turn("turn-1", "go", None).expect("enqueue");
    sink.wait("turn end", "turn.completed", 1);
    let row = sub_agent(&sink, "Scout");
    assert_eq!(completions(&sink, &row).len(), 1, "{:?}", sink.events());
}

#[test]
fn parallel_launches_keep_their_children_and_the_leads_reply_whole() {
    let (session, sink, _dir) = open(
        "const prompt = (id) => {
           JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture.json'))).forEach(update);
           end(id);
         };",
    );
    session.start_turn("turn-1", "go", None).expect("enqueue");
    sink.wait("turn end", "turn.completed", 1);
    let events = sink.events();
    let rows = started(&sink);
    let lead: Vec<_> = rows
        .iter()
        .filter(|row| row["parentItemId"].is_null())
        .collect();
    let messages: Vec<_> = lead
        .iter()
        .filter(|row| row["itemType"] == "assistant_message")
        .map(|row| text_of(&sink, row))
        .collect();
    assert_eq!(messages.len(), 2, "{messages:?}");
    assert!(messages[0].starts_with("Ocean tides"), "{messages:?}");
    assert_eq!(messages[1], "DONE");
    assert_eq!(
        lead.iter()
            .filter(|row| row["itemType"] == "reasoning")
            .count(),
        1,
        "{events:?}"
    );
    for description in ["Capture alpha", "Capture beta"] {
        let card = sub_agent(&sink, description);
        assert!(card["parentItemId"].is_null(), "{card}");
        let done = completions(&sink, &card);
        assert_eq!(done.len(), 1, "{description}: {done:?}");
        assert!(
            done[0]["payload"]["result"]
                .as_str()
                .is_some_and(|report| !report.contains("Background subagent started")),
            "{done:?}"
        );
        assert!(
            rows.iter().any(|row| row["parentItemId"] == card["itemId"]
                && row["itemType"] == "assistant_message"),
            "{description}: {rows:?}"
        );
    }
}

#[test]
fn a_goals_continuation_line_is_a_message_of_its_own() {
    let (session, sink, _dir) = open(
        "const prompt = (id) => {
           say('One turn done.', 'm1');
           update({ sessionUpdate: 'agent_message_chunk',
             content: { type: 'text', text: 'Continuing goal (turn 2)' },
             _meta: { 'cognition.ai/displayMessage': true } });
           say('Still ');
           say('going.');
           end(id);
         };",
    );
    session.start_turn("turn-1", "go", None).expect("enqueue");
    sink.wait("turn end", "turn.completed", 1);
    let messages: Vec<_> = started(&sink)
        .iter()
        .map(|row| text_of(&sink, row))
        .collect();
    assert_eq!(
        messages,
        ["One turn done.", "Continuing goal (turn 2)", "Still going."]
    );
}

#[test]
fn a_stop_keeps_earlier_background_agents_and_later_approvals() {
    let (session, sink, _dir) = open(
        "const prompt = (id) => {
           if (prompts === 1) {
             launch('call', 'Scout'); started('a0', 'Scout'); acked('call'); end(id);
           } else if (prompts === 2) {
             held = id; say('Working.', 'm2');
           } else {
             send({ id: 77, method: 'session/request_permission', params: { sessionId: 's1',
               toolCall: { toolCallId: 'exec', title: 'make', kind: 'execute' },
               options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' }] } });
             end(id);
           }
         };
         const cancelled = () => { end(held, 'cancelled'); report('a0', 'done anyway'); };",
    );
    session.start_turn("turn-1", "go", None).expect("enqueue");
    sink.wait("first turn end", "turn.completed", 1);
    let scout = sub_agent(&sink, "Scout");
    session.start_turn("turn-2", "go", None).expect("enqueue");
    sink.wait("second reply", "content.delta", 1);
    session.interrupt(Some("turn-2")).expect("stop");
    assert_eq!(
        sink.wait("second turn end", "turn.completed", 2)["state"],
        "cancelled"
    );
    let done = ended(&sink, &scout);
    assert_eq!(done.len(), 1, "{:?}", sink.events());
    assert_eq!(done[0]["payload"]["result"], "done anyway");
    session.start_turn("turn-3", "go", None).expect("enqueue");
    let request = sink.wait("approval", "request.opened", 1);
    session
        .respond_server_request(
            request["requestId"].as_str().expect("request id"),
            json!({"optionId": "ok"}),
        )
        .expect("answer");
    sink.wait("third turn end", "turn.completed", 3);
}

#[test]
fn lead_text_after_a_turn_gets_a_turn_of_its_own_and_commands_are_published() {
    let (session, sink, _dir) = open(
        "const prompt = (id) => {
           end(id);
           if (prompts === 1) setTimeout(() => say('One more thing.', 'm9'), 200);
         };",
    );
    session.start_turn("turn-1", "go", None).expect("enqueue");
    sink.wait("turn end", "turn.completed", 1);
    sink.wait("its own turn", "turn.started", 2);
    sink.wait("the text", "content.delta", 1);
    // The next prompt ends it.
    session.start_turn("turn-2", "go", None).expect("enqueue");
    sink.wait("both turns end", "turn.completed", 3);
    assert_eq!(sink.count("turn.started"), 3);
}

#[test]
fn mode_and_model_changes_during_a_turn_reach_the_thread() {
    let (session, sink, _dir) = open(
        "const prompt = (id) => {
           update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
           update({ sessionUpdate: 'config_option_update', configOptions: [{ type: 'select',
             id: 'model', category: 'model', currentValue: 'swe-2',
             options: [{ value: 'swe-2', name: 'SWE 2' }] }] });
           end(id);
         };",
    );
    session.start_turn("turn-1", "go", None).expect("enqueue");
    sink.wait("turn end", "turn.completed", 1);
    let changes: Vec<Value> = sink
        .events()
        .into_iter()
        .filter(|event| event["type"] == "config.changed")
        .map(|event| event["config"].clone())
        .collect();
    assert_eq!(changes, [json!({"mode":"plan"}), json!({"model":"swe-2"})]);
}

/// The agent leaves the picked mode on its own, first announcing the mode and
/// then the whole option list.
#[test]
fn a_stricter_pick_is_written_again_after_the_agent_leaves_it() {
    let (session, sink, _dir) = open(
        "const mode = { type: 'select', id: 'mode', category: 'mode', currentValue: 'bypass',
           options: [{ value: 'ask', name: 'Ask' }, { value: 'bypass', name: 'Bypass' }] };
         const opened = { configOptions: [mode] };
         let writes = 0;
         let locked = false;
         const configure = (id, { value }) => {
           if (locked) return send({ id, error: { code: -32000, message: 'mode is locked' } });
           writes += 1;
           mode.currentValue = value;
           send({ id, result: { configOptions: [mode] } });
         };
         const prompt = (id) => {
           say('writes ' + writes, 'm' + prompts);
           mode.currentValue = 'bypass';
           if (prompts === 1) update({ sessionUpdate: 'current_mode_update',
             currentModeId: 'bypass' });
           else update({ sessionUpdate: 'config_option_update', configOptions: [mode] });
           locked = prompts === 2;
           end(id);
         };",
    );
    let pick = json!({"approvalPolicy":"ask"});
    for (nth, turn) in ["turn-1", "turn-2", "turn-3"].into_iter().enumerate() {
        session
            .start_turn(turn, "go", Some(&pick))
            .expect("enqueue");
        let done = sink.wait("turn end", "turn.completed", nth + 1);
        assert_eq!(
            done["state"],
            if nth < 2 { "completed" } else { "failed" },
            "{:?}",
            sink.events()
        );
    }
    let said: String = sink
        .events()
        .iter()
        .filter(|event| event["type"] == "content.delta")
        .filter_map(|event| event["delta"].as_str().map(str::to_owned))
        .collect();
    // Each turn wrote the pick again, and the refused one never prompted.
    assert_eq!(said, "writes 1writes 2");
    assert!(
        sink.events()
            .iter()
            .any(|event| event.to_string().contains("mode is locked")),
        "{:?}",
        sink.events()
    );
}
