//! Exercise the real Rust client with one scripted app-server stream.
use poracode_supervisor::codex_client::{
    CodexClient, CodexClientCapabilities, CodexClientError, CodexClientInfo, CodexItem,
    CodexItemKind, CodexNotification, CodexServerRequestError, CodexServerRequestHandler,
    CodexThreadResumeParams, CodexThreadStartParams, CodexTurnStartParams,
    classify_transport_message,
};
use serde_json::{Value, json};
use std::io::Cursor;

struct Answers<'a>(&'a str);

impl CodexServerRequestHandler for Answers<'_> {
    fn handle_or_defer(
        &mut self,
        _: &Value,
        method: &str,
        _: Value,
    ) -> Option<Result<Value, CodexServerRequestError>> {
        match self.0 {
            "defer" => None,
            "approve" => Some(Ok(json!({"decision":"approved"}))),
            "deny" => Some(Err(CodexServerRequestError::new(-32000, "denied")
                .with_data(json!({"reason":"denied"})))),
            _ => Some(Err(CodexServerRequestError::method_not_found(method))),
        }
    }
}

fn item_value(item: &CodexItem) -> Value {
    let kind = match &item.kind {
        CodexItemKind::AgentMessage { text } => json!(["agentMessage", text]),
        CodexItemKind::Reasoning => json!(["reasoning"]),
        CodexItemKind::ToolCall { tool, status } => json!(["tool", tool, status]),
        CodexItemKind::Other { item_type } => json!(["other", item_type]),
    };
    json!([item.id, kind, item.raw])
}

fn event(n: &CodexNotification) -> Value {
    use CodexNotification::*;
    match n {
        ThreadStarted { thread_id, thread } => json!(["thread", thread_id, thread]),
        TurnStarted { thread_id, turn_id } => json!(["started", thread_id, turn_id]),
        AgentMessageDelta {
            thread_id,
            turn_id,
            item_id,
            delta,
        } => json!(["delta", thread_id, turn_id, item_id, delta]),
        ItemStarted {
            thread_id,
            turn_id,
            item,
        } => json!(["item", thread_id, turn_id, item_value(item)]),
        ItemCompleted {
            thread_id,
            turn_id,
            item,
        } => json!(["done", thread_id, turn_id, item_value(item)]),
        TurnCompleted { thread_id, turn } => json!(["completed", thread_id, turn.raw, turn.error]),
        Error {
            thread_id,
            turn_id,
            message,
            error,
            will_retry,
        } => json!(["error", thread_id, turn_id, message, error, will_retry]),
        Other { method, params } => json!(["other", method, params]),
    }
}

fn text<'a>(input: &'a Value, key: &str) -> &'a str {
    input[key].as_str().unwrap_or_default()
}

fn run_operation(
    input: &Value,
    client: &mut CodexClient<Cursor<Vec<u8>>, Vec<u8>>,
    events: &mut Vec<Value>,
    started: &mut Vec<String>,
    retargets: &mut Vec<Value>,
) -> Result<Value, CodexClientError> {
    let id = text(input, "thread");
    let cwd = text(input, "cwd");
    let count = input["count"].as_u64().unwrap_or(0);
    let mut handler = Answers(text(input, "answer"));
    let options = CodexThreadResumeParams {
        cwd: input["cwd"].as_str().map(String::from),
        exclude_turns: input["exclude"].as_bool().unwrap_or(true),
        ..CodexThreadResumeParams::new(id)
    };
    Ok(match text(input, "op") {
        "initialize" => {
            let init = client.initialize(
                &CodexClientInfo::new("poracode", "0.1.0"),
                CodexClientCapabilities {
                    experimental_api: true,
                    request_attestation: false,
                },
            )?;
            json!([
                init.user_agent,
                init.codex_home,
                init.platform_family,
                init.platform_os
            ])
        }
        "start" => client.thread_start(&CodexThreadStartParams::new(cwd))?.raw,
        "resume" => client.thread_resume(&options)?.raw,
        "fork" => client.thread_fork(&options, text(input, "turn"))?.raw,
        "recent" => json!(client.recent_turn_ids(id, count)?),
        "reload" => {
            json!(client.reload_context_window(&options, &CodexThreadResumeParams::new(id))?)
        }
        "config" => client.read_config(cwd)?,
        "unsubscribe" => {
            client.thread_unsubscribe(id)?;
            Value::Null
        }
        "rollback" => client.thread_rollback(id, count)?,
        "steer" => client.turn_steer(id, text(input, "turn"), text(input, "text"))?,
        "interrupt" => {
            client.turn_interrupt(id, text(input, "turn"))?;
            Value::Null
        }
        "idle" => {
            while client.pump_idle_message(&mut |n| events.push(event(n)), &mut handler)? {}
            Value::Null
        }
        _ => {
            let mut params = CodexTurnStartParams::text(id, text(input, "text"));
            params.settings = input["settings"].clone();
            let turn = client.turn_start_with_interrupt_retry(
                &params,
                &mut |n| events.push(event(n)),
                &mut handler,
                &mut |id| started.push(id.to_owned()),
                &mut |previous, next| {
                    retargets.push(json!([previous, next]));
                    input["own"] == true
                },
            )?;
            json!([turn.thread_id, turn.turn.raw, turn.turn.error])
        }
    })
}

pub fn run(input: &Value) -> Value {
    if input["op"] == "classify" {
        return match classify_transport_message(&input["message"]) {
            Ok(class) => json!({"class":class}),
            Err(error) => json!({"error":error}),
        };
    }
    let mut lines = Vec::new();
    if let Some(raw) = input["raw"].as_str() {
        lines.extend_from_slice(raw.as_bytes());
    } else if let Some(messages) = input["messages"].as_array() {
        for message in messages {
            lines.extend_from_slice(message.to_string().as_bytes());
            lines.push(b'\n');
        }
    }
    let mut client = CodexClient::new(Cursor::new(lines), Vec::new());
    let mut events = Vec::new();
    let mut started = Vec::new();
    let mut retargets = Vec::new();
    let outcome = run_operation(
        input,
        &mut client,
        &mut events,
        &mut started,
        &mut retargets,
    );
    let result = match outcome {
        Ok(value) => json!({"ok":value}),
        Err(error) => json!({"error":error.to_string()}),
    };
    let writes: Vec<Value> = client
        .writer()
        .split(|&b| b == b'\n')
        .filter(|s| !s.is_empty())
        .map(|s| serde_json::from_slice(s).unwrap_or(Value::Null))
        .collect();
    json!({"result":result, "events":events, "started":started, "retargets":retargets, "writes":writes})
}
