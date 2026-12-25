//! `agy` work that outlives the reply: the rows it keeps running and the
//! reports that end them.
//!
//! A launch receipt names the task; the report that later arrives as reply text
//! names it again. A report for a task no row is known by, such as one from
//! before the host restarted, gets a row of its own.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::ProviderEventSink;
use super::antigravity_dock::{Dock, Entry, is_schedule, schedule_description};
use super::antigravity_task_reports::{Phase, Report};
use super::canonical_mapper::CanonicalTurnMapper;

const COMMAND: &str = "command_execution";

macro_rules! pattern {
    ($name:ident, $source:expr) => {
        static $name: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new($source).ok());
    };
}

pattern!(SIGNAL, r"(?i)\bbackground\s+task\b");
pattern!(
    SIGNALED_ID,
    r#"(?i)task id(?:\s*:\s*|\s+is\s+|\s+)["']?([^"'\s]+)["']?"#
);
pattern!(
    FULL_ID,
    r"(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/task-\d+"
);
pattern!(
    CONVERSATION,
    r"(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
);
pattern!(TASK_NUMBER, r"(?i)task-\d+");
pattern!(WAIT_FOR, r"(?i)\bwait(?:ing)?\s+for\b");
pattern!(IN_BACKGROUND, r"(?i)\bbackground\b");

const OUTPUT_KEYS: [&str; 4] = ["combinedOutput", "formatted_output", "output", "text"];

fn matched<'a>(pattern: &LazyLock<Option<Regex>>, text: &'a str) -> Option<&'a str> {
    pattern.as_ref()?.find(text).map(|found| found.as_str())
}

/// The text of a tool result: a string, content blocks or an output field.
fn texts(source: &Value) -> Vec<&str> {
    let found: Vec<Option<&str>> = match source {
        Value::String(text) => vec![Some(text)],
        Value::Array(blocks) => blocks
            .iter()
            .map(|block| match block["type"].as_str() {
                Some("text") => block["text"].as_str(),
                Some("content") => block["content"]["text"].as_str(),
                _ => None,
            })
            .collect(),
        Value::Object(_) => OUTPUT_KEYS
            .iter()
            .map(|key| source[*key].as_str())
            .collect(),
        _ => Vec::new(),
    };
    found
        .into_iter()
        .flatten()
        .filter(|text| !text.is_empty())
        .collect()
}

/// The task a launch receipt says went to the background.
fn signaled_task(source: &Value) -> Option<String> {
    if let Some(id) = ["taskId", "task_id"]
        .iter()
        .find_map(|key| source[*key].as_str().filter(|id| !id.trim().is_empty()))
    {
        return Some(id.trim().to_owned());
    }
    let texts = texts(source);
    if !texts.iter().any(|text| matched(&SIGNAL, text).is_some()) {
        return None;
    }
    texts.iter().find_map(|text| {
        let id = SIGNALED_ID.as_ref()?.captures(text)?.get(1)?.as_str();
        Some(id.trim_end_matches(['.', ',']).to_owned())
    })
}

/// Whether a result is the command's own output, not a launch receipt.
fn has_output(raw: &Value) -> bool {
    if let Value::String(text) = raw {
        return !text.trim().is_empty() && matched(&SIGNAL, text).is_none();
    }
    let texts: Vec<&str> = texts(raw)
        .into_iter()
        .filter(|text| !text.trim().is_empty())
        .collect();
    if !texts.is_empty() {
        return texts.iter().any(|text| matched(&SIGNAL, text).is_none());
    }
    raw["exitCode"].is_number() || raw["exit_code"].is_number()
}

#[derive(PartialEq)]
enum Launch {
    /// Sent to the background as it starts.
    Background,
    /// A poll that only waits for background work.
    Wait,
    Other,
}

fn launch(input: &Value) -> Launch {
    if input["IsDaemon"] == true {
        return Launch::Background;
    }
    let said = format!(
        "{} {}",
        input["toolAction"].as_str().unwrap_or(""),
        input["toolSummary"].as_str().unwrap_or("")
    );
    if matched(&WAIT_FOR, &said).is_some() {
        Launch::Wait
    } else if input["WaitMsBeforeAsync"].is_number() && matched(&IN_BACKGROUND, &said).is_some() {
        Launch::Background
    } else {
        Launch::Other
    }
}

/// Whether a command reported as ended was only put in the background.
pub(super) fn keeps_running(update: &Value) -> bool {
    let status = update["status"].as_str();
    if !matches!(status, Some("completed" | "failed")) || has_output(&update["rawOutput"]) {
        return false;
    }
    let receipt = [&update["rawOutput"], &update["content"]]
        .into_iter()
        .any(|source| signaled_task(source).is_some());
    // A daemon that ends with no receipt has simply ended.
    let flash =
        update["rawInput"]["IsDaemon"] != true && launch(&update["rawInput"]) == Launch::Background;
    receipt || (status == Some("completed") && flash)
}

/// The task id of a launch that names it only in a path or its output.
fn mentioned_task(update: &Value) -> Option<String> {
    fn collect<'a>(value: &'a Value, into: &mut Vec<&'a str>) {
        match value {
            Value::String(text) => into.push(text),
            Value::Array(values) => values.iter().for_each(|value| collect(value, into)),
            Value::Object(fields) => fields.values().for_each(|value| collect(value, into)),
            _ => {}
        }
    }
    let mut texts = Vec::new();
    for key in ["locations", "rawOutput", "content"] {
        collect(&update[key], &mut texts);
    }
    texts
        .iter()
        .find_map(|text| matched(&FULL_ID, text).map(str::to_owned))
        .or_else(|| {
            texts.iter().find_map(|text| {
                let conversation = matched(&CONVERSATION, text)?;
                Some(format!("{conversation}/{}", matched(&TASK_NUMBER, text)?))
            })
        })
        .or_else(|| {
            texts
                .iter()
                .find_map(|text| matched(&TASK_NUMBER, text).map(str::to_owned))
        })
}

/// The output so far with what a report adds.
fn merged(previous: &str, next: &str) -> String {
    if next.is_empty() || previous.ends_with(next) {
        previous.to_owned()
    } else if previous.is_empty() || next.starts_with(previous) {
        next.to_owned()
    } else if previous.ends_with('\n') {
        format!("{previous}{next}")
    } else {
        format!("{previous}\n{next}")
    }
}

fn emit(
    sink: &dyn ProviderEventSink,
    mapper: &CanonicalTurnMapper,
    kind: &str,
    item_id: &str,
    payload: &Map<String, Value>,
) {
    sink.on_runtime_event(json!({
        "type": kind, "threadId": mapper.thread_id, "itemId": item_id, "payload": payload,
    }));
}

fn emit_output(
    sink: &dyn ProviderEventSink,
    mapper: &CanonicalTurnMapper,
    item_id: &str,
    output: &str,
) {
    if !output.is_empty() {
        sink.on_runtime_event(json!({
            "type": "content.delta", "threadId": mapper.thread_id, "itemId": item_id,
            "stream": "command_output", "delta": output,
        }));
    }
}

fn finished_fields(report: &Report, payload: &mut Map<String, Value>) {
    let exit = report.exit_code.unwrap_or(0);
    let status = if exit == 0 { "success" } else { "error" };
    payload.insert("result".to_owned(), json!(report.output));
    payload.insert("exitCode".to_owned(), json!(exit));
    payload.insert("status".to_owned(), json!(status));
    if let Some(duration) = report.duration_ms {
        payload.insert("durationMs".to_owned(), json!(duration));
    }
}

/// Which call each background task runs under.
#[derive(Default)]
pub(super) struct Tasks {
    calls: HashMap<String, String>,
    dock: Dock,
}

impl Tasks {
    /// Learns task ids and background work from tool calls.
    pub(super) fn observe(
        &mut self,
        call_id: &str,
        update: &Value,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        if matches!(update["status"].as_str(), Some("completed" | "failed")) {
            self.calls.retain(|_, call| call != call_id);
            self.dock.done(call_id);
        } else {
            let input = self.dock.input(call_id, &update["rawInput"]);
            // A call still awaiting approval has not started.
            if update["status"] != "pending" {
                self.running(call_id, update, &input, mapper);
            }
        }
        self.dock.publish(&mapper.thread_id, sink);
    }

    fn running(
        &mut self,
        call_id: &str,
        update: &Value,
        input: &Value,
        mapper: &mut CanonicalTurnMapper,
    ) {
        let signaled = [&update["rawOutput"], &update["content"]]
            .into_iter()
            .find_map(signaled_task);
        if (is_schedule(update) || self.dock.tracks(call_id))
            && let Some(description) = schedule_description(input)
                .filter(|_| input["CommandLine"].is_null() && input["command"].is_null())
        {
            let task = signaled.or_else(|| mentioned_task(update));
            if let Some(task) = &task {
                self.claim(task, call_id);
            }
            self.dock
                .track(task.as_deref(), Entry::monitor(call_id, &description));
            // The timer outlives the reply that set it.
            mapper.acp_background.insert(call_id.to_owned());
            return;
        }
        let shown = mapper
            .acp_tools
            .get(call_id)
            .map(|(kind, _)| *kind)
            .or_else(|| {
                let (_, payload) = mapper.acp_detached.get(call_id)?;
                payload.as_ref().map(|(kind, _)| *kind)
            });
        if update["kind"] != "execute" && shown != Some(COMMAND) {
            return;
        }
        let launch = launch(input);
        if launch == Launch::Wait {
            return;
        }
        let immediate = launch == Launch::Background;
        let task = signaled.or_else(|| immediate.then(|| mentioned_task(update)).flatten());
        let command = ["command", "CommandLine"]
            .iter()
            .find_map(|key| input[*key].as_str())
            .filter(|command| !command.is_empty());
        let summary = input["toolSummary"]
            .as_str()
            .map(str::trim)
            .filter(|summary| !summary.is_empty());
        // A daemon or a command still being decided is named by its purpose.
        let description = if task.is_none() && (!immediate || input["IsDaemon"] == true) {
            summary.or(command)
        } else {
            command.or(summary)
        };
        let entry = Entry::command(call_id, command, description.unwrap_or_default());
        if let Some(task) = &task {
            self.claim(task, call_id);
        }
        if task.is_some() || immediate {
            self.dock.track(task.as_deref(), entry);
            if immediate {
                mapper.acp_background.insert(call_id.to_owned());
            }
        } else if input["WaitMsBeforeAsync"].is_number() && !self.dock.tracks(call_id) {
            self.dock.defer(entry);
        }
    }

    /// Another call naming the same task, say in its output, does not take it
    /// over.
    fn claim(&mut self, task: &str, call_id: &str) {
        self.calls
            .entry(task.to_owned())
            .or_insert_with(|| call_id.to_owned());
    }

    /// The model went on while commands run, so they are in the background.
    pub(super) fn resumed(
        &mut self,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let promoted = self.dock.resume();
        if !promoted.is_empty() {
            mapper.acp_background.extend(promoted);
            self.dock.publish(&mapper.thread_id, sink);
        }
    }

    /// A turn ended: lists what still runs.
    pub(super) fn settle(&mut self, mapper: &CanonicalTurnMapper, sink: &dyn ProviderEventSink) {
        self.dock.settle(mapper);
        self.dock.publish(&mapper.thread_id, sink);
    }

    pub(super) fn clear(&mut self, thread_id: &str, sink: &dyn ProviderEventSink) {
        self.dock.clear();
        self.dock.publish(thread_id, sink);
    }

    pub(super) fn apply(
        &mut self,
        report: &Report,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        self.show(report, mapper, sink);
        self.dock.publish(&mapper.thread_id, sink);
    }

    fn show(
        &mut self,
        report: &Report,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        if report.phase == Phase::Finish {
            self.dock.finish(&report.task_id);
            if let Some(call) = self.calls.remove(&report.task_id) {
                self.dock.done(&call);
                if finish_row(&call, report, mapper, sink) {
                    return;
                }
            }
            let (item_id, mut payload) = start_row(report, mapper, sink);
            finished_fields(report, &mut payload);
            emit_output(sink, mapper, &item_id, &report.output);
            emit(sink, mapper, "item.completed", &item_id, &payload);
            return;
        }
        if let Some(call) = self.calls.get(&report.task_id)
            && update_row(call, report, mapper, sink)
        {
            return;
        }
        let call = format!("agy-task:{}", report.task_id);
        let (item_id, payload) = start_row(report, mapper, sink);
        emit_output(sink, mapper, &item_id, &report.output);
        let name = payload["name"].as_str().unwrap_or_default().to_owned();
        self.dock.track(
            Some(&report.task_id),
            Entry::command(&call, Some(&name), &name),
        );
        mapper.open_tools.insert(call.clone(), (item_id, name));
        mapper.acp_tools.insert(call.clone(), (COMMAND, payload));
        // It goes on past this turn.
        mapper.detach_call(&call);
        self.calls.insert(report.task_id.clone(), call);
    }
}

fn start_row(
    report: &Report,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) -> (String, Map<String, Value>) {
    mapper.close_assistant(sink);
    mapper.close_reasoning(sink);
    let command = report
        .command
        .clone()
        .unwrap_or_else(|| format!("Task {}", report.task_id));
    let item_id = format!("tool-{}", Uuid::new_v4());
    let mut payload = Map::new();
    payload.insert("name".to_owned(), json!(command));
    payload.insert("command".to_owned(), json!(command));
    payload.insert("result".to_owned(), json!(report.output));
    payload.insert("status".to_owned(), json!("running"));
    sink.on_runtime_event(json!({
        "type": "item.started", "threadId": mapper.thread_id, "itemId": item_id,
        "itemType": COMMAND, "payload": payload,
    }));
    (item_id, payload)
}

/// Ends the running row of `call`, in the turn or past it.
fn finish_row(
    call: &str,
    report: &Report,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) -> bool {
    mapper.attach_call(call);
    let Some((item_id, name)) = mapper.open_tools.remove(call) else {
        return false;
    };
    let mut payload = mapper
        .acp_tools
        .remove(call)
        .map(|(_, payload)| payload)
        .unwrap_or_default();
    mapper.acp_background.remove(call);
    payload.entry("name").or_insert_with(|| json!(name));
    finished_fields(report, &mut payload);
    emit_output(sink, mapper, &item_id, &report.output);
    emit(sink, mapper, "item.updated", &item_id, &payload);
    emit(sink, mapper, "item.completed", &item_id, &payload);
    true
}

/// Adds a progress report to the running row of `call`.
fn update_row(
    call: &str,
    report: &Report,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) -> bool {
    let detached = mapper.attach_call(call);
    let row = mapper
        .open_tools
        .get(call)
        .map(|(item_id, _)| item_id.clone());
    let updated = row
        .zip(mapper.acp_tools.get_mut(call))
        .map(|(item_id, (_, payload))| {
            let so_far = payload.get("result").and_then(Value::as_str).unwrap_or("");
            let result = merged(so_far, &report.output);
            payload.insert("result".to_owned(), json!(result));
            payload.insert("status".to_owned(), json!("running"));
            (item_id, payload.clone())
        });
    if detached {
        mapper.detach_call(call);
    }
    let Some((item_id, payload)) = updated else {
        return false;
    };
    emit_output(sink, mapper, &item_id, &report.output);
    emit(sink, mapper, "item.updated", &item_id, &payload);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_launch_without_its_own_output_keeps_the_row_running() {
        let receipt = "Tool is running as a background task with task id: a/task-1";
        let ended = |raw: Value, input: Value| {
            keeps_running(&json!({ "status": "completed", "rawOutput": raw, "rawInput": input }))
        };
        assert!(ended(json!(receipt), json!({})));
        assert!(ended(
            json!({ "output": receipt, "exit_code": 0 }),
            json!({})
        ));
        let flash = json!({ "WaitMsBeforeAsync": 500, "toolAction": "Running in background" });
        assert!(ended(Value::Null, flash.clone()));
        assert!(!ended(json!("done"), flash));
        let wait = json!({ "WaitMsBeforeAsync": 500, "toolAction": "Waiting for background task" });
        assert!(!ended(Value::Null, wait));
        assert!(!ended(Value::Null, json!({ "IsDaemon": true })));
        assert!(!ended(json!("see task id: 4"), json!({})));
        assert_eq!(signaled_task(&json!(receipt)), Some("a/task-1".to_owned()));
    }
}
