//! Process-level ACP client integration against `src/bin/fake_acp_agent.rs`.

#![allow(clippy::expect_used, clippy::panic)]

use std::fs;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use poracode_supervisor::acp_client::{
    AcpClient, AcpClientHandler, AcpProcess, ClientInfo, ContentBlock, McpServer, RpcError,
    SessionUpdateKind,
};
use serde_json::{Value, json};

/// Distinguishes logs created within the same nanosecond by parallel tests.
static NEXT_ID: AtomicU64 = AtomicU64::new(0);

struct TempLog(PathBuf);

impl TempLog {
    fn new() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let id = NEXT_ID.fetch_add(1, Ordering::SeqCst);
        Self(std::env::temp_dir().join(format!(
            "poracode-fake-acp-{}-{nanos}-{id}.log",
            std::process::id()
        )))
    }

    fn path(&self) -> &PathBuf {
        &self.0
    }

    fn read(&self) -> Vec<Value> {
        fs::read_to_string(self.path())
            .expect("read fake-agent log")
            .lines()
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_str(line).expect("logged JSON"))
            .collect()
    }
}

impl Drop for TempLog {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

#[derive(Default)]
struct ClientRequestHandler {
    permission_params: Vec<Value>,
    read_params: Vec<Value>,
}

impl AcpClientHandler for ClientRequestHandler {
    fn request_permission(&mut self, params: Value) -> Result<Value, RpcError> {
        self.permission_params.push(params);
        Ok(json!({
            "outcome": { "outcome": "selected", "optionId": "allow-once" }
        }))
    }

    fn fs_read_text_file(&mut self, params: Value) -> Result<Value, RpcError> {
        self.read_params.push(params);
        Ok(json!({ "content": "handler file contents" }))
    }
}

#[test]
fn acp_client_handshake_streaming_and_cancel_over_child_stdio() {
    let log = TempLog::new();
    let mut command = Command::new(env!("CARGO_BIN_EXE_fake_acp_agent"));
    command.arg("--log").arg(log.path());
    let mut process = AcpProcess::spawn(command).expect("spawn fake agent");
    assert!(process.id() > 0);

    let session_id = {
        let client = process.client_mut();

        let initialized = client
            .initialize(&ClientInfo::new("poracode-supervisor-test", "0.1.0"))
            .expect("initialize");
        assert_eq!(initialized.protocol_version, 1);
        assert!(initialized.agent_capabilities.load_session);
        assert!(
            initialized
                .agent_capabilities
                .session_capabilities
                .supports_resume()
        );
        assert!(
            initialized
                .agent_capabilities
                .session_capabilities
                .supports_close()
        );
        assert!(initialized.agent_capabilities.prompt_capabilities.image);
        assert!(!initialized.agent_capabilities.prompt_capabilities.audio);
        assert!(initialized.agent_capabilities.mcp_capabilities.http);
        assert_eq!(
            initialized
                .agent_info
                .as_ref()
                .map(|info| info.name.as_str()),
            Some("fake-acp-agent")
        );

        let session_id = client
            .session_new(
                "/work/project",
                &[McpServer::stdio("poracode", "poracode-mcp", Vec::new())],
            )
            .expect("session/new");
        assert_eq!(session_id, "fake-session");

        let mut updates = Vec::new();
        let response = client
            .session_prompt(&session_id, &[ContentBlock::text("hello")], &mut |update| {
                updates.push(update.clone())
            })
            .expect("session/prompt");
        assert_eq!(response.stop_reason, "end_turn");
        assert_eq!(updates.len(), 4);
        assert!(updates.iter().all(|update| update.session_id == session_id));
        assert_eq!(
            updates[0].kind,
            SessionUpdateKind::AgentMessageChunk(ContentBlock::Text {
                text: "Hello from the fake agent".to_owned()
            })
        );
        assert_eq!(
            updates[1].kind,
            SessionUpdateKind::AgentThoughtChunk(ContentBlock::Text {
                text: "Considering the prompt".to_owned()
            })
        );
        assert_eq!(
            updates[2].kind,
            SessionUpdateKind::ToolCall {
                tool_call_id: "tool-1".to_owned()
            }
        );
        assert_eq!(
            updates[3].kind,
            SessionUpdateKind::ToolCallUpdate {
                tool_call_id: "tool-1".to_owned()
            }
        );

        client.session_cancel(&session_id).expect("session/cancel");

        // A follow-up request forces the agent to consume the cancel
        // notification before this test stops the process, so the log is
        // complete without a sleep.
        let follow_up = client
            .session_new("/work/project", &[])
            .expect("follow-up session/new");
        assert_eq!(follow_up, "fake-session");

        session_id
    };
    assert_eq!(session_id, "fake-session");

    process.kill().expect("kill fake agent");
    drop(process);

    let events = log.read();
    let methods: Vec<&str> = events
        .iter()
        .filter_map(|event| event.get("method").and_then(Value::as_str))
        .collect();
    assert_eq!(
        methods,
        [
            "initialize",
            "session/new",
            "session/prompt",
            "session/cancel",
            "session/new"
        ]
    );

    let initialize = events
        .iter()
        .find(|event| event["method"] == "initialize")
        .expect("initialize in log");
    assert_eq!(initialize["params"]["protocolVersion"], 1);
    assert_eq!(
        initialize["params"]["clientInfo"]["name"],
        "poracode-supervisor-test"
    );

    let first_session = events
        .iter()
        .find(|event| event["method"] == "session/new")
        .expect("session/new in log");
    assert_eq!(first_session["params"]["cwd"], "/work/project");
    assert_eq!(first_session["params"]["mcpServers"][0]["env"], json!([]));
    assert_eq!(
        first_session["params"]["mcpServers"][0]["command"],
        "poracode-mcp"
    );

    let prompt = events
        .iter()
        .find(|event| event["method"] == "session/prompt")
        .expect("session/prompt in log");
    assert_eq!(prompt["params"]["sessionId"], "fake-session");
    assert_eq!(prompt["params"]["prompt"][0]["type"], "text");
    assert_eq!(prompt["params"]["prompt"][0]["text"], "hello");

    let cancel = events
        .iter()
        .find(|event| event["method"] == "session/cancel")
        .expect("session/cancel in log");
    assert!(cancel.get("id").is_none());
    assert_eq!(cancel["params"]["sessionId"], "fake-session");
}

#[test]
fn acp_client_dispatches_mid_turn_agent_requests_to_the_handler() {
    let log = TempLog::new();
    let mut command = Command::new(env!("CARGO_BIN_EXE_fake_acp_agent"));
    command.arg("--log").arg(log.path());
    let mut process = AcpProcess::spawn(command).expect("spawn fake agent");
    let mut handler = ClientRequestHandler::default();

    let updates = {
        let client = process.client_mut();

        client
            .initialize(&ClientInfo::new("poracode-supervisor-test", "0.1.0"))
            .expect("initialize");
        let session_id = client
            .session_new("/work/project", &[])
            .expect("session/new");

        let mut updates = Vec::new();
        let response = client
            .session_prompt_with_handler(
                &session_id,
                &[ContentBlock::text(
                    "[client-requests] read the workspace notes",
                )],
                &mut |update| updates.push(update.clone()),
                &mut handler,
            )
            .expect("session/prompt with handler");
        assert_eq!(response.stop_reason, "end_turn");
        updates
    };

    process.kill().expect("kill fake agent");
    drop(process);

    assert_eq!(handler.permission_params.len(), 1);
    assert_eq!(handler.permission_params[0]["sessionId"], "fake-session");
    assert_eq!(
        handler.permission_params[0]["toolCall"]["toolCallId"],
        "tool-1"
    );
    assert_eq!(
        handler.permission_params[0]["options"][0]["optionId"],
        "allow-once"
    );
    assert_eq!(handler.read_params.len(), 1);
    assert_eq!(handler.read_params[0]["sessionId"], "fake-session");
    assert_eq!(handler.read_params[0]["path"], "/work/project/notes.txt");

    assert_eq!(updates.len(), 5);
    assert_eq!(
        updates[0].kind,
        SessionUpdateKind::AgentMessageChunk(ContentBlock::Text {
            text: "Hello from the fake agent".to_owned()
        })
    );
    assert_eq!(
        updates[4].kind,
        SessionUpdateKind::AgentMessageChunk(ContentBlock::Text {
            text: "Read file: handler file contents".to_owned()
        })
    );

    let events = log.read();
    let permission_response = events
        .iter()
        .find(|event| event["id"] == 1001)
        .expect("permission response in log");
    assert_eq!(
        permission_response["result"]["outcome"]["optionId"],
        "allow-once"
    );
    let read_response = events
        .iter()
        .find(|event| event["id"] == 1002)
        .expect("fs/read_text_file response in log");
    assert_eq!(read_response["result"]["content"], "handler file contents");
}

struct SharedWriter<W>(Arc<Mutex<W>>);

impl<W: Write> Write for SharedWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0
            .lock()
            .map_err(|_| io::Error::other("writer lock poisoned"))?
            .write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0
            .lock()
            .map_err(|_| io::Error::other("writer lock poisoned"))?
            .flush()
    }
}

#[test]
fn acp_client_session_load_resume_close_and_active_cancel_over_child_stdio() {
    let log = TempLog::new();
    let mut child = Command::new(env!("CARGO_BIN_EXE_fake_acp_agent"))
        .arg("--log")
        .arg(log.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn fake agent");
    let stdin = Arc::new(Mutex::new(child.stdin.take().expect("child stdin")));
    let stdout = child.stdout.take().expect("child stdout");
    let mut client = AcpClient::new(stdout, SharedWriter(Arc::clone(&stdin)));

    let initialized = client
        .initialize(&ClientInfo::new("poracode-supervisor-test", "0.1.0"))
        .expect("initialize");
    assert!(initialized.agent_capabilities.load_session);
    assert!(
        initialized
            .agent_capabilities
            .session_capabilities
            .supports_resume()
    );
    assert!(
        initialized
            .agent_capabilities
            .session_capabilities
            .supports_close()
    );

    let mut replayed = Vec::new();
    let loaded = client
        .session_load("fake-session", "/work/project", &[], &mut |update| {
            replayed.push(update.clone())
        })
        .expect("session/load");
    assert_eq!(loaded.session_id, "fake-session");
    assert_eq!(replayed.len(), 1);
    assert_eq!(
        replayed[0].kind,
        SessionUpdateKind::AgentMessageChunk(ContentBlock::Text {
            text: "Replayed history".to_owned()
        })
    );

    let resumed = client
        .session_resume("fake-session", "/work/project", &[], &mut |_| {})
        .expect("session/resume");
    assert_eq!(resumed.session_id, "fake-session");

    let cancel_writer = Arc::clone(&stdin);
    let mut cancelled_updates = Vec::new();
    let cancelled = client
        .session_prompt(
            &resumed.session_id,
            &[ContentBlock::text("[hang-until-cancel]")],
            &mut |update| {
                cancelled_updates.push(update.clone());
                if matches!(
                    &update.kind,
                    SessionUpdateKind::AgentMessageChunk(ContentBlock::Text { text })
                        if text == "Started cancellable turn"
                ) {
                    let mut writer = cancel_writer.lock().expect("cancel writer lock");
                    writeln!(
                        writer,
                        "{{\"jsonrpc\":\"2.0\",\"method\":\"session/cancel\",\"params\":{{\"sessionId\":\"fake-session\"}}}}"
                    )
                    .expect("write session/cancel");
                    writer.flush().expect("flush session/cancel");
                }
            },
        )
        .expect("cancelled session/prompt");
    assert_eq!(cancelled.stop_reason, "cancelled");
    assert_eq!(cancelled_updates.len(), 1);

    client
        .session_close(&resumed.session_id)
        .expect("session/close");

    drop(client);
    drop(cancel_writer);
    drop(stdin);
    let status = child.wait().expect("wait fake agent");
    assert!(status.success());

    let events = log.read();
    let methods: Vec<&str> = events
        .iter()
        .filter_map(|event| event.get("method").and_then(Value::as_str))
        .collect();
    assert_eq!(
        methods,
        [
            "initialize",
            "session/load",
            "session/resume",
            "session/prompt",
            "session/cancel",
            "session/close"
        ]
    );
}
