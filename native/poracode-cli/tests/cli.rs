#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

//! Black-box tests for the `poracode-cli` binary.

#[cfg(unix)]
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::ExitStatus;
use std::process::{Child, Command, Output, Stdio};

use serde_json::Value;

#[cfg(unix)]
static EXEC_SCRIPT_LOCK: std::sync::RwLock<()> = std::sync::RwLock::new(());

fn spawn_command(command: &mut Command) -> std::io::Result<Child> {
    #[cfg(unix)]
    let _guard = EXEC_SCRIPT_LOCK
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    command.spawn()
}

fn output_command(command: &mut Command) -> std::io::Result<Output> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = spawn_command(command)?;
    child.wait_with_output()
}

#[cfg(unix)]
fn status_command(command: &mut Command) -> std::io::Result<ExitStatus> {
    let mut child = spawn_command(command)?;
    child.wait()
}

const HELPER_ENV: [&str; 23] = [
    "PORACODE_PINNED_SERVICE_V2",
    "PORACODE_HELPER_BACKEND",
    "PORACODE_HELPER_RESOURCES",
    "PORACODE_HELPER_FALLBACK",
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
    "PORACODE_APP_VERSION",
    "PORACODE_HEADLESS_SERVER",
    "PORACODE_REMOTE_ACCESS_HOST",
    "PORACODE_REMOTE_ACCESS_PORT",
    "PORACODE_WEB_ROOT",
    "PORACODE_EXPECT_COMPUTER_USE",
    "PORACODE_COMPUTER_USE_HELPER_BIN",
    "PORACODE_COMPUTER_USE_HELPER_ROOT",
    "PORACODE_BIN_DIR",
];

fn cli() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_poracode-cli"));
    for name in HELPER_ENV {
        command.env_remove(name);
    }
    command
}

fn run(args: &[&str]) -> Output {
    output_command(cli().args(args)).expect("run poracode-cli")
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

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        write!(hex, "{byte:02x}").expect("format digest");
    }
    hex
}

#[cfg(unix)]
fn wait_for_file(path: &Path) -> String {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        if let Ok(text) = std::fs::read_to_string(path) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return trimmed.to_owned();
            }
        }
        if std::time::Instant::now() >= deadline {
            panic!("timed out waiting for {}", path.display());
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

#[cfg(unix)]
fn write_executable(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    let _guard = EXEC_SCRIPT_LOCK
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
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
    assert!(text.contains("logs"));
    assert!(text.contains("serve"));
    assert!(text.contains("relay"));
}

#[test]
fn version_json_reports_the_binary_identity() {
    let output = run(&["version", "--json"]);
    assert!(output.status.success(), "{}", stderr(&output));
    let payload = json(&output);
    assert_eq!(payload["binary"], "poracode-cli");
    assert_eq!(payload["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(payload["protocolVersion"].as_u64(), Some(1));
    assert_eq!(
        payload["platform"].as_str(),
        Some(poracode_cli::hello::platform_name())
    );
    assert_eq!(
        payload["arch"].as_str(),
        Some(poracode_cli::hello::arch_name())
    );

    let plain = run(&["version"]);
    assert!(plain.status.success());
    assert_eq!(
        stdout(&plain).trim(),
        format!("poracode-cli {}", env!("CARGO_PKG_VERSION"))
    );
}

#[test]
fn logs_tails_the_host_log_with_the_requested_line_count() {
    let dir = tempfile::tempdir().expect("tempdir");
    let log_dir = dir.path().join("logs");
    std::fs::create_dir_all(&log_dir).expect("create log dir");
    let lines: Vec<String> = (0..150).map(|index| format!("line-{index}")).collect();
    std::fs::write(log_dir.join("host.log"), format!("{}\n", lines.join("\n")))
        .expect("write log fixture");
    let root = dir.path().to_string_lossy().into_owned();

    let default = run(&["logs", "--root", &root]);
    assert!(default.status.success(), "{}", stderr(&default));
    let default_text = stdout(&default);
    let default_lines: Vec<&str> = default_text.lines().collect();
    assert_eq!(default_lines.len(), 100);
    assert_eq!(default_lines.first(), Some(&"line-50"));
    assert_eq!(default_lines.last(), Some(&"line-149"));

    let tail = run(&["logs", "--root", &root, "--lines", "3"]);
    assert!(tail.status.success(), "{}", stderr(&tail));
    assert_eq!(stdout(&tail), "line-147\nline-148\nline-149\n");
}

#[test]
fn logs_reports_a_missing_log_without_starting_an_owner() {
    let dir = tempfile::tempdir().expect("tempdir");
    let output = run(&["logs", "--root", &dir.path().to_string_lossy()]);
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(stderr(&output).contains("no host log at"));
    assert!(!dir.path().join("logs").exists());
}

#[test]
fn logs_rejects_invalid_line_counts() {
    for value in ["0", "many"] {
        let output = run(&["logs", "--lines", value]);
        assert_eq!(output.status.code(), Some(2));
        assert!(stderr(&output).contains("must be a positive line count"));
    }
}

#[test]
fn stop_if_pid_leaves_an_owner_it_did_not_start() {
    let dir = tempfile::tempdir().expect("tempdir");
    let record = format!(
        r#"{{"formatVersion":1,"pid":{},"ownerGeneration":"generation"}}"#,
        std::process::id()
    );
    std::fs::write(dir.path().join("owner.json"), record).expect("owner record");
    let output = run(&[
        "stop",
        "--root",
        &dir.path().to_string_lossy(),
        "--if-pid",
        "4294967294",
    ]);
    assert_eq!(output.status.code(), Some(1));
    assert!(
        stderr(&output).contains("not the expected child process"),
        "{}",
        stderr(&output)
    );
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
fn commands_the_binary_lacks_run_in_the_bundled_server_cli() {
    let dir = tempfile::tempdir().expect("tempdir");
    let release = dir.path().join("release");
    let binary = release.join("bin").join(if cfg!(windows) {
        "poracode.exe"
    } else {
        "poracode"
    });
    let entry = release.join("lib").join("server.cjs");
    for file in [&binary, &entry] {
        std::fs::create_dir_all(file.parent().expect("parent")).expect("create release");
    }
    copy_cli(&binary);
    std::fs::write(&entry, "").expect("write entry");
    std::fs::write(
        release.join("package.json"),
        r#"{"version":"9.8.7","engines":{"node":">=26.13.0"}}"#,
    )
    .expect("write manifest");
    let fake_node = |version: &str| {
        #[cfg(windows)]
        {
            let node = dir.path().join(format!("node-{version}.cmd"));
            std::fs::write(
                &node,
                format!(
                    "@if \"%~1\"==\"--version\" (echo v{version}& exit /b 0)\r\n\
                     @echo %PORACODE_APP_VERSION% %~nx1 %2 %3\r\n@exit /b 7\r\n"
                ),
            )
            .expect("write node");
            node
        }
        #[cfg(unix)]
        {
            let node = dir.path().join(format!("node-{version}"));
            write_executable(
                &node,
                &format!(
                    "#!/bin/sh\nif [ \"$1\" = --version ]; then echo v{version}; exit 0; fi\n\
                     echo \"$PORACODE_APP_VERSION $(basename \"$1\") $2 $3\"\nexit 7\n"
                ),
            );
            node
        }
    };
    let run_release = |node: &std::path::Path, args: &[&str]| {
        let mut command = Command::new(&binary);
        for name in HELPER_ENV {
            command.env_remove(name);
        }
        output_command(command.args(args).env("PORACODE_NODE_PATH", node)).expect("run release")
    };

    let node = fake_node("26.13.0");
    let output = run_release(&node, &["run", "hello"]);
    assert_eq!(output.status.code(), Some(7), "{}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "9.8.7 server.cjs run hello");

    // Installation commands never reach it, even with refused options.
    let output = run_release(&node, &["up", "--bogus"]);
    assert_eq!(output.status.code(), Some(2));
    assert_eq!(stdout(&output), "");

    let output = run_release(&fake_node("22.1.0"), &["run", "hello"]);
    assert_eq!(output.status.code(), Some(1));
    assert!(
        stderr(&output).contains("needs Node.js 26.13.0 or newer"),
        "{}",
        stderr(&output)
    );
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

#[test]
fn service_status_reports_the_platform_manager_and_owner_state() {
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(dir.path().join(".host-fencing-epoch"), "4\n").expect("epoch fixture");
    let root = dir.path().to_string_lossy().into_owned();

    let output = run(&["service", "status", "--root", &root, "--json"]);
    assert!(output.status.success(), "{}", stderr(&output));
    let payload = json(&output);
    let expected_manager = if cfg!(target_os = "macos") {
        "launchd-agent"
    } else if cfg!(target_os = "linux") {
        "systemd"
    } else if cfg!(windows) {
        "windows-task"
    } else {
        "unknown"
    };
    assert_eq!(payload["serviceManager"], expected_manager);
    assert_eq!(payload["owner"], "stopped");
    assert_eq!(payload["fencingEpoch"].as_u64(), Some(4));
    assert_eq!(
        payload["hostRootId"],
        poracode_cli::status::host_root_id_hex(dir.path())
    );

    let text = run(&["service", "status", "--root", &root]);
    assert!(text.status.success(), "{}", stderr(&text));
    let text = stdout(&text);
    assert!(text.contains(&format!("serviceManager: {expected_manager}")));
    assert!(text.contains("owner: stopped"));
}

#[test]
fn backup_copies_present_artifacts_and_writes_a_sha256_manifest() {
    let root = tempfile::tempdir().expect("tempdir");
    let artifacts: [(&str, &[u8]); 3] = [
        ("state.sqlite", b"SQLite format 3\0"),
        (".host-fencing-epoch", b"9\n"),
        ("shared-settings.json", br#"{"theme":"dark"}"#),
    ];
    for (name, bytes) in artifacts {
        std::fs::write(root.path().join(name), bytes).expect("write artifact");
    }
    let parent = tempfile::tempdir().expect("tempdir");
    let out = parent.path().join("snapshot");
    let root_text = root.path().to_string_lossy().into_owned();
    let out_text = out.to_string_lossy().into_owned();

    let output = run(&["backup", "--root", &root_text, "--out", &out_text, "--json"]);
    assert!(output.status.success(), "{}", stderr(&output));
    let payload = json(&output);
    assert_eq!(payload["version"].as_u64(), Some(1));
    assert_eq!(
        payload["hostRootId"],
        poracode_cli::status::host_root_id_hex(root.path())
    );
    assert!(
        payload["createdAt"]
            .as_str()
            .is_some_and(|created| created.contains('T') && created.ends_with('Z'))
    );
    let files = payload["files"].as_array().expect("files array");
    assert_eq!(files.len(), artifacts.len());
    for (index, (name, bytes)) in artifacts.iter().enumerate() {
        assert_eq!(files[index]["name"], *name);
        assert_eq!(files[index]["sizeBytes"].as_u64(), Some(bytes.len() as u64));
        assert_eq!(files[index]["sha256"], sha256_hex(bytes));
        assert_eq!(
            std::fs::read(out.join(name)).expect("copied artifact"),
            bytes.to_vec()
        );
    }
    assert!(!out.join("remote-access-auth.json").exists());
    let manifest_text =
        std::fs::read_to_string(out.join("backup-manifest.json")).expect("manifest file");
    let manifest: Value = serde_json::from_str(&manifest_text).expect("manifest JSON");
    assert_eq!(manifest, payload);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fn mode(path: &std::path::Path) -> u32 {
            std::fs::metadata(path)
                .expect("backup metadata")
                .permissions()
                .mode()
                & 0o777
        }
        assert_eq!(mode(&out), 0o700, "backup directory must be owner-only");
        assert_eq!(mode(&out.join("state.sqlite")), 0o600);
        assert_eq!(mode(&out.join(".host-fencing-epoch")), 0o600);
        assert_eq!(mode(&out.join("shared-settings.json")), 0o600);
        assert_eq!(mode(&out.join("backup-manifest.json")), 0o600);
    }

    let text_out = parent.path().join("text-snapshot");
    let text = run(&[
        "backup",
        "--root",
        &root_text,
        "--out",
        &text_out.to_string_lossy(),
    ]);
    assert!(text.status.success(), "{}", stderr(&text));
    let text = stdout(&text);
    assert!(text.contains("hostRootId:"));
    assert!(text.contains("state.sqlite:"));
}

#[test]
fn backup_refuses_a_non_empty_destination() {
    let root = tempfile::tempdir().expect("tempdir");
    std::fs::write(root.path().join("state.sqlite"), b"db").expect("write artifact");
    let out = tempfile::tempdir().expect("tempdir");
    std::fs::write(out.path().join("keep.txt"), b"keep").expect("write destination file");

    let output = run(&[
        "backup",
        "--root",
        &root.path().to_string_lossy(),
        "--out",
        &out.path().to_string_lossy(),
        "--json",
    ]);
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(stderr(&output).contains("not empty"));
    assert_eq!(
        std::fs::read(out.path().join("keep.txt")).expect("kept file"),
        b"keep"
    );
    assert!(!out.path().join("backup-manifest.json").exists());
    assert!(!out.path().join("state.sqlite").exists());

    let empty = out.path().join("empty");
    std::fs::create_dir_all(&empty).expect("create empty destination");
    let accepted = run(&[
        "backup",
        "--root",
        &root.path().to_string_lossy(),
        "--out",
        &empty.to_string_lossy(),
    ]);
    assert!(accepted.status.success(), "{}", stderr(&accepted));
    assert!(empty.join("backup-manifest.json").is_file());
}

#[test]
fn backup_refuses_a_destination_inside_the_root() {
    let root = tempfile::tempdir().expect("tempdir");
    std::fs::write(root.path().join("state.sqlite"), b"db").expect("write artifact");
    let out = root.path().join("backup");

    let output = run(&[
        "backup",
        "--root",
        &root.path().to_string_lossy(),
        "--out",
        &out.to_string_lossy(),
        "--json",
    ]);
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(
        stderr(&output).contains("inside the host root"),
        "{}",
        stderr(&output)
    );
    assert!(!out.exists(), "destination must not be created");
}

#[test]
fn backup_refuses_a_live_owner_without_allow_live() {
    let root = tempfile::tempdir().expect("tempdir");
    std::fs::write(root.path().join("state.sqlite"), b"db").expect("write artifact");
    std::fs::write(
        root.path().join(".host-owner.json"),
        format!(
            r#"{{"formatVersion":1,"fencingEpoch":1,"pid":{},"startedAtMs":1}}"#,
            std::process::id()
        ),
    )
    .expect("write owner record");
    let parent = tempfile::tempdir().expect("tempdir");
    let out = parent.path().join("backup");
    let root_text = root.path().to_string_lossy().into_owned();
    let out_text = out.to_string_lossy().into_owned();

    let refused = run(&["backup", "--root", &root_text, "--out", &out_text]);
    assert_eq!(refused.status.code(), Some(1));
    assert!(refused.stdout.is_empty());
    let message = stderr(&refused);
    assert!(message.contains("live host process"), "{message}");
    assert!(message.contains("--allow-live"), "{message}");
    assert!(!out.exists(), "destination must not be created");

    let allowed = run(&[
        "backup",
        "--root",
        &root_text,
        "--out",
        &out_text,
        "--allow-live",
    ]);
    assert!(allowed.status.success(), "{}", stderr(&allowed));
    assert!(out.join("backup-manifest.json").is_file());
}

#[cfg(unix)]
#[test]
fn backup_refuses_symlinked_artifacts() {
    let root = tempfile::tempdir().expect("tempdir");
    let external = tempfile::tempdir().expect("tempdir");
    let secret = external.path().join("secret");
    std::fs::write(&secret, b"outside-root").expect("write external file");
    std::os::unix::fs::symlink(&secret, root.path().join("state.sqlite"))
        .expect("symlink artifact");
    let parent = tempfile::tempdir().expect("tempdir");
    let out = parent.path().join("backup");

    let output = run(&[
        "backup",
        "--root",
        &root.path().to_string_lossy(),
        "--out",
        &out.to_string_lossy(),
    ]);
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(
        stderr(&output).contains("symbolic link"),
        "{}",
        stderr(&output)
    );
    assert!(!out.exists(), "destination must not be created");
}

#[cfg(unix)]
#[test]
fn doctor_probes_installed_helpers_and_reports_json() {
    let resources = tempfile::tempdir().expect("tempdir");
    let hostd = staged_helper(resources.path(), "hostd", "poracode-hostd");
    let failing = staged_helper(resources.path(), "execd", "poracode-execd");
    write_executable(&failing, "#!/bin/sh\nexit 3\n");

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
            .is_some_and(|error| error.contains("exited with")),
        "{execd_report:?}"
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
    let output = output_command(
        cli()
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
            .env("PORACODE_TEST_ARGS_FILE", &args_file),
    )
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
fn scheduled_service_does_not_add_unpinned_startup_probes() {
    let dir = tempfile::tempdir().expect("tempdir");
    let resources = dir.path().join("resources");
    let hostd = staged_helper(&resources, "hostd", "poracode-hostd");
    let execd = staged_helper(&resources, "execd", "execd-v1");
    let relay = staged_helper(&resources, "wsl-helpers/mcp-relay", "poracode-mcp-relay");
    let unpinned = staged_helper(&resources, "credstore", "poracode-credstore");
    write_executable(&hostd, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
    let output = output_command(
        cli()
            .arg("serve")
            .env("PORACODE_BASE_DIR", dir.path().join("profile"))
            .env("PORACODE_HOSTD_BIN", &hostd)
            .env("PORACODE_EXECD_BIN", &execd)
            .env("PORACODE_MCP_RELAY_BIN", &relay)
            .env("PORACODE_PINNED_SERVICE_V2", "1")
            .env("PORACODE_CREDSTORE_BIN", &unpinned)
            .env("PORACODE_HELPER_BACKEND", "blood"),
    )
    .expect("run service");
    assert!(output.status.success(), "{}", stderr(&output));
    let args = stdout(&output);
    assert!(args.contains(execd.to_str().expect("execd")));
    assert!(args.contains(relay.to_str().expect("relay")));
    assert!(!args.contains("--credstore"));
    assert!(!args.contains(unpinned.to_str().expect("credstore")));
}

#[cfg(unix)]
#[test]
fn forced_rust_and_failed_blood_pin_the_packaged_relay() {
    let dir = tempfile::tempdir().expect("tempdir");
    let resources = dir.path().join("resources");
    let hostd = staged_helper(&resources, "hostd", "poracode-hostd");
    let rust = staged_helper(&resources, "relay", "poracode-relay");
    let stale = staged_helper(&resources.join("blood-helpers"), "relay", "poracode-relay");
    write_executable(&stale, "#!/bin/sh\nexit 19\n");
    write_executable(&rust, "#!/bin/sh\ntest \"$PORACODE_RELAY_BIN\" = \"$0\"\n");
    for backend in ["rust", "blood"] {
        let output = output_command(
            cli()
                .arg("relay")
                .env("PORACODE_BASE_DIR", dir.path().join("profile"))
                .env("PORACODE_HOSTD_BIN", &hostd)
                .env("PORACODE_RELAY_BIN", &stale)
                .env("PORACODE_HELPER_BACKEND", backend),
        )
        .expect("run relay");
        assert!(output.status.success(), "{backend}: {}", stderr(&output));
    }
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
    let output = output_command(
        cli()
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
            .env("PORACODE_TEST_ARGS_FILE", &args_file),
    )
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
    let output = output_command(
        cli()
            .args(["serve", "--root", "/tmp/poracode-cli-missing-root"])
            .env("PORACODE_HOSTD_BIN", "/definitely/missing/poracode-hostd"),
    )
    .expect("run serve");
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr(&output).contains("poracode-hostd"));
}

#[cfg(unix)]
fn assert_signal_forwarded(arguments: &[&str], helper_env: &str, signal_name: &str, signal: i32) {
    let dir = tempfile::tempdir().expect("tempdir");
    let script = dir.path().join("fake-helper");
    let pid_file = dir.path().join("helper.pid");
    let signal_file = dir.path().join("helper.signal");
    write_executable(
        &script,
        &format!(
            "#!/bin/sh\n\
             trap 'printf \"%s\" \"{signal_name}\" > \"$PORACODE_TEST_SIGNAL_FILE\"; exit 0' {signal_name}\n\
             printf '%s' \"$$\" > \"$PORACODE_TEST_PID_FILE\"\n\
             while :; do sleep 0.05; done\n"
        ),
    );
    let mut child = spawn_command(
        cli()
            .args(arguments)
            .env(helper_env, &script)
            .env("PORACODE_TEST_PID_FILE", &pid_file)
            .env("PORACODE_TEST_SIGNAL_FILE", &signal_file)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null()),
    )
    .expect("spawn poracode-cli");
    let helper_pid = wait_for_file(&pid_file);
    let helper_pid: i32 = helper_pid.parse().expect("helper pid");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let status = 'wait: loop {
        // SAFETY: the test signals only its own CLI child. The CLI forwards the
        // signal to the fake helper, which records it and exits cleanly.
        unsafe {
            libc::kill(i32::try_from(child.id()).expect("cli pid"), signal);
        }
        for _ in 0..25 {
            if let Some(status) = child.try_wait().expect("try_wait") {
                break 'wait status;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        if std::time::Instant::now() >= deadline {
            // SAFETY: cleaning up the two test processes after a timeout.
            unsafe {
                libc::kill(i32::try_from(child.id()).expect("cli pid"), libc::SIGKILL);
                libc::kill(helper_pid, libc::SIGKILL);
            }
            let _ = child.wait();
            panic!("poracode-cli did not exit after {signal_name}");
        }
    };
    assert_eq!(
        status.code(),
        Some(0),
        "the helper's clean exit status should be forwarded"
    );
    assert_eq!(
        std::fs::read_to_string(&signal_file).unwrap_or_default(),
        signal_name
    );
}

#[cfg(unix)]
#[test]
fn serve_forwards_sigterm_to_the_hostd_helper() {
    let root = tempfile::tempdir().expect("tempdir");
    let root_text = root.path().to_string_lossy().into_owned();
    assert_signal_forwarded(
        &["serve", "--root", root_text.as_str()],
        "PORACODE_HOSTD_BIN",
        "TERM",
        libc::SIGTERM,
    );
}

#[cfg(unix)]
#[test]
fn relay_forwards_sigint_to_the_relay_helper() {
    assert_signal_forwarded(&["relay"], "PORACODE_RELAY_BIN", "INT", libc::SIGINT);
}

#[test]
fn version_honors_app_version_env_override() {
    let output = output_command(
        cli()
            .arg("--version")
            .env("PORACODE_APP_VERSION", "2.0.0-nightly.42"),
    )
    .expect("run --version with PORACODE_APP_VERSION");
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "2.0.0-nightly.42");
}

#[test]
fn doctor_json_reports_checks_and_host_services_capabilities() {
    let resources = tempfile::tempdir().expect("tempdir");
    let root = tempfile::tempdir().expect("tempdir");

    let without_cu = output_command(cli().args([
        "doctor",
        "--root",
        &root.path().to_string_lossy(),
        "--resources",
        &resources.path().to_string_lossy(),
        "--json",
    ]))
    .expect("run doctor without computer-use");
    assert!(without_cu.status.success(), "{}", stderr(&without_cu));
    let raw_without = stdout(&without_cu);
    assert_eq!(
        raw_without.trim().lines().count(),
        1,
        "doctor --json must emit single-line JSON: {raw_without}"
    );
    let payload = json(&without_cu);
    assert_eq!(
        payload["versions"]["remoteProtocolVersion"],
        serde_json::json!(poracode_cli::doctor::REMOTE_PROTOCOL_VERSION)
    );
    assert!(payload["checks"].is_array());
    assert!(
        !payload["checks"]
            .as_array()
            .expect("checks array")
            .iter()
            .any(|check| check["status"] == "error")
    );
    assert_eq!(payload["hostServices"]["ssh"]["enabled"], Value::Bool(true));
    assert_eq!(
        payload["hostServices"]["computerUse"]["enabled"],
        Value::Bool(false)
    );

    let forced_true = output_command(
        cli()
            .args([
                "doctor",
                "--root",
                &root.path().to_string_lossy(),
                "--resources",
                &resources.path().to_string_lossy(),
                "--json",
            ])
            .env("PORACODE_EXPECT_COMPUTER_USE", "true"),
    )
    .expect("run doctor with PORACODE_EXPECT_COMPUTER_USE=true");
    assert!(forced_true.status.success(), "{}", stderr(&forced_true));
    assert_eq!(
        json(&forced_true)["hostServices"]["computerUse"]["enabled"],
        Value::Bool(true)
    );

    #[cfg(unix)]
    {
        let _staged = staged_helper(
            resources.path(),
            "computer-use-helper",
            "poracode-computer-use",
        );
        let with_cu = output_command(cli().args([
            "doctor",
            "--root",
            &root.path().to_string_lossy(),
            "--resources",
            &resources.path().to_string_lossy(),
            "--json",
        ]))
        .expect("run doctor with staged computer-use-helper");
        assert!(with_cu.status.success(), "{}", stderr(&with_cu));
        assert_eq!(
            json(&with_cu)["hostServices"]["computerUse"]["enabled"],
            Value::Bool(true)
        );
    }
}

#[cfg(unix)]
#[test]
fn headless_empty_invocation_and_pair_stop_delegate_to_hostd() {
    let dir = tempfile::tempdir().expect("tempdir");
    let script = dir.path().join("fake-hostd");
    let args_file = dir.path().join("args");
    let web_root = dir.path().join("renderer");
    std::fs::create_dir_all(&web_root).expect("create web root");
    std::fs::write(web_root.join("index.html"), "<html></html>").expect("write index.html");
    write_executable(
        &script,
        "#!/bin/sh\n\
         if [ \"$1\" = \"--ssh-pair\" ]; then\n\
           : > \"$PORACODE_TEST_ARGS_FILE\"\n\
           for argument in \"$@\"; do printf '%s\\n' \"$argument\" >> \"$PORACODE_TEST_ARGS_FILE\"; done\n\
           printf '{\"pairingUrl\":\"http://127.0.0.1:49200/#token=abc\"}\\n'\n\
           exit 0\n\
         fi\n\
         if [ \"$1\" = \"--host-stop\" ]; then\n\
           printf 'stopped\\n'\n\
           exit 0\n\
         fi\n\
         : > \"$PORACODE_TEST_ARGS_FILE\"\n\
         for argument in \"$@\"; do printf '%s\\n' \"$argument\" >> \"$PORACODE_TEST_ARGS_FILE\"; done\n\
         exit 0\n",
    );

    let profile = dir.path().join("profile");
    let serve_out = output_command(
        cli()
            .env("PORACODE_HEADLESS_SERVER", "1")
            .env("PORACODE_BASE_DIR", &profile)
            .env("PORACODE_REMOTE_ACCESS_HOST", "127.0.0.1")
            .env("PORACODE_REMOTE_ACCESS_PORT", "49200")
            .env("PORACODE_WEB_ROOT", &web_root)
            .env("PORACODE_HOSTD_BIN", &script)
            .env("PORACODE_TEST_ARGS_FILE", &args_file),
    )
    .expect("run headless serve");
    assert!(serve_out.status.success(), "{}", stderr(&serve_out));
    let recorded = std::fs::read_to_string(&args_file).expect("recorded args");
    let args: Vec<&str> = recorded.lines().collect();
    assert!(args.contains(&"--serve"), "{args:?}");
    assert!(args.contains(&"--server-banner"), "{args:?}");
    assert!(args.contains(&"--host-control"), "{args:?}");
    assert!(args.contains(&"127.0.0.1"), "{args:?}");
    assert!(args.contains(&"49200"), "{args:?}");
    assert!(
        args.contains(&web_root.to_string_lossy().as_ref()),
        "{args:?}"
    );
    let expected_host_root = format!("{}.host-v1", profile.display());
    assert!(args.contains(&expected_host_root.as_str()), "{args:?}");

    let pair_out = output_command(
        cli()
            .args(["pair", "--json"])
            .env("PORACODE_BASE_DIR", &profile)
            .env("PORACODE_HOSTD_BIN", &script)
            .env("PORACODE_TEST_ARGS_FILE", &args_file),
    )
    .expect("run pair --json");
    assert!(pair_out.status.success(), "{}", stderr(&pair_out));
    let pair_json = json(&pair_out);
    assert_eq!(pair_json["pairingUrl"], "http://127.0.0.1:49200/#token=abc");
    let pair_args: Vec<String> = std::fs::read_to_string(&args_file)
        .expect("pair args")
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(
        pair_args,
        vec!["--ssh-pair", "--root", expected_host_root.as_str()]
    );

    let scoped_pair_out = output_command(
        cli()
            .args(["pair", "--scope", "viewer", "--json"])
            .env("PORACODE_BASE_DIR", &profile)
            .env("PORACODE_HOSTD_BIN", &script)
            .env("PORACODE_TEST_ARGS_FILE", &args_file),
    )
    .expect("run pair --scope viewer --json");
    assert!(
        scoped_pair_out.status.success(),
        "{}",
        stderr(&scoped_pair_out)
    );
    let scoped_pair_args: Vec<String> = std::fs::read_to_string(&args_file)
        .expect("scoped pair args")
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(
        scoped_pair_args,
        vec![
            "--ssh-pair",
            "--root",
            expected_host_root.as_str(),
            "--scope",
            "viewer"
        ]
    );

    let stop_out = output_command(
        cli()
            .args(["stop"])
            .env("PORACODE_BASE_DIR", &profile)
            .env("PORACODE_HOSTD_BIN", &script),
    )
    .expect("run stop");
    assert!(stop_out.status.success(), "{}", stderr(&stop_out));
    assert_eq!(stdout(&stop_out).trim(), "stopped");
}

/// Installs the CLI at `to`, ready to run. On Unix another process writes it: a
/// file this one has open for writing leaks into children that other tests start
/// at that moment, and the system then refuses to run it ("Text file busy").
fn copy_cli(to: &std::path::Path) {
    let cli = env!("CARGO_BIN_EXE_poracode-cli");
    if cfg!(unix) {
        let copied = Command::new("cp").arg(cli).arg(to).status();
        assert!(copied.expect("run cp").success(), "copy cli binary");
    } else {
        std::fs::copy(cli, to).expect("copy cli binary");
    }
}

#[cfg(unix)]
#[test]
fn symlinked_release_supports_version_up_update_and_uninstall_preserving_profile() {
    let dir = tempfile::tempdir().expect("tempdir");
    let real_parent = dir.path().join("real");
    std::fs::create_dir_all(&real_parent).expect("create real parent");
    let alias_parent = dir.path().join("alias");
    std::os::unix::fs::symlink(&real_parent, &alias_parent).expect("create alias symlink");

    let prefix = alias_parent.join("prefix");
    let version = "2.0.0-nightly.7";
    let release_dir = prefix.join("releases").join(version);
    let bin_sub = release_dir.join("bin");
    std::fs::create_dir_all(&bin_sub).expect("create release bin");
    std::fs::write(
        release_dir.join("package.json"),
        format!(r#"{{"name":"poracode","version":"{version}"}}"#),
    )
    .expect("write package.json");
    std::fs::write(
        release_dir.join("standalone.json"),
        format!(
            r#"{{"formatVersion":1,"kind":"poracode-standalone-runtime","version":"{version}"}}"#
        ),
    )
    .expect("write standalone.json");

    let installed_exe = bin_sub.join("poracode");
    copy_cli(&installed_exe);
    std::os::unix::fs::symlink(Path::new("releases").join(version), prefix.join("current"))
        .expect("symlink current");

    let bin_dir = dir.path().join("bin");
    std::fs::create_dir_all(&bin_dir).expect("create bin_dir");
    let command_link = bin_dir.join("poracode");
    std::os::unix::fs::symlink(
        prefix.join("current").join("bin").join("poracode"),
        &command_link,
    )
    .expect("symlink command");

    let profile = dir.path().join("profile");

    let run_installed = |args: &[&str]| {
        let mut cmd = Command::new(&command_link);
        for name in HELPER_ENV {
            cmd.env_remove(name);
        }
        output_command(cmd.args(args).env("PORACODE_BASE_DIR", &profile))
            .expect("run symlinked poracode")
    };

    // 1. --version resolves <release>/package.json through the symlink.
    let ver_out = run_installed(&["--version"]);
    assert!(ver_out.status.success(), "{}", stderr(&ver_out));
    assert_eq!(stdout(&ver_out).trim(), version);

    // 2. up --local-only --no-service writes <profile>.host-v1/settings.json.
    let up_out = run_installed(&["up", "--local-only", "--no-service"]);
    assert!(up_out.status.success(), "{}", stderr(&up_out));
    assert!(
        stdout(&up_out).contains("Saved remote access settings: --bind-mode loopback"),
        "{}",
        stdout(&up_out)
    );
    let settings_path = dir.path().join("profile.host-v1").join("settings.json");
    assert!(
        settings_path.is_file(),
        "expected {}",
        settings_path.display()
    );
    let settings: Value =
        serde_json::from_str(&std::fs::read_to_string(&settings_path).expect("read settings"))
            .expect("parse settings");
    assert_eq!(settings["remoteAccess"]["bindMode"], "loopback");

    // 3. update <v> --json reports current; another channel is refused before
    // anything is downloaded.
    let update_ok = run_installed(&["update", version, "--json"]);
    assert!(update_ok.status.success(), "{}", stderr(&update_ok));
    let update_json = json(&update_ok);
    assert_eq!(update_json["outcome"], "current");
    assert_eq!(update_json["version"], version);

    let update_diff = run_installed(&["update", "9.9.9", "--json"]);
    assert!(!update_diff.status.success());
    let update_diff = json(&update_diff);
    assert_eq!(update_diff["outcome"], "failed");
    assert!(
        update_diff["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("separate profiles")),
        "{update_diff}"
    );

    // 4. uninstall --yes --json --bin-dir removes command + prefix, keeps profile data.
    let uninstall_out = run_installed(&[
        "uninstall",
        "--yes",
        "--json",
        "--bin-dir",
        &bin_dir.to_string_lossy(),
    ]);
    assert!(uninstall_out.status.success(), "{}", stderr(&uninstall_out));
    let uninstall_json = json(&uninstall_out);
    assert_eq!(uninstall_json["prefixRemoval"], "removed");
    let removed = uninstall_json["removedCommands"]
        .as_array()
        .expect("removedCommands");
    assert!(
        removed
            .iter()
            .any(|item| item.as_str() == Some(command_link.to_string_lossy().as_ref())),
        "{uninstall_json}"
    );
    assert!(!command_link.exists());
    assert!(!prefix.exists());
    assert!(
        settings_path.is_file(),
        "uninstall must preserve profile settings"
    );
}

#[cfg(unix)]
fn write_traversal_targz(dest: &Path, member_name: &str) {
    use std::io::Write;
    let mut header = [0u8; 512];
    let name_bytes = member_name.as_bytes();
    header[..name_bytes.len()].copy_from_slice(name_bytes);
    header[100..108].copy_from_slice(b"0000644\0");
    header[108..116].copy_from_slice(b"0000000\0");
    header[116..124].copy_from_slice(b"0000000\0");
    header[124..136].copy_from_slice(b"00000000000\0");
    header[136..148].copy_from_slice(b"00000000000\0");
    header[148..156].copy_from_slice(b"        ");
    header[156] = b'0';
    header[257..263].copy_from_slice(b"ustar\0");
    header[263..265].copy_from_slice(b"00");
    let sum: u32 = header.iter().map(|b| u32::from(*b)).sum();
    let chk = format!("{sum:06o}\0 ");
    header[148..156].copy_from_slice(chk.as_bytes());

    let mut archive_bytes = Vec::with_capacity(1536);
    archive_bytes.extend_from_slice(&header);
    archive_bytes.extend_from_slice(&[0u8; 1024]);

    let mut child = spawn_command(
        Command::new("gzip")
            .arg("-c")
            .stdin(std::process::Stdio::piped())
            .stdout(std::fs::File::create(dest).expect("create gzip file")),
    )
    .expect("spawn gzip");
    child
        .stdin
        .take()
        .expect("gzip stdin")
        .write_all(&archive_bytes)
        .expect("write tar bytes");
    let status = child.wait().expect("wait gzip");
    assert!(status.success(), "gzip failed");
}

#[cfg(unix)]
fn uninstall_fixture() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
    let dir = tempfile::tempdir().expect("tempdir");
    let prefix = dir.path().join("prefix");
    let release = prefix.join("releases").join("initial");
    write_executable(&release.join("bin/poracode"), "#!/bin/sh\nexit 0\n");
    std::fs::write(
        release.join("standalone.json"),
        r#"{"formatVersion":2,"kind":"poracode-standalone-runtime","version":"1.0.0"}"#,
    )
    .expect("marker");
    std::os::unix::fs::symlink(Path::new("releases/initial"), prefix.join("current"))
        .expect("current");
    let bin = dir.path().join("bin");
    std::fs::create_dir(&bin).expect("bin");
    (dir, prefix, bin)
}

#[cfg(unix)]
#[test]
fn uninstall_preserves_foreign_commands_and_refuses_unowned_prefix_entries() {
    let (dir, prefix, bin) = uninstall_fixture();
    let foreign = dir.path().join("foreign");
    std::fs::create_dir_all(foreign.join("current/bin")).expect("foreign bin");
    std::fs::write(foreign.join("current/bin/poracode"), "foreign").expect("foreign");
    let command = bin.join("poracode");
    std::os::unix::fs::symlink(foreign.join("current/bin/poracode"), &command)
        .expect("foreign link");
    let other = bin.join("poracode-other");
    std::os::unix::fs::symlink(prefix.join("current/bin/poracode"), &other).expect("other link");
    let unknown = prefix.join("personal.txt");
    std::fs::write(&unknown, "keep").expect("personal data");
    let uninstall = || {
        output_command(
            cli()
                .args(["uninstall", "--yes", "--json", "--prefix"])
                .arg(&prefix)
                .arg("--bin-dir")
                .arg(&bin)
                .env("PORACODE_BASE_DIR", dir.path().join("profile")),
        )
        .expect("uninstall fixture")
    };
    assert!(!uninstall().status.success());
    assert!(unknown.is_file());
    assert!(command.is_file());
    std::fs::remove_file(unknown).expect("remove fixture data");
    let output = uninstall();
    assert!(output.status.success(), "{}", stderr(&output));
    assert!(!prefix.exists());
    assert!(command.is_file());
    assert!(std::fs::symlink_metadata(other).is_ok());
}

#[cfg(unix)]
#[test]
fn uninstall_refuses_uncertain_owner_and_profile_inside_prefix() {
    let (dir, prefix, bin) = uninstall_fixture();
    let profile = dir.path().join("profile");
    let root = dir.path().join("profile.host-v1");
    std::fs::create_dir(&root).expect("root");
    std::fs::write(root.join(".host-owner.json"), "{invalid").expect("owner");
    let uninstall = |profile: &Path| {
        output_command(
            cli()
                .args(["uninstall", "--yes", "--prefix"])
                .arg(&prefix)
                .arg("--bin-dir")
                .arg(&bin)
                .env("PORACODE_BASE_DIR", profile),
        )
        .expect("uninstall fixture")
    };
    assert!(!uninstall(&profile).status.success());
    assert!(prefix.is_dir());
    std::fs::remove_file(root.join(".host-owner.json")).expect("remove fixture owner");
    assert!(
        !uninstall(&prefix.join("releases/initial/profile"))
            .status
            .success()
    );
    assert!(prefix.is_dir());
}

#[test]
fn upgrade_and_uninstall_refuse_an_existing_install_lock() {
    let dir = tempfile::tempdir().expect("tempdir");
    let prefix = dir.path().join("prefix");
    let bin = dir.path().join("bin");
    let archive = dir.path().join("release.tar.gz");
    std::fs::create_dir(&prefix).unwrap();
    std::fs::create_dir(&bin).unwrap();
    std::fs::write(&archive, "must not be extracted").unwrap();
    let lock = prefix.join("upgrade.lock");
    let record = serde_json::json!({
        "formatVersion": 1, "token": "holder-generation", "pid": std::process::id(),
        "processIdentity": null, "hostname": "fixture",
        "acquiredAt": "2026-01-01T00:00:00.000Z", "releaseId": "active"
    })
    .to_string();
    std::fs::write(&lock, &record).unwrap();
    let mut upgrade = cli();
    upgrade.args(["upgrade", "--from"]).arg(archive);
    let mut uninstall = cli();
    uninstall.args(["uninstall", "--yes", "--bin-dir"]).arg(bin);
    for mut command in [upgrade, uninstall] {
        let output = output_command(command.arg("--prefix").arg(&prefix)).unwrap();
        assert!(!output.status.success());
        assert!(
            stderr(&output).contains("upgrade.lock"),
            "{}",
            stderr(&output)
        );
        assert_eq!(std::fs::read_to_string(&lock).unwrap(), record);
    }
}

fn canonical_fixture_path(path: &std::path::Path) -> std::path::PathBuf {
    let path = std::fs::canonicalize(path).expect("canonical fixture path");
    let text = path.to_string_lossy();
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        return std::path::PathBuf::from(format!(r"\\{unc}"));
    }
    if let Some(path) = text.strip_prefix(r"\\?\") {
        return std::path::PathBuf::from(path);
    }
    path
}

#[test]
fn upgrade_recovery_preserves_data_and_refuses_unsafe_requests() {
    let dir = tempfile::tempdir().expect("tempdir");
    let prefix = dir.path().join("prefix");
    let release = prefix.join("releases").join("candidate");
    let profile = dir.path().join("profile");
    let root = dir.path().join("profile.host-v1");
    std::fs::create_dir_all(&release).expect("candidate");
    std::fs::create_dir(&root).expect("profile root");
    std::fs::write(release.join("keep"), b"release data").expect("release data");
    std::fs::write(root.join("state.sqlite"), b"profile data").expect("profile data");
    let prefix = canonical_fixture_path(&prefix);
    let release = canonical_fixture_path(&release);
    let root = canonical_fixture_path(&root);
    let journal_path = prefix.join("upgrade-journal.json");
    let journal = serde_json::json!({
        "formatVersion": 1, "prefix": prefix, "releaseId": "candidate",
        "releaseDir": release, "previousTarget": null, "phase": "staged",
        "updatedAt": "2026-01-01T00:00:00Z", "detail": null, "backupPath": null,
        "expectedVersion": null, "expectedEntrypointSha256": null,
        "forwardOnlyMigration": true, "nativeProfileRoot": root
    });
    let original = journal.to_string();
    std::fs::write(&journal_path, &original).expect("journal");
    let upgrade = |args: &[&str]| {
        output_command(
            cli()
                .arg("upgrade")
                .args(args)
                .arg("--prefix")
                .arg(&prefix)
                .arg("--json")
                .env("PORACODE_BASE_DIR", &profile),
        )
        .expect("run recovery")
    };
    let resume = upgrade(&["--resume"]);
    assert!(!resume.status.success());
    assert!(
        json(&resume)["detail"]
            .as_str()
            .expect("detail")
            .contains("requires --from")
    );
    assert_eq!(
        std::fs::read_to_string(&journal_path).expect("journal"),
        original
    );

    let unconfirmed = upgrade(&["--abandon-journal"]);
    assert_eq!(unconfirmed.status.code(), Some(2));
    assert_eq!(
        std::fs::read_to_string(&journal_path).expect("journal"),
        original
    );

    let mut wrong_profile = journal.clone();
    wrong_profile["nativeProfileRoot"] = serde_json::json!(prefix);
    let wrong = wrong_profile.to_string();
    std::fs::write(&journal_path, &wrong).expect("wrong profile journal");
    let rejected = upgrade(&["--abandon-journal", "--confirm"]);
    assert!(!rejected.status.success());
    assert!(
        json(&rejected)["detail"]
            .as_str()
            .expect("detail")
            .contains("prefix and profile")
    );
    assert_eq!(
        std::fs::read_to_string(&journal_path).expect("journal"),
        wrong
    );

    let mut unknown_phase = journal.clone();
    unknown_phase["phase"] = serde_json::json!("unknown");
    let unknown = unknown_phase.to_string();
    std::fs::write(&journal_path, &unknown).expect("unknown phase journal");
    let rejected = upgrade(&["--abandon-journal", "--confirm"]);
    assert!(!rejected.status.success());
    assert!(
        json(&rejected)["detail"]
            .as_str()
            .expect("detail")
            .contains("Invalid or unsupported")
    );
    assert_eq!(
        std::fs::read_to_string(&journal_path).expect("journal"),
        unknown
    );

    std::fs::write(&journal_path, "{invalid").expect("malformed journal");
    assert!(
        !upgrade(&["--abandon-journal", "--confirm"])
            .status
            .success()
    );
    assert_eq!(
        std::fs::read_to_string(&journal_path).expect("journal"),
        "{invalid"
    );

    std::fs::write(&journal_path, &original).expect("restore journal");
    let lock = prefix.join("upgrade.lock");
    std::fs::write(&lock, "held").expect("held lock");
    let blocked = upgrade(&["--abandon-journal", "--confirm"]);
    assert!(!blocked.status.success());
    assert!(
        json(&blocked)["detail"]
            .as_str()
            .expect("detail")
            .contains("locked")
    );
    assert_eq!(std::fs::read_to_string(&lock).expect("lock"), "held");
    assert_eq!(
        std::fs::read_to_string(&journal_path).expect("journal"),
        original
    );
    std::fs::remove_file(lock).expect("remove lock");

    let abandoned = upgrade(&["--abandon-journal", "--confirm"]);
    assert!(abandoned.status.success(), "{}", stdout(&abandoned));
    assert_eq!(json(&abandoned)["outcome"], "unchanged");
    assert!(!journal_path.exists());
    assert!(!prefix.join("current").exists());
    assert_eq!(
        std::fs::read(release.join("keep")).expect("release data"),
        b"release data"
    );
    assert_eq!(
        std::fs::read(root.join("state.sqlite")).expect("profile data"),
        b"profile data"
    );
}

#[cfg(unix)]
#[test]
fn upgrade_refuses_malformed_owner_without_swapping_or_leaving_a_release() {
    let dir = tempfile::tempdir().expect("tempdir");
    let prefix = dir.path().join("prefix");
    let initial = prefix.join("releases").join("initial");
    std::fs::create_dir_all(&initial).expect("initial release");
    std::os::unix::fs::symlink(
        Path::new("releases").join("initial"),
        prefix.join("current"),
    )
    .expect("current link");
    let profile = dir.path().join("profile");
    let root = dir.path().join("profile.host-v1");
    std::fs::create_dir_all(&root).expect("profile root");
    std::fs::write(root.join(".host-owner.json"), "{invalid").expect("invalid owner record");
    let stage = dir.path().join("stage");
    std::fs::create_dir(&stage).expect("stage");
    write_executable(&stage.join("bin/poracode"), "#!/bin/sh\nexit 1\n");
    let target = poracode_cli::resolve::target_ids()
        .into_iter()
        .next()
        .expect("host target");
    write_executable(
        &stage
            .join("resources/hostd")
            .join(target)
            .join(poracode_cli::resolve::binary_file_name("poracode-hostd")),
        "#!/bin/sh\nprintf '%s\\n' '{\"helper\":\"poracode-hostd\",\"helperVersion\":\"1.0.0\",\"capabilities\":[\"upgrade-admission-v1\"]}'\n",
    );
    std::fs::write(stage.join("package.json"), "{}").expect("package");
    let archive = dir.path().join("release.tar.gz");
    let packed = status_command(
        Command::new("tar")
            .arg("-czf")
            .arg(&archive)
            .arg("-C")
            .arg(&stage)
            .arg("."),
    )
    .expect("pack release");
    assert!(packed.success());
    let output = output_command(
        cli()
            .args([
                "upgrade",
                "--from",
                &archive.to_string_lossy(),
                "--prefix",
                &prefix.to_string_lossy(),
                "--json",
            ])
            .env("PORACODE_BASE_DIR", &profile),
    )
    .expect("run upgrade");
    assert!(!output.status.success());
    assert!(
        json(&output)["detail"]
            .as_str()
            .expect("detail")
            .contains("owner state is uncertain")
    );
    assert_eq!(
        std::fs::read_link(prefix.join("current")).expect("current link"),
        Path::new("releases").join("initial")
    );
    assert_eq!(
        std::fs::read_dir(prefix.join("releases"))
            .expect("releases")
            .count(),
        1
    );
}

#[cfg(unix)]
#[test]
fn killed_upgrade_reclaims_lock_without_removing_staged_or_profile_data() {
    struct Interrupted {
        child: Child,
        gate: std::path::PathBuf,
    }
    impl Drop for Interrupted {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            let _ = std::fs::write(&self.gate, b"release");
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let prefix = dir.path().join("prefix");
    let profile = dir.path().join("profile");
    let root = dir.path().join("profile.host-v1");
    std::fs::create_dir_all(prefix.join("releases")).expect("releases");
    std::fs::create_dir(&root).expect("profile root");
    std::fs::write(root.join("state.sqlite"), b"profile data").expect("profile data");
    let archive = dir.path().join("candidate.tar.gz");
    write_traversal_targz(&archive, "file");

    let real_tar =
        output_command(Command::new("sh").args(["-c", "command -v tar"])).expect("locate tar");
    assert!(real_tar.status.success());
    let bin = dir.path().join("bin");
    let marker = dir.path().join("extracting");
    let gate = dir.path().join("release-extractor");
    let done = dir.path().join("extractor-done");
    write_executable(
        &bin.join("tar"),
        "#!/bin/sh\ncase \"$1\" in\n-xzf|-xf)\n  : > \"$MARKER\"\n  i=0\n  while [ ! -e \"$GATE\" ] && [ \"$i\" -lt 200 ]; do /bin/sleep 0.1; i=$((i+1)); done\n  : > \"$DONE\"\n  exit 1;;\nesac\nexec \"$REAL_TAR\" \"$@\"\n",
    );
    let path = std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(
        &std::env::var_os("PATH").unwrap_or_default(),
    )))
    .expect("fixture PATH");
    let child = spawn_command(
        cli()
            .args(["upgrade", "--from"])
            .arg(&archive)
            .arg("--prefix")
            .arg(&prefix)
            .env("PORACODE_BASE_DIR", &profile)
            .env("PATH", path)
            .env("REAL_TAR", stdout(&real_tar).trim())
            .env("MARKER", &marker)
            .env("GATE", &gate)
            .env("DONE", &done)
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
    )
    .expect("start upgrade");
    let mut interrupted = Interrupted {
        child,
        gate: gate.clone(),
    };
    // The marker is empty, so wait for its existence rather than its contents.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !marker.exists() {
        assert!(
            std::time::Instant::now() < deadline,
            "upgrade did not reach extraction"
        );
        assert!(
            interrupted
                .child
                .try_wait()
                .expect("upgrade status")
                .is_none()
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    interrupted.child.kill().expect("kill upgrade");
    assert!(
        !interrupted
            .child
            .wait()
            .expect("wait for upgrade")
            .success()
    );
    std::fs::write(&gate, b"release").expect("release extractor");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !done.exists() {
        assert!(
            std::time::Instant::now() < deadline,
            "extractor did not exit"
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let journal = prefix.join("upgrade-journal.json");
    let record: Value =
        serde_json::from_slice(&std::fs::read(&journal).expect("journal")).expect("JSON");
    assert_eq!(record["phase"], "staging");
    assert!(prefix.join("upgrade.lock").exists());
    let release = std::path::PathBuf::from(record["releaseDir"].as_str().expect("release"));
    std::fs::write(release.join("keep"), b"staged data").expect("staged data");
    let recovered = output_command(
        cli()
            .args([
                "upgrade",
                "--abandon-journal",
                "--confirm",
                "--json",
                "--prefix",
            ])
            .arg(&prefix)
            .env("PORACODE_BASE_DIR", &profile),
    )
    .expect("recover interrupted upgrade");
    assert!(recovered.status.success(), "{}", stdout(&recovered));
    assert_eq!(json(&recovered)["outcome"], "unchanged");
    assert!(!journal.exists());
    assert!(!prefix.join("upgrade.lock").exists());
    assert_eq!(std::fs::read(release.join("keep")).unwrap(), b"staged data");
    assert_eq!(
        std::fs::read(root.join("state.sqlite")).unwrap(),
        b"profile data"
    );
}

#[cfg(unix)]
#[test]
fn upgrade_rejects_unsafe_tarballs_and_cli_only_release() {
    let dir = tempfile::tempdir().expect("tempdir");
    let prefix = dir.path().join("prefix");
    let initial_release = prefix.join("releases").join("initial");
    std::fs::create_dir_all(&initial_release).expect("create initial release");
    std::os::unix::fs::symlink(
        Path::new("releases").join("initial"),
        prefix.join("current"),
    )
    .expect("symlink initial current");

    // 1. Reject traversal (..) tarball.
    let traversal_tar = dir.path().join("traversal.tar.gz");
    write_traversal_targz(&traversal_tar, "../escape.txt");
    let traversal_out = output_command(cli().args([
        "upgrade",
        "--from",
        &traversal_tar.to_string_lossy(),
        "--prefix",
        &prefix.to_string_lossy(),
        "--json",
    ]))
    .expect("run upgrade with traversal tarball");
    assert!(!traversal_out.status.success());
    assert!(!dir.path().join("escape.txt").exists());
    assert_eq!(
        std::fs::read_link(prefix.join("current")).expect("current link"),
        Path::new("releases").join("initial")
    );

    // 2. Reject symlink tarball.
    let link_stage = dir.path().join("link-stage");
    std::fs::create_dir_all(&link_stage).expect("create link stage");
    std::os::unix::fs::symlink("/etc/passwd", link_stage.join("bad-link"))
        .expect("create bad symlink");
    let link_tar = dir.path().join("symlink.tar.gz");
    let tar_status = status_command(
        Command::new("tar")
            .arg("-czf")
            .arg(&link_tar)
            .arg("-C")
            .arg(&link_stage)
            .arg("."),
    )
    .expect("pack symlink tarball");
    assert!(tar_status.success());

    let link_out = output_command(cli().args([
        "upgrade",
        "--from",
        &link_tar.to_string_lossy(),
        "--prefix",
        &prefix.to_string_lossy(),
        "--json",
    ]))
    .expect("run upgrade with symlink tarball");
    assert!(!link_out.status.success());
    assert_eq!(
        std::fs::read_link(prefix.join("current")).expect("current link"),
        Path::new("releases").join("initial")
    );

    // 3. A CLI-only archive cannot provide verified native admission.
    let valid_stage = dir.path().join("cli-only-stage");
    write_executable(
        &valid_stage.join("bin").join("poracode"),
        "#!/bin/sh\nexit 1\n",
    );
    std::fs::write(
        valid_stage.join("package.json"),
        r#"{"name":"poracode","version":"2.0.0-upgrade.1"}"#,
    )
    .expect("write package.json");
    let valid_tar = dir.path().join("cli-only.tar.gz");
    let valid_status = status_command(
        Command::new("tar")
            .arg("-czf")
            .arg(&valid_tar)
            .arg("-C")
            .arg(&valid_stage)
            .arg("."),
    )
    .expect("pack CLI-only tarball");
    assert!(valid_status.success());

    let profile = dir.path().join("profile");
    let upgrade_out = output_command(
        cli()
            .args(["upgrade", "--from"])
            .arg(&valid_tar)
            .arg("--prefix")
            .arg(&prefix)
            .arg("--json")
            .env("PORACODE_BASE_DIR", &profile),
    )
    .expect("run CLI-only upgrade");
    assert!(!upgrade_out.status.success());
    assert_eq!(json(&upgrade_out)["ok"], false);
    assert_eq!(
        std::fs::read_link(prefix.join("current")).expect("current link"),
        Path::new("releases").join("initial")
    );
    assert!(!prefix.join("poracode-server.pid").exists());
    assert_eq!(
        std::fs::read_dir(prefix.join("releases"))
            .expect("releases")
            .count(),
        1
    );
}
