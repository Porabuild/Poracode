//! Pi sessions against a scripted `pi --mode rpc`, on every desktop OS.

use std::fs;

use tempfile::TempDir;

use super::muse_msp::Events;
use super::*;
use crate::native_supervisor::execd_client::ExecdClientConfig;
use crate::native_supervisor::sidecar_host::SidecarHostConfig;

/// Session identity and default replies behind a case's own `handle`.
const PRELUDE: &str = r#"
const fs = require('node:fs');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const accept = ({ id, type }, data) =>
  send({ type: 'response', id, command: type, success: true, data });
const event = (type, fields) => send({ type, ...fields });
const text = (delta) =>
  event('message_update', { assistantMessageEvent: { type: 'text_delta', delta } });
const settle = () => { event('agent_end', { messages: [] }); event('agent_settled'); };
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(__filename + '.trace', line + '\n');
  const message = JSON.parse(line);
  if (handle(message)) return;
  if (message.id !== undefined) accept(message, { sessionId: 'p1' });
});
"#;

struct PiHost {
    session: Arc<dyn ProviderSessionHandle>,
    events: Arc<Events>,
    trace: std::path::PathBuf,
    /// Dropping the executor stops its agent processes.
    _executor: ProviderExecutor,
    _dir: TempDir,
}

fn pi_host(handle: &str) -> PiHost {
    let dir = TempDir::new().expect("tempdir");
    let script = dir.path().join("pi-rpc.js");
    fs::write(&script, format!("{handle}\n{PRELUDE}")).expect("script");
    let trace = dir.path().join("pi-rpc.js.trace");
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
    let config = ProviderSessionConfig::new("pi", "thread", dir.path().to_string_lossy().as_ref())
        .with_command_override("node")
        .with_args_override(vec![script.to_string_lossy().into_owned()]);
    let events = Arc::new(Events::default());
    let session = executor
        .open_session(config, events.clone())
        .expect("session");
    PiHost {
        session,
        events,
        trace,
        _executor: executor,
        _dir: dir,
    }
}

impl PiHost {
    fn start(&self, turn_id: &str, prompt: &str) {
        self.session
            .start_turn(turn_id, prompt, None)
            .expect("enqueue");
    }

    fn wait_received(&self, kind: &str) -> Value {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let found = fs::read_to_string(&self.trace)
                .unwrap_or_default()
                .lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .find(|line| line["type"] == kind);
            if let Some(found) = found {
                return found;
            }
            assert!(Instant::now() < deadline, "pi never received {kind}");
            thread::sleep(Duration::from_millis(20));
        }
    }
}

const DIALOG: &str = r#"
function handle(message) {
  if (message.type === 'prompt') {
    accept(message);
    event('agent_start');
    event('extension_ui_request', { id: 'n1', method: 'notify', message: 'Heads up' });
    event('extension_ui_request', {
      id: 'd1', method: 'confirm', title: 'Run it?', message: 'rm -r build',
    });
    return true;
  }
  if (message.type === 'extension_ui_response') { settle(); return true; }
  if (message.type === 'abort') return true;
}
"#;

#[test]
fn an_extension_dialog_is_shown_and_its_answer_reaches_pi() {
    let pi = pi_host(DIALOG);
    pi.start("one", "hello");
    let request = pi.events.of_type("request.opened");
    assert_eq!(request["requestType"], "tool_user_input");
    assert_eq!(
        request["payload"]["details"]["userInputForm"]["questions"][0],
        json!({"id":"d1","header":"Run it?","question":"rm -r build",
            "options":[{"optionId":"yes","label":"yes"},{"optionId":"no","label":"no"}]})
    );
    assert_eq!(pi.events.of_type("warning")["message"], "Heads up");
    let id = request["requestId"].as_str().expect("request id");
    pi.session
        .respond_server_request(id, json!({"answers":{"d1":"yes"}}))
        .expect("answer");
    assert_eq!(pi.events.turn_ended("one"), "completed");
    let reply = pi.wait_received("extension_ui_response");
    assert_eq!(
        reply,
        json!({"type":"extension_ui_response","id":"d1","confirmed":true})
    );
}

#[test]
fn stop_cancels_an_open_extension_dialog() {
    let pi = pi_host(DIALOG);
    pi.start("one", "hello");
    pi.events.of_type("request.opened");
    pi.session.interrupt(Some("one")).expect("stop");
    assert_eq!(pi.events.turn_ended("one"), "cancelled");
    assert_eq!(
        pi.wait_received("extension_ui_response"),
        json!({"type":"extension_ui_response","id":"d1","cancelled":true})
    );
}

#[test]
fn a_retried_run_settles_only_when_pi_says_so() {
    let pi = pi_host(
        r#"
function handle(message) {
  if (message.type !== 'prompt') return false;
  accept(message);
  event('agent_start');
  event('message_end', {
    message: { role: 'assistant', stopReason: 'error', errorMessage: 'overloaded' },
  });
  event('agent_end', { messages: [], willRetry: true });
  event('auto_retry_start', { errorMessage: 'overloaded' });
  setTimeout(() => {
    event('agent_start');
    text('second try');
    event('message_end', { message: { role: 'assistant', stopReason: 'stop' } });
    settle();
  }, 100);
  return true;
}
"#,
    );
    pi.start("one", "hello");
    assert_eq!(pi.events.turn_ended("one"), "completed");
    assert!(
        pi.events
            .all()
            .iter()
            .any(|event| event["delta"] == "second try")
    );
}

#[test]
fn a_failed_run_and_a_command_without_a_run_both_settle() {
    let pi = pi_host(
        r#"
function handle(message) {
  if (message.type !== 'prompt') return false;
  accept(message);
  if (message.message === '/reload') return true;
  event('agent_start');
  event('auto_retry_end', { success: false, finalError: 'out of retries' });
  settle();
  return true;
}
"#,
    );
    pi.start("one", "hello");
    assert_eq!(pi.events.turn_ended("one"), "failed");
    assert_eq!(pi.events.of_type("error")["message"], "out of retries");
    pi.start("two", "/reload");
    assert_eq!(pi.events.turn_ended("two"), "completed");
}

#[test]
fn a_dialog_does_not_outlive_the_pi_process() {
    let pi = pi_host(
        r#"
function handle(message) {
  if (message.type === 'prompt') {
    accept(message);
    event('agent_start');
    event('extension_ui_request', { id: 'd1', method: 'input', title: 'Name?' });
    setTimeout(() => process.exit(1), 100);
    return true;
  }
}
"#,
    );
    pi.start("one", "hello");
    let request = pi.events.of_type("request.opened");
    let resolved = pi.events.of_type("request.resolved");
    assert_eq!(resolved["requestId"], request["requestId"]);
    assert_eq!(resolved["outcome"], "cancelled");
}

#[test]
fn a_dialog_is_withdrawn_at_its_deadline_and_the_command_goes_on() {
    let pi = pi_host(
        r#"
function handle(message) {
  if (message.type === 'prompt') {
    accept(message);
    event('extension_ui_request', { id: 'd1', method: 'input', title: 'Name?', timeout: 1800 });
    return true;
  }
  if (message.type === 'extension_ui_response') {
    // Longer than a poll, well inside the time a command may stay silent.
    setTimeout(() => { event('agent_start'); text('went on'); settle(); }, 200);
    return true;
  }
}
"#,
    );
    pi.start("one", "/ask");
    let request = pi.events.of_type("request.opened");
    let resolved = pi.events.of_type("request.resolved");
    assert_eq!(resolved["requestId"], request["requestId"]);
    assert_eq!(resolved["outcome"], "cancelled");
    assert_eq!(pi.events.turn_ended("one"), "completed");
    assert_eq!(
        pi.wait_received("extension_ui_response"),
        json!({"type":"extension_ui_response","id":"d1","cancelled":true})
    );
    assert!(
        pi.events
            .all()
            .iter()
            .any(|event| event["delta"] == "went on")
    );
}

#[test]
fn a_command_pi_handled_itself_ends_at_once_and_leaves_no_run_to_wait_for() {
    let pi = pi_host(
        r#"
function handle(message) {
  if (message.type !== 'prompt') return false;
  accept(message, { disposition: message.message === '/reload' ? 'handled' : 'started' });
  if (message.message === '/reload') return true;
  event('agent_start');
  event('agent_end', { messages: [] });
  setTimeout(() => {
    event('agent_start');
    text('queued work');
    event('agent_end', { messages: [] });
    event('agent_settled', { aborted: true });
  }, 2000);
  return true;
}
"#,
    );
    let started = Instant::now();
    pi.start("one", "/reload");
    assert_eq!(pi.events.turn_ended("one"), "completed");
    assert!(started.elapsed() < Duration::from_millis(1400));
    pi.start("two", "hello");
    // An announced run is over only once it settles, however long it is silent.
    assert_eq!(pi.events.turn_ended("two"), "cancelled");
    assert!(
        pi.events
            .all()
            .iter()
            .any(|event| event["delta"] == "queued work")
    );
}

#[test]
fn tool_rows_say_what_the_tool_did_and_show_its_result() {
    let pi = pi_host(
        r#"
function handle(message) {
  if (message.type !== 'prompt') return false;
  accept(message);
  event('agent_start');
  const run = (toolCallId, toolName, args, result, isError = false) => {
    event('tool_execution_start', { toolCallId, toolName, args });
    event('tool_execution_end', { toolCallId, toolName, result, isError });
  };
  const said = (value) => ({ content: [{ type: 'text', text: value }] });
  const picture = { content: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }] };
  const app = { content: [{ type: 'resource', resource: {
    uri: 'ui://fixture/chart', mimeType: 'text/html;profile=mcp-app', text: '<h1>Chart</h1>',
  } }] };
  run('edit', 'edit', { path: 'a.txt' }, said('edited'));
  run('shot', 'read', { path: 'shot.png' }, picture);
  run('own', 'read', { path: '/home/u/.poracode/attachments/t/shot.png' }, picture);
  run('app', 'mcp__charts__draw', {}, { ...said('a chart'), details: app });
  run('agent', 'mcp__crossagents__spawn_agent', {}, said('started'), true);
  event('tool_execution_start', { toolCallId: 'sh', toolName: 'bash', args: { command: 'x' } });
  event('tool_execution_update', { toolCallId: 'sh', toolName: 'bash', partialResult: said('half') });
  event('tool_execution_end', { toolCallId: 'sh', toolName: 'bash', result: said('whole') });
  settle();
  return true;
}
"#,
    );
    pi.start("one", "hello");
    assert_eq!(pi.events.turn_ended("one"), "completed");
    let all = pi.events.all();
    let rows = |kind: &str| -> Vec<Value> {
        all.iter()
            .filter(|event| event["type"] == kind && !event["payload"]["kind"].is_null())
            .cloned()
            .collect()
    };
    let started = rows("item.started");
    let ended = rows("item.completed");
    let kinds: Vec<_> = started.iter().map(|row| &row["payload"]["kind"]).collect();
    assert_eq!(kinds, ["edit", "read", "read", "other", "other", "execute"]);
    assert_eq!(ended.len(), started.len());
    assert_eq!(ended[0]["payload"]["result"], "edited");
    assert_eq!(
        ended[1]["payload"]["images"],
        json!(["data:image/png;base64,AAAA"])
    );
    assert!(ended[2]["payload"]["images"].is_null());
    assert_eq!(started[3]["itemType"], "mcp_tool_call");
    assert_eq!(started[3]["payload"]["serverId"], "charts");
    assert_eq!(
        ended[3]["payload"]["result"]["content"][0]["resource"]["uri"],
        "ui://fixture/chart"
    );
    assert_eq!(ended[4]["payload"]["isSubAgent"], true);
    assert_eq!(ended[4]["payload"]["isCrossagent"], true);
    assert_eq!(ended[4]["payload"]["status"], "error");
    assert_eq!(rows("item.updated")[0]["payload"]["result"], "half");
    assert_eq!(ended[5]["payload"]["result"], "whole");
}

#[test]
fn pi_commands_are_published_at_start_and_again_after_a_run() {
    let pi = pi_host(
        r#"
let runs = 0;
function handle(message) {
  if (message.type === 'get_commands') {
    accept(message, { commands: [
      { name: 'deploy', description: 'Ship it', source: 'extension' },
      { description: 'nameless' },
      ...(runs ? [{ name: 'skill:late', description: '' }] : []),
    ] });
    return true;
  }
  if (message.type !== 'prompt') return false;
  runs += 1;
  accept(message);
  event('agent_start');
  settle();
  return true;
}
"#,
    );
    let deploy = json!({"id":"deploy","label":"deploy \u{2014} Ship it","description":"Ship it"});
    assert_eq!(pi.events.latest_commands(), Some(json!([deploy.clone()])));
    pi.start("one", "hello");
    assert_eq!(pi.events.turn_ended("one"), "completed");
    assert_eq!(
        pi.events.latest_commands(),
        Some(json!([deploy, {"id":"skill:late","label":"skill:late"}]))
    );
}
