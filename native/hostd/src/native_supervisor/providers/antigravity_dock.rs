//! What the background-task dock lists for `agy`: background commands and the
//! timers it sets with `schedule`. `agy` offers no way to stop one of them.

use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde_json::{Map, Value, json};

use super::ProviderEventSink;
use super::canonical_mapper::CanonicalTurnMapper;

const MAX_ENTRIES: usize = 64;
/// The contract's limit on a command, in UTF-16 units.
const MAX_COMMAND_UNITS: usize = 16_384;
const MAX_SCHEDULE_CHARS: usize = 200;

static SCHEDULE_TITLE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*(?:run(?:ning)? )?schedule\??\s*$").ok());

/// Whether a call is `agy`'s `schedule` tool.
pub(super) fn is_schedule(update: &Value) -> bool {
    ["name", "title"].iter().any(|key| {
        let text = update[*key].as_str();
        text.zip(SCHEDULE_TITLE.as_ref())
            .is_some_and(|(text, re)| re.is_match(text))
    })
}

fn duration(seconds: f64) -> String {
    let whole = seconds.round().max(1.0) as u64;
    let parts: Vec<String> = [
        (whole / 3600, 'h'),
        (whole % 3600 / 60, 'm'),
        (whole % 60, 's'),
    ]
    .into_iter()
    .filter(|(count, _)| *count > 0)
    .map(|(count, unit)| format!("{count}{unit}"))
    .collect();
    parts.join(" ")
}

/// How a scheduled timer or cron reads in the dock.
pub(super) fn schedule_description(input: &Value) -> Option<String> {
    let line = |key: &str| {
        let text = input[key].as_str()?;
        let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
        (!joined.is_empty()).then_some(joined)
    };
    let label = input["DurationSeconds"]
        .as_f64()
        .filter(|seconds| seconds.is_finite() && *seconds > 0.0)
        .map(|seconds| format!("Timer ({})", duration(seconds)))
        .or_else(|| line("CronExpression").map(|cron| format!("Cron ({cron})")));
    let text = match (label, line("Prompt")) {
        (Some(label), Some(prompt)) => format!("{label}: {prompt}"),
        (Some(label), None) => label,
        (None, prompt) => prompt?,
    };
    if text.chars().count() <= MAX_SCHEDULE_CHARS {
        return Some(text);
    }
    let cut: String = text.chars().take(MAX_SCHEDULE_CHARS - 1).collect();
    Some(format!("{cut}\u{2026}"))
}

fn capped(command: &str) -> String {
    let mut units = 0;
    command
        .trim()
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= MAX_COMMAND_UNITS
        })
        .collect()
}

#[derive(Clone)]
pub(super) struct Entry {
    /// The call whose row this work runs under.
    pub(super) call: String,
    monitor: bool,
    pub(super) description: String,
    command: Option<String>,
    started_at: u64,
}

impl Entry {
    pub(super) fn command(call: &str, command: Option<&str>, description: &str) -> Self {
        Self {
            call: call.to_owned(),
            monitor: false,
            description: capped(description),
            command: command.map(capped).filter(|command| !command.is_empty()),
            started_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |time| time.as_millis() as u64),
        }
    }

    pub(super) fn monitor(call: &str, description: &str) -> Self {
        Self {
            monitor: true,
            ..Self::command(call, None, description)
        }
    }
}

#[derive(Default)]
pub(super) struct Dock {
    /// By task id, or by call id until one is known.
    tasks: Vec<(String, Entry)>,
    /// Commands that may still finish before they reach the background.
    pending: Vec<Entry>,
    /// The arguments of running calls: an approval update may carry none.
    inputs: Vec<(String, Map<String, Value>)>,
    published: String,
}

impl Dock {
    /// The arguments of `call` as known so far.
    pub(super) fn input(&mut self, call: &str, reported: &Value) -> Value {
        let at = match self.inputs.iter().position(|(id, _)| id == call) {
            Some(at) => at,
            None => {
                if self.inputs.len() >= MAX_ENTRIES {
                    self.inputs.remove(0);
                }
                self.inputs.push((call.to_owned(), Map::new()));
                self.inputs.len() - 1
            }
        };
        let known = &mut self.inputs[at].1;
        if let Some(reported) = reported.as_object() {
            known.extend(reported.clone());
        }
        Value::Object(known.clone())
    }

    pub(super) fn tracks(&self, call: &str) -> bool {
        self.tasks.iter().any(|(_, entry)| entry.call == call)
    }

    /// Lists `entry` under `task`. A task another call already owns stays its.
    pub(super) fn track(&mut self, task: Option<&str>, mut entry: Entry) {
        let at_call = self
            .tasks
            .iter()
            .position(|(_, known)| known.call == entry.call);
        let key = task
            .map(str::to_owned)
            .or_else(|| at_call.map(|at| self.tasks[at].0.clone()))
            .unwrap_or_else(|| entry.call.clone());
        let at_key = self.tasks.iter().position(|(known, _)| *known == key);
        if at_key.is_some_and(|at| {
            let owner = &self.tasks[at].1.call;
            *owner != entry.call && !owner.starts_with("agy-task:")
        }) {
            return;
        }
        self.pending.retain(|known| known.call != entry.call);
        match at_key.or(at_call) {
            Some(at) => {
                let known = &self.tasks[at].1;
                entry.started_at = known.started_at;
                if entry.command.is_none() {
                    entry.command.clone_from(&known.command);
                }
                if entry.description.is_empty() {
                    entry.description.clone_from(&known.description);
                }
                self.tasks[at] = (key, entry);
                // An earlier listing of the same call under another key.
                if let (Some(by_key), Some(by_call)) = (at_key, at_call)
                    && by_key != by_call
                {
                    self.tasks.remove(by_call);
                }
            }
            None if self.tasks.len() < MAX_ENTRIES => self.tasks.push((key, entry)),
            None => {}
        }
    }

    /// Holds a command back until it is seen to outlive its call.
    pub(super) fn defer(&mut self, entry: Entry) {
        match self
            .pending
            .iter()
            .position(|known| known.call == entry.call)
        {
            Some(at) => {
                let started_at = self.pending[at].started_at;
                self.pending[at] = Entry {
                    started_at,
                    ..entry
                };
            }
            None if self.pending.len() < MAX_ENTRIES => self.pending.push(entry),
            None => {}
        }
    }

    /// The call ended.
    pub(super) fn done(&mut self, call: &str) {
        self.tasks.retain(|(_, entry)| entry.call != call);
        self.pending.retain(|entry| entry.call != call);
        self.inputs.retain(|(id, _)| id != call);
    }

    /// The task was reported finished.
    pub(super) fn finish(&mut self, task: &str) {
        self.tasks.retain(|(key, _)| key != task);
    }

    /// The model went on, so what is still running is in the background.
    /// Returns those calls.
    pub(super) fn resume(&mut self) -> Vec<String> {
        let pending = std::mem::take(&mut self.pending);
        pending
            .into_iter()
            .map(|entry| {
                let call = entry.call.clone();
                self.track(None, entry);
                call
            })
            .collect()
    }

    /// After a turn, lists what still has a running row.
    pub(super) fn settle(&mut self, mapper: &CanonicalTurnMapper) {
        for entry in std::mem::take(&mut self.pending) {
            if mapper.acp_detached.contains_key(&entry.call) {
                self.track(None, entry);
            }
        }
        self.tasks.retain(|(_, entry)| {
            mapper.open_tools.contains_key(&entry.call)
                || mapper.acp_detached.contains_key(&entry.call)
        });
    }

    pub(super) fn clear(&mut self) {
        self.tasks.clear();
        self.pending.clear();
        self.inputs.clear();
    }

    /// Reports the list when it changed.
    pub(super) fn publish(&mut self, thread_id: &str, sink: &dyn ProviderEventSink) {
        let tasks: Vec<Value> = self
            .tasks
            .iter()
            .map(|(key, entry)| {
                let mut task = json!({
                    "taskId": key,
                    "kind": if entry.monitor { "other" } else { "command" },
                    "category": if entry.monitor { "monitor" } else { "command" },
                    "description": entry.description,
                    "startedAt": entry.started_at,
                });
                if let Some(command) = &entry.command {
                    task["command"] = json!(command);
                }
                task
            })
            .collect();
        let next = if tasks.is_empty() {
            String::new()
        } else {
            json!(tasks).to_string()
        };
        if next == self.published {
            return;
        }
        self.published = next;
        sink.on_runtime_event(json!({
            "type": "background_tasks.changed", "threadId": thread_id, "tasks": tasks,
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schedules_read_as_timers_and_crons() {
        let timer = json!({ "DurationSeconds": 120, "Prompt": "Check\n CI" });
        assert_eq!(
            schedule_description(&timer).as_deref(),
            Some("Timer (2m): Check CI")
        );
        let cron = json!({ "CronExpression": "*/5 * * * *" });
        assert_eq!(
            schedule_description(&cron).as_deref(),
            Some("Cron (*/5 * * * *)")
        );
        assert_eq!(schedule_description(&json!({})), None);
        for title in [
            "schedule",
            "Run schedule",
            "Run schedule?",
            "Running schedule",
        ] {
            assert!(is_schedule(&json!({ "title": title })), "{title}");
        }
        assert!(!is_schedule(&json!({ "title": "schedule a meeting" })));
    }

    #[test]
    fn a_command_is_cut_to_the_contract_limit_between_characters() {
        let long = format!("{}\u{1F600}", "a".repeat(MAX_COMMAND_UNITS - 1));
        assert_eq!(capped(&long).len(), MAX_COMMAND_UNITS - 1);
    }
}
