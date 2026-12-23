//! A row for each sub-agent `agy` launches, filled from transcripts.
//!
//! The wire carries the launch, a receipt and the children's calls, but neither
//! their text nor their report. The parent's transcript names each child
//! conversation and records its report; the child's records its work. Both are
//! read on a thread of their own while a sub-agent runs, because reports land
//! after the turn. The thread sleeps while there is none.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, LazyLock, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::{Value, json};
use uuid::Uuid;

use super::ProviderEventSink;
use super::antigravity_child_rows::{ChildRows, Command, Under, bounded};
use super::antigravity_transcript::{Step, Tail, has_conversation};
use super::session_follow::is_file_name;

/// Sub-agents shown as running at once.
const MAX_OPEN: usize = 32;
/// Child conversations remembered so that their wire calls stay hidden.
const MAX_CHILDREN: usize = 256;
const MAX_PENDING: usize = 64;
const MAX_PARENT_STEPS: usize = 8192;
/// What one poll reads over all transcripts.
const POLL_BYTES: u64 = 8 * 1024 * 1024;
const INTERRUPTED: &str = "Interrupted: agent session ended before completion.";

macro_rules! pattern {
    ($name:ident, $source:expr) => {
        static $name: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new($source).ok());
    };
}

pattern!(CREATED, r"(?m)^Created the following subagents?:");
pattern!(BLOCK, r#"\{[^{}]*"conversationId"\s*:\s*"[^"]+"[^{}]*\}"#);
pattern!(ACTIVE, r"You have \d+ active subagent\(s\):\s*");
pattern!(
    MESSAGE,
    r"<SYSTEM_MESSAGE>\s*\[Message\]\s+timestamp=\S+\s+sender=([^\s/]+)\s+priority=\S+\s+content=([\s\S]*?)\s*</SYSTEM_MESSAGE>"
);

#[derive(Clone, Copy)]
pub(super) struct Limits {
    pub(super) interval: Duration,
    pub(super) max_interval: Duration,
    /// How long after a completed turn silent sub-agents are given up.
    pub(super) settle: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            interval: Duration::from_millis(350),
            max_interval: Duration::from_secs(2),
            settle: Duration::from_secs(5 * 60),
        }
    }
}

/// What a launch says about one sub-agent.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Spec {
    role: Option<String>,
    kind: Option<String>,
    prompt: Option<String>,
    model: Option<String>,
}

fn field(source: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| {
            source[*key]
                .as_str()
                .map(str::trim)
                .filter(|text| !text.is_empty())
        })
        .map(|text| bounded(text).to_owned())
}

impl Spec {
    /// `agy` takes a `Subagents` list or one flat spec.
    pub(super) fn list(input: &Value) -> Vec<Self> {
        let read = |spec: &Value| Self {
            role: field(spec, &["Role", "role"]),
            kind: field(spec, &["TypeName", "typeName", "type"]),
            prompt: field(spec, &["Prompt", "prompt"]),
            model: field(spec, &["Model", "model"])
                .filter(|model| !model.eq_ignore_ascii_case("inherit")),
        };
        let list = input.get("Subagents").or_else(|| input.get("subagents"));
        match list.and_then(Value::as_array) {
            Some(specs) => specs
                .iter()
                .filter(|spec| spec.is_object())
                .take(MAX_OPEN)
                .map(read)
                .collect(),
            None => {
                let spec = read(input);
                let said = spec.role.is_some() || spec.kind.is_some() || spec.prompt.is_some();
                said.then_some(spec).into_iter().collect()
            }
        }
    }

    pub(super) fn title(&self) -> Option<&str> {
        self.role.as_deref().or(self.kind.as_deref())
    }

    /// The arguments of its row.
    pub(super) fn arguments(&self, title: &str) -> Value {
        let mut arguments = json!({
            "_toolName": "task",
            "subagent_type": self.kind.as_deref().unwrap_or("research"),
            "name": title,
            "description": title,
        });
        if let Some(prompt) = &self.prompt {
            arguments["prompt"] = json!(prompt);
        }
        if let Some(model) = &self.model {
            arguments["model"] = json!(model);
        }
        arguments
    }

    pub(super) fn to_value(&self) -> Value {
        json!({ "role": self.role, "type": self.kind, "prompt": self.prompt, "model": self.model })
    }

    pub(super) fn of_value(value: &Value) -> Self {
        Self {
            role: field(value, &["role"]),
            kind: field(value, &["type"]),
            prompt: field(value, &["prompt"]),
            model: field(value, &["model"]),
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum End {
    Completed,
    Failed,
    Cancelled,
}

impl End {
    fn row(self) -> (&'static str, &'static str) {
        match self {
            Self::Completed => ("success", "completed"),
            Self::Failed => ("error", "failed"),
            Self::Cancelled => ("error", "cancelled"),
        }
    }
}

struct Card {
    item_id: String,
    /// The wire call that launched it.
    launch: String,
    spec: Spec,
    child: Option<(String, Tail)>,
    rows: ChildRows,
}

impl Card {
    fn payload(&self, end: Option<End>) -> Value {
        let title = self.spec.title().unwrap_or("Subagent");
        let mut arguments = self.spec.arguments(title);
        arguments["background"] = json!(true);
        let (status, agent) = end.map_or(("running", "running"), End::row);
        let mut progress = json!({
            "stepCount": self.rows.steps,
            "description": self.rows.last_description.as_deref().unwrap_or(title),
        });
        if let Some(tool) = &self.rows.last_tool {
            progress["lastToolName"] = json!(tool);
        }
        if let Some(tokens) = self.rows.tokens {
            progress["tokens"] = json!(tokens);
        }
        if let Some(model) = &self.spec.model {
            progress["model"] = json!(model);
        }
        json!({
            "name": title, "title": title, "kind": "other", "status": status,
            "isSubAgent": true, "subAgentStatus": agent, "subAgentBackground": true,
            "args": arguments, "progress": progress,
        })
    }
}

struct State {
    brain: PathBuf,
    session: String,
    parent: Tail,
    /// The sub-agents still running.
    cards: Vec<Card>,
    /// Every child conversation bound so far.
    children: HashSet<String>,
    /// Conversations named before their row existed.
    unbound: VecDeque<String>,
    /// Rows whose launch said nothing about them.
    specless: VecDeque<String>,
    /// Reports by the conversation that sent them.
    reports: HashMap<String, String>,
    parent_steps: HashSet<i64>,
    /// Commands the parent itself ran in the current turn.
    parent_commands: Vec<Command>,
    /// Commands shown from the wire before any transcript named their child.
    shown_on_wire: Vec<Command>,
    /// Wire calls standing for a child's command row: the row's sub-agent and id.
    claimed: HashMap<String, (String, String)>,
    turn_ended: Option<Instant>,
    active_at: Instant,
    closing: bool,
}

struct Shared {
    thread_id: String,
    sink: Arc<dyn ProviderEventSink>,
    state: Mutex<State>,
    wake: Condvar,
    limits: Limits,
}

impl Shared {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn under<'a>(&'a self, parent: &'a str) -> Under<'a> {
        Under {
            sink: self.sink.as_ref(),
            thread_id: &self.thread_id,
            parent,
        }
    }

    fn row(&self, event: &str, card: &Card, payload: &Value) {
        self.sink.on_runtime_event(json!({
            "type": event, "threadId": self.thread_id, "itemId": card.item_id,
            "itemType": "tool_call", "payload": payload,
        }));
    }

    fn open(&self, state: &mut State, launch: &str, spec: Spec) -> String {
        let card = Card {
            item_id: format!("tool-{}", Uuid::new_v4()),
            launch: launch.to_owned(),
            spec,
            child: None,
            rows: ChildRows::default(),
        };
        self.row("item.started", &card, &card.payload(None));
        let id = card.item_id.clone();
        state.cards.push(card);
        state.active_at = Instant::now();
        id
    }

    /// Ends the sub-agent at `at` and removes it.
    fn end(&self, state: &mut State, at: usize, end: End, fallback: Option<&str>) {
        let mut card = state.cards.remove(at);
        card.rows
            .close(&self.under(&card.item_id), end != End::Completed);
        let mut payload = card.payload(Some(end));
        if let Some(result) = card.rows.outcome_text().or(fallback) {
            payload["result"] = json!(result);
        }
        self.row("item.completed", &card, &payload);
        state.specless.retain(|id| *id != card.item_id);
        state.claimed.retain(|_, (owner, _)| *owner != card.item_id);
    }

    fn end_all(&self, state: &mut State, end: End, fallback: Option<&str>) {
        while !state.cards.is_empty() {
            self.end(state, 0, end, fallback);
        }
    }

    /// The parent's steps since the last read.
    fn parent_step(&self, state: &mut State, step: &Step) {
        if !matches!(step.status.as_str(), "" | "DONE")
            || state.parent_steps.len() >= MAX_PARENT_STEPS
            || !state.parent_steps.insert(step.index)
        {
            return;
        }
        match step.kind.as_str() {
            "USER_INPUT" => state.parent_commands.clear(),
            "PLANNER_RESPONSE" => {
                for call in &step.calls {
                    if call.name == "run_command"
                        && let Some(command) = Command::of(call)
                        && state.parent_commands.len() < MAX_PENDING
                    {
                        state.parent_commands.push(command);
                    }
                    if call.name == "invoke_subagent" {
                        self.describe(state, Spec::list(&Value::Object(call.args.clone())));
                    }
                }
            }
            "INVOKE_SUBAGENT" => name_children(state, &step.content),
            "GENERIC"
                if CREATED
                    .as_ref()
                    .is_some_and(|re| re.is_match(&step.content)) =>
            {
                name_children(state, &step.content);
            }
            "GENERIC" => active_list(state, &step.content),
            "SYSTEM_MESSAGE" => {
                let Some(message) = MESSAGE.as_ref() else {
                    return;
                };
                for found in message.captures_iter(&step.content) {
                    if let (Some(sender), Some(content)) = (found.get(1), found.get(2))
                        && state.reports.len() < MAX_PENDING
                    {
                        state.reports.insert(
                            sender.as_str().to_owned(),
                            bounded(content.as_str()).to_owned(),
                        );
                    }
                }
            }
            _ => {}
        }
    }

    /// Fills in the oldest launch that said nothing on the wire.
    fn describe(&self, state: &mut State, specs: Vec<Spec>) {
        if specs.is_empty() {
            return;
        }
        let Some(id) = state.specless.pop_front() else {
            return;
        };
        let mut specs = specs.into_iter();
        let Some(at) = state.cards.iter().position(|card| card.item_id == id) else {
            return;
        };
        let Some(first) = specs.next() else {
            return;
        };
        state.cards[at].spec = first;
        let card = &state.cards[at];
        self.row("item.updated", card, &card.payload(None));
        let launch = card.launch.clone();
        for spec in specs {
            if state.cards.len() < MAX_OPEN {
                self.open(state, &launch, spec);
            }
        }
    }

    /// Reads what the transcripts gained. Returns whether anything did.
    fn poll(&self, state: &mut State) -> bool {
        if state.cards.is_empty() {
            return false;
        }
        let mut budget = POLL_BYTES;
        let steps = state.parent.read(&state.brain, &mut budget);
        let mut active = !steps.is_empty();
        for step in &steps {
            self.parent_step(state, step);
        }
        bind(state);
        for at in 0..state.cards.len() {
            let card = &mut state.cards[at];
            let Some((_, tail)) = &mut card.child else {
                continue;
            };
            let steps = tail.read(&state.brain, &mut budget);
            if steps.is_empty() {
                continue;
            }
            active = true;
            let mut changed = false;
            let under = Under {
                sink: self.sink.as_ref(),
                thread_id: &self.thread_id,
                parent: &card.item_id,
            };
            for step in &steps {
                changed |= card.rows.apply(step, &under, &mut state.shown_on_wire);
            }
            if changed {
                self.row("item.updated", card, &card.payload(None));
            }
        }
        let mut at = 0;
        while at < state.cards.len() {
            let card = &mut state.cards[at];
            let report = card
                .child
                .as_ref()
                .and_then(|(child, _)| state.reports.remove(child));
            let reported = report.is_some();
            if card.rows.report.is_none() {
                card.rows.report = report.filter(|report| !report.trim().is_empty());
            }
            if reported || card.rows.reported() {
                self.end(state, at, End::Completed, None);
            } else {
                at += 1;
            }
        }
        if active {
            state.active_at = Instant::now();
        }
        if let Some(ended) = state.turn_ended
            && ended.max(state.active_at).elapsed() >= self.limits.settle
        {
            self.end_all(state, End::Failed, None);
        }
        active
    }
}

/// Queues the child conversations a launch receipt names.
fn name_children(state: &mut State, content: &str) {
    let Some(block) = BLOCK.as_ref() else {
        return;
    };
    for found in block.find_iter(content) {
        let Ok(value) = serde_json::from_str::<Value>(found.as_str()) else {
            continue;
        };
        if let Some(id) = value["conversationId"].as_str()
            && is_file_name(id)
            && !state.children.contains(id)
            && !state.unbound.iter().any(|known| known == id)
            && state.unbound.len() < MAX_PENDING
        {
            state.unbound.push_back(id.to_owned());
        }
    }
}

fn attach(card: &mut Card, children: &mut HashSet<String>, id: &str) {
    if children.len() < MAX_CHILDREN {
        children.insert(id.to_owned());
        card.child = Some((id.to_owned(), Tail::new(id)));
    }
}

/// The list `manage_subagents` prints, which names children by role.
fn active_list(state: &mut State, content: &str) {
    let Some(found) = ACTIVE.as_ref().and_then(|re| re.find(content)) else {
        return;
    };
    let rest = &content[found.end()..];
    let Some(Ok(Value::Array(list))) = serde_json::Deserializer::from_str(rest)
        .into_iter::<Value>()
        .next()
    else {
        return;
    };
    for entry in list {
        let Some(id) = entry["conversationId"].as_str() else {
            continue;
        };
        if !is_file_name(id) || state.children.contains(id) {
            continue;
        }
        let role = entry["role"].as_str();
        let free = |card: &Card| card.child.is_none();
        let at = state
            .cards
            .iter()
            .position(|card| free(card) && role.is_some() && card.spec.role.as_deref() == role)
            .or_else(|| state.cards.iter().position(free));
        if let Some(at) = at {
            attach(&mut state.cards[at], &mut state.children, id);
            state.unbound.retain(|known| known != id);
        }
    }
}

/// Gives named conversations to rows, both in launch order.
fn bind(state: &mut State) {
    for card in state.cards.iter_mut().filter(|card| card.child.is_none()) {
        let Some(id) = state.unbound.pop_front() else {
            return;
        };
        attach(card, &mut state.children, &id);
    }
}

fn run(shared: &Shared) {
    let mut wait = shared.limits.interval;
    let mut state = shared.lock();
    while !state.closing {
        if state.cards.is_empty() {
            state = shared
                .wake
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner);
            wait = shared.limits.interval;
            continue;
        }
        wait = if shared.poll(&mut state) {
            shared.limits.interval
        } else {
            (wait * 2).min(shared.limits.max_interval)
        };
        state = shared
            .wake
            .wait_timeout(state, wait)
            .unwrap_or_else(PoisonError::into_inner)
            .0;
    }
}

/// The sub-agents of one session. Dropping it ends those still running.
pub(super) struct Subagents {
    shared: Arc<Shared>,
    /// Started by the first launch.
    monitor: Option<JoinHandle<()>>,
}

impl Subagents {
    /// `session` is the parent conversation; `None` when it cannot name a folder.
    pub(super) fn new(
        brain: PathBuf,
        session: &str,
        thread_id: &str,
        sink: Arc<dyn ProviderEventSink>,
        limits: Limits,
    ) -> Option<Self> {
        if !is_file_name(session) {
            return None;
        }
        let mut parent = Tail::new(session);
        parent.skip_existing(&brain);
        Some(Self {
            shared: Arc::new(Shared {
                thread_id: thread_id.to_owned(),
                sink,
                state: Mutex::new(State {
                    brain,
                    session: session.to_owned(),
                    parent,
                    cards: Vec::new(),
                    children: HashSet::new(),
                    unbound: VecDeque::new(),
                    specless: VecDeque::new(),
                    reports: HashMap::new(),
                    parent_steps: HashSet::new(),
                    parent_commands: Vec::new(),
                    shown_on_wire: Vec::new(),
                    claimed: HashMap::new(),
                    turn_ended: None,
                    active_at: Instant::now(),
                    closing: false,
                }),
                wake: Condvar::new(),
                limits,
            }),
            monitor: None,
        })
    }

    /// Shows the sub-agents of one launch call. Returns whether it did: not
    /// where `agy` keeps no conversation to follow them in.
    pub(super) fn launch(&mut self, call: &str, specs: Vec<Spec>) -> bool {
        {
            let state = self.shared.lock();
            if !has_conversation(&state.brain, &state.session) {
                return false;
            }
        }
        if self.monitor.is_none() {
            let shared = Arc::clone(&self.shared);
            self.monitor = thread::Builder::new()
                .name(format!("agy-subagents-{}", self.shared.thread_id))
                .spawn(move || run(&shared))
                .ok();
            if self.monitor.is_none() {
                return false;
            }
        }
        let mut state = self.shared.lock();
        if state.cards.len() + specs.len().max(1) > MAX_OPEN {
            return false;
        }
        if specs.is_empty() {
            let id = self.shared.open(&mut state, call, Spec::default());
            state.specless.push_back(id);
        }
        for spec in specs {
            self.shared.open(&mut state, call, spec);
        }
        drop(state);
        self.shared.wake.notify_all();
        true
    }

    /// The launch failed after its rows appeared.
    pub(super) fn fail_launch(&self, call: &str) {
        let mut state = self.shared.lock();
        while let Some(at) = state.cards.iter().position(|card| card.launch == call) {
            self.shared.end(&mut state, at, End::Failed, None);
        }
    }

    /// Whether calls under `conversation` are a child's, which its transcript
    /// already shows.
    pub(super) fn owns(&self, conversation: &str) -> bool {
        let mut state = self.shared.lock();
        if !state.children.contains(conversation) {
            self.shared.poll(&mut state);
        }
        state.children.contains(conversation)
    }

    /// A child command awaiting approval carries no conversation. Returns
    /// whether exactly one running child planned it, whose row then stands for
    /// the wire call.
    pub(super) fn claim(&self, call: &str, command: &Command) -> bool {
        let mut state = self.shared.lock();
        if state.claimed.contains_key(call) {
            return true;
        }
        if state.cards.is_empty() {
            return false;
        }
        self.shared.poll(&mut state);
        if state.parent_commands.iter().any(|own| own.is(command)) {
            return false;
        }
        let mut found = state.cards.iter().flat_map(|card| {
            let rows = card.rows.waiting_for(command);
            rows.into_iter().map(|row| (card.item_id.clone(), row))
        });
        let (first, more) = (found.next(), found.next().is_some());
        drop(found);
        match first {
            Some((card, row)) if !more && state.claimed.len() < MAX_PENDING => {
                if let Some(owner) = state.cards.iter_mut().find(|known| known.item_id == card) {
                    owner.rows.claim(&row);
                }
                state.claimed.insert(call.to_owned(), (card, row));
                true
            }
            Some(_) => false,
            None => {
                if state.shown_on_wire.len() < MAX_PENDING {
                    state.shown_on_wire.push(command.clone());
                }
                false
            }
        }
    }

    pub(super) fn is_claimed(&self, call: &str) -> bool {
        self.shared.lock().claimed.contains_key(call)
    }

    /// A later update of a claimed wire call. Returns whether it is one.
    pub(super) fn claimed_update(&self, call: &str, failed: bool) -> bool {
        let mut state = self.shared.lock();
        let Some((card, row)) = state.claimed.get(call).cloned() else {
            return false;
        };
        if failed && let Some(owner) = state.cards.iter_mut().find(|known| known.item_id == card) {
            owner.rows.fail(&row, &self.shared.under(&card));
        }
        true
    }

    pub(super) fn turn_started(&self) {
        self.shared.lock().turn_ended = None;
    }

    /// Reports can follow a completed turn; a stopped or failed one ends them.
    pub(super) fn turn_finished(&self, state_name: &str) {
        let mut state = self.shared.lock();
        state.shown_on_wire.clear();
        if state_name == "completed" {
            state.turn_ended = Some(Instant::now());
        } else {
            self.shared.poll(&mut state);
            let end = if state_name == "failed" {
                End::Failed
            } else {
                End::Cancelled
            };
            self.shared.end_all(&mut state, end, None);
        }
        drop(state);
        self.shared.wake.notify_all();
    }
}

impl Drop for Subagents {
    fn drop(&mut self) {
        {
            let mut state = self.shared.lock();
            state.closing = true;
            self.shared
                .end_all(&mut state, End::Cancelled, Some(INTERRUPTED));
        }
        self.shared.wake.notify_all();
        if let Some(monitor) = self.monitor.take() {
            let _ = monitor.join();
        }
    }
}

#[cfg(test)]
#[path = "antigravity_subagents/tests.rs"]
mod tests;
