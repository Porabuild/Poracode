//! What a `spawn_agent` call asks for, checked against the roster and the
//! thread's crew before anything starts.

use serde_json::{Map, Value, json};

use super::crossagent_compact;
use super::crossagent_crew::{CREW_ONLY_TEXT, Crew};
use super::subagent_runs::{Provenance, RoleRun, RunSpec};

mod roles;
mod selection;
use roles::role_targets;
use selection::{Chosen, select};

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
    "runtimeVariant",
    "reasoning",
    "fast",
    "permissions",
    "role",
    "user_requested",
    "fresh_session",
    "result_mode",
    "tags",
    "fallbacks",
    "retry_on",
];
/// Options of the call as a whole.
const CALL_OPTIONS: &[&str] = &[
    "background",
    "timeout_s",
    "timeout_seconds",
    "timeout_ms",
    "full_output",
    "output_mode",
    "include_trace",
    "tasks",
];
/// Options a batch passes to tasks that do not set their own.
const SHARED_OPTIONS: &[&str] = &[
    "provider",
    "model",
    "runtimeVariant",
    "reasoning",
    "fast",
    "permissions",
    "role",
    "user_requested",
    "result_mode",
    "retry_on",
];
const WORKER_BRIEF: &str = "You are a delegated worker. Complete only the assigned scope, do not spawn nested agents, verify once with the narrowest relevant check, and return concise evidence (changed files or file:line findings, exact check commands/results, and any blockers).";
const CREW_UPDATE: &str = "[crew update] The following role configuration replaces previous role instructions for this task, including editing restrictions.";
pub(crate) const UNAVAILABLE_PROVIDER_GUIDANCE: &str = "Report this to the user and ask how to proceed (refresh discovery/auth, choose another Crossagents provider, or open a separate thread with poracode.create_thread) instead of silently falling back.";

/// One agent a run may be tried on.
#[derive(Clone, Debug)]
pub(crate) struct Target {
    pub(crate) provider: String,
    pub(crate) model: String,
    pub(crate) effort: Option<String>,
    pub(crate) fast: Option<bool>,
    pub(crate) context_size: Option<String>,
    pub(crate) runtime_variant: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct RoleBrief {
    pub(crate) id: String,
    pub(crate) label: String,
    /// Runs of the role that may work at once.
    pub(crate) parallel: u64,
    brief: Option<String>,
    no_edits: bool,
}

/// One run to start: the agent asked for, then its fallbacks.
#[derive(Clone, Debug)]
pub(crate) struct Delegation {
    pub(crate) targets: Vec<Target>,
    /// Try the next target after any failure, not only a failed start.
    pub(crate) retry_any: bool,
    pub(crate) label: String,
    pub(crate) role: Option<RoleBrief>,
    /// The session this run picks up.
    pub(crate) resume: Option<String>,
    pub(crate) spec: RunSpec,
    /// What the lead chose by name, to prefer for similar tasks later.
    pub(crate) remember: Option<Value>,
    /// Start a new session although an earlier one of this role could go on.
    pub(crate) fresh_session: bool,
    /// The session hears its role's current instructions again.
    pub(crate) crew_update: bool,
    /// The name the lead gave the task.
    pub(crate) name: Option<String>,
    task: String,
}

impl Delegation {
    /// More work for a session that already has its instructions.
    pub(crate) fn continuation(
        agent: Target,
        label: String,
        session: String,
        task: &str,
        mut spec: RunSpec,
    ) -> Self {
        let mut provenance = Provenance::default();
        provenance
            .selection
            .insert("source".into(), json!("continuation"));
        spec.provenance = provenance;
        Self {
            targets: vec![agent],
            retry_any: false,
            label,
            role: None,
            resume: Some(session),
            spec,
            remember: None,
            fresh_session: false,
            crew_update: false,
            name: None,
            task: task.to_owned(),
        }
    }

    /// The same work with more to say after the task.
    pub(crate) fn with_task_suffix(mut self, suffix: &str) -> Self {
        self.task.push_str(suffix);
        self
    }

    /// The first message of a worker running `model`.
    pub(crate) fn prompt(&self, model: &str) -> String {
        let text = if self.resume.is_some() && !self.crew_update {
            self.task.clone()
        } else {
            self.brief(model)
        };
        let text = if self.spec.compact {
            crossagent_compact::prompt(&text)
        } else {
            text
        };
        if self.crew_update {
            format!("{CREW_UPDATE}\n\n{text}")
        } else {
            text
        }
    }

    fn brief(&self, model: &str) -> String {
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

/// The task tags of a call.
pub(crate) fn task_tags(args: &Value) -> Result<Vec<String>, String> {
    args.as_object()
        .map_or_else(|| Ok(Vec::new()), selection::tags)
}

/// Whether the roster can serve the agent and settings `options` name.
pub(crate) fn check_selection(options: &Map<String, Value>, catalog: &Value) -> Result<(), String> {
    select(options, catalog).map(|_| ())
}

/// Every delegation the call asks for. One invalid task starts none. `catalog`
/// ranks the roster for a task's tags.
pub(crate) fn plan(
    args: &Value,
    catalog: &dyn Fn(&[String]) -> Value,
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
    // Tasks with the same tags share one reading of the roster.
    let cache = std::cell::RefCell::new(std::collections::HashMap::<Vec<String>, Value>::new());
    let ranked = |tags: &[String]| {
        cache
            .borrow_mut()
            .entry(tags.to_vec())
            .or_insert_with(|| catalog(tags))
            .clone()
    };
    let Some(tasks) = call.get("tasks") else {
        return Ok(vec![one(call, &ranked, crew)?]);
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
            one(&merged, &ranked, crew)
        })
        .collect()
}

pub(crate) fn supported(options: &Map<String, Value>, known: &[&[&str]]) -> Result<(), String> {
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

/// What one task resolved to.
struct Resolved {
    targets: Vec<Target>,
    provider_label: String,
    model_label: String,
    retry_any: bool,
    provenance: Provenance,
    remember: Option<Value>,
}

/// An agent chosen by the lead or by ranking, outside any crew role.
fn chosen_targets(
    options: &Map<String, Value>,
    catalog: &Value,
    tags: &[String],
    retry_on: Option<&str>,
) -> Result<Resolved, String> {
    let Chosen {
        target,
        provider_label,
        model_label,
        preferred,
    } = select(options, catalog).map_err(|err| {
        if err.ends_with("is unavailable for delegation.") {
            format!("{err} {UNAVAILABLE_PROVIDER_GUIDANCE}")
        } else {
            err
        }
    })?;
    let chosen = Chosen {
        target,
        provider_label,
        model_label,
        preferred,
    };
    let route = selection::route(&chosen, catalog);
    let mut targets = vec![chosen.target.clone()];
    let saved = route
        .filter(|_| !options.contains_key("fallbacks"))
        .map(selection::route_fallbacks)
        .filter(|saved| !saved.is_empty());
    let fallback_source = if let Some(list) = options.get("fallbacks") {
        targets.extend(selection::fallbacks(list, catalog, MAX_FALLBACKS)?);
        "per-call"
    } else if let Some(saved) = saved {
        targets.extend(selection::fallbacks(&json!(saved), catalog, MAX_FALLBACKS)?);
        "saved-route"
    } else {
        "none"
    };
    let inherited = route
        .filter(|_| !options.contains_key("fallbacks"))
        .and_then(|route| route["retryMode"].as_str());
    let (retry_any, retry_mode_source) = match (retry_on, inherited) {
        (Some(mode), _) => (mode == "any-failure", "per-call"),
        (None, Some(mode)) => (mode == "any-failure", "saved-route"),
        (None, None) => (false, "default"),
    };
    let explicit = [
        ("provider", "provider"),
        ("model", "model"),
        ("effort", "reasoning"),
        ("fast", "fast"),
    ]
    .map(|(field, option)| (field, options.contains_key(option)));
    let named = explicit.iter().any(|(_, named)| *named);
    let explicit: Map<String, Value> = explicit
        .into_iter()
        .map(|(field, named)| (field.to_owned(), json!(named)))
        .collect();
    let rank = preferred["source"].as_str().unwrap_or("built-in");
    let mut provenance = Provenance {
        fallback_source,
        retry_mode_source,
        ..Provenance::default()
    };
    let selection = &mut provenance.selection;
    if !named && !options.contains_key("runtimeVariant") {
        selection.insert("source".into(), json!(rank));
    }
    selection.insert("rankSource".into(), json!(rank));
    selection.insert("explicitFields".into(), Value::Object(explicit.clone()));
    selection.insert(
        "matchedTags".into(),
        preferred
            .get("matchedTags")
            .cloned()
            .unwrap_or_else(|| json!([])),
    );
    if let Some(route) = route {
        selection.insert("routeTags".into(), route["tags"].clone());
    }
    let remember = named.then(|| {
        let target = &chosen.target;
        let mut entry = json!({"agentKind":target.provider,"modelId":target.model,
            "fast":target.fast == Some(true),"explicitFields":explicit});
        if let Some(effort) = &target.effort {
            entry["effort"] = json!(effort);
        }
        if !tags.is_empty() {
            entry["tags"] = json!(tags);
        }
        entry
    });
    Ok(Resolved {
        targets,
        provider_label: chosen.provider_label,
        model_label: chosen.model_label,
        retry_any,
        provenance,
        remember,
    })
}

fn one(
    options: &Map<String, Value>,
    catalog: &dyn Fn(&[String]) -> Value,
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
    let retry_on = text(options, "retry_on")?;
    if retry_on.is_some_and(|mode| !matches!(mode, "startup" | "any-failure")) {
        return Err("retry_on must be startup or any-failure.".into());
    }
    let compact = match options.get("result_mode") {
        None => false,
        Some(mode) if mode == "compact" => true,
        Some(_) => return Err("result_mode must be compact".into()),
    };
    let fresh = flag(options, "fresh_session")?;
    let requested = flag(options, "user_requested")?.unwrap_or(false);
    let tags = selection::tags(options)?;
    let role_name = text(options, "role")?;
    if fresh.is_some() && role_name.is_none() {
        return Err("fresh_session applies only with role.".into());
    }
    let name = text(options, "name")?;
    let catalog = catalog(&tags);
    if !catalog["ranked"].is_array() {
        return Err("Crossagents catalog is unavailable.".into());
    }
    let mut role_brief = None;
    let mut role_run = None;
    let resolved = match role_name {
        Some(role_name) => {
            let crew = crew.ok_or("This thread has no crew; omit role.")?;
            let role = crew
                .roles
                .iter()
                .find(|role| role.matches(role_name))
                .ok_or_else(|| {
                    format!(
                        "Unknown crew role: {role_name}. Roles: {}.",
                        crew.role_ids()
                    )
                })?;
            role_brief = Some(RoleBrief {
                id: role.id.clone(),
                label: role.label.clone(),
                parallel: role.parallel,
                brief: role.brief.clone(),
                no_edits: role.no_edits,
            });
            let available = role_targets(options, &catalog, crew, role)?;
            let (indices, targets): (Vec<usize>, Vec<Target>) = available.into_iter().unzip();
            role_run = Some(RoleRun {
                id: role.id.clone(),
                label: role.label.clone(),
                configured: role.options().map(|option| option.configured()).collect(),
                options: indices,
                title: crate::thread_title::make_thread_title(name.unwrap_or(task)),
            });
            let first = targets.first().ok_or("No provider is available.")?;
            let entry = catalog["ranked"].as_array().and_then(|ranked| {
                ranked.iter().find(|entry| {
                    entry["provider"] == first.provider.as_str()
                        && entry["model"]["id"] == first.model.as_str()
                })
            });
            let label_of = |value: Option<&Value>, fallback: &str| {
                value.and_then(Value::as_str).unwrap_or(fallback).to_owned()
            };
            Resolved {
                provider_label: label_of(entry.map(|e| &e["label"]), &first.provider),
                model_label: label_of(entry.map(|e| &e["model"]["label"]), &first.model),
                retry_any: retry_on == Some("any-failure"),
                provenance: Provenance {
                    fallback_source: if targets.len() > 1 {
                        "per-call"
                    } else {
                        "none"
                    },
                    retry_mode_source: if retry_on.is_some() {
                        "per-call"
                    } else {
                        "default"
                    },
                    ..Provenance::default()
                },
                remember: None,
                targets,
            }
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
            chosen_targets(options, &catalog, &tags, retry_on)?
        }
    };
    let first = resolved
        .targets
        .first()
        .ok_or("No provider is available.")?;
    let vendor = selection::surface(&catalog, &first.provider, first.runtime_variant.as_deref())
        .and_then(|models| selection::model_of(models, &first.model))
        .and_then(|choice| choice["subProvider"].as_str())
        // Naming it again beside the same provider or model says nothing.
        .filter(|vendor| {
            [&resolved.provider_label, &resolved.model_label]
                .iter()
                .all(|shown| !shown.trim().eq_ignore_ascii_case(vendor.trim()))
        });
    let mut details = vec![resolved.provider_label.as_str()];
    details.extend(vendor);
    details.push(resolved.model_label.as_str());
    details.extend(first.effort.as_deref());
    if first.fast == Some(true) {
        details.push("Fast");
    }
    let label = format!(
        "{} — {}",
        name.unwrap_or("Delegated task"),
        details.join(" · ")
    );
    Ok(Delegation {
        label,
        targets: resolved.targets,
        retry_any: resolved.retry_any,
        role: role_brief,
        resume: None,
        spec: RunSpec {
            compact,
            provenance: resolved.provenance,
            role: role_run,
        },
        remember: resolved.remember,
        fresh_session: fresh == Some(true),
        crew_update: false,
        name: name.map(str::to_owned),
        task: task.to_owned(),
    })
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    fn catalog() -> Value {
        let model = |id: &str, efforts: &[&str], fast: bool| json!({"value":id,"label":id,"efforts":efforts,"fast":fast});
        let mut limited = model("c", &["low", "max"], false);
        limited["fastDisabledReason"] = json!("Fast is off for this account");
        json!({"ranked":[
            {"provider":"first","model":{"id":"a"},"reasoning":"high","fast":true},
            {"provider":"second:work","model":{"id":"b"}},
            {"provider":"second:work","model":{"id":"c"},"reasoning":"low"},
            {"provider":"third","model":{"id":"c"}}
        ],"catalog":{
            "first":{"models":[model("a", &["low","high"], true)]},
            "second:work":{"models":[model("b", &["low"], false), limited]},
            "third":{"models":[model("c", &["ultra"], true)]}
        }})
    }

    fn one_of(args: Value, crew: Option<&Crew>) -> Result<Delegation, String> {
        plan(&args, &|_| catalog(), crew).map(|mut list| list.remove(0))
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
        // Nothing on the first provider fits, so the next one that does is used.
        for (asked, provider) in [
            (json!({"prompt":"t","model":"c"}), "second:work"),
            (
                json!({"prompt":"t","model":"c","reasoning":"ultra"}),
                "third",
            ),
            (json!({"prompt":"t","model":"c","fast":true}), "third"),
            (json!({"prompt":"t","reasoning":"max"}), "second:work"),
        ] {
            let run = one_of(asked.clone(), None).expect("found");
            assert_eq!(run.targets[0].provider, provider, "{asked}");
        }
        for (bad, message) in [
            (
                json!({"prompt":"t","model":"c","reasoning":"none"}),
                "No available Crossagents provider supports the requested selection",
            ),
            (
                json!({"prompt":"t","provider":"first","reasoning":"max"}),
                "Provider or requested selection is not currently available: first",
            ),
            (
                json!({"prompt":"t","provider":"second:work","fast":true}),
                "Provider or requested selection is not currently available: second:work",
            ),
            (
                json!({"prompt":"t","fallbacks":[{"provider":"first","reasoning":"max"}]}),
                "fallbacks[0]: Unsupported reasoning for a: max",
            ),
            (
                json!({"prompt":"t","fallbacks":[{"provider":"second:work","model":"b","fast":true}]}),
                "fallbacks[0]: Fast is not supported by b",
            ),
            (
                json!({"prompt":"t","fallbacks":[{"provider":"second:work","model":"c","fast":true}]}),
                "fallbacks[0]: Fast is off for this account",
            ),
            (
                json!({"prompt":"t","fallbacks":[{"provider":"first","model":"z"}]}),
                "fallbacks[0]: Unknown model: z",
            ),
        ] {
            assert_eq!(
                one_of(bad.clone(), None).expect_err("refused"),
                message,
                "{bad}"
            );
        }
        for bad in [
            json!({"prompt":"t","provider":"absent"}),
            json!({"prompt":"t","provider":"first","model":"c"}),
            json!({"prompt":"t","permissions":"root"}),
            json!({"prompt":"t","tags":"x"}),
            json!({"prompt":"t","fresh_session":true}),
            json!({"prompt":"t","fallbacks":[{}]}),
        ] {
            assert!(one_of(bad.clone(), None).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_member_context_length_needs_the_model_to_offer_it_and_vendors_are_named() {
        let crew = Crew::parse(&json!({"crew":{"version":3,"policy":"crew-first","roles":[
            {"id":"scout","label":"Scout",
             "selection":{"agentKind":"first","model":"a","contextSize":"1m"}}]}}))
        .expect("crew");
        let run = |catalog: Value| {
            plan(
                &json!({"prompt":"t","role":"scout"}),
                &|_| catalog.clone(),
                Some(&crew),
            )
            .expect("role")
            .remove(0)
        };
        assert_eq!(run(catalog()).targets[0].context_size, None);
        let mut offering = catalog();
        offering["catalog"]["first"]["models"][0]["contextSizes"] = json!(["200k", "1m"]);
        offering["catalog"]["first"]["models"][0]["subProvider"] = json!("Vendor");
        let offered = run(offering);
        assert_eq!(offered.targets[0].context_size.as_deref(), Some("1m"));
        assert!(
            offered.label.contains("first · Vendor · a"),
            "{}",
            offered.label
        );
    }

    #[test]
    fn a_batch_shares_options_and_one_bad_task_starts_none() {
        let tasks = json!({"provider":"second:work","tasks":[
            {"prompt":"one"},{"prompt":"two","provider":"first"}]});
        let runs = plan(&tasks, &|_| catalog(), None).expect("batch");
        assert_eq!(runs[0].targets[0].provider, "second:work");
        assert_eq!(runs[1].targets[0].provider, "first");
        for bad in [
            json!({"tasks":[{"prompt":"one"},{"prompt":""}]}),
            json!({"prompt":"x","tasks":[{"prompt":"one"}]}),
            json!({"tasks":[]}),
        ] {
            assert!(plan(&bad, &|_| catalog(), None).is_err(), "{bad}");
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

    #[test]
    fn a_role_skips_options_it_cannot_run_and_says_why_when_none_can() {
        let crew = |fallbacks: Value| {
            Crew::parse(&json!({"crew":{"version":3,"policy":"crew-first","roles":[
                {"id":"scout","label":"Scout",
                 "selection":{"agentKind":"first","model":"a","effort":"max"},
                 "fallbacks":fallbacks}]}}))
            .expect("crew")
        };
        let usable = crew(json!([
            {"agentKind":"second:work","model":"c","fast":true},
            {"agentKind":"third","model":"c","fast":true}
        ]));
        let run = one_of(json!({"prompt":"t","role":"scout"}), Some(&usable)).expect("role");
        assert_eq!(run.targets.len(), 1);
        assert_eq!(run.targets[0].provider, "third");
        let unusable = crew(json!([
            {"agentKind":"second:work","model":"c","fast":true},
            {"agentKind":"gone","model":"z"},
            {"agentKind":"first","model":"z"}
        ]));
        assert_eq!(
            one_of(json!({"prompt":"t","role":"scout"}), Some(&unusable)).expect_err("refused"),
            "Role Scout has no available agent right now (first/a and its fallbacks are unavailable). Crew first: you may spawn without a role. Options: first/a: reasoning \"max\" is not supported (supported: low, high); second:work/c: Fast unavailable; gone/z: provider unavailable; first/z: model unavailable."
        );
    }

    #[test]
    fn unavailable_named_provider_warns_against_separate_thread_fallback() {
        let err = one_of(json!({"prompt":"review","provider":"absent"}), None)
            .expect_err("unavailable provider");
        assert!(
            err.contains("Provider absent is unavailable for delegation."),
            "{err}"
        );
        assert!(err.contains("poracode.create_thread"), "{err}");

        let settings_err = check_selection(
            json!({"provider":"absent"}).as_object().expect("object"),
            &catalog(),
        )
        .expect_err("unavailable preference provider");
        assert_eq!(
            settings_err,
            "Provider absent is unavailable for delegation."
        );
    }
}
