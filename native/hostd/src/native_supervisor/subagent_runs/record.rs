//! What is kept about a run for as long as the registry keeps the run: how it
//! was asked for, what each agent it was tried on did, and what may follow it.

use std::collections::HashMap;

use poracode_supervisor::{SubagentRegistry, SubagentRunStatus, splice_tail};
use serde_json::{Map, Value, json};

use crate::native_supervisor::crossagent_compact;
use crate::native_supervisor::crossagent_spawn::Target;

/// Most trailing output kept for one agent a run was tried on.
const MAX_ATTEMPT_OUTPUT: usize = 64 * 1024;
/// Longest selection value a trace repeats.
const MAX_TRACE_VALUE: usize = 256;
/// Most messages of one attempt that can still be rewritten.
const MAX_SPANS: usize = 4096;

/// How a run's agent was chosen, for `include_trace`.
#[derive(Clone, Debug)]
pub(crate) struct Provenance {
    /// `source`, `rankSource`, `explicitFields`, `matchedTags`, `routeTags`.
    pub(crate) selection: Map<String, Value>,
    /// `none`, `saved-route` or `per-call`.
    pub(crate) fallback_source: &'static str,
    /// `default`, `saved-route` or `per-call`.
    pub(crate) retry_mode_source: &'static str,
}

impl Default for Provenance {
    fn default() -> Self {
        let mut selection = Map::new();
        selection.insert("source".into(), json!("explicit"));
        Self {
            selection,
            fallback_source: "none",
            retry_mode_source: "default",
        }
    }
}

/// The crew role a run fills.
#[derive(Clone, Debug)]
pub(crate) struct RoleRun {
    pub(crate) id: String,
    pub(crate) label: String,
    /// The role's configured options when the run started, primary first.
    pub(crate) configured: Vec<Value>,
    /// The configured option each attempt runs on.
    pub(crate) options: Vec<usize>,
    /// Short description of the task, for the parent's row.
    pub(crate) title: String,
}

/// What the lead asked of a run beyond its prompt.
#[derive(Clone, Debug, Default)]
pub(crate) struct RunSpec {
    /// Report the worker's structured result instead of its output.
    pub(crate) compact: bool,
    pub(crate) provenance: Provenance,
    pub(crate) role: Option<RoleRun>,
}

/// One agent a run was tried on, once that attempt is over.
#[derive(Clone, Debug)]
pub(crate) struct Attempted {
    pub(crate) provider: String,
    pub(crate) model: String,
    pub(crate) status: SubagentRunStatus,
    pub(crate) output: String,
    pub(crate) error: Option<String>,
    /// The agent received the task, so it may have changed things.
    pub(crate) side_effects: bool,
}

#[derive(Clone, Debug, Default)]
struct Current {
    output: String,
    /// The answer with each message starting a line, so a report that opens a
    /// message is recognized.
    messages: String,
    /// Which message each piece of the output belongs to, oldest first.
    spans: Vec<Span>,
    error: Option<String>,
    dispatched: bool,
}

#[derive(Clone, Debug)]
struct Span {
    item: Option<String>,
    len: usize,
    /// `messages` has a line break before this piece.
    broken: bool,
}

/// Where a rewritten piece sits, counted from the end of the output.
pub(super) struct Edit<'a> {
    pub(super) from_end: usize,
    pub(super) len: usize,
    pub(super) text: &'a str,
}

#[derive(Clone, Debug)]
pub(crate) struct RunRecord {
    pub(crate) parent: String,
    pub(crate) spec: RunSpec,
    /// The agent asked for, then its fallbacks.
    pub(crate) planned: Vec<Target>,
    pub(crate) retry_any: bool,
    closed: Vec<Attempted>,
    current: Current,
    /// Output of every attempt, in UTF-16 units, including what was dropped.
    pub(crate) total: usize,
    /// How many units rewrites have added to, or taken from, what `total`
    /// counted.
    rewritten: isize,
    /// The run that picked up this one's session.
    pub(crate) continued_by: Option<String>,
}

fn keep_tail(text: &mut String, max: usize) {
    if text.len() > max {
        let mut cut = text.len() - max;
        while !text.is_char_boundary(cut) {
            cut += 1;
        }
        text.drain(..cut);
    }
}

impl RunRecord {
    pub(crate) fn new(parent: &str, spec: RunSpec, planned: Vec<Target>, retry_any: bool) -> Self {
        Self {
            parent: parent.to_owned(),
            spec,
            planned,
            retry_any,
            closed: Vec::new(),
            current: Current::default(),
            total: 0,
            rewritten: 0,
            continued_by: None,
        }
    }

    /// Which of the planned agents the run ended up on.
    pub(crate) fn winner(&self) -> usize {
        self.closed.len()
    }

    /// Output from the current agent. `item` names the message it belongs to.
    pub(super) fn append(&mut self, item: Option<&str>, delta: &str) {
        self.total += delta.encode_utf16().count();
        self.push(item, delta);
    }

    fn push(&mut self, item: Option<&str>, delta: &str) {
        let current = &mut self.current;
        current.output.push_str(delta);
        keep_tail(&mut current.output, MAX_ATTEMPT_OUTPUT);
        match current.spans.last_mut() {
            Some(span) if span.item.as_deref() == item => span.len += delta.len(),
            _ => {
                let broken = self.spec.compact
                    && !current.messages.is_empty()
                    && !current.messages.ends_with('\n');
                if broken {
                    current.messages.push('\n');
                }
                if current.spans.len() == MAX_SPANS {
                    current.spans.remove(0);
                }
                current.spans.push(Span {
                    item: item.map(str::to_owned),
                    len: delta.len(),
                    broken,
                });
            }
        }
        if self.spec.compact {
            current.messages.push_str(delta);
            keep_tail(&mut current.messages, 4 * crossagent_compact::MAX_CHARS);
        }
    }

    /// A final-display hook replaced the message `item` with `text`, which is
    /// empty when it suppressed the message. Returns the edits for the run's
    /// transcript, or `None` when the message never streamed.
    pub(super) fn rewrite<'a>(&mut self, item: &str, text: &'a str) -> Option<Vec<Edit<'a>>> {
        let current = &mut self.current;
        let first = current
            .spans
            .iter()
            .position(|span| span.item.as_deref() == Some(item));
        let Some(first) = first else {
            self.rewritten += text.encode_utf16().count() as isize;
            self.push(Some(item), text);
            return None;
        };
        let mut edits = Vec::new();
        let (mut after, mut breaks) = (0, 0);
        for index in (first..current.spans.len()).rev() {
            let span = &mut current.spans[index];
            if span.item.as_deref() == Some(item) {
                let with = if index == first { text } else { "" };
                let end = current.output.len().saturating_sub(after);
                let start = end.saturating_sub(span.len);
                let replaced = current.output.get(start..end).unwrap_or_default();
                self.rewritten +=
                    with.encode_utf16().count() as isize - replaced.encode_utf16().count() as isize;
                splice_tail(&mut current.output, after, span.len, with);
                splice_tail(&mut current.messages, after + breaks, span.len, with);
                edits.push(Edit {
                    from_end: after,
                    len: span.len,
                    text: with,
                });
                span.len = with.len();
            }
            after += span.len;
            breaks += usize::from(span.broken);
        }
        keep_tail(&mut current.output, MAX_ATTEMPT_OUTPUT);
        Some(edits)
    }

    /// How long the output reads now, in UTF-16 units.
    pub(crate) fn shown(&self) -> usize {
        self.total.saturating_add_signed(self.rewritten)
    }

    /// Text the host added to the run's output between agents.
    pub(super) fn note(&mut self, note: &str) {
        self.total += note.encode_utf16().count();
    }

    pub(super) fn dispatched(&mut self) {
        self.current.dispatched = true;
    }

    /// The current agent received the task.
    pub(super) fn was_dispatched(&self) -> bool {
        self.current.dispatched
    }

    pub(super) fn failed_with(&mut self, message: &str) {
        let mut message = message.to_owned();
        if message.len() > 4096 {
            let mut end = 4096;
            while !message.is_char_boundary(end) {
                end -= 1;
            }
            message.truncate(end);
        }
        self.current.error = Some(message);
    }

    fn attempted(&self, status: SubagentRunStatus) -> Option<Attempted> {
        let agent = self.planned.get(self.closed.len())?;
        Some(Attempted {
            provider: agent.provider.clone(),
            model: agent.model.clone(),
            status,
            output: self.current.output.clone(),
            error: self.current.error.clone(),
            side_effects: self.current.dispatched,
        })
    }

    /// The current agent failed and the next fallback takes over.
    pub(super) fn close_attempt(&mut self) {
        if let Some(attempt) = self.attempted(SubagentRunStatus::Failed) {
            self.closed.push(attempt);
            self.current = Current::default();
        }
    }

    /// Every attempt the lead may read, the current one once it has settled.
    pub(crate) fn attempts(&self, status: SubagentRunStatus) -> Vec<Attempted> {
        let mut attempts = self.closed.clone();
        if status.is_terminal() {
            attempts.extend(self.attempted(status));
        }
        attempts
    }

    pub(crate) fn error(&self, status: SubagentRunStatus) -> Option<Value> {
        (status == SubagentRunStatus::Failed).then(|| {
            json!({
                "message": self.current.error.as_deref().unwrap_or("The delegated agent failed."),
                "may_have_side_effects": self.current.dispatched,
            })
        })
    }

    /// The settled worker's structured report.
    pub(crate) fn report(&self, status: SubagentRunStatus) -> Option<Result<Value, String>> {
        (self.spec.compact && status.is_terminal())
            .then(|| crossagent_compact::parse(&self.current.messages))
    }

    /// How the agent was chosen and how each attempt went.
    pub(crate) fn trace(&self, status: SubagentRunStatus) -> Value {
        let bounded = |value: &str| {
            value
                .chars()
                .filter(|ch| !ch.is_control())
                .take(MAX_TRACE_VALUE)
                .collect::<String>()
        };
        let entries: Vec<Value> = self
            .planned
            .iter()
            .take(4)
            .map(|agent| {
                let mut entry = json!({"provider":bounded(&agent.provider),
                    "model":bounded(&agent.model),"fast":agent.fast == Some(true)});
                if let Some(effort) = &agent.effort {
                    entry["effort"] = json!(bounded(effort));
                }
                entry
            })
            .collect();
        let mut selection = self.spec.provenance.selection.clone();
        if let Some(primary) = entries.first() {
            selection.insert("primary".into(), primary.clone());
        }
        let attempts: Vec<Value> = entries
            .iter()
            .take(self.closed.len() + 1)
            .enumerate()
            .map(|(index, entry)| {
                let closed = self.closed.get(index);
                let outcome = closed.map_or(status, |attempt| attempt.status);
                let side_effects = closed.map_or(self.current.dispatched, |a| a.side_effects);
                let mut entry = entry.clone();
                entry["index"] = json!(index + 1);
                entry["status"] = json!(outcome.as_str());
                if outcome == SubagentRunStatus::Failed {
                    entry["reason"] = json!(if side_effects {
                        "execution-failure"
                    } else {
                        "startup-failure"
                    });
                } else if outcome == SubagentRunStatus::Cancelled {
                    entry["reason"] = json!("cancelled");
                }
                entry
            })
            .collect();
        json!({
            "selection": selection,
            "fallbackPolicy": {
                "source": self.spec.provenance.fallback_source,
                "retryModeSource": self.spec.provenance.retry_mode_source,
                "retryMode": if self.retry_any { "any-failure" } else { "startup" },
                "entries": entries.get(1..).unwrap_or_default(),
            },
            "attempts": attempts,
        })
    }
}

/// The records of every run the registry still holds.
#[derive(Default)]
pub(super) struct Records(HashMap<String, RunRecord>);

impl Records {
    pub(super) fn insert(&mut self, registry: &SubagentRegistry, id: &str, record: RunRecord) {
        // The registry evicts old settled runs; their records go with them.
        let kept: std::collections::HashSet<String> = registry
            .summaries_for_parent(&record.parent)
            .into_iter()
            .map(|run| run.run_id)
            .collect();
        self.0
            .retain(|id, other| other.parent != record.parent || kept.contains(id));
        self.0.insert(id.to_owned(), record);
    }

    pub(super) fn remove(&mut self, id: &str) {
        self.0.remove(id);
    }

    pub(super) fn get(&self, id: &str) -> Option<&RunRecord> {
        self.0.get(id)
    }

    pub(super) fn get_mut(&mut self, id: &str) -> Option<&mut RunRecord> {
        self.0.get_mut(id)
    }
}
