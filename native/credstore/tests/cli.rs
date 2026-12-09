//! End-to-end tests driving the real compiled `poracode-credstore`
//! binary through its stdin/stdout protocol against the isolated vault.

use serde_json::{Value, json};
use std::io::Write;
use std::process::{Command, Stdio};

fn run_hello(vault: &std::path::Path) -> Result<Value, Box<dyn std::error::Error>> {
    let output = Command::new(env!("CARGO_BIN_EXE_poracode-credstore"))
        .arg("--hello")
        .env("PORACODE_CREDSTORE_TEST_VAULT_DIR", vault)
        .output()?;
    assert!(output.status.success());
    assert!(output.stderr.is_empty(), "hello must not log to stderr");
    let text = String::from_utf8(output.stdout)?;
    Ok(serde_json::from_str(text.trim())?)
}

fn run_op(
    vault: &std::path::Path,
    request: &Value,
) -> Result<(Value, std::process::Output), Box<dyn std::error::Error>> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-credstore"))
        .arg("--op")
        .env("PORACODE_CREDSTORE_TEST_VAULT_DIR", vault)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(request.to_string().as_bytes())?;
        stdin.write_all(b"\n")?;
    }
    let output = child.wait_with_output()?;
    assert!(output.status.success());
    assert!(output.stderr.is_empty(), "--op must not log to stderr");
    let text = String::from_utf8(output.stdout.clone())?;
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 1, "exactly one JSON line on stdout");
    Ok((serde_json::from_str(lines[0])?, output))
}

fn key_base64(fill: u8) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode([fill; 32])
}

#[test]
fn hello_and_status_report_the_vault_backed_helper() -> Result<(), Box<dyn std::error::Error>> {
    let vault = tempfile::tempdir()?;
    let hello = run_hello(vault.path())?;
    assert_eq!(
        hello.get("helper").and_then(Value::as_str),
        Some("poracode-credstore")
    );
    assert_eq!(
        hello.get("helperVersion").and_then(Value::as_str),
        Some("0.1.0")
    );
    assert_eq!(
        hello.get("protocolVersion").and_then(Value::as_u64),
        Some(1)
    );
    assert!(hello.get("platform").and_then(Value::as_str).is_some());
    assert!(hello.get("arch").and_then(Value::as_str).is_some());
    assert!(matches!(
        hello.get("backend").and_then(Value::as_str),
        Some("macos-keychain" | "windows-dpapi" | "linux-secret-service")
    ));

    let (status, _) = run_op(vault.path(), &json!({ "op": "status" }))?;
    assert_eq!(status.get("ok").and_then(Value::as_bool), Some(true));
    assert_eq!(status.get("available").and_then(Value::as_bool), Some(true));
    assert_eq!(
        status.get("backend").and_then(Value::as_str),
        hello.get("backend").and_then(Value::as_str)
    );
    Ok(())
}

#[test]
fn seal_unseal_delete_round_trip_with_collision_and_idempotence()
-> Result<(), Box<dyn std::error::Error>> {
    let vault = tempfile::tempdir()?;
    let key = key_base64(42);
    let seal = json!({
        "op": "seal", "service": "svc", "recordId": "rec-1",
        "keyBase64": key, "createIfAbsent": true,
    });
    let (first_seal, seal_output) = run_op(vault.path(), &seal)?;
    assert_eq!(first_seal.get("ok").and_then(Value::as_bool), Some(true));
    assert_eq!(
        first_seal.get("created").and_then(Value::as_bool),
        Some(true)
    );
    // The sealed response carries no key material.
    let seal_stdout = String::from_utf8(seal_output.stdout)?;
    assert!(!seal_stdout.contains(&key));

    let (again, _) = run_op(vault.path(), &seal)?;
    assert_eq!(again.get("created").and_then(Value::as_bool), Some(false));

    let collision = json!({
        "op": "seal", "service": "svc", "recordId": "rec-1",
        "keyBase64": key_base64(43), "createIfAbsent": true,
    });
    let (refused, _) = run_op(vault.path(), &collision)?;
    assert_eq!(refused.get("ok").and_then(Value::as_bool), Some(false));
    assert_eq!(
        refused.get("code").and_then(Value::as_str),
        Some("collision")
    );

    let (unsealed, _) = run_op(
        vault.path(),
        &json!({ "op": "unseal", "service": "svc", "recordId": "rec-1" }),
    )?;
    assert_eq!(
        unsealed.get("keyBase64").and_then(Value::as_str),
        Some(key.as_str())
    );

    let vault_file = vault.path().join("vault-rec-1.json");
    assert!(vault_file.is_file());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&vault_file)?.permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    let (deleted, _) = run_op(
        vault.path(),
        &json!({ "op": "delete", "service": "svc", "recordId": "rec-1" }),
    )?;
    assert_eq!(deleted.get("deleted").and_then(Value::as_bool), Some(true));
    let (missing, _) = run_op(
        vault.path(),
        &json!({ "op": "unseal", "service": "svc", "recordId": "rec-1" }),
    )?;
    assert_eq!(
        missing.get("code").and_then(Value::as_str),
        Some("not_found")
    );
    let (deleted_again, _) = run_op(
        vault.path(),
        &json!({ "op": "delete", "service": "svc", "recordId": "rec-1" }),
    )?;
    assert_eq!(
        deleted_again.get("deleted").and_then(Value::as_bool),
        Some(false)
    );
    Ok(())
}

#[test]
fn seal_rejects_keys_that_are_not_32_bytes() -> Result<(), Box<dyn std::error::Error>> {
    let vault = tempfile::tempdir()?;
    use base64::Engine;
    let short = base64::engine::general_purpose::STANDARD.encode([1u8; 31]);
    let (response, _) = run_op(
        vault.path(),
        &json!({
            "op": "seal", "service": "svc", "recordId": "rec-short",
            "keyBase64": short, "createIfAbsent": true,
        }),
    )?;
    assert_eq!(
        response.get("code").and_then(Value::as_str),
        Some("invalid")
    );
    assert!(!vault.path().join("vault-rec-short.json").exists());
    Ok(())
}

#[test]
fn windows_record_filename_keeps_the_legacy_prefix_invariant() {
    let name = poracode_credstore::windows_record_filename("record-9");
    assert!(name.starts_with("os-credential-"));
    assert!(!name.starts_with("secret-key."));
}

#[cfg(target_os = "macos")]
fn run_hello_real_keychain() -> Result<Value, Box<dyn std::error::Error>> {
    let output = Command::new(env!("CARGO_BIN_EXE_poracode-credstore"))
        .arg("--hello")
        .env_remove("PORACODE_CREDSTORE_TEST_VAULT_DIR")
        .output()?;
    assert!(output.status.success());
    assert!(output.stderr.is_empty(), "hello must not log to stderr");
    let text = String::from_utf8(output.stdout)?;
    Ok(serde_json::from_str(text.trim())?)
}

#[cfg(target_os = "macos")]
fn run_op_real_keychain(request: &Value) -> Result<Value, Box<dyn std::error::Error>> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-credstore"))
        .arg("--op")
        .env_remove("PORACODE_CREDSTORE_TEST_VAULT_DIR")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(request.to_string().as_bytes())?;
        stdin.write_all(b"\n")?;
    }
    let output = child.wait_with_output()?;
    assert!(output.status.success());
    assert!(output.stderr.is_empty(), "--op must not log to stderr");
    let text = String::from_utf8(output.stdout)?;
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 1, "exactly one JSON line on stdout");
    Ok(serde_json::from_str(lines[0])?)
}

#[cfg(target_os = "macos")]
fn delete_real_keychain_record(service: &str, record_id: &str) {
    let request = json!({ "op": "delete", "service": service, "recordId": record_id });
    let mut child = match Command::new(env!("CARGO_BIN_EXE_poracode-credstore"))
        .arg("--op")
        .env_remove("PORACODE_CREDSTORE_TEST_VAULT_DIR")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(_) => return,
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(request.to_string().as_bytes());
        let _ = stdin.write_all(b"\n");
    }
    let _ = child.wait();
}

/// Best-effort cleanup so a failed or panicking run leaves no residue in
/// the user's real Keychain.
#[cfg(target_os = "macos")]
struct RealKeychainCleanup {
    service: String,
    record_id: String,
}

#[cfg(target_os = "macos")]
impl Drop for RealKeychainCleanup {
    fn drop(&mut self) {
        delete_real_keychain_record(&self.service, &self.record_id);
    }
}

/// Live round-trip against the real macOS Keychain. Gated on
/// `PORACODE_CREDSTORE_REAL_KEYCHAIN_TEST=1` so headless CI (no login
/// keychain) never hangs or prompts; unset, it returns immediately.
#[cfg(target_os = "macos")]
#[test]
fn real_macos_keychain_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::var("PORACODE_CREDSTORE_REAL_KEYCHAIN_TEST").as_deref() != Ok("1") {
        eprintln!(
            "skipping real macOS Keychain roundtrip: \
             PORACODE_CREDSTORE_REAL_KEYCHAIN_TEST is not 1"
        );
        return Ok(());
    }
    use base64::Engine;
    use std::io::Read;
    use std::time::{SystemTime, UNIX_EPOCH};

    let nanos = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let service = format!(
        "com.poracode.keychain-smoke.{}.{}",
        std::process::id(),
        nanos
    );
    let record_id = "smoke-root";
    let _cleanup = RealKeychainCleanup {
        service: service.clone(),
        record_id: record_id.to_string(),
    };

    let hello = run_hello_real_keychain()?;
    assert_eq!(
        hello.get("backend").and_then(Value::as_str),
        Some("macos-keychain")
    );

    // Protocol v1 `status` reports backend availability only (it carries
    // no per-record `present` field), so record presence is proven by
    // `unseal` returning `not_found` before sealing and the exact key
    // after it.
    let assert_status_available = |status: &Value| {
        assert_eq!(status.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(status.get("available").and_then(Value::as_bool), Some(true));
        assert_eq!(
            status.get("backend").and_then(Value::as_str),
            Some("macos-keychain")
        );
    };
    let assert_absent = |response: &Value| {
        assert_eq!(response.get("ok").and_then(Value::as_bool), Some(false));
        assert_eq!(
            response.get("code").and_then(Value::as_str),
            Some("not_found")
        );
    };

    let status = run_op_real_keychain(&json!({ "op": "status" }))?;
    assert_status_available(&status);
    let absent = run_op_real_keychain(&json!({
        "op": "unseal", "service": service, "recordId": record_id,
    }))?;
    assert_absent(&absent);

    let mut key_bytes = [0u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut key_bytes)?;
    let key = base64::engine::general_purpose::STANDARD.encode(key_bytes);
    let seal = json!({
        "op": "seal", "service": service, "recordId": record_id,
        "keyBase64": key, "createIfAbsent": true,
    });
    let sealed = run_op_real_keychain(&seal)?;
    assert_eq!(sealed.get("ok").and_then(Value::as_bool), Some(true));
    assert_eq!(sealed.get("created").and_then(Value::as_bool), Some(true));
    assert!(!sealed.to_string().contains(&key));

    let status = run_op_real_keychain(&json!({ "op": "status" }))?;
    assert_status_available(&status);

    let unsealed = run_op_real_keychain(&json!({
        "op": "unseal", "service": service, "recordId": record_id,
    }))?;
    assert_eq!(
        unsealed.get("keyBase64").and_then(Value::as_str),
        Some(key.as_str())
    );

    let resealed = run_op_real_keychain(&seal)?;
    assert_eq!(resealed.get("ok").and_then(Value::as_bool), Some(true));
    assert_eq!(
        resealed.get("created").and_then(Value::as_bool),
        Some(false)
    );

    let mut other_bytes = key_bytes;
    other_bytes[0] ^= 1;
    let collision = run_op_real_keychain(&json!({
        "op": "seal", "service": service, "recordId": record_id,
        "keyBase64": base64::engine::general_purpose::STANDARD.encode(other_bytes),
        "createIfAbsent": true,
    }))?;
    assert_eq!(collision.get("ok").and_then(Value::as_bool), Some(false));
    assert_eq!(
        collision.get("code").and_then(Value::as_str),
        Some("collision")
    );

    let deleted = run_op_real_keychain(&json!({
        "op": "delete", "service": service, "recordId": record_id,
    }))?;
    assert_eq!(deleted.get("ok").and_then(Value::as_bool), Some(true));
    assert_eq!(deleted.get("deleted").and_then(Value::as_bool), Some(true));

    let status = run_op_real_keychain(&json!({ "op": "status" }))?;
    assert_status_available(&status);
    let absent = run_op_real_keychain(&json!({
        "op": "unseal", "service": service, "recordId": record_id,
    }))?;
    assert_absent(&absent);
    Ok(())
}
