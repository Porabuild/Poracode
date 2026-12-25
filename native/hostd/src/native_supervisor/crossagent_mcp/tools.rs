//! The tools the Crossagents server advertises.

use serde_json::{Map, Value, json};

use super::disabled_tool;

const MAX_TASKS: usize = 128;
const WAIT: &str = "Max seconds to wait (default/cap 480). Timeout leaves the subagent running; call wait_for_agent again if still required.";

const READ_ONLY: &[&str] = &[
    "list_agents",
    "get_agent",
    "crew_instructions",
    "list_routing_preferences",
    "wait_for_agent",
    "get_status",
    "list_runs",
];
const ROUTING_WRITES: &[&str] = &["set_routing_preference", "remove_routing_preference"];
const DESTRUCTIVE: &[&str] = &["spawn_agent", "run_workflow", "steer_agent", "cancel"];
const OPEN_WORLD: &[&str] = &["spawn_agent", "run_workflow", "steer_agent"];

/// The properties of an object schema, from several groups.
fn object(groups: &[Value]) -> Map<String, Value> {
    groups
        .iter()
        .filter_map(Value::as_object)
        .flat_map(|group| group.clone())
        .collect()
}

fn schema(properties: Map<String, Value>, required: &[&str]) -> Value {
    let mut schema = json!({"type":"object","properties":properties});
    if !required.is_empty() {
        schema["required"] = json!(required);
    }
    schema
}

/// How a selection is named, inside a list.
fn selection() -> Value {
    json!({
        "runtimeVariant":{"type":"string"},
        "provider":{"type":"string"},
        "model":{"type":"string"},
        "reasoning":{"type":"string"},
        "fast":{"type":"boolean"},
        "permissions":{"type":"string","enum":["full-access"]},
    })
}

/// How a selection is named on the call itself.
fn described_selection() -> Value {
    json!({
        "runtimeVariant":{"type":"string"},
        "provider":{"type":"string","description":"Provider id from list_agents; omit for auto-rank."},
        "model":{"type":"string","description":"Model id from get_agent; omit for provider default."},
        "reasoning":{"type":"string","description":"Reasoning level from get_agent."},
        "fast":{"type":"boolean","description":"Enable Fast when supported."},
        "permissions":{"type":"string","enum":["full-access"],"description":"A worker never gets more than this thread has."},
    })
}

fn tags() -> Value {
    json!({"type":"array","minItems":1,"maxItems":5,"uniqueItems":true,
        "items":{"type":"string","minLength":1,"maxLength":32}})
}

fn task_tags() -> Value {
    let mut tags = tags();
    tags["description"] =
        json!("1-5 task tags (e.g. frontend, backend, review, testing, research, refactor, docs).");
    tags
}

fn fallbacks() -> Value {
    json!({"type":"array","maxItems":3,"description":"Ordered fallback selections.",
        "items":{"type":"object","required":["provider"],"properties":selection()}})
}

fn retry_on() -> Value {
    json!({"type":"string","enum":["startup","any-failure"],
        "description":"Retry startup failures only (default) or any failure."})
}

fn nested_task() -> Value {
    Value::Object(object(&[
        selection(),
        json!({
            "role":{"type":"string"},
            "user_requested":{"type":"boolean"},
            "fresh_session":{"type":"boolean"},
            "prompt":{"type":"string"},
            "result_mode":{"type":"string","enum":["compact"]},
            "tags":tags(),
            "name":{"type":"string"},
            "fallbacks":fallbacks(),
            "retry_on":retry_on(),
        }),
    ]))
}

fn output_mode() -> Value {
    json!({"output_mode":{"type":"string","enum":["quiet","progress"],
        "description":"quiet (default) omits worker narration; progress restores it."}})
}

fn full_output() -> Value {
    json!({"full_output":{"type":"boolean","description":"Return full accumulated output instead of tail."}})
}

fn after_output() -> Value {
    json!({"after_output_chars":{"type":"integer","minimum":0,
        "description":"Return output produced after this char offset (previous total_output_chars)."}})
}

fn include_trace() -> Value {
    json!({"include_trace":{"type":"boolean","description":"Include bounded selection/fallback trace."}})
}

fn timeout(description: &str) -> Value {
    json!({"timeout_s":{"type":"number","description":description}})
}

fn workflow_schema() -> Value {
    let mut task = object(&[nested_task()]);
    task.extend(object(&[json!({
        "retry_on":{"type":"string","enum":["startup"]},
        "id":{"type":"string"},
        "depends_on":{"type":"array","maxItems":MAX_TASKS,"items":{"type":"string"}},
        "write_scope":{"type":"array","items":{"type":"string"},
            "description":"Owned relative paths ([] = read-only; must not overlap concurrently)."},
    })]));
    schema(
        object(&[
            json!({
                "action":{"type":"string","enum":["start","status","wait","cancel","list"],"default":"start"},
                "workflow_id":{"type":"string","description":"Required for status/wait/cancel."},
                "background":{"type":"boolean","description":"Return immediately instead of waiting."},
            }),
            selection(),
            json!({
                "role":{"type":"string"},
                "user_requested":{"type":"boolean"},
                "tasks":{"type":"array","minItems":1,"maxItems":MAX_TASKS,
                    "items":schema(task, &["id","prompt","write_scope"])},
            }),
            timeout(
                "Max seconds (default/cap 480). On timeout stages keep running; resume with run_workflow action=wait.",
            ),
        ]),
        &[],
    )
}

fn spawn_schema() -> Value {
    schema(
        object(&[
            described_selection(),
            json!({
                "role":{"type":"string","description":"Crew role id when this thread has a crew. The role sets provider, model, reasoning and Fast; omit those."},
                "user_requested":{"type":"boolean","description":"True only when the user explicitly asked for an agent/model outside the crew."},
                "fresh_session":{"type":"boolean","description":"With role: start a fresh session instead of continuing."},
                "prompt":{"type":"string","description":"Self-contained task prompt."},
                "result_mode":{"type":"string","enum":["compact"],"description":"Structured final report instead of narration."},
                "tags":task_tags(),
                "name":{"type":"string","description":"Short action + target describing what this run does."},
                "fallbacks":fallbacks(),
                "retry_on":retry_on(),
                "background":{"type":"boolean","description":"Return run_id immediately instead of waiting; join later with wait_for_agent."},
                "tasks":{"type":"array","minItems":1,"maxItems":MAX_TASKS,
                    "items":{"type":"object","required":["prompt"],"properties":nested_task()}},
            }),
            timeout(WAIT),
            full_output(),
            output_mode(),
        ]),
        &[],
    )
}

/// Name, description and input schema of every tool.
fn catalog() -> Vec<(&'static str, &'static str, Value)> {
    let route = |key: &str| selection()[key].clone();
    vec![
        (
            "spawn_agent",
            "Call only after the user explicitly asked to delegate in this thread; never spawn before it. Spawns one in-chat subagent or parallel tasks=[...] (preferred over poracode.create_thread) and waits by default (background=true returns run_id). With tasks=[...], root provider/model/reasoning/fast/permissions/role/user_requested are batch defaults. This also applies to runtimeVariant.",
            spawn_schema(),
        ),
        (
            "run_workflow",
            "Run a host-scheduled task graph (macOS/Linux only). Validates stages and disjoint write_scope before launch; passes compact reports to dependents. Requires delegation authorization.",
            workflow_schema(),
        ),
        (
            "steer_agent",
            "Continue a completed structured worker (resumes session, returns new run_id) or rarely correct active work for a material blocker. Waits by default; background=true returns after acceptance.",
            schema(
                object(&[
                    json!({
                        "run_id":{"type":"string"},
                        "prompt":{"type":"string","minLength":1},
                        "name":{"type":"string","description":"Task label for a completed worker's next task; omit for live correction."},
                        "background":{"type":"boolean","description":"Return after acceptance instead of waiting."},
                    }),
                    timeout(WAIT),
                    full_output(),
                    output_mode(),
                    after_output(),
                ]),
                &["run_id", "prompt"],
            ),
        ),
        (
            "wait_for_agent",
            "Wait for run_id or run_ids concurrently; pass after_output_chars / after_output_chars_by_run for incremental output. A \"running\" result means the wait call timed out while the child stayed active.",
            schema(
                object(&[
                    json!({
                        "run_id":{"type":"string"},
                        "run_ids":{"type":"array","minItems":1,"maxItems":MAX_TASKS,"items":{"type":"string"}},
                        "after_output_chars_by_run":{"type":"object","additionalProperties":{"type":"integer","minimum":0},"description":"Per-run char offsets keyed by run_id."},
                        "wait_mode":{"type":"string","enum":["all","any"],"default":"all","description":"all waits for every run; any returns when one settles."},
                    }),
                    timeout(WAIT),
                    full_output(),
                    output_mode(),
                    after_output(),
                    include_trace(),
                ]),
                &[],
            ),
        ),
        (
            "cancel",
            "Interrupt and dispose a running subagent by run_id. Never cancel solely because a wait timed out.",
            schema(object(&[json!({"run_id":{"type":"string"}})]), &["run_id"]),
        ),
        (
            "crew_instructions",
            "Return this thread's current crew roster, each role's purpose, and the full delegation rules, resolved at call time. Call it before the first delegation of a session, when unsure of the current roster, after any crew change, and when a spawn is refused or a role seems missing.",
            schema(Map::new(), &[]),
        ),
        (
            "list_agents",
            "List ranked providers (and crew roles if active). Skip when the provider is already known.",
            schema(object(&[json!({"tags":task_tags()})]), &[]),
        ),
        (
            "get_agent",
            "Get one provider's models, reasoning, Fast, and permission options by ID. Pass model to narrow.",
            schema(
                object(&[json!({
                    "id":{"type":"string","description":"Provider ID."},
                    "runtimeVariant":{"type":"string"},
                    "model":{"type":"string","description":"Optional exact model filter."},
                    "tags":tags(),
                })]),
                &["id"],
            ),
        ),
        (
            "list_routing_preferences",
            "List persistent user-pinned task-tag routes.",
            schema(Map::new(), &[]),
        ),
        (
            "set_routing_preference",
            "Save a persistent route for an exact task-tag set when the user asks.",
            schema(
                object(&[json!({
                    "tags":tags(),
                    "provider":route("provider"),
                    "model":route("model"),
                    "runtimeVariant":route("runtimeVariant"),
                    "reasoning":route("reasoning"),
                    "fast":route("fast"),
                    "fallbacks":{"type":"array","maxItems":3,"items":{"type":"object","required":["provider"],"properties":{
                        "provider":{"type":"string"},"model":{"type":"string"},"runtimeVariant":{"type":"string"},
                        "reasoning":{"type":"string"},"fast":{"type":"boolean"}}}},
                    "retry_on":{"type":"string","enum":["startup","any-failure"]},
                })]),
                &["tags", "provider"],
            ),
        ),
        (
            "remove_routing_preference",
            "Remove a persistent route for an exact task-tag set.",
            schema(object(&[json!({"tags":tags()})]), &["tags"]),
        ),
        (
            "get_status",
            "Check a subagent without blocking. Pass after_output_chars for incremental output.",
            schema(
                object(&[
                    json!({"run_id":{"type":"string"}}),
                    full_output(),
                    output_mode(),
                    after_output(),
                    include_trace(),
                ]),
                &["run_id"],
            ),
        ),
        (
            "list_runs",
            "List this parent thread's subagent runs (pass include_capacity=true for slot counts).",
            schema(
                object(&[json!({"include_capacity":{"type":"boolean"}})]),
                &[],
            ),
        ),
    ]
}

pub(crate) fn tools_list(disabled: &[String]) -> Value {
    let tools: Vec<_> = catalog()
        .into_iter()
        .filter(|(name, _, _)| !disabled_tool(name, disabled))
        .map(|(name, description, schema)| {
            let read_only = READ_ONLY.contains(&name);
            json!({
                "name": name,
                "description": description,
                "inputSchema": schema,
                "annotations": {
                    "readOnlyHint": read_only,
                    "destructiveHint": DESTRUCTIVE.contains(&name),
                    "idempotentHint": read_only || ROUTING_WRITES.contains(&name),
                    "openWorldHint": OPEN_WORLD.contains(&name),
                }
            })
        })
        .collect();
    json!({"tools":tools})
}
