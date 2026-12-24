//! Nesting for agents that send a sub-agent's work as ordinary updates.
//!
//! ACP names no parent, so what arrives while a launch call runs is taken to be
//! that sub-agent's: it is marked with [`acp_meta_tools::PARENT_CALL_META`] and
//! the shared mapping puts it under the launch row. Agents that report their
//! sub-agents' work themselves do not use this.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU64, Ordering};

use regex::Regex;
use serde_json::Map;

use super::*;

static TERMS: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"[a-z0-9][a-z0-9._-]{2,}").ok());

/// Words too common in a launch prompt to tell two sub-agents apart.
const COMMON_TERMS: [&str; 10] = [
    "agent",
    "current",
    "directory",
    "file",
    "files",
    "inspect",
    "modify",
    "read",
    "return",
    "task",
];

/// One launch call that has not finished.
struct Running {
    call: String,
    /// Words of its launch arguments, to match a child among concurrent ones.
    terms: HashSet<String>,
    /// It has shown work of its own, so a launch that follows is its child.
    worked: bool,
    /// It goes on beside the turn, and takes only what names it.
    detached: bool,
    progress: ProgressText,
}

/// The progress text shown as a message under the launch row.
#[derive(Default)]
struct ProgressText {
    item_id: Option<String>,
    shown: String,
    last: String,
}

impl ProgressText {
    /// What `text` adds. A repeated status line adds nothing, text extending
    /// the transcript or its last line grows in place, anything else starts a
    /// new line.
    fn delta(&mut self, text: &str) -> String {
        let text = text.trim();
        if text.is_empty() || text == self.shown || text == self.last {
            return String::new();
        }
        let delta = if let Some(more) = text.strip_prefix(self.shown.as_str()) {
            more.to_owned()
        } else if let Some(more) = Some(&self.last)
            .filter(|last| !last.is_empty())
            .and_then(|last| text.strip_prefix(last.as_str()))
        {
            more.to_owned()
        } else {
            format!("\n\n{text}")
        };
        text.clone_into(&mut self.last);
        self.shown.push_str(&delta);
        delta
    }
}

/// Counts the rows that open directly under one item.
pub(super) struct StepSink<'a> {
    sink: &'a dyn ProviderEventSink,
    parent: Option<String>,
    opened: AtomicU64,
}

impl StepSink<'_> {
    pub(super) fn opened(&self) -> u64 {
        self.opened.load(Ordering::Relaxed)
    }
}

impl ProviderEventSink for StepSink<'_> {
    fn on_runtime_event(&self, event: Value) {
        if event["type"] == "item.started"
            && self.parent.is_some()
            && event["parentItemId"].as_str() == self.parent.as_deref()
        {
            self.opened.fetch_add(1, Ordering::Relaxed);
        }
        self.sink.on_runtime_event(event);
    }

    fn take_message_boundary(&self) -> bool {
        self.sink.take_message_boundary()
    }
}

/// Where one update belongs, decided before it is mapped.
#[derive(Default)]
pub(super) struct Placement {
    /// The launch call it is nested under.
    parent: Option<String>,
    /// It is a launch seen for the first time.
    launch: bool,
    /// Its row ended with the sub-agent that held it.
    pub(super) drop: bool,
}

#[derive(Default)]
pub(super) struct SubAgents {
    /// In launch order.
    running: Vec<Running>,
    /// The launch each nested call was placed under.
    placed: HashMap<String, String>,
}

/// The mapper holding the open row of `call`.
fn holder<'a>(
    mapper: &'a mut CanonicalTurnMapper,
    call: &str,
) -> Option<&'a mut CanonicalTurnMapper> {
    if mapper.open_tools.contains_key(call) {
        return Some(mapper);
    }
    let owner = mapper.child_holding(call)?;
    holder(mapper.acp_children.get_mut(&owner)?, call)
}

fn item_of(mapper: &mut CanonicalTurnMapper, call: &str) -> Option<String> {
    holder(mapper, call)?
        .open_tools
        .get(call)
        .map(|(item, _)| item.clone())
}

/// Whether the sub-agent has its own reply or thought open.
fn streams_content(mapper: &mut CanonicalTurnMapper, call: &str) -> bool {
    holder(mapper, call)
        .and_then(|mapper| mapper.acp_children.get(call))
        .is_some_and(|child| {
            child.open_assistant_item_id.is_some() || child.open_reasoning_item_id.is_some()
        })
}

/// Merge `news` into the progress of a running launch row and say so.
fn add_progress(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    call: &str,
    news: impl FnOnce(&mut Map<String, Value>),
) {
    let thread_id = mapper.thread_id.clone();
    let Some(mapper) = holder(mapper, call) else {
        return;
    };
    let Some((item_id, _)) = mapper.open_tools.get(call) else {
        return;
    };
    let item_id = item_id.clone();
    let Some((_, item)) = mapper.acp_tools.get_mut(call) else {
        return;
    };
    let mut progress = item
        .get("progress")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    news(&mut progress);
    item.insert("progress".to_owned(), Value::Object(progress.clone()));
    sink.on_runtime_event(json!({
        "type": "item.updated",
        "threadId": thread_id,
        "itemId": item_id,
        "payload": { "status": "running", "progress": progress },
    }));
}

fn count_steps(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    call: &str,
    steps: u64,
) {
    add_progress(mapper, sink, call, |progress| {
        let known = progress
            .get("stepCount")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        progress.insert("stepCount".to_owned(), json!(known + steps));
    });
}

fn identity_terms(value: &Value) -> HashSet<String> {
    let text = value.to_string().to_lowercase();
    TERMS
        .as_ref()
        .into_iter()
        .flat_map(|pattern| pattern.find_iter(&text))
        .map(|found| found.as_str().to_owned())
        .filter(|term| term != "tool" && !COMMON_TERMS.contains(&term.as_str()))
        .collect()
}

/// The text a sub-agent's call reports as its own output.
fn output_text(update: &Value) -> Option<String> {
    let text = |value: &Value| {
        value
            .as_str()
            .filter(|text| !text.trim().is_empty())
            .map(str::to_owned)
    };
    let joined = |values: Vec<&Value>| {
        let parts: Vec<String> = values.into_iter().filter_map(text).collect();
        (!parts.is_empty()).then(|| parts.join("\n\n"))
    };
    let output = &update["rawOutput"];
    text(output)
        .or_else(|| {
            [
                "text",
                "markdown",
                "message",
                "summary",
                "content",
                "detailedContent",
            ]
            .iter()
            .find_map(|key| text(&output[*key]))
        })
        .or_else(|| {
            let entries = output["contents"].as_array()?;
            joined(entries.iter().map(|entry| &entry["text"]).collect())
        })
        .or_else(|| {
            let entries = update["content"].as_array()?;
            joined(
                entries
                    .iter()
                    .map(|entry| &entry["content"]["text"])
                    .collect(),
            )
        })
}

fn first_line(text: &str) -> Option<&str> {
    text.lines().map(str::trim).find(|line| !line.is_empty())
}

fn finished(update: &Value) -> bool {
    matches!(
        update["status"].as_str(),
        Some("completed" | "success" | "failed" | "error" | "cancelled")
    )
}

fn runs_beside(update: &Value) -> bool {
    update["rawInput"]["background"] == true
        || update["rawInput"]["run_in_background"] == true
        || update["_meta"][acp_meta_tools::BACKGROUND_META] == true
}

fn call_of(update: &SessionUpdate) -> Option<&str> {
    match &update.kind {
        SessionUpdateKind::ToolCall { tool_call_id }
        | SessionUpdateKind::ToolCallUpdate { tool_call_id } => Some(tool_call_id),
        _ => None,
    }
}

impl SubAgents {
    /// The newest sub-agent that takes unnamed work.
    fn latest(&self) -> Option<&Running> {
        self.running.iter().rev().find(|running| !running.detached)
    }

    /// The sub-agent a new call belongs to. Concurrent ones are told apart by
    /// the words their launch arguments share with the call.
    fn owner_of(&self, update: &Value) -> Option<&Running> {
        let fallback = self.latest()?;
        let candidates: Vec<&Running> = self.running.iter().filter(|r| !r.detached).collect();
        if candidates.len() < 2 {
            return Some(fallback);
        }
        let terms = identity_terms(&json!({
            "title": update["title"],
            "rawInput": update["rawInput"],
            "locations": update["locations"],
        }));
        let mut scores = vec![0_u32; candidates.len()];
        for term in &terms {
            let mut matches = candidates
                .iter()
                .enumerate()
                .filter(|(_, running)| running.terms.contains(term));
            if let (Some((index, _)), None) = (matches.next(), matches.next()) {
                scores[index] += 1;
            }
        }
        let best = scores.iter().copied().max().unwrap_or(0);
        let mut ahead = scores.iter().enumerate().filter(|(_, s)| **s == best);
        match (ahead.next(), ahead.next()) {
            (Some((index, _)), None) if best > 0 => Some(candidates[index]),
            _ => Some(fallback),
        }
    }

    /// Decide where an update belongs, marking it when it is nested.
    pub(super) fn place(
        &mut self,
        update: &mut SessionUpdate,
        mapper: &mut CanonicalTurnMapper,
    ) -> Placement {
        let mut placement = Placement::default();
        if !update.payload["_meta"][acp_meta_tools::PARENT_CALL_META].is_null() {
            return placement;
        }
        let parent = match &update.kind {
            SessionUpdateKind::AgentMessageChunk(_) | SessionUpdateKind::AgentThoughtChunk(_) => {
                self.latest().map(|running| running.call.clone())
            }
            SessionUpdateKind::ToolCall { tool_call_id }
            | SessionUpdateKind::ToolCallUpdate { tool_call_id } => {
                if let Some(parent) = self.placed.get(tool_call_id) {
                    if item_of(mapper, parent).is_none() {
                        placement.drop = true;
                        return placement;
                    }
                    Some(parent.clone())
                } else if mapper.open_tools.contains_key(tool_call_id)
                    || mapper.acp_hidden_tools.contains(tool_call_id)
                    || mapper.acp_todo_calls.contains_key(tool_call_id)
                    || mapper.reports_ended_call(
                        tool_call_id,
                        matches!(update.kind, SessionUpdateKind::ToolCallUpdate { .. }),
                    )
                {
                    None
                } else {
                    placement.launch = matches!(update.kind, SessionUpdateKind::ToolCall { .. })
                        && acp_tool_calls::is_sub_agent(&update.payload["rawInput"]);
                    let owner = if placement.launch {
                        // ACP cannot tell a nested launch from a sibling: it is
                        // nested only once the running one has done something.
                        self.latest().filter(|running| running.worked)
                    } else {
                        self.owner_of(&update.payload)
                    };
                    owner.map(|running| running.call.clone())
                }
            }
            SessionUpdateKind::Other(_) => None,
        };
        let Some(parent) = parent.filter(|parent| item_of(mapper, parent).is_some()) else {
            return placement;
        };
        if let Some(call) = call_of(update) {
            self.placed.insert(call.to_owned(), parent.clone());
        }
        update.payload["_meta"][acp_meta_tools::PARENT_CALL_META] = json!(parent);
        placement.parent = Some(parent);
        placement
    }

    /// Show the last of a finishing sub-agent's text before its row ends.
    pub(super) fn before(
        &mut self,
        update: &SessionUpdate,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let SessionUpdateKind::ToolCallUpdate { tool_call_id } = &update.kind else {
            return;
        };
        let call = tool_call_id.clone();
        if !self.running.iter().any(|running| running.call == call) || !finished(&update.payload) {
            return;
        }
        // Text the sub-agent streamed itself is not repeated as its result.
        let text = output_text(&update.payload).filter(|_| !streams_content(mapper, &call));
        self.show_progress(&call, text.as_deref(), mapper, sink);
        let row = self
            .running
            .iter_mut()
            .find(|running| running.call == call)
            .and_then(|running| running.progress.item_id.take());
        if let Some(item_id) = row {
            sink.on_runtime_event(json!({
                "type": "item.completed",
                "threadId": mapper.thread_id,
                "itemId": item_id,
            }));
        }
    }

    fn show_progress(
        &mut self,
        call: &str,
        text: Option<&str>,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let Some(parent) = item_of(mapper, call) else {
            return;
        };
        let thread_id = mapper.thread_id.clone();
        let Some(running) = self.running.iter_mut().find(|running| running.call == call) else {
            return;
        };
        let delta = text.map_or_else(String::new, |text| running.progress.delta(text));
        if delta.is_empty() {
            return;
        }
        let mut opened = false;
        let item_id = running
            .progress
            .item_id
            .get_or_insert_with(|| {
                opened = true;
                format!("subagent-{}", Uuid::new_v4())
            })
            .clone();
        if opened {
            running.worked = true;
            sink.on_runtime_event(json!({
                "type": "item.started",
                "threadId": thread_id,
                "itemId": item_id,
                "itemType": "assistant_message",
                "parentItemId": parent,
                "payload": { "content": [] },
            }));
        }
        sink.on_runtime_event(json!({
            "type": "content.delta",
            "threadId": thread_id,
            "itemId": item_id,
            "stream": "assistant_text",
            "delta": delta,
        }));
        if opened {
            count_steps(mapper, sink, call, 1);
        }
    }

    /// A sink that counts the rows the update opens under its parent.
    pub(super) fn steps<'a>(
        placement: &Placement,
        mapper: &mut CanonicalTurnMapper,
        sink: &'a dyn ProviderEventSink,
    ) -> StepSink<'a> {
        StepSink {
            sink,
            parent: placement
                .parent
                .as_deref()
                .and_then(|parent| item_of(mapper, parent)),
            opened: AtomicU64::new(0),
        }
    }

    /// Track what the mapped update started, reported or ended.
    pub(super) fn after(
        &mut self,
        update: &SessionUpdate,
        placement: &Placement,
        opened: u64,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        if opened > 0
            && let Some(parent) = &placement.parent
        {
            if let Some(running) = self.running.iter_mut().find(|r| r.call == *parent) {
                running.worked = true;
            }
            count_steps(mapper, sink, parent, opened);
        }
        let Some(call) = call_of(update).map(str::to_owned) else {
            return;
        };
        if finished(&update.payload) {
            self.running.retain(|running| running.call != call);
            return;
        }
        let tracked = self.running.iter().any(|running| running.call == call);
        if placement.launch && !tracked && item_of(mapper, &call).is_some() {
            self.running.push(Running {
                call: call.clone(),
                terms: identity_terms(&update.payload["rawInput"]),
                worked: false,
                detached: false,
                progress: ProgressText::default(),
            });
            if let Some(model) = update.payload["rawInput"]["model"].as_str() {
                add_progress(mapper, sink, &call, |progress| {
                    progress.insert("model".to_owned(), json!(model));
                });
            }
        }
        let Some(running) = self.running.iter_mut().find(|r| r.call == call) else {
            return;
        };
        if runs_beside(&update.payload) {
            running.detached = true;
            // Its row outlives the turn and waits for the result.
            if mapper.open_tools.contains_key(&call) {
                mapper.acp_background.insert(call.clone());
            }
        }
        if !matches!(update.kind, SessionUpdateKind::ToolCallUpdate { .. }) {
            return;
        }
        let output = output_text(&update.payload);
        let label = ["title", "kind"]
            .iter()
            .find_map(|key| update.payload[*key].as_str())
            .map(str::trim)
            .filter(|label| !label.is_empty())
            .or_else(|| output.as_deref().and_then(first_line))
            .map(str::to_owned);
        if let Some(label) = &label {
            let summary = output
                .as_deref()
                .and_then(first_line)
                .unwrap_or(label)
                .to_owned();
            add_progress(mapper, sink, &call, |progress| {
                progress.insert("description".to_owned(), json!(label));
                progress.insert("summary".to_owned(), json!(summary));
            });
        }
        self.show_progress(&call, output.or(label).as_deref(), mapper, sink);
    }

    /// Nothing inferred outlives its turn.
    pub(super) fn turn_ended(&mut self) {
        self.running.clear();
        self.placed.clear();
    }
}
