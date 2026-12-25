//! Chat, terminal and utility launches run the executable detection resolves.
//! On Windows that is the last `PATH` install, not the first.

use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use super::super::super::detection::binary::{CREATE_NO_WINDOW, resolve_binary_with_search};
use super::super::super::providers::one_shot::{OneShotLane, OneShotRequest};
use super::super::super::providers::{ProviderEventSink, ProviderExecutor, ProviderSessionConfig};
use super::super::super::sidecar_host::{SidecarHostConfig, SidecarManager};
use super::terminal_launch::start_payload;
use super::*;
use crate::native_supervisor::execd_client::{ExecdClient, ExecdClientConfig};
use poracode_supervisor::dispatcher::ProviderRuntimeDispatcher;

/// Set in the child process that runs with its own `PATH`.
const INSTALLS: &str = "PORACODE_TEST_TWO_INSTALLS";

struct Silent;

impl ProviderEventSink for Silent {
    fn on_runtime_event(&self, _: Value) {}
    fn on_exit(&self, _: Option<i32>, _: Option<&str>) {}
}

/// Two installs of two CLIs: one without a structured lane of its own in the
/// sidecar, and one whose chat the host starts itself.
const CLIS: [&str; 2] = ["claude", "devin"];

fn install(root: &Path, name: &str, cli: &str) -> PathBuf {
    let dir = root.join(name);
    std::fs::create_dir_all(&dir).expect("install dir");
    let path = dir.join(format!("{cli}.cmd"));
    std::fs::write(
        &path,
        "@echo off\r\necho %* >> \"%~f0.args\"\r\necho answered\r\n",
    )
    .expect("fake CLI");
    path
}

fn launches(cli: &Path) -> String {
    let mut record = cli.to_path_buf().into_os_string();
    record.push(".args");
    std::fs::read_to_string(record).unwrap_or_default()
}

#[test]
fn every_lane_runs_the_executable_detection_resolves() {
    if let Some(root) = std::env::var_os(INSTALLS) {
        return run_every_lane(Path::new(&root));
    }
    let root = tempfile::tempdir().expect("installs");
    for cli in CLIS {
        install(root.path(), "first", cli);
        install(root.path(), "detected", cli);
    }
    let system = PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
    let path = std::env::join_paths([
        &root.path().join("first"),
        &root.path().join("detected"),
        &system.join("System32"),
    ])
    .expect("PATH");
    let output = Command::new(std::env::current_exe().expect("test executable"))
        .args([
            "--exact",
            "native_supervisor::sessions::tests::executable_choice::every_lane_runs_the_executable_detection_resolves",
            "--nocapture",
        ])
        .env(INSTALLS, root.path())
        .env("PATH", path)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .expect("child test");
    assert!(
        output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
        "{} {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn run_every_lane(root: &Path) {
    let [detected, chat_detected] = CLIS.map(|cli| {
        let path = root.join("detected").join(format!("{cli}.cmd"));
        assert_eq!(resolve_binary_with_search(cli, None), Some(path.clone()));
        path
    });

    let work = tempfile::tempdir().expect("work dir");
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(work.path().join("execd")))
        .expect("direct execd");
    let executor = ProviderExecutor::new(
        Arc::new(execd),
        Arc::new(SidecarManager::new(SidecarHostConfig::new())),
        Arc::new(ProviderRuntimeDispatcher::from_manifests(Vec::new()).expect("dispatcher")),
    );
    let cwd = work.path().to_string_lossy().into_owned();

    executor
        .run_one_shot(
            &OneShotRequest {
                kind: "claude".into(),
                cwd: cwd.clone(),
                selection: Default::default(),
                resume: None,
                prompt: "p".into(),
                lane: OneShotLane::Project,
                profile: Default::default(),
            },
            Arc::new(AtomicBool::new(false)),
            Duration::from_secs(30),
        )
        .expect("utility run");
    assert!(launches(&detected).contains("-p"), "utility run");

    // The fake speaks no protocol, so only the launch itself is observed.
    let chat = executor.open_session(
        ProviderSessionConfig::new("devin", "chat", cwd),
        Arc::new(Silent),
    );
    wait_until(|| !launches(&chat_detected).is_empty(), "chat");
    drop(chat);

    let h = Harness::new(vec![]);
    let mut payload = start_payload("terminal", "claude", json!({"model": "terminal-lane"}));
    payload["presentationMode"] = json!("terminal");
    h.run_terminal(&payload);
    assert!(launches(&detected).contains("terminal-lane"), "terminal");

    for cli in CLIS {
        let other = root.join("first").join(format!("{cli}.cmd"));
        assert_eq!(launches(&other), "", "the other install never runs");
    }
}

fn wait_until(done: impl Fn() -> bool, what: &str) {
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(std::time::Instant::now() < deadline, "{what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}
