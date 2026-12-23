//! Devin pulls the editor's diagnostics over ACP while a turn runs.

use std::fs;

use tempfile::TempDir;

use super::muse_msp::Events;
use super::*;
use crate::native_supervisor::execd_client::ExecdClientConfig;
use crate::native_supervisor::lsp::diagnostics::{Snapshot, Source};
use crate::native_supervisor::sidecar_host::SidecarHostConfig;

/// Asks for diagnostics mid-turn and replies with what it was told.
const AGENT: &str = r#"
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
let offered, prompt;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const { id, method, params } = message;
  if (method === 'initialize') {
    offered = params.clientCapabilities._meta ?? null;
    return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  }
  if (method === 'session/prompt') {
    prompt = id;
    return send({ id: 'd1', method: '_cognition.ai/request_diagnostics', params: {} });
  }
  if (id === 'd1') {
    const text = JSON.stringify({ offered, result: message.result, code: message.error?.code });
    send({ method: 'session/update', params: { sessionId: 's1', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    return send({ id: prompt, result: { stopReason: 'end_turn' } });
  }
  if (id !== undefined) send({ id, result: { sessionId: 's1' } });
});
"#;

/// What the agent reported for a session launched with `source`.
fn pulled(source: Option<Source>) -> Value {
    let dir = TempDir::new().expect("tempdir");
    let script = dir.path().join("agent.js");
    fs::write(&script, AGENT).expect("script");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let mut executor = ProviderExecutor::new(
        execd,
        Arc::new(SidecarManager::new(SidecarHostConfig::new())),
        Arc::new(
            ProviderRuntimeDispatcher::from_manifests(default_class1_acp_manifests())
                .expect("valid default manifests"),
        ),
    );
    if let Some(source) = source {
        executor = executor.with_diagnostics(source);
    }
    let cwd = dir.path().to_string_lossy().into_owned();
    let mut config = ProviderSessionConfig::new("devin", "thread", &cwd)
        .with_command_override("node")
        .with_args_override(vec![script.to_string_lossy().into_owned()]);
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    config.extra = json!({ "projectLocation": { "kind": kind, "path": cwd } });
    let events = Arc::new(Events::default());
    let session = executor
        .open_session(config, events.clone())
        .expect("session");
    session
        .start_turn("one", "go", Some(&json!({})))
        .expect("enqueue");
    assert_eq!(events.turn_ended("one"), "completed");
    let text: String = events
        .all()
        .iter()
        .filter(|event| event["type"] == "content.delta")
        .filter_map(|event| event["delta"].as_str().map(str::to_owned))
        .collect();
    session.close().expect("close");
    serde_json::from_str(&text).unwrap_or_else(|_| unreachable!("{:#?}", events.all()))
}

#[test]
fn a_session_is_offered_and_answered_from_its_own_project() {
    let asked = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&asked);
    let source: Source = Arc::new(move |location| {
        lock_unpoisoned(&seen).push(location.clone());
        Some(Snapshot::default())
    });
    let reply = pulled(Some(source));
    assert_eq!(reply["offered"]["cognition.ai/requestDiagnostics"], true);
    assert_eq!(reply["result"], json!({ "items": [], "truncated": false }));
    let asked = lock_unpoisoned(&asked);
    assert_eq!(asked.len(), 1);
    assert!(asked[0]["path"].is_string(), "{asked:?}");
}

#[test]
fn a_host_without_a_ready_source_says_the_method_is_missing() {
    let reply = pulled(Some(Arc::new(|_| None)));
    assert_eq!(reply["code"], -32601);
    assert!(pulled(None)["offered"]["cognition.ai/requestDiagnostics"].is_null());
}
