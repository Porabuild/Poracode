use super::crossagent_crew::{ABSENT_TEXT, Crew};
use super::crossagent_spawn::{self, Delegation};
use super::subagent_runs::SubagentRuns;
use poracode_supervisor::SubagentRegistry;
use serde_json::{Value, json};
use std::time::Duration;

const TOOLS: &[(&str, &str, &str)] = &[
    (
        "spawn_agent",
        "Delegate only after the user's explicit request. Pass prompt for one worker, or tasks for several. Waits by default; background=true returns run ids at once.",
        r#"{"type":"object","properties":{"prompt":{"type":"string"},"name":{"type":"string","description":"Short action and target."},"provider":{"type":"string"},"model":{"type":"string"},"reasoning":{"type":"string"},"fast":{"type":"boolean"},"role":{"type":"string","description":"Crew role id; sets the agent, model and settings."},"user_requested":{"type":"boolean","description":"The user asked for this agent on a Crew only thread."},"permissions":{"type":"string","enum":["full-access"],"description":"A worker never gets more than this thread has."},"fallbacks":{"type":"array","maxItems":3,"items":{"type":"object","required":["provider"],"properties":{"provider":{"type":"string"},"model":{"type":"string"},"reasoning":{"type":"string"},"fast":{"type":"boolean"}}}},"retry_on":{"type":"string","enum":["startup","any-failure"],"description":"Which failures move to a fallback. Default startup."},"tasks":{"type":"array","minItems":1,"maxItems":128,"items":{"type":"object","required":["prompt"],"properties":{"prompt":{"type":"string"},"name":{"type":"string"},"provider":{"type":"string"},"model":{"type":"string"},"reasoning":{"type":"string"},"fast":{"type":"boolean"},"role":{"type":"string"}}}},"background":{"type":"boolean"},"timeout_s":{"type":"number"},"full_output":{"type":"boolean"}}}"#,
    ),
    (
        "steer_agent",
        "Continue a completed worker in its session (returns a new run_id), or rarely correct a working one for a material blocker. Waits by default.",
        r#"{"type":"object","required":["run_id","prompt"],"properties":{"run_id":{"type":"string"},"prompt":{"type":"string","minLength":1},"name":{"type":"string","description":"Label for a completed worker's next task."},"background":{"type":"boolean"},"timeout_s":{"type":"number"},"full_output":{"type":"boolean"}}}"#,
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
                "destructiveHint":matches!(*name,"spawn_agent"|"steer_agent"|"cancel"),"idempotentHint":matches!(*name,"crew_instructions"|"list_agents"|"get_agent"|"get_status"|"list_runs"|"wait_for_agent"),"openWorldHint":matches!(*name,"spawn_agent"|"steer_agent")}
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

/// Starts delegations for the calling parent and returns their run ids.
pub(crate) type Delegate<'a> = dyn Fn(&[Delegation]) -> Result<Vec<String>, String> + 'a;

/// Corrects or continues a run; returns the run to wait for and the one it
/// follows.
pub(crate) type Steer<'a> =
    dyn Fn(&str, &str, Option<&str>) -> Result<(String, Option<String>), String> + 'a;

pub(crate) struct CrossagentContext<'a> {
    pub(crate) registry: &'a SubagentRegistry,
    pub(crate) runs: Option<&'a SubagentRuns>,
    pub(crate) delegate: Option<&'a Delegate<'a>>,
    pub(crate) steer: Option<&'a Steer<'a>>,
    pub(crate) crew: Option<&'a Crew>,
}

/// Wait for runs this call started and report them.
fn joined(
    context: &CrossagentContext<'_>,
    runs: &SubagentRuns,
    parent: &str,
    ids: &[String],
    args: &Value,
) -> Result<Vec<Value>, &'static str> {
    let completed = runs
        .wait(parent, ids, wait_timeout(args), false)
        .map_err(|_| "Unable to wait for the requested runs.")?;
    let budget = 65_536 / completed.len().max(1);
    Ok(completed
        .iter()
        .map(|run| {
            let full = (args["full_output"] == true)
                .then(|| context.registry.run_tail(run.run_id(), budget))
                .flatten();
            let mut value = run_status(full.as_ref().unwrap_or(run), budget);
            if let Some(full) = &full {
                value["output"] = json!(full.transcript_tail());
            }
            pending(value, runs.pending_requests(parent, run.run_id()))
        })
        .collect())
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
            let requests = match crossagent_spawn::plan(args, &snapshot(), context.crew) {
                Ok(requests) => requests,
                Err(message) => return error(&message),
            };
            let ids = match delegate(&requests) {
                Ok(ids) => ids,
                Err(message) => return error(&message),
            };
            let batch = args.get("tasks").is_some();
            let values = if args["background"] == true {
                ids.iter()
                    .map(|id| json!({"run_id":id,"status":"running"}))
                    .collect()
            } else {
                match joined(context, runs, parent, &ids, args) {
                    Ok(values) => values,
                    Err(message) => return error(message),
                }
            };
            if batch {
                run_result(json!(values))
            } else {
                run_result(json!(values.into_iter().next()))
            }
        }
        "steer_agent" => {
            let (Some(runs), Some(steer)) = (runs, context.steer) else {
                return error("Delegation is unavailable for this parent.");
            };
            if args.as_object().is_none_or(|options| {
                options.keys().any(|key| {
                    !matches!(
                        key.as_str(),
                        "run_id" | "prompt" | "name" | "background" | "timeout_s" | "full_output"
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
            let (next, continued) = match steer(id, prompt, name) {
                Ok(next) => next,
                Err(message) => return error(&message),
            };
            let mut value = if args["background"] == true {
                json!({"run_id":next,"status":"accepted"})
            } else {
                match joined(context, runs, parent, std::slice::from_ref(&next), args) {
                    Ok(values) => values.into_iter().next().unwrap_or(Value::Null),
                    Err(message) => return error(message),
                }
            };
            if let Some(continued) = continued {
                value["continued_from"] = json!(continued);
            }
            run_result(value)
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
            steer: None,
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
