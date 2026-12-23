//! A scripted agent that drops a live session and keeps running.

use super::super::*;
use super::acp_bypass_launch::{Sink, said};
use crate::native_supervisor::ExecdClientConfig;

/// Fails the first request that would rebuild the session, then knows nothing
/// of it until it is loaded again. `MODE` picks the step that fails.
const AGENT: &str = r#"
const fs = require('fs');
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const mode = fs.readFileSync(__dirname + '/mode', 'utf8');
let dropped = false;
let alive = true;
let loads = 0;
const options = (current) => [{
  id: 'model', category: 'model', type: 'select', currentValue: current,
  options: [{ value: 'a', name: 'a' }, { value: 'b', name: 'b' }],
}];
const drop = (id) => {
  dropped = true;
  alive = false;
  const data = { details: 'Failed to rebuild agent: received 1000 (OK)' };
  send({ id, error: { code: -32603, message: 'Internal error', data } });
};
lines.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1', configOptions: options('a') } });
  } else if (method === 'session/load') {
    if (mode === 'gone') {
      send({ id, error: { code: -32002, message: 'Session not found' } });
      return;
    }
    alive = true;
    loads += 1;
    send({ id, result: { configOptions: options('a') } });
  } else if (method === 'session/set_config_option') {
    if (mode === 'config' && !dropped) return drop(id);
    send({ id, result: { configOptions: options(params.value) } });
  } else if (method === 'session/prompt') {
    if (mode !== 'config' && !dropped) return drop(id);
    if (!alive) {
      send({ id, error: { code: -32002, message: 'Session not found' } });
      return;
    }
    const content = { type: 'text', text: `answered after ${loads} load` };
    const update = { sessionUpdate: 'agent_message_chunk', content };
    send({ method: 'session/update', params: { sessionId: 's1', update } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
"#;

fn open(mode: &str) -> (Arc<dyn ProviderSessionHandle>, Arc<Sink>, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("fixture");
    let script = dir.path().join("agent.js");
    std::fs::write(&script, AGENT).expect("agent script");
    std::fs::write(dir.path().join("mode"), mode).expect("mode");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let mut config = ProviderSessionConfig::new(
        "antigravity",
        "thread",
        dir.path().to_string_lossy().as_ref(),
    )
    .with_command_override("node")
    .with_args_override(vec![script.to_string_lossy().into_owned()]);
    // Transcripts are looked for here, never in the real home.
    for key in ["HOME", "USERPROFILE"] {
        config
            .env
            .insert(key.to_owned(), dir.path().to_string_lossy().into_owned());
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
    (session, sink, dir)
}

#[test]
fn a_prompt_that_finds_the_session_gone_is_sent_again_after_reloading_it() {
    for (mode, model) in [("prompt", "a"), ("config", "b")] {
        let (session, sink, _dir) = open(mode);
        session
            .start_turn("turn-1", "go", Some(&json!({"model": model})))
            .expect("enqueue");
        assert_eq!(said(&sink, 1), "answered after 1 load", "{mode}");
        let ended = sink.wait("turn end", "turn.completed", 1);
        assert_eq!(ended["state"], "completed", "{mode}");
        assert_eq!(sink.count("turn.started"), 1, "{mode}");
        assert_eq!(sink.count("error"), 0, "{mode}");
    }
}

#[test]
fn a_session_that_cannot_be_reloaded_ends() {
    let (session, sink, _dir) = open("gone");
    session.start_turn("turn-1", "go", None).expect("enqueue");
    let ended = sink.wait("turn end", "turn.completed", 1);
    assert_eq!(ended["state"], "failed");
    assert_eq!(sink.count("error"), 1);
    sink.wait("session end", "session.exited", 1);
}
