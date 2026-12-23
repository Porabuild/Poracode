use super::crossagent_crew::{ABSENT_TEXT, Crew};
use super::sessions::child_launch::ChildRequest;
use super::subagent_runs::SubagentRuns;
use poracode_supervisor::SubagentRegistry;
use serde_json::{Value, json};
use std::time::Duration;

const TOOLS: &[(&str, &str, &str)] = &[
    (
        "spawn_agent",
        "Delegate a task only after the user explicitly requests delegation.",
        r#"{"type":"object","required":["prompt"],"properties":{"prompt":{"type":"string"},"name":{"type":"string"},"provider":{"type":"string"},"model":{"type":"string"},"background":{"type":"boolean"},"timeout_s":{"type":"number"}}}"#,
    ),
    (
        "wait_for_agent",
        "Wait for owned runs to settle or time out.",
        r#"{"type":"object","properties":{"run_id":{"type":"string"},"run_ids":{"type":"array","items":{"type":"string"}},"timeout_s":{"type":"number"},"wait_mode":{"type":"string","enum":["all","any"]}}}"#,
    ),
    (
        "cancel",
        "Cancel an owned run.",
        r#"{"type":"object","required":["run_id"],"properties":{"run_id":{"type":"string"}}}"#,
    ),
    (
        "crew_instructions",
        "Return this thread's current crew roster, each role's purpose, and the full delegation rules, resolved at call time. Call it before the first delegation of a session, when unsure of the current roster, after any crew change, and when a spawn is refused or a role seems missing.",
        r#"{"type":"object","properties":{}}"#,
    ),
    (
        "list_agents",
        "List ranked providers.",
        r#"{"type":"object","properties":{"tags":{"type":"array","items":{"type":"string"}}}}"#,
    ),
    (
        "get_agent",
        "Get one provider's available models.",
        r#"{"type":"object","required":["id"],"properties":{"id":{"type":"string"},"model":{"type":"string"}}}"#,
    ),
    (
        "get_status",
        "Check an owned subagent run.",
        r#"{"type":"object","required":["run_id"],"properties":{"run_id":{"type":"string"},"full_output":{"type":"boolean"},"after_output_chars":{"type":"integer","minimum":0}}}"#,
    ),
    (
        "list_runs",
        "List this parent thread's runs.",
        r#"{"type":"object","properties":{"include_capacity":{"type":"boolean"}}}"#,
    ),
];

fn permission_name(name: &str) -> &str {
    match name {
        "run_workflow" | "spawn_agents" | "run_agent" => "spawn_agent",
        "wait_for_agents" => "wait_for_agent",
        _ => name,
    }
}

fn disabled_tool(name: &str, disabled: &[String]) -> bool {
    disabled
        .iter()
        .any(|tool| tool == name || tool == permission_name(name))
}

pub(crate) fn tools_list(disabled: &[String]) -> Value {
    let tools: Vec<_> = TOOLS.iter().filter(|(name, _, _)| !disabled_tool(name, disabled))
        .map(|(name, description, schema)| json!({
            "name": name, "description": description,
            "inputSchema": serde_json::from_str::<Value>(schema).unwrap_or(Value::Null),
            "annotations": {"readOnlyHint":matches!(*name,"crew_instructions"|"list_agents"|"get_agent"|"get_status"|"list_runs"|"wait_for_agent"),
                "destructiveHint":matches!(*name,"spawn_agent"|"cancel"),"idempotentHint":matches!(*name,"crew_instructions"|"list_agents"|"get_agent"|"get_status"|"list_runs"|"wait_for_agent"),"openWorldHint":matches!(*name,"spawn_agent")}
        })).collect();
    json!({"tools":tools})
}

fn result(value: Value) -> Value {
    json!({"content":[{"type":"text","text":value.to_string()}]})
}

/// A run result, followed by what the lead should do about an unsettled run.
fn run_result(value: Value) -> Value {
    let runs: Vec<&Value> = match value.as_array() {
        Some(runs) => runs.iter().collect(),
        None => vec![&value],
    };
    let instruction = if runs.iter().any(|run| run["pending_requests"].is_u64()) {
        Some(
            "A worker needs input or approval. Attend to its pending request before waiting again; do not resend the task or steer it.",
        )
    } else if runs.iter().any(|run| run["status"] == "running") {
        Some(
            "Call crossagents.wait_for_agent with only required running IDs. Do not poll status or steer just because the worker is still running. Do not end the turn expecting a completion notification.",
        )
    } else {
        None
    };
    let mut reply = result(value);
    if let (Some(instruction), Some(content)) = (instruction, reply["content"].as_array_mut()) {
        content.push(json!({"type":"text","text":instruction}));
    }
    reply
}

fn pending(mut value: Value, requests: usize) -> Value {
    if requests > 0 {
        value["pending_requests"] = json!(requests);
    }
    value
}

fn error(message: &str) -> Value {
    json!({"content":[{"type":"text","text":message}],"isError":true})
}

fn wait_timeout(args: &Value) -> Duration {
    let seconds = args["timeout_s"]
        .as_f64()
        .filter(|n| n.is_finite())
        .unwrap_or(480.0);
    Duration::from_secs_f64(seconds.clamp(0.0, 480.0))
}

fn run_status(run: &poracode_supervisor::subagents::SubagentRun, budget: usize) -> Value {
    let cap = budget.min(if run.status().is_terminal() {
        16_000
    } else {
        1_000
    });
    let text = run.transcript_tail();
    let mut units = 0;
    let start = text
        .char_indices()
        .rev()
        .take_while(|(_, ch)| {
            units += ch.len_utf16();
            units <= cap
        })
        .last()
        .map_or(text.len(), |(index, _)| index);
    let mut value =
        json!({"run_id":run.run_id(),"status":run.status().as_str(),"output":&text[start..]});
    if start > 0 && !run.transcript_truncated() {
        value["total_output_chars"] = json!(text.encode_utf16().count());
    }
    value
}

/// A child the parent asked for, resolved against the current roster.
pub(crate) struct Delegation {
    pub(crate) provider: String,
    pub(crate) model: String,
    pub(crate) effort: Option<String>,
    pub(crate) fast: Option<bool>,
    pub(crate) prompt: String,
    pub(crate) label: String,
}

impl Delegation {
    pub(crate) fn child(&self) -> ChildRequest<'_> {
        ChildRequest {
            provider: &self.provider,
            model: &self.model,
            effort: self.effort.as_deref(),
            fast: self.fast,
        }
    }
}

/// Starts a delegation for the calling parent and returns its run id.
pub(crate) type Delegate<'a> = dyn Fn(&Delegation) -> Result<String, String> + 'a;

pub(crate) struct CrossagentContext<'a> {
    pub(crate) registry: &'a SubagentRegistry,
    pub(crate) runs: Option<&'a SubagentRuns>,
    pub(crate) delegate: Option<&'a Delegate<'a>>,
    pub(crate) crew: Option<&'a Crew>,
}

/// Pick the provider and model from the ranked roster, which holds only
/// installed, signed-in providers and their visible models.
fn delegation(args: &Value, prompt: &str, catalog: &Value) -> Result<Delegation, &'static str> {
    let ranked = catalog["ranked"]
        .as_array()
        .ok_or("Crossagents catalog is unavailable.")?;
    let provider = args["provider"]
        .as_str()
        .or_else(|| ranked.first().and_then(|v| v["provider"].as_str()))
        .ok_or("No provider is available for delegation.")?;
    if !ranked.iter().any(|v| v["provider"] == provider) {
        return Err("Requested provider is unavailable for delegation.");
    }
    let requested = args["model"].as_str();
    let entry = ranked
        .iter()
        .find(|v| v["provider"] == provider && requested.is_none_or(|m| v["model"]["id"] == m))
        .ok_or("Requested model is unavailable for delegation.")?;
    let model = entry["model"]["id"]
        .as_str()
        .ok_or("Requested model is unavailable for delegation.")?;
    let effort = entry["reasoning"].as_str();
    let fast = entry["fast"].as_bool();
    let name = args["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Delegated task");
    let mut details = vec![
        entry["label"].as_str().unwrap_or(provider),
        entry["model"]["label"].as_str().unwrap_or(model),
    ];
    details.extend(effort);
    if fast == Some(true) {
        details.push("Fast");
    }
    Ok(Delegation {
        provider: provider.to_owned(),
        model: model.to_owned(),
        effort: effort.map(str::to_owned),
        fast,
        prompt: prompt.to_owned(),
        label: format!("{name} — {}", details.join(" · ")),
    })
}

// The snapshot is obtained only for discovery calls and contains the host's ranked catalog.
pub(crate) fn call(
    name: &str,
    args: &Value,
    parent: &str,
    disabled: &[String],
    context: &CrossagentContext<'_>,
    snapshot: impl FnOnce() -> Value,
) -> Value {
    let registry = context.registry;
    let runs = context.runs;
    if parent.is_empty() || disabled_tool(name, disabled) {
        return error("Crossagents access denied.");
    }
    match name {
        "spawn_agent" | "run_agent" => {
            let (Some(runs), Some(delegate)) = (runs, context.delegate) else {
                return error("Delegation is unavailable for this parent.");
            };
            if args.as_object().is_none_or(|obj| {
                obj.keys().any(|key| {
                    !matches!(
                        key.as_str(),
                        "prompt" | "name" | "provider" | "model" | "background" | "timeout_s"
                    )
                })
            }) {
                return error("Unsupported delegation options.");
            }
            if ["name", "provider", "model"]
                .iter()
                .any(|key| args.get(*key).is_some_and(|v| !v.is_string()))
                || args.get("background").is_some_and(|v| !v.is_boolean())
                || args.get("timeout_s").is_some_and(|v| !v.is_number())
            {
                return error("Invalid delegation options.");
            }
            let Some(prompt) = args["prompt"].as_str().filter(|s| !s.trim().is_empty()) else {
                return error("prompt is required");
            };
            if prompt.len() > 65_536
                || ["name", "provider", "model"]
                    .iter()
                    .any(|key| args[*key].as_str().is_some_and(|s| s.len() > 256))
            {
                return error("Delegation input is too large.");
            }
            let request = match delegation(args, prompt, &snapshot()) {
                Ok(request) => request,
                Err(message) => return error(message),
            };
            let id = match delegate(&request) {
                Ok(id) => id,
                Err(message) => return error(&message),
            };
            if args["background"] == true {
                return run_result(json!({"run_id":id,"status":"running"}));
            }
            match runs.wait(parent, std::slice::from_ref(&id), wait_timeout(args), false) {
                Ok(completed) => run_result(json!(completed.first().map(|run| pending(
                    run_status(run, 16_000),
                    runs.pending_requests(parent, run.run_id())
                )))),
                Err(_) => error("Unable to wait for the requested runs."),
            }
        }
        "wait_for_agent" | "wait_for_agents" => {
            let Some(runs) = runs else {
                return error("Delegation is unavailable for this parent.");
            };
            if args.get("run_id").is_some() && args.get("run_ids").is_some() {
                return error("Pass either run_id or run_ids, not both.");
            }
            let ids: Vec<String> = if let Some(values) = args["run_ids"].as_array() {
                if values.is_empty() || values.len() > registry.limits().max_active_per_parent {
                    return error("Invalid run_ids.");
                }
                let Some(ids) = values
                    .iter()
                    .map(|v| {
                        v.as_str()
                            .filter(|s| !s.is_empty() && s.len() <= 128)
                            .map(str::to_owned)
                    })
                    .collect::<Option<Vec<_>>>()
                else {
                    return error("Invalid run_ids.");
                };
                ids
            } else if let Some(id) = args["run_id"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 128)
            {
                vec![id.to_owned()]
            } else {
                return error("run_id is required");
            };
            if ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len() {
                return error("Duplicate run_ids.");
            }
            let any = match args["wait_mode"].as_str() {
                None | Some("all") => false,
                Some("any") => true,
                _ => return error("wait_mode must be all or any"),
            };
            match runs.wait(parent, &ids, wait_timeout(args), any) {
                Ok(completed) => {
                    let budget = 65_536 / completed.len().max(1);
                    let values: Vec<_> = completed
                        .iter()
                        .map(|run| {
                            pending(
                                run_status(run, budget),
                                runs.pending_requests(parent, run.run_id()),
                            )
                        })
                        .collect();
                    if args.get("run_ids").is_some() {
                        run_result(json!(values))
                    } else {
                        run_result(json!(values.into_iter().next()))
                    }
                }
                Err(_) => error("Unable to wait for the requested runs."),
            }
        }
        "cancel" => {
            let Some(runs) = runs else {
                return error("Delegation is unavailable for this parent.");
            };
            let Some(id) = args["run_id"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 128)
            else {
                return error("run_id is required");
            };
            match runs.cancel(parent, id) {
                Ok(()) => result(json!({"ok":true})),
                Err(_) => error("Unable to cancel the requested run."),
            }
        }
        "list_agents" | "get_agent" => {
            let snapshot = snapshot();
            let Some(ranked) = snapshot["ranked"].as_array() else {
                return error("Crossagents catalog is unavailable.");
            };
            let mut providers: Vec<Value> = Vec::new();
            for entry in ranked {
                let Some(id) = entry["provider"].as_str() else {
                    continue;
                };
                if providers.iter().any(|p| p["id"] == id) {
                    continue;
                }
                let Some(model) = entry["model"]["id"].as_str() else {
                    continue;
                };
                let count = ranked.iter().filter(|v| v["provider"] == id).count();
                let mut provider = json!({
                    "id":id,"label":entry["label"],"execution":entry["execution"],
                    "defaultModel":model,"modelCount":count,"rank":entry["rank"],
                    "preferenceSource":entry["source"],"usageCount":entry["usageCount"],
                    "preferredModel":model,"preferredFast":entry["fast"],
                    "matchedTags":[],"learnedTags":entry["learnedTags"]
                });
                if let Some(reasoning) = entry.get("reasoning") {
                    provider["preferredReasoning"] = reasoning.clone();
                }
                providers.push(provider);
            }
            if name == "list_agents" {
                return result(json!(providers));
            }
            let Some(id) = args["id"].as_str().filter(|id| !id.is_empty()) else {
                return error("id is required");
            };
            let Some(provider) = providers.iter().find(|p| p["id"] == id) else {
                return error("Unknown provider id.");
            };
            let filter = match args.get("model") {
                None => None,
                Some(value) => match value.as_str().filter(|s| !s.trim().is_empty()) {
                    Some(model) => Some(model),
                    None => return error("model must be a non-empty model value"),
                },
            };
            let models: Vec<_> = ranked
                .iter()
                .filter(|v| v["provider"] == id)
                .filter(|v| filter.is_none_or(|model| v["model"]["id"] == model))
                .map(|v| json!({"value":v["model"]["id"],"label":v["model"]["label"]}))
                .collect();
            if models.is_empty() {
                return error("Unknown model value.");
            }
            result(json!({"provider":{"value":id,"label":provider["label"]},
                "execution":provider["execution"],"defaultModel":provider["defaultModel"],"models":models}))
        }
        "crew_instructions" => {
            let text = context
                .crew
                .map_or_else(|| ABSENT_TEXT.to_owned(), Crew::instructions);
            json!({"content":[{"type":"text","text":text}]})
        }
        "list_runs" => {
            let runs: Vec<_> = registry.summaries_for_parent(parent).into_iter()
                .map(|run| json!({"run_id":run.run_id,"name":run.label,"status":run.status.as_str()})).collect();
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
        "get_status" => {
            let Some(id) = args["run_id"]
                .as_str()
                .filter(|id| !id.is_empty() && id.len() <= 128)
            else {
                return error("run_id is required");
            };
            let Some(run) = registry
                .run(id)
                .filter(|run| run.parent_thread_id() == parent)
            else {
                return result(json!({"status":"failed","output":format!("Unknown run_id: {id}")}));
            };
            let chars: Vec<u16> = run.transcript_tail().encode_utf16().collect();
            if run.transcript_truncated()
                && (args["full_output"] == true || args.get("after_output_chars").is_some())
            {
                return error("Complete output is no longer retained.");
            }
            let cap = if run.status().is_terminal() {
                16_000
            } else {
                1_000
            };
            let start = if args["full_output"] == true {
                0
            } else {
                let offset = args["after_output_chars"].as_u64().unwrap_or(0) as usize;
                offset.min(chars.len()).max(chars.len().saturating_sub(cap))
            };
            let mut output = String::from_utf16_lossy(&chars[start..]);
            if run.transcript_truncated() {
                output.insert_str(0, "[Earlier output is no longer retained.]\n");
            }
            let mut value = json!({"status":run.status().as_str(),"output":output});
            if start > 0 && !run.transcript_truncated() {
                value["total_output_chars"] = json!(chars.len());
            }
            let requests = runs.map_or(0, |runs| runs.pending_requests(parent, id));
            run_result(pending(value, requests))
        }
        _ => error("Unknown or unavailable Crossagents tool."),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use poracode_supervisor::subagents::SubagentRunStatus;

    fn context(registry: &SubagentRegistry) -> CrossagentContext<'_> {
        CrossagentContext {
            registry,
            runs: None,
            delegate: None,
            crew: None,
        }
    }

    #[test]
    fn status_and_list_are_bound_to_the_calling_parent() {
        let registry = SubagentRegistry::default();
        registry
            .register("parent-a", "run-a", "child-a", "A")
            .expect("register A");
        registry
            .register("parent-b", "run-b", "child-b", "B")
            .expect("register B");
        registry
            .append_transcript("run-b", "private")
            .expect("append B");
        registry
            .settle("run-a", SubagentRunStatus::Completed)
            .expect("settle A");
        let list = call(
            "list_runs",
            &json!({"threadId":"parent-b"}),
            "parent-a",
            &[],
            &context(&registry),
            || Value::Null,
        );
        let list: Value =
            serde_json::from_str(list["content"][0]["text"].as_str().expect("list text"))
                .expect("list JSON");
        assert_eq!(list.as_array().expect("array").len(), 1);
        assert_eq!(list[0]["run_id"], "run-a");
        let status = call(
            "get_status",
            &json!({"run_id":"run-b"}),
            "parent-a",
            &[],
            &context(&registry),
            || Value::Null,
        );
        assert!(!status.to_string().contains("private"));
        let status = call(
            "get_status",
            &json!({"run_id":"run-a"}),
            "parent-a",
            &[],
            &context(&registry),
            || Value::Null,
        );
        assert!(status.to_string().contains("completed"));
    }

    #[test]
    fn disabled_and_unknown_tools_do_not_resolve_the_catalog() {
        let registry = SubagentRegistry::default();
        let disabled = vec!["list_agents".to_owned(), "spawn_agent".to_owned()];
        let tools = tools_list(&disabled);
        assert!(!tools.to_string().contains("list_agents"));
        for name in [
            "list_agents",
            "run_agent",
            "spawn_agents",
            "run_workflow",
            "unknown",
        ] {
            let reply = call(
                name,
                &json!({}),
                "parent",
                &disabled,
                &context(&registry),
                || panic!("unexpected catalog read"),
            );
            assert_eq!(reply["isError"], true);
        }
    }

    #[test]
    fn discovery_uses_only_ranked_catalog_and_filters_model() {
        let registry = SubagentRegistry::default();
        let reply = call(
            "get_agent",
            &json!({"id":"codex","model":"m2"}),
            "parent",
            &[],
            &context(&registry),
            || {
                json!({
                    "ranked":[
                        {"provider":"codex","label":"Codex","model":{"id":"m1","label":"M1"},"execution":"structured"},
                        {"provider":"codex","label":"Codex","model":{"id":"m2","label":"M2"},"execution":"structured"}
                    ]
                })
            },
        );
        let value: Value =
            serde_json::from_str(reply["content"][0]["text"].as_str().expect("text"))
                .expect("JSON");
        assert_eq!(value["models"][0]["value"], "m2");
        assert_eq!(value["models"].as_array().expect("models").len(), 1);
    }

    #[test]
    fn any_ranked_provider_and_model_can_be_chosen_with_its_preferred_settings() {
        let catalog = json!({"ranked":[
            {"provider":"first","model":{"id":"a"},"reasoning":"high","fast":true},
            {"provider":"second:work","model":{"id":"b"}},
            {"provider":"second:work","model":{"id":"c"},"reasoning":"low"}
        ]});
        let pick = |args: Value| delegation(&args, "task", &catalog);
        let default = pick(json!({})).expect("first ranked");
        assert_eq!(
            (default.provider.as_str(), default.model.as_str()),
            ("first", "a")
        );
        assert_eq!(default.effort.as_deref(), Some("high"));
        assert_eq!(default.fast, Some(true));
        let chosen = pick(json!({"provider":"second:work","model":"c"})).expect("chosen");
        assert_eq!(chosen.provider, "second:work");
        assert_eq!(chosen.effort.as_deref(), Some("low"));
        assert!(pick(json!({"provider":"absent"})).is_err());
        assert!(pick(json!({"provider":"first","model":"c"})).is_err());
    }

    #[test]
    fn crew_instructions_answers_with_the_roster_or_says_there_is_none() {
        let registry = SubagentRegistry::default();
        let crew = Crew::parse(&json!({"crew":{"version":1,"policy":"crew-first","roles":[
            {"id":"scout","label":"Scout","selection":{"agentKind":"a","model":"m"}}]}}));
        for (crew, expected) in [
            (crew.as_ref(), "- scout (Scout): a/m."),
            (None, ABSENT_TEXT),
        ] {
            let mut context = context(&registry);
            context.crew = crew;
            let reply = call(
                "crew_instructions",
                &json!({}),
                "parent",
                &[],
                &context,
                || Value::Null,
            );
            let text = reply["content"][0]["text"].as_str().unwrap_or_default();
            assert!(text.contains(expected), "{text}");
        }
    }
}
