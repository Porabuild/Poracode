//! Reverting a Codex conversation. The app-server forks a thread at a turn it
//! names; only servers without `thread/fork` still drop a count of turns.

use super::*;

type Client = CodexClient<ExecdPipeReader, ExecdPipeWriter>;

/// Parameters for a new thread with the settings the current one runs under.
pub(super) fn codex_start_params(
    applied: &CodexThreadResumeParams,
    cwd: &str,
) -> CodexThreadStartParams {
    CodexThreadStartParams {
        model: applied.model.clone(),
        approval_policy: applied.approval_policy.clone(),
        approvals_reviewer: applied.approvals_reviewer.clone(),
        sandbox: applied.sandbox.clone(),
        config: applied.config.clone(),
        ..CodexThreadStartParams::new(cwd)
    }
}

/// Where dropping the newest `num_turns` turns lands, as absolute ids so that
/// applying it again cannot drop more. This is the stored anchor's `data`.
pub(super) fn plan_codex_revert(
    client: &mut Client,
    thread_id: &str,
    num_turns: u64,
) -> Result<Value, String> {
    let turns = client
        .recent_turn_ids(thread_id, num_turns.saturating_add(1))
        .map_err(|error| error.to_string())?;
    let retained = usize::try_from(num_turns)
        .ok()
        .and_then(|index| turns.get(index));
    Ok(match retained {
        Some(turn) => json!({
            "variant": "fork", "sourceThreadId": thread_id,
            "lastTurnId": turn, "numTurns": num_turns,
        }),
        None => json!({
            "variant": "empty", "sourceThreadId": thread_id, "numTurns": num_turns,
        }),
    })
}

/// Applies a planned revert. Returns the thread that now holds the
/// conversation when it is not `thread_id`.
pub(super) fn apply_codex_revert(
    client: &mut Client,
    thread_id: &str,
    applied: &CodexThreadResumeParams,
    target: &Value,
) -> Result<Option<String>, String> {
    let text = |key: &str| {
        target[key]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or_else(|| format!("Codex revert anchor is missing its {key}"))
    };
    if target["variant"] == "empty" {
        let cwd = applied.cwd.as_deref().unwrap_or_default();
        return client
            .thread_start(&codex_start_params(applied, cwd))
            .map(|outcome| Some(outcome.thread_id))
            .map_err(|error| error.to_string());
    }
    let source = text("sourceThreadId")?;
    let mut params = applied.clone();
    params.thread_id = source.to_owned();
    match client.thread_fork(&params, text("lastTurnId")?) {
        Ok(outcome) => Ok(Some(outcome.thread_id)),
        Err(error) if error.is_unsupported_request() && source == thread_id => {
            let num_turns = target["numTurns"]
                .as_u64()
                .ok_or_else(|| "Codex revert anchor is missing its numTurns".to_owned())?;
            match client.thread_rollback(thread_id, num_turns) {
                Ok(_) => Ok(None),
                Err(error) if error.is_unsupported_request() => Err(
                    "Codex cannot roll back this thread because neither thread/fork nor thread/rollback is supported."
                        .to_owned(),
                ),
                Err(error) => Err(error.to_string()),
            }
        }
        Err(error) => Err(error.to_string()),
    }
}
