use poracode_supervisor::acp_client::{
    AcpClient, AcpClientError, AcpClientHandler, ClientInfo, ContentBlock, McpServer, RpcError,
    SessionOpenOutcome, SessionUpdate, SessionUpdateKind, classify_transport_message,
    normalize_legacy_client_request, validate_transport_message,
};
use poracode_supervisor::acp_rpc::{RequestRegistry, id_key, outbound_request_id};
use poracode_supervisor::{AntigravityLaunchConfig, GrokLaunchConfig, validate_agy_version};
use serde_json::{Value, json};
use std::io::Cursor;

fn envelope(input: &Value) -> Value {
    let mut message = input["message"].clone();
    let class = classify_transport_message(&message).unwrap_or_default();
    let error = validate_transport_message(&message).err();
    let id = message.get("id").and_then(id_key);
    let request = match outbound_request_id(&message) {
        Ok(pair) => json!(pair),
        Err(problem) => json!({"error":problem}),
    };
    let changed = normalize_legacy_client_request(&mut message);
    json!({
        "class":class, "invalid":error, "id":id, "outbound":request,
        "changed":changed, "message":message
    })
}

fn registry(input: &Value) -> Value {
    let mut registry = RequestRegistry::default();
    let mut replies = Vec::new();
    for item in input["steps"].as_array().into_iter().flatten() {
        let key = item[1].as_str().unwrap_or_default();
        let reply = if item[0] == "register" {
            format!("{:?}", registry.register(key.to_owned()))
        } else {
            format!("{:?}", registry.resolve(key))
        };
        replies.push(reply);
    }
    json!(replies)
}

fn launch(input: &Value) -> Value {
    let binary = input["binary"].as_str();
    let cwd = input["cwd"].as_str();
    let command = if input["provider"] == "antigravity" {
        let mut cfg = AntigravityLaunchConfig::new();
        if let Some(value) = binary {
            cfg = cfg.with_binary(value);
        }
        if let Some(value) = cwd {
            cfg = cfg.with_cwd(value);
        }
        cfg.command()
    } else {
        let mut cfg = GrokLaunchConfig::new().with_always_approve(input["approve"] == true);
        if let Some(value) = binary {
            cfg = cfg.with_binary(value);
        }
        if let Some(value) = cwd {
            cfg = cfg.with_cwd(value);
        }
        if let Some(value) = input["model"].as_str() {
            cfg = cfg.with_model(value);
        }
        if let Some(value) = input["effort"].as_str() {
            cfg = cfg.with_reasoning_effort(value);
        }
        if let Some(value) = input["rules"].as_str() {
            cfg = cfg.with_rules(value);
        }
        cfg.command()
    };
    let env = command
        .get_envs()
        .filter_map(|(key, value)| Some((key.to_str()?.to_owned(), json!(value?.to_str()?))))
        .collect::<serde_json::Map<_, _>>();
    json!({
        "binary":command.get_program().to_str(),
        "args":command.get_args().filter_map(|a| a.to_str()).collect::<Vec<_>>(),
        "cwd":command.get_current_dir(), "env":env
    })
}

struct Replies;
impl AcpClientHandler for Replies {
    fn request_permission(&mut self, _: Value) -> Result<Value, RpcError> {
        Ok(json!({"outcome":{"outcome":"selected","optionId":"allow-once"}}))
    }
    fn fs_read_text_file(&mut self, _: Value) -> Result<Value, RpcError> {
        Ok(json!({"content":"handler file contents"}))
    }
    fn terminal_create(&mut self, _: Value) -> Result<Value, RpcError> {
        let mut error = RpcError::new(-32602, "missing command");
        error.data = Some(json!({"field":"command"}));
        Err(error)
    }
}

fn update(item: &SessionUpdate) -> Value {
    let kind = match &item.kind {
        SessionUpdateKind::AgentMessageChunk(block) => json!(["message", block]),
        SessionUpdateKind::AgentThoughtChunk(block) => json!(["thought", block]),
        SessionUpdateKind::ToolCall { tool_call_id } => json!(["call", tool_call_id]),
        SessionUpdateKind::ToolCallUpdate { tool_call_id } => json!(["status", tool_call_id]),
        SessionUpdateKind::Other(name) => json!(["other", name]),
    };
    json!({"session":item.session_id,"kind":kind,"payload":item.payload})
}

fn opened(o: SessionOpenOutcome) -> Value {
    json!({"session":o.session_id, "raw":o.raw})
}

type Client = AcpClient<Cursor<Vec<u8>>, Vec<u8>>;

fn call(
    client: &mut Client,
    input: &Value,
    updates: &mut Vec<Value>,
) -> Result<Value, AcpClientError> {
    let action = input["action"].as_str().unwrap_or("prompt");
    let mut session = input["session"].as_str().unwrap_or("s").to_owned();
    let cwd = input["cwd"].as_str().unwrap_or("/work/project");
    let mut emit = |item: &SessionUpdate| updates.push(update(item));
    if matches!(action, "initialize" | "conversation") {
        let init = client.initialize(&ClientInfo::new("poracode", "0.1.0"))?;
        if action == "initialize" {
            return Ok(json!({
                "version":init.protocol_version, "agent":init.agent_info, "meta":init.meta,
                "load":init.agent_capabilities.load_session,
                "image":init.agent_capabilities.prompt_capabilities.image,
                "resume":init.agent_capabilities.session_capabilities.supports_resume(),
                "close":init.agent_capabilities.session_capabilities.supports_close(),
                "auth":init.auth_methods
            }));
        }
        session =
            client.session_new(cwd, &[McpServer::stdio("poracode", "poracode-mcp", vec![])])?;
    }
    match action {
        "new" => client.session_new_outcome(cwd, &[]).map(opened),
        "load" => client
            .session_load(&session, cwd, &[], &mut emit)
            .map(opened),
        "resume" => client
            .session_resume(&session, cwd, &[], &mut emit)
            .map(opened),
        "close" => client.session_close(&session).map(|_| Value::Null),
        "cancel" => client.session_cancel(&session).map(|_| Value::Null),
        "config" => client.session_set_config_option(&session, "model", "a"),
        "mode" => client
            .session_set_mode_with_handler(&session, "plan", &mut Replies)
            .map(|_| Value::Null),
        "model" => client.session_set_model(&session, "a").map(|_| Value::Null),
        _ => {
            let prompt = [ContentBlock::text(
                input["text"].as_str().unwrap_or("Hello"),
            )];
            let response =
                client.session_prompt_with_handler(&session, &prompt, &mut emit, &mut Replies)?;
            Ok(json!({"stop":response.stop_reason,"usage":response.usage,"meta":response.meta}))
        }
    }
}

fn transcript(input: &Value) -> Value {
    let mut bytes = Vec::new();
    for line in input["lines"].as_array().into_iter().flatten() {
        if let Some(raw) = line.as_str() {
            bytes.extend_from_slice(raw.as_bytes());
        } else {
            bytes.extend_from_slice(line.to_string().as_bytes());
        }
        bytes.push(b'\n');
    }
    let mut client = AcpClient::new(Cursor::new(bytes), Vec::new());
    let mut updates = Vec::new();
    let outcome =
        call(&mut client, input, &mut updates).unwrap_or_else(|e| json!({"error":e.to_string()}));
    let requests = client
        .writer()
        .split(|b| *b == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| {
            serde_json::from_slice::<Value>(line)
                .unwrap_or_else(|error| json!({"invalid":error.to_string()}))
        })
        .collect::<Vec<_>>();
    json!({"requests":requests,"updates":updates,"outcome":outcome})
}

pub fn run(input: &Value) -> Value {
    match input["op"].as_str() {
        Some("envelope") => envelope(input),
        Some("registry") => registry(input),
        Some("launch") => launch(input),
        Some("version") => json!(
            validate_agy_version(input["version"].as_str().unwrap_or_default())
                .err()
                .map(|e| e.to_string())
        ),
        Some("transcript") => transcript(input),
        _ => Value::Null,
    }
}
