use poracode_supervisor::{
    ChunkedReader, ClaudeControlHandler, ClaudePermissionDecision, ClaudePermissionRequest,
    ClaudeStreamClient, ClaudeStreamError, ClaudeStreamFrame, OpenCodeClient, OpenCodeClientError,
    OpenCodeCreateSession, SseEvent, SseReader,
};
use serde_json::{Value, json};
use std::io::{Cursor, Read};
use std::net::{Ipv4Addr, SocketAddr};
use std::time::{Duration, Instant};

fn string<'a>(input: &'a Value, key: &str) -> &'a str {
    input[key].as_str().unwrap_or_default()
}

fn event(item: SseEvent) -> Value {
    json!([item.event, item.data, item.id, item.retry])
}

fn sse(
    mut next: impl FnMut() -> Result<Option<SseEvent>, OpenCodeClientError>,
) -> Result<Value, OpenCodeClientError> {
    let mut out = Vec::new();
    while let Some(item) = next()? {
        out.push(event(item));
    }
    Ok(Value::Array(out))
}

fn http(input: &Value) -> Result<Value, OpenCodeClientError> {
    let port = input["port"].as_u64().unwrap_or_default() as u16;
    let client = OpenCodeClient::new(SocketAddr::from((Ipv4Addr::LOCALHOST, port)))
        .with_authorization("Basic Zml4dHVyZQ==")
        .with_timeout(Duration::from_millis(
            input["timeout"].as_u64().unwrap_or(3000),
        ));
    let id = string(input, "id");
    let text = string(input, "text");
    let dir = string(input, "dir");
    let name = string(input, "name");
    let empty = Vec::new();
    let files = input["files"].as_array().unwrap_or(&empty);
    let skills = input["skills"].as_array().unwrap_or(&empty);
    let steer = input["steer"] == true;
    match string(input, "action") {
        "create" => {
            let session = client.create_session(&OpenCodeCreateSession {
                title: input["text"].as_str().map(str::to_owned),
                directory: input["dir"].as_str().map(str::to_owned),
            })?;
            return Ok(json!([session.id, session.raw]));
        }
        "resume" => {
            let session = client.get_session(id)?;
            return Ok(json!([session.id, session.raw]));
        }
        "interrupt" => return Ok(json!(client.interrupt_session(id)?)),
        "model" => client.switch_model(id, name, text, input["variant"].as_str())?,
        "agent" => client.switch_agent(id, name)?,
        "rules" => client.set_permissions(id, input["rules"].as_array().unwrap_or(&empty))?,
        "ready" => return Ok(json!(client.plugins_ready(dir)?)),
        "generate" => return Ok(json!(client.generate(id, text)?)),
        "delete" => client.delete_session(id)?,
        "send" => client.send_prompt(id, text)?,
        "steer" => client.steer_prompt(id, text)?,
        "prompt" => client.send_prompt_with_attachments(id, text, files, skills, steer)?,
        "compact" => client.compact_session(id, steer)?,
        "models" => return client.list_models(dir),
        "commands" => return client.list_commands(dir),
        "skills" => return client.list_skills(dir),
        "agents" => return client.list_agents(dir),
        "config" => return client.goal_config(dir),
        "goal" => return Ok(json!(client.native_goal(dir, id)?)),
        "command" => client.session_command(id, name, text)?,
        "command_files" => {
            client.session_command_with_attachments(id, name, text, files, skills, steer)?
        }
        "permission" => client.reply_permission(id, name, &input["response"])?,
        "form" => client.reply_form(id, name, &input["response"], input["reject"] == true)?,
        "rollback" => {
            return Ok(json!(client.rollback_boundary(
                id,
                input["turns"].as_u64().unwrap_or_default()
            )?));
        }
        "revert" => client.revert_session(id, name)?,
        "events" => {
            let mut stream = client.subscribe_events()?;
            return sse(|| stream.next_event());
        }
        _ => return Ok(Value::Null),
    }
    Ok(json!(true))
}

fn failure(error: OpenCodeClientError) -> Value {
    match error {
        OpenCodeClientError::Io(_) => json!(["io"]),
        OpenCodeClientError::MalformedResponse(detail) => json!(["http", detail]),
        OpenCodeClientError::HttpStatus { status, body } => json!(["status", status, body]),
        OpenCodeClientError::MalformedJson { context, body, .. } => json!(["json", context, body]),
        OpenCodeClientError::InvalidMessage(detail) => json!(["invalid", detail]),
    }
}

struct Handler<'a>(&'a Value);

impl ClaudeControlHandler for Handler<'_> {
    fn can_use_tool(&mut self, _: &ClaudePermissionRequest) -> ClaudePermissionDecision {
        if self.0["allow"] == true {
            return match self.0.get("updated") {
                Some(input) => ClaudePermissionDecision::allow_with_input(input.clone()),
                None => ClaudePermissionDecision::allow(),
            };
        }
        ClaudePermissionDecision::deny("fixture denied")
    }
}

fn frame(frame: &ClaudeStreamFrame) -> Value {
    match frame {
        ClaudeStreamFrame::Assistant(item) => json!([
            "assistant",
            item.message_id,
            item.model,
            item.text(),
            item.thinking(),
            item.usage.as_ref().map(|u| &u.raw),
            item.session_id,
            item.parent_tool_use_id,
            item.raw
        ]),
        ClaudeStreamFrame::ControlRequest(item) => json!([
            "request",
            item.request_id,
            item.subtype,
            item.permission.as_ref().map(|p| json!([
                p.tool_name,
                p.input,
                p.permission_suggestions,
                p.blocked_path
            ]))
        ]),
        ClaudeStreamFrame::ControlResponse(item) => {
            json!(["response", item.subtype, item.request_id])
        }
        ClaudeStreamFrame::System(item) => json!([
            "system",
            item.subtype,
            item.session_id,
            item.model,
            item.tools,
            item.cwd
        ]),
        ClaudeStreamFrame::Result(item) => json!([
            "result",
            item.subtype,
            item.is_success(),
            item.result,
            item.usage.as_ref().map(|u| &u.raw),
            item.total_cost_usd,
            item.duration_ms,
            item.duration_api_ms,
            item.num_turns,
            item.model_usage,
            item.errors,
            item.session_id
        ]),
        ClaudeStreamFrame::Other { frame_type, raw } => json!(["other", frame_type, raw]),
    }
}

fn cli(input: &Value) -> Value {
    let mut client =
        ClaudeStreamClient::new(Cursor::new(string(input, "input").as_bytes()), Vec::new());
    let mut handler = Handler(input);
    let mut events = Vec::new();
    let mut visit = |item: &ClaudeStreamFrame| events.push(frame(item));
    let now = Instant::now();
    let deadline = if input["expired"] == true {
        now
    } else {
        now + Duration::from_secs(5)
    };
    let outcome = match string(input, "op") {
        "turn" => client
            .run_turn(string(input, "text"), &mut handler, &mut visit)
            .map(|result| json!(result.is_success())),
        "set" => client
            .set_mcp_servers(&input["servers"], deadline, &mut handler, &mut visit)
            .map(|report| json!([report.added, report.removed, report.failed])),
        "reconnect" => client
            .reconnect_mcp_server(string(input, "name"), deadline, &mut handler, &mut visit)
            .map(|()| json!(true)),
        "interrupt" => client.interrupt().map(Value::String),
        "frame" => client.next_frame().map(|item| frame(&item)),
        _ => return Value::Null,
    };
    let result = outcome.unwrap_or_else(|error| match error {
        ClaudeStreamError::Closed => json!(["closed"]),
        ClaudeStreamError::Io(_) => json!(["io"]),
        ClaudeStreamError::MalformedJson { line, .. } => json!(["json", line]),
        ClaudeStreamError::InvalidMessage(detail) => json!(["invalid", detail]),
    });
    let writes: Vec<Value> = client
        .writer()
        .split(|b| *b == b'\n')
        .filter(|s| !s.is_empty())
        .map(|s| serde_json::from_slice(s).unwrap_or_default())
        .collect();
    json!([result, writes, events])
}

pub fn run(input: &Value) -> Value {
    let bytes = string(input, "input").as_bytes();
    match string(input, "op") {
        "http" => http(input).unwrap_or_else(failure),
        "sse" => {
            let mut reader = SseReader::new(Cursor::new(bytes));
            sse(|| reader.next_event()).unwrap_or_else(failure)
        }
        "chunks" => {
            let mut reader = ChunkedReader::new(Cursor::new(bytes));
            let mut decoded = Vec::new();
            if reader.read_to_end(&mut decoded).is_err() {
                json!(["io"])
            } else {
                json!(String::from_utf8_lossy(&decoded))
            }
        }
        _ => cli(input),
    }
}
