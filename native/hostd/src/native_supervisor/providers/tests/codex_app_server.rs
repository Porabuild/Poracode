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
fs.appendFileSync(trace, JSON.stringify({ argv: process.argv.slice(2) }) + '\n');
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
    statuses: Mutex<Vec<(ThreadStatus, ThreadAttention)>>,
    changed: Condvar,
}

impl ProviderEventSink for Events {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.events).push(event);
        self.changed.notify_all();
    }

    fn on_status_change(&self, status: ThreadStatus, attention: ThreadAttention) {
        lock_unpoisoned(&self.statuses).push((status, attention));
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

    fn all(&self, kind: &str) -> Vec<Value> {
        lock_unpoisoned(&self.events)
            .iter()
            .filter(|event| event["type"] == kind)
            .cloned()
            .collect()
    }

    /// The status follows the event that ends the turn on the same thread.
    fn wait_for_status(&self, status: (ThreadStatus, ThreadAttention)) {
        let deadline = Instant::now() + WAIT;
        while !lock_unpoisoned(&self.statuses).contains(&status) {
            assert!(Instant::now() < deadline, "no {status:?} status");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn of_type(&self, kind: &str) -> Value {
        self.wait_for(kind, |event| event["type"] == kind)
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
fn codex_approval_cards_describe_the_command_and_its_decisions() {
    let server = app_server(APPROVAL_TURN, |_| {});
    server.start("one");
    let opened = server.events.of_type("request.opened");
    assert_eq!(opened["payload"]["summary"], "Run command");
    assert_eq!(
        opened["payload"]["details"],
        json!({"toolName":"command_execution", "displayName":"Run", "input":{"command":"ls"}})
    );
    assert_eq!(
        opened["payload"]["options"],
        json!([
            {"optionId":"accept", "label":"Allow"},
            {"optionId":"acceptForSession", "label":"Allow always"},
            {"optionId":"decline", "label":"Deny"},
        ])
    );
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

/// Three completed turns, paged two at a time, on a server without
/// `thread/rollback`.
const HISTORY: &str = r#"
function handle({ id, method, params }, io) {
  if (method === 'thread/turns/list') {
    const newest = params.cursor ? ['turn-a'] : ['turn-c', 'turn-b'];
    const data = newest.slice(0, params.limit).map((turnId) => ({ id: turnId }));
    io.reply({ data, nextCursor: params.cursor ? null : 'older' });
    return true;
  }
  if (method === 'thread/fork') {
    io.reply({ thread: { id: 'fork-of-' + params.threadId } });
    return true;
  }
  if (method === 'thread/rollback') {
    io.fail(-32601, 'method not found');
    return true;
  }
  if (method === 'turn/start') {
    beginTurn(io, params.threadId);
    completeTurn(io, params.threadId);
    return true;
  }
  return false;
}
"#;

fn sent<'a>(lines: &'a [Value], method: &str) -> Vec<&'a Value> {
    lines
        .iter()
        .filter(|line| line["method"] == method)
        .map(|line| &line["params"])
        .collect()
}

#[test]
fn codex_rolls_back_by_forking_at_the_retained_turn() {
    let server = app_server(HISTORY, |_| {});
    server.session.rollback(1).expect("rollback");

    let lines = server.received();
    let forks = sent(&lines, "thread/fork");
    assert_eq!(forks.len(), 1, "{lines:#?}");
    assert_eq!(forks[0]["threadId"], "t1");
    assert_eq!(forks[0]["lastTurnId"], "turn-b");
    assert_eq!(forks[0]["excludeTurns"], true);
    assert_eq!(sent(&lines, "thread/unsubscribe")[0]["threadId"], "t1");
    assert_eq!(
        lock_unpoisoned(&server.events.session_refs).last(),
        Some(&"fork-of-t1".to_owned())
    );

    // Later turns belong to the fork.
    server.start("next");
    server.events.of_type("turn.completed");
    let started = server.wait_received("turn/start", |line| line["method"] == "turn/start");
    assert_eq!(started["params"]["threadId"], "fork-of-t1");
}

#[test]
fn codex_rollback_of_every_turn_starts_an_empty_thread() {
    let server = app_server(HISTORY, |_| {});
    server.session.rollback(3).expect("rollback");
    let lines = server.received();
    assert!(sent(&lines, "thread/fork").is_empty(), "{lines:#?}");
    assert_eq!(sent(&lines, "thread/start").len(), 2, "{lines:#?}");
    assert_eq!(
        lock_unpoisoned(&server.events.session_refs).last(),
        Some(&"t2".to_owned())
    );
}

#[test]
fn codex_reports_a_rollback_it_cannot_perform() {
    let refusing = |fork_error: &str| {
        format!(
            r#"
function handle({{ method }}, io) {{
  if (method === 'thread/turns/list') {{
    io.reply({{ data: [{{ id: 'turn-b' }}, {{ id: 'turn-a' }}], nextCursor: null }});
    return true;
  }}
  if (method === 'thread/fork') {{ io.fail({fork_error}); return true; }}
  if (method === 'thread/rollback') {{ io.fail(-32601, 'method not found'); return true; }}
  return false;
}}
"#
        )
    };
    for fork_error in ["-32000, 'rollout is locked'", "-32601, 'method not found'"] {
        let server = app_server(&refusing(fork_error), |_| {});
        let references = lock_unpoisoned(&server.events.session_refs).clone();
        server.session.rollback(1).expect_err(fork_error);
        assert_eq!(
            *lock_unpoisoned(&server.events.session_refs),
            references,
            "a failed rollback keeps the thread"
        );
    }
}

#[test]
fn codex_revert_anchors_name_an_absolute_turn_and_can_be_replayed() {
    let server = app_server(HISTORY, |_| {});
    let anchor = server
        .session
        .create_revert_anchor(2)
        .expect("plan")
        .expect("anchor");
    assert_eq!(
        anchor,
        json!({"version":1,"data":{
            "variant":"fork","sourceThreadId":"t1","lastTurnId":"turn-a","numTurns":2
        }})
    );
    for _ in 0..2 {
        server
            .session
            .restore_revert_anchor(&anchor)
            .expect("restore");
    }
    let lines = server.received();
    let forks = sent(&lines, "thread/fork");
    assert_eq!(forks.len(), 2, "{lines:#?}");
    assert!(
        forks
            .iter()
            .all(|fork| fork["threadId"] == "t1" && fork["lastTurnId"] == "turn-a")
    );
}

#[test]
fn codex_chat_launches_carry_the_configured_sub_agent_defaults() {
    let server = app_server("function handle() { return false; }", |config| {
        config.extra = json!({"agentSettings":{"maxSubagents":"3"}});
    });
    // The fixture's own `--version` passes the sub-agent key gate.
    let launch = server.wait_received("its arguments", |line| line["argv"].is_array());
    assert_eq!(
        launch["argv"],
        json!(["-c", "agents.max_concurrent_threads_per_session=3"])
    );
}

/// A spawn whose child works, reports and finishes inside the parent's turn.
const SPAWN_TURN: &str = r#"
function handle(message, io) {
  if (message.method !== 'turn/start') return false;
  beginTurn(io, 't1');
  const note = (method, threadId, params) => io.notify(method, { threadId, turnId: 'turn-1', ...params });
  const spawn = { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', senderThreadId: 't1',
    prompt: 'Read the docs', model: null, reasoningEffort: null };
  io.notify('thread/started', { thread: { id: 'other', parentThreadId: 'unrelated' } });
  note('item/started', 'other', { item: { type: 'commandExecution', id: 'x', command: 'nope' } });
  note('item/started', 't1', { item: { ...spawn, status: 'inProgress', receiverThreadIds: [], agentsStates: {} } });
  io.notify('thread/started', { thread: { id: 'child', parentThreadId: 't1' } });
  note('turn/started', 'child', { turn: turn('inProgress') });
  note('item/completed', 't1', { item: { ...spawn, status: 'completed', receiverThreadIds: ['child'],
    agentsStates: { child: { status: 'running', message: null } } } });
  note('item/started', 'child', { item: { type: 'commandExecution', id: 'ls', command: 'ls', status: 'inProgress' } });
  note('item/completed', 'child', { item: { type: 'commandExecution', id: 'ls', command: 'ls', status: 'completed' } });
  note('item/completed', 'child', { item: { type: 'agentMessage', id: 'said', text: 'Docs are fine.' } });
  io.notify('turn/completed', { threadId: 'child', turn: turn('completed') });
  completeTurn(io);
  return true;
}
"#;

#[test]
fn codex_nests_a_sub_agents_work_under_the_call_that_spawned_it() {
    let server = app_server(SPAWN_TURN, |_| {});
    server.start("host-turn");
    server.events.of_type("turn.completed");

    let started = server.events.all("item.started");
    let row = started
        .iter()
        .find(|event| event["payload"]["isSubAgent"] == true)
        .expect("sub-agent row");
    assert_eq!(row["itemType"], "tool_call");
    assert_eq!(row["payload"]["args"]["prompt"], "Read the docs");
    let children: Vec<&Value> = started
        .iter()
        .filter(|event| event["parentItemId"] == row["itemId"])
        .collect();
    let kinds: Vec<&Value> = children.iter().map(|event| &event["itemType"]).collect();
    assert_eq!(
        kinds,
        ["user_message", "command_execution", "assistant_message"]
    );
    // Only the root thread's items stay at the top of the transcript.
    assert_eq!(started.len(), children.len() + 1);

    let done = server
        .events
        .all("item.completed")
        .into_iter()
        .find(|event| event["itemId"] == row["itemId"])
        .expect("finished row");
    assert_eq!(done["payload"]["status"], "success");
    assert_eq!(done["payload"]["result"], "Docs are fine.");
    assert!(server.events.all("item.updated").iter().any(|event| {
        event["itemId"] == row["itemId"]
            && event["payload"]["progress"]["lastToolName"].is_null()
            && event["payload"]["progress"]["stepCount"] == 1
    }));
}

const ITEMS_TURN: &str = r#"
function handle(message, io) {
  if (message.method !== 'turn/start') return false;
  beginTurn(io, 't1');
  const note = (method, item) => io.notify(method, { threadId: 't1', turnId: 'turn-1', item });
  const image = __filename + '.png';
  fs.writeFileSync(image, 'pixels');
  const tool = { type: 'dynamicToolCall', id: 'd', tool: 'lookup', arguments: { q: 1 } };
  note('item/started', { ...tool, status: 'inProgress' });
  note('item/completed', { ...tool, status: 'completed', result: 'found' });
  note('item/completed', { type: 'imageView', id: 'i', path: image });
  note('item/started', { type: 'contextCompaction', id: 'c' });
  note('item/completed', { type: 'contextCompaction', id: 'c' });
  note('item/started', { type: 'exitedReviewMode', id: 'r', review: 'Looks good.' });
  note('item/completed', { type: 'exitedReviewMode', id: 'r', review: 'Looks good.' });
  completeTurn(io);
  return true;
}
"#;

#[test]
fn codex_shows_tool_image_compaction_and_review_items() {
    let server = app_server(ITEMS_TURN, |_| {});
    server.start("host-turn");
    server.events.of_type("turn.completed");

    let started = server.events.all("item.started");
    let completed = server.events.all("item.completed");
    assert_eq!(started.len(), 4, "{started:#?}");
    let finished = |index: usize| {
        completed
            .iter()
            .find(|event| event["itemId"] == started[index]["itemId"])
            .expect("completed item")
    };
    assert_eq!(started[0]["itemType"], "dynamic_tool_call");
    assert_eq!(started[0]["payload"]["name"], "lookup");
    assert_eq!(started[0]["payload"]["args"], json!({"q":1}));
    assert_eq!(finished(0)["payload"]["result"], "found");
    assert_eq!(started[1]["itemType"], "image_view");
    assert_eq!(
        finished(1)["payload"]["images"],
        json!(["data:image/png;base64,cGl4ZWxz"])
    );
    assert_eq!(started[2]["payload"]["name"], "ContextCompaction");
    assert_eq!(finished(2)["payload"]["status"], "success");
    assert_eq!(started[3]["itemType"], "assistant_message");
    let text: String = server
        .events
        .all("content.delta")
        .iter()
        .filter(|event| event["itemId"] == started[3]["itemId"])
        .filter_map(|event| event["delta"].as_str().map(str::to_owned))
        .collect();
    assert_eq!(text, "Looks good.");
}

const ADVISORY_TURN: &str = r#"
function handle(message, io) {
  if (message.method !== 'turn/start') return false;
  beginTurn(io, 't1');
  const bad = { summary: 'Unknown key', details: 'models.x', path: null };
  io.notify('configWarning', bad);
  io.notify('configWarning', bad);
  io.notify('model/rerouted', { threadId: 't1', turnId: 'turn-1', fromModel: 'a', toModel: 'b' });
  io.notify('warning', { message: 'Skills were trimmed.' });
  completeTurn(io);
  return true;
}
"#;

#[test]
fn codex_advisories_are_shown_once_as_warnings() {
    let server = app_server(ADVISORY_TURN, |_| {});
    server.start("host-turn");
    server.events.of_type("turn.completed");
    let warnings: Vec<(Value, Value)> = server
        .events
        .all("warning")
        .into_iter()
        .map(|event| (event["message"].clone(), event["presentation"].clone()))
        .collect();
    assert_eq!(
        warnings,
        [
            (json!("Unknown key\n\nmodels.x"), json!("notice")),
            (json!("Model rerouted from a to b."), json!("notice")),
            (json!("Skills were trimmed."), Value::Null),
        ]
    );
    assert!(server.events.all("error").is_empty());
}

const QUESTION_TURN: &str = r#"
function handle(message, io) {
  if (message.method !== 'turn/start') return false;
  beginTurn(io, 't1');
  const item = { type: 'agentMessage', id: 'm', text: '',
    questions: [{ title: 'Which one?', options: ['A', 'B', 'A'] }] };
  io.notify('item/started', { threadId: 't1', turnId: 'turn-1', item });
  io.notify('item/completed', { threadId: 't1', turnId: 'turn-1', item });
  completeTurn(io);
  return true;
}
"#;

#[test]
fn codex_message_questions_open_a_reply_form_and_ask_for_one() {
    let server = app_server(QUESTION_TURN, |_| {});
    server.start("host-turn");
    server.events.of_type("turn.completed");
    let started = server.events.of_type("item.started");
    let form = json!({"questions":[{"id":"q0", "question":"Which one?",
        "options":[{"optionId":"A", "label":"A"}, {"optionId":"B", "label":"B"}]}]});
    assert_eq!(started["payload"]["replyForm"], form);
    assert_eq!(
        started["payload"]["content"],
        json!([{"kind":"text", "text":"Which one?\n- A\n- B"}])
    );
    let completed = server.events.of_type("item.completed");
    assert_eq!(completed["payload"]["replyForm"], form);
    server
        .events
        .wait_for_status((ThreadStatus::Idle, ThreadAttention::NeedsReply));
}

const FORM_TURN: &str = r#"
function handle({ id, method, result }, io) {
  if (method === 'turn/start') {
    beginTurn(io);
    io.ask(7, 'item/tool/requestUserInput', { threadId: 't1', turnId: 'turn-1', itemId: 'q',
      questions: [{ id: 'color', header: 'Color', question: 'Which color?',
        options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue' }] }] });
    return true;
  }
  if (id === 7 && result) {
    completeTurn(io);
    return true;
  }
  return false;
}
"#;

#[test]
fn codex_records_the_answers_to_its_questions() {
    let server = app_server(FORM_TURN, |_| {});
    server.start("one");
    let opened = server.events.of_type("request.opened");
    server
        .session
        .respond_server_request(
            opened["requestId"].as_str().expect("request id"),
            json!({"answers":{"color":{"answers":["Red", "teal"]}}}),
        )
        .expect("respond");
    server.events.of_type("turn.completed");
    let record = server.events.wait_for("the answer record", |event| {
        event["itemType"] == "question_answer"
    });
    assert_eq!(
        record["payload"]["questions"],
        json!([{"header":"Color", "question":"Which color?",
            "selected":[{"label":"Red", "description":"Warm"}], "customAnswer":"teal"}])
    );
}

const STEER_TURN: &str = r#"
function handle({ method }, io) {
  if (method === 'turn/start') {
    beginTurn(io);
    io.notify('warning', { message: 'ready' });
  } else if (method === 'thread/settings/update') io.fail(-32601, 'method not found');
  else if (method === 'turn/steer') {
    io.reply({ turnId: 'turn-1' });
    completeTurn(io);
  } else return false;
  return true;
}
"#;

#[test]
fn codex_steers_even_when_the_settings_update_fails() {
    let server = app_server(STEER_TURN, |_| {});
    server.start("one");
    server.events.of_type("warning");
    server
        .session
        .steer_segmented_turn("one", "more", Some(&json!({"model":"m"})), None)
        .expect("steer");
    let steer = server.wait_received("a steer", |line| line["method"] == "turn/steer");
    assert_eq!(steer["params"]["expectedTurnId"], "turn-1");
}

const TERMINAL_TURN: &str = r#"
function handle({ method, params }, io) {
  if (method === 'turn/start') {
    beginTurn(io);
    io.notify('item/started', { threadId: 't1', turnId: 'turn-1',
      item: { type: 'commandExecution', id: 'dev', command: 'serve', status: 'inProgress' } });
    io.notify('warning', { message: 'ready' });
  } else if (method === 'turn/interrupt') {
    io.notify('turn/completed', { threadId: 't1', turn: turn('interrupted') });
  } else if (method === 'thread/backgroundTerminals/list') {
    io.reply({ data: [{ itemId: 'earlier', processId: '1' }, { itemId: 'dev', processId: '2' }] });
  } else if (method === 'thread/backgroundTerminals/terminate') io.reply({ terminated: true });
  else return false;
  return true;
}
"#;

#[test]
fn stopping_a_codex_turn_ends_the_terminals_it_started() {
    let server = app_server(TERMINAL_TURN, |_| {});
    server.start("one");
    server.events.of_type("warning");
    server.session.interrupt(None).expect("interrupt");
    let ended = server.wait_received("a termination", |line| {
        line["method"] == "thread/backgroundTerminals/terminate"
    });
    assert_eq!(ended["params"], json!({"threadId":"t1", "processId":"2"}));
}

#[test]
fn resuming_a_session_another_codex_app_holds_says_so() {
    assert_eq!(
        codex_open_error("-32000: thread t already has an active writer".to_owned()),
        "This Codex session is open in another Codex app (Codex Desktop or the CLI). \
         Close it there and try again."
    );
    assert_eq!(codex_open_error("boom".to_owned()), "boom");
}

/// Maps one `item/*` or delta notification of the root thread.
fn map_notification(mapper: &mut CanonicalTurnMapper, events: &Events, method: &str, value: Value) {
    let notification = match method {
        "item/started" | "item/completed" => {
            let item = poracode_supervisor::codex_client::CodexItem {
                id: value["id"].as_str().expect("item id").to_owned(),
                kind: poracode_supervisor::codex_client::CodexItemKind::Other {
                    item_type: value["type"].as_str().expect("item type").to_owned(),
                },
                raw: value,
            };
            let (thread_id, turn_id) = ("remote".to_owned(), "turn".to_owned());
            if method == "item/started" {
                CodexNotification::ItemStarted {
                    thread_id,
                    turn_id,
                    item,
                }
            } else {
                CodexNotification::ItemCompleted {
                    thread_id,
                    turn_id,
                    item,
                }
            }
        }
        _ => CodexNotification::Other {
            method: method.to_owned(),
            params: value,
        },
    };
    map_codex_notification(&notification, "remote", "turn", mapper, events);
}

fn output_delta(item_id: &str, delta: &str) -> Value {
    json!({"threadId":"remote", "itemId":item_id, "delta":delta})
}

fn command(item_id: &str, status: &str) -> Value {
    json!({"type":"commandExecution", "id":item_id, "command":"bun run dev", "status":status})
}

#[test]
fn codex_file_changes_carry_their_diff_and_line_counts() {
    let events = Events::default();
    let mut mapper = CanonicalTurnMapper::new("host");
    let changes = json!([
        {"path":"/owned/fixture/notes/created.txt", "kind":{"type":"add"},
         "diff":"GENUINE_CREATED\nline two\nline three\n"},
        {"path":"/owned/fixture/value.mjs", "kind":{"type":"update", "move_path":null},
         "diff":"@@ -1 +1 @@\n-export const value = 1;\n+export const value = 2;\n"},
    ]);
    let item = |status: &str| json!({"type":"fileChange", "id":"patch", "changes":changes.clone(), "status":status});
    map_notification(&mut mapper, &events, "item/started", item("inProgress"));
    map_notification(&mut mapper, &events, "item/completed", item("completed"));

    let summary = json!({"added":4, "removed":1});
    let started = events.of_type("item.started");
    assert_eq!(started["payload"]["diffSummary"], summary);
    assert_eq!(started["payload"]["args"], json!({"changes":changes}));
    let completed = events.of_type("item.completed");
    assert_eq!(completed["payload"]["diffSummary"], summary);
    assert_eq!(completed["payload"]["result"], json!({"changes":changes}));
}

#[test]
fn codex_line_counts_follow_the_kind_of_change() {
    let count = |changes: Value| {
        codex_item_payload("file_change", &json!({"changes":changes}), true)["diffSummary"].clone()
    };
    let added = |diff: &str| count(json!([{"path":"a", "kind":{"type":"add"}, "diff":diff}]));
    // An added file's content is not a patch, whatever its lines start with.
    for (diff, lines) in [
        ("one\ntwo\nthree", 3),
        ("one\r\ntwo\r\n", 2),
        ("one\n\n", 2),
        ("\n", 1),
        ("+literal\n-literal\n@@ literal\n", 3),
    ] {
        assert_eq!(added(diff), json!({"added":lines, "removed":0}), "{diff:?}");
    }
    let moved = json!([
        {"kind":{"type":"update", "move_path":"/owned/moved.txt"},
         "diff":"diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n context\n-old\n+new\n"},
        {"kind":{"type":"delete"}, "diff":"--- a/old\n+++ /dev/null\n-removed\n"},
    ]);
    assert_eq!(count(moved), json!({"added":1, "removed":2}));
    for empty in [
        json!([]),
        json!([{"path":"a", "diff":""}]),
        json!([{"diff":1}]),
    ] {
        assert!(count(empty.clone()).is_null(), "{empty}");
    }
}

#[test]
fn a_codex_command_keeps_its_row_after_a_clean_turn() {
    let events = Events::default();
    let mut mapper = CanonicalTurnMapper::new("host");
    map_notification(
        &mut mapper,
        &events,
        "item/started",
        command("bg", "inProgress"),
    );
    map_notification(
        &mut mapper,
        &events,
        "item/started",
        json!({"type":"mcpToolCall", "id":"mcp", "tool":"lookup"}),
    );
    let started = events.all("item.started");
    mapper.emit_turn_result(&events, "turn", "completed");
    let closed = events.all("item.completed");
    assert_eq!(closed.len(), 1, "{closed:#?}");
    assert_eq!(closed[0]["itemId"], started[1]["itemId"]);

    // A later turn that fails leaves the earlier command running.
    mapper.emit_turn_result(&events, "later", "interrupted");
    assert_eq!(events.all("item.completed").len(), 1);

    let delta = output_delta("bg", "late output");
    map_notification(
        &mut mapper,
        &events,
        "item/commandExecution/outputDelta",
        delta,
    );
    map_notification(
        &mut mapper,
        &events,
        "item/completed",
        command("bg", "completed"),
    );
    assert_eq!(events.all("item.started").len(), 2);
    assert_eq!(
        events.of_type("content.delta")["itemId"],
        started[0]["itemId"]
    );
    let done = events.all("item.completed");
    assert_eq!(done[1]["itemId"], started[0]["itemId"]);
    assert_eq!(done[1]["payload"]["status"], "success");
}

#[test]
fn a_codex_command_of_a_stopped_turn_updates_its_row_when_it_ends() {
    let events = Events::default();
    let mut mapper = CanonicalTurnMapper::new("host");
    map_notification(
        &mut mapper,
        &events,
        "item/started",
        command("cmd", "inProgress"),
    );
    let partial = output_delta("cmd", "partial");
    map_notification(
        &mut mapper,
        &events,
        "item/commandExecution/outputDelta",
        partial,
    );
    let row = events.of_type("item.started")["itemId"].clone();
    mapper.emit_turn_result(&events, "turn", "interrupted");
    let stopped = events.of_type("item.completed");
    assert_eq!(stopped["itemId"], row);
    assert_eq!(stopped["payload"], json!({"status":"error"}));

    // Output streaming after the stop neither shows nor opens a row.
    let orphan = output_delta("cmd", "orphan");
    map_notification(
        &mut mapper,
        &events,
        "item/commandExecution/outputDelta",
        orphan,
    );
    assert_eq!(events.all("content.delta").len(), 1);

    let mut finished = command("cmd", "completed");
    finished["exitCode"] = json!(0);
    finished["aggregatedOutput"] = json!("actual final output");
    map_notification(&mut mapper, &events, "item/completed", finished);
    assert_eq!(events.all("item.started").len(), 1);
    let output = events.all("content.delta");
    assert_eq!(output[1]["itemId"], row);
    assert_eq!(output[1]["delta"], "actual final output");
    assert_eq!(output[1]["replace"], true);
    let done = events.all("item.completed");
    assert_eq!(done[1]["itemId"], row);
    assert_eq!(done[1]["payload"]["status"], "success");
    assert_eq!(done[1]["payload"]["exitCode"], 0);
}

/// The first turn leaves a command running; the second reports how it ended.
const BACKGROUND_TURNS: &str = r#"
let turns = 0;
function handle(message, io) {
  if (message.method !== 'turn/start') return false;
  const id = 'turn-' + ++turns;
  const scope = { threadId: 't1', turnId: id };
  const item = { type: 'commandExecution', id: 'bg', command: 'bun run dev' };
  io.reply({ turn: { id, status: 'inProgress' } });
  io.notify('turn/started', { threadId: 't1', turn: { id, status: 'inProgress' } });
  if (turns === 1) {
    io.notify('item/started', { ...scope, item: { ...item, status: 'inProgress' } });
  } else if (turns === 2) {
    io.notify('item/commandExecution/outputDelta', { ...scope, itemId: 'bg', delta: 'ready' });
    io.notify('item/completed', { ...scope, item: { ...item, status: 'completed' } });
  } else {
    io.notify('item/started', { ...scope, item: { ...item, id: 'left', status: 'inProgress' } });
  }
  io.notify('turn/completed', { threadId: 't1', turn: { id, status: 'completed' } });
  return true;
}
"#;

#[test]
fn a_codex_background_command_stays_one_row_until_it_ends_or_the_session_does() {
    let server = app_server(BACKGROUND_TURNS, |_| {});
    let turn_done = |id: &str| {
        server.events.wait_for(id, |event| {
            event["type"] == "turn.completed" && event["turnId"] == id
        });
    };
    server.start("one");
    turn_done("one");
    assert!(server.events.all("item.completed").is_empty());
    let row = server.events.of_type("item.started")["itemId"].clone();

    server.start("two");
    turn_done("two");
    assert_eq!(server.events.all("item.started").len(), 1);
    assert_eq!(server.events.of_type("content.delta")["itemId"], row);
    let done = server.events.all("item.completed");
    assert_eq!(done.len(), 1, "{done:#?}");
    assert_eq!(done[0]["itemId"], row);

    server.start("three");
    turn_done("three");
    assert_eq!(server.events.all("item.completed").len(), 1);
    server.session.close().expect("close");
    server.events.of_type("session.exited");
    let done = server.events.all("item.completed");
    assert_eq!(done.len(), 2, "{done:#?}");
    assert_eq!(done[1]["payload"]["status"], "error");
}

/// Two thoughts stream across each other, with a command between their ends.
const REASONING_TURN: &str = r#"
function handle({ method }, io) {
  if (method !== 'turn/start') return false;
  beginTurn(io);
  const at = { threadId: 't1', turnId: 'turn-1' };
  const item = (name, value) => io.notify(name, { ...at, item: value });
  const summary = (itemId, summaryIndex, delta) =>
    io.notify('item/reasoning/summaryTextDelta', { ...at, itemId, summaryIndex, delta });
  const thought = (id) => ({ type: 'reasoning', id, summary: [], content: [] });
  const command = { type: 'commandExecution', id: 'c', command: 'ls' };
  item('item/started', thought('a'));
  summary('a', 0, 'Plan');
  item('item/started', thought('b'));
  summary('b', 0, 'Other');
  summary('a', 0, 'ning');
  summary('a', 1, 'Next');
  io.notify('item/reasoning/textDelta', { ...at, itemId: 'b', contentIndex: 0, delta: ' raw' });
  item('item/completed', thought('a'));
  item('item/started', command);
  item('item/completed', thought('b'));
  item('item/completed', { ...command, status: 'completed' });
  item('item/started', thought('open'));
  summary('open', 3, 'Cut off');
  completeTurn(io);
  return true;
}
"#;

#[test]
fn each_codex_reasoning_item_has_its_own_row_that_ends_with_it() {
    let server = app_server(REASONING_TURN, |_| {});
    server.start("one");
    server.events.of_type("turn.completed");

    let started = server.events.all("item.started");
    let kinds: Vec<_> = started.iter().map(|event| &event["itemType"]).collect();
    assert_eq!(
        kinds,
        ["reasoning", "reasoning", "command_execution", "reasoning"]
    );
    let deltas = server.events.all("content.delta");
    let texts: Vec<String> = started
        .iter()
        .map(|row| {
            deltas
                .iter()
                .filter(|event| event["itemId"] == row["itemId"])
                .filter_map(|event| event["delta"].as_str())
                .collect()
        })
        .collect();
    assert_eq!(texts, ["Planning\n\nNext", "Other raw", "", "Cut off"]);

    // Rows end with their items, not with the turn.
    let completed = server.events.all("item.completed");
    let ended: Vec<_> = completed.iter().map(|event| &event["itemId"]).collect();
    let ids: Vec<_> = started.iter().map(|event| &event["itemId"]).collect();
    assert_eq!(ended, [ids[0], ids[1], ids[2], ids[3]]);
    for index in [0, 1, 3] {
        assert!(completed[index]["payload"].is_null(), "{completed:#?}");
    }
    let events = lock_unpoisoned(&server.events.events);
    let position = |kind: &str, id: &Value| {
        events
            .iter()
            .position(|event| event["type"] == kind && event["itemId"] == *id)
            .expect("row event")
    };
    assert!(position("item.completed", ids[0]) < position("item.started", ids[2]));
}

/// Refuses the first turn and runs the next.
const REFUSING_TURN: &str = r#"
let turns = 0;
function handle({ method }, io) {
  if (method !== 'turn/start') return false;
  if (turns++ === 0) io.fail(-32000, 'model is overloaded');
  else {
    beginTurn(io);
    completeTurn(io);
  }
  return true;
}
"#;

#[test]
fn a_refused_codex_turn_fails_and_keeps_the_session() {
    let server = app_server(REFUSING_TURN, |_| {});
    server.start("one");
    let failed = server.events.of_type("turn.completed");
    assert_eq!(failed["state"], "failed");
    assert_eq!(
        server.events.of_type("error")["message"],
        "model is overloaded"
    );
    server
        .events
        .wait_for_status((ThreadStatus::Error, ThreadAttention::Error));

    server.start("two");
    let done = server.events.wait_for("the next turn", |event| {
        event["type"] == "turn.completed" && event["turnId"] == "two"
    });
    assert_eq!(done["state"], "completed");
    assert!(server.events.all("session.exited").is_empty());
}

#[test]
fn a_codex_app_server_that_dies_on_a_turn_ends_the_session() {
    let server = app_server(
        "function handle({ method }) { if (method === 'turn/start') process.exit(0); }",
        |_| {},
    );
    server.start("one");
    assert_eq!(server.events.of_type("turn.completed")["state"], "failed");
    server.events.of_type("session.exited");
}

#[test]
fn a_codex_turn_goes_on_when_the_context_window_cannot_be_reloaded() {
    let server = app_server(
        r#"
function handle({ method }, io) {
  if (method === 'thread/resume') io.fail(-32000, 'no rollout');
  else if (method === 'turn/start') {
    beginTurn(io);
    completeTurn(io);
  } else return false;
  return true;
}
"#,
        |_| {},
    );
    server
        .session
        .start_turn("one", "hello", Some(&json!({"contextSize":"1m"})))
        .expect("enqueue");
    assert_eq!(
        server.events.of_type("turn.completed")["state"],
        "completed"
    );
    assert_eq!(sent(&server.received(), "thread/resume").len(), 2);
    assert!(server.events.all("error").is_empty());
}

#[test]
fn codex_web_searches_carry_their_results() {
    let events = Events::default();
    let mut mapper = CanonicalTurnMapper::new("host");
    let hits: Vec<Value> = (0..60)
        .map(|n| json!({"type":"text_result", "title":format!("Page {n}"), "url":"https://a.test"}))
        .collect();
    let search = json!({"type":"webSearch", "id":"w", "query":"q", "results":hits});
    map_notification(&mut mapper, &events, "item/completed", search);
    let done = events.of_type("item.completed");
    assert_eq!(done["payload"]["resultCount"], 60);
    let contents = done["payload"]["result"]["contents"]
        .as_array()
        .expect("contents");
    assert_eq!(contents.len(), 50);
    assert_eq!(
        contents[0],
        json!({"type":"text", "text":"Page 0\nhttps://a.test"})
    );
}

/// A turn hits a system error and then fails, with or without saying why.
fn system_error_turn(error: &str) -> String {
    format!(
        r#"
function handle({{ method }}, io) {{
  if (method !== 'turn/start') return false;
  beginTurn(io);
  io.notify('thread/status/changed', {{ threadId: 't1', status: {{ type: 'systemError' }} }});
  io.notify('turn/completed', {{ threadId: 't1', turn: {{ ...turn('failed'){error} }} }});
  return true;
}}
"#
    )
}

#[test]
fn a_system_error_in_a_codex_turn_marks_the_thread_and_says_why() {
    for (error, shown) in [
        (
            "",
            "Codex reported a system error. The session may be out of usage or otherwise unable to continue.",
        ),
        (", error: { message: 'Usage limit' }", "Usage limit"),
    ] {
        let server = app_server(&system_error_turn(error), |_| {});
        server.start("one");
        server.events.of_type("turn.completed");
        server
            .events
            .wait_for_status((ThreadStatus::Error, ThreadAttention::Error));
        let errors: Vec<Value> = server
            .events
            .all("error")
            .into_iter()
            .map(|event| event["message"].clone())
            .collect();
        assert_eq!(errors, [json!(shown)]);
    }
}

#[test]
fn a_failed_codex_compaction_says_what_failed() {
    let server = app_server(
        r#"
function handle({ method }, io) {
  if (method !== 'thread/compact/start') return false;
  io.fail(-32000, 'compaction broke');
  return true;
}
"#,
        |_| {},
    );
    assert_eq!(
        server.session.control_goal("compact", None),
        Some(Err(
            "Codex could not compact the conversation: compaction broke".to_owned()
        ))
    );
}

#[test]
fn codex_mcp_tool_progress_updates_its_row() {
    let events = Events::default();
    let mut mapper = CanonicalTurnMapper::new("host");
    let call = json!({"type":"mcpToolCall", "id":"m", "server":"docs", "tool":"search"});
    map_notification(&mut mapper, &events, "item/started", call);
    for item in ["m", "unknown"] {
        let progress = json!({"threadId":"remote", "itemId":item, "message":"Page 2 of 5"});
        map_notification(&mut mapper, &events, "item/mcpToolCall/progress", progress);
    }
    let updates = events.all("item.updated");
    assert_eq!(updates.len(), 1, "{updates:#?}");
    assert_eq!(
        updates[0]["itemId"],
        events.of_type("item.started")["itemId"]
    );
    assert_eq!(
        updates[0]["payload"],
        json!({"status":"running", "progress":{"summary":"Page 2 of 5"}})
    );
}

#[test]
fn a_function_call_output_has_a_tool_row() {
    let events = Events::default();
    let mut mapper = CanonicalTurnMapper::new("host");
    let item = json!({"type":"functionCallOutput", "id":"f", "name":"lookup", "output":"found"});
    map_notification(&mut mapper, &events, "item/started", item.clone());
    map_notification(&mut mapper, &events, "item/completed", item);
    let started = events.all("item.started");
    assert_eq!(started[0]["itemType"], "tool_call", "{started:?}");
    assert_eq!(started[0]["payload"]["name"], "lookup");
    let done = events.all("item.completed");
    assert_eq!(done[0]["payload"]["result"], "found", "{done:?}");
}
