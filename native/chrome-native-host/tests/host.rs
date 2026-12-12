//! End-to-end tests for the real binary: Chrome's framing, the allowlist,
//! bridge discovery, bounded input, EOF behavior, and `--hello`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs::{File, create_dir_all, write};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, UNIX_EPOCH};

use poracode_chrome_native_host::{MAX_REQUEST_BYTES, PROTOCOL_VERSION};
use serde_json::{Value, json};
use tempfile::TempDir;

const ORIGIN: &str = "chrome-extension://idhpcefbiobbcccipohielcldnhobcgm/";
/// Above every supported platform's pid ceiling: `kill(pid, 0)` says ESRCH.
const DEAD_PID: u32 = 2_147_483_646;

fn host_command(host_dir: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_poracode-chrome-native-host"));
    command
        .env("PORACODE_CHROME_NATIVE_HOST_DIR", host_dir)
        .env_remove("PORACODE_CHROME_EXTENSION_IDS");
    command
}

fn run_with_input(host_dir: &Path, args: &[&str], input: &[u8]) -> Output {
    let mut child = host_command(host_dir)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    {
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(input).unwrap();
    }
    child.wait_with_output().unwrap()
}

fn frame(body: &[u8]) -> Vec<u8> {
    let mut bytes = u32::try_from(body.len()).unwrap().to_le_bytes().to_vec();
    bytes.extend_from_slice(body);
    bytes
}

fn request_frame(request: &Value) -> Vec<u8> {
    frame(&serde_json::to_vec(request).unwrap())
}

fn decode_reply(output: &Output) -> Value {
    assert!(
        output.status.success(),
        "host failed with {:?}: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    let bytes = &output.stdout;
    assert!(bytes.len() >= 4, "no reply");
    let length = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
    assert_eq!(bytes.len(), length + 4, "trailing bytes after the reply");
    serde_json::from_slice(&bytes[4..]).unwrap()
}

fn write_bridge(host_dir: &Path, name: &str, entry: Value, modified: u64) -> PathBuf {
    let bridges_dir = host_dir.join("bridges");
    create_dir_all(&bridges_dir).unwrap();
    let path = bridges_dir.join(name);
    write(&path, serde_json::to_vec(&entry).unwrap()).unwrap();
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(UNIX_EPOCH + Duration::from_secs(modified))
        .unwrap();
    path
}

fn bridge(port: u32, token: &str, pid: u32, version: u32) -> Value {
    json!({ "version": version, "port": port, "token": token, "pid": pid })
}

#[test]
fn hello_matches_the_prepare_handshake() {
    let host_dir = TempDir::new().unwrap();
    let output = host_command(host_dir.path())
        .arg("--hello")
        .output()
        .unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(stdout.ends_with('\n'));
    let hello: Value = serde_json::from_str(stdout.trim()).unwrap();
    assert_eq!(hello["helper"], "poracode-chrome-native-host");
    assert_eq!(hello["helperVersion"], env!("CARGO_PKG_VERSION"));
    assert_eq!(hello["protocolVersion"], PROTOCOL_VERSION);
    assert!(matches!(
        hello["platform"].as_str(),
        Some("darwin" | "win32" | "linux")
    ));
    assert!(matches!(hello["arch"].as_str(), Some("x64" | "arm64")));
}

#[test]
fn returns_live_bridge_tokens_newest_first() {
    let host_dir = TempDir::new().unwrap();
    let pid = std::process::id();
    write_bridge(
        host_dir.path(),
        "older.json",
        bridge(47820, "tok-a", pid, 1),
        1_700_000_000,
    );
    let newest = write_bridge(
        host_dir.path(),
        "newest.json",
        bridge(47821, "tok-b", pid, 1),
        1_700_000_030,
    );
    assert!(newest.exists());
    write_bridge(
        host_dir.path(),
        "middle.json",
        bridge(47822, "tok-c", pid, 1),
        1_700_000_020,
    );
    // Every rejection rule the JavaScript host applies.
    write_bridge(
        host_dir.path(),
        "dead.json",
        bridge(47823, "dead", DEAD_PID, 1),
        1_700_000_040,
    );
    write_bridge(
        host_dir.path(),
        "foreign-version.json",
        bridge(47824, "foreign", pid, 2),
        1_700_000_050,
    );
    write_bridge(
        host_dir.path(),
        "empty-token.json",
        bridge(47825, "", pid, 1),
        1_700_000_060,
    );
    write_bridge(
        host_dir.path(),
        "string-port.json",
        json!({"version": 1, "port": "47826", "token": "bad", "pid": pid}),
        1_700_000_070,
    );
    write(host_dir.path().join("bridges/garbage.json"), "{").unwrap();
    create_dir_all(host_dir.path().join("bridges/directory.json")).unwrap();

    let reply = decode_reply(&run_with_input(
        host_dir.path(),
        &[ORIGIN, "--parent-window=0"],
        &request_frame(&json!({"type": "getBridges", "version": 1})),
    ));
    assert_eq!(
        reply,
        json!({
            "type": "bridges",
            "version": 1,
            "bridges": [
                {"port": 47821, "token": "tok-b"},
                {"port": 47822, "token": "tok-c"},
                {"port": 47820, "token": "tok-a"},
            ],
        })
    );
}

#[test]
fn withholds_bridges_from_other_origins_and_bad_requests() {
    let host_dir = TempDir::new().unwrap();
    write_bridge(
        host_dir.path(),
        "live.json",
        bridge(47820, "tok-a", std::process::id(), 1),
        1_700_000_000,
    );
    let other_origin = format!("chrome-extension://{}/", "a".repeat(32));
    let valid = json!({"type": "getBridges", "version": 1});
    for (args, body) in [
        (vec![other_origin.as_str()], request_frame(&valid)),
        (
            vec![ORIGIN],
            request_frame(&json!({"type": "getBridges", "version": 2})),
        ),
        (vec![ORIGIN], frame(b"{")),
        (vec![ORIGIN], frame(b"")),
        (vec![], request_frame(&valid)),
    ] {
        let reply = decode_reply(&run_with_input(host_dir.path(), &args, &body));
        assert_eq!(reply["type"], "bridges");
        assert_eq!(reply["version"], PROTOCOL_VERSION);
        assert_eq!(reply["bridges"], json!([]));
    }
}

#[test]
fn rejects_an_oversized_declared_length() {
    let host_dir = TempDir::new().unwrap();
    let declared = u32::try_from(MAX_REQUEST_BYTES + 1).unwrap();
    let output = run_with_input(host_dir.path(), &[ORIGIN], &declared.to_le_bytes());
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
}

#[test]
fn accepts_a_frame_at_the_maximum_length() {
    let host_dir = TempDir::new().unwrap();
    let output = run_with_input(
        host_dir.path(),
        &[ORIGIN],
        &frame(&vec![b' '; MAX_REQUEST_BYTES]),
    );
    let reply = decode_reply(&output);
    assert_eq!(reply["bridges"], json!([]));
}

#[test]
fn eof_before_a_complete_frame_exits_without_a_reply() {
    let host_dir = TempDir::new().unwrap();
    for input in [
        Vec::new(),
        b"\x01".to_vec(),
        b"\x01\x02\x03".to_vec(),
        frame(b"{}")[..5].to_vec(),
    ] {
        let output = run_with_input(host_dir.path(), &[ORIGIN], &input);
        assert_eq!(output.status.code(), Some(0), "input: {input:?}");
        assert!(output.stdout.is_empty(), "input: {input:?}");
    }
}

#[test]
fn answers_only_the_first_frame() {
    let host_dir = TempDir::new().unwrap();
    let request = request_frame(&json!({"type": "getBridges", "version": 1}));
    let input = [request.clone(), request].concat();
    let output = run_with_input(host_dir.path(), &[ORIGIN], &input);
    let reply = decode_reply(&output);
    assert_eq!(reply["bridges"], json!([]));
    assert_eq!(
        output.stdout.len(),
        4 + serde_json::to_vec(&reply).unwrap().len()
    );
}

#[test]
fn extension_id_env_override_admits_a_development_id() {
    let host_dir = TempDir::new().unwrap();
    write_bridge(
        host_dir.path(),
        "live.json",
        bridge(47820, "tok-a", std::process::id(), 1),
        1_700_000_000,
    );
    let extra = "b".repeat(32);
    let output = host_command(host_dir.path())
        .env("PORACODE_CHROME_EXTENSION_IDS", &extra)
        .args([format!("chrome-extension://{extra}/")])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map(|mut child| {
            let mut stdin = child.stdin.take().unwrap();
            stdin
                .write_all(&request_frame(&json!({"type": "getBridges", "version": 1})))
                .unwrap();
            drop(stdin);
            child.wait_with_output().unwrap()
        })
        .unwrap();
    // The runtime override mirrors resolveChromeSidebarExtensionIds, so the
    // development ID is admitted while the pinned defaults stay trusted.
    assert_eq!(
        decode_reply(&output)["bridges"],
        json!([{"port": 47820, "token": "tok-a"}])
    );
}
