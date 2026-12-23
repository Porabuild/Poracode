//! Codex sessions against a scripted app-server. The script runs on Node so
//! the same cases run on every desktop OS.

use std::fs;

use tempfile::TempDir;

use super::*;
use crate::native_supervisor::execd_client::ExecdClientConfig;
use crate::native_supervisor::sidecar_host::SidecarHostConfig;

const WAIT: Duration = Duration::from_secs(20);

/// Handshake and default replies behind a case's own `handle(message, io)`.
const PRELUDE: &str = r#"
const fs = require('node:fs');
const trace = __filename + '.trace';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
let starts = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(trace, line + '\n');
  const message = JSON.parse(line);
  const { id, method, params } = message;
  const io = {
    reply: (result) => send({ jsonrpc: '2.0', id, result }),
    fail: (code, text) => send({ jsonrpc: '2.0', id, error: { code, message: text } }),
    notify: (name, value) => send({ jsonrpc: '2.0', method: name, params: value }),
    ask: (requestId, name, value) =>
      send({ jsonrpc: '2.0', id: requestId, method: name, params: value }),
  };
  if (handle(message, io)) return;
  if (method === 'initialize') {
    io.reply({ userAgent: 'fixture', codexHome: '/tmp', platformFamily: 'unix', platformOs: 'linux' });
  } else if (method === 'thread/start') io.reply({ thread: { id: 't' + ++starts } });
  else if (method === 'thread/resume') io.reply({ thread: { id: params.threadId } });
  else if (method !== undefined && id !== undefined) io.reply({});
});
const turn = (status) => ({ id: 'turn-1', status });
const completeTurn = (io, threadId = 't1') =>
  io.notify('turn/completed', { threadId, turn: turn('completed') });
const beginTurn = (io, threadId = 't1') => {
  io.reply({ turn: turn('inProgress') });
  io.notify('turn/started', { threadId, turn: turn('inProgress') });
};
"#;

#[derive(Default)]
struct Events {
    events: Mutex<Vec<Value>>,
    session_refs: Mutex<Vec<String>>,
    changed: Condvar,
}

impl ProviderEventSink for Events {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.events).push(event);
        self.changed.notify_all();
    }

    fn on_session_ref(&self, session_ref: &str) {
        lock_unpoisoned(&self.session_refs).push(session_ref.to_owned());
    }
}

impl Events {
    fn wait_for(&self, what: &str, matches: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + WAIT;
        let mut events = lock_unpoisoned(&self.events);
        loop {
            if let Some(found) = events.iter().find(|event| matches(event)) {
                return found.clone();
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(!remaining.is_zero(), "no {what}: {events:#?}");
            events = self
                .changed
                .wait_timeout(events, remaining)
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .0;
        }
    }

    fn of_type(&self, kind: &str) -> Value {
        self.wait_for(kind, |event| event["type"] == kind)
    }

    fn snapshot(&self) -> Vec<Value> {
        lock_unpoisoned(&self.events).clone()
    }
}

struct AppServer {
    session: Arc<dyn ProviderSessionHandle>,
    events: Arc<Events>,
    trace: std::path::PathBuf,
    /// Dropping the executor stops its agent processes.
    _executor: ProviderExecutor,
    _dir: TempDir,
}

/// Opens a Codex session against a script defining `handle(message, io)`,
/// which returns true for the lines it answered.
fn app_server(handle: &str, configure: impl FnOnce(&mut ProviderSessionConfig)) -> AppServer {
    let dir = TempDir::new().expect("tempdir");
    let script = dir.path().join("app-server.js");
    fs::write(&script, format!("{handle}\n{PRELUDE}")).expect("script");
    let trace = dir.path().join("app-server.js.trace");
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
    let mut config =
        ProviderSessionConfig::new("codex", "thread", dir.path().to_string_lossy().as_ref())
            .with_command_override("node")
            .with_args_override(vec![script.to_string_lossy().into_owned()]);
    // Keeps the launch from reading the account's own Codex home.
    config.env.insert(
        "CODEX_HOME".to_owned(),
        dir.path().to_string_lossy().into_owned(),
    );
    configure(&mut config);
    let events = Arc::new(Events::default());
    let session = executor
        .open_session(config, events.clone())
        .expect("session");
    AppServer {
        session,
        events,
        trace,
        _executor: executor,
        _dir: dir,
    }
}

impl AppServer {
    fn start(&self, turn_id: &str) {
        self.session
            .start_turn(turn_id, "hello", Some(&json!({})))
            .expect("enqueue");
    }

    fn received(&self) -> Vec<Value> {
        fs::read_to_string(&self.trace)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    }

    /// The first line the server received that matches, once it arrives.
    fn wait_received(&self, what: &str, matches: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + WAIT;
        loop {
            if let Some(found) = self.received().into_iter().find(|line| matches(line)) {
                return found;
            }
            assert!(
                Instant::now() < deadline,
                "server never received {what}: {:#?}",
                self.received()
            );
            thread::sleep(Duration::from_millis(20));
        }
    }
}

/// A turn that asks to run a command and stays open until something settles it.
const APPROVAL_TURN: &str = r#"
function handle({ id, method, result }, io) {
  if (method === 'turn/start') {
    beginTurn(io);
    io.ask(99, 'item/commandExecution/requestApproval',
      { threadId: 't1', turnId: 'turn-1', itemId: 'i1', command: 'ls' });
    return true;
  }
  if (method === 'thread/goal/set') {
    io.reply({});
    io.notify('serverRequest/resolved', { threadId: 't1', requestId: 99 });
    completeTurn(io);
    return true;
  }
  if (id === 99 && result) {
    completeTurn(io);
    return true;
  }
  return false;
}
"#;

#[test]
fn codex_keeps_reading_while_an_approval_is_pending() {
    let server = app_server(APPROVAL_TURN, |_| {});
    server.start("one");
    let opened = server.events.of_type("request.opened");

    // A goal action needs a reply that arrives behind the open request.
    server
        .session
        .control_goal("pause", None)
        .expect("goal support")
        .expect("goal pause");

    // Codex settled the request itself, so the card closes without an answer.
    let resolved = server.events.of_type("request.resolved");
    assert_eq!(resolved["requestId"], opened["requestId"]);
    server.events.of_type("turn.completed");
    assert!(
        server.received().iter().all(|line| line["id"] != 99),
        "a request Codex already settled must not be answered"
    );
}

#[test]
fn codex_answers_an_approval_when_the_user_decides() {
    let server = app_server(APPROVAL_TURN, |_| {});
    server.start("one");
    let opened = server.events.of_type("request.opened");
    server
        .session
        .respond_server_request(
            opened["requestId"].as_str().expect("request id"),
            json!({"optionId":"accept"}),
        )
        .expect("respond");
    let answer = server.wait_received("an answer", |line| line["id"] == 99);
    assert_eq!(answer["result"], json!({"decision":"accept"}));
    server.events.of_type("turn.completed");
}

#[test]
fn stopping_a_codex_turn_cancels_its_pending_approval() {
    let server = app_server(APPROVAL_TURN, |_| {});
    server.start("one");
    server.events.of_type("request.opened");
    server.session.interrupt(None).expect("interrupt");
    let answer = server.wait_received("an answer", |line| line["id"] == 99);
    assert_eq!(answer["result"], json!({"decision":"cancel"}));
    let resolved = server.events.of_type("request.resolved");
    assert_eq!(resolved["outcome"], "cancelled");
}
