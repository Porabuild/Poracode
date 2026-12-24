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
  else if (method === 'thread/resume') reply({ thread: { id: params.threadId } });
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
