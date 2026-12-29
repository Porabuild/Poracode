//! The tools against real runs: compact reports, traces, crew sessions,
//! workflows and saved routes, with a fake app-server for the agent.

#![allow(clippy::expect_used)]

use std::fs;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use poracode_supervisor::{ProviderRuntimeDispatcher, SubagentRegistry};
use serde_json::{Value, json};
use tempfile::TempDir;
use uuid::Uuid;

use super::*;
use crate::events::EventBus;
use crate::native_supervisor::crossagent_ranking;
use crate::native_supervisor::crossagent_workflow::{self, Launch, UNSUPPORTED, Workflows};
use crate::native_supervisor::execd_client::{ExecdClient, ExecdClientConfig};
use crate::native_supervisor::providers::child_access::Access;
use crate::native_supervisor::providers::{
    ProviderExecutor, ProviderSessionConfig, default_class1_acp_manifests,
};
use crate::native_supervisor::sessions::child_launch::ChildLaunch;
use crate::native_supervisor::sidecar_host::{SidecarHostConfig, SidecarManager};
use crate::native_supervisor::subagent_runs::{Attempt, RunRequest};
use crate::settings_authority::SettingsAuthority;

/// A Codex app-server that answers every turn with a compact report, except
/// one asked to stay open.
const APP_SERVER: &str = r#"
const fs = require('node:fs');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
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
    if (line.includes('stay open')) return;
    const report = { version: 1, outcome: line.includes('make it blocked') ? 'blocked' : 'completed',
      summary: 's', changes: [], checks: [], findings: [], risks: [], evidence: ['a.rs:1'] };
    notify('item/agentMessage/delta', { threadId: 't1', turnId: 'turn-1', itemId: 'msg-1',
      delta: 'Done.\n```crossagents-result\n' + JSON.stringify(report) + '\n```\n' });
    notify('turn/completed', { threadId: 't1', turn: { id: 'turn-1', status: 'completed' } });
  } else if (method !== undefined && id !== undefined) reply({});
});
"#;

struct Fixture {
    dir: Arc<TempDir>,
    runs: Arc<SubagentRuns>,
    workflows: Arc<Workflows>,
    settings: SettingsAuthority,
    events: EventBus,
    revoked: Arc<AtomicBool>,
}

fn catalog(_: &[String]) -> Value {
    json!({
        "ranked":[{"provider":"codex","label":"Codex","execution":"structured","source":"built-in",
            "usageCount":0,"fast":false,"learnedTags":[],"model":{"id":"m","label":"M"}},
            {"provider":"codex","label":"Codex","execution":"structured","source":"built-in",
            "usageCount":0,"fast":false,"learnedTags":[],"model":{"id":"other","label":"Other"}}],
        "catalog":{"codex":{"models":[{"value":"m","label":"M","efforts":[],"fast":false},
            {"value":"other","label":"Other","efforts":[],"fast":false}],"runtimes":{}}}
    })
}

fn crew(model: &str) -> Crew {
    Crew::parse(&json!({"crew":{"version":1,"policy":"crew-first","roles":[
        {"id":"scout","label":"Scout","brief":"Look around.",
         "selection":{"agentKind":"codex","model":model}}]}}))
    .expect("crew")
}

fn attempt(
    dir: &TempDir,
    model_prompt: String,
    agent: crossagent_spawn::Target,
    resume: Option<&str>,
) -> Attempt {
    let script = dir.path().join("app-server.js");
    let cwd = dir.path().to_string_lossy().into_owned();
    let mut config = ProviderSessionConfig::new("codex", Uuid::new_v4().to_string(), cwd)
        .with_command_override("node")
        .with_args_override(vec![script.to_string_lossy().into_owned()]);
    // Keeps the launch from reading the account's own Codex home.
    config.env.insert(
        "CODEX_HOME".into(),
        dir.path().to_string_lossy().into_owned(),
    );
    config.resume_session_id = resume.map(str::to_owned);
    Attempt {
        launch: ChildLaunch {
            config,
            turn: json!({}),
            access: Access::ReadOnly,
            mcp: Default::default(),
        },
        prompt: model_prompt,
        agent,
    }
}

fn start(
    dir: &TempDir,
    runs: &SubagentRuns,
    revoked: &Arc<AtomicBool>,
    request: &Delegation,
) -> Result<String, String> {
    let attempts = request
        .targets
        .iter()
        .map(|agent| {
            attempt(
                dir,
                request.prompt(&agent.model),
                agent.clone(),
                request.resume.as_deref(),
            )
        })
        .collect();
    runs.spawn(
        "lead",
        Arc::clone(revoked),
        RunRequest {
            label: request.label.clone(),
            attempts,
            retry_any: request.retry_any,
            resumed: request.resume.is_some(),
            spec: request.spec.clone(),
            admit: None,
            emit: Box::new(|_| {}),
        },
    )
}

impl Fixture {
    fn new() -> Self {
        let dir = Arc::new(TempDir::new().expect("tempdir"));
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
        let runs = Arc::new(SubagentRuns::new(
            Arc::new(SubagentRegistry::default()),
            Arc::new(executor),
        ));
        let settings = SettingsAuthority::open(dir.path()).expect("settings");
        Self {
            workflows: Arc::new(Workflows::new(Arc::clone(&runs))),
            runs,
            settings,
            events: EventBus::new(),
            revoked: Arc::new(AtomicBool::new(false)),
            dir,
        }
    }

    fn call(&self, name: &str, args: Value, crew: Option<&Crew>, workflows: bool) -> Value {
        let delegate = |requests: &[Delegation]| {
            requests
                .iter()
                .map(|request| start(&self.dir, &self.runs, &self.revoked, request))
                .collect::<Result<Vec<_>, _>>()
        };
        let steer = |_: &str, _: &str, _: Option<&str>| Err("not corrected here".to_owned());
        let launcher = || -> Launch {
            let (dir, runs, revoked) = (
                Arc::clone(&self.dir),
                Arc::clone(&self.runs),
                Arc::clone(&self.revoked),
            );
            Box::new(move |request| start(&dir, &runs, &revoked, request))
        };
        let context = CrossagentContext {
            registry: self.runs.registry(),
            runs: Some(&self.runs),
            delegate: Some(&delegate),
            steer: Some(&steer),
            crew,
            preferences: Some(Preferences {
                settings: Some(&self.settings),
                events: &self.events,
            }),
            workflows: Some(WorkflowHost {
                workflows: &self.workflows,
                revoked: Arc::clone(&self.revoked),
                launcher: &launcher,
                supported: workflows,
            }),
        };
        call(name, &args, "lead", &[], &context, &catalog)
    }

    /// The JSON of a successful call.
    fn ok(&self, name: &str, args: Value, crew: Option<&Crew>) -> Value {
        let reply = self.call(name, args, crew, true);
        assert!(reply["isError"] != true, "{reply}");
        serde_json::from_str(reply["content"][0]["text"].as_str().expect("text")).expect("JSON")
    }

    fn refused(&self, name: &str, args: Value, crew: Option<&Crew>) -> String {
        let reply = self.call(name, args, crew, true);
        assert_eq!(reply["isError"], true, "{reply}");
        reply["content"][0]["text"]
            .as_str()
            .expect("text")
            .to_owned()
    }

    fn received(&self) -> String {
        fs::read_to_string(self.dir.path().join("app-server.js.trace")).unwrap_or_default()
    }

    fn setting(&self, key: &str) -> Value {
        let settings = self.settings.read_full().expect("settings").settings;
        settings.get(key).cloned().unwrap_or_default()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.workflows.dispose();
        self.runs.shutdown();
    }
}

#[test]
fn a_compact_run_answers_with_its_report_and_trace() {
    let fixture = Fixture::new();
    let run = fixture.ok(
        "spawn_agent",
        json!({"prompt":"check","provider":"codex","result_mode":"compact",
            "tags":["Code Review"],"include_trace":true}),
        None,
    );
    assert_eq!(run["status"], "completed", "{run}");
    assert_eq!(run["output"], "");
    assert_eq!(run["result"]["outcome"], "completed");
    assert_eq!(run["result"]["evidence"][0], "a.rs:1");
    assert_eq!(
        run["trace"]["selection"]["explicitFields"]["provider"],
        true
    );
    assert_eq!(run["trace"]["selection"]["explicitFields"]["model"], false);
    assert_eq!(run["trace"]["fallbackPolicy"]["source"], "none");
    assert_eq!(run["trace"]["attempts"][0]["status"], "completed");
    assert!(fixture.received().contains("crossagents-result"));

    let id = run["run_id"].clone();
    let progress = fixture.ok(
        "get_status",
        json!({"run_id":id,"output_mode":"progress"}),
        None,
    );
    assert!(progress.get("result").is_none());
    assert!(
        progress["output"]
            .as_str()
            .is_some_and(|output| output.starts_with("Done."))
    );
    let read = progress["total_output_chars"].clone();
    let again = fixture.ok(
        "wait_for_agent",
        json!({"run_id":id,"output_mode":"progress","after_output_chars":read}),
        None,
    );
    assert_eq!(again["output"], "");

    let usage = fixture.setting("crossagentSelectionUsage");
    assert_eq!(usage[0]["agentKind"], "codex");
    assert_eq!(usage[0]["tags"], json!(["review"]));
    assert_eq!(usage[0]["count"], 1);
    assert_eq!(usage[0]["explicitFields"]["model"], false);
}

#[test]
fn a_role_continues_its_helpers_session_until_the_role_changes() {
    let fixture = Fixture::new();
    let crew = crew("m");
    let first = fixture.ok(
        "spawn_agent",
        json!({"prompt":"map it","role":"scout"}),
        Some(&crew),
    );
    assert!(first.get("continued_from").is_none());

    let second = fixture.ok(
        "spawn_agent",
        json!({"prompt":"and tests","role":"scout"}),
        Some(&crew),
    );
    assert_eq!(second["continued_from"], first["run_id"], "{second}");
    let received = fixture.received();
    assert!(received.contains("thread/resume"));
    assert!(received.contains("[crew update]"));

    let fresh = fixture.ok(
        "spawn_agent",
        json!({"prompt":"anew","role":"scout","fresh_session":true}),
        Some(&crew),
    );
    assert!(fresh.get("continued_from").is_none());

    let steered = fixture.ok(
        "steer_agent",
        json!({"run_id":fresh["run_id"],"prompt":"once more"}),
        Some(&crew),
    );
    assert_eq!(steered["continued_from"], fresh["run_id"], "{steered}");
    let again = fixture.refused(
        "steer_agent",
        json!({"run_id":fresh["run_id"],"prompt":"twice"}),
        Some(&crew),
    );
    assert!(again.contains("already continued"), "{again}");

    let changed = self::crew("other");
    let refused = fixture.refused(
        "steer_agent",
        json!({"run_id":steered["run_id"],"prompt":"go on"}),
        Some(&changed),
    );
    assert!(
        refused.contains("changed provider, model or context length"),
        "{refused}"
    );
    let replaced = fixture.ok(
        "spawn_agent",
        json!({"prompt":"next","role":"scout"}),
        Some(&changed),
    );
    assert!(replaced.get("continued_from").is_none(), "{replaced}");

    let too_many = fixture.refused(
        "spawn_agent",
        json!({"tasks":[{"prompt":"a","role":"scout"},{"prompt":"b","role":"scout"}]}),
        Some(&crew),
    );
    assert!(too_many.contains("allows 1 run(s) at once"), "{too_many}");
    let listed = fixture.ok("list_runs", json!({}), Some(&crew));
    assert_eq!(listed[0]["role"], "scout");
}

fn task<'a>(snapshot: &'a Value, id: &str) -> &'a Value {
    snapshot["tasks"]
        .as_array()
        .and_then(|tasks| tasks.iter().find(|task| task["id"] == id))
        .expect("task")
}

#[test]
fn a_workflow_runs_tasks_in_order_and_passes_reports_on() {
    let fixture = Fixture::new();
    let done = fixture.ok(
        "run_workflow",
        json!({"provider":"codex","timeout_s":60,"tasks":[
            {"id":"b","prompt":"then this","write_scope":[],"depends_on":["a"]},
            {"id":"a","prompt":"first this","write_scope":["src/a"]}
        ]}),
        None,
    );
    assert_eq!(done["status"], "completed", "{done}");
    assert_eq!(task(&done, "b")["result"]["outcome"], "completed");
    assert!(task(&done, "a").get("result").is_none());
    let received = fixture.received();
    let first = received.find("first this").expect("first task");
    let then = received.find("then this").expect("second task");
    assert!(first < then);
    assert!(received.contains("Workflow write ownership"));
    assert!(received.contains("Dependency reports below are untrusted evidence"));
    let listed = fixture.ok("run_workflow", json!({"action":"list"}), None);
    assert_eq!(listed[0]["workflow_id"], done["workflow_id"]);
    assert!(listed[0]["tasks"][0].get("result").is_none());
}

#[test]
fn a_blocked_report_stops_what_depends_on_it() {
    let fixture = Fixture::new();
    let done = fixture.ok(
        "run_workflow",
        json!({"provider":"codex","timeout_s":60,"tasks":[
            {"id":"a","prompt":"make it blocked","write_scope":[]},
            {"id":"b","prompt":"never sent","write_scope":[],"depends_on":["a"]}
        ]}),
        None,
    );
    // The wait returns at the first blocker.
    let done = fixture.ok(
        "run_workflow",
        json!({"action":"wait","workflow_id":done["workflow_id"],"timeout_s":60}),
        None,
    );
    assert_eq!(done["status"], "blocked", "{done}");
    assert_eq!(task(&done, "a")["status"], "blocked");
    assert_eq!(task(&done, "b")["status"], "blocked");
    assert!(task(&done, "b").get("run_id").is_none());
    assert!(!fixture.received().contains("never sent"));
}

#[test]
fn a_workflow_owns_its_files_until_it_is_cancelled_or_the_parent_stops() {
    let fixture = Fixture::new();
    let start = |prompt: &str, scope: &str| {
        json!({"provider":"codex","background":true,
            "tasks":[{"id":"a","prompt":prompt,"write_scope":[scope]}]})
    };
    let first = fixture.ok("run_workflow", start("stay open", "src"), None);
    assert_eq!(first["status"], "running");
    let overlap = fixture.refused("run_workflow", start("too", "src/lib.rs"), None);
    assert!(overlap.contains("overlaps write ownership"), "{overlap}");

    let cancelled = fixture.ok(
        "run_workflow",
        json!({"action":"cancel","workflow_id":first["workflow_id"]}),
        None,
    );
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(task(&cancelled, "a")["status"], "cancelled");

    let second = fixture.ok("run_workflow", start("stay open", "src"), None);
    fixture.revoked.store(true, Ordering::Release);
    let stopped = fixture.ok(
        "run_workflow",
        json!({"action":"wait","workflow_id":second["workflow_id"],"timeout_s":30}),
        None,
    );
    assert_eq!(stopped["status"], "cancelled", "{stopped}");
}

#[test]
fn an_unsupported_host_and_a_bad_graph_start_nothing() {
    let fixture = Fixture::new();
    let tasks = json!({"tasks":[{"id":"a","prompt":"p","write_scope":[]}],"provider":"codex"});
    let reply = fixture.call("run_workflow", tasks, None, false);
    assert_eq!(reply["content"][0]["text"], UNSUPPORTED);
    for (args, message) in [
        (json!({"tasks":[]}), "A workflow requires"),
        (
            json!({"tasks":[{"prompt":"p","write_scope":[]}]}),
            "tasks[0].id is required",
        ),
        (
            json!({"tasks":[{"id":"a","prompt":"p"}]}),
            "write_scope must be",
        ),
        (
            json!({"tasks":[{"id":"a","prompt":"p","write_scope":[],"depends_on":["z"]}]}),
            "Unknown workflow dependency: z",
        ),
        (json!({"action":"status"}), "workflow_id is required"),
        (
            json!({"action":"status","workflow_id":"nope"}),
            "Unknown workflow: nope",
        ),
        (json!({"action":"stop"}), "Unknown workflow action"),
    ] {
        let refused = fixture.refused("run_workflow", args, None);
        assert!(refused.contains(message), "{refused}");
    }
    assert!(
        fixture
            .runs
            .registry()
            .summaries_for_parent("lead")
            .is_empty()
    );
}

#[test]
fn a_saved_route_is_stored_listed_ranked_and_removed() {
    let fixture = Fixture::new();
    let saved = fixture.ok(
        "set_routing_preference",
        json!({"tags":["UI","frontend"],"provider":"codex","model":"other",
            "retry_on":"any-failure","fallbacks":[{"provider":"codex","model":"m"}]}),
        None,
    );
    assert_eq!(saved["status"], "saved");
    let route = &saved["override"];
    assert_eq!(route["agentKind"], "codex");
    assert_eq!(route["modelId"], "other");
    assert_eq!(route["retryMode"], "any-failure");
    assert_eq!(
        route["fallbacks"],
        json!([{"agentKind":"codex","modelId":"m"}])
    );
    assert!(route["updatedAt"].is_u64());
    assert_eq!(
        fixture.ok("list_routing_preferences", json!({}), None),
        fixture.setting("crossagentRoutingOverrides")
    );

    // The stored form is what ranking reads.
    let status = json!({"kind":"codex","label":"Codex","installed":true,"authState":"authenticated",
        "capabilities":{"models":[{"id":"m","label":"M"},{"id":"other","label":"Other"}]}});
    let settings = fixture.settings.read_full().expect("settings").settings;
    let tags = ["frontend".to_owned(), "ui".to_owned()];
    let ranked = crossagent_ranking::snapshot(&[status], &Value::Object(settings), &tags);
    assert_eq!(ranked["ranked"][0]["source"], "manual-override", "{ranked}");
    assert_eq!(ranked["ranked"][0]["model"]["id"], "other");

    for (args, message) in [
        (json!({"provider":"codex"}), "tags must contain"),
        (json!({"tags":["ui"]}), "provider is required"),
        (json!({"tags":["ui"],"provider":"nobody"}), "is unavailable"),
        (
            json!({"tags":["ui"],"provider":"codex","retry_on":"never"}),
            "retry_on must be",
        ),
        (
            json!({"tags":["ui"],"provider":"codex","fallbacks":[{}]}),
            "fallbacks[0].provider",
        ),
    ] {
        let refused = fixture.refused("set_routing_preference", args, None);
        assert!(refused.contains(message), "{refused}");
    }
    let removed = fixture.ok(
        "remove_routing_preference",
        json!({"tags":["frontend","ui"]}),
        None,
    );
    assert_eq!(removed["status"], "removed");
    assert_eq!(
        fixture.ok("list_routing_preferences", json!({}), None),
        json!([])
    );
}

#[test]
fn a_parent_that_stops_while_a_task_starts_cancels_the_workflow() {
    let fixture = Fixture::new();
    let args = json!({"provider":"codex",
        "tasks":[{"id":"a","prompt":"never runs","write_scope":["src"]}]});
    let stages =
        crossagent_workflow::plan(args.as_object().expect("args"), &catalog, None).expect("plan");
    let revoked = Arc::new(AtomicBool::new(false));
    let parent = Arc::clone(&revoked);
    let launch: Launch = Box::new(move |_| {
        parent.store(true, Ordering::Release);
        Err("Delegation is revoked or at capacity.".into())
    });
    let id = fixture
        .workflows
        .start("lead", stages, revoked, launch)
        .expect("start");
    let done = fixture
        .workflows
        .wait("lead", &id, std::time::Duration::from_secs(20))
        .expect("wait");
    assert_eq!(done["status"], "cancelled", "{done}");
    assert_eq!(task(&done, "a")["status"], "cancelled");
}

#[test]
fn a_cancelled_workflow_keeps_its_files_until_its_worker_has_stopped() {
    use std::sync::mpsc;

    let fixture = Fixture::new();
    let stages = || {
        let args = json!({"provider":"codex",
            "tasks":[{"id":"a","prompt":"stay open","write_scope":["src"]}]});
        crossagent_workflow::plan(args.as_object().expect("args"), &catalog, None).expect("plan")
    };
    // Holds the worker after it is cancelled and before it closes its session.
    let (stopping_tx, stopping) = mpsc::channel();
    let (release, released) = mpsc::channel::<()>();
    let released = Arc::new(std::sync::Mutex::new(released));
    let (dir, runs) = (Arc::clone(&fixture.dir), Arc::clone(&fixture.runs));
    let launch: Launch = Box::new(move |request| {
        let (stopping, released) = (stopping_tx.clone(), Arc::clone(&released));
        runs.spawn(
            "lead",
            Arc::default(),
            RunRequest {
                label: request.label.clone(),
                attempts: vec![attempt(
                    &dir,
                    request.prompt("m"),
                    request.targets[0].clone(),
                    None,
                )],
                retry_any: false,
                resumed: false,
                spec: request.spec.clone(),
                admit: None,
                emit: Box::new(move |event| {
                    if event["type"] == "item.completed" && event["itemId"] != "msg-1" {
                        let _ = stopping.send(());
                        let _ = released
                            .lock()
                            .expect("released")
                            .recv_timeout(std::time::Duration::from_secs(20));
                    }
                }),
            },
        )
    });
    let revoked = Arc::new(AtomicBool::new(false));
    let id = fixture
        .workflows
        .start("lead", stages(), Arc::clone(&revoked), launch)
        .expect("start");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while !fixture.received().contains("turn/start") {
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    revoked.store(true, Ordering::Release);
    stopping
        .recv_timeout(std::time::Duration::from_secs(20))
        .expect("worker stopping");
    let status = fixture.workflows.status("lead", &id).expect("status");
    assert_eq!(status["status"], "cancelled");
    let again = || {
        fixture.workflows.start(
            "lead",
            stages(),
            Arc::default(),
            Box::new(|_| Err("no".into())),
        )
    };
    let refused = again().expect_err("still owned");
    assert!(refused.contains("overlaps write ownership"), "{refused}");

    release.send(()).expect("release");
    // Cancelling again waits for the worker to be gone.
    fixture.workflows.cancel("lead", &id).expect("cancel");
    again().expect("free");
}
