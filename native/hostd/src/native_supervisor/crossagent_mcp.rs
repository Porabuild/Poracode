//! The Crossagents MCP server: what a lead calls to delegate work, follow it
//! and steer how it is routed.

use super::crossagent_crew::{ABSENT_TEXT, Crew};
use super::crossagent_preferences::Preferences;
use super::crossagent_spawn::{self, Delegation};
use super::subagent_runs::SubagentRuns;
use poracode_supervisor::SubagentRegistry;
use serde_json::{Value, json};

mod delegation;
mod discovery;
pub(crate) mod keepalive;
mod reads;
#[cfg(test)]
mod session_tests;
mod tools;
mod workflow;

pub(crate) use tools::tools_list;
pub(crate) use workflow::WorkflowHost;

const WAIT_AGAIN: &str = "Call crossagents.wait_for_agent with only required running IDs. Do not poll status or steer just because the worker is still running. Do not end the turn expecting a completion notification.";
const NEEDS_INPUT: &str = "A worker needs input or approval. Attend to its pending request before waiting again; do not resend the task or steer it.";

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

fn result(value: Value) -> Value {
    json!({"content":[{"type":"text","text":value.to_string()}]})
}

/// A result, followed by what the lead should do next.
fn with_instruction(value: Value, instruction: Option<&str>) -> Value {
    let mut reply = result(value);
    if let (Some(instruction), Some(content)) = (instruction, reply["content"].as_array_mut()) {
        content.push(json!({"type":"text","text":instruction}));
    }
    reply
}

/// A run result, followed by what the lead should do about an unsettled run.
fn run_result(value: Value) -> Value {
    let runs: Vec<&Value> = match value.as_array() {
        Some(runs) => runs.iter().collect(),
        None => vec![&value],
    };
    let instruction = if runs.iter().any(|run| run["pending_requests"].is_u64()) {
        Some(NEEDS_INPUT)
    } else if runs.iter().any(|run| run["status"] == "running") {
        Some(WAIT_AGAIN)
    } else {
        None
    };
    with_instruction(value, instruction)
}

fn error(message: &str) -> Value {
    json!({"content":[{"type":"text","text":message}],"isError":true})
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
    pub(crate) preferences: Option<Preferences<'a>>,
    pub(crate) workflows: Option<WorkflowHost<'a>>,
}

fn preference_tool(
    name: &str,
    args: &Value,
    context: &CrossagentContext<'_>,
    catalog: &dyn Fn(&[String]) -> Value,
) -> Value {
    let Some(preferences) = context.preferences else {
        return error("Manual routing preferences are unavailable");
    };
    let outcome = match name {
        "list_routing_preferences" => preferences.list(),
        "set_routing_preference" => crossagent_spawn::task_tags(args)
            .and_then(|tags| preferences.set(args, &catalog(&tags))),
        _ => preferences.remove(args),
    };
    outcome.map_or_else(|message| error(&message), result)
}

/// Answer one tool call. `catalog` is the ranked roster for a task's tags; it
/// is read only for calls that need it.
pub(crate) fn call(
    name: &str,
    args: &Value,
    parent: &str,
    disabled: &[String],
    context: &CrossagentContext<'_>,
    catalog: &dyn Fn(&[String]) -> Value,
) -> Value {
    if parent.is_empty() || disabled_tool(name, disabled) {
        return error("Crossagents access denied.");
    }
    match name {
        "spawn_agent" | "run_agent" => delegation::spawn(args, parent, context, catalog),
        // The batch tool of earlier catalogs, which never waited for its runs.
        "spawn_agents" => {
            let mut args = args.clone();
            if let Some(args) = args.as_object_mut() {
                args.insert("background".into(), Value::Bool(true));
            }
            delegation::spawn(&args, parent, context, catalog)
        }
        "run_workflow" => workflow::call(args, parent, context, catalog),
        "steer_agent" => delegation::steer(args, parent, context, catalog),
        "wait_for_agent" | "wait_for_agents" => reads::wait(args, parent, context),
        "get_status" => reads::get_status(args, parent, context),
        "list_runs" => reads::list_runs(args, parent, context),
        "cancel" => reads::cancel(args, parent, context),
        "list_agents" | "get_agent" => {
            let snapshot = match crossagent_spawn::task_tags(args) {
                Ok(tags) => catalog(&tags),
                Err(message) => return error(&message),
            };
            let answer = if name == "list_agents" {
                discovery::list_agents(&snapshot)
            } else {
                discovery::get_agent(args, &snapshot)
            };
            answer.map_or_else(|message| error(&message), result)
        }
        "list_routing_preferences" | "set_routing_preference" | "remove_routing_preference" => {
            preference_tool(name, args, context, catalog)
        }
        "crew_instructions" => {
            let text = context
                .crew
                .map_or_else(|| ABSENT_TEXT.to_owned(), Crew::instructions);
            json!({"content":[{"type":"text","text":text}]})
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
            preferences: None,
            workflows: None,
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
            &|_| Value::Null,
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
            &|_| Value::Null,
        );
        assert!(!status.to_string().contains("private"));
        let status = call(
            "get_status",
            &json!({"run_id":"run-a"}),
            "parent-a",
            &[],
            &context(&registry),
            &|_| Value::Null,
        );
        assert!(status.to_string().contains("completed"));
    }

    #[test]
    fn older_spawn_names_still_delegate() {
        let registry = SubagentRegistry::default();
        for name in ["run_agent", "spawn_agents"] {
            let reply = call(
                name,
                &json!({"prompt":"task"}),
                "parent",
                &[],
                &context(&registry),
                &|_| Value::Null,
            );
            assert!(
                !reply.to_string().contains("Unknown or unavailable"),
                "{name}"
            );
        }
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
                &|_| panic!("unexpected catalog read"),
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
            &|_| {
                json!({
                    "ranked":[
                        {"provider":"codex","label":"Codex","model":{"id":"m1","label":"M1"},"execution":"structured"},
                        {"provider":"codex","label":"Codex","model":{"id":"m2","label":"M2"},"execution":"structured"}
                    ],
                    "catalog":{"codex":{"models":[{"value":"m1","label":"M1"},{"value":"m2","label":"M2 mini"}]}}
                })
            },
        );
        let value: Value =
            serde_json::from_str(reply["content"][0]["text"].as_str().expect("text"))
                .expect("JSON");
        assert_eq!(value["models"][0]["value"], "m2");
        assert_eq!(value["models"].as_array().expect("models").len(), 1);
        assert_eq!(value["models"][0]["tier"], "fast-cheap");

        let missing = call(
            "get_agent",
            &json!({"id":"absent"}),
            "parent",
            &[],
            &context(&registry),
            &|_| json!({"ranked":[],"catalog":{}}),
        );
        assert_eq!(missing["isError"], true);
        let text = missing["content"][0]["text"].as_str().expect("error text");
        assert!(text.contains("Unknown provider id: absent"), "{text}");
        assert!(text.contains("poracode.create_thread"), "{text}");
    }

    /// The names `BUILT_IN_MCP_SERVER_TOOL_NAMES` offers the settings screen.
    #[test]
    fn every_listed_tool_of_the_contract_is_advertised() {
        let contract = include_str!("../../../../src/shared/contracts/mcpServer.ts");
        let listed = contract
            .split("  crossagents: [")
            .nth(1)
            .and_then(|rest| rest.split(']').next())
            .expect("crossagents tool names");
        let expected: std::collections::BTreeSet<&str> = listed
            .split(',')
            .map(|name| name.trim().trim_matches('"'))
            .filter(|name| !name.is_empty())
            .collect();
        let tools = tools_list(&[]);
        let advertised: std::collections::BTreeSet<&str> = tools["tools"]
            .as_array()
            .expect("tools")
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        assert_eq!(advertised, expected);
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
                &|_| Value::Null,
            );
            let text = reply["content"][0]["text"].as_str().unwrap_or_default();
            assert!(text.contains(expected), "{text}");
        }
    }
}
