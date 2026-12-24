//! Parity tests for the declarative provider specs, the loopback POST
//! contract, bounded stdin, static stdout, and the real binary CLI.

use std::collections::HashMap;
use std::io::{Cursor, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use poracode_hook::http::{PostOutcome, post_with_retry};
use poracode_hook::spec::HookSpec;
use poracode_hook::{HOOK_PROTOCOL_VERSION, MAX_STDIN_BYTES, read_bounded_json, run};
use serde_json::{Value, json};

const CLAUDE_SPEC: &str =
    include_str!("../../../src/supervisor/agents/claude/plugin/hook-spec.json");
const CODEX_SPEC: &str = include_str!("../../../src/supervisor/agents/codex/plugin/hook-spec.json");
const COMMANDCODE_SPEC: &str =
    include_str!("../../../src/supervisor/agents/commandcode/plugin/hook-spec.json");
const COPILOT_SPEC: &str =
    include_str!("../../../src/supervisor/agents/copilot/plugin/hook-spec.json");
const GEMINI_SPEC: &str =
    include_str!("../../../src/supervisor/agents/gemini/plugin/hook-spec.json");
const GROK_SPEC: &str = include_str!("../../../src/supervisor/agents/grok/plugin/hook-spec.json");
const QODER_SPEC: &str = include_str!("../../../src/supervisor/agents/qoder/plugin/hook-spec.json");
const QWEN_SPEC: &str = include_str!("../../../src/supervisor/agents/qwen/plugin/hook-spec.json");

#[test]
fn all_provider_specs_parse() -> Result<(), Box<dyn std::error::Error>> {
    for (kind, raw) in [
        ("claude", CLAUDE_SPEC),
        ("codex", CODEX_SPEC),
        ("commandcode", COMMANDCODE_SPEC),
        ("copilot", COPILOT_SPEC),
        ("gemini", GEMINI_SPEC),
        ("grok", GROK_SPEC),
        ("qoder", QODER_SPEC),
        ("qwen", QWEN_SPEC),
    ] {
        let parsed = HookSpec::from_json(raw)?;
        assert_eq!(parsed.agent_kind, kind);
        assert!(!parsed.plugin_version.is_empty());
        assert!(!parsed.rules.is_empty());
    }
    Ok(())
}

#[test]
fn claude_rules_match_forwarder() -> Result<(), Box<dyn std::error::Error>> {
    let spec = HookSpec::from_json(CLAUDE_SPEC)?;
    assert_eq!(
        spec.intent_for("SessionStart", None, false),
        Some("session.started")
    );
    assert_eq!(
        spec.intent_for(
            "PostToolUseFailure",
            Some(&json!({"is_interrupt": false})),
            false
        ),
        Some("session.turn_started")
    );
    assert_eq!(
        spec.intent_for(
            "PostToolUseFailure",
            Some(&json!({"is_interrupt": true})),
            false
        ),
        Some("session.turn_finished")
    );
    assert_eq!(
        spec.intent_for(
            "Notification",
            Some(&json!({"matcher": "idle_prompt"})),
            false
        ),
        Some("session.needs_reply")
    );
    assert_eq!(
        spec.intent_for(
            "Notification",
            Some(&json!({"matcher": "permission_prompt"})),
            false
        ),
        None
    );
    for action in ["cancel", "decline"] {
        assert_eq!(
            spec.intent_for(
                "ElicitationResult",
                Some(&json!({ "action": action })),
                false
            ),
            Some("session.turn_finished")
        );
    }
    assert_eq!(
        spec.intent_for(
            "ElicitationResult",
            Some(&json!({"action": "accept"})),
            false
        ),
        None
    );
    let payload = json!({"session_id": "s1", "tool_name": "Bash", "message": "hi", "matcher": "m"});
    assert_eq!(spec.session_id_for(Some(&payload)), Some("s1"));
    let extra = spec.build_extra("PostToolUse", Some(&payload));
    assert_eq!(extra.get("agentNativeEvent"), Some(&json!("PostToolUse")));
    assert_eq!(extra.get("tool"), Some(&json!("Bash")));
    assert_eq!(extra.get("message"), Some(&json!("hi")));
    assert_eq!(extra.get("matcher"), Some(&json!("m")));
    assert_eq!(spec.stdout_for("PostToolUse"), None);
    Ok(())
}

#[test]
fn codex_rules_prefer_payload_event_and_debug_gate() -> Result<(), Box<dyn std::error::Error>> {
    let spec = HookSpec::from_json(CODEX_SPEC)?;
    let payload = json!({"hook_event_name": "SessionStart"});
    let event = spec.resolve_event("ignored-argv", Some(&payload));
    assert_eq!(
        spec.intent_for(&event, Some(&payload), false),
        Some("session.started")
    );
    assert_eq!(
        spec.intent_for(
            "PostToolUse",
            Some(&json!({"hook_event_name": "PostToolUse"})),
            false
        ),
        None
    );
    assert_eq!(
        spec.intent_for(
            "PostToolUse",
            Some(&json!({"hook_event_name": "PostToolUse"})),
            true
        ),
        Some("session.turn_started")
    );
    assert_eq!(
        spec.intent_for("Stop", Some(&json!({"hook_event_name": "Stop"})), false),
        Some("session.turn_finished")
    );
    assert_eq!(spec.stdout_for("Stop"), Some("{}"));
    assert_eq!(spec.stdout_for("SessionStart"), None);
    let payload = json!({
        "session_id": "s2",
        "turn_id": "t2",
        "tool_name": "shell",
        "permission_mode": "on-request",
        "tool_input": {"command": "x".repeat(250)},
        "last_assistant_message": "y".repeat(600),
        "stop_hook_active": true,
    });
    let extra = spec.build_extra("PostToolUse", Some(&payload));
    assert_eq!(extra.get("sessionId"), Some(&json!("s2")));
    assert_eq!(extra.get("turnId"), Some(&json!("t2")));
    assert_eq!(
        extra.get("toolCommand"),
        Some(&json!(format!("{}...", "x".repeat(200))))
    );
    assert_eq!(
        extra.get("lastAssistantMessage"),
        Some(&json!(format!("{}...", "y".repeat(500))))
    );
    assert_eq!(extra.get("stopHookActive"), Some(&json!(true)));
    Ok(())
}

#[test]
fn commandcode_rules_match_forwarder() -> Result<(), Box<dyn std::error::Error>> {
    let spec = HookSpec::from_json(COMMANDCODE_SPEC)?;
    assert_eq!(
        spec.intent_for(
            "PreToolUse",
            Some(&json!({"hook_event_name": "PostToolUse"})),
            false
        ),
        Some("session.turn_started")
    );
    assert_eq!(
        spec.intent_for("Stop", Some(&json!({"hook_event_name": "Stop"})), false),
        Some("session.turn_finished")
    );
    let payload = json!({
        "hook_event_name": "PreToolUse",
        "session_id": "s3",
        "tool_name": "Bash",
        "permission_mode": "default",
        "tool_input": {"command": "z".repeat(510)},
    });
    let extra = spec.build_extra("PreToolUse", Some(&payload));
    assert_eq!(extra.get("hookEventName"), Some(&json!("PreToolUse")));
    assert_eq!(extra.get("permissionMode"), Some(&json!("default")));
    assert_eq!(
        extra.get("command"),
        Some(&json!(format!("{}...", "z".repeat(500))))
    );
    assert_eq!(spec.session_id_for(Some(&payload)), Some("s3"));
    assert_eq!(spec.stdout_for("Stop"), None);
    Ok(())
}

#[test]
fn copilot_rules_match_forwarder() -> Result<(), Box<dyn std::error::Error>> {
    let spec = HookSpec::from_json(COPILOT_SPEC)?;
    assert_eq!(
        spec.intent_for("sessionStart", None, false),
        Some("session.started")
    );
    for event in ["userPromptSubmitted", "preToolUse", "postToolUse"] {
        assert_eq!(
            spec.intent_for(event, None, false),
            Some("session.turn_started")
        );
    }
    assert_eq!(
        spec.intent_for("errorOccurred", None, false),
        Some("session.turn_errored")
    );
    assert_eq!(
        spec.intent_for("sessionEnd", None, false),
        Some("session.turn_finished")
    );
    let payload = json!({
        "sessionId": "s4",
        "toolName": "edit",
        "source": "user",
        "reason": "why",
        "resultType": "ok",
        "prompt": "p".repeat(210),
        "timestamp": 1700000000000_i64,
    });
    assert_eq!(spec.session_id_for(Some(&payload)), Some("s4"));
    let extra = spec.build_extra("preToolUse", Some(&payload));
    assert_eq!(extra.get("tool"), Some(&json!("edit")));
    assert_eq!(
        extra.get("promptPreview"),
        Some(&json!(format!("{}...", "p".repeat(200))))
    );
    assert_eq!(extra.get("agentTimestamp"), Some(&json!(1700000000000_i64)));
    Ok(())
}

#[test]
fn gemini_rules_match_forwarder_and_suppress_output() -> Result<(), Box<dyn std::error::Error>> {
    let spec = HookSpec::from_json(GEMINI_SPEC)?;
    assert_eq!(
        spec.intent_for(
            "SessionStart",
            Some(&json!({"hook_event_name": "SessionStart"})),
            false
        ),
        Some("session.started")
    );
    assert_eq!(
        spec.intent_for(
            "BeforeAgent",
            Some(&json!({"hook_event_name": "BeforeAgent"})),
            false
        ),
        Some("session.turn_started")
    );
    assert_eq!(
        spec.intent_for(
            "AfterAgent",
            Some(&json!({"hook_event_name": "AfterAgent"})),
            false
        ),
        Some("session.turn_finished")
    );
    let approval_payloads = [
        json!({"notification_type": "ToolPermission"}),
        json!({"notification_type": "request-permission"}),
        json!({"message": "Waiting for approval"}),
        json!({"message": "Permission required"}),
    ];
    for payload in approval_payloads {
        let mut payload = payload;
        payload["hook_event_name"] = json!("Notification");
        assert_eq!(
            spec.intent_for("Notification", Some(&payload), false),
            Some("session.needs_approval")
        );
    }
    assert_eq!(
        spec.intent_for(
            "Notification",
            Some(&json!({"hook_event_name": "Notification"})),
            false
        ),
        None
    );
    let payload = json!({
        "hook_event_name": "BeforeAgent",
        "session_id": "s5",
        "tool_name": "read",
        "details": {"a": 1},
        "stop_hook_active": false,
        "notification_type": "ToolPermission",
        "message": "permission",
    });
    let extra = spec.build_extra("BeforeAgent", Some(&payload));
    assert_eq!(extra.get("details"), Some(&json!({"a": 1})));
    assert_eq!(extra.get("stopHookActive"), Some(&json!(false)));
    assert_eq!(
        spec.stdout_for("BeforeAgent"),
        Some("{\"suppressOutput\":true}\n")
    );
    Ok(())
}

#[test]
fn grok_rules_lowercase_events_and_notifications() -> Result<(), Box<dyn std::error::Error>> {
    let spec = HookSpec::from_json(GROK_SPEC)?;
    assert_eq!(
        spec.intent_for(
            "sessionstart",
            Some(&json!({"hookEventName": "SessionStart"})),
            false
        ),
        Some("session.started")
    );
    assert_eq!(
        spec.intent_for("session_start", None, false),
        Some("session.started")
    );
    assert_eq!(
        spec.intent_for("user_prompt_submit", None, false),
        Some("session.turn_started")
    );
    assert_eq!(
        spec.intent_for(
            "notification",
            Some(&json!({"notificationType": "permission_request"})),
            false
        ),
        Some("session.needs_approval")
    );
    assert_eq!(
        spec.intent_for(
            "notification",
            Some(&json!({"message": "Approval needed"})),
            false
        ),
        Some("session.needs_approval")
    );
    assert_eq!(
        spec.intent_for("notification", Some(&json!({"message": "done"})), false),
        None
    );
    let payload = json!({"sessionId": "s6", "toolName": "bash", "timestamp": "2026-01-01"});
    assert_eq!(spec.session_id_for(Some(&payload)), Some("s6"));
    let extra = spec.build_extra("Stop", Some(&payload));
    assert_eq!(extra.get("tool"), Some(&json!("bash")));
    assert_eq!(extra.get("agentTimestamp"), Some(&json!("2026-01-01")));
    Ok(())
}

#[test]
fn qwen_preview_lifecycle_tracks_the_same_session() -> Result<(), Box<dyn std::error::Error>> {
    let spec = HookSpec::from_json(QWEN_SPEC)?;
    for (event, intent) in [
        ("SessionStart", "session.started"),
        ("UserPromptSubmit", "session.turn_started"),
        ("PermissionRequest", "session.needs_approval"),
        ("Stop", "session.turn_finished"),
        ("StopFailure", "session.turn_errored"),
    ] {
        let payload = json!({"session_id":"preview-session","hook_event_name":event});
        assert_eq!(spec.session_id_for(Some(&payload)), Some("preview-session"));
        assert_eq!(spec.intent_for(event, Some(&payload), false), Some(intent));
    }
    Ok(())
}

#[test]
fn qoder_rules_match_forwarder() -> Result<(), Box<dyn std::error::Error>> {
    let spec = HookSpec::from_json(QODER_SPEC)?;
    assert_eq!(
        spec.intent_for("PostToolUseFailure", None, false),
        Some("session.turn_started")
    );
    assert_eq!(
        spec.intent_for(
            "ElicitationResult",
            Some(&json!({"action": "decline"})),
            false
        ),
        Some("session.turn_finished")
    );
    assert_eq!(
        spec.intent_for(
            "Notification",
            Some(&json!({"notification_type": "idle_prompt"})),
            false
        ),
        Some("session.needs_reply")
    );
    assert_eq!(
        spec.intent_for(
            "Notification",
            Some(&json!({"notification_type": "permission"})),
            false
        ),
        None
    );
    assert_eq!(
        spec.intent_for("StopFailure", None, false),
        Some("session.turn_errored")
    );
    let payload = json!({"session_id": "s7", "tool_name": "grep", "message": "m"});
    assert_eq!(spec.session_id_for(Some(&payload)), Some("s7"));
    let extra = spec.build_extra("PostToolUse", Some(&payload));
    assert_eq!(extra.get("tool"), Some(&json!("grep")));
    Ok(())
}

#[test]
fn bounded_stdin_treats_truncation_invalid_and_empty_as_undefined() {
    assert_eq!(read_bounded_json(&mut Cursor::new(b""), 16), None);
    assert_eq!(read_bounded_json(&mut Cursor::new(b"   \n"), 16), None);
    assert_eq!(read_bounded_json(&mut Cursor::new(b"not json"), 16), None);
    assert_eq!(
        read_bounded_json(&mut Cursor::new(br#"{"ok":true}"#), 16),
        Some(json!({"ok": true}))
    );
    assert_eq!(
        read_bounded_json(&mut Cursor::new(br#"{"ok":true}"#), 8),
        None
    );
    let oversized = vec![b'x'; (MAX_STDIN_BYTES + 1) as usize];
    let mut cursor = Cursor::new(oversized);
    assert_eq!(read_bounded_json(&mut cursor, MAX_STDIN_BYTES), None);
    // The oversized tail is drained, not left for the parent to fail on.
    assert_eq!(cursor.position(), MAX_STDIN_BYTES + 1);
}

#[derive(Debug)]
struct Recorded {
    authorization: Option<String>,
    content_type: Option<String>,
    body: String,
}

struct TestServer {
    url: String,
    handle: JoinHandle<std::io::Result<Vec<Recorded>>>,
}

impl TestServer {
    fn start(responses: Vec<u16>, delay: Duration) -> std::io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let address = listener.local_addr()?;
        let handle = thread::spawn(move || {
            let mut requests = Vec::new();
            for status in responses {
                let (mut stream, _) = listener.accept()?;
                requests.push(read_request(&mut stream)?);
                if !delay.is_zero() {
                    thread::sleep(delay);
                }
                let response = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                // The timeout test deliberately closes the client first.
                let _ = stream.write_all(response.as_bytes());
            }
            Ok(requests)
        });
        Ok(Self {
            url: format!("http://{address}/hook"),
            handle,
        })
    }

    fn finish(self) -> std::io::Result<Vec<Recorded>> {
        self.handle
            .join()
            .unwrap_or_else(|error| std::panic::resume_unwind(error))
    }
}

fn read_request(reader: &mut TcpStream) -> std::io::Result<Recorded> {
    let mut raw = Vec::new();
    let mut chunk = [0_u8; 4096];
    let mut header_end = None;
    while header_end.is_none() {
        let read = reader.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        raw.extend_from_slice(&chunk[..read]);
        header_end = raw.windows(4).position(|window| window == b"\r\n\r\n");
    }
    let header_end = header_end.ok_or(std::io::ErrorKind::UnexpectedEof)? + 4;
    let headers = String::from_utf8_lossy(&raw[..header_end]).to_string();
    let content_length = headers
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(0);
    while raw.len() < header_end + content_length {
        let read = reader.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        raw.extend_from_slice(&chunk[..read]);
    }
    let authorization = headers.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("authorization")
            .then(|| value.trim().to_string())
    });
    let content_type = headers.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("content-type")
            .then(|| value.trim().to_string())
    });
    Ok(Recorded {
        authorization,
        content_type,
        body: String::from_utf8_lossy(&raw[header_end..]).to_string(),
    })
}

fn post(url: &str, attempts: usize, timeout: Duration) -> PostOutcome {
    post_with_retry(
        url,
        "secret",
        "{\"a\":1}",
        attempts,
        Duration::from_millis(10),
        timeout,
    )
}

#[test]
fn http_success_statuses_include_2xx_and_426() -> Result<(), Box<dyn std::error::Error>> {
    for status in [200_u16, 202, 204, 426] {
        let server = TestServer::start(vec![status], Duration::ZERO)?;
        let outcome = post(&server.url, 2, Duration::from_secs(1));
        assert!(outcome.ok, "status {status} should be success: {outcome:?}");
        let requests = server.finish()?;
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].authorization.as_deref(), Some("Bearer secret"));
        assert_eq!(
            requests[0].content_type.as_deref(),
            Some("application/json")
        );
        assert_eq!(requests[0].body, "{\"a\":1}");
    }
    Ok(())
}

#[test]
fn http_rejects_unterminated_or_invalid_success_lines() -> Result<(), Box<dyn std::error::Error>> {
    for line in [
        "HTTP/1.1 204".to_owned(),
        "invalid 204 OK\r\n".to_owned(),
        format!("HTTP/1.1 204 {}\r\n", "x".repeat(8192)),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let url = format!("http://{}/hook", listener.local_addr()?);
        let worker = thread::spawn(move || -> std::io::Result<()> {
            let (mut stream, _) = listener.accept()?;
            read_request(&mut stream)?;
            stream.write_all(line.as_bytes())
        });
        let result = post(&url, 1, Duration::from_secs(2));
        worker.join().map_err(|_| "test server panicked")??;
        assert!(!result.ok);
    }
    Ok(())
}

#[test]
fn http_rejects_line_breaks_before_opening_a_connection() {
    for (url, secret) in [
        ("http://127.0.0.1:1/path\r\n", "test"),
        ("http://127.0.0.1:1/path", "test\nextra"),
    ] {
        let result = post_with_retry(url, secret, "{}", 1, Duration::ZERO, Duration::from_secs(1));
        assert_eq!(result.error.as_deref(), Some("invalid hook request"));
    }
}

#[test]
fn http_retries_after_failure_then_succeeds() -> Result<(), Box<dyn std::error::Error>> {
    let server = TestServer::start(vec![500, 204], Duration::ZERO)?;
    let outcome = post(&server.url, 2, Duration::from_secs(1));
    assert!(outcome.ok);
    let requests = server.finish()?;
    assert_eq!(requests.len(), 2);
    Ok(())
}

#[test]
fn http_gives_up_after_two_attempts() -> Result<(), Box<dyn std::error::Error>> {
    let server = TestServer::start(vec![500, 503], Duration::ZERO)?;
    let outcome = post(&server.url, 2, Duration::from_secs(1));
    assert!(!outcome.ok);
    assert_eq!(outcome.status, Some(503));
    let requests = server.finish()?;
    assert_eq!(requests.len(), 2);
    Ok(())
}

#[test]
fn http_times_out_a_silent_server() -> Result<(), Box<dyn std::error::Error>> {
    let server = TestServer::start(vec![204], Duration::from_millis(400))?;
    let outcome = post(&server.url, 1, Duration::from_millis(100));
    assert!(!outcome.ok);
    let requests = server.finish()?;
    assert_eq!(requests.len(), 1);
    Ok(())
}

#[test]
fn http_rejects_https_and_invalid_urls() {
    let https = post_with_retry(
        "https://127.0.0.1:1/hook",
        "secret",
        "{}",
        1,
        Duration::ZERO,
        Duration::from_millis(10),
    );
    assert!(!https.ok);
    let invalid = post_with_retry(
        "not a url",
        "secret",
        "{}",
        1,
        Duration::ZERO,
        Duration::from_millis(10),
    );
    assert!(!invalid.ok);
}

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let path = std::env::temp_dir().join(format!(
            "poracode-hook-test-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).ok();
        Self { path }
    }

    fn write(&self, name: &str, content: &str) -> PathBuf {
        let path = self.path.join(name);
        std::fs::write(&path, content).ok();
        path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.path).ok();
    }
}

struct ForwardResult {
    envelope: Value,
    stdout: String,
}

fn forward(
    spec_raw: &str,
    event: &str,
    payload: &str,
    env: &HashMap<String, String>,
) -> ForwardResult {
    let temp = TempDir::new("forward");
    let config = temp.write("hook-spec.json", spec_raw);
    let args = vec![
        event.to_string(),
        "--config".to_string(),
        config.to_string_lossy().to_string(),
    ];
    let mut stdin = Cursor::new(payload.as_bytes());
    let mut stdout = Vec::new();
    let code = run(&args, &mut stdin, &mut stdout, env);
    assert_eq!(code, 0);
    assert_eq!(stdin.position() as usize, payload.len());
    let envelope = if stdout.is_empty() {
        Value::Null
    } else {
        match serde_json::from_slice(&stdout) {
            Ok(value) => value,
            Err(_) => Value::String(String::from_utf8_lossy(&stdout).to_string()),
        }
    };
    ForwardResult {
        envelope,
        stdout: String::from_utf8_lossy(&stdout).to_string(),
    }
}

#[test]
fn run_posts_envelope_with_auth_and_static_stdout() -> Result<(), Box<dyn std::error::Error>> {
    let server = TestServer::start(vec![204], Duration::ZERO)?;
    let mut env = HashMap::new();
    env.insert("PORACODE_HOOK_URL".into(), server.url.clone());
    env.insert("PORACODE_HOOK_SECRET".into(), "secret".into());
    env.insert("PORACODE_THREAD_ID".into(), "thread-1".into());
    env.insert("PORACODE_AGENT_KIND".into(), "claude".into());
    env.insert("PORACODE_HOOK_PROTOCOL_VERSION".into(), "1".into());
    let payload = json!({
        "session_id": "s1",
        "tool_name": "Bash",
        "message": "hello",
        "matcher": "x",
    });
    let result = forward(CLAUDE_SPEC, "PostToolUse", &payload.to_string(), &env);
    assert!(result.stdout.is_empty());
    let requests = server.finish()?;
    assert_eq!(requests.len(), 1);
    let envelope: Value = serde_json::from_str(&requests[0].body)?;
    assert_eq!(envelope["protocolVersion"], json!(HOOK_PROTOCOL_VERSION));
    assert_eq!(envelope["agentKind"], json!("claude"));
    assert_eq!(envelope["pluginVersion"], json!("1.1.5"));
    assert_eq!(envelope["intent"], json!("session.turn_started"));
    assert_eq!(envelope["threadId"], json!("thread-1"));
    assert_eq!(envelope["sessionId"], json!("s1"));
    assert_eq!(envelope["extra"]["agentNativeEvent"], json!("PostToolUse"));
    assert_eq!(envelope["extra"]["tool"], json!("Bash"));
    assert_eq!(envelope["extra"]["message"], json!("hello"));
    assert!(
        envelope["ts"]
            .as_u64()
            .is_some_and(|ts| ts > 1_600_000_000_000)
    );
    assert!(result.envelope.is_null());
    Ok(())
}

#[test]
fn run_emits_static_stdout_even_when_post_fails() {
    // A closed port fails fast; codex Stop must still write `{}`.
    let mut env = HashMap::new();
    env.insert("PORACODE_HOOK_URL".into(), "http://127.0.0.1:1/hook".into());
    env.insert("PORACODE_HOOK_SECRET".into(), "secret".into());
    let result = forward(CODEX_SPEC, "Stop", "{}", &env);
    assert_eq!(result.stdout, "{}");
    assert_eq!(result.envelope, json!({}));
    let gemini = forward(GEMINI_SPEC, "SessionStart", "{}", &env);
    assert_eq!(gemini.stdout, "{\"suppressOutput\":true}\n");
}

#[test]
fn run_skips_post_without_url_or_secret_but_keeps_stdout() -> Result<(), Box<dyn std::error::Error>>
{
    let mut missing_url = HashMap::new();
    missing_url.insert("PORACODE_HOOK_SECRET".into(), "secret".into());
    let result = forward(CODEX_SPEC, "Stop", "{}", &missing_url);
    assert_eq!(result.stdout, "{}");

    let server = TestServer::start(vec![], Duration::ZERO)?;
    let mut missing_secret = HashMap::new();
    missing_secret.insert("PORACODE_HOOK_URL".into(), server.url.clone());
    let result = forward(CODEX_SPEC, "Stop", "{}", &missing_secret);
    assert_eq!(result.stdout, "{}");
    assert!(server.finish()?.is_empty());
    Ok(())
}

#[test]
fn run_accepts_nonce_fallback_and_clamps_protocol() -> Result<(), Box<dyn std::error::Error>> {
    let server = TestServer::start(vec![204], Duration::ZERO)?;
    let mut env = HashMap::new();
    env.insert("PORACODE_HOOK_URL".into(), server.url.clone());
    env.insert("PORACODE_HOOK_NONCE".into(), "nonce".into());
    env.insert("PORACODE_HOOK_PROTOCOL_VERSION".into(), "999".into());
    let result = forward(CLAUDE_SPEC, "SessionStart", "{}", &env);
    assert!(result.stdout.is_empty());
    let requests = server.finish()?;
    assert_eq!(requests[0].authorization.as_deref(), Some("Bearer nonce"));
    let envelope: Value = serde_json::from_str(&requests[0].body)?;
    assert_eq!(envelope["protocolVersion"], json!(1));
    Ok(())
}

#[test]
fn run_without_event_or_spec_is_a_silent_noop() {
    let mut stdin = Cursor::new(b"{}");
    let mut stdout = Vec::new();
    let env = HashMap::new();
    assert_eq!(run(&[], &mut stdin, &mut stdout, &env), 0);
    assert!(stdout.is_empty());

    let args = vec![
        "Stop".to_string(),
        "--config".to_string(),
        "/nope/missing.json".to_string(),
    ];
    let mut stdin = Cursor::new(b"{}");
    assert_eq!(run(&args, &mut stdin, &mut stdout, &env), 0);
}

#[test]
fn run_ignores_truncated_stdin() {
    let mut env = HashMap::new();
    env.insert("PORACODE_HOOK_URL".into(), "http://127.0.0.1:1/hook".into());
    env.insert("PORACODE_HOOK_SECRET".into(), "secret".into());
    let temp = TempDir::new("truncated");
    let config = temp.write("hook-spec.json", CLAUDE_SPEC);
    let args = vec![
        "SessionStart".to_string(),
        "--config".to_string(),
        config.to_string_lossy().to_string(),
    ];
    let oversized = vec![b'x'; (MAX_STDIN_BYTES + 1) as usize];
    let mut stdin = Cursor::new(oversized);
    let mut stdout = Vec::new();
    assert_eq!(run(&args, &mut stdin, &mut stdout, &env), 0);
    assert!(stdout.is_empty());
}

fn binary() -> &'static str {
    env!("CARGO_BIN_EXE_poracode-hook")
}

#[test]
fn binary_hello_matches_prepare_contract() -> Result<(), Box<dyn std::error::Error>> {
    let output = Command::new(binary()).arg("--hello").output()?;
    assert!(output.status.success());
    let hello: Value = serde_json::from_slice(&output.stdout)?;
    assert_eq!(hello["helper"], json!("poracode-hook"));
    assert_eq!(hello["protocolVersion"], json!(HOOK_PROTOCOL_VERSION));
    assert!(
        ["darwin", "win32", "linux"].contains(&hello["platform"].as_str().unwrap_or("")),
        "platform: {hello:?}"
    );
    assert!(
        ["x64", "arm64"].contains(&hello["arch"].as_str().unwrap_or("")),
        "arch: {hello:?}"
    );
    assert!(
        hello["helperVersion"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    );
    Ok(())
}

fn run_binary(
    config: &Path,
    event: &str,
    payload: &str,
    url: &str,
) -> std::io::Result<(std::process::Output, String)> {
    let mut child = Command::new(binary())
        .arg(event)
        .arg("--config")
        .arg(config)
        .env("PORACODE_HOOK_URL", url)
        .env("PORACODE_HOOK_SECRET", "secret")
        .env("PORACODE_THREAD_ID", "t")
        .env("PORACODE_AGENT_KIND", "codex")
        .env_remove("PORACODE_HOOK_NONCE")
        .env_remove("PORACODE_HOOK_DEBUG")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(payload.as_bytes());
    }
    let output = child.wait_with_output()?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    Ok((output, stdout))
}

#[test]
fn binary_end_to_end_posts_and_writes_static_stdout() -> Result<(), Box<dyn std::error::Error>> {
    let server = TestServer::start(vec![202], Duration::ZERO)?;
    let temp = TempDir::new("binary");
    let config = temp.write("hook-spec.json", CODEX_SPEC);
    let payload = json!({
        "hook_event_name": "Stop",
        "session_id": "s9",
        "last_assistant_message": "done",
    });
    let (output, stdout) = run_binary(&config, "Stop", &payload.to_string(), &server.url)?;
    assert!(output.status.success());
    assert_eq!(stdout, "{}");
    let requests = server.finish()?;
    assert_eq!(requests.len(), 1);
    let envelope: Value = serde_json::from_str(&requests[0].body)?;
    assert_eq!(envelope["intent"], json!("session.turn_finished"));
    assert_eq!(envelope["agentKind"], json!("codex"));
    assert_eq!(envelope["sessionId"], json!("s9"));
    Ok(())
}

#[test]
fn binary_retries_and_survives_failures() -> Result<(), Box<dyn std::error::Error>> {
    let server = TestServer::start(vec![500, 500], Duration::ZERO)?;
    let temp = TempDir::new("binary-retry");
    let config = temp.write("hook-spec.json", CLAUDE_SPEC);
    let (output, stdout) = run_binary(&config, "Stop", "{}", &server.url)?;
    assert!(output.status.success());
    assert!(stdout.is_empty());
    assert_eq!(server.finish()?.len(), 2);
    Ok(())
}
