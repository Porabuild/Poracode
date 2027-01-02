//! A scripted agent whose full-bypass mode is a launch flag.

use super::super::*;
use crate::native_supervisor::ExecdClientConfig;

/// Every prompt asks for a permission, then reports how the process was
/// launched, how the session was opened and what was answered.
const AGENT: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const bypass = ['--dangerously-skip-permissions', '--yolo'];
const flag = process.argv.some((arg) => bypass.includes(arg)) ? 'on' : 'off';
let opened = 'new';
let prompt;
lines.on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1' } });
  } else if (method === 'session/load') {
    opened = 'loaded ' + params.sessionId;
    const slow = require('fs').existsSync(__dirname + '/slow');
    setTimeout(() => send({ id, result: {} }), slow ? 1500 : 0);
  } else if (method === 'session/prompt') {
    prompt = id;
    send({
      id: 'ask',
      method: 'session/request_permission',
      params: {
        sessionId: 's1',
        toolCall: { toolCallId: 't', title: 'Run rm', rawInput: { command: 'rm' } },
        options: [
          { optionId: 'yes', kind: 'allow_once', name: 'Allow' },
          { optionId: 'no', kind: 'reject_once', name: 'Deny' },
        ],
      },
    });
  } else if (id === 'ask') {
    const text = `flag=${flag} ${opened} answer=${result.outcome.optionId}`;
    const content = { type: 'text', text };
    const update = { sessionUpdate: 'agent_message_chunk', content };
    send({ method: 'session/update', params: { sessionId: 's1', update } });
    send({ id: prompt, result: { stopReason: 'end_turn' } });
  }
});
"#;

#[derive(Default)]
pub(super) struct Sink(Mutex<Vec<Value>>, Condvar);

impl ProviderEventSink for Sink {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.0).push(event);
        self.1.notify_all();
    }

    fn on_status_change(&self, status: ThreadStatus, _attention: ThreadAttention) {
        if status == ThreadStatus::Error {
            self.on_runtime_event(json!({"type": "status.error"}));
        }
    }

    /// Records what the agent changed about its own settings.
    fn update_config(&self, change: &mut dyn FnMut(&mut serde_json::Map<String, Value>)) {
        let mut config = serde_json::Map::new();
        change(&mut config);
        self.on_runtime_event(json!({"type": "config.changed", "config": config}));
    }
}

impl Sink {
    pub(super) fn events(&self) -> Vec<Value> {
        lock_unpoisoned(&self.0).clone()
    }

    pub(super) fn wait(&self, what: &str, kind: &str, count: usize) -> Value {
        let found = |events: &[Value]| {
            events
                .iter()
                .filter(|event| event["type"] == kind)
                .nth(count - 1)
                .cloned()
        };
        let (events, result) = self
            .1
            .wait_timeout_while(
                lock_unpoisoned(&self.0),
                Duration::from_secs(20),
                |events| found(events).is_none(),
            )
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert!(!result.timed_out(), "no {what}: {events:?}");
        found(&events).expect("event")
    }

    pub(super) fn count(&self, kind: &str) -> usize {
        lock_unpoisoned(&self.0)
            .iter()
            .filter(|event| event["type"] == kind)
            .count()
    }
}

fn open(policy: &str) -> (Arc<dyn ProviderSessionHandle>, Arc<Sink>, tempfile::TempDir) {
    open_as("antigravity", policy)
}

fn open_as(
    provider: &str,
    policy: &str,
) -> (Arc<dyn ProviderSessionHandle>, Arc<Sink>, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("fixture");
    let script = dir.path().join("agent.js");
    std::fs::write(&script, AGENT).expect("agent script");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let manifest = default_class1_acp_manifests()
        .into_iter()
        .find(|manifest| manifest.id == provider);
    let lane = if manifest.is_some() {
        RuntimeLane::Acp
    } else {
        RuntimeLane::AntigravityAcp
    };
    let mut config =
        ProviderSessionConfig::new(provider, "thread", dir.path().to_string_lossy().as_ref())
            .with_command_override("node")
            .with_args_override(vec![script.to_string_lossy().into_owned()]);
    config.approval_mode = Some(policy.to_owned());
    // Transcripts are looked for here, never in the real home.
    for key in ["HOME", "USERPROFILE"] {
        config
            .env
            .insert(key.to_owned(), dir.path().to_string_lossy().into_owned());
    }
    let sink = Arc::new(Sink::default());
    let session = open_acp_session(
        &execd,
        lane,
        manifest.as_ref(),
        &config,
        Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
    )
    .expect("session");
    (session, sink, dir)
}

pub(super) fn said(sink: &Sink, turn: usize) -> String {
    let delta = sink.wait("answer", "content.delta", turn);
    delta["delta"].as_str().unwrap_or_default().to_owned()
}

/// Runs one turn under `policy`, denying whatever reaches the user.
fn deny_in_turn(session: &dyn ProviderSessionHandle, sink: &Sink, turn: usize, policy: &str) {
    let asked = sink.count("request.opened");
    session
        .start_turn(
            &format!("turn-{turn}"),
            "go",
            Some(&json!({"approvalPolicy": policy})),
        )
        .expect("enqueue");
    let request = sink.wait("permission request", "request.opened", asked + 1);
    session
        .respond_server_request(
            request["requestId"].as_str().expect("request id"),
            json!({"optionId": "no"}),
        )
        .expect("respond");
}

#[test]
fn a_full_bypass_session_launches_with_the_flag_and_answers_nothing_itself() {
    let (session, sink, _dir) = open("never");
    deny_in_turn(session.as_ref(), &sink, 1, "never");
    assert_eq!(said(&sink, 1), "flag=on new answer=no");
}

#[test]
fn the_flag_does_not_outlive_the_permission_level() {
    let (session, sink, _dir) = open("never");
    assert!(!session.needs_relaunch(&json!({"approvalPolicy": "bypassPermissions"})));
    assert!(!session.needs_relaunch(&json!({})));
    let lowered = json!({"approvalPolicy": "default"});
    assert!(session.needs_relaunch(&lowered));
    assert!(
        session
            .steer_turn("turn-0", "more", Some(&lowered))
            .is_err()
    );

    deny_in_turn(session.as_ref(), &sink, 1, "default");
    assert_eq!(said(&sink, 1), "flag=off loaded s1 answer=no");
    sink.wait("first turn end", "turn.completed", 1);
    // And back up again.
    deny_in_turn(session.as_ref(), &sink, 2, "never");
    assert_eq!(said(&sink, 2), "flag=on loaded s1 answer=no");
    sink.wait("second turn end", "turn.completed", 2);

    assert_eq!(session.session_id().as_deref(), Some("s1"));
    assert_eq!(sink.count("session.exited"), 0);
    session.close().expect("close");
    assert_eq!(sink.count("session.exited"), 1);
}

#[test]
fn copilot_takes_yolo_only_for_the_trusted_pick() {
    // Another full-bypass name is not the pick that adds the flag.
    let (session, sink, _dir) = open_as("copilot", "bypassPermissions");
    // The host still approves for it itself.
    session
        .start_turn(
            "turn-1",
            "go",
            Some(&json!({"approvalPolicy": "bypassPermissions"})),
        )
        .expect("enqueue");
    assert_eq!(said(&sink, 1), "flag=off new answer=yes");
    sink.wait("first turn end", "turn.completed", 1);

    assert!(session.needs_relaunch(&json!({"approvalPolicy": "never"})));
    deny_in_turn(session.as_ref(), &sink, 2, "never");
    assert_eq!(said(&sink, 2), "flag=on loaded s1 answer=no");
    sink.wait("second turn end", "turn.completed", 2);
    // Lowering it starts without the flag again.
    deny_in_turn(session.as_ref(), &sink, 3, "default");
    assert_eq!(said(&sink, 3), "flag=off loaded s1 answer=no");
    session.close().expect("close");
}

#[test]
fn a_stop_while_the_process_restarts_cancels_the_waiting_turn() {
    let (session, sink, dir) = open("never");
    std::fs::write(dir.path().join("slow"), "").expect("slow reload");
    let starting = Arc::clone(&session);
    let start = std::thread::spawn(move || {
        starting.start_turn("turn-1", "go", Some(&json!({"approvalPolicy": "default"})))
    });
    std::thread::sleep(Duration::from_millis(500));
    session.interrupt(Some("turn-1")).expect("stop");
    start.join().expect("start thread").expect("enqueue");
    assert_eq!(
        sink.wait("turn end", "turn.completed", 1)["state"],
        "cancelled"
    );
    assert_eq!(sink.count("request.opened"), 0);
}

const AUTO_FALLBACK_AGENT: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const offerAuto = process.env.OFFER_AUTO === '1';
const refuseAuto = process.env.REFUSE_AUTO === '1';
const modes = [
  { id: 'default', name: 'Default' },
  { id: 'accept-edits', name: 'Accept edits' },
  ...(offerAuto ? [{ id: 'auto', name: 'Auto' }] : []),
  { id: 'plan', name: 'Plan' },
];
let prompt;
lines.on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (method === 'session/new') {
    send({
      id,
      result: {
        sessionId: 's1',
        modes: { currentModeId: 'default', availableModes: modes },
        configOptions: [{
          id: 'mode',
          category: 'mode',
          type: 'select',
          currentValue: 'default',
          options: modes.map((m) => ({ value: m.id, name: m.name })),
        }],
      },
    });
  } else if (method === 'session/set_config_option') {
    if (refuseAuto && params.configId === 'mode' && params.value === 'auto') {
      send({ id, error: { code: -32602, message: 'Terminal sandbox unavailable for Auto mode' } });
    } else {
      send({
        id,
        result: {
          configOptions: [{
            id: 'mode',
            category: 'mode',
            type: 'select',
            currentValue: params.value,
            options: modes.map((m) => ({ value: m.id, name: m.name })),
          }],
        },
      });
    }
  } else if (method === 'session/prompt') {
    prompt = id;
    send({
      id: 'ask',
      method: 'session/request_permission',
      params: {
        sessionId: 's1',
        toolCall: {
          toolCallId: 't',
          kind: 'execute',
          title: 'git status',
          rawInput: { CommandLine: 'git status', BypassSandbox: true },
        },
        options: [
          { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
          { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
        ],
        _meta: { antigravity: { autoReview: { reason: 'Needs host git config access.' } } },
      },
    });
  } else if (id === 'ask') {
    const update = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `answered=${result.outcome.optionId}` },
    };
    send({ method: 'session/update', params: { sessionId: 's1', update } });
    send({ id: prompt, result: { stopReason: 'end_turn' } });
  }
});
"#;

fn open_antigravity_script(
    script_body: &str,
    policy: &str,
    extra_env: &[(&str, &str)],
) -> (Arc<dyn ProviderSessionHandle>, Arc<Sink>, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("fixture");
    let script = dir.path().join("agent.js");
    std::fs::write(&script, script_body).expect("agent script");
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
    config.approval_mode = Some(policy.to_owned());
    for key in ["HOME", "USERPROFILE"] {
        config
            .env
            .insert(key.to_owned(), dir.path().to_string_lossy().into_owned());
    }
    for (k, v) in extra_env {
        config.env.insert((*k).to_owned(), (*v).to_owned());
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
fn unavailable_auto_mode_warns_syncs_config_and_normalizes_antigravity_approval() {
    let (session, sink, _dir) = open_antigravity_script(AUTO_FALLBACK_AGENT, "auto", &[]);
    session
        .start_turn("turn-1", "go", Some(&json!({"approvalPolicy": "auto"})))
        .expect("enqueue");
    let request = sink.wait("permission request", "request.opened", 1);
    assert_eq!(request["requestType"], "command_execution_approval");
    assert_eq!(
        request["payload"]["details"]["input"]["command"],
        "git status"
    );
    assert_eq!(
        request["payload"]["details"]["decisionReason"],
        "Needs host git config access."
    );
    session
        .respond_server_request(
            request["requestId"].as_str().expect("request id"),
            json!({"optionId": "allow"}),
        )
        .expect("respond");
    sink.wait("turn end", "turn.completed", 1);

    let events = sink.events();
    let warnings: Vec<_> = events.iter().filter(|e| e["type"] == "warning").collect();
    assert_eq!(warnings.len(), 1, "events: {events:?}");
    let msg = warnings[0]["message"].as_str().unwrap_or_default();
    assert!(msg.contains("\"auto\"") && msg.contains("\"default\"") && msg.contains("Trusted"));
    assert!(
        events
            .iter()
            .any(|e| { e["type"] == "config.changed" && e["config"]["mode"] == "agent" })
    );
    session.close().expect("close");
}

#[test]
fn refused_auto_mode_emits_warning_instead_of_failing_silently() {
    let (session, sink, _dir) = open_antigravity_script(
        AUTO_FALLBACK_AGENT,
        "auto",
        &[("OFFER_AUTO", "1"), ("REFUSE_AUTO", "1")],
    );
    session
        .start_turn("turn-1", "go", Some(&json!({"approvalPolicy": "auto"})))
        .expect("enqueue");
    let request = sink.wait("permission request", "request.opened", 1);
    session
        .respond_server_request(
            request["requestId"].as_str().expect("request id"),
            json!({"optionId": "allow"}),
        )
        .expect("respond");
    sink.wait("turn end", "turn.completed", 1);

    let warnings: Vec<_> = sink
        .events()
        .into_iter()
        .filter(|e| e["type"] == "warning")
        .collect();
    assert_eq!(warnings.len(), 1, "warnings: {warnings:?}");
    assert!(
        warnings[0]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("Terminal sandbox unavailable")
    );
    session.close().expect("close");
}
