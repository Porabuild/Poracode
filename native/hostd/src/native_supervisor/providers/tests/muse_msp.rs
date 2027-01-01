//! Muse sessions against a scripted `muse serve`. The script runs on Node so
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
fs.appendFileSync(trace, JSON.stringify({ env: process.env.MUSE_CONTRIBUTOR_MODE }) + '\n');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(trace, line + '\n');
  const message = JSON.parse(line);
  const { id, method } = message;
  const io = {
    reply: (result) => send({ jsonrpc: '2.0', id, result }),
    fail: (code, text, data) => send({ jsonrpc: '2.0', id, error: { code, message: text, data } }),
    notify: (name, params) =>
      send({ jsonrpc: '2.0', method: name, params: { sessionId: 's1', ...params } }),
    ask: (requestId, name, params) =>
      send({ jsonrpc: '2.0', id: requestId, method: name, params: { sessionId: 's1', ...params } }),
  };
  if (handle(message, io)) return;
  if (method === 'initialize') {
    io.reply({ serverInfo: { name: 'muse', version: '1' }, schema: { version: 1 } });
  } else if (method === 'model/list') io.reply({ models: [], providerId: '' });
  else if (method === 'session/start' || method === 'session/resume')
    io.reply({ session: { sessionId: 's1' } });
  else if (method !== undefined && id !== undefined) io.reply({});
});
const beginTurn = (io, turnId = 'turn-1') => {
  io.reply({ turnId, disposition: 'started' });
  io.notify('turn/started', { turnId });
};
const completeTurn = (io, turnId = 'turn-1', terminal = 'completed') =>
  io.notify('turn/completed', { turnId, terminal });
"#;

#[derive(Default)]
pub(super) struct Events {
    events: Mutex<Vec<Value>>,
    changed: Condvar,
    /// What the agent changed in the thread config.
    config: Mutex<serde_json::Map<String, Value>>,
    /// Every command list the session published.
    commands: Mutex<Vec<Value>>,
}

impl ProviderEventSink for Events {
    fn on_slash_commands(&self, commands: Value) {
        lock_unpoisoned(&self.commands).push(commands);
    }

    fn update_config(&self, change: &mut dyn FnMut(&mut serde_json::Map<String, Value>)) {
        change(&mut lock_unpoisoned(&self.config));
    }

    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.events).push(event);
        self.changed.notify_all();
    }
}

impl Events {
    pub(super) fn wait_for(&self, what: &str, matches: impl Fn(&Value) -> bool) -> Value {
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

    pub(super) fn of_type(&self, kind: &str) -> Value {
        self.wait_for(kind, |event| event["type"] == kind)
    }

    pub(super) fn turn_ended(&self, turn_id: &str) -> String {
        let ended = self.wait_for(turn_id, |event| {
            event["type"] == "turn.completed" && event["turnId"] == turn_id
        });
        ended["state"].as_str().unwrap_or_default().to_owned()
    }

    pub(super) fn latest_commands(&self) -> Option<Value> {
        lock_unpoisoned(&self.commands).last().cloned()
    }

    pub(super) fn all(&self) -> Vec<Value> {
        lock_unpoisoned(&self.events).clone()
    }
}

struct MuseHost {
    session: Arc<dyn ProviderSessionHandle>,
    events: Arc<Events>,
    trace: std::path::PathBuf,
    /// Dropping the executor stops its agent processes.
    _executor: ProviderExecutor,
    _dir: TempDir,
}

/// Opens a Muse session against a script defining `handle(message, io)`,
/// which returns true for the lines it answered.
fn muse_host(handle: &str, configure: impl FnOnce(&mut ProviderSessionConfig)) -> MuseHost {
    let (executor, config, dir) = muse_fixture(handle, configure);
    let trace = dir.path().join("muse-serve.js.trace");
    let events = Arc::new(Events::default());
    let session = executor
        .open_session(config, events.clone())
        .expect("session");
    MuseHost {
        session,
        events,
        trace,
        _executor: executor,
        _dir: dir,
    }
}

fn muse_fixture(
    handle: &str,
    configure: impl FnOnce(&mut ProviderSessionConfig),
) -> (ProviderExecutor, ProviderSessionConfig, TempDir) {
    let dir = TempDir::new().expect("tempdir");
    let script = dir.path().join("muse-serve.js");
    fs::write(&script, format!("{handle}\n{PRELUDE}")).expect("script");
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
        ProviderSessionConfig::new("muse", "thread", dir.path().to_string_lossy().as_ref())
            .with_command_override("node")
            .with_args_override(vec![script.to_string_lossy().into_owned()]);
    configure(&mut config);
    (executor, config, dir)
}

impl MuseHost {
    fn start(&self, turn_id: &str, prompt: &str) {
        self.session
            .start_turn(turn_id, prompt, Some(&json!({})))
            .expect("enqueue");
    }

    fn received(&self) -> Vec<Value> {
        fs::read_to_string(&self.trace)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    }

    /// The first line the host received that matches, once it arrives.
    fn wait_received(&self, what: &str, matches: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + WAIT;
        loop {
            if let Some(found) = self.received().into_iter().find(|line| matches(line)) {
                return found;
            }
            assert!(
                Instant::now() < deadline,
                "host never received {what}: {:#?}",
                self.received()
            );
            thread::sleep(Duration::from_millis(20));
        }
    }

    fn params(&self, method: &str) -> Value {
        self.wait_received(method, |line| line["method"] == method)["params"].clone()
    }

    fn respond(&self, request: &Value, response: Value) {
        let id = request["requestId"].as_str().expect("request id");
        self.session
            .respond_server_request(id, response)
            .expect("answer");
    }
}

const APPROVAL: &str = r#"
const approval = (sourceIndex) => ({
  approvalId: 'a1',
  currentRequirementId: { approvalId: 'a1', sourceIndex },
  toolName: 'bash',
  subject: { kind: 'shell', command: 'git rev-parse' },
  availableChoices: [
    { choiceId: 'allow', decision: 'approved', label: 'Allow' },
    { choiceId: 'deny', decision: 'denied', label: 'Deny' },
  ],
});
function handle({ method }, io) {
  if (method === 'turn/start') {
    beginTurn(io);
    io.notify('approval/requested', approval(0));
    return true;
  }
  if (method === 'approval/decide') {
    io.reply({});
    io.notify('approval/resolved', { approvalId: 'a1', decision: 'denied' });
    completeTurn(io);
    return true;
  }
}
"#;

#[test]
fn an_approval_is_shown_and_its_answer_reaches_muse() {
    let muse = muse_host(APPROVAL, |_| {});
    muse.start("one", "hello");
    let request = muse.events.of_type("request.opened");
    assert_eq!(request["requestType"], "command_execution_approval");
    assert_eq!(request["payload"]["summary"], "git rev-parse");
    assert_eq!(
        request["payload"]["options"],
        json!([{"optionId":"allow","label":"Allow"}, {"optionId":"deny","label":"Deny"}])
    );
    muse.respond(&request, json!({"optionId":"deny"}));
    assert_eq!(muse.events.turn_ended("one"), "completed");
    let decide = muse.params("approval/decide");
    assert_eq!(decide["sessionId"], "s1");
    assert_eq!(decide["approvalId"], "a1");
    assert_eq!(decide["choiceId"], "deny");
    assert_eq!(decide["requirementId"]["sourceIndex"], 0);
}

#[test]
fn a_full_bypass_thread_approves_without_asking() {
    let muse = muse_host(APPROVAL, |config| {
        config.approval_mode = Some("never".to_owned());
    });
    muse.start("one", "hello");
    assert_eq!(muse.events.turn_ended("one"), "completed");
    assert_eq!(muse.params("approval/decide")["choiceId"], "allow");
    assert!(
        muse.events
            .all()
            .iter()
            .all(|event| event["type"] != "request.opened")
    );
}

const QUESTION: &str = r#"
const question = {
  userInputId: 'u1',
  questions: [{
    id: 'q1', header: 'Color', question: 'Which color?',
    selection: { mode: 'single' },
    options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue' }],
  }],
};
function handle({ method, params }, io) {
  if (method === 'turn/start') {
    beginTurn(io);
    io.ask(7, 'userInput/request', question);
    io.notify('userInput/requested', question);
    return true;
  }
  if (method === 'userInput/answer') {
    io.reply({});
    io.notify('userInput/settled', {
      userInputId: 'u1', outcome: 'answered', answers: params.answers,
    });
    completeTurn(io);
    return true;
  }
}
"#;

#[test]
fn a_question_is_asked_once_answered_and_recorded() {
    let muse = muse_host(QUESTION, |_| {});
    muse.start("one", "hello");
    let request = muse.events.of_type("request.opened");
    assert_eq!(request["requestType"], "tool_user_input");
    assert_eq!(
        request["payload"]["details"]["userInputForm"]["questions"][0]["options"][0],
        json!({"optionId":"Red","label":"Red","description":"Warm"})
    );
    muse.respond(&request, json!({"answers":{"q1":"Red"}}));
    assert_eq!(muse.events.turn_ended("one"), "completed");
    assert_eq!(
        muse.params("userInput/answer")["answers"],
        json!([{"questionId":"q1","selectedLabel":"Red"}])
    );
    let record = muse.events.wait_for("answer record", |event| {
        event["itemType"] == "question_answer"
    });
    assert_eq!(
        record["payload"]["questions"],
        json!([{"header":"Color","question":"Which color?",
            "selected":[{"label":"Red","description":"Warm"}]}])
    );
    let opened = muse.events.all();
    assert_eq!(
        opened
            .iter()
            .filter(|event| event["type"] == "request.opened")
            .count(),
        1
    );
}

const COMMANDS: &str = r#"
function handle({ method, params }, io) {
  if (method === 'session/compact') {
    io.reply({ status: 'accepted' });
    const item = { itemId: 'c1', kind: 'compaction', status: 'completed', trigger: 'manual' };
    io.notify('item/started', { item });
    setTimeout(() => {
      // Recorded first: the turn can end as soon as the notification lands.
      fs.appendFileSync(trace, JSON.stringify({ compacted: true }) + '\n');
      io.notify('item/completed', { item });
    }, 200);
    return true;
  }
  if (method === 'goal/set') {
    io.reply({ turnId: 'goal-turn' });
    io.notify('turn/started', { turnId: 'goal-turn' });
    io.notify('session/goalChanged', { goal: { objective: params.objective, status: 'active' } });
    completeTurn(io, 'goal-turn');
    return true;
  }
  if (method === 'goal/pause') {
    io.fail(-32000, 'rejected', { kind: 'commandRejected', reason: 'missing_goal' });
    return true;
  }
}
"#;

#[test]
fn compact_and_goal_run_as_session_commands() {
    let muse = muse_host(COMMANDS, |_| {});
    muse.start("one", "/compact");
    assert_eq!(muse.events.turn_ended("one"), "completed");
    assert!(muse.received().iter().any(|line| line["compacted"] == true));

    muse.start("two", "/goal ship it");
    assert_eq!(muse.events.turn_ended("two"), "completed");
    assert_eq!(muse.params("goal/set")["objective"], "ship it");
    let goal = muse
        .events
        .wait_for("goal row", |event| event["itemType"] == "goal");
    assert_eq!(goal["payload"]["objective"], "ship it");

    muse.start("three", "/goal pause");
    assert_eq!(muse.events.turn_ended("three"), "completed");
    let error = muse.events.of_type("error");
    assert_eq!(error["message"], "No active goal in this session.");
    assert!(
        muse.received()
            .iter()
            .all(|line| line["method"] != "turn/start")
    );
}

const ACTIVITY: &str = r#"
function handle({ method }, io) {
  if (method === 'session/resume') {
    io.reply({
      session: { sessionId: 's1' },
      history: { snapshot: { state: { todoList: { items: [{ text: 'Restored' }] } } } },
    });
    return true;
  }
  if (method !== 'turn/start') return false;
  beginTurn(io);
  io.notify('session/todoListChanged', { items: [
    { text: 'Read', activeForm: 'Reading', status: 'inProgress' },
    { text: 'Ship', status: 'cancelled' },
  ] });
  const item = (phase, value) => io.notify(`item/${phase}`, { item: value });
  const spawn = {
    itemId: 't1', kind: 'toolCall', tool: 'subagent_spawn',
    args: { role: 'reviewer', agentType: 'explore' }, status: 'inProgress',
  };
  item('started', spawn);
  item('completed', { ...spawn, status: 'completed', visibleOutput: '{"status":"rejected"}' });
  const shell = { itemId: 'u1', kind: 'userShell', commandText: 'ls', status: 'inProgress' };
  item('started', shell);
  io.notify('item/delta', { itemId: 'u1', field: 'output', delta: 'a.txt' });
  item('completed', { ...shell, status: 'completed', exitCode: 0, visibleOutput: 'a.txt' });
  item('completed', {
    itemId: 'n1', kind: 'somethingNew', title: 'New thing', status: 'completed',
  });
  item('completed', { itemId: 'r1', kind: 'reminder', status: 'completed' });
  completeTurn(io);
  return true;
}
"#;

#[test]
fn todos_sub_agents_shell_and_new_item_kinds_are_shown() {
    let muse = muse_host(ACTIVITY, |config| {
        config.resume_session_id = Some("s1".to_owned());
    });
    muse.start("one", "hello");
    assert_eq!(muse.events.turn_ended("one"), "completed");
    let events = muse.events.all();
    let plans: Vec<_> = events
        .iter()
        .filter(|event| event["payload"]["steps"].is_array())
        .collect();
    assert_eq!(
        plans[0]["payload"]["steps"],
        json!([{"step":"Restored","status":"pending"}])
    );
    assert_eq!(
        plans[1]["payload"]["steps"],
        json!([{"step":"Reading","status":"in_progress"},
            {"step":"Ship (cancelled)","status":"completed"}])
    );
    assert_eq!(plans[0]["itemId"], plans[1]["itemId"]);

    let of = |item_type: &str| {
        let started = events
            .iter()
            .find(|event| event["type"] == "item.started" && event["itemType"] == item_type)
            .unwrap_or_else(|| panic!("no {item_type}: {events:#?}"));
        let done = events
            .iter()
            .find(|event| event["type"] == "item.completed" && event["itemId"] == started["itemId"])
            .expect("completed");
        (started, done)
    };
    let (spawned, rejected) = of("tool_call");
    assert_eq!(spawned["payload"]["isSubAgent"], true);
    assert_eq!(spawned["payload"]["title"], "reviewer");
    assert_eq!(spawned["payload"]["subAgentType"], "explore");
    assert_eq!(rejected["payload"]["status"], "error");
    assert_eq!(rejected["payload"]["subAgentStatus"], "failed");

    let (shell, done) = of("command_execution");
    assert_eq!(shell["payload"]["command"], "ls");
    assert_eq!(done["payload"]["exitCode"], 0);
    let output: Vec<_> = events
        .iter()
        .filter(|event| event["stream"] == "command_output")
        .collect();
    assert_eq!(output.len(), 1);
    assert_eq!(output[0]["itemId"], shell["itemId"]);

    let (other, _) = of("dynamic_tool_call");
    assert_eq!(other["payload"]["title"], "New thing");
    assert!(
        events
            .iter()
            .all(|event| event["payload"]["name"] != "reminder")
    );
}

const TURNS: &str = r#"
function handle({ method }, io) {
  if (method !== 'turn/start') return false;
  beginTurn(io);
  completeTurn(io);
  return true;
}
"#;

fn launched(muse: &MuseHost) -> (Value, String) {
    let start = muse.wait_received("session/start", |line| line["method"] == "session/start");
    (muse.received()[0]["env"].clone(), start.to_string())
}

#[test]
fn a_resumed_session_takes_the_saved_model_and_approval_mode() {
    let muse = muse_host(TURNS, |config| {
        config.resume_session_id = Some("s1".to_owned());
        config.model = Some("muse-ember-1.0".to_owned());
    });
    let chosen = muse.wait_received("model", |line| line["method"] == "session/setModel");
    assert_eq!(chosen["params"]["model"]["modelId"], "muse-ember-1.0");
    // No saved approval mode never reads as approve-all.
    let mode = muse.wait_received("mode", |line| line["method"] == "session/setApprovalMode");
    assert_ne!(mode["params"]["mode"], "allowAll");
}

#[test]
fn contributor_mode_follows_the_consent_setting() {
    let opted_in = muse_host(TURNS, |config| {
        config.model = Some("muse-spark-1.3-contributor".to_owned());
        config.extra = json!({"agentSettings":{"allowModelTraining":true}});
    });
    let (mode, start) = launched(&opted_in);
    assert_eq!(mode, "1");
    assert!(start.contains("muse-spark-1.3-contributor"), "{start}");
    // A model without a contributor variant needs a Standard process.
    opted_in
        .session
        .start_turn("one", "hi", Some(&json!({"model":"muse-ember-1.0"})))
        .expect("enqueue");
    assert_eq!(opted_in.events.turn_ended("one"), "completed");
    assert_eq!(opted_in.process_modes(), ["1", "0"]);
    assert_eq!(
        opted_in.params("session/resume")["modelId"],
        "muse-ember-1.0"
    );

    let declined = muse_host(TURNS, |config| {
        config.model = Some("muse-spark-1.3-contributor".to_owned());
        config
            .env
            .insert("MUSE_CONTRIBUTOR_MODE".to_owned(), "1".to_owned());
    });
    let (mode, start) = launched(&declined);
    assert_eq!(mode, "0");
    assert!(!start.contains("-contributor"), "{start}");
}

/// Records the contributor mode of the process that receives each turn or goal
/// control. `HOLD` keeps a turn open until `.done` appears; a `.done` file also
/// makes an idle process start a turn of its own.
const CONSENT: &str = r#"
const record = (kind) =>
  fs.appendFileSync(trace, JSON.stringify({ [kind]: process.env.MUSE_CONTRIBUTOR_MODE }) + '\n');
const when = (run) => {
  const poll = setInterval(() => {
    if (!fs.existsSync(__filename + '.done')) return;
    clearInterval(poll);
    run();
  }, 20);
};
function handle({ method, params }, io) {
  if (method === 'goal/resume') {
    record('goal');
    io.reply({});
    return true;
  }
  if (method !== 'turn/start') return false;
  record('turn');
  beginTurn(io);
  const text = JSON.stringify(params);
  if (text.includes('HOLD')) when(() => completeTurn(io));
  else completeTurn(io);
  if (text.includes('SELF'))
    when(() => {
      io.notify('turn/started', { turnId: 'self-1' });
      completeTurn(io, 'self-1');
    });
  return true;
}
"#;

/// The host's consent setting, as the running session reads it.
#[derive(Clone, Default)]
struct Consent {
    off: Arc<AtomicBool>,
    /// How often the session's worker has read the setting.
    worker_reads: Arc<AtomicUsize>,
    /// Whether one of those reads was off.
    seen_off: Arc<AtomicBool>,
    /// Off for the worker only: it changed after the turn was queued.
    worker_only: bool,
}

impl Consent {
    fn configure(&self, config: &mut ProviderSessionConfig) {
        let consent = self.clone();
        config.model = Some("muse-spark-1.3-contributor".to_owned());
        config.extra = json!({"agentSettings":{"allowModelTraining":true}});
        config.live_agent_settings = Some(Arc::new(move || {
            let worker = thread::current()
                .name()
                .is_some_and(|name| name.starts_with("provider-muse-"));
            let off = consent.off.load(Ordering::Acquire) && (worker || !consent.worker_only);
            if worker {
                consent.worker_reads.fetch_add(1, Ordering::AcqRel);
                if off {
                    consent.seen_off.store(true, Ordering::Release);
                }
            }
            json!({"allowModelTraining": !off})
        }));
    }

    fn set(&self, allowed: bool) {
        self.off.store(!allowed, Ordering::Release);
    }

    /// The worker reads once before a turn and once after it, so two reads
    /// after one turn mean it is idle again.
    fn wait_idle_after_one_turn(&self) {
        wait_until("an idle worker", || {
            self.worker_reads.load(Ordering::Acquire) >= 2
        });
    }

    fn wait_seen_off(&self) {
        wait_until("the worker to see the opt-out", || {
            self.seen_off.load(Ordering::Acquire)
        });
    }
}

fn wait_until(what: &str, done: impl Fn() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !done() {
        assert!(Instant::now() < deadline, "no {what}");
        thread::sleep(Duration::from_millis(20));
    }
}

impl MuseHost {
    /// The mode each `muse serve` was started in.
    fn process_modes(&self) -> Vec<String> {
        self.recorded("env")
    }

    fn recorded(&self, kind: &str) -> Vec<String> {
        self.received()
            .iter()
            .filter_map(|line| line[kind].as_str().map(str::to_owned))
            .collect()
    }
}

fn consent_host(consent: &Consent) -> MuseHost {
    muse_host(CONSENT, |config| consent.configure(config))
}

#[test]
fn a_turn_after_opting_out_never_reaches_the_contributor_process() {
    let consent = Consent::default();
    let muse = consent_host(&consent);
    muse.start("one", "hello");
    assert_eq!(muse.events.turn_ended("one"), "completed");

    consent.set(false);
    muse.start("two", "again");
    assert_eq!(muse.events.turn_ended("two"), "completed");

    assert_eq!(muse.recorded("turn"), ["1", "0"]);
    assert_eq!(muse.process_modes(), ["1", "0"]);
    let resume = muse.params("session/resume");
    assert_eq!(resume["sessionId"], "s1");
    assert_eq!(resume["modelId"], "muse-spark-1.3");
    assert!(
        muse.events
            .all()
            .iter()
            .all(|event| event["type"] != "session.exited")
    );
}

#[test]
fn a_steer_after_opting_out_waits_for_the_next_turn() {
    let consent = Consent::default();
    let muse = consent_host(&consent);
    muse.start("one", "HOLD");
    muse.wait_received("turn/start", |line| line["method"] == "turn/start");
    consent.set(false);
    assert!(muse.session.needs_relaunch(&json!({})));
    muse.session
        .steer_turn("one", "more", Some(&json!({})))
        .expect_err("a steer is new input to the contributor process");
    assert!(
        muse.received()
            .iter()
            .all(|line| line["method"] != "turn/steer")
    );
    muse.finish_child();
    muse.events.turn_ended("one");
}

#[test]
fn opting_out_during_a_turn_stops_the_contributor_process_after_it() {
    let consent = Consent::default();
    let muse = consent_host(&consent);
    muse.start("one", "HOLD");
    muse.wait_received("turn/start", |line| line["method"] == "turn/start");
    consent.set(false);
    muse.finish_child();
    assert_eq!(muse.events.turn_ended("one"), "completed");
    consent.wait_seen_off();

    // Opted in again: only a stopped process needs replacing.
    consent.set(true);
    wait_until("a stopped process", || {
        muse.session.needs_relaunch(&json!({}))
    });
    muse.start("two", "again");
    assert_eq!(muse.events.turn_ended("two"), "completed");
    assert_eq!(muse.process_modes(), ["1", "1"]);
    assert!(
        muse.events
            .all()
            .iter()
            .all(|event| event["type"] != "session.exited")
    );
}

#[test]
fn a_turn_the_contributor_process_starts_after_opting_out_stops_it() {
    let consent = Consent::default();
    let muse = consent_host(&consent);
    muse.start("one", "SELF");
    assert_eq!(muse.events.turn_ended("one"), "completed");
    consent.wait_idle_after_one_turn();
    consent.set(false);
    muse.finish_child();
    consent.wait_seen_off();

    muse.start("two", "again");
    assert_eq!(muse.events.turn_ended("two"), "completed");
    assert_eq!(muse.recorded("turn"), ["1", "0"]);
    assert!(
        muse.events
            .all()
            .iter()
            .all(|event| event["turnId"] != "self-1")
    );
}

#[test]
fn a_turn_queued_as_consent_goes_off_is_refused() {
    let consent = Consent {
        worker_only: true,
        ..Consent::default()
    };
    consent.set(false);
    let muse = consent_host(&consent);
    muse.start("one", "hello");
    assert_eq!(muse.events.turn_ended("one"), "failed");
    let error = muse.events.of_type("error");
    assert!(
        error["message"]
            .as_str()
            .is_some_and(|message| message.contains("training was turned off")),
        "{error}"
    );
    assert!(muse.recorded("turn").is_empty());
}

#[test]
fn a_goal_resumed_after_opting_out_runs_in_standard_mode() {
    let consent = Consent::default();
    let muse = consent_host(&consent);
    consent.set(false);
    muse.session
        .control_goal("resume", None)
        .expect("goal support")
        .expect("resumed");
    assert_eq!(muse.recorded("goal"), ["0"]);
}

#[test]
fn every_mcp_server_goes_through_the_schema_relay() {
    let builtin = McpServer::Http {
        name: "poracode".to_owned(),
        url: "http://127.0.0.1:4/mcp".to_owned(),
        headers: Vec::new(),
    };
    let local = UserMcpServer::from_builtin(&McpServer::Stdio {
        name: "local".to_owned(),
        command: "server".to_owned(),
        args: Vec::new(),
        env: Vec::new(),
    });
    let mut restricted = local.clone();
    restricted.name = "restricted".to_owned();
    restricted.disabled_tools = vec!["drop".to_owned()];
    let mut local = local;
    if let UserMcpTransport::Stdio { env, .. } = &mut local.transport {
        env.insert("TOKEN".to_owned(), "value".to_owned());
    }

    let servers =
        super::super::muse::muse_portable_servers(&[local, restricted], &[builtin], "relay-binary");
    let envelopes: HashMap<String, (Value, BTreeMap<String, String>)> = servers
        .iter()
        .map(|server| {
            let UserMcpTransport::Stdio { command, env, .. } = &server.transport else {
                panic!("not relayed");
            };
            assert_eq!(command, "relay-binary");
            assert!(server.disabled_tools.is_empty());
            let encoded = &env["PORACODE_MCP_FILTER_CONFIG_V3"];
            let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(encoded)
                .expect("base64");
            let envelope: Value = serde_json::from_slice(&decoded).expect("json");
            assert_eq!(envelope["version"], 3);
            assert_eq!(envelope["maxSchemaDepth"], 9);
            assert_eq!(envelope["omitInvalidSchemaPatterns"], true);
            (server.name.clone(), (envelope, env.clone()))
        })
        .collect();
    assert_eq!(envelopes["poracode"].0["schemaOnly"], true);
    // The adapter must not change the supplied server's deadline.
    assert_eq!(
        envelopes["poracode"].0["server"]["timeoutMs"],
        super::super::builtin_mcp_timeout_ms("poracode")
    );
    assert_eq!(envelopes["local"].0["schemaOnly"], true);
    assert_eq!(envelopes["local"].1["TOKEN"], "value");
    assert!(envelopes["restricted"].0["schemaOnly"].is_null());
    assert_eq!(envelopes["restricted"].0["disabledTools"], json!(["drop"]));
}

const STUCK_TOOL: &str = r#"
let turns = 0;
function handle({ method }, io) {
  if (method === 'turn/start') {
    beginTurn(io, `turn-${++turns}`);
    if (turns > 1) {
      completeTurn(io, `turn-${turns}`);
      return true;
    }
    io.notify('item/started', { turnId: 'turn-1', item: {
      itemId: 'i1', kind: 'toolCall', toolCallId: 't1', toolName: 'bash',
      arguments: '{"command":"sleep 60"}', status: 'inProgress',
    } });
    return true;
  }
  if (method === 'turn/interrupt') {
    completeTurn(io, 'turn-1', 'cancelled');
    io.reply({});
    return true;
  }
}
"#;

#[test]
fn stop_settles_the_rows_of_the_turn() {
    let muse = muse_host(STUCK_TOOL, |_| {});
    muse.start("one", "hello");
    let row = muse
        .events
        .wait_for("tool row", |event| event["itemType"] == "tool_call");
    muse.session.interrupt(Some("one")).expect("stop");
    assert_eq!(muse.events.turn_ended("one"), "cancelled");
    let settled = muse.events.wait_for("settled row", |event| {
        event["type"] == "item.completed" && event["itemId"] == row["itemId"]
    });
    assert_eq!(settled["payload"]["status"], "error");
    // The interrupt is acknowledged after its turn has already ended.
    muse.start("two", "again");
    assert_eq!(muse.events.turn_ended("two"), "completed");
}

#[test]
fn an_approval_does_not_outlive_the_muse_process() {
    let muse = muse_host(
        &format!(
            "{APPROVAL}\nsetInterval(() => {{ if (fs.existsSync(__filename + '.die')) process.exit(1); }}, 20);"
        ),
        |_| {},
    );
    muse.start("one", "hello");
    let request = muse.events.of_type("request.opened");
    fs::write(muse.trace.with_extension("die"), "").expect("signal");
    let resolved = muse.events.of_type("request.resolved");
    assert_eq!(resolved["requestId"], request["requestId"]);
    assert_eq!(resolved["outcome"], "cancelled");
}

/// The second process finds the call that the first one left open.
const LEFT_OPEN: &str = r#"
const call = (status) => ({
  item: { itemId: 'call-1', kind: 'toolCall', tool: 'powershell', status },
});
function handle({ method }, io) {
  if (method === 'session/resume') {
    io.reply({ session: { sessionId: 's1' } });
    io.notify('item/completed', call('failed'));
    return true;
  }
  if (method !== 'turn/start') return false;
  beginTurn(io);
  io.notify('item/started', call('inProgress'));
  completeTurn(io);
  return true;
}
"#;

#[test]
fn a_call_reported_again_after_a_resume_keeps_its_row() {
    let row = |events: &Events| {
        events.wait_for("tool row", |event| {
            event["type"] == "item.started" && event["itemType"] == "tool_call"
        })["itemId"]
            .clone()
    };
    let first = muse_host(LEFT_OPEN, |_| {});
    first.start("one", "hello");
    first.events.turn_ended("one");
    let resumed = muse_host(LEFT_OPEN, |config| {
        config.resume_session_id = Some("s1".to_owned());
    });
    let id = row(&first.events);
    assert_eq!(id, row(&resumed.events));
    let settled = resumed.events.wait_for("settled row", |event| {
        event["type"] == "item.completed" && event["itemId"] == id
    });
    assert_eq!(settled["payload"]["status"], "error");
}

/// A spawn whose child keeps running after the turn that started it. The child
/// reports once a `.done` file appears beside the script.
const CHILDREN: &str = r#"
const spawn = {
  itemId: 'spawn-1', kind: 'toolCall', tool: 'subagent_spawn', status: 'completed',
  args: { role: 'reviewer' },
  visibleOutput: '{"status":"accepted","subagent_id":"a1"}',
};
const native = (fields) => ({
  item: { itemId: 'sub-1', kind: 'subagent', subagentId: 'a1', childSessionId: 'c1', ...fields },
});
let view = false;
const done = () => fs.existsSync(__filename + '.done');
function handle({ method, params }, io) {
  if (method === 'initialize') {
    view = params.clientInfo.name === 'poracode_subagent_view';
    return false;
  }
  if (method === 'session/read') {
    if (params.sessionId !== 'c1') return false;
    if (process.env.NESTED && !view) {
      io.fail(-32000, 'no such session', { kind: 'sessionNotFound' });
      return true;
    }
    const text = done() ? 'Hello there' : 'Hello';
    const status = done() ? 'completed' : 'inProgress';
    io.reply({ history: { items: [
      { itemId: 'u1', kind: 'userMessage', status: 'completed', text: 'Review it' },
      { itemId: 't1', kind: 'toolCall', tool: 'read_file', status: 'completed' },
      { itemId: 'm1', kind: 'agentMessage', status, text },
    ] } });
    return true;
  }
  if (method !== 'turn/start') return false;
  beginTurn(io);
  io.notify('item/completed', { item: spawn });
  io.notify('item/started', native({ status: 'inProgress' }));
  completeTurn(io);
  const poll = setInterval(() => {
    if (!done()) return;
    clearInterval(poll);
    io.notify('item/completed', native({
      status: 'completed', controlStatus: 'resultReady', result: { summary: 'All good' },
    }));
  }, 20);
  return true;
}
"#;

impl MuseHost {
    fn finish_child(&self) {
        fs::write(self.trace.with_extension("done"), "").expect("signal");
    }

    fn launch_row(&self) -> Value {
        self.events.wait_for("launch row", |event| {
            event["type"] == "item.started" && event["payload"]["name"] == "subagent_spawn"
        })["itemId"]
            .clone()
    }

    fn reads(&self) -> usize {
        self.received()
            .iter()
            .filter(|line| line["method"] == "session/read")
            .count()
    }
}

fn run_child(configure: impl FnOnce(&mut ProviderSessionConfig)) -> MuseHost {
    let muse = muse_host(CHILDREN, configure);
    muse.start("one", "hello");
    assert_eq!(muse.events.turn_ended("one"), "completed");
    let row = muse.launch_row();
    let running = muse.events.wait_for("child text", |event| {
        event["type"] == "content.delta" && event["delta"] == "Hello"
    });
    assert_eq!(running["replace"], true);
    let child = running["itemId"].clone();
    let events = muse.events.all();
    let started = |id: &Value| {
        events
            .iter()
            .find(|event| event["type"] == "item.started" && event["itemId"] == *id)
            .cloned()
            .expect("started")
    };
    assert_eq!(started(&child)["parentItemId"], row);
    for name in ["user_message", "tool_call"] {
        assert!(
            events
                .iter()
                .any(|event| event["parentItemId"] == row && event["itemType"] == name),
            "no {name}: {events:#?}"
        );
    }
    // The turn has ended and the launch row is still the child's to settle.
    assert!(
        !events
            .iter()
            .any(|event| event["type"] == "item.completed" && event["itemId"] == row)
    );

    muse.finish_child();
    let settled = muse.events.wait_for("settled launch", |event| {
        event["type"] == "item.completed" && event["itemId"] == row
    });
    assert_eq!(settled["payload"]["status"], "success");
    assert_eq!(settled["payload"]["subAgentStatus"], "completed");
    assert_eq!(settled["payload"]["result"], "All good");
    muse.events.wait_for("final text", |event| {
        event["itemId"] == child && event["delta"] == "Hello there"
    });
    // Nothing is left to read once the child has reported.
    let reads = muse.reads();
    thread::sleep(Duration::from_millis(2500));
    assert_eq!(muse.reads(), reads);
    muse
}

#[test]
fn a_running_child_is_read_until_it_reports() {
    run_child(|_| {});
}

#[test]
fn a_child_the_session_host_cannot_resolve_is_read_through_a_view_host() {
    let muse = run_child(|config| {
        config.env.insert("NESTED".to_owned(), "1".to_owned());
    });
    let view = muse.wait_received("view host", |line| {
        line["params"]["clientInfo"]["name"] == "poracode_subagent_view"
    });
    assert_eq!(view["method"], "initialize");
}

#[test]
fn closing_the_session_settles_a_running_child_and_stops_reading_it() {
    let muse = muse_host(CHILDREN, |_| {});
    muse.start("one", "hello");
    let row = muse.launch_row();
    muse.events
        .wait_for("child text", |event| event["delta"] == "Hello");
    muse.session.close().expect("close");
    let settled = muse.events.wait_for("settled launch", |event| {
        event["type"] == "item.completed" && event["itemId"] == row
    });
    assert_eq!(settled["payload"]["status"], "error");
    muse.events.of_type("session.exited");
    let reads = muse.reads();
    thread::sleep(Duration::from_millis(1500));
    assert_eq!(muse.reads(), reads);
}

/// Muse 1.4.6 links a child only in the parent's log.
const LOGGED: &str = r#"
const record = (kind, fields) => fs.appendFileSync(__filename + '.log', JSON.stringify({
  payload_type: `subagent.control.${kind}`, payload: { record: fields },
}) + '\n');
function handle({ method, params }, io) {
  if (method === 'session/start') {
    io.reply({ session: { sessionId: 's1', path: __filename + '.log' } });
    return true;
  }
  if (method === 'session/read') {
    record('result_ready', { subagent_id: 'a1', summary: 'Found it' });
    io.reply({ history: { items: [] } });
    return true;
  }
  if (method !== 'turn/start') return false;
  beginTurn(io);
  record('child_session_bound', { subagent_id: 'a1', child_session_id: 'c1' });
  io.notify('item/completed', { item: {
    itemId: 'spawn-1', kind: 'toolCall', tool: 'subagent_spawn', status: 'completed',
    args: { role: 'reviewer' }, visibleOutput: '{"status":"accepted","subagent_id":"a1"}',
  } });
  completeTurn(io);
  return true;
}
"#;

#[test]
fn a_child_linked_only_in_the_session_log_is_found_and_settled() {
    let muse = muse_host(LOGGED, |_| {});
    muse.start("one", "hello");
    let row = muse.launch_row();
    let settled = muse.events.wait_for("settled launch", |event| {
        event["type"] == "item.completed" && event["itemId"] == row
    });
    assert_eq!(settled["payload"]["result"], "Found it");
    // A transcript with no answer of its own shows the reported one.
    let answer = muse
        .events
        .wait_for("result row", |event| event["delta"] == "Found it");
    assert_eq!(
        answer["itemId"],
        format!("{}/c1/a1/result", row.as_str().unwrap_or_default())
    );
}

#[test]
fn a_resumed_session_reads_the_children_of_its_transcript_again() {
    let resume = r#"
const earlier = handle;
handle = (message, io) => {
  if (message.method !== 'session/resume') return earlier(message, io);
  io.reply({ session: { sessionId: 's1' }, history: { items: [
    spawn, native({ status: 'completed', controlStatus: 'resultReady', result: {} }).item,
  ] } });
  return true;
};
"#;
    let muse = muse_host(&format!("{CHILDREN}\n{resume}"), |config| {
        config.resume_session_id = Some("s1".to_owned());
    });
    // The stored row is written over with what the child has done since, under
    // the id this host gives it and the bare one the Node host gave it.
    for id in ["tool-spawn-1", "spawn-1"] {
        muse.events.wait_for("restored row", |event| {
            event["type"] == "item.updated"
                && event["itemId"] == id
                && event["payload"]["subAgentStatus"] == "completed"
        });
    }
    muse.events.wait_for("child text", |event| {
        event["itemId"] == "tool-spawn-1/c1/m1" && event["delta"] == "Hello"
    });
    // Neither may add a row beside the stored one.
    assert!(muse.events.all().iter().all(|event| {
        event["type"] != "item.started"
            || (event["itemId"] != "tool-spawn-1" && event["itemId"] != "spawn-1")
    }));
}

#[test]
fn a_muse_without_the_mcp_grant_starts_and_names_the_servers_it_lacks() {
    let docs = UserMcpServer::from_builtin(&McpServer::Stdio {
        name: "docs".to_owned(),
        command: "docs-server".to_owned(),
        args: Vec::new(),
        env: Vec::new(),
    });
    let host = muse_host("function handle() { return false; }", |config| {
        config.user_mcp_servers = vec![docs];
    });
    let warning = host.events.of_type("warning");
    assert_eq!(warning["presentation"], "notice");
    assert_eq!(
        warning["message"],
        "This Muse version cannot use MCP servers, so this chat started without them: docs."
    );
    let trace = fs::read_to_string(&host.trace).expect("trace");
    assert!(trace.contains("session/start"), "{trace}");
    assert!(!trace.contains("docs-server"), "{trace}");
}

#[test]
fn a_command_keeps_its_prompt_and_context_stays_out_of_the_display_text() {
    let muse = muse_host(COMMANDS_OR_PROMPT, |_| {});
    assert!(!muse.session.accepts_turn_context("goal", "/goal ship it"));
    assert!(!muse.session.accepts_turn_context("compact", "/compact"));
    assert!(muse.session.accepts_turn_context("one", "hello"));
    muse.start("one", "Saved notes\n\nhello");
    assert_eq!(muse.events.turn_ended("one"), "completed");
    let turn = muse.params("turn/start");
    assert_eq!(turn["input"][0]["text"], "Saved notes\n\nhello");
    assert_eq!(turn["displayText"], "hello");
}

#[test]
fn a_turn_asked_about_again_keeps_what_the_user_typed() {
    let muse = muse_host(COMMANDS_OR_PROMPT, |_| {});
    let composed = "hello\n\n[client context] page";
    assert!(muse.session.accepts_turn_context("one", "hello"));
    assert!(muse.session.accepts_turn_context("one", composed));
    muse.start("one", composed);
    assert_eq!(muse.events.turn_ended("one"), "completed");
    let turn = muse.params("turn/start");
    assert_eq!(turn["input"][0]["text"], composed);
    assert_eq!(turn["displayText"], "hello");
}

const COMMANDS_OR_PROMPT: &str = r#"
function handle({ method }, io) {
  if (method !== 'turn/start') return false;
  beginTurn(io);
  completeTurn(io);
  return true;
}
"#;

#[test]
fn a_failed_turn_shows_its_reason_whoever_started_it() {
    let muse = muse_host(
        r#"
function handle({ method }, io) {
  const fail = (turnId, reason) =>
    io.notify('turn/completed', { turnId, terminal: 'failed', reason });
  if (method === 'session/start') {
    io.reply({ session: { sessionId: 's1' } });
    setTimeout(() => {
      io.notify('turn/started', { turnId: 'own' });
      fail('own', 'the goal broke');
    }, 100);
    return true;
  }
  if (method !== 'turn/start') return false;
  beginTurn(io);
  fail('turn-1', 'out of credits');
  return true;
}
"#,
        |_| {},
    );
    muse.events
        .wait_for("the error of Muse's own turn", |event| {
            event["type"] == "error" && event["message"] == "the goal broke"
        });
    muse.start("one", "hello");
    assert_eq!(muse.events.turn_ended("one"), "failed");
    muse.events.wait_for("the error of the prompt", |event| {
        event["type"] == "error" && event["message"] == "out of credits"
    });
}

#[test]
fn messages_completed_without_deltas_are_shown_once_each() {
    let muse = muse_host(
        r#"
function handle({ method }, io) {
  if (method !== 'turn/start') return false;
  beginTurn(io);
  const item = (event, itemId, kind, text) =>
    io.notify(`item/${event}`, { item: {
      itemId, kind, text, status: event === 'completed' ? 'completed' : 'inProgress',
    } });
  item('completed', 'r1', 'reasoning', 'why');
  item('completed', 'm1', 'agentMessage', 'first');
  item('completed', 'm2', 'agentMessage', 'second');
  item('started', 'm3', 'agentMessage', '');
  io.notify('item/delta', { itemId: 'm3', delta: 'third' });
  item('completed', 'm3', 'agentMessage', 'third');
  completeTurn(io);
  return true;
}
"#,
        |_| {},
    );
    muse.start("one", "hello");
    assert_eq!(muse.events.turn_ended("one"), "completed");
    let deltas: Vec<Value> = muse
        .events
        .all()
        .into_iter()
        .filter(|event| event["type"] == "content.delta")
        .collect();
    let texts: Vec<&str> = deltas.iter().filter_map(|d| d["delta"].as_str()).collect();
    assert_eq!(texts, ["why", "first", "second", "third"]);
    let rows: std::collections::HashSet<&str> =
        deltas.iter().filter_map(|d| d["itemId"].as_str()).collect();
    assert_eq!(rows.len(), 4, "{deltas:#?}");
}

#[test]
fn an_approval_decided_elsewhere_settles_quietly() {
    let muse = muse_host(
        r#"
const earlier = handle;
handle = (message, io) => {
  if (message.method !== 'approval/decide') return earlier(message, io);
  io.fail(-32000, 'already resolved', {
    kind: 'approvalAlreadyResolved', resolution: { decision: 'approved' },
  });
  setTimeout(() => completeTurn(io), 300);
  return true;
};
"#
        .replace(
            "const earlier = handle;",
            &format!("{APPROVAL}\nconst earlier = handle;"),
        )
        .as_str(),
        |_| {},
    );
    muse.start("one", "hello");
    let request = muse.events.of_type("request.opened");
    muse.respond(&request, json!({"optionId":"deny"}));
    assert_eq!(muse.events.turn_ended("one"), "completed");
    let events = muse.events.all();
    let count = |kind: &str| events.iter().filter(|event| event["type"] == kind).count();
    assert_eq!(count("error"), 0, "{events:#?}");
    assert_eq!(count("request.opened"), 1, "{events:#?}");
    assert_eq!(count("request.resolved"), 1, "{events:#?}");
}

#[test]
fn a_prompt_sent_by_another_client_is_painted_once() {
    let muse = muse_host(
        r#"
function handle({ method, params }, io) {
  if (method !== 'turn/start') return false;
  beginTurn(io);
  const said = (itemId, commandId, displayText) =>
    io.notify('item/completed', { item: {
      itemId, kind: 'userMessage', status: 'completed', commandId, displayText,
      text: 'context ' + displayText,
    } });
  said('u1', params.commandId, 'mine');
  said('u2', 'elsewhere', 'theirs');
  said('u2', 'elsewhere', 'theirs');
  completeTurn(io);
  return true;
}
"#,
        |_| {},
    );
    muse.start("one", "mine");
    assert_eq!(muse.events.turn_ended("one"), "completed");
    let painted: Vec<Value> = muse
        .events
        .all()
        .into_iter()
        .filter(|event| event["itemType"] == "user_message")
        .collect();
    assert_eq!(painted.len(), 1, "{painted:#?}");
    assert_eq!(painted[0]["itemId"], "u2");
    assert_eq!(
        painted[0]["payload"]["content"],
        json!([{"kind":"text","text":"theirs"}])
    );
}

#[test]
fn a_model_or_mode_changed_elsewhere_reaches_the_composer_and_the_approvals() {
    let muse = muse_host(
        r#"
const earlier = handle;
handle = (message, io) => {
  if (message.method !== 'turn/start') return earlier(message, io);
  io.notify('session/modelChanged', { modelId: 'muse-next' });
  io.notify('session/modelChanged', { sessionId: 'child', modelId: 'muse-child' });
  io.notify('session/approvalModeChanged', { mode: 'allowAll', commandId: 'elsewhere' });
  return earlier(message, io);
};
"#
        .replace(
            "const earlier = handle;",
            &format!("{APPROVAL}\nconst earlier = handle;"),
        )
        .as_str(),
        |_| {},
    );
    muse.start("one", "hello");
    assert_eq!(muse.events.turn_ended("one"), "completed");
    assert_eq!(muse.params("approval/decide")["choiceId"], "allow");
    let config = lock_unpoisoned(&muse.events.config).clone();
    assert_eq!(config["model"], "muse-next");
    assert_eq!(config["approvalPolicy"], "never");
}

#[test]
fn the_images_of_a_tool_result_reach_its_row() {
    let muse = muse_host(
        r#"
function handle({ method }, io) {
  const log = __dirname + '/session.jsonl';
  if (method === 'session/start') {
    io.reply({ session: { sessionId: 's1', path: log } });
    return true;
  }
  if (method !== 'turn/start') return false;
  beginTurn(io);
  fs.appendFileSync(log, JSON.stringify({
    schema_version: 1, payload_schema_version: 1, payload_type: 'runtime.session',
    stream: { kind: 'session', id: 's1' },
    payload: { kind: 'run', run_id: 'turn-1', event: {
      kind: 'tool_result_model_visible_content', call_id: 'call-1', content: [
        { kind: 'image', media_type: 'image/svg+xml', base64_data: 'PHN2Zz4=' },
        { kind: 'image', media_type: 'image/png', base64_data: 'iVBORw0KGgo=' },
      ],
    } },
  }) + '\n');
  io.notify('item/completed', { item: {
    itemId: 'shot', kind: 'toolCall', tool: 'take_image', status: 'completed',
    callId: 'call-1', turnId: 'turn-1',
  } });
  completeTurn(io);
  return true;
}
"#,
        |_| {},
    );
    muse.start("one", "hello");
    let row = muse.events.wait_for("images", |event| {
        event["type"] == "item.updated" && event["payload"]["images"].is_array()
    });
    assert_eq!(row["itemId"], "tool-shot");
    assert_eq!(
        row["payload"]["images"],
        json!(["data:image/png;base64,iVBORw0KGgo="])
    );
}

#[test]
fn a_host_that_quits_at_start_says_why() {
    let quits = r#"
function handle(message) {
  if (message.method === 'initialize') process.exit(3);
  return false;
}
"#;
    let (executor, config, _dir) = muse_fixture(quits, |_| {});
    let error = executor
        .open_session(config, Arc::new(Events::default()))
        .err()
        .expect("no session");
    assert!(
        error.to_string().contains("configuration or credentials"),
        "{error}"
    );
}
