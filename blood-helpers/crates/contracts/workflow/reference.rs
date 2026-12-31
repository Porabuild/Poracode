// Test-only adapter over the unmodified public supervisor library.
use poracode_supervisor::sidecar::{SidecarContextUsage, SidecarUsage};
use poracode_supervisor::skills_scanner::{frontmatter_fields, scan_skill_root_page};
use poracode_supervisor::workflow_dag::validate_workflow_definition;
use poracode_supervisor::{
    McpToolFilterPolicy, SidecarEvent, SidecarLifecycle, SidecarPolicy, SidecarRequest,
    SubagentRegistry, SubagentRegistryLimits, SubagentRun, SubagentRunStatus, WorkflowDag,
    WorkflowExecution, WorkflowStageSpec, scan_skills,
};
use serde_json::{Value, json};
use std::path::Path;

fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn count(v: &Value) -> usize {
    v.as_u64().unwrap_or_default() as usize
}

fn strings(v: &Value) -> Vec<String> {
    list(v).iter().map(|s| text(s).to_owned()).collect()
}

fn graph(input: &Value) -> Value {
    let Ok(stages) = serde_json::from_value::<Vec<WorkflowStageSpec>>(input["stages"].clone())
    else {
        return json!({"error":"invalid stage"});
    };
    if let Some(modes) = input.get("retries") {
        return json!(validate_workflow_definition(stages, &strings(modes)).err());
    }
    let dag = match WorkflowDag::new(stages) {
        Ok(dag) => dag,
        Err(error) => return json!({"error":error.to_string()}),
    };
    let mut run = WorkflowExecution::new(dag);
    let mut trace = Vec::new();
    for step in list(&input["steps"]) {
        let id = text(&step[1]);
        let result = match text(&step[0]) {
            "run" => run.mark_running(id),
            "complete" => run.mark_completed(id),
            "fail" => run.mark_failed(id),
            _ => Ok(()),
        };
        let ready: Vec<_> = run
            .ready_stages(count(&step[2]))
            .into_iter()
            .map(|stage| &stage.id)
            .collect();
        trace.push(json!({
            "error":result.err().map(|e| e.to_string()),
            "ready":ready, "states":run.statuses(), "done":run.is_finished()
        }));
    }
    Value::Array(trace)
}

fn lifecycle(input: &Value) -> Value {
    let policy = SidecarPolicy::new(
        input["idle"].as_u64().unwrap_or(60000),
        input["limit"].as_u64().unwrap_or(256) as usize,
    );
    let mut life = SidecarLifecycle::new(policy);
    let mut trace = Vec::new();
    for step in list(&input["steps"]) {
        let now = step[1].as_u64().unwrap_or_default();
        let result = match text(&step[0]) {
            "start" => life.begin_start(),
            "ready" => life.mark_ready(now),
            "begin" => life.begin_session(),
            "end" => life.end_session(now),
            "drain" => life.begin_drain(),
            "stop" => life.mark_stopped(),
            _ => Ok(()),
        };
        trace.push(json!({
            "error":result.err().map(|e| e.to_string()),
            "state":life.state().as_str(), "active":life.active_sessions(),
            "remaining":life.idle_remaining_ms(now), "reap":life.should_reap_idle(now)
        }));
    }
    Value::Array(trace)
}

fn snapshot(run: &SubagentRun) -> Value {
    json!({
        "id":run.run_id(), "parent":run.parent_thread_id(), "child":run.child_thread_id(),
        "label":run.label(), "status":run.status().as_str(), "tail":run.transcript_tail(),
        "truncated":run.transcript_truncated(), "sequence":run.sequence(), "collected":run.collected()
    })
}

fn children(input: &Value) -> Value {
    let limits = &input["limits"];
    let registry = SubagentRegistry::new(SubagentRegistryLimits::new(
        count(&limits[0]),
        count(&limits[1]),
        count(&limits[2]),
    ));
    let mut trace = Vec::new();
    for step in list(&input["steps"]) {
        let id = text(&step[1]);
        let result = match text(&step[0]) {
            "register" => registry.register(text(&step[2]), id, text(&step[3]), text(&step[4])),
            "append" => registry.append_transcript(id, text(&step[2])),
            "replace" => {
                registry.replace_transcript(id, count(&step[2]), count(&step[3]), text(&step[4]))
            }
            "settle" => registry.settle(
                id,
                match text(&step[2]) {
                    "completed" => SubagentRunStatus::Completed,
                    "failed" => SubagentRunStatus::Failed,
                    "cancelled" => SubagentRunStatus::Cancelled,
                    _ => SubagentRunStatus::Running,
                },
            ),
            "tail" => {
                trace.push(json!(
                    registry
                        .run_tail(id, count(&step[2]))
                        .as_ref()
                        .map(snapshot)
                ));
                continue;
            }
            "collect" => {
                trace.push(json!(registry.mark_collected(id)));
                continue;
            }
            "close" => {
                trace.push(json!(registry.remove_parent(id)));
                continue;
            }
            _ => {
                let runs: Vec<_> = registry.runs_for_parent(id).iter().map(snapshot).collect();
                trace.push(json!({
                    "runs":runs, "active":registry.active_count_for_parent(id),
                    "settled":registry.settled_count_for_parent(id), "total":registry.len()
                }));
                continue;
            }
        };
        trace.push(json!(result.err().map(|e| e.to_string())));
    }
    Value::Array(trace)
}

pub fn run(input: &Value) -> Value {
    let line = text(&input["line"]);
    match text(&input["op"]) {
        "graph" => graph(input),
        "children" => children(input),
        "filter" => {
            let policy =
                McpToolFilterPolicy::new(strings(&input["allow"]), strings(&input["deny"]));
            let matches: Vec<_> = list(&input["names"])
                .iter()
                .map(|name| policy.is_allowed(text(name)))
                .collect();
            json!(matches)
        }
        "lifecycle" => lifecycle(input),
        "request" => match SidecarRequest::parse_line(line) {
            Ok(request) => json!({"line":request.to_line().ok(), "debug":format!("{request:?}")}),
            Err(error) => json!({"error":error.to_string()}),
        },
        "event" => match SidecarEvent::parse_line(line) {
            Ok(event) => json!({"line":event.to_line().ok()}),
            Err(error) => json!({"error":error.to_string()}),
        },
        "usage" => json!(serde_json::from_str::<SidecarUsage>(line).ok()),
        "context" => json!(serde_json::from_str::<SidecarContextUsage>(line).ok()),
        "fields" => json!(frontmatter_fields(line)),
        "scan" => {
            let skills: Vec<_> = scan_skills(&strings(&input["roots"]))
                .into_iter()
                .map(|s| json!({"name":s.name,"description":s.description,"path":s.path}))
                .collect();
            json!(skills)
        }
        "page" => json!(
            scan_skill_root_page(
                Path::new(text(&input["root"])),
                count(&input["offset"]),
                count(&input["limit"])
            )
            .ok()
        ),
        _ => Value::Null,
    }
}
