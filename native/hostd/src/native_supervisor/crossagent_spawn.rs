//! What a `spawn_agent` call asks for, checked against the roster and the
//! thread's crew before anything starts.

use serde_json::{Map, Value};

use super::crossagent_crew::{CREW_ONLY_TEXT, Crew, Role};

/// Most tasks one call may start.
const MAX_TASKS: usize = 128;
const MAX_FALLBACKS: usize = 3;
const MAX_PROMPT: usize = 65_536;
/// Options of one task.
const TASK_OPTIONS: &[&str] = &[
    "prompt",
    "name",
    "provider",
    "model",
    "reasoning",
    "fast",
    "permissions",
    "role",
    "user_requested",
    "fallbacks",
    "retry_on",
];
/// Options of the call as a whole.
const CALL_OPTIONS: &[&str] = &["background", "timeout_s", "full_output", "tasks"];
/// Options a batch passes to tasks that do not set their own.
const SHARED_OPTIONS: &[&str] = &[
    "provider",
    "model",
    "reasoning",
    "fast",
    "permissions",
    "role",
    "user_requested",
    "retry_on",
];
const WORKER_BRIEF: &str = "You are a delegated worker. Complete only the assigned scope, do not spawn nested agents, verify once with the narrowest relevant check, and return concise evidence (changed files or file:line findings, exact check commands/results, and any blockers).";

/// One agent a run may be tried on.
#[derive(Clone, Debug)]
pub(crate) struct Target {
    pub(crate) provider: String,
    pub(crate) model: String,
    pub(crate) effort: Option<String>,
    pub(crate) fast: Option<bool>,
    pub(crate) context_size: Option<String>,
}

#[derive(Debug)]
pub(crate) struct RoleBrief {
    pub(crate) label: String,
    brief: Option<String>,
    no_edits: bool,
}

/// One run to start: the agent asked for, then its fallbacks.
#[derive(Debug)]
pub(crate) struct Delegation {
    pub(crate) targets: Vec<Target>,
    /// Try the next target after any failure, not only a failed start.
    pub(crate) retry_any: bool,
    pub(crate) label: String,
    pub(crate) role: Option<RoleBrief>,
    /// The session this run picks up.
    pub(crate) resume: Option<String>,
    task: String,
}

impl Delegation {
    /// More work for a session that already has its instructions.
    pub(crate) fn continuation(agent: Target, label: String, session: String, task: &str) -> Self {
        Self {
            targets: vec![agent],
            retry_any: false,
            label,
            role: None,
            resume: Some(session),
            task: task.to_owned(),
        }
    }

    /// The first message of a worker running `model`.
    pub(crate) fn prompt(&self, model: &str) -> String {
        if self.resume.is_some() {
            return self.task.clone();
        }
        let Some(role) = &self.role else {
            return format!("{WORKER_BRIEF}\n\n{}", self.task);
        };
        let mut text = format!("Delegated role: {}.", role.label);
        if let Some(brief) = &role.brief {
            text.push(' ');
            text.push_str(brief);
            if !brief.ends_with(['.', '!', '?']) {
                text.push('.');
            }
        }
        if role.no_edits {
            text.push_str(" Read-only: do not edit repository files (running checks is fine; write temp logs/screenshots outside the repo); report facts with file:line evidence.");
        }
        text.push_str(" Do not spawn nested agents.");
        text.push_str(if super::crossagent_crew::is_frontier_model(model) {
            " Flag flaws in the task before proceeding."
        } else {
            " Follow the task as written; report blockers instead of expanding scope."
        });
        if !role.no_edits {
            text.push_str(" Verify once at the end with the narrowest relevant check.");
        }
        text.push_str(" Do not commit, push, open PRs, or revert changes you did not make. Return a concise report with exact paths/lines, check commands and pass/fail results, and any blockers.");
        format!("{text}\n\n{}", self.task)
    }
}

/// Every delegation the call asks for. One invalid task starts none.
pub(crate) fn plan(
    args: &Value,
    catalog: &Value,
    crew: Option<&Crew>,
) -> Result<Vec<Delegation>, String> {
    let call = args.as_object().ok_or("Invalid delegation options.")?;
    supported(call, &[TASK_OPTIONS, CALL_OPTIONS])?;
    for (key, valid) in [
        (
            "background",
            call.get("background").is_none_or(Value::is_boolean),
        ),
        (
            "full_output",
            call.get("full_output").is_none_or(Value::is_boolean),
        ),
        (
            "timeout_s",
            call.get("timeout_s").is_none_or(Value::is_number),
        ),
    ] {
        if !valid {
            return Err(format!("Invalid {key}."));
        }
    }
    let ranked = catalog["ranked"]
        .as_array()
        .ok_or("Crossagents catalog is unavailable.")?;
    let Some(tasks) = call.get("tasks") else {
        return Ok(vec![one(call, ranked, crew)?]);
    };
    if call.contains_key("prompt") {
        return Err("Pass either prompt or tasks, not both.".into());
    }
    let tasks = tasks
        .as_array()
        .filter(|tasks| (1..=MAX_TASKS).contains(&tasks.len()))
        .ok_or_else(|| format!("tasks takes 1 to {MAX_TASKS} entries."))?;
    tasks
        .iter()
        .map(|task| {
            let task = task.as_object().ok_or("Each task must be an object.")?;
            supported(task, &[TASK_OPTIONS])?;
            let mut merged: Map<String, Value> = SHARED_OPTIONS
                .iter()
                .filter_map(|key| Some(((*key).to_owned(), call.get(*key)?.clone())))
                .collect();
            merged.extend(task.clone());
            one(&merged, ranked, crew)
        })
        .collect()
}

fn supported(options: &Map<String, Value>, known: &[&[&str]]) -> Result<(), String> {
    let unknown: Vec<&str> = options
        .keys()
        .map(String::as_str)
        .filter(|key| !known.iter().any(|list| list.contains(key)))
        .collect();
    if unknown.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "Unsupported delegation options: {}.",
            unknown.join(", ")
        ))
    }
}

fn text<'a>(options: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>, String> {
    match options.get(key) {
        None => Ok(None),
        Some(value) => value
            .as_str()
            .filter(|value| !value.trim().is_empty() && value.len() <= 256)
            .map(Some)
            .ok_or_else(|| format!("{key} must be a short non-empty string.")),
    }
}

fn flag(options: &Map<String, Value>, key: &str) -> Result<Option<bool>, String> {
    match options.get(key) {
        None => Ok(None),
        Some(value) => value
            .as_bool()
            .map(Some)
            .ok_or_else(|| format!("{key} must be true or false.")),
    }
}

/// The roster entry for a selection, filling what it leaves open with the
/// provider's preferred model and settings.
fn target<'a>(
    options: &Map<String, Value>,
    ranked: &'a [Value],
) -> Result<(Target, &'a Value), String> {
    let provider = match text(options, "provider")? {
        Some(provider) => provider,
        None => ranked
            .first()
            .and_then(|entry| entry["provider"].as_str())
            .ok_or("No provider is available for delegation.")?,
    };
    if !ranked.iter().any(|entry| entry["provider"] == provider) {
        return Err(format!(
            "Provider {provider} is unavailable for delegation."
        ));
    }
    let model = text(options, "model")?;
    let entry = ranked
        .iter()
        .find(|entry| {
            entry["provider"] == provider && model.is_none_or(|m| entry["model"]["id"] == m)
        })
        .ok_or_else(|| {
            format!(
                "Model {} is unavailable for {provider}.",
                model.unwrap_or_default()
            )
        })?;
    let target = Target {
        provider: provider.to_owned(),
        model: entry["model"]["id"]
            .as_str()
            .ok_or("Crossagents catalog is unavailable.")?
            .to_owned(),
        effort: text(options, "reasoning")?
            .or_else(|| entry["reasoning"].as_str())
            .map(str::to_owned),
        fast: flag(options, "fast")?.or_else(|| entry["fast"].as_bool()),
        context_size: None,
    };
    Ok((target, entry))
}

fn role_targets<'a>(
    options: &Map<String, Value>,
    ranked: &'a [Value],
    crew: &Crew,
    role: &Role,
) -> Result<Vec<(Target, &'a Value)>, String> {
    let chosen = &role.selection;
    let differs = |key: &str, own: Option<Value>| {
        options
            .get(key)
            .is_some_and(|value| Some(value) != own.as_ref())
    };
    if differs("provider", Some(chosen.provider.as_str().into()))
        || differs("model", Some(chosen.model.as_str().into()))
        || differs("reasoning", chosen.effort.as_deref().map(Value::from))
        || differs("fast", chosen.fast.map(Value::from))
    {
        return Err(format!(
            "role={} sets provider, model, reasoning, Fast and context length; omit them.",
            role.id
        ));
    }
    if options.contains_key("fallbacks") {
        return Err(format!(
            "role={} uses the role's own fallbacks; omit fallbacks.",
            role.id
        ));
    }
    let available: Vec<_> = role
        .options()
        .filter_map(|selection| {
            let entry = ranked.iter().find(|entry| {
                entry["provider"] == selection.provider.as_str()
                    && entry["model"]["id"] == selection.model.as_str()
            })?;
            let target = Target {
                provider: selection.provider.clone(),
                model: selection.model.clone(),
                effort: selection.effort.clone(),
                fast: selection.fast,
                context_size: selection.context_size.clone(),
            };
            Some((target, entry))
        })
        .collect();
    if available.is_empty() {
        let suffix = if crew.crew_only {
            ""
        } else {
            " Crew first: you may spawn without a role."
        };
        return Err(format!(
            "Role {} has no available agent right now ({}/{} and its fallbacks are unavailable).{suffix}",
            role.label, chosen.provider, chosen.model
        ));
    }
    Ok(available)
}

fn one(
    options: &Map<String, Value>,
    ranked: &[Value],
    crew: Option<&Crew>,
) -> Result<Delegation, String> {
    let task = options
        .get("prompt")
        .and_then(Value::as_str)
        .filter(|prompt| !prompt.trim().is_empty())
        .ok_or("prompt is required")?;
    if task.len() > MAX_PROMPT {
        return Err("Delegation input is too large.".into());
    }
    // Accepted for callers that pass it. A child never gets more than its
    // parent, whatever is asked.
    if text(options, "permissions")?.is_some_and(|value| value != "full-access") {
        return Err("permissions must be full-access when set.".into());
    }
    let retry_any = match text(options, "retry_on")? {
        None | Some("startup") => false,
        Some("any-failure") => true,
        Some(_) => return Err("retry_on must be startup or any-failure.".into()),
    };
    let requested = flag(options, "user_requested")?.unwrap_or(false);
    let mut role_brief = None;
    let targets = match text(options, "role")? {
        Some(name) => {
            let crew = crew.ok_or("This thread has no crew; omit role.")?;
            let role = crew
                .roles
                .iter()
                .find(|role| role.matches(name))
                .ok_or_else(|| format!("Unknown crew role: {name}. Roles: {}.", crew.role_ids()))?;
            role_brief = Some(RoleBrief {
                label: role.label.clone(),
                brief: role.brief.clone(),
                no_edits: role.no_edits,
            });
            role_targets(options, ranked, crew, role)?
        }
        None => {
            if let Some(crew) = crew
                && crew.crew_only
                && !requested
            {
                return Err(format!(
                    "This thread's crew is Crew only: spawn with role=<id> ({}). {CREW_ONLY_TEXT}",
                    crew.role_ids()
                ));
            }
            let mut targets = vec![target(options, ranked)?];
            if let Some(fallbacks) = options.get("fallbacks") {
                let fallbacks = fallbacks
                    .as_array()
                    .filter(|list| list.len() <= MAX_FALLBACKS)
                    .ok_or_else(|| format!("fallbacks takes up to {MAX_FALLBACKS} entries."))?;
                for fallback in fallbacks {
                    let fallback = fallback
                        .as_object()
                        .filter(|fallback| fallback.contains_key("provider"))
                        .ok_or("Each fallback names a provider.")?;
                    supported(fallback, &[&["provider", "model", "reasoning", "fast"]])?;
                    targets.push(target(fallback, ranked)?);
                }
            }
            targets
        }
    };
    let (first, entry) = targets.first().ok_or("No provider is available.")?;
    let mut details = vec![
        entry["label"].as_str().unwrap_or(&first.provider),
        entry["model"]["label"].as_str().unwrap_or(&first.model),
    ];
    details.extend(first.effort.as_deref());
    if first.fast == Some(true) {
        details.push("Fast");
    }
    let name = text(options, "name")?.unwrap_or("Delegated task");
    let label = format!("{name} — {}", details.join(" · "));
    Ok(Delegation {
        targets: targets.into_iter().map(|(target, _)| target).collect(),
        retry_any,
        label,
        role: role_brief,
        resume: None,
        task: task.to_owned(),
    })
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    fn catalog() -> Value {
        json!({"ranked":[
            {"provider":"first","model":{"id":"a"},"reasoning":"high","fast":true},
            {"provider":"second:work","model":{"id":"b"}},
            {"provider":"second:work","model":{"id":"c"},"reasoning":"low"}
        ]})
    }

    fn one_of(args: Value, crew: Option<&Crew>) -> Result<Delegation, String> {
        plan(&args, &catalog(), crew).map(|mut list| list.remove(0))
    }

    #[test]
    fn any_ranked_provider_and_model_can_be_chosen_with_its_preferred_settings() {
        let default = one_of(json!({"prompt":"task"}), None).expect("first ranked");
        let first = &default.targets[0];
        assert_eq!(
            (first.provider.as_str(), first.model.as_str()),
            ("first", "a")
        );
        assert_eq!(first.effort.as_deref(), Some("high"));
        assert_eq!(first.fast, Some(true));
        let chosen = one_of(
            json!({"prompt":"task","provider":"second:work","model":"c","reasoning":"max",
                "fast":false,"permissions":"full-access","retry_on":"any-failure",
                "fallbacks":[{"provider":"first"}]}),
            None,
        )
        .expect("chosen");
        assert_eq!(chosen.targets[0].effort.as_deref(), Some("max"));
        assert_eq!(chosen.targets[1].provider, "first");
        assert!(chosen.retry_any);
        assert!(chosen.prompt("c").ends_with("\n\ntask"));
        let preferred = one_of(
            json!({"prompt":"task","provider":"second:work","model":"c"}),
            None,
        )
        .expect("chosen model");
        assert_eq!(preferred.targets[0].effort.as_deref(), Some("low"));
        for bad in [
            json!({"prompt":"t","provider":"absent"}),
            json!({"prompt":"t","provider":"first","model":"c"}),
            json!({"prompt":"t","permissions":"root"}),
            json!({"prompt":"t","tags":["x"]}),
            json!({"prompt":"t","fresh_session":true}),
            json!({"prompt":"t","fallbacks":[{}]}),
        ] {
            assert!(one_of(bad.clone(), None).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_batch_shares_options_and_one_bad_task_starts_none() {
        let tasks = json!({"provider":"second:work","tasks":[
            {"prompt":"one"},{"prompt":"two","provider":"first"}]});
        let runs = plan(&tasks, &catalog(), None).expect("batch");
        assert_eq!(runs[0].targets[0].provider, "second:work");
        assert_eq!(runs[1].targets[0].provider, "first");
        for bad in [
            json!({"tasks":[{"prompt":"one"},{"prompt":""}]}),
            json!({"prompt":"x","tasks":[{"prompt":"one"}]}),
            json!({"tasks":[]}),
        ] {
            assert!(plan(&bad, &catalog(), None).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_role_sets_the_agent_and_a_crew_only_thread_needs_one() {
        let crew = Crew::parse(&json!({"crew":{"version":3,"policy":"crew-only","roles":[
            {"id":"scout","label":"Scout","noEdits":true,
             "selection":{"agentKind":"gone","model":"z"},
             "fallbacks":[{"agentKind":"second:work","model":"b","effort":"low"}]}]}}))
        .expect("crew");
        let run = one_of(json!({"prompt":"look","role":"Scout"}), Some(&crew)).expect("role");
        assert_eq!(run.targets.len(), 1);
        assert_eq!(run.targets[0].provider, "second:work");
        assert_eq!(run.targets[0].effort.as_deref(), Some("low"));
        assert!(
            run.prompt("b")
                .starts_with("Delegated role: Scout. Read-only")
        );
        for bad in [
            json!({"prompt":"t"}),
            json!({"prompt":"t","role":"other"}),
            json!({"prompt":"t","role":"scout","model":"b"}),
            json!({"prompt":"t","role":"scout","fallbacks":[]}),
        ] {
            assert!(one_of(bad.clone(), Some(&crew)).is_err(), "{bad}");
        }
        assert!(one_of(json!({"prompt":"t","user_requested":true}), Some(&crew)).is_ok());
        assert!(one_of(json!({"prompt":"t","role":"scout"}), None).is_err());
    }
}
