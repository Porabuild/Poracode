// The transport's private registry is compiled unchanged alongside the
// public clients. No production module has to expose a test-only API.
#[path = "../../../../native/crates/poracode-supervisor/src/pi_rpc.rs"]
mod pi_rpc;

use poracode_supervisor::devin_client::{
    DevinClient, DevinClientError, DevinEvent, DevinRequestError, DevinStartSession,
    DevinTurnStatus,
};
use poracode_supervisor::pi_client::{
    PiAssistantMessageEvent, PiClient, PiClientError, PiEvent, classify_transport_message,
};
use serde_json::{Value, json};
use std::io::Cursor;
use std::time::{Duration, Instant};

fn text<'a>(input: &'a Value, key: &str) -> &'a str {
    input[key].as_str().unwrap_or_default()
}

fn script(input: &Value) -> Cursor<Vec<u8>> {
    let mut bytes = Vec::new();
    if let Some(raw) = input["raw"].as_str() {
        bytes.extend_from_slice(raw.as_bytes());
    } else {
        for frame in input["frames"].as_array().into_iter().flatten() {
            bytes.extend_from_slice(frame.to_string().as_bytes());
            bytes.push(b'\n');
        }
    }
    Cursor::new(bytes)
}

fn trace(result: Value, events: Vec<Value>, bytes: &[u8]) -> Value {
    let writes: Vec<Value> = bytes
        .split(|&b| b == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| serde_json::from_slice(line).unwrap_or_else(|_| json!({"invalidWrite":true})))
        .collect();
    json!([result, events, writes])
}

fn registry(input: &Value) -> Value {
    let base = Instant::now();
    let mut rpc = pi_rpc::PiRpcRegistry::default();
    let mut values = Vec::new();
    for step in input["steps"].as_array().into_iter().flatten() {
        let now = base + Duration::from_millis(step["ms"].as_u64().unwrap_or_default());
        let reply = match text(step, "dir") {
            "send" => rpc
                .outbound(&step["frame"], now)
                .unwrap_or_else(|s| Some(json!({"error":s}))),
            "tick" => {
                let mut replies = rpc.timeouts(now);
                // Equal-time expirations come out of a randomized HashMap.
                replies.sort_by_key(|r| r["id"].to_string());
                Some(Value::Array(replies))
            }
            class => rpc.translate(class, step["frame"].clone(), now),
        };
        let next = rpc
            .next_deadline()
            .map(|deadline| (deadline - base).as_millis());
        values.push(json!([reply, next]));
    }
    Value::Array(values)
}

fn pi_event(event: &PiEvent) -> Value {
    match event {
        PiEvent::MessageUpdate(update) => {
            let (kind, data) = match &update.assistant_message_event {
                PiAssistantMessageEvent::TextDelta { delta } => ("text", delta),
                PiAssistantMessageEvent::ThinkingDelta { delta } => ("thinking", delta),
                PiAssistantMessageEvent::Error { message, .. } => ("error", message),
                PiAssistantMessageEvent::Other { event_type, .. } => ("other", event_type),
            };
            json!([kind, data, update.raw])
        }
        PiEvent::ToolExecutionStart(t) => {
            json!(["start", t.tool_call_id, t.tool_name, t.args, t.raw])
        }
        PiEvent::ToolExecutionEnd(t) => json!([
            "end",
            t.tool_call_id,
            t.tool_name,
            t.is_error,
            t.result,
            t.raw
        ]),
        PiEvent::AgentEnd(end) => json!(["agent_end", end.will_retry, end.final_error(), end.raw]),
        PiEvent::Other { event_type, raw } => json!(["event", event_type, raw]),
    }
}

fn pi(input: &Value, op: &str) -> Value {
    let mut client = PiClient::new(script(input), Vec::new());
    let mut events = Vec::new();
    if let Some(reply) = input.get("extensionReply").cloned() {
        client.set_extension_handler(move |_| (!reply.is_null()).then(|| reply.clone()));
    }
    let result = match op {
        "pi_prompt" => client
            .prompt_until(
                text(input, "message"),
                input["images"].as_array().cloned().unwrap_or_default(),
                &mut |event| events.push(pi_event(event)),
                &mut |_| input["quiet"] == true,
            )
            .map(|end| end.map_or(Value::Null, |v| v.raw)),
        "pi_request" => client
            .request(text(input, "command"), input["params"].clone())
            .map(Option::unwrap_or_default),
        "pi_stats" => client.get_session_id().map(Value::String),
        "pi_switch" => client
            .switch_session(text(input, "path"))
            .map(|()| Value::Null),
        "pi_stop" => client.abort_request().map(|()| Value::Null),
        "pi_abort" => client.abort().map(|()| Value::Null),
        "pi_next" => client.next_event().map(|event| {
            if let Some(e) = event {
                events.push(pi_event(&e));
            }
            Value::Null
        }),
        _ => return Value::Null,
    };
    let value = match result {
        Ok(v) => v,
        Err(PiClientError::MalformedJson { line, message }) => {
            json!({"line":line,"malformed":message})
        }
        Err(PiClientError::Rejected { message, data }) => json!({"rejected":message,"data":data}),
        Err(e) => json!({"error":e.to_string()}),
    };
    trace(value, events, client.writer())
}

fn turn_status(status: &DevinTurnStatus) -> &'static str {
    match status {
        DevinTurnStatus::Completed => "completed",
        DevinTurnStatus::Cancelled => "cancelled",
        DevinTurnStatus::Refused => "refused",
        DevinTurnStatus::Other(_) => "other",
    }
}

fn devin_event(event: &DevinEvent) -> Value {
    match event {
        DevinEvent::TextDelta { text, raw } => json!(["text", text, raw]),
        DevinEvent::ReasoningDelta { text, raw } => json!(["reasoning", text, raw]),
        DevinEvent::ToolCall(t) => json!([
            "tool",
            format!("{:?}", t.phase),
            t.tool_call_id,
            t.title,
            t.kind,
            t.status,
            t.is_terminal(),
            t.raw_input,
            t.content_text,
            t.locations,
            t.raw
        ]),
        DevinEvent::TurnCompleted(t) => json!(["completed", turn_status(&t.status), t.raw]),
        DevinEvent::Error(e) => json!(["error", e.code, e.message, e.data, e.raw]),
        DevinEvent::ServerRequest {
            id,
            method,
            params,
            raw,
        } => json!(["request", id, method, params, raw]),
        DevinEvent::SessionUpdate { kind, raw } => json!(["update", kind, raw]),
        DevinEvent::Notification { method, params } => json!(["notification", method, params]),
    }
}

fn devin(input: &Value, op: &str) -> Value {
    let mut client = DevinClient::new(script(input), Vec::new());
    let mut events = Vec::new();
    let mut emit = |event: &DevinEvent| events.push(devin_event(event));
    if let Some(caps) = input.get("caps") {
        client.set_capability_meta(caps.clone());
    }
    if let Some(handlers) = input.get("handlers").cloned() {
        client.set_request_handler(Box::new(move |method, _| {
            let answer = handlers.get(method)?;
            Some(if let Some(e) = answer.get("error") {
                Err(DevinRequestError {
                    code: e["code"].as_i64().unwrap_or(-32603),
                    message: text(e, "message").to_owned(),
                })
            } else {
                Ok(answer["result"].clone())
            })
        }));
    }
    let request = DevinStartSession {
        cwd: text(input, "cwd").to_owned(),
        mcp_servers: input["servers"].as_array().cloned().unwrap_or_default(),
        meta: input.get("meta").cloned(),
    };
    let id = text(input, "session");
    let result = match op {
        "devin_initialize" => client
            .initialize(text(input, "name"), text(input, "version"))
            .map(|i| {
                json!([
                    i.agent_name,
                    i.agent_version,
                    i.load_session,
                    i.supports_resume,
                    i.raw
                ])
            }),
        "devin_start" => client
            .start_session(&request)
            .map(|s| json!([s.session_id, s.raw])),
        "devin_load" => client
            .load_session_with_updates(id, &request, &mut emit)
            .map(|s| json!([s.session_id, s.raw])),
        "devin_resume" => client
            .resume_session_with_updates(id, &request, &mut emit)
            .map(|s| json!([s.session_id, s.raw])),
        "devin_prompt" => client
            .send_prompt(id, text(input, "message"), &mut emit)
            .map(|t| t.raw),
        "devin_external" => client
            .session_prompt_reply(id, text(input, "requestId"), &mut emit)
            .map(|t| t.raw),
        "devin_config" => client.set_config_option(id, text(input, "config"), text(input, "value")),
        "devin_close" => client.close_session(id).map(|()| Value::Null),
        "devin_cancel" => client.cancel(id).map(|()| Value::Null),
        "devin_idle" => client.pump_idle(id, &mut emit).map(Value::Bool),
        _ => return Value::Null,
    };
    let value = match result {
        Ok(v) => v,
        Err(DevinClientError::MalformedJson { line, message }) => {
            json!({"line":line,"malformed":message})
        }
        Err(DevinClientError::Rpc(e)) => json!({"rpc":[e.method,e.code,e.message,e.data]}),
        Err(e) => json!({"error":e.to_string()}),
    };
    trace(value, events, client.writer())
}

pub fn run(input: &Value) -> Value {
    match text(input, "op") {
        "pi_classify" => classify_transport_message(&input["frame"])
            .map(Value::from)
            .unwrap_or_else(|e| json!({"error":e})),
        "pi_rpc" => registry(input),
        op if op.starts_with("pi_") => pi(input, op),
        op => devin(input, op),
    }
}
