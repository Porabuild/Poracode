// Access the exact private registry source without exposing it through the production crate.
#[path = "../../../../native/crates/poracode-supervisor/src/muse_rpc.rs"]
mod muse_rpc;

use poracode_supervisor::muse_client::{
    MuseApprovalMode, MuseClient, MuseClientError, MuseEvent, MuseMode, MuseResumeSession,
    MuseStartSession, classify_model_access_failure, classify_transport_message, history_items,
};
use serde_json::{Value, json};
use std::io::Cursor;
use std::time::{Duration, Instant};

fn registry(input: &Value) -> Value {
    let mut registry = muse_rpc::MuseRpcRegistry::default();
    let base = Instant::now();
    let mut trace = Vec::new();
    for step in input["steps"].as_array().into_iter().flatten() {
        let now = base + Duration::from_millis(step["ms"].as_u64().unwrap_or_default());
        let reply = match step["dir"].as_str().unwrap_or_default() {
            "send" => registry.outbound(&step["frame"], now),
            "tick" => {
                let mut replies = registry.timeouts(now);
                replies.sort_by_key(|r| r["id"].to_string());
                Ok(Some(Value::Array(replies)))
            }
            class => registry.translate(class, step["frame"].clone(), now),
        };
        let value = reply
            .unwrap_or_else(|message| Some(json!({"error":message})))
            .unwrap_or_default();
        let next = registry.next_deadline().map(|t| (t - base).as_millis());
        trace.push(json!([value, next]));
    }
    Value::Array(trace)
}

fn event(e: &MuseEvent) -> Value {
    match e {
        MuseEvent::TurnStarted { turn_id, raw } => json!(["start", turn_id, raw]),
        MuseEvent::TurnCompleted(t) => {
            let error = t
                .error
                .as_ref()
                .map(|e| json!([e.kind, e.message, e.retryable, e.quota]));
            let model = t.model_access_failure.as_ref().map(|m| &m.model_id);
            json!(["done", t.turn_id, t.raw["terminal"], error, model, t.raw])
        }
        MuseEvent::Item(item) => json!([
            "item",
            item.item_id,
            item.kind,
            item.text,
            item.status,
            format!("{:?}", item.phase),
            item.raw
        ]),
        MuseEvent::ToolCall(call) => json!([
            "tool",
            call.item_id,
            call.name,
            call.call_id,
            call.title,
            format!("{:?}", call.status),
            call.args,
            call.result,
            call.raw
        ]),
        MuseEvent::ContentDelta(d) => json!([
            "delta",
            d.item_id,
            d.field,
            format!("{:?}", d.stream),
            d.delta,
            d.raw
        ]),
        MuseEvent::Request(req) => json!(["request", req.id, req.method, req.params, req.raw]),
        MuseEvent::Notification { method, params } => json!(["notification", method, params]),
    }
}

fn string<'a>(input: &'a Value, key: &str) -> &'a str {
    input[key].as_str().unwrap_or_default()
}

fn mode(input: &Value) -> MuseMode {
    if input["contributor"] == true {
        MuseMode::Contributor
    } else {
        MuseMode::Standard
    }
}

fn transact(
    input: &Value,
    client: &mut MuseClient<Cursor<Vec<u8>>, Vec<u8>>,
    events: &mut Vec<Value>,
) -> Result<Value, MuseClientError> {
    let model = string(input, "model");
    let session = string(input, "session");
    let approval = match string(input, "approval") {
        "allowAll" => MuseApprovalMode::AllowAll,
        "promptUnmatched" => MuseApprovalMode::PromptUnmatched,
        _ => MuseApprovalMode::OnRequest,
    };
    match string(input, "op") {
        "initialize" => {
            let caps: Vec<_> = input["caps"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            let init = client.initialize_with_capabilities(
                string(input, "name"),
                string(input, "version"),
                &caps,
                input["experimental"] == true,
            )?;
            Ok(json!([
                init.server_name,
                init.server_version,
                init.schema_version,
                init.schema_fingerprint,
                init.session_durability,
                init.granted_capabilities,
                init.muse_home,
                init.user_agent,
                init.experimental_api
            ]))
        }
        "start" | "resume" => {
            let profile = input["profile"].as_str().map(str::to_owned);
            let config = input.get("servers").cloned();
            let s = if input["op"] == "start" {
                let mut req = MuseStartSession::new(string(input, "root"), model)
                    .with_approval_mode(approval);
                req.mcp_servers = config;
                req.permission_profile = profile;
                req.provider_id = input["provider"].as_str().map(str::to_owned);
                req.previous_session_id = input["previous"].as_str().map(str::to_owned);
                client.start_session(&req)?
            } else {
                let mut req = MuseResumeSession::new(session);
                req.model = input["model"].as_str().map(str::to_owned);
                req.mcp_servers = config;
                req.permission_profile = profile;
                client.resume_session(&req)?
            };
            Ok(json!([
                s.session_id,
                s.model_id,
                s.path,
                s.active_turn_id,
                s.goal,
                s.todo_list,
                s.history_items
            ]))
        }
        "profile" => Ok(json!(client.read_only_profile()?)),
        "provider" => Ok(json!(client.resolve_provider_id(model))),
        "approval" => client
            .set_approval_mode(session, approval)
            .map(|()| Value::Null),
        "setModel" => client.set_model(session, model).map(|()| Value::Null),
        "cancel" => {
            let result = client.cancel(session, input["turn"].as_str())?;
            while let Some(e) = client.next_event()? {
                events.push(event(&e));
            }
            Ok(result)
        }
        "command" => {
            let result =
                client.session_command(string(input, "method"), input["params"].clone())?;
            while let Some(e) = client.next_event()? {
                events.push(event(&e));
            }
            Ok(result)
        }
        "pump" => {
            let mut goals = Vec::new();
            for _ in input["frames"].as_array().into_iter().flatten() {
                let goal = client.pump_event_batch(session, &mut |e| events.push(event(e)))?;
                goals.push(goal);
            }
            Ok(json!(goals))
        }
        "prompt" => {
            let prompt = string(input, "prompt");
            let turn = client.send_prompt_with_effort(
                session,
                prompt,
                input["display"].as_str().unwrap_or(prompt),
                input["effort"].as_str(),
                &mut |e| events.push(event(e)),
            )?;
            if input["drainGoal"] == true {
                let pending = client.pump_event_batch(session, &mut |e| events.push(event(e)))?;
                return Ok(json!([turn.turn_id, pending]));
            }
            Ok(json!(turn.turn_id))
        }
        _ => {
            while let Some(e) = client.next_event()? {
                events.push(event(&e));
            }
            Ok(Value::Null)
        }
    }
}

// A timed-out model lookup can be followed by a late response while the
// client waits for session/start. Trigger only the first read deadline.
struct LateReply(Cursor<Vec<u8>>, bool);

impl std::io::Read for LateReply {
    fn read(&mut self, data: &mut [u8]) -> std::io::Result<usize> {
        if std::mem::take(&mut self.1) {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        self.0.read(data)
    }
}

fn startup_after_timeout(input: &Value) -> Value {
    let late = json!({"jsonrpc":"2.0","id":input["id"],"result":{}});
    let started = json!({"jsonrpc":"2.0","id":2,"result":{"session":{"sessionId":"s"}}});
    let stream = LateReply(
        Cursor::new(format!("{late}\n{started}\n").into_bytes()),
        true,
    );
    let mut client = MuseClient::new(stream, Vec::new(), MuseMode::Standard);
    assert_eq!(client.resolve_provider_id("muse-x"), None);
    match client.start_session(&MuseStartSession::new("/tmp", "muse-x")) {
        Ok(session) => json!({"session":session.session_id}),
        Err(error) => json!({"error":error.to_string()}),
    }
}

pub fn run(input: &Value) -> Value {
    match string(input, "op") {
        "startupAfterTimeout" => return startup_after_timeout(input),
        "registry" => return registry(input),
        "classify" => {
            return json!(
                classify_transport_message(&input["frame"])
                    .map(str::to_owned)
                    .unwrap_or_else(|e| e)
            );
        }
        "history" => return json!(history_items(&input["result"])),
        "mode" => {
            let name = string(input, "model");
            let mode = MuseMode::for_model(name, input["consent"] == true);
            return json!([mode.env_value(), mode.outbound_model_id(name)]);
        }
        "access" => {
            let verdict = classify_model_access_failure(
                string(input, "kind"),
                string(input, "message"),
                input["retryable"].as_bool(),
                input["model"].as_str(),
            );
            return json!(verdict.map(|v| (v.model_id, v.message)));
        }
        _ => {}
    }
    let mut bytes = Vec::new();
    for frame in input["frames"].as_array().into_iter().flatten() {
        bytes.extend(frame.to_string().as_bytes());
        bytes.push(b'\n');
    }
    if let Some(raw) = input["raw"].as_str() {
        bytes.extend_from_slice(raw.as_bytes());
    }
    for byte in input["bytes"].as_array().into_iter().flatten() {
        bytes.push(
            byte.as_u64()
                .and_then(|v| u8::try_from(v).ok())
                .expect("expected u8"),
        );
    }
    let mut client = MuseClient::new(Cursor::new(bytes), Vec::new(), mode(input));
    let receiver = input["wait"].as_str().map(|key| {
        let (sender, receiver) = std::sync::mpsc::channel();
        client
            .oob_waiters()
            .lock()
            .expect("waiter map")
            .insert(key.to_owned(), sender);
        receiver
    });
    let mut events = Vec::new();
    let (result, error) = match transact(input, &mut client, &mut events) {
        Ok(value) => (value, Value::Null),
        Err(e) => (Value::Null, json!(e.to_string())),
    };
    let messages: Vec<Value> = client
        .writer()
        .split(|b| *b == b'\n')
        .filter(|s| !s.is_empty())
        .map(|s| {
            let mut msg: Value = serde_json::from_slice(s).expect("MSP output must be JSON");
            if msg["params"]["commandId"].is_string() {
                msg["params"]["commandId"] = json!("*");
            }
            msg
        })
        .collect();
    let outcome = receiver
        .and_then(|rx| rx.try_recv().ok())
        .map(|reply| match reply {
            Ok(value) => json!(["ok", value]),
            Err(detail) => json!(["err", detail]),
        });
    json!({"output":messages,"events":events,"result":result,"error":error,
        "selected":client.selected_model(),"outcome":outcome})
}
