//! Minimal ACP agent used by `tests/acp_process.rs` to exercise
//! [`poracode_supervisor::acp_client::AcpProcess`] over real child stdio.
//!
//! This is a test double, not a provider runtime. It answers the four calls
//! the client implements and streams one update of each required kind before
//! completing the prompt turn. When the prompt contains
//! [`CLIENT_REQUEST_MARKER`] it also sends a `session/request_permission` and
//! an `fs/read_text_file` request mid-turn, folds the client's answers into
//! the streamed updates, and only then completes the turn. Every inbound line
//! is logged when `--log <path>` is passed so the test can assert what the
//! client sent.

use std::fs::File;
use std::io::{self, BufRead, Write};
use std::process::ExitCode;

use serde_json::{Value, json};

/// Prompt text that makes the fake agent request client-side capabilities.
const CLIENT_REQUEST_MARKER: &str = "[client-requests]";
/// Prompt text that holds the turn open until `session/cancel` arrives.
const HANG_UNTIL_CANCEL_MARKER: &str = "[hang-until-cancel]";

/// JSON-RPC ids the fake agent uses for its own mid-turn requests.
const PERMISSION_REQUEST_ID: u64 = 1001;
const READ_FILE_REQUEST_ID: u64 = 1002;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("fake-acp-agent: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut log = parse_log_argument();
    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let stdout = io::stdout();
    let mut writer = stdout.lock();

    while let Some(trimmed) = read_non_empty_line(&mut reader)? {
        if let Some(file) = log.as_mut() {
            writeln!(file, "{trimmed}")?;
            file.flush()?;
        }
        let message: Value = match serde_json::from_str(&trimmed) {
            Ok(message) => message,
            Err(_) => {
                send_error(&mut writer, Value::Null, -32700, "parse error")?;
                continue;
            }
        };
        handle_message(&message, &mut reader, &mut writer, log.as_mut())?;
    }
    Ok(())
}

fn parse_log_argument() -> Option<File> {
    let mut arguments = std::env::args().skip(1);
    while let Some(argument) = arguments.next() {
        if argument == "--log" {
            let path = arguments.next()?;
            return File::create(path).ok();
        }
    }
    None
}

fn read_non_empty_line(reader: &mut impl BufRead) -> io::Result<Option<String>> {
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            return Ok(None);
        }
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            return Ok(Some(trimmed.to_owned()));
        }
    }
}

fn handle_message(
    message: &Value,
    reader: &mut impl BufRead,
    writer: &mut impl Write,
    log: Option<&mut File>,
) -> Result<(), Box<dyn std::error::Error>> {
    let method = message.get("method").and_then(Value::as_str).unwrap_or("");
    let id = message.get("id").cloned();
    match method {
        "initialize" => {
            if let Some(id) = id {
                send_result(writer, id, initialize_result())?;
            }
        }
        "session/new" => {
            if let Some(id) = id {
                send_result(writer, id, json!({ "sessionId": "fake-session" }))?;
            }
        }
        "session/load" => {
            let session_id = message
                .get("params")
                .and_then(|params| params.get("sessionId"))
                .and_then(Value::as_str)
                .unwrap_or("fake-session");
            send_notification(
                writer,
                "session/update",
                json!({
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Replayed history" }
                    }
                }),
            )?;
            if let Some(id) = id {
                send_result(
                    writer,
                    id,
                    json!({
                        "modes": { "currentModeId": "default" },
                        "configOptions": []
                    }),
                )?;
            }
        }
        "session/resume" => {
            let session_id = message
                .get("params")
                .and_then(|params| params.get("sessionId"))
                .and_then(Value::as_str)
                .unwrap_or("fake-session");
            if let Some(id) = id {
                send_result(
                    writer,
                    id,
                    json!({
                        "sessionId": session_id,
                        "modes": { "currentModeId": "default" }
                    }),
                )?;
            }
        }
        "session/close" => {
            if let Some(id) = id {
                send_result(writer, id, json!({}))?;
            }
        }
        "session/prompt" => {
            let session_id = message
                .get("params")
                .and_then(|params| params.get("sessionId"))
                .and_then(Value::as_str)
                .unwrap_or("fake-session");
            if prompt_contains_marker(message, HANG_UNTIL_CANCEL_MARKER) {
                send_notification(
                    writer,
                    "session/update",
                    json!({
                        "sessionId": session_id,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": "Started cancellable turn" }
                        }
                    }),
                )?;
                let cancelled = wait_for_session_cancel(reader, log)?;
                if let Some(id) = id {
                    let stop_reason = if cancelled { "cancelled" } else { "end_turn" };
                    send_result(writer, id, json!({ "stopReason": stop_reason }))?;
                }
                return Ok(());
            }
            for update in fake_updates() {
                send_notification(
                    writer,
                    "session/update",
                    json!({ "sessionId": session_id, "update": update }),
                )?;
            }
            if prompt_requests_client(message) {
                serve_client_requests(reader, writer, log, session_id)?;
            }
            if let Some(id) = id {
                send_result(writer, id, json!({ "stopReason": "end_turn" }))?;
            }
        }
        "session/cancel" => {}
        _ => {
            if let Some(id) = id {
                send_error(writer, id, -32601, "method not found")?;
            }
        }
    }
    Ok(())
}

fn prompt_requests_client(message: &Value) -> bool {
    prompt_contains_marker(message, CLIENT_REQUEST_MARKER)
}

fn prompt_contains_marker(message: &Value, marker: &str) -> bool {
    message
        .get("params")
        .and_then(|params| params.get("prompt"))
        .and_then(Value::as_array)
        .is_some_and(|blocks| {
            blocks.iter().any(|block| {
                block
                    .get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|text| text.contains(marker))
            })
        })
}

fn wait_for_session_cancel(
    reader: &mut impl BufRead,
    mut log: Option<&mut File>,
) -> Result<bool, Box<dyn std::error::Error>> {
    while let Some(trimmed) = read_non_empty_line(reader)? {
        if let Some(file) = log.as_deref_mut() {
            writeln!(file, "{trimmed}")?;
            file.flush()?;
        }
        let message: Value = match serde_json::from_str(&trimmed) {
            Ok(message) => message,
            Err(_) => continue,
        };
        if message.get("method").and_then(Value::as_str) == Some("session/cancel") {
            return Ok(true);
        }
    }
    Ok(false)
}

fn serve_client_requests(
    reader: &mut impl BufRead,
    writer: &mut impl Write,
    mut log: Option<&mut File>,
    session_id: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    send_request(
        writer,
        PERMISSION_REQUEST_ID,
        "session/request_permission",
        json!({
            "sessionId": session_id,
            "toolCall": {
                "toolCallId": "tool-1",
                "title": "Write the workspace notes",
                "kind": "edit",
                "status": "pending"
            },
            "options": [
                { "optionId": "allow-once", "name": "Allow once", "kind": "allow_once" },
                { "optionId": "reject-once", "name": "Reject once", "kind": "reject_once" }
            ]
        }),
    )?;
    let permission = read_response(reader, log.as_deref_mut(), PERMISSION_REQUEST_ID)?;
    let approved = permission
        .get("result")
        .and_then(|result| result.get("outcome"))
        .and_then(|outcome| outcome.get("optionId"))
        .and_then(Value::as_str)
        == Some("allow-once");
    if !approved {
        send_notification(
            writer,
            "session/update",
            json!({
                "sessionId": session_id,
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "Permission was not granted" }
                }
            }),
        )?;
        return Ok(());
    }

    send_request(
        writer,
        READ_FILE_REQUEST_ID,
        "fs/read_text_file",
        json!({ "sessionId": session_id, "path": "/work/project/notes.txt" }),
    )?;
    let file = read_response(reader, log, READ_FILE_REQUEST_ID)?;
    let content = file
        .get("result")
        .and_then(|result| result.get("content"))
        .and_then(Value::as_str)
        .ok_or("fs/read_text_file response has no content")?;
    send_notification(
        writer,
        "session/update",
        json!({
            "sessionId": session_id,
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": format!("Read file: {content}") }
            }
        }),
    )?;
    Ok(())
}

fn read_response(
    reader: &mut impl BufRead,
    log: Option<&mut File>,
    expected_id: u64,
) -> Result<Value, Box<dyn std::error::Error>> {
    let trimmed = read_non_empty_line(reader)?
        .ok_or("agent stdin closed before the client answered a request")?;
    if let Some(file) = log {
        writeln!(file, "{trimmed}")?;
        file.flush()?;
    }
    let response: Value = serde_json::from_str(&trimmed)?;
    if response.get("id").and_then(Value::as_u64) != Some(expected_id) {
        return Err(format!("expected response id {expected_id}, got {response}").into());
    }
    Ok(response)
}

fn initialize_result() -> Value {
    json!({
        "protocolVersion": 1,
        "agentCapabilities": {
            "loadSession": true,
            "sessionCapabilities": {
                "resume": {},
                "close": {}
            },
            "promptCapabilities": {
                "image": true,
                "audio": false,
                "embeddedContext": true
            },
            "mcpCapabilities": {
                "http": true,
                "sse": false
            }
        },
        "agentInfo": {
            "name": "fake-acp-agent",
            "version": env!("CARGO_PKG_VERSION")
        },
        "authMethods": []
    })
}

fn fake_updates() -> [Value; 4] {
    [
        json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "Hello from the fake agent" }
        }),
        json!({
            "sessionUpdate": "agent_thought_chunk",
            "content": { "type": "text", "text": "Considering the prompt" }
        }),
        json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "tool-1",
            "title": "Read the workspace",
            "kind": "read",
            "status": "pending"
        }),
        json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tool-1",
            "status": "completed"
        }),
    ]
}

fn send_result(
    writer: &mut impl Write,
    id: Value,
    result: Value,
) -> Result<(), Box<dyn std::error::Error>> {
    send(
        writer,
        &json!({ "jsonrpc": "2.0", "id": id, "result": result }),
    )
}

fn send_request(
    writer: &mut impl Write,
    id: u64,
    method: &str,
    params: Value,
) -> Result<(), Box<dyn std::error::Error>> {
    send(
        writer,
        &json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }),
    )
}

fn send_notification(
    writer: &mut impl Write,
    method: &str,
    params: Value,
) -> Result<(), Box<dyn std::error::Error>> {
    send(
        writer,
        &json!({ "jsonrpc": "2.0", "method": method, "params": params }),
    )
}

fn send_error(
    writer: &mut impl Write,
    id: Value,
    code: i64,
    message: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    send(
        writer,
        &json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message }
        }),
    )
}

fn send(writer: &mut impl Write, message: &Value) -> Result<(), Box<dyn std::error::Error>> {
    serde_json::to_writer(&mut *writer, message)?;
    writer.write_all(b"\n")?;
    writer.flush()?;
    Ok(())
}
