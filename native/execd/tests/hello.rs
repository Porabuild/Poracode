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
    assert_eq!(
        actual,
        serde_json::json!({"helper":"poracode-execd", "helperVersion":"0.2.0", "protocolVersion":2, "platform":platform, "arch":arch,
          "capabilities":["windows-conpty-v2","executor-inventory-v1","epoch-barrier-v1","named-job-custody-v1"]})
    );
    assert!(output.stderr.is_empty());
}

#[cfg(not(windows))]
#[test]
fn non_windows_serve_reports_unsupported() {
    let output = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
        .args([
            "--serve",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "3b241101-e2bb-4255-8caf-4136c566a962",
            "open",
            ".",
        ])
        .output()
        .expect("run helper");
    assert!(!output.status.success());
    let frame: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("unsupported frame");
    assert_eq!(frame["type"], "error");
    assert_eq!(frame["code"], "unsupported");
}
