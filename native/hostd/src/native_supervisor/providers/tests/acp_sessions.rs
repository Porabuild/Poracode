//! A live ACP session against a scripted agent: what it says between turns.

use super::super::*;
use crate::native_supervisor::ExecdClientConfig;

const AGENT: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 's1', update } });
process.stdout.write('Agent is starting\n');
let prompts = 0;
let held;
let chosen = 'none';
lines.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    const agentCapabilities = { loadSession: true, promptCapabilities: { image: true } };
    send({ id, result: { protocolVersion: 1, agentCapabilities } });
  } else if (method === 'session/load') {
    send({ id, result: {} });
  } else if (method === 'session/new') {
    update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'init' }] });
    const modes = { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] };
    send({ id, result: { sessionId: 's1', modes } });
  } else if (method === 'session/set_model') {
    chosen = params.modelId;
    send({ id, result: {} });
  } else if (method === 'session/cancel') {
    send({ id: held, error: { code: -32603, message: 'Request was aborted.' } });
  } else if (method === 'session/prompt') {
    if (params.prompt[0].text === 'hold') return void (held = id);
    const first = params.prompt[0];
    const said = first.type !== 'text' ? `got ${first.type}` : 'answer';
    const answer = { type: 'text', text: first.text === 'model' ? chosen : said };
    update({ sessionUpdate: 'agent_message_chunk', content: answer });
    send({ id, result: { stopReason: 'end_turn' } });
    if (++prompts > 1) return process.stdout.end(() => process.exit(0));
    setTimeout(() => {
      update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
      const content = { type: 'text', text: 'background done' };
      update({ sessionUpdate: 'agent_message_chunk', content });
    }, 200);
  }
});
"#;

#[derive(Default)]
struct Seen {
    events: Vec<Value>,
    commands: Vec<Value>,
    config: serde_json::Map<String, Value>,
}

#[derive(Default)]
struct Sink(Mutex<Seen>, Condvar);

impl ProviderEventSink for Sink {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.0).events.push(event);
        self.1.notify_all();
    }
    fn on_slash_commands(&self, commands: Value) {
        lock_unpoisoned(&self.0).commands.push(commands);
        self.1.notify_all();
    }
    fn update_config(&self, change: &mut dyn FnMut(&mut serde_json::Map<String, Value>)) {
        change(&mut lock_unpoisoned(&self.0).config);
        self.1.notify_all();
    }
}

impl Sink {
    fn wait(&self, what: &str, done: impl Fn(&Seen) -> bool) {
        let (seen, result) = self
            .1
            .wait_timeout_while(lock_unpoisoned(&self.0), Duration::from_secs(20), |seen| {
                !done(seen)
            })
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert!(!result.timed_out(), "no {what}: {:?}", seen.events);
    }
}

fn of_type<'a>(seen: &'a Seen, kind: &'a str) -> impl Iterator<Item = &'a Value> {
    seen.events
        .iter()
        .filter(move |event| event["type"] == kind)
}

/// A session on the scripted agent, with the thread in agent mode.
fn open(resume: Option<&str>) -> Opened {
    open_on(RuntimeLane::Acp, "qwen", resume)
}

type Opened = (Arc<dyn ProviderSessionHandle>, Arc<Sink>, tempfile::TempDir);

fn open_on(lane: RuntimeLane, provider: &str, resume: Option<&str>) -> Opened {
    let dir = tempfile::tempdir().expect("fixture");
    let script = dir.path().join("agent.js");
    std::fs::write(&script, AGENT).expect("agent script");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let mut config =
        ProviderSessionConfig::new(provider, "thread", dir.path().to_string_lossy().as_ref())
            .with_command_override("node")
            .with_args_override(vec![script.to_string_lossy().into_owned()]);
    config.resume_session_id = resume.map(str::to_owned);
    let manifests = default_class1_acp_manifests();
    let manifest = manifests.iter().find(|m| m.id == provider);
    let sink = Arc::new(Sink::default());
    lock_unpoisoned(&sink.0)
        .config
        .insert("mode".to_owned(), json!("agent"));
    let session = open_acp_session(
        &execd,
        lane,
        manifest,
        &config,
        Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
    )
    .expect("session");
    (session, sink, dir)
}

#[test]
fn work_reported_between_turns_is_shown_in_its_own_turn() {
    let (session, sink, _dir) = open(None);
    sink.wait("commands", |seen| {
        seen.commands
            .last()
            .is_some_and(|commands| commands[0]["id"] == "init")
    });

    session
        .start_turn("one", "hello", Some(&json!({})))
        .expect("enqueue");
    sink.wait("background text", |seen| {
        of_type(seen, "content.delta").any(|event| event["delta"] == "background done")
    });
    let own = {
        let seen = lock_unpoisoned(&sink.0);
        assert_eq!(seen.config["mode"], "plan");
        assert_eq!(of_type(&seen, "turn.started").count(), 2);
        assert_eq!(of_type(&seen, "turn.completed").count(), 1);
        of_type(&seen, "turn.started")
            .last()
            .and_then(|event| event["turnId"].as_str())
            .expect("turn id")
            .to_owned()
    };
    assert_ne!(own, "one");

    session
        .start_turn("two", "again", Some(&json!({"mode":"plan"})))
        .expect("enqueue");
    // The agent leaves after answering, with no request in flight.
    sink.wait("session exit", |seen| {
        of_type(seen, "session.exited").next().is_some()
    });
    let seen = lock_unpoisoned(&sink.0);
    let turns: Vec<(&str, &str)> = seen
        .events
        .iter()
        .filter_map(|event| {
            let kind = event["type"].as_str()?.strip_prefix("turn.")?;
            Some((kind, event["turnId"].as_str()?))
        })
        .collect();
    assert_eq!(
        turns,
        [
            ("started", "one"),
            ("completed", "one"),
            ("started", &own),
            ("completed", &own),
            ("started", "two"),
            ("completed", "two"),
        ]
    );
}

#[test]
fn a_self_started_turn_can_be_stopped() {
    let (session, sink, _dir) = open(None);
    session
        .start_turn("one", "hello", Some(&json!({})))
        .expect("enqueue");
    sink.wait("self-started turn", |seen| {
        of_type(seen, "turn.started").count() == 2
    });
    let own = of_type(&lock_unpoisoned(&sink.0), "turn.started")
        .last()
        .and_then(|event| event["turnId"].as_str())
        .expect("turn id")
        .to_owned();
    session.interrupt(Some(&own)).expect("interrupt");
    sink.wait("cancelled turn", |seen| {
        of_type(seen, "turn.completed")
            .any(|event| event["turnId"] == own.as_str() && event["state"] == "cancelled")
    });
}

#[test]
fn a_prompt_sent_right_after_resuming_is_answered() {
    let (session, sink, _dir) = open(Some("s1"));
    session
        .start_turn("one", "hello", Some(&json!({})))
        .expect("enqueue");
    sink.wait("turn end", |seen| {
        of_type(seen, "turn.completed").next().is_some()
    });
    let seen = lock_unpoisoned(&sink.0);
    assert!(of_type(&seen, "content.delta").any(|event| event["delta"] == "answer"));
}

#[test]
fn a_prompt_the_agent_aborts_after_stop_is_cancelled() {
    let (session, sink, _dir) = open(None);
    session
        .start_turn("one", "hold", Some(&json!({})))
        .expect("enqueue");
    sink.wait("turn start", |seen| {
        of_type(seen, "turn.started").next().is_some()
    });
    session.interrupt(Some("one")).expect("interrupt");
    sink.wait("turn end", |seen| {
        of_type(seen, "turn.completed").next().is_some()
    });
    let seen = lock_unpoisoned(&sink.0);
    assert_eq!(of_type(&seen, "error").count(), 0, "{:?}", seen.events);
    assert!(of_type(&seen, "turn.completed").all(|event| event["state"] == "cancelled"));
}

#[test]
fn the_fast_toggle_requests_the_fast_sibling_model() {
    let (session, sink, _dir) = open_on(RuntimeLane::GrokAcp, "grok", None);
    session
        .start_turn(
            "one",
            "model",
            Some(&json!({"model":"grok-4", "fast":true})),
        )
        .expect("enqueue");
    sink.wait("turn end", |seen| {
        of_type(seen, "turn.completed").next().is_some()
    });
    let seen = lock_unpoisoned(&sink.0);
    assert!(
        of_type(&seen, "content.delta").any(|event| event["delta"] == "grok-4-build-fast"),
        "{:?}",
        seen.events
    );
}

/// Starts on its own default whatever it was launched with, and answers with
/// the model it runs.
const OWN_DEFAULT: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
let model = 'default-model';
const configOptions = () => [{ type: 'select', id: 'model', name: 'Model', category: 'model',
  currentValue: model, options: ['default-model', 'picked'].map((value) => ({ value, name: value })) }];
lines.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1', configOptions: configOptions() } });
  } else if (method === 'session/set_config_option') {
    model = params.value;
    send({ id, result: { configOptions: configOptions() } });
  } else if (method === 'session/prompt') {
    const content = { type: 'text', text: process.argv.slice(2).join(' ') + ' runs ' + model };
    send({ method: 'session/update', params: { sessionId: 's1',
      update: { sessionUpdate: 'agent_message_chunk', content } } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
"#;

#[test]
fn a_model_the_agent_ignored_at_launch_is_selected_in_the_session() {
    let dir = tempfile::tempdir().expect("fixture");
    std::fs::write(dir.path().join("agent.js"), OWN_DEFAULT).expect("agent script");
    // The real launch arguments, which an override would replace.
    #[cfg(windows)]
    let command = {
        let command = dir.path().join("agent.cmd");
        std::fs::write(&command, "@node \"%~dp0agent.js\" %*\r\n").expect("command");
        command
    };
    #[cfg(unix)]
    let command = {
        use std::os::unix::fs::PermissionsExt as _;
        let command = dir.path().join("agent");
        let run = "#!/bin/sh\nexec node \"$(dirname \"$0\")/agent.js\" \"$@\"\n";
        std::fs::write(&command, run).expect("command");
        std::fs::set_permissions(&command, std::fs::Permissions::from_mode(0o755))
            .expect("executable");
        command
    };
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let home = dir.path().to_string_lossy().into_owned();
    let config = ProviderSessionConfig::new("kimi", "thread", home.as_str())
        .with_command_override(command.to_string_lossy().as_ref())
        .with_model("picked")
        .with_env("KIMI_CODE_HOME", home.as_str());
    let manifests = default_class1_acp_manifests();
    let sink = Arc::new(Sink::default());
    let session = open_acp_session(
        &execd,
        RuntimeLane::Acp,
        manifests.iter().find(|manifest| manifest.id == "kimi"),
        &config,
        Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
    )
    .expect("session");
    session
        .start_turn("one", "hello", Some(&json!({ "model": "picked" })))
        .expect("enqueue");
    sink.wait("turn end", |seen| {
        of_type(seen, "turn.completed").count() == 1
    });
    let said: String = of_type(&lock_unpoisoned(&sink.0), "content.delta")
        .filter_map(|event| event["delta"].as_str())
        .collect();
    let _ = session.close();
    assert_eq!(said, "-m picked acp runs picked");
}

#[test]
fn deepseek_images_are_linked_even_when_it_advertises_them() {
    for (provider, block) in [("qwen", "got image"), ("deepseek", "got resource_link")] {
        let (session, sink, dir) = open_on(RuntimeLane::Acp, provider, None);
        let image = dir.path().join("shot.png");
        std::fs::write(&image, [1, 2, 3]).expect("image");
        let segments = json!([{"kind":"attachment", "path":image}]);
        session
            .start_segmented_turn("one", "hello", None, Some(&segments))
            .expect("enqueue");
        sink.wait(block, |seen| json!(seen.events).to_string().contains(block));
    }
}

#[test]
fn a_profile_can_pin_where_the_agent_process_runs() {
    const PINNED: &str = r#"
require('fs').writeFileSync(__dirname + '/cwd', process.cwd());
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  const result = method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 's1' };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
});
"#;
    let dir = tempfile::tempdir().expect("fixture");
    let pinned = tempfile::tempdir().expect("pinned folder");
    let script = dir.path().join("agent.js");
    std::fs::write(&script, PINNED).expect("agent script");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let project = dir.path().to_string_lossy().into_owned();
    let mut config = ProviderSessionConfig::new("qwen", "thread", &project)
        .with_command_override("node")
        .with_args_override(vec![script.to_string_lossy().into_owned()]);
    config.extra = json!({ "agentProcessCwd": pinned.path() });
    let manifests = default_class1_acp_manifests();
    let session = open_acp_session(
        &execd,
        RuntimeLane::Acp,
        manifests.iter().find(|manifest| manifest.id == "qwen"),
        &config,
        Arc::new(Sink::default()),
    )
    .expect("session");
    let ran_in = std::fs::read_to_string(dir.path().join("cwd")).expect("agent folder");
    let _ = session.close();
    assert_eq!(
        std::fs::canonicalize(ran_in).expect("folder"),
        std::fs::canonicalize(pinned.path()).expect("folder")
    );
}
