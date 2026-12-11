#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

//! Black-box tests for the `poracode-cli` binary.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use serde_json::Value;

const HELPER_ENV: [&str; 10] = [
    "PORACODE_BASE_DIR",
    "PORACODE_HOSTD_BIN",
    "PORACODE_EXECD_BIN",
    "PORACODE_HOSTDB_WRITER_BIN",
    "PORACODE_GIT_HELPER_BIN",
    "PORACODE_MCP_RELAY_BIN",
    "PORACODE_HOOK_BIN",
    "PORACODE_USAGE_SCANNER_BIN",
    "PORACODE_CHROME_NATIVE_HOST_BIN",
    "PORACODE_RELAY_BIN",
];

fn cli() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_poracode-cli"));
    for name in HELPER_ENV {
        command.env_remove(name);
    }
    command
}

fn run(args: &[&str]) -> Output {
    cli().args(args).output().expect("run poracode-cli")
}

fn json(output: &Output) -> Value {
    serde_json::from_slice(&output.stdout).expect("parse JSON stdout")
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[cfg(unix)]
fn write_executable(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(path.parent().expect("script parent")).expect("create script dir");
    std::fs::write(path, body).expect("write script");
    let mut permissions = std::fs::metadata(path)
        .expect("script metadata")
        .permissions();
    permissions.set_mode(0o755);
    std::fs::set_permissions(path, permissions).expect("chmod script");
}

#[cfg(unix)]
fn staged_helper(resources: &Path, resource: &str, name: &str) -> PathBuf {
    let target = poracode_cli::resolve::target_ids()
        .into_iter()
        .next()
        .expect("a host target");
    let path = resources
        .join(resource)
        .join(target)
        .join(poracode_cli::resolve::binary_file_name(name));
    write_executable(
        &path,
        &format!(
            "#!/bin/sh\nprintf '%s\\n' '{{\"helper\":\"{name}\",\"helperVersion\":\"9.9.9\",\"protocolVersion\":1,\"platform\":\"{}\",\"arch\":\"{}\"}}'\n",
            std::env::consts::OS,
            std::env::consts::ARCH
        ),
    );
    path
}

#[test]
fn hello_matches_the_prepare_driver_contract() {
    let output = run(&["--hello"]);
    assert!(output.status.success(), "{}", stderr(&output));
    let payload = json(&output);
    assert_eq!(payload["helper"], "poracode-cli");
    assert_eq!(payload["helperVersion"], env!("CARGO_PKG_VERSION"));
    assert_eq!(payload["protocolVersion"], 1);
    assert!(payload["platform"].is_string());
    assert!(payload["arch"].is_string());
}

#[test]
fn version_and_help_are_concise_and_successful() {
    let version = run(&["--version"]);
    assert!(version.status.success());
    assert_eq!(
        stdout(&version).trim(),
        format!("poracode-cli {}", env!("CARGO_PKG_VERSION"))
    );
    let help = run(&["--help"]);
    assert!(help.status.success());
    let text = stdout(&help);
    assert!(text.contains("Usage:"));
    assert!(text.contains("status"));
    assert!(text.contains("doctor"));
    assert!(text.contains("serve"));
    assert!(text.contains("relay"));
}

#[test]
fn unknown_and_empty_commands_exit_two() {
    for args in [Vec::<&str>::new(), vec!["--bogus"]] {
        let output = run(&args);
        assert_eq!(output.status.code(), Some(2));
        assert!(stderr(&output).contains("poracode-cli:"));
        assert!(stderr(&output).contains("Usage:"));
    }
}

#[test]
fn status_reports_stopped_root_with_fencing_epoch() {
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(dir.path().join(".host-fencing-epoch"), "4\n").expect("epoch fixture");
    let root = dir.path().to_string_lossy().into_owned();
    let output = run(&["status", "--root", &root, "--json"]);
    assert!(output.status.success(), "{}", stderr(&output));
    let payload = json(&output);
    assert_eq!(payload["owner"], "stopped");
    assert_eq!(payload["pid"], Value::Null);
    assert_eq!(payload["fencingEpoch"].as_u64(), Some(4));
    assert_eq!(
        payload["hostRootId"],
        poracode_cli::status::host_root_id_hex(dir.path())
    );
    let id = payload["hostRootId"].as_str().expect("hostRootId");
    assert_eq!(id.len(), 64);
    assert!(id.chars().all(|character| character.is_ascii_hexdigit()));
}

#[test]
fn status_reports_live_and_stale_owner_leases() {
    let live = tempfile::tempdir().expect("tempdir");
    std::fs::write(live.path().join(".host-fencing-epoch"), "7\n").expect("epoch fixture");
    let live_record = format!(
        r#"{{"formatVersion":1,"ownerGeneration":"generation","fencingEpoch":7,"pid":{},"startedAtMs":1,"url":"http://127.0.0.1:1234/"}}"#,
        std::process::id()
    );
    std::fs::write(live.path().join(".host-owner.json"), live_record).expect("owner fixture");
    let output = run(&["status", "--root", &live.path().to_string_lossy(), "--json"]);
    assert!(output.status.success(), "{}", stderr(&output));
    let payload = json(&output);
    assert_eq!(payload["owner"], "live");
    assert_eq!(payload["pid"].as_u64(), Some(u64::from(std::process::id())));
    assert_eq!(payload["fencingEpoch"].as_u64(), Some(7));
    assert_eq!(payload["url"], "http://127.0.0.1:1234/");

    let stale = tempfile::tempdir().expect("tempdir");
    std::fs::write(
        stale.path().join(".host-owner.json"),
        r#"{"formatVersion":1,"fencingEpoch":2,"pid":1000000000,"startedAtMs":1}"#,
    )
    .expect("owner fixture");
    let output = run(&[
        "status",
        "--root",
        &stale.path().to_string_lossy(),
        "--json",
    ]);
    assert!(output.status.success(), "{}", stderr(&output));
    let payload = json(&output);
    assert_eq!(payload["owner"], "stale");
    assert_eq!(payload["pid"].as_u64(), Some(1_000_000_000));
    assert_eq!(payload["fencingEpoch"].as_u64(), Some(2));

    let text = run(&["status", "--root", &live.path().to_string_lossy()]);
    assert!(text.status.success());
    assert!(stdout(&text).contains("owner: live"));
    assert!(stdout(&text).contains("hostRootId:"));
}

#[cfg(unix)]
#[test]
fn doctor_probes_installed_helpers_and_reports_json() {
    let resources = tempfile::tempdir().expect("tempdir");
    let hostd = staged_helper(resources.path(), "hostd", "poracode-hostd");
    let failing = staged_helper(resources.path(), "execd", "poracode-execd");
    std::fs::write(&failing, "#!/bin/sh\nexit 3\n").expect("rewrite failing helper");

    let root = tempfile::tempdir().expect("tempdir");
    let output = run(&[
        "doctor",
        "--root",
        &root.path().to_string_lossy(),
        "--resources",
        &resources.path().to_string_lossy(),
        "--json",
    ]);
    assert!(output.status.success(), "{}", stderr(&output));
    let payload = json(&output);
    assert_eq!(
        payload["resources"],
        resources.path().to_string_lossy().as_ref()
    );
    assert_eq!(
        payload["hostRootId"],
        poracode_cli::status::host_root_id_hex(root.path())
    );
    let helpers = payload["helpers"].as_array().expect("helpers array");
    assert_eq!(helpers.len(), 9);
    let hostd_report = helpers
        .iter()
        .find(|helper| helper["name"] == "poracode-hostd")
        .expect("hostd report");
    assert_eq!(hostd_report["available"].as_bool(), Some(true));
    assert_eq!(hostd_report["version"], "9.9.9");
    assert_eq!(hostd_report["protocolVersion"].as_u64(), Some(1));
    assert_eq!(hostd_report["path"], hostd.to_string_lossy().as_ref());
    let execd_report = helpers
        .iter()
        .find(|helper| helper["name"] == "poracode-execd")
        .expect("execd report");
    assert_eq!(execd_report["available"].as_bool(), Some(false));
    assert!(
        execd_report["error"]
            .as_str()
            .is_some_and(|error| error.contains("exited with"))
    );
    let missing = helpers
        .iter()
        .find(|helper| helper["name"] == "poracode-relay")
        .expect("relay report");
    assert_eq!(missing["available"].as_bool(), Some(false));
    assert!(missing["path"].is_null());
}

#[cfg(unix)]
#[test]
fn serve_delegates_to_hostd_and_forwards_the_exit_code() {
    let dir = tempfile::tempdir().expect("tempdir");
    let script = dir.path().join("fake-hostd");
    let args_file = dir.path().join("args");
    write_executable(
        &script,
        "#!/bin/sh\n: > \"$PORACODE_TEST_ARGS_FILE\"\nfor argument in \"$@\"; do printf '%s\\n' \"$argument\" >> \"$PORACODE_TEST_ARGS_FILE\"; done\nexit 7\n",
    );
    let root = tempfile::tempdir().expect("tempdir");
    let output = cli()
        .args([
            "serve",
            "--root",
            &root.path().to_string_lossy(),
            "--host",
            "10.0.0.1",
            "--port",
            "1234",
            "--framed-ipc",
            "--",
            "--shutdown-drain-ms",
            "5",
        ])
        .env("PORACODE_HOSTD_BIN", &script)
        .env("PORACODE_TEST_ARGS_FILE", &args_file)
        .output()
        .expect("run serve");
    assert_eq!(output.status.code(), Some(7), "{}", stderr(&output));
    let recorded = std::fs::read_to_string(&args_file).expect("recorded hostd args");
    assert_eq!(
        recorded.lines().collect::<Vec<_>>(),
        vec![
            "--serve",
            "--root",
            root.path().to_string_lossy().as_ref(),
            "--host",
            "10.0.0.1",
            "--port",
            "1234",
            "--framed-ipc",
            "--shutdown-drain-ms",
            "5",
        ]
    );
}

#[cfg(unix)]
#[test]
fn relay_delegates_to_relay_and_forwards_the_exit_code() {
    let dir = tempfile::tempdir().expect("tempdir");
    let script = dir.path().join("fake-relay");
    let args_file = dir.path().join("args");
    write_executable(
        &script,
        "#!/bin/sh\n: > \"$PORACODE_TEST_ARGS_FILE\"\nfor argument in \"$@\"; do printf '%s\\n' \"$argument\" >> \"$PORACODE_TEST_ARGS_FILE\"; done\nexit 3\n",
    );
    let output = cli()
        .args([
            "relay",
            "--host",
            "127.0.0.1",
            "--port",
            "4567",
            "--",
            "--public-base-url",
            "http://example.test",
        ])
        .env("PORACODE_RELAY_BIN", &script)
        .env("PORACODE_TEST_ARGS_FILE", &args_file)
        .output()
        .expect("run relay");
    assert_eq!(output.status.code(), Some(3), "{}", stderr(&output));
    let recorded = std::fs::read_to_string(&args_file).expect("recorded relay args");
    assert_eq!(
        recorded.lines().collect::<Vec<_>>(),
        vec![
            "--serve",
            "--host",
            "127.0.0.1",
            "--port",
            "4567",
            "--public-base-url",
            "http://example.test",
        ]
    );
}

#[test]
fn missing_helper_override_fails_without_falling_back() {
    let output = cli()
        .args(["serve", "--root", "/tmp/poracode-cli-missing-root"])
        .env("PORACODE_HOSTD_BIN", "/definitely/missing/poracode-hostd")
        .output()
        .expect("run serve");
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr(&output).contains("poracode-hostd"));
}
