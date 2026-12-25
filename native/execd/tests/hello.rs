#![allow(clippy::expect_used)]
use std::process::Command;

#[test]
fn hello_is_the_versioned_native_helper_contract() {
    let output = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
        .arg("--hello")
        .output()
        .expect("run helper");
    assert!(output.status.success());
    let actual: serde_json::Value = serde_json::from_slice(&output.stdout).expect("hello JSON");
    let platform = match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        value => value,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        value => value,
    };
    #[cfg(windows)]
    let capabilities = [
        "windows-conpty-v2",
        "executor-inventory-v2",
        "epoch-barrier-v1",
        "named-job-custody-v1",
        "named-pipe-custody-v1",
        "mutual-hmac-v1",
        "lease-renewal-v1",
        "execution-readoption-v1",
        "stream-writeback-v1",
        "pipe-custody-v1",
        "pipe-stderr-merge-v1",
        "pipe-stderr-tail-v1",
    ];
    #[cfg(unix)]
    let capabilities = [
        "posix-pty-v1",
        "executor-inventory-v2",
        "epoch-barrier-v1",
        "process-group-custody-v1",
        "pipe-custody-v1",
        "unix-socket-custody-v1",
        "mutual-hmac-v1",
        "lease-renewal-v1",
        "execution-readoption-v1",
        "stream-writeback-v1",
        "pipe-stderr-merge-v1",
        "pipe-stderr-tail-v1",
    ];
    assert_eq!(
        actual,
        serde_json::json!({"helper":"poracode-execd", "helperVersion":"0.5.0", "protocolVersion":5, "platform":platform, "arch":arch,
          "capabilities":capabilities})
    );
    assert!(output.stderr.is_empty());
}

#[cfg(not(windows))]
#[test]
fn non_windows_serve_rejects_windows_pipe_endpoints() {
    use std::io::Write;
    use std::process::Stdio;
    let root = "3b241101-e2bb-4255-8caf-4136c566a962";
    let instance = "3b241101-e2bb-4255-8caf-4136c566a963";
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
        .args(["--serve", "."])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("run helper");
    writeln!(child.stdin.take().expect("stdin"), "{}", serde_json::json!({"rootId":root,
        "executorInstanceId":instance,"pipeEndpoint":format!(r"\\.\pipe\poracode-execd-{root}-{instance}"),
        "controlKey":"ab".repeat(32),"protocolVersion":5,"storeMode":"open"})).expect("provision");
    let output = child.wait_with_output().expect("wait for helper");
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
}
