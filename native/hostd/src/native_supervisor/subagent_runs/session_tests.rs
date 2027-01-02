//! Runs against real sessions: fallbacks, continuation and correction.

#![allow(clippy::expect_used)]

use std::fs;

use poracode_supervisor::ProviderRuntimeDispatcher;
use serde_json::json;
use tempfile::TempDir;

use super::*;
use crate::native_supervisor::execd_client::{ExecdClient, ExecdClientConfig};
use crate::native_supervisor::providers::{ProviderSessionConfig, default_class1_acp_manifests};
use crate::native_supervisor::sidecar_host::{SidecarHostConfig, SidecarManager};

const WAIT: Duration = Duration::from_secs(20);

/// A Codex app-server that finishes every turn at once, except one asking it
/// to stay open, which a steer ends.
const APP_SERVER: &str = r#"
const fs = require('node:fs');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
const end = () => notify('turn/completed', { threadId: 't1', turn: { id: 'turn-1', status: 'completed' } });
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(__filename + '.trace', line + '\n');
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') {
    reply({ userAgent: 'fixture', codexHome: '/tmp', platformFamily: 'unix', platformOs: 'linux' });
  } else if (method === 'thread/start') reply({ thread: { id: 't1' } });
  else if (method === 'thread/resume' && params.threadId === 'gone') {
    send({ jsonrpc: '2.0', id, error: { code: -32600, message: 'thread not found: gone' } });
  } else if (method === 'thread/resume') reply({ thread: { id: params.threadId } });
  else if (method === 'turn/start') {
    reply({ turn: { id: 'turn-1', status: 'inProgress' } });
    notify('turn/started', { threadId: 't1', turn: { id: 'turn-1', status: 'inProgress' } });
    if (!line.includes('stay open')) end();
  } else if (method === 'turn/steer') {
    reply({ turnId: 'turn-1' });
    end();
  } else if (method !== undefined && id !== undefined) reply({});
});
"#;

struct Fixture {
    dir: TempDir,
    runs: SubagentRuns,
}

impl Fixture {
    fn new() -> Self {
        let dir = TempDir::new().expect("tempdir");
        fs::write(dir.path().join("app-server.js"), APP_SERVER).expect("script");
        let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd");
        let dispatcher = ProviderRuntimeDispatcher::from_manifests(default_class1_acp_manifests())
            .expect("manifests");
        let executor = ProviderExecutor::new(
            Arc::new(execd),
            Arc::new(SidecarManager::new(SidecarHostConfig::new())),
            Arc::new(dispatcher),
        );
        let runs = SubagentRuns::new(Arc::new(SubagentRegistry::default()), Arc::new(executor));
        Self { dir, runs }
    }

    fn attempt(&self, provider: &str, prompt: &str, resume: Option<&str>) -> Attempt {
        let script = self.dir.path().join("app-server.js");
        let cwd = self.dir.path().to_string_lossy().into_owned();
        let mut config = ProviderSessionConfig::new(provider, Uuid::new_v4().to_string(), cwd)
            .with_command_override("node")
            .with_args_override(vec![script.to_string_lossy().into_owned()]);
        // Keeps the launch from reading the account's own Codex home.
        config.env.insert(
            "CODEX_HOME".into(),
            self.dir.path().to_string_lossy().into_owned(),
        );
        config.resume_session_id = resume.map(str::to_owned);
        Attempt {
            launch: ChildLaunch {
                config,
                turn: json!({}),
                access: Access::ReadOnly,
                mcp: Default::default(),
            },
            prompt: prompt.to_owned(),
            agent: Target {
                provider: provider.to_owned(),
                model: "m".into(),
                effort: None,
                fast: None,
                context_size: None,
                runtime_variant: None,
            },
        }
    }

    fn spawn(&self, attempts: Vec<Attempt>) -> String {
        self.runs
            .spawn(
                "lead",
                Arc::new(AtomicBool::new(false)),
                RunRequest {
                    label: "task".into(),
                    attempts,
                    retry_any: false,
                    resumed: false,
                    spec: Default::default(),
                    admit: None,
                    emit: Box::new(|_| {}),
                },
            )
            .expect("spawn")
    }

    fn status(&self, id: &str) -> SubagentRunStatus {
        let done = self
            .runs
            .wait("lead", &[id.to_owned()], WAIT, false)
            .expect("owned run");
        done[0].status()
    }

    fn received(&self) -> String {
        fs::read_to_string(self.dir.path().join("app-server.js.trace")).unwrap_or_default()
    }
}

#[test]
fn a_failed_start_falls_back_and_the_finished_session_is_continued_once() {
    let fixture = Fixture::new();
    let id = fixture.spawn(vec![
        fixture.attempt("no-such-agent", "review", None),
        fixture.attempt("codex", "review", None),
    ]);
    assert_eq!(fixture.status(&id), SubagentRunStatus::Completed);

    assert!(fixture.runs.take_finished("stranger", &id).is_none());
    let finished = fixture
        .runs
        .take_finished("lead", &id)
        .expect("resumable run");
    assert_eq!(finished.agent.provider, "codex");
    assert_eq!(finished.session, "t1");
    assert!(fixture.runs.take_finished("lead", &id).is_none());

    let next = fixture.spawn(vec![fixture.attempt(
        "codex",
        "go on",
        Some(&finished.session),
    )]);
    assert_eq!(fixture.status(&next), SubagentRunStatus::Completed);
    assert!(fixture.received().contains("thread/resume"));
    assert!(fixture.runs.shutdown());
}

#[test]
fn a_working_run_is_corrected_only_by_its_parent() {
    let fixture = Fixture::new();
    let id = fixture.spawn(vec![fixture.attempt("codex", "stay open", None)]);
    assert!(fixture.runs.steer("stranger", &id, "stop that").is_err());
    let deadline = Instant::now() + WAIT;
    while let Err(message) = fixture.runs.steer("lead", &id, "also check errors") {
        assert!(Instant::now() < deadline, "{message}");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(fixture.status(&id), SubagentRunStatus::Completed);
    assert!(fixture.received().contains("also check errors"));
    assert!(fixture.runs.shutdown());
}

#[test]
fn stopping_the_parent_leaves_no_child_running() {
    let fixture = Fixture::new();
    let grant = Arc::new(AtomicBool::new(false));
    let id = fixture
        .runs
        .spawn(
            "lead",
            Arc::clone(&grant),
            RunRequest {
                label: "task".into(),
                attempts: vec![
                    fixture.attempt("codex", "stay open", None),
                    fixture.attempt("codex", "stay open", None),
                ],
                retry_any: true,
                resumed: false,
                spec: Default::default(),
                admit: None,
                emit: Box::new(|_| {}),
            },
        )
        .expect("spawn");
    fixture.runs.cancel_grant(&grant);
    assert_eq!(fixture.status(&id), SubagentRunStatus::Cancelled);
    assert!(fixture.runs.take_finished("lead", &id).is_none());
    assert!(
        fixture
            .runs
            .spawn(
                "lead",
                grant,
                RunRequest {
                    label: "late".into(),
                    attempts: vec![fixture.attempt("codex", "review", None)],
                    retry_any: false,
                    resumed: false,
                    spec: Default::default(),
                    admit: None,
                    emit: Box::new(|_| {}),
                },
            )
            .is_err()
    );
    assert!(fixture.runs.shutdown());
}

#[test]
fn an_agents_declared_tool_call_limit_binds_its_threads() {
    let fixture = Fixture::new();
    let runs = &fixture.runs;
    for kind in ["devin", "devin:work"] {
        runs.declare_parent("lead", kind);
        assert_eq!(
            runs.blocking_call_cap("lead"),
            Some(Duration::from_secs(90))
        );
    }
    assert_eq!(runs.blocking_call_cap("other"), None);
    // A thread switched to an agent without a limit loses it.
    runs.declare_parent("lead", "codex");
    assert_eq!(runs.blocking_call_cap("lead"), None);
}

impl Fixture {
    /// A follow-up in `session`, as the tools start one.
    fn continue_with(&self, attempt: Attempt, admit: Option<Admit>) -> String {
        self.runs
            .spawn(
                "lead",
                Arc::new(AtomicBool::new(false)),
                RunRequest {
                    label: "task".into(),
                    attempts: vec![attempt],
                    retry_any: false,
                    resumed: true,
                    spec: Default::default(),
                    admit,
                    emit: Box::new(|_| {}),
                },
            )
            .expect("spawn")
    }

    fn failure(&self, id: &str) -> String {
        let status = self.status(id);
        assert_eq!(status, SubagentRunStatus::Failed);
        let record = self.runs.record("lead", id).expect("record");
        record.error(status).expect("error")["message"]
            .as_str()
            .expect("message")
            .to_owned()
    }
}

#[test]
fn a_follow_up_that_fails_to_start_leaves_the_session_to_try_again() {
    let fixture = Fixture::new();
    let id = fixture.spawn(vec![fixture.attempt("codex", "review", None)]);
    assert_eq!(fixture.status(&id), SubagentRunStatus::Completed);
    let finished = fixture.runs.take_finished("lead", &id).expect("finished");

    let failed = fixture.continue_with(
        fixture.attempt("no-such-agent", "go on", Some(&finished.session)),
        None,
    );
    assert_eq!(fixture.status(&failed), SubagentRunStatus::Failed);
    // The caller notes the continuation after the run has already failed.
    fixture.runs.mark_continued(&id, &failed);
    let record = fixture.runs.record("lead", &id).expect("record");
    assert_eq!(record.continued_by, None);
    let again = fixture.runs.take_finished("lead", &id).expect("given back");
    assert_eq!(again.session, finished.session);

    let next = fixture.continue_with(
        fixture.attempt("codex", "go on", Some(&again.session)),
        None,
    );
    fixture.runs.mark_continued(&id, &next);
    assert_eq!(fixture.status(&next), SubagentRunStatus::Completed);
    assert!(fixture.runs.take_finished("lead", &id).is_none());
    let record = fixture.runs.record("lead", &id).expect("record");
    assert_eq!(record.continued_by.as_deref(), Some(next.as_str()));
    assert!(fixture.runs.shutdown());
}

#[test]
fn a_follow_up_is_not_sent_to_a_session_without_the_earlier_context() {
    let fixture = Fixture::new();
    let id = fixture.continue_with(
        fixture.attempt("codex", "what did you find", Some("gone")),
        None,
    );
    assert_eq!(
        fixture.failure(&id),
        "Subagent resumed a different session; follow-up was not sent"
    );
    assert!(fixture.received().contains("thread/start"));
    assert!(!fixture.received().contains("turn/start"));
    assert!(fixture.runs.shutdown());
}

#[test]
fn a_child_holds_its_place_until_closed_and_is_not_started_without_one() {
    struct Held(Arc<AtomicBool>);
    impl Drop for Held {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
        }
    }
    let fixture = Fixture::new();
    let refused = fixture.continue_with(
        fixture.attempt("codex", "review", None),
        Some(Box::new(|_| Err("host_resource_busy: full".to_owned()))),
    );
    assert_eq!(fixture.failure(&refused), "host_resource_busy: full");
    assert!(fixture.received().is_empty());

    let released = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&released);
    let id = fixture.continue_with(
        fixture.attempt("codex", "review", None),
        Some(Box::new(move |_| Ok(Box::new(Held(Arc::clone(&flag)))))),
    );
    assert_eq!(fixture.status(&id), SubagentRunStatus::Completed);
    assert!(released.load(Ordering::Acquire));
    assert!(fixture.runs.shutdown());
}

#[test]
fn a_display_hooks_rewrite_replaces_the_streamed_text_in_the_result() {
    let fixture = Fixture::new();
    let shared = &fixture.runs.shared;
    shared
        .registry
        .register("lead", "run", "child", "task")
        .expect("register");
    let spec = RunSpec {
        compact: true,
        ..Default::default()
    };
    lock(&shared.records).insert(
        &shared.registry,
        "run",
        RunRecord::new(
            "lead",
            spec,
            vec![fixture.attempt("codex", "p", None).agent],
            false,
        ),
    );
    lock(&shared.live).insert(
        "run".into(),
        RunState::new("lead", Access::ReadOnly, Arc::default()),
    );
    let sink = RunSink {
        shared: Arc::clone(shared),
        run_id: "run".into(),
        child_id: "child".into(),
        attempt: 0,
    };
    let streamed = |item: &str, delta: &str| {
        sink.on_runtime_event(json!({"type":"content.delta","threadId":"child",
            "itemId":item,"stream":"assistant_text","delta":delta}));
    };
    let rewritten = |item: &str, text: &str| {
        sink.on_runtime_event(
            json!({"type":"item.updated","threadId":"child","itemId":item,
            "payload":{"content":[{"kind":"text","text":text}],"displayAuthoritative":true}}),
        );
    };
    streamed("a", "key is ");
    streamed("a", "hunter2. ");
    streamed("b", "Noted. ");
    streamed("c", "drop me");
    rewritten("a", "key is [redacted]. ");
    rewritten("c", "");
    // An update that no hook rewrote leaves the stream alone.
    sink.on_runtime_event(
        json!({"type":"item.updated","threadId":"child","itemId":"b",
        "payload":{"content":[{"kind":"text","text":"other"}]}}),
    );
    let expected = "key is [redacted]. Noted. ";
    let run = shared.registry.run("run").expect("run");
    assert_eq!(run.transcript_tail(), expected);
    let record = lock(&shared.records).get("run").cloned().expect("record");
    let attempt = &record.attempts(SubagentRunStatus::Completed)[0];
    assert_eq!(attempt.output, expected);
    assert_eq!(record.shown(), expected.len());
    assert_eq!(record.total, "key is hunter2. Noted. drop me".len());
    lock(&shared.live).remove("run");
}

#[test]
fn delegated_sidecar_runs_forward_requested_effort_and_permissions() {
    let dir = TempDir::new().expect("tempdir");
    let trace = dir.path().join("sidecar-prompts.jsonl");
    let script = dir.path().join("fake-sidecar.cjs");
    fs::write(
        &script,
        format!(
            r#"const fs = require('node:fs');
const send = (event) => process.stdout.write(JSON.stringify(event) + '\n');
require('node:readline').createInterface({{ input: process.stdin }}).on('line', (line) => {{
  const frame = JSON.parse(line);
  if (frame.type === 'hello') return send({{ type: 'hello', protocolVersion: 6, sidecarVersion: 'test' }});
  if (frame.type === 'start_session') return send({{ type: 'session_started', sessionId: frame.sessionId }});
  if (frame.type === 'send_prompt') {{
    fs.appendFileSync({trace}, JSON.stringify(frame) + '\n');
    send({{ type: 'turn_completed', sessionId: frame.sessionId, turnId: frame.turnId, stopReason: 'end_turn' }});
    return;
  }}
  if (frame.type === 'end_session') return;
  if (frame.type === 'shutdown') process.exit(0);
}});"#,
            trace = json!(trace.to_string_lossy()),
        ),
    )
    .expect("write fake sidecar");

    let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
        .expect("direct execd");
    let sidecar = Arc::new(SidecarManager::new(
        SidecarHostConfig::new()
            .with_script_path(&script)
            .with_node_executable("node"),
    ));
    let dispatcher = ProviderRuntimeDispatcher::from_manifests(default_class1_acp_manifests())
        .expect("manifests");
    let executor =
        ProviderExecutor::new(Arc::new(execd), Arc::clone(&sidecar), Arc::new(dispatcher));
    let runs = SubagentRuns::new(Arc::new(SubagentRegistry::default()), Arc::new(executor));

    let run_with_turn = |effort: &str, mode: Option<&str>, approval: &str| {
        let mut turn = json!({
            "model": "deepseek-v4p1-flash-1214[1m]",
            "effort": effort,
            "approvalPolicy": approval,
            "fast": false,
        });
        if let Some(mode) = mode {
            turn["mode"] = json!(mode);
        }
        let cwd = dir.path().to_string_lossy().into_owned();
        let mut config = ProviderSessionConfig::new("claude", Uuid::new_v4().to_string(), cwd);
        config.model = Some("deepseek-v4p1-flash-1214[1m]".to_owned());
        config.reasoning_effort = Some(effort.to_owned());
        config.extra = json!({
            "agentInstanceId": "fireworks-nexus",
            "localClaude": false,
            "config": turn.clone(),
        });
        let attempt = Attempt {
            launch: ChildLaunch {
                config,
                turn,
                access: if mode == Some("plan") {
                    Access::ReadOnly
                } else {
                    Access::Full
                },
                mcp: Default::default(),
            },
            prompt: format!("run at {effort}"),
            agent: Target {
                provider: "claude:fireworks-nexus".to_owned(),
                model: "deepseek-v4p1-flash-1214[1m]".to_owned(),
                effort: Some(effort.to_owned()),
                fast: Some(false),
                context_size: None,
                runtime_variant: None,
            },
        };
        let id = runs
            .spawn(
                "lead",
                Arc::new(AtomicBool::new(false)),
                RunRequest {
                    label: format!("fireworks-nexus {effort}"),
                    attempts: vec![attempt],
                    retry_any: false,
                    resumed: false,
                    spec: Default::default(),
                    admit: None,
                    emit: Box::new(|_| {}),
                },
            )
            .expect("spawn");
        let done = runs.wait("lead", &[id], WAIT, false).expect("wait");
        assert_eq!(done[0].status(), SubagentRunStatus::Completed);
    };

    run_with_turn("low", Some("plan"), "default");
    run_with_turn("max", None, "bypassPermissions");

    let recorded: Vec<Value> = fs::read_to_string(&trace)
        .expect("read trace")
        .lines()
        .map(|line| serde_json::from_str(line).expect("json frame"))
        .collect();
    assert_eq!(recorded.len(), 2);
    assert_eq!(
        recorded[0]["config"],
        json!({
            "model": "deepseek-v4p1-flash-1214[1m]",
            "effort": "low",
            "approvalPolicy": "default",
            "mode": "plan",
            "fast": false
        })
    );
    assert_eq!(
        recorded[1]["config"],
        json!({
            "model": "deepseek-v4p1-flash-1214[1m]",
            "effort": "max",
            "approvalPolicy": "bypassPermissions",
            "fast": false
        })
    );

    assert!(runs.shutdown());
    sidecar.clean_shutdown();
}
