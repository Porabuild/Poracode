//! `run_workflow`.

use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use serde_json::Value;

use super::reads::wait_timeout;
use super::{CrossagentContext, error, result, with_instruction};
use crate::native_supervisor::crossagent_workflow::{self, Launch, UNSUPPORTED, Workflows};

const PENDING: &str = "A workflow worker needs input or approval. Attend to its pending request before waiting again; do not resend the task or steer it.";
const WAIT_AGAIN: &str = "Call crossagents.run_workflow with action=\"wait\" and this workflow_id. Do not poll status just because stages are still running. Do not end the turn expecting a completion notification.";

/// What `run_workflow` needs from the host for one parent.
pub(crate) struct WorkflowHost<'a> {
    pub(crate) workflows: &'a Arc<Workflows>,
    /// Turns true when the parent's turn is stopped or the parent closes.
    pub(crate) revoked: Arc<AtomicBool>,
    pub(crate) launcher: &'a dyn Fn() -> Launch,
    /// Whether this host and parent can release write ownership reliably.
    pub(crate) supported: bool,
}

fn snapshot_result(snapshot: Value) -> Value {
    let pending = snapshot["tasks"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|task| task["pending_requests"].as_u64().is_some_and(|n| n > 0));
    let instruction = if pending {
        Some(PENDING)
    } else if snapshot["status"] == "running" {
        Some(WAIT_AGAIN)
    } else {
        None
    };
    with_instruction(snapshot, instruction)
}

pub(super) fn call(
    args: &Value,
    parent: &str,
    context: &CrossagentContext<'_>,
    catalog: &dyn Fn(&[String]) -> Value,
) -> Value {
    let Some(host) = &context.workflows else {
        return error("Delegation is unavailable for this parent.");
    };
    let action = match args.get("action") {
        None => "start",
        Some(action) => action.as_str().unwrap_or_default(),
    };
    if !matches!(action, "start" | "status" | "wait" | "cancel" | "list") {
        return error("Unknown workflow action");
    }
    let workflows = host.workflows;
    let cap = context.runs.and_then(|runs| runs.blocking_call_cap(parent));
    if action != "start" {
        if args.get("tasks").is_some() {
            return error("tasks are only accepted for workflow start");
        }
        if action == "list" {
            return result(workflows.list(parent));
        }
        let Some(id) = args["workflow_id"].as_str().filter(|id| !id.is_empty()) else {
            return error("workflow_id is required");
        };
        let snapshot = match action {
            "cancel" => workflows.cancel(parent, id).map(result),
            "wait" => workflows
                .wait(parent, id, wait_timeout(args, cap))
                .map(snapshot_result),
            _ => workflows.status(parent, id).map(result),
        };
        return snapshot.unwrap_or_else(|message| error(&message));
    }
    if args.get("workflow_id").is_some() {
        return error("workflow_id is not accepted for start");
    }
    if !host.supported {
        return error(UNSUPPORTED);
    }
    let started = (|| {
        let options = args.as_object().ok_or("Invalid delegation options.")?;
        let stages = crossagent_workflow::plan(options, catalog, context.crew)?;
        let chosen = crossagent_workflow::remembered(&stages);
        let id = workflows.start(parent, stages, Arc::clone(&host.revoked), (host.launcher)())?;
        if let Some(preferences) = context.preferences
            && let Err(message) = preferences.remember(&chosen)
        {
            eprintln!("[hostd] delegation choice was not saved: {message}");
        }
        if args["background"] == true {
            workflows.status(parent, &id)
        } else {
            workflows.wait(parent, &id, wait_timeout(args, cap))
        }
    })();
    match started {
        Ok(snapshot) => snapshot_result(snapshot),
        Err(message) => error(&message),
    }
}
