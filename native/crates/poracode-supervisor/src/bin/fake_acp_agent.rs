//! Minimal ACP agent used by `tests/acp_process.rs` to exercise
//! [`poracode_supervisor::acp_client::AcpProcess`] over real child stdio.
//!
//! This is a test double, not a provider runtime. It answers the four calls
//! the client implements and streams one update of each required kind before
//! completing the prompt turn. Every inbound line is logged when `--log
//! <path>` is passed so the test can assert what the client sent.

use std::fs::File;
use std::io::{self, BufRead, Write};
use std::process::ExitCode;

use serde_json::{Value, json};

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
    let mut line = String::new();

    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Ok(());
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(file) = log.as_mut() {
            writeln!(file, "{trimmed}")?;
            file.flush()?;
        }
        let message: Value = match serde_json::from_str(trimmed) {
            Ok(message) => message,
            Err(_) => {
                send_error(&mut writer, Value::Null, -32700, "parse error")?;
                continue;
            }
        };
        handle_message(&message, &mut writer)?;
    }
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

fn handle_message(
    message: &Value,
    writer: &mut impl Write,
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
        "session/prompt" => {
            let session_id = message
                .get("params")
                .and_then(|params| params.get("sessionId"))
                .and_then(Value::as_str)
                .unwrap_or("fake-session");
            for update in fake_updates() {
                send_notification(
                    writer,
                    "session/update",
                    json!({ "sessionId": session_id, "update": update }),
                )?;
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

fn initialize_result() -> Value {
    json!({
        "protocolVersion": 1,
        "agentCapabilities": {
            "loadSession": true,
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
