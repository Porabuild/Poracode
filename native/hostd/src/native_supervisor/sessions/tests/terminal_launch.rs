//! Terminal launches against a fake CLI that records what it was started with.

use std::time::Duration;

use super::*;

pub(super) struct FakeCli {
    pub(super) path: std::path::PathBuf,
    _dir: TempDir,
}

impl FakeCli {
    fn new() -> Self {
        let dir = TempDir::new().expect("fake CLI dir");
        #[cfg(windows)]
        let (name, body) = ("cli.cmd", "@echo off\r\necho %* > \"%~f0.args\"\r\n");
        #[cfg(unix)]
        let (name, body) = ("cli.sh", "#!/bin/sh\nprintf '%s ' \"$@\" > \"$0.args\"\n");
        let path = dir.path().join(name);
        std::fs::write(&path, body).expect("fake CLI");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
                .expect("executable");
        }
        Self { path, _dir: dir }
    }

    pub(super) fn args(&self) -> String {
        let mut file = self.path.clone().into_os_string();
        file.push(".args");
        std::fs::read_to_string(file).expect("recorded arguments")
    }
}

/// A supervisor whose `provider` resolves to a fake CLI.
pub(super) fn fake_provider(provider: &str) -> (Harness, FakeCli) {
    let cli = FakeCli::new();
    let manifest = AcpProviderManifest {
        binary: cli.path.to_string_lossy().into_owned(),
        ..fake_manifest(provider)
    };
    (Harness::new(vec![manifest]), cli)
}

pub(super) fn start_payload(thread_id: &str, provider: &str, config: Value) -> Value {
    let cwd = std::env::temp_dir();
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    json!({
        "threadId": thread_id,
        "projectLocation": { "kind": kind, "path": cwd },
        "agentKind": provider,
        "presentationMode": "terminal",
        "config": config,
        "prompt": "",
    })
}

impl Harness {
    /// Start a terminal thread and wait until its CLI exits.
    pub(super) fn run_terminal(&self, payload: &Value) {
        self.service
            .dispatch("startThread", payload)
            .expect("start terminal thread");
        let thread_id = payload["threadId"].clone();
        self.wait_for_event(Duration::from_secs(20), |event| {
            event["type"] == "thread-exited" && event["threadId"] == thread_id
        })
        .expect("CLI exit");
    }
}

#[test]
fn saved_config_reaches_the_cli_ahead_of_user_arguments() {
    let (h, cli) = fake_provider("gemini");
    let mut payload = start_payload(
        "config-launch",
        "gemini",
        json!({"model":"model-x","approvalPolicy":"yolo"}),
    );
    payload["argsOverride"] = json!(["--user-flag"]);
    h.run_terminal(&payload);
    let args = cli.args();
    let at = |needle: &str| {
        args.find(needle)
            .unwrap_or_else(|| panic!("{needle}: {args}"))
    };
    assert!(at("--model") < at("--approval-mode=yolo"));
    assert!(at("--approval-mode=yolo") < at("--user-flag"));
}
