use poracode_custody::{ExecutionGeneration, FencingEpoch, HostRootId};
use poracode_supervisor::{
    AcpProviderManifest, CustodyGuard, HookCoordinator, ProviderClass, ProviderRuntimeDispatcher,
    RoutingKey, RuntimeEventBatch, RuntimeEventBuffer, RuntimeEventBufferLimits, RuntimeLane,
    SpawnRequest, SupervisorAdmissionGuard, SupervisorSession, SupervisorSessionRegistration,
    SupervisorSessionRegistry, ThreadAttention, ThreadStatus,
};
use serde_json::{Value, json};

fn string(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn clients(input: &Value) -> &[Value] {
    input["steps"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn hook(input: &Value) -> Value {
    match HookCoordinator::new().accept(string(&input["body"]).as_bytes()) {
        Ok(event) => {
            let route = match event.routing_key() {
                Some(RoutingKey::Thread(id)) => json!(["thread", id]),
                Some(RoutingKey::Session(id)) => json!(["session", id]),
                None => Value::Null,
            };
            json!([event.http_status(), route, event.envelope, event.transition])
        }
        Err(error) => json!([error.http_status(), error.error_code(), error.issues()]),
    }
}

fn admission(input: &Value) -> Value {
    let owner = CustodyGuard::new(HostRootId([7; 32]), FencingEpoch(3));
    let guard = SupervisorAdmissionGuard::new(owner);
    let mut output = Vec::new();
    for step in clients(input) {
        let mut req = SpawnRequest::new(
            string(&step["thread"]),
            string(&step["command"]),
            string(&step["cwd"]),
        );
        req.args = serde_json::from_value(step["args"].clone()).unwrap_or_default();
        req.env = serde_json::from_value(step["env"].clone()).unwrap_or_default();
        req.cols = serde_json::from_value(step["cols"].clone()).unwrap_or(req.cols);
        req.rows = serde_json::from_value(step["rows"].clone()).unwrap_or(req.rows);
        let item = match guard.admit(req) {
            Ok(spec) => json!([
                spec.execution_generation_hex(),
                spec.thread_id(),
                spec.to_exec_json()
            ]),
            Err(error) => json!(error.to_string()),
        };
        output.push(json!([guard.issued(), item]));
    }
    Value::Array(output)
}

// Same projection as hostd's HTTP launch plan.
fn class_name(class: ProviderClass) -> &'static str {
    match class {
        ProviderClass::Class1Acp => "class1_acp",
        ProviderClass::Class2Native => "class2_native",
        ProviderClass::Class3NodeSidecar => "class3_node_sidecar",
    }
}

fn lane_name(lane: RuntimeLane) -> &'static str {
    match lane {
        RuntimeLane::Acp => "acp",
        RuntimeLane::CodexJsonRpc => "codex_json_rpc",
        RuntimeLane::OpenCodeHttpSse => "opencode_http_sse",
        RuntimeLane::MuseMsp => "muse_msp",
        RuntimeLane::PiJsonl => "pi_jsonl",
        RuntimeLane::DevinAcp => "devin_acp",
        RuntimeLane::AntigravityAcp => "antigravity_acp",
        RuntimeLane::GrokAcp => "grok_acp",
        RuntimeLane::ClaudeStreamJson => "claude_stream_json",
        RuntimeLane::NodeSidecar => "node_sidecar",
    }
}

fn dispatch(input: &Value) -> Value {
    let dispatch = match ProviderRuntimeDispatcher::from_manifests_json(string(&input["body"])) {
        Ok(d) => d.with_claude_rust_spike(input["spike"] == true),
        Err(error) => return json!(error.to_string()),
    };
    let mut output = Vec::new();
    for id in clients(input) {
        output.push(match dispatch.resolve(string(id)) {
            Ok(plan) => json!([
                plan.provider_id,
                plan.instance_id,
                class_name(plan.class),
                lane_name(plan.lane),
                plan.manifest
            ]),
            Err(error) => json!(error.to_string()),
        });
    }
    Value::Array(output)
}

fn amount(input: &Value, key: &str, fallback: usize) -> usize {
    input[key]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(fallback)
}

fn batch(batch: RuntimeEventBatch) -> Value {
    let rows = batch
        .events()
        .iter()
        .map(|event| json!([event.seq(), event.estimated_bytes(), event.event()]))
        .collect::<Vec<_>>();
    json!([batch.thread_id(), batch.estimated_bytes(), rows])
}

fn buffer(input: &Value) -> Value {
    let b = RuntimeEventBuffer::new(RuntimeEventBufferLimits::new(
        amount(input, "threadEvents", 2000),
        amount(input, "threadBytes", 2097152),
        amount(input, "events", 20000),
        amount(input, "bytes", 8388608),
    ));
    let mut output = Vec::new();
    for step in clients(input) {
        let id = string(&step["thread"]);
        let max_events = amount(step, "events", usize::MAX);
        let max_bytes = amount(step, "bytes", usize::MAX);
        let item = match string(&step["action"]) {
            "add" => {
                let mut event = step["event"].clone();
                let result = b.enqueue(id, &mut event);
                json!([result.err().map(|e| e.to_string()), event])
            }
            "drain" => json!(b.drain_thread_limited(id, max_events, max_bytes).map(batch)),
            "ready" => json!(
                b.drain_ready(max_events, max_bytes)
                    .into_iter()
                    .map(batch)
                    .collect::<Vec<_>>()
            ),
            "discard" => json!(b.discard_thread(id)),
            "clear" => {
                b.clear();
                Value::Null
            }
            _ => Value::Null,
        };
        output.push(json!([
            item,
            b.pending_events(),
            b.pending_bytes(),
            b.thread_count(),
            b.pending_for_thread(id),
            b.pending_bytes_for_thread(id)
        ]));
    }
    Value::Array(output)
}

fn row(s: &SupervisorSession) -> Value {
    json!([
        s.thread_id(),
        s.generation().0[0],
        s.status(),
        s.attention(),
        s.started_at_ms(),
        s.updated_at_ms()
    ])
}

fn sessions(input: &Value) -> Value {
    let registry = SupervisorSessionRegistry::new();
    let mut output = Vec::new();
    for step in clients(input) {
        let id = string(&step["thread"]);
        let generation = ExecutionGeneration(
            [serde_json::from_value(step["gen"].clone()).unwrap_or_default(); 16],
        );
        let ms = step["ms"].as_u64().unwrap_or_default();
        let result = match string(&step["action"]) {
            "open" => registry.register(SupervisorSessionRegistration {
                thread_id: id.to_owned(),
                provider_id: "agent".into(),
                instance_id: None,
                runtime_lane: RuntimeLane::Acp,
                generation,
                started_at_ms: ms,
            }),
            "work" => registry.update_state(
                id,
                generation,
                ThreadStatus::Working,
                ThreadAttention::Working,
                ms,
            ),
            "close" => registry.remove(id, generation),
            _ => {
                output.push(json!(registry.list().iter().map(row).collect::<Vec<_>>()));
                continue;
            }
        };
        output.push(match result {
            Ok(s) => row(&s),
            Err(error) => json!(error.to_string()),
        });
    }
    Value::Array(output)
}

pub fn run(input: &Value) -> Value {
    match string(&input["op"]) {
        "hook" => hook(input),
        "admit" => admission(input),
        "dispatch" => dispatch(input),
        "manifest" => match AcpProviderManifest::parse(string(&input["body"])) {
            Ok(manifest) => json!(manifest),
            Err(error) => json!(error.to_string()),
        },
        "buffer" => buffer(input),
        "sessions" => sessions(input),
        _ => Value::Null,
    }
}
