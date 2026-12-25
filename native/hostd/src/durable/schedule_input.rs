//! Validation of client schedule definitions, mirroring
//! `scheduledTaskInputSchema`: invalid values are refused, unknown keys are
//! dropped, and stored spellings are normalized.

use poracode_hostdb_writer::reader::is_recognized_selection_binding;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::recurrence::{Recurrence, canonical_time_zone, normalize_cron};
use super::{format_iso_ms, parse_iso_ms};
use crate::native_supervisor::terminal::script_lines;

/// The agent and model stored for an automation that runs a shell command. No
/// agent has this name, so a host or client too old to know about shell commands
/// can still read the schedule but fails to launch it, rather than handing the
/// command to an agent as a prompt.
pub(crate) const SHELL_AGENT_KIND: &str = "shell";

/// What fits on every platform's command line once encoded.
const MAX_COMMAND_CHARS: usize = 8_000;

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Automation {
    pub version: u8,
    pub mode: ExecutionMode,
    pub max_runtime_seconds: u32,
    pub max_iterations: Option<u32>,
    pub stop_on_error: bool,
    pub misfire_policy: MisfirePolicy,
    pub retry_policy: RetryPolicy,
    pub completion_policy: CompletionPolicy,
    #[serde(default, skip_serializing_if = "Action::is_agent")]
    pub action: Action,
    /// UTC. No scheduled run starts after it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ends_at: Option<String>,
}

/// What a run does with the schedule's prompt.
#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Action {
    /// Sends it to an agent.
    #[default]
    Agent,
    /// Runs it as a shell command in the project's folder.
    Shell,
}

impl Action {
    #[allow(clippy::trivially_copy_pass_by_ref)] // serde passes a reference
    fn is_agent(&self) -> bool {
        *self == Self::Agent
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum ExecutionMode {
    NewThread,
    Heartbeat { target_thread_id: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum MisfirePolicy {
    Skip,
    Coalesce,
    RunLatest,
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum RetryPolicy {
    None,
    Fixed {
        max_attempts: u32,
        delay_seconds: u32,
    },
    Exponential {
        max_attempts: u32,
        initial_delay_seconds: u32,
        max_delay_seconds: u32,
    },
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum CompletionPolicy {
    None,
    AiEvaluated {
        stop_when: String,
        confidence_threshold: f64,
    },
}

impl Default for Automation {
    fn default() -> Self {
        Self {
            version: 1,
            mode: ExecutionMode::NewThread,
            max_runtime_seconds: 3_600,
            max_iterations: None,
            stop_on_error: false,
            misfire_policy: MisfirePolicy::Coalesce,
            retry_policy: RetryPolicy::None,
            completion_policy: CompletionPolicy::None,
            action: Action::Agent,
            ends_at: None,
        }
    }
}

impl Automation {
    pub(crate) fn parse(value: &Value) -> Result<Self, String> {
        let mut automation =
            Self::deserialize(value).map_err(|e| format!("Invalid automation settings: {e}"))?;
        let seconds = |n: u32| (1..=3_600).contains(&n);
        let attempts = |n: u32| (2..=6).contains(&n);
        let retry_ok = match automation.retry_policy {
            RetryPolicy::None => true,
            RetryPolicy::Fixed {
                max_attempts,
                delay_seconds,
            } => attempts(max_attempts) && seconds(delay_seconds),
            RetryPolicy::Exponential {
                max_attempts,
                initial_delay_seconds,
                max_delay_seconds,
            } => {
                attempts(max_attempts)
                    && seconds(initial_delay_seconds)
                    && seconds(max_delay_seconds)
                    && max_delay_seconds >= initial_delay_seconds
            }
        };
        let completion_ok = match &mut automation.completion_policy {
            CompletionPolicy::None => true,
            CompletionPolicy::AiEvaluated {
                stop_when,
                confidence_threshold,
            } => {
                *stop_when = stop_when.trim().to_owned();
                within(stop_when, 2_000)
                    && (0.0..=1.0).contains(confidence_threshold)
                    && matches!(automation.mode, ExecutionMode::Heartbeat { .. })
            }
        };
        let target_ok = !matches!(
            &automation.mode,
            ExecutionMode::Heartbeat { target_thread_id } if target_thread_id.is_empty()
        );
        if let Some(ends_at) = &automation.ends_at {
            let ms = parse_iso_ms(ends_at)
                .filter(|_| ends_at.contains('T') && ends_at.ends_with('Z'))
                .ok_or("An end date needs a UTC date and time.")?;
            automation.ends_at = Some(format_iso_ms(ms));
        }
        if automation.action == Action::Shell && automation.mode != ExecutionMode::NewThread {
            return Err("A shell command cannot continue a conversation.".to_owned());
        }
        if automation.version == 1
            && (60..=86_400).contains(&automation.max_runtime_seconds)
            && automation
                .max_iterations
                .is_none_or(|n| (1..=100).contains(&n))
            && retry_ok
            && completion_ok
            && target_ok
        {
            Ok(automation)
        } else {
            Err("Invalid automation settings.".to_owned())
        }
    }

    pub(crate) fn is_shell(&self) -> bool {
        self.action == Action::Shell
    }

    /// When the schedule ends.
    pub(crate) fn end_ms(&self) -> Option<u64> {
        self.ends_at.as_deref().and_then(parse_iso_ms)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    runtime_variant: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fast: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_size: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    selection_binding: Option<Value>,
}

/// JavaScript string length, which the client schemas count.
fn within(text: &str, max: usize) -> bool {
    !text.is_empty() && text.encode_utf16().count() <= max
}

fn text(input: &Value, key: &str, max: usize) -> Result<Value, String> {
    input[key]
        .as_str()
        .map(str::trim)
        .filter(|text| within(text, max))
        .map(Value::from)
        .ok_or_else(|| format!("Schedule {key} must be 1 to {max} characters."))
}

fn config(value: &Value) -> Result<Value, String> {
    let invalid = || "Invalid schedule model configuration.".to_owned();
    let config = Config::deserialize(value).map_err(|_| invalid())?;
    if config.model.is_empty()
        || config.runtime_variant.as_deref() == Some("")
        || config
            .selection_binding
            .as_ref()
            .is_some_and(|binding| !is_recognized_selection_binding(binding))
    {
        return Err(invalid());
    }
    serde_json::to_value(config).map_err(|_| invalid())
}

/// The repositories a run's own thread folder gets.
fn repositories(value: &Value) -> Result<Value, String> {
    let invalid = || "Invalid schedule repositories.".to_owned();
    let list = value
        .as_array()
        .filter(|list| !list.is_empty())
        .ok_or_else(invalid)?;
    let mut seen = std::collections::HashSet::new();
    list.iter()
        .map(|entry| {
            let id = entry["repositoryId"].as_str().ok_or_else(invalid)?;
            if id.len() > 4_096 || !seen.insert(id) {
                return Err(invalid());
            }
            let mut kept = json!({ "repositoryId": id });
            match &entry["baseBranch"] {
                Value::Null => {}
                Value::String(base) if within(base, 1_024) => kept["baseBranch"] = json!(base),
                _ => return Err(invalid()),
            }
            Ok(kept)
        })
        .collect()
}

/// The canonical form of a recurrence the host can compute.
fn recurrence(value: &Value) -> Result<Value, String> {
    let mut value = value.clone();
    if let Some(record) = value.as_object_mut() {
        if let Some(expression) = record.get("expression").and_then(Value::as_str) {
            let expression = normalize_cron(expression);
            if expression.len() > 120 {
                return Err("Invalid five-field cron expression.".to_owned());
            }
            record.insert("expression".into(), json!(expression));
        }
        if let Some(zone) = record.get("timeZone").filter(|zone| !zone.is_null()) {
            let zone = zone
                .as_str()
                .and_then(|zone| canonical_time_zone(zone.trim()))
                .ok_or_else(|| "Invalid IANA time zone.".to_owned())?;
            record.insert("timeZone".into(), json!(zone));
        }
    }
    Recurrence::parse(&value)?;
    let keys: &[&str] = match value["kind"].as_str() {
        Some("once") => {
            if !value["runAt"]
                .as_str()
                .is_some_and(|at| at.as_bytes().get(10) == Some(&b'T') && at.ends_with('Z'))
            {
                return Err("A one-time run needs a UTC date and time.".to_owned());
            }
            &["kind", "runAt"]
        }
        Some("interval") => &["kind", "every", "unit"],
        Some("hourly") => &["kind", "minute"],
        Some("weekly") => {
            if let Some(days) = value["days"].as_array_mut() {
                days.sort_by_key(Value::as_i64);
                days.dedup();
            }
            &["kind", "days", "time", "timeZone"]
        }
        _ => &["kind", "expression", "timeZone"],
    };
    Ok(keys
        .iter()
        .filter_map(|key| {
            value
                .get(*key)
                .filter(|v| !v.is_null())
                .map(|v| ((*key).to_owned(), v.clone()))
        })
        .collect::<Map<_, _>>()
        .into())
}

pub(crate) struct ScheduleInput {
    /// `name`, `prompt`, `agentKind`, `config`, `recurrence`, `enabled`, and
    /// `projectId` and `repositories` when the client sent them. An older client
    /// never sends `repositories`, so its edits keep the stored choice.
    pub fields: Map<String, Value>,
    pub automation: Option<Automation>,
    /// Clients that predate these settings leave them out.
    names_action: bool,
    names_end: bool,
}

impl ScheduleInput {
    pub(crate) fn parse(input: &Value) -> Result<Self, String> {
        if !input.is_object() {
            return Err("Schedule task is required.".to_owned());
        }
        let agent_kind = input["agentKind"]
            .as_str()
            .filter(|kind| !kind.is_empty())
            .ok_or_else(|| "Schedule agentKind is required.".to_owned())?;
        let enabled = input["enabled"]
            .as_bool()
            .ok_or_else(|| "Schedule enabled must be a boolean.".to_owned())?;
        let mut fields = Map::new();
        fields.insert("name".into(), text(input, "name", 120)?);
        fields.insert("prompt".into(), text(input, "prompt", 50_000)?);
        fields.insert("agentKind".into(), json!(agent_kind));
        fields.insert("config".into(), config(&input["config"])?);
        fields.insert("recurrence".into(), recurrence(&input["recurrence"])?);
        fields.insert("enabled".into(), json!(enabled));
        match input.get("projectId") {
            None => {}
            Some(id @ (Value::Null | Value::String(_))) => {
                fields.insert("projectId".into(), id.clone());
            }
            Some(_) => return Err("Schedule projectId must be a string or null.".to_owned()),
        }
        match input.get("repositories") {
            None => {}
            Some(Value::Null) => {
                fields.insert("repositories".into(), Value::Null);
            }
            Some(chosen) => {
                fields.insert("repositories".into(), repositories(chosen)?);
            }
        }
        let automation = input.get("automation").map(Automation::parse).transpose()?;
        let names = |key: &str| input["automation"].get(key).is_some();
        Ok(Self {
            names_action: names("action"),
            names_end: names("endsAt"),
            fields,
            automation,
        })
    }

    /// The settings to store, given those of the schedule being edited. Checks
    /// them against the other fields, and gives a shell command its agent.
    pub(crate) fn settle_automation(
        &mut self,
        previous: Option<&Automation>,
    ) -> Result<Automation, String> {
        let mut automation = self
            .automation
            .take()
            .or_else(|| previous.cloned())
            .unwrap_or_default();
        let shell_agent = self.fields["agentKind"] == SHELL_AGENT_KIND;
        if !self.names_action {
            // Choosing an agent for a shell command makes it an agent's prompt.
            let was_shell = previous.is_some_and(Automation::is_shell);
            automation.action = if was_shell && shell_agent {
                Action::Shell
            } else {
                Action::Agent
            };
        }
        if !self.names_end {
            automation.ends_at = previous.and_then(|previous| previous.ends_at.clone());
        }
        if !automation.is_shell() {
            if shell_agent {
                return Err("Choose an agent for this automation.".to_owned());
            }
            return Ok(automation);
        }
        if automation.mode != ExecutionMode::NewThread {
            return Err("A shell command cannot continue a conversation.".to_owned());
        }
        let command = self.fields["prompt"].as_str().unwrap_or_default();
        if !within(command, MAX_COMMAND_CHARS) {
            return Err(format!(
                "A shell command must be at most {MAX_COMMAND_CHARS} characters."
            ));
        }
        if script_lines(command).is_empty() {
            return Err("The shell command has nothing to run.".to_owned());
        }
        self.fields
            .insert("agentKind".into(), json!(SHELL_AGENT_KIND));
        self.fields
            .insert("config".into(), json!({ "model": SHELL_AGENT_KIND }));
        Ok(automation)
    }
}
