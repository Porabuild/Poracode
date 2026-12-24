//! A crew role keeps one helper conversation: a new task for a role whose
//! latest run completed on the same configured option continues that session.
//! Also the role's limit on how many of its runs work at once.

use std::collections::BTreeMap;

use poracode_supervisor::SubagentRunStatus;
use serde_json::{Value, json};

use super::crossagent_spawn::{Delegation, Target};
use super::subagent_runs::{Finished, Provenance, SubagentRuns};

const FRESH_HELPER: &str = "Use spawn_agent with the current role, fresh_session=true and a self-contained task brief; the fresh helper uses the role's currently available model, settings and context. This worker's conversation was not changed.";

/// Why an earlier session cannot take a role's next task.
#[derive(Debug)]
pub(crate) enum Refusal {
    /// The role now names another agent; a fresh helper is the normal answer.
    Changed(String),
    /// The agent the session runs on cannot be served any more. Starting a
    /// different helper silently would lose what the session knows.
    Unavailable(String),
}

impl Refusal {
    pub(crate) fn message(self) -> String {
        match self {
            Self::Changed(message) | Self::Unavailable(message) => message,
        }
    }
}

/// A task to run in an earlier run's session.
pub(crate) struct Continuation {
    pub(crate) delegation: Delegation,
    pub(crate) from: String,
    /// To give back when the continuation does not start.
    pub(crate) finished: Finished,
}

/// Which agent a configured option names; reasoning and Fast may change.
fn identity(option: &Value) -> [&Value; 4] {
    [
        &option["provider"],
        &option["model"],
        &option["runtimeVariant"],
        &option["contextSize"],
    ]
}

fn named(option: &Value) -> String {
    let mut name = format!(
        "{}/{}",
        option["provider"].as_str().unwrap_or_default(),
        option["model"].as_str().unwrap_or_default()
    );
    if let Some(size) = option["contextSize"].as_str() {
        name.push('/');
        name.push_str(size);
    }
    name
}

/// Refuse more runs of a role than it may have working at once.
pub(crate) fn check_role_limits(
    runs: &SubagentRuns,
    parent: &str,
    requests: &[Delegation],
) -> Result<(), String> {
    let mut roles = BTreeMap::new();
    for role in requests.iter().filter_map(|request| request.role.as_ref()) {
        roles.entry(&role.id).or_insert((role, 0_usize)).1 += 1;
    }
    for (role, asked) in roles.into_values() {
        let limit = usize::try_from(role.parallel).unwrap_or(usize::MAX);
        if asked > limit {
            return Err(format!(
                "Role {} allows {limit} run(s) at once; this call asked for {asked}.",
                role.label
            ));
        }
        let running = runs.role_running(parent, &role.id);
        if running + asked > limit {
            return Err(format!(
                "Role {} allows {limit} run(s) at once and {running} are running. Wait for one to finish.",
                role.label
            ));
        }
    }
    Ok(())
}

/// The latest run of a task's role, when it completed and nothing followed it.
pub(crate) fn latest_role_run(
    runs: &SubagentRuns,
    parent: &str,
    fresh: &Delegation,
) -> Option<String> {
    let role = fresh.spec.role.as_ref()?;
    let mut list = runs.role_runs(parent, &role.id);
    if list.iter().any(|(_, status, _)| !status.is_terminal()) {
        return None;
    }
    let (id, status, record) = list.pop()?;
    (status == SubagentRunStatus::Completed && record.continued_by.is_none()).then_some(id)
}

/// The turn that gives `fresh`'s task to the session of run `id`. `None` when
/// that run left no session to pick up.
pub(crate) fn continuation(
    runs: &SubagentRuns,
    parent: &str,
    id: &str,
    fresh: &Delegation,
) -> Result<Option<Continuation>, Refusal> {
    let Some(record) = runs.record(parent, id) else {
        return Ok(None);
    };
    let (Some(original), Some(current)) = (record.spec.role.as_ref(), fresh.spec.role.as_ref())
    else {
        return Ok(None);
    };
    let winner = original.options.get(record.winner()).copied();
    let (Some(winner), Some(primary), Some(now_primary)) = (
        winner,
        original.configured.first(),
        current.configured.first(),
    ) else {
        return Ok(None);
    };
    let Some(winning) = original.configured.get(winner) else {
        return Ok(None);
    };
    if identity(primary) != identity(now_primary) {
        return Err(Refusal::Changed(format!(
            "Crew role {} changed provider, model or context length (original {}; current {}; active worker {}). {FRESH_HELPER}",
            current.id,
            named(primary),
            named(now_primary),
            named(winning),
        )));
    }
    let matching = |options: &[Value]| -> Vec<usize> {
        (0..options.len())
            .filter(|index| identity(&options[*index]) == identity(winning))
            .collect()
    };
    let before = matching(&original.configured);
    let after = matching(&current.configured);
    if before.len() != after.len() {
        return Err(Refusal::Changed(format!(
            "Crew role {} duplicate/equivalent configured option count for {} changed (original {}, current {}); automatic remapping/continuation is refused. {FRESH_HELPER}",
            current.id,
            named(winning),
            before.len(),
            after.len(),
        )));
    }
    let Some(active) = before
        .iter()
        .position(|index| *index == winner)
        .and_then(|ordinal| after.get(ordinal))
        .copied()
    else {
        return Ok(None);
    };
    let Some(finished) = runs.take_finished(parent, id) else {
        return Ok(None);
    };
    let Some(target) = current
        .options
        .iter()
        .position(|index| *index == active)
        .and_then(|position| fresh.targets.get(position))
    else {
        runs.restore_finished(id, finished);
        return Err(Refusal::Unavailable(format!(
            "Crew role {} cannot continue {}: the current configuration rejects the winning selection. {FRESH_HELPER}",
            current.id,
            named(winning),
        )));
    };
    let agent = Target {
        effort: target.effort.clone(),
        fast: target.fast,
        ..finished.agent.clone()
    };
    let mut delegation = fresh.clone();
    delegation.targets = vec![agent];
    delegation.retry_any = false;
    delegation.resume = Some(finished.session.clone());
    delegation.crew_update = true;
    delegation.remember = None;
    if delegation.name.is_none() {
        delegation.label.clone_from(&finished.label);
    }
    delegation.spec.compact |= record.spec.compact;
    let mut provenance = Provenance::default();
    provenance
        .selection
        .insert("source".into(), json!("continuation"));
    delegation.spec.provenance = provenance;
    if let Some(role) = delegation.spec.role.as_mut() {
        role.options = vec![active];
    }
    Ok(Some(Continuation {
        delegation,
        from: id.to_owned(),
        finished,
    }))
}
