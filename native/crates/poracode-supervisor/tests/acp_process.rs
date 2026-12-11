//! Process-level ACP client integration against `src/bin/fake_acp_agent.rs`.

#![allow(clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use poracode_supervisor::acp_client::{
    AcpProcess, ClientInfo, ContentBlock, McpServer, SessionUpdateKind,
};
use serde_json::Value;

struct TempLog(PathBuf);

impl TempLog {
    fn new() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        Self(std::env::temp_dir().join(format!(
            "poracode-fake-acp-{}-{nanos}.log",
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
    assert_eq!(first_session["params"]["mcpServers"][0]["type"], "stdio");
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
