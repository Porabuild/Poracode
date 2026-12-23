//! `spawn_agent` and `steer_agent`.

use serde_json::{Value, json};

use super::reads::joined;
use super::{CrossagentContext, WAIT_AGAIN, error, run_result, with_instruction};
use crate::native_supervisor::crossagent_continue::{
    Continuation, Refusal, check_role_limits, continuation, latest_role_run,
};
use crate::native_supervisor::crossagent_report::read_options;
use crate::native_supervisor::crossagent_spawn::{self, Delegation};
use crate::native_supervisor::subagent_runs::SubagentRuns;

const UNAVAILABLE: &str = "Delegation is unavailable for this parent.";

/// Start a continuation, giving its session back when it does not start.
fn resume(
    context: &CrossagentContext<'_>,
    runs: &SubagentRuns,
    next: Continuation,
) -> Result<(String, String), String> {
    let delegate = context.delegate.ok_or(UNAVAILABLE)?;
    let started = delegate(std::slice::from_ref(&next.delegation)).and_then(|mut ids| {
        ids.pop()
            .ok_or("The continuation did not start.".to_owned())
    });
    match started {
        Ok(id) => {
            runs.mark_continued(&next.from, &id);
            Ok((id, next.from))
        }
        Err(message) => {
            runs.restore_finished(&next.from, next.finished);
            Err(message)
        }
    }
}

pub(super) fn spawn(
    args: &Value,
    parent: &str,
    context: &CrossagentContext<'_>,
    catalog: &dyn Fn(&[String]) -> Value,
) -> Value {
    let (Some(runs), Some(delegate)) = (context.runs, context.delegate) else {
        return error(UNAVAILABLE);
    };
    let started = (|| -> Result<(Vec<String>, Option<String>), String> {
        // Read options are refused before anything starts.
        read_options(args, None)?;
        let requests = crossagent_spawn::plan(args, catalog, context.crew)?;
        check_role_limits(runs, parent, &requests)?;
        // A role reuses its helper's session unless the lead asks for a fresh
        // one. Tasks of a batch always start fresh.
        if args.get("tasks").is_none()
            && let [request] = requests.as_slice()
            && !request.fresh_session
            && let Some(latest) = latest_role_run(runs, parent, request)
        {
            match continuation(runs, parent, &latest, request) {
                Ok(Some(next)) => {
                    let (id, from) = resume(context, runs, next)?;
                    return Ok((vec![id], Some(from)));
                }
                Ok(None) | Err(Refusal::Changed(_)) => {}
                Err(refusal) => return Err(refusal.message()),
            }
        }
        let ids = delegate(&requests)?;
        remember(context, &requests);
        Ok((ids, None))
    })();
    let (ids, continued) = match started {
        Ok(started) => started,
        Err(message) => return error(&message),
    };
    let mut values: Vec<Value> = if args["background"] == true {
        ids.iter()
            .map(|id| json!({"run_id":id,"status":"running","output":""}))
            .collect()
    } else {
        match joined(context, runs, parent, &ids, args) {
            Ok(values) => values,
            Err(message) => return error(&message),
        }
    };
    if args.get("tasks").is_some() {
        return run_result(json!(values));
    }
    let mut value = values.pop().unwrap_or(Value::Null);
    if let Some(from) = continued {
        value["continued_from"] = json!(from);
    }
    run_result(value)
}

/// Count the agents the lead named. Losing the count does not fail the spawn.
fn remember(context: &CrossagentContext<'_>, requests: &[Delegation]) {
    let chosen: Vec<Value> = requests
        .iter()
        .filter_map(|request| request.remember.clone())
        .collect();
    if let Some(preferences) = context.preferences
        && let Err(message) = preferences.remember(&chosen)
    {
        eprintln!("[hostd] delegation choice was not saved: {message}");
    }
}

/// The turn a finished crew run continues with under its role's current
/// settings. `None` when the run filled no role this thread still has.
fn role_turn(
    context: &CrossagentContext<'_>,
    runs: &SubagentRuns,
    parent: &str,
    id: &str,
    prompt: &str,
    name: Option<&str>,
    catalog: &dyn Fn(&[String]) -> Value,
) -> Result<Option<Continuation>, String> {
    let (Some(crew), Some(record)) = (context.crew, runs.record(parent, id)) else {
        return Ok(None);
    };
    if let Some(next) = &record.continued_by {
        return Err(format!(
            "This worker already continued as run_id {next}; use that run_id"
        ));
    }
    let Some(role) = &record.spec.role else {
        return Ok(None);
    };
    let mut args = json!({"role":role.id,"prompt":prompt});
    if let Some(name) = name {
        args["name"] = json!(name);
    }
    let fresh = crossagent_spawn::plan(&args, catalog, Some(crew))?
        .pop()
        .ok_or("The continuation did not start.")?;
    continuation(runs, parent, id, &fresh).map_err(|refusal| refusal.message())
}

pub(super) fn steer(
    args: &Value,
    parent: &str,
    context: &CrossagentContext<'_>,
    catalog: &dyn Fn(&[String]) -> Value,
) -> Value {
    let (Some(runs), Some(steer)) = (context.runs, context.steer) else {
        return error(UNAVAILABLE);
    };
    if args.as_object().is_none_or(|options| {
        options.keys().any(|key| {
            !matches!(
                key.as_str(),
                "run_id"
                    | "prompt"
                    | "name"
                    | "background"
                    | "timeout_s"
                    | "timeout_seconds"
                    | "timeout_ms"
                    | "full_output"
                    | "output_mode"
                    | "after_output_chars"
                    | "include_trace"
            )
        })
    }) {
        return error("Unsupported steering options.");
    }
    let Some(id) = args["run_id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 128)
    else {
        return error("run_id is required");
    };
    let Some(prompt) = args["prompt"].as_str().filter(|s| !s.trim().is_empty()) else {
        return error("prompt must not be empty");
    };
    let name = match args.get("name") {
        None => None,
        Some(value) => match value.as_str().map(str::trim) {
            Some(name) if !name.is_empty() && name.len() <= 256 => Some(name),
            _ => return error("name must be a non-empty string"),
        },
    };
    if prompt.len() > 65_536 {
        return error("Delegation input is too large.");
    }
    // A correction cannot be taken back, so reads are checked first.
    if let Err(message) = read_options(args, None) {
        return error(&message);
    }
    let started = (|| {
        if !runs.is_working(parent, id)
            && let Some(next) = role_turn(context, runs, parent, id, prompt, name, catalog)?
        {
            let (next, from) = resume(context, runs, next)?;
            return Ok((next, Some(from)));
        }
        steer(id, prompt, name)
    })();
    let (next, continued): (String, Option<String>) = match started {
        Ok(started) => started,
        Err(message) => return error(&message),
    };
    if let Some(from) = &continued {
        runs.mark_continued(from, &next);
    }
    let mut value = if args["background"] == true {
        json!({"run_id":next,"status":"accepted"})
    } else {
        // A continuation is a new run, read from its start.
        let mut read = args.clone();
        if continued.is_some()
            && let Some(read) = read.as_object_mut()
        {
            read.remove("after_output_chars");
        }
        match joined(context, runs, parent, std::slice::from_ref(&next), &read) {
            Ok(values) => values.into_iter().next().unwrap_or(Value::Null),
            Err(message) => return error(&message),
        }
    };
    if let Some(continued) = continued {
        value["continued_from"] = json!(continued);
    }
    if args["background"] == true {
        with_instruction(value, Some(WAIT_AGAIN))
    } else {
        run_result(value)
    }
}
