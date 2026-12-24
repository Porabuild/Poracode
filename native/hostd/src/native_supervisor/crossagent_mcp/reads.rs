//! `wait_for_agent`, `get_status`, `list_runs` and `cancel`.

use std::collections::HashSet;
use std::time::Duration;

use serde_json::{Value, json};

use super::{CrossagentContext, error, result, run_result};
use crate::native_supervisor::crossagent_report::{read_options, report};
use crate::native_supervisor::subagent_runs::SubagentRuns;

/// Most output one answer carries, across its runs.
const ANSWER_BUDGET: usize = 65_536;
const MAX_WAIT_SECONDS: f64 = 480.0;

/// `timeout_s`, or the names callers guess for it. Never longer than the
/// parent's `cap`, past which its agent no longer reads the answer.
pub(super) fn wait_timeout(args: &Value, cap: Option<Duration>) -> Duration {
    let number = |key: &str| args[key].as_f64().filter(|n| n.is_finite());
    let seconds = number("timeout_s")
        .or_else(|| number("timeout_seconds"))
        .or_else(|| number("timeout_ms").map(|ms| ms / 1000.0))
        .unwrap_or(MAX_WAIT_SECONDS);
    let wait = Duration::from_secs_f64(seconds.clamp(0.0, MAX_WAIT_SECONDS));
    cap.map_or(wait, |cap| wait.min(cap))
}

fn read(
    context: &CrossagentContext<'_>,
    parent: &str,
    id: &str,
    args: &Value,
    budget: usize,
) -> Result<Value, String> {
    let options = read_options(args, Some(id))?;
    let run = context
        .registry
        .run(id)
        .filter(|run| run.parent_thread_id() == parent)
        .ok_or("Unable to wait for the requested runs.")?;
    let record = context.runs.and_then(|runs| runs.record(parent, id));
    let pending = context
        .runs
        .map_or(0, |runs| runs.pending_requests(parent, id));
    Ok(report(&run, record.as_ref(), pending, options, budget))
}

/// Wait for runs and report each.
pub(super) fn joined(
    context: &CrossagentContext<'_>,
    runs: &SubagentRuns,
    parent: &str,
    ids: &[String],
    args: &Value,
) -> Result<Vec<Value>, String> {
    let any = match args["wait_mode"].as_str() {
        None | Some("all") => false,
        Some("any") => true,
        _ => return Err("wait_mode must be all or any".into()),
    };
    read_options(args, None)?;
    let timeout = wait_timeout(args, runs.blocking_call_cap(parent));
    runs.wait(parent, ids, timeout, any)
        .map_err(|_| "Unable to wait for the requested runs.")?;
    let budget = ANSWER_BUDGET / ids.len().max(1);
    ids.iter()
        .map(|id| read(context, parent, id, args, budget))
        .collect()
}

fn run_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty() && s.len() <= 128)
}

pub(super) fn wait(args: &Value, parent: &str, context: &CrossagentContext<'_>) -> Value {
    let Some(runs) = context.runs else {
        return error("Delegation is unavailable for this parent.");
    };
    if args.get("run_id").is_some() && args.get("run_ids").is_some() {
        return error("Pass either run_id or run_ids, not both.");
    }
    let ids: Vec<String> = if let Some(values) = args["run_ids"].as_array() {
        if values.is_empty() || values.len() > context.registry.limits().max_active_per_parent {
            return error("Invalid run_ids.");
        }
        let Some(ids) = values
            .iter()
            .map(|value| run_id(value).map(str::to_owned))
            .collect::<Option<Vec<_>>>()
        else {
            return error("Invalid run_ids.");
        };
        ids
    } else if let Some(id) = run_id(&args["run_id"]) {
        vec![id.to_owned()]
    } else {
        return error("run_id is required");
    };
    if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return error("Duplicate run_ids.");
    }
    match joined(context, runs, parent, &ids, args) {
        Ok(mut values) if args.get("run_ids").is_none() => {
            run_result(values.pop().unwrap_or(Value::Null))
        }
        Ok(values) => run_result(json!(values)),
        Err(message) => error(&message),
    }
}

pub(super) fn get_status(args: &Value, parent: &str, context: &CrossagentContext<'_>) -> Value {
    let Some(id) = run_id(&args["run_id"]) else {
        return error("run_id is required");
    };
    let options = match read_options(args, Some(id)) {
        Ok(options) => options,
        Err(message) => return error(&message),
    };
    let Some(run) = context
        .registry
        .run(id)
        .filter(|run| run.parent_thread_id() == parent)
    else {
        return result(json!({"status":"failed","output":format!("Unknown run_id: {id}")}));
    };
    if run.transcript_truncated() && (options.full || args.get("after_output_chars").is_some()) {
        return error("Complete output is no longer retained.");
    }
    match read(context, parent, id, args, ANSWER_BUDGET) {
        Ok(mut value) => {
            if let Some(value) = value.as_object_mut() {
                value.remove("run_id");
            }
            run_result(value)
        }
        Err(message) => error(&message),
    }
}

pub(super) fn list_runs(args: &Value, parent: &str, context: &CrossagentContext<'_>) -> Value {
    let registry = context.registry;
    let runs: Vec<Value> = registry
        .summaries_for_parent(parent)
        .into_iter()
        .map(|run| {
            let role = context
                .runs
                .and_then(|runs| runs.record(parent, &run.run_id))
                .and_then(|record| record.spec.role.map(|role| role.id));
            let mut value =
                json!({"run_id":run.run_id,"name":run.label,"status":run.status.as_str()});
            if let Some(role) = role {
                value["role"] = json!(role);
            }
            value
        })
        .collect();
    if args["include_capacity"] == true {
        let running = registry.active_count_for_parent(parent);
        let limit = registry.limits().max_active_per_parent;
        result(
            json!({"runs":runs,"capacity":{"running":running,"limit":limit,"available_slots":limit.saturating_sub(running)}}),
        )
    } else {
        result(json!(runs))
    }
}

pub(super) fn cancel(args: &Value, parent: &str, context: &CrossagentContext<'_>) -> Value {
    let Some(runs) = context.runs else {
        return error("Delegation is unavailable for this parent.");
    };
    let Some(id) = run_id(&args["run_id"]) else {
        return error("run_id is required");
    };
    match runs.cancel(parent, id) {
        Ok(()) => result(json!({"ok":true})),
        Err(_) => error("Unable to cancel the requested run."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wait_never_outlasts_the_parents_declared_limit() {
        let cap = Some(Duration::from_secs(90));
        for (args, capped, uncapped) in [
            (json!({}), 90, 480),
            (json!({"timeout_s": 300}), 90, 300),
            (json!({"timeout_ms": 600_000}), 90, 480),
            (json!({"timeout_seconds": 30}), 30, 30),
        ] {
            assert_eq!(wait_timeout(&args, cap).as_secs(), capped, "{args}");
            assert_eq!(wait_timeout(&args, None).as_secs(), uncapped, "{args}");
        }
    }
}
