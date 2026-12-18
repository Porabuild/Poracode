//! Native thread session manager & provider execution coordinator for
//! `poracode-hostd` (Phase 6b).
//!
//! Owns the 35 thread-session supervisor IPC procedures, CLI hook ingress
//! state transitions, generation-fenced lifecycle management against
//! [`SupervisorSessionRegistry`], bounded [`RuntimeEventBuffer`] admission,
//! terminal PTY custody via [`ExecdClient`] + [`TerminalScrollbackPersistence`],
//! structured GUI provider sessions via [`ProviderExecutor`], follow-up queue
//! FIFO coordination, replace-latest pending steer, revert anchors, live
//! server-request custody, controlled execution custody, voice signaling state,
//! MCP session identity resolution, and subagent overlay subscriptions.
//!
//! Strictly provider-agnostic: zero provider-name branches exist here.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{SystemTime, UNIX_EPOCH};

use poracode_custody::ExecutionGeneration;
use poracode_supervisor::{
    AgentEventDisposition, HookCoordinator, HookEventRejection, ProviderRuntimeDispatcher,
    RoutingKey, RuntimeEventBuffer, RuntimeLane, RuntimeLaunchPlan, SupervisorSessionRegistration,
    SupervisorSessionRegistry, ThreadAttention, ThreadStatus,
};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::execd_client::{
    ExecdClient, ExecdExecutionHandle, ExecdOutputChunk, ExecdStartParams, ExecutionCallbacks,
    StartMode,
};
use super::providers::{
    ProviderEventSink, ProviderExecutor, ProviderSessionConfig, ProviderSessionHandle,
};
use crate::computer_use::ComputerUseService;
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::scrollback::{
    MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS, MAX_TERMINAL_COLS, MIN_TERMINAL_COLS, StreamCommitRef,
    TerminalColumnChange, TerminalScrollbackPersistence, utf16_len,
};

/// All 35 thread-session supervisor IPC procedure names handled by [`ThreadSessionService`].
pub const THREAD_SESSION_METHODS: [&str; 35] = [
    "getThreadSnapshots",
    "startThread",
    "controlThreadExecution",
    "reserveThreadExecution",
    "controlledThreadRequest",
    "appThreadRequests",
    "ensureThreadRunning",
    "sendThreadInput",
    "interruptThread",
    "controlThreadGoal",
    "listThreadSessionActions",
    "invokeThreadSessionAction",
    "connectThreadVoice",
    "disconnectThreadVoice",
    "rollbackThreadConversation",
    "createRevertAnchor",
    "restoreToRevertAnchor",
    "setPendingSteer",
    "clearPendingSteer",
    "queueThreadFollowUp",
    "removeQueuedThreadFollowUp",
    "reorderQueuedThreadFollowUp",
    "editQueuedThreadFollowUp",
    "steerQueuedThreadFollowUp",
    "pauseThreadFollowUps",
    "resumeThreadFollowUps",
    "getThreadFollowUpQueue",
    "stageThreadInput",
    "resolveThreadServerRequest",
    "reloadAgentMcpServers",
    "resolveMcpSessionIdentity",
    "closeThread",
    "closeThreadConfirmed",
    "subagentSubscribe",
    "subagentUnsubscribe",
];

const DEFAULT_TERMINAL_COLS: u16 = 120;
const DEFAULT_TERMINAL_ROWS: u16 = 30;
const MAX_TERMINAL_ROWS: u16 = 200;
const MAX_COLUMN_CHANGES: usize = 1024;
const MAX_CONTROLLED_EXECUTIONS: usize = 128;
const MAX_GOAL_OBJECTIVE_LENGTH: usize = 4000;
const MAX_OFFER_SDP_BYTES: usize = 64_000;
const SUBAGENT_VIEWER_LEASE_MS: u64 = 90_000;
const MAX_LIVE_SUBAGENT_VIEWERS: usize = 512;
const MAX_BUFFERED_SUBAGENT_EVENTS_PER_PARENT: usize = 2000;
const THREAD_EXECUTION_CONTROL_VERSION: u64 = 2;
const THREAD_EXECUTION_RESERVATION_VERSION: u64 = 1;
const CONTROLLED_THREAD_REQUEST_VERSION: u64 = 2;
const APP_THREAD_REQUESTS_VERSION: u64 = 1;
const MAX_RETAINED_TERMINALS: usize = 16;

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn now_iso() -> String {
    poracode_hostdb_writer::writer::now_iso()
}

fn new_generation() -> ExecutionGeneration {
    ExecutionGeneration(*Uuid::new_v4().as_bytes())
}

// ---------------------------------------------------------------------------
// Backend abstraction (allows testing against mock ProviderExecutor)
// ---------------------------------------------------------------------------

trait ProviderBackend: Send + Sync {
    fn execd(&self) -> &Arc<ExecdClient>;
    fn dispatcher(&self) -> &Arc<ProviderRuntimeDispatcher>;
    fn open_session(
        &self,
        config: ProviderSessionConfig,
        sink: Arc<dyn ProviderEventSink>,
    ) -> Result<Arc<dyn ProviderSessionHandle>, String>;
}

impl ProviderBackend for ProviderExecutor {
    fn execd(&self) -> &Arc<ExecdClient> {
        ProviderExecutor::execd(self)
    }

    fn dispatcher(&self) -> &Arc<ProviderRuntimeDispatcher> {
        ProviderExecutor::dispatcher(self)
    }

    fn open_session(
        &self,
        config: ProviderSessionConfig,
        sink: Arc<dyn ProviderEventSink>,
    ) -> Result<Arc<dyn ProviderSessionHandle>, String> {
        ProviderExecutor::open_session(self, config, sink)
    }
}

// ---------------------------------------------------------------------------
// Presentation mode & terminal scrollback helpers
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PresentationMode {
    Terminal,
    Gui,
}

impl PresentationMode {
    fn parse(value: Option<&Value>) -> Result<Self, String> {
        match value.and_then(Value::as_str) {
            None | Some("terminal") => Ok(Self::Terminal),
            Some("gui") => Ok(Self::Gui),
            Some(other) => Err(format!("Unsupported presentationMode: {other}")),
        }
    }

    const fn is_gui(self) -> bool {
        matches!(self, Self::Gui)
    }
}

#[derive(Default)]
struct Utf8StreamBuffer {
    pending: Vec<u8>,
}

impl Utf8StreamBuffer {
    fn push(&mut self, bytes: &[u8]) -> String {
        if bytes.is_empty() && self.pending.is_empty() {
            return String::new();
        }
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(valid) => {
                    out.push_str(valid);
                    self.pending.clear();
                    break;
                }
                Err(err) => {
                    let valid_up_to = err.valid_up_to();
                    if valid_up_to > 0 {
                        if let Ok(prefix) = std::str::from_utf8(&self.pending[..valid_up_to]) {
                            out.push_str(prefix);
                        }
                        self.pending.drain(..valid_up_to);
                    }
                    match err.error_len() {
                        None => break,
                        Some(invalid_len) => {
                            out.push('\u{FFFD}');
                            let drop_len = invalid_len.min(self.pending.len());
                            self.pending.drain(..drop_len);
                        }
                    }
                }
            }
        }
        out
    }

    fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let leftover = std::mem::take(&mut self.pending);
        String::from_utf8_lossy(&leftover).into_owned()
    }
}

#[derive(Clone, Debug)]
struct LiveScrollbackRing {
    chunks: VecDeque<String>,
    chunk_utf16: VecDeque<usize>,
    head_offset: usize,
    retained_chars: usize,
    output_length: usize,
    from_cursor: usize,
    column_changes: VecDeque<TerminalColumnChange>,
    max_chars: usize,
}

impl LiveScrollbackRing {
    fn new(max_chars: usize) -> Self {
        Self {
            chunks: VecDeque::new(),
            chunk_utf16: VecDeque::new(),
            head_offset: 0,
            retained_chars: 0,
            output_length: 0,
            from_cursor: 0,
            column_changes: VecDeque::new(),
            max_chars,
        }
    }

    fn append(&mut self, text: &str, columns: Option<u32>) -> (usize, usize) {
        let len_utf16 = utf16_len(text);
        let chunk_from = self.output_length;
        self.output_length = self.output_length.saturating_add(len_utf16);
        if len_utf16 == 0 || text.is_empty() {
            return (chunk_from, self.output_length);
        }
        if let Some(cols) = columns.filter(|c| (MIN_TERMINAL_COLS..=MAX_TERMINAL_COLS).contains(c))
        {
            let should_push = self
                .column_changes
                .back()
                .is_none_or(|last| last.columns != Some(cols));
            if should_push {
                self.column_changes.push_back(TerminalColumnChange {
                    from_cursor: chunk_from,
                    columns: Some(cols),
                });
                while self.column_changes.len() > MAX_COLUMN_CHANGES {
                    self.column_changes.pop_front();
                }
            }
        }
        self.chunks.push_back(text.to_owned());
        self.chunk_utf16.push_back(len_utf16);
        self.retained_chars = self.retained_chars.saturating_add(len_utf16);
        self.trim_to_max();
        (chunk_from, self.output_length)
    }

    fn trim_to_max(&mut self) {
        while self.retained_chars > self.max_chars {
            let excess = self.retained_chars - self.max_chars;
            let Some(front_utf16) = self.chunk_utf16.front().copied() else {
                break;
            };
            if front_utf16 <= excess {
                self.chunks.pop_front();
                self.chunk_utf16.pop_front();
                self.head_offset = 0;
                self.retained_chars = self.retained_chars.saturating_sub(front_utf16);
                self.from_cursor = self.from_cursor.saturating_add(front_utf16);
                continue;
            }
            let Some(front) = self.chunks.front() else {
                break;
            };
            let slice = &front[self.head_offset..];
            let mut dropped_utf16 = 0usize;
            let mut cut_byte = slice.len();
            for (idx, ch) in slice.char_indices() {
                if dropped_utf16 >= excess {
                    cut_byte = idx;
                    break;
                }
                dropped_utf16 += ch.len_utf16();
            }
            if cut_byte >= slice.len() {
                self.chunks.pop_front();
                self.chunk_utf16.pop_front();
                self.head_offset = 0;
                self.retained_chars = self.retained_chars.saturating_sub(front_utf16);
                self.from_cursor = self.from_cursor.saturating_add(front_utf16);
            } else {
                self.head_offset += cut_byte;
                if let Some(slot) = self.chunk_utf16.front_mut() {
                    *slot = slot.saturating_sub(dropped_utf16);
                }
                self.retained_chars = self.retained_chars.saturating_sub(dropped_utf16);
                self.from_cursor = self.from_cursor.saturating_add(dropped_utf16);
            }
            break;
        }
        if self.chunks.is_empty() {
            self.head_offset = 0;
        }
        while self
            .column_changes
            .get(1)
            .is_some_and(|next| next.from_cursor <= self.from_cursor)
        {
            self.column_changes.pop_front();
        }
        if let Some(first) = self.column_changes.front_mut()
            && first.from_cursor < self.from_cursor
        {
            first.from_cursor = self.from_cursor;
        }
    }

    fn materialize(&self) -> String {
        let mut out = String::new();
        for (idx, chunk) in self.chunks.iter().enumerate() {
            if idx == 0 {
                if self.head_offset < chunk.len() {
                    out.push_str(&chunk[self.head_offset..]);
                }
            } else {
                out.push_str(chunk);
            }
        }
        out
    }

    fn read_tail(&self, max_chars: usize) -> (usize, usize, String, Vec<TerminalColumnChange>) {
        let full = self.materialize();
        if self.retained_chars <= max_chars {
            let changes = self.column_changes.iter().cloned().collect();
            return (self.from_cursor, self.output_length, full, changes);
        }
        let mut keep_units = 0usize;
        let mut cut = full.len();
        for (idx, ch) in full.char_indices().rev() {
            let w = ch.len_utf16();
            if keep_units + w > max_chars {
                break;
            }
            keep_units += w;
            cut = idx;
        }
        let tail = full[cut..].to_owned();
        let from = self.output_length.saturating_sub(keep_units);
        let changes = self.column_changes_in_range(from, self.output_length);
        (from, self.output_length, tail, changes)
    }

    fn column_changes_in_range(
        &self,
        from_cursor: usize,
        to_cursor: usize,
    ) -> Vec<TerminalColumnChange> {
        let mut out = Vec::new();
        let mut latest_before: Option<Option<u32>> = None;
        for change in &self.column_changes {
            if change.from_cursor <= from_cursor {
                latest_before = Some(change.columns);
            } else if change.from_cursor < to_cursor {
                if out.is_empty()
                    && let Some(cols) = latest_before
                {
                    out.push(TerminalColumnChange {
                        from_cursor,
                        columns: cols,
                    });
                }
                out.push(change.clone());
            }
        }
        if out.is_empty()
            && let Some(cols) = latest_before
            && to_cursor > from_cursor
        {
            out.push(TerminalColumnChange {
                from_cursor,
                columns: cols,
            });
        }
        out
    }
}

struct TerminalRuntimeState {
    instance_id: String,
    cols: u16,
    rows: u16,
    scrollback: LiveScrollbackRing,
    utf8: Utf8StreamBuffer,
    exited: bool,
    handle: Option<Arc<ExecdExecutionHandle>>,
}

#[derive(Clone)]
struct RetainedTerminalSnapshot {
    generation: String,
    from_cursor: usize,
    to_cursor: usize,
    data: String,
    cols: u16,
    rows: u16,
    column_changes: Vec<TerminalColumnChange>,
}

// ---------------------------------------------------------------------------
// Follow-up queue, pending steer, requests, controlled execution, subagents
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct QueuedFollowUpItem {
    id: String,
    prompt: String,
    segments: Option<Value>,
    config: Value,
    client_context: Option<Value>,
    staged_at: u64,
    user_message_item_id: String,
}

impl QueuedFollowUpItem {
    fn to_wire(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("id".to_owned(), json!(self.id));
        obj.insert("prompt".to_owned(), json!(self.prompt));
        obj.insert("stagedAt".to_owned(), json!(self.staged_at));
        if let Some(segments) = &self.segments {
            obj.insert("segments".to_owned(), segments.clone());
        }
        Value::Object(obj)
    }
}

#[derive(Clone, Debug, Default)]
struct ThreadFollowUpQueue {
    items: VecDeque<QueuedFollowUpItem>,
    paused: bool,
}

impl ThreadFollowUpQueue {
    fn to_wire(&self) -> Value {
        if self.items.is_empty() {
            return Value::Null;
        }
        let items: Vec<Value> = self.items.iter().map(QueuedFollowUpItem::to_wire).collect();
        json!({
            "items": items,
            "paused": self.paused,
        })
    }
}

#[derive(Clone, Debug)]
struct PendingSteerSlot {
    id: String,
    prompt: String,
    segments: Option<Value>,
    config: Value,
    staged_at: u64,
    user_message_item_id: String,
}

impl PendingSteerSlot {
    fn to_wire(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("id".to_owned(), json!(self.id));
        obj.insert("prompt".to_owned(), json!(self.prompt));
        obj.insert("stagedAt".to_owned(), json!(self.staged_at));
        if let Some(segments) = &self.segments {
            obj.insert("segments".to_owned(), segments.clone());
        }
        Value::Object(obj)
    }
}

#[derive(Clone, Debug)]
struct PendingServerRequest {
    request_id: String,
    request_token: String,
    request_type: String,
    payload: Value,
    responding: bool,
}

#[derive(Clone, Debug)]
struct ControlledExecution {
    thread_id: String,
    dispatched: bool,
    started: bool,
    cancelled: bool,
    confirmed: bool,
}

#[derive(Clone, Debug)]
struct ExecutionReservation {
    thread_id: String,
    confirmed: bool,
}

#[derive(Default)]
struct SubagentSubscriptionState {
    /// Legacy parent-level subscriptions: `(thread_id, parent_item_id)`
    subscribed: HashSet<(String, String)>,
    /// Scoped viewer leases: `(thread_id, parent_item_id) -> viewer_id -> expires_at_ms`
    viewers: HashMap<(String, String), HashMap<String, u64>>,
    /// Buffered child events: `(thread_id, parent_item_id) -> events`
    buffers: HashMap<(String, String), Vec<Value>>,
    /// `(thread_id, child_item_id) -> parent_item_id`
    child_to_parent: HashMap<(String, String), String>,
}

impl SubagentSubscriptionState {
    fn sweep_expired(&mut self, now: u64) {
        self.viewers.retain(|_, leases| {
            leases.retain(|_, expires| *expires > now);
            !leases.is_empty()
        });
    }

    fn live_viewer_count(&self) -> usize {
        self.viewers.values().map(HashMap::len).sum()
    }

    fn is_subscribed(&mut self, thread_id: &str, parent_item_id: &str, now: u64) -> bool {
        let key = (thread_id.to_owned(), parent_item_id.to_owned());
        if self.subscribed.contains(&key) {
            return true;
        }
        if let Some(leases) = self.viewers.get_mut(&key) {
            leases.retain(|_, expires| *expires > now);
            if leases.is_empty() {
                self.viewers.remove(&key);
                return false;
            }
            return true;
        }
        false
    }

    fn subscribe(
        &mut self,
        thread_id: &str,
        parent_item_id: &str,
        viewer_id: Option<&str>,
        now: u64,
    ) -> Result<(Vec<Value>, Option<u64>), String> {
        let key = (thread_id.to_owned(), parent_item_id.to_owned());
        let lease_ms = if let Some(vid) = viewer_id {
            self.sweep_expired(now);
            let already_present = self
                .viewers
                .get(&key)
                .is_some_and(|leases| leases.contains_key(vid));
            if !already_present && self.live_viewer_count() >= MAX_LIVE_SUBAGENT_VIEWERS {
                return Err("Too many active subagent viewers.".to_owned());
            }
            let expires_at = now.saturating_add(SUBAGENT_VIEWER_LEASE_MS);
            self.viewers
                .entry(key.clone())
                .or_default()
                .insert(vid.to_owned(), expires_at);
            Some(SUBAGENT_VIEWER_LEASE_MS)
        } else {
            self.subscribed.insert(key.clone());
            None
        };
        let buffered = self.buffers.remove(&key).unwrap_or_default();
        Ok((buffered, lease_ms))
    }

    fn unsubscribe(&mut self, thread_id: &str, parent_item_id: &str, viewer_id: Option<&str>) {
        let key = (thread_id.to_owned(), parent_item_id.to_owned());
        if let Some(vid) = viewer_id {
            if let Some(leases) = self.viewers.get_mut(&key) {
                leases.remove(vid);
                if leases.is_empty() {
                    self.viewers.remove(&key);
                }
            }
        } else {
            self.subscribed.remove(&key);
        }
    }

    fn route_event(&mut self, thread_id: &str, event: &Value, now: u64) -> SubagentRouteDecision {
        let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
        if event_type == "item.started"
            && let Some(item_id) = event.get("itemId").and_then(Value::as_str)
            && let Some(parent_id) = event.get("parentItemId").and_then(Value::as_str)
        {
            self.child_to_parent.insert(
                (thread_id.to_owned(), item_id.to_owned()),
                parent_id.to_owned(),
            );
        }

        let parent_for_child = event
            .get("parentItemId")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| {
                event
                    .get("itemId")
                    .and_then(Value::as_str)
                    .and_then(|item_id| {
                        self.child_to_parent
                            .get(&(thread_id.to_owned(), item_id.to_owned()))
                            .cloned()
                    })
            });

        if let Some(parent_id) = parent_for_child {
            if !self.is_subscribed(thread_id, &parent_id, now) {
                let buf = self
                    .buffers
                    .entry((thread_id.to_owned(), parent_id))
                    .or_default();
                if buf.len() >= MAX_BUFFERED_SUBAGENT_EVENTS_PER_PARENT {
                    buf.remove(0);
                }
                buf.push(event.clone());
                return SubagentRouteDecision::Buffered;
            }
            return SubagentRouteDecision::EmitDirect;
        }

        if event_type == "item.completed"
            && let Some(item_id) = event.get("itemId").and_then(Value::as_str)
        {
            let key = (thread_id.to_owned(), item_id.to_owned());
            let buffered = self.buffers.remove(&key).unwrap_or_default();
            self.child_to_parent
                .retain(|(t, _), p| !(t == thread_id && p == item_id));
            if !buffered.is_empty() {
                return SubagentRouteDecision::FlushPrefixThenEmit(buffered);
            }
        }
        SubagentRouteDecision::EmitDirect
    }

    fn clear_thread(&mut self, thread_id: &str) {
        self.subscribed.retain(|(t, _)| t != thread_id);
        self.viewers.retain(|(t, _), _| t != thread_id);
        self.buffers.retain(|(t, _), _| t != thread_id);
        self.child_to_parent.retain(|(t, _), _| t != thread_id);
    }
}

enum SubagentRouteDecision {
    Buffered,
    EmitDirect,
    FlushPrefixThenEmit(Vec<Value>),
}

// ---------------------------------------------------------------------------
// Live Session Record
// ---------------------------------------------------------------------------

struct LiveThreadSession {
    thread_id: String,
    session_id: String,
    agent_kind: String,
    provider_id: String,
    presentation_mode: PresentationMode,
    generation: ExecutionGeneration,
    status: ThreadStatus,
    attention: ThreadAttention,
    config: Value,
    launch_config: Option<Value>,
    session_ref: Option<Value>,
    can_resume_with_config: bool,
    error_message: Option<String>,
    thread_status_source: &'static str,
    has_cli_hook_plugin_activity: bool,
    slash_commands: Option<Value>,
    session_config_options: Option<Value>,
    thread_mention_tools_available: bool,
    cross_host_thread_reads_available: bool,
    mcp_title: Option<String>,
    disabled_built_in_mcp_servers: Vec<String>,
    disabled_built_in_mcp_tools: HashMap<String, Vec<String>>,
    mcp_server_overrides: HashMap<String, bool>,
    active_turn_id: Option<String>,
    last_completed_event_turn_id: Option<String>,
    pending_steer: Option<PendingSteerSlot>,
    structured_handle: Option<Arc<dyn ProviderSessionHandle>>,
    terminal: Option<TerminalRuntimeState>,
    pending_requests: BTreeMap<String, PendingServerRequest>,
    voice_connections: HashSet<String>,
    background_tasks: Vec<Value>,
}

impl LiveThreadSession {
    fn snapshot_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("threadId".to_owned(), json!(self.thread_id));
        obj.insert("agentKind".to_owned(), json!(self.agent_kind));
        obj.insert("status".to_owned(), json!(self.status.as_str()));
        obj.insert("attention".to_owned(), json!(self.attention.as_str()));
        obj.insert("config".to_owned(), self.config.clone());
        if let Some(launch_config) = &self.launch_config {
            obj.insert("launchConfig".to_owned(), launch_config.clone());
        }
        obj.insert(
            "threadMentionToolsAvailable".to_owned(),
            json!(self.thread_mention_tools_available),
        );
        obj.insert(
            "crossHostThreadReadsAvailable".to_owned(),
            json!(self.cross_host_thread_reads_available),
        );
        if let Some(session_ref) = &self.session_ref {
            obj.insert("sessionRef".to_owned(), session_ref.clone());
        }
        obj.insert(
            "canResumeWithConfig".to_owned(),
            json!(self.can_resume_with_config),
        );
        if self.status == ThreadStatus::Error
            && let Some(msg) = &self.error_message
        {
            obj.insert("errorMessage".to_owned(), json!(msg));
        }
        if let Some(cmds) = &self.slash_commands {
            obj.insert("slashCommands".to_owned(), cmds.clone());
        }
        if let Some(opts) = &self.session_config_options {
            obj.insert("sessionConfigOptions".to_owned(), opts.clone());
        }
        obj.insert(
            "threadStatusSource".to_owned(),
            json!(self.thread_status_source),
        );
        Value::Object(obj)
    }

    fn thread_state_event(&self, force_close_active_turn: bool) -> Value {
        let mut obj = Map::new();
        obj.insert("type".to_owned(), json!("thread-state"));
        obj.insert("threadId".to_owned(), json!(self.thread_id));
        obj.insert("agentKind".to_owned(), json!(self.agent_kind));
        obj.insert("status".to_owned(), json!(self.status.as_str()));
        obj.insert("attention".to_owned(), json!(self.attention.as_str()));
        obj.insert("config".to_owned(), self.config.clone());
        if let Some(launch_config) = &self.launch_config {
            obj.insert("launchConfig".to_owned(), launch_config.clone());
        }
        obj.insert(
            "threadMentionToolsAvailable".to_owned(),
            json!(self.thread_mention_tools_available),
        );
        obj.insert(
            "crossHostThreadReadsAvailable".to_owned(),
            json!(self.cross_host_thread_reads_available),
        );
        if let Some(session_ref) = &self.session_ref {
            obj.insert("sessionRef".to_owned(), session_ref.clone());
        }
        obj.insert(
            "canResumeWithConfig".to_owned(),
            json!(self.can_resume_with_config),
        );
        if self.status == ThreadStatus::Error
            && let Some(msg) = &self.error_message
        {
            obj.insert("errorMessage".to_owned(), json!(msg));
        }
        if let Some(cmds) = &self.slash_commands {
            obj.insert("slashCommands".to_owned(), cmds.clone());
        }
        if let Some(opts) = &self.session_config_options {
            obj.insert("sessionConfigOptions".to_owned(), opts.clone());
        }
        if force_close_active_turn {
            obj.insert("forceCloseActiveTurn".to_owned(), json!(true));
        }
        obj.insert(
            "threadStatusSource".to_owned(),
            json!(self.thread_status_source),
        );
        obj.insert("updatedAt".to_owned(), json!(now_iso()));
        Value::Object(obj)
    }

    fn provider_session_id(&self) -> Option<&str> {
        self.session_ref
            .as_ref()
            .and_then(|sr| sr.get("providerSessionId"))
            .and_then(Value::as_str)
    }
}

#[derive(Default)]
struct RetainedTerminalCache {
    entries: HashMap<String, RetainedTerminalSnapshot>,
    lru_order: VecDeque<String>,
}

impl RetainedTerminalCache {
    fn contains_key(&self, thread_id: &str) -> bool {
        self.entries.contains_key(thread_id)
    }

    fn get(&mut self, thread_id: &str) -> Option<&RetainedTerminalSnapshot> {
        if !self.entries.contains_key(thread_id) {
            return None;
        }
        self.touch(thread_id);
        self.entries.get(thread_id)
    }

    fn insert(&mut self, thread_id: String, snapshot: RetainedTerminalSnapshot) {
        self.lru_order.retain(|id| id != &thread_id);
        self.entries.insert(thread_id.clone(), snapshot);
        self.lru_order.push_back(thread_id);
        while self.entries.len() > MAX_RETAINED_TERMINALS {
            let Some(oldest) = self.lru_order.pop_front() else {
                break;
            };
            self.entries.remove(&oldest);
        }
    }

    fn remove(&mut self, thread_id: &str) -> Option<RetainedTerminalSnapshot> {
        self.lru_order.retain(|id| id != thread_id);
        self.entries.remove(thread_id)
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.lru_order.clear();
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    fn touch(&mut self, thread_id: &str) {
        self.lru_order.retain(|id| id != thread_id);
        self.lru_order.push_back(thread_id.to_owned());
    }
}

#[derive(Default)]
struct SessionsState {
    sessions: BTreeMap<String, LiveThreadSession>,
    sessions_by_provider_session_id: HashMap<String, String>,
    follow_up_queues: HashMap<String, ThreadFollowUpQueue>,
    retained_terminals: RetainedTerminalCache,
    controlled_executions: HashMap<String, ControlledExecution>,
    controlled_owners: HashMap<String, String>,
    reservations: HashMap<String, ExecutionReservation>,
    subagents: SubagentSubscriptionState,
}

impl SessionsState {
    fn index_session_ref(&mut self, thread_id: &str, prev_id: Option<&str>, next_id: Option<&str>) {
        if let Some(prev) = prev_id
            && self
                .sessions_by_provider_session_id
                .get(prev)
                .map(String::as_str)
                == Some(thread_id)
        {
            self.sessions_by_provider_session_id.remove(prev);
        }
        if let Some(next) = next_id
            && !next.is_empty()
        {
            self.sessions_by_provider_session_id
                .insert(next.to_owned(), thread_id.to_owned());
        }
    }
}

// ---------------------------------------------------------------------------
// ThreadSessionService
// ---------------------------------------------------------------------------

/// Native supervisor thread-session manager owning all 35 thread/provider RPCs.
pub struct ThreadSessionService {
    inner: Arc<ThreadSessionInner>,
}

struct ThreadSessionInner {
    base_dir: PathBuf,
    db: Arc<EmbeddedDb>,
    settings: Option<Arc<crate::settings_authority::SettingsAuthority>>,
    events: Arc<EventBus>,
    scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
    sessions_registry: Arc<SupervisorSessionRegistry>,
    hook_coordinator: Arc<HookCoordinator>,
    event_buffer: RuntimeEventBuffer,
    backend: Arc<dyn ProviderBackend>,
    computer_use: Mutex<Option<Arc<ComputerUseService>>>,
    extra_env: Mutex<BTreeMap<String, String>>,
    state: Mutex<SessionsState>,
    disposed: AtomicBool,
}

/// Returns `true` if a thread reopen payload carries non-empty new input or a
/// provider switch (matching the remote-v3 `invalid_reopen` contract).
pub(crate) fn has_reopen_input_or_switch(payload: &Value) -> bool {
    let has_prompt = payload.get("prompt").is_some_and(|v| match v {
        Value::Null => false,
        Value::String(s) => !s.is_empty(),
        _ => true,
    });
    let has_segments = payload.get("segments").is_some_and(|v| match v {
        Value::Null => false,
        Value::Array(arr) => !arr.is_empty(),
        _ => true,
    });
    let has_switch = payload.get("providerSwitch").is_some_and(|v| !v.is_null());
    let has_user_item_id = payload.get("userMessageItemId").is_some_and(|v| match v {
        Value::Null => false,
        Value::String(s) => !s.is_empty(),
        _ => true,
    });
    has_prompt || has_segments || has_switch || has_user_item_id
}

pub(crate) fn apply_reopen_worktree_location(
    project_location: &Value,
    worktree_path: &str,
) -> Value {
    match project_location.get("kind").and_then(Value::as_str) {
        Some("wsl") => {
            let mut loc = project_location.clone();
            if let Some(obj) = loc.as_object_mut() {
                obj.insert("linuxPath".to_owned(), json!(worktree_path));
            }
            loc
        }
        Some("windows") => json!({ "kind": "windows", "path": worktree_path }),
        _ => json!({ "kind": "posix", "path": worktree_path }),
    }
}

impl ThreadSessionService {
    /// Construct a new [`ThreadSessionService`] backed by [`ProviderExecutor`].
    pub fn new(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
        hook_coordinator: Arc<HookCoordinator>,
        executor: Arc<ProviderExecutor>,
    ) -> Self {
        let backend: Arc<dyn ProviderBackend> = executor;
        Self::with_backend_and_settings(
            base_dir,
            db,
            None,
            events,
            scrollback,
            sessions,
            hook_coordinator,
            backend,
        )
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    fn with_backend(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
        hook_coordinator: Arc<HookCoordinator>,
        backend: Arc<dyn ProviderBackend>,
    ) -> Self {
        Self::with_backend_and_settings(
            base_dir,
            db,
            None,
            events,
            scrollback,
            sessions,
            hook_coordinator,
            backend,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn with_settings(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        settings: Option<Arc<crate::settings_authority::SettingsAuthority>>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
        hook_coordinator: Arc<HookCoordinator>,
        executor: Arc<ProviderExecutor>,
    ) -> Self {
        let backend: Arc<dyn ProviderBackend> = executor;
        Self::with_backend_and_settings(
            base_dir,
            db,
            settings,
            events,
            scrollback,
            sessions,
            hook_coordinator,
            backend,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn with_backend_and_settings(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        settings: Option<Arc<crate::settings_authority::SettingsAuthority>>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
        hook_coordinator: Arc<HookCoordinator>,
        backend: Arc<dyn ProviderBackend>,
    ) -> Self {
        Self {
            inner: Arc::new(ThreadSessionInner {
                base_dir,
                db,
                settings,
                events,
                scrollback,
                sessions_registry: sessions,
                hook_coordinator,
                event_buffer: RuntimeEventBuffer::default(),
                backend,
                computer_use: Mutex::new(None),
                extra_env: Mutex::new(BTreeMap::new()),
                state: Mutex::new(SessionsState::default()),
                disposed: AtomicBool::new(false),
            }),
        }
    }

    /// Attach or replace the host's [`ComputerUseService`].
    pub fn set_computer_use(&self, service: Option<Arc<ComputerUseService>>) {
        *lock_unpoisoned(&self.inner.computer_use) = service;
    }

    /// Borrow the attached [`ComputerUseService`], if configured.
    pub fn computer_use(&self) -> Option<Arc<ComputerUseService>> {
        lock_unpoisoned(&self.inner.computer_use).clone()
    }

    /// Merge host-provided supervisor environment variables (MCP URLs/tokens)
    /// into subsequent provider/terminal launches.
    pub fn set_extra_env(&self, extra: &BTreeMap<String, String>) {
        let mut guard = lock_unpoisoned(&self.inner.extra_env);
        for (k, v) in extra {
            guard.insert(k.clone(), v.clone());
        }
    }

    /// Notify Computer Use of a supervisor reset/restart.
    pub fn reset_computer_use_turns(&self) {
        if let Some(cu) = lock_unpoisoned(&self.inner.computer_use).clone() {
            cu.stop_all_vision();
            cu.reset_thread_turns();
        }
    }

    /// Whether `method` is one of the 35 procedures in [`THREAD_SESSION_METHODS`].
    pub fn handles_method(&self, method: &str) -> bool {
        THREAD_SESSION_METHODS.contains(&method)
    }

    /// Dispatch a thread-session supervisor procedure.
    pub fn dispatch(&self, method: &str, payload: &Value) -> Result<Value, String> {
        if self.inner.disposed.load(Ordering::Acquire) {
            return Err("Thread session service has shut down.".to_owned());
        }
        match method {
            "getThreadSnapshots" => Ok(self.get_thread_snapshots()),
            "startThread" => self.start_thread(payload, false),
            "controlThreadExecution" => self.control_thread_execution(payload),
            "reserveThreadExecution" => self.reserve_thread_execution(payload),
            "controlledThreadRequest" => self.controlled_thread_request(payload),
            "appThreadRequests" => self.app_thread_requests(payload),
            "ensureThreadRunning" => self.ensure_thread_running(payload),
            "sendThreadInput" => self.send_thread_input(payload).map(|()| Value::Null),
            "interruptThread" => self.interrupt_thread(payload).map(|()| Value::Null),
            "controlThreadGoal" => self.control_thread_goal(payload).map(|()| Value::Null),
            "listThreadSessionActions" => self.list_thread_session_actions(payload),
            "invokeThreadSessionAction" => self.invoke_thread_session_action(payload),
            "connectThreadVoice" => self.connect_thread_voice(payload),
            "disconnectThreadVoice" => self.disconnect_thread_voice(payload).map(|()| Value::Null),
            "rollbackThreadConversation" => self
                .rollback_thread_conversation(payload)
                .map(|()| Value::Null),
            "createRevertAnchor" => self.create_revert_anchor(payload),
            "restoreToRevertAnchor" => self.restore_to_revert_anchor(payload).map(|()| Value::Null),
            "setPendingSteer" => self.set_pending_steer(payload).map(|()| Value::Null),
            "clearPendingSteer" => self.clear_pending_steer(payload).map(|()| Value::Null),
            "queueThreadFollowUp" => self.queue_thread_follow_up(payload).map(|()| Value::Null),
            "removeQueuedThreadFollowUp" => self
                .remove_queued_thread_follow_up(payload)
                .map(|()| Value::Null),
            "reorderQueuedThreadFollowUp" => self
                .reorder_queued_thread_follow_up(payload)
                .map(|()| Value::Null),
            "editQueuedThreadFollowUp" => self
                .edit_queued_thread_follow_up(payload)
                .map(|()| Value::Null),
            "steerQueuedThreadFollowUp" => self
                .steer_queued_thread_follow_up(payload)
                .map(|()| Value::Null),
            "pauseThreadFollowUps" => self.pause_thread_follow_ups(payload).map(|()| Value::Null),
            "resumeThreadFollowUps" => self.resume_thread_follow_ups(payload).map(|()| Value::Null),
            "getThreadFollowUpQueue" => self.get_thread_follow_up_queue(payload),
            "stageThreadInput" => self.stage_thread_input(payload).map(|()| Value::Null),
            "resolveThreadServerRequest" => self
                .resolve_thread_server_request(payload)
                .map(|()| Value::Null),
            "reloadAgentMcpServers" => self.reload_agent_mcp_servers(payload).map(|()| Value::Null),
            "resolveMcpSessionIdentity" => self.resolve_mcp_session_identity(payload),
            "closeThread" => self.close_thread(payload).map(|()| Value::Null),
            "closeThreadConfirmed" => self.close_thread_confirmed(payload),
            "subagentSubscribe" => self.subagent_subscribe(payload),
            "subagentUnsubscribe" => self.subagent_unsubscribe(payload).map(|()| Value::Null),
            _ => Err(format!("Unknown thread session method: {method}")),
        }
    }

    /// Validate and apply an inbound CLI hook envelope, updating
    /// [`SupervisorSessionRegistry`] and publishing `thread-state` on [`EventBus`].
    pub fn accept_hook_event(&self, body: &[u8]) -> Result<Value, (u16, Value)> {
        let acceptance = match self.inner.hook_coordinator.accept(body) {
            Ok(acceptance) => acceptance,
            Err(rejection) => {
                return Err((rejection.http_status(), hook_rejection_body(&rejection)));
            }
        };

        let mut agent_frame = Map::new();
        agent_frame.insert("type".to_owned(), json!("agent-event"));
        agent_frame.insert("kind".to_owned(), json!("agent-event"));
        agent_frame.insert("event".to_owned(), json!(acceptance.envelope));
        if let Some(transition) = acceptance.transition {
            agent_frame.insert("status".to_owned(), json!(transition.status.as_str()));
            agent_frame.insert("attention".to_owned(), json!(transition.attention.as_str()));
        }
        self.inner.events.publish(Value::Object(agent_frame));
        self.observe_hook_acceptance(&acceptance);

        let response = match acceptance.disposition {
            AgentEventDisposition::Accepted => json!({ "ok": true }),
            AgentEventDisposition::AcceptedDowngraded { supported_protocol } => json!({
                "ok": true,
                "downgraded": true,
                "supportedProtocol": supported_protocol,
            }),
        };
        Ok(response)
    }

    /// Apply a pre-validated CLI hook envelope (`agent-event` already published
    /// by HTTP ingress) onto active sessions and [`SupervisorSessionRegistry`].
    pub fn observe_hook_acceptance(&self, acceptance: &poracode_supervisor::AgentEventAcceptance) {
        let envelope = &acceptance.envelope;
        let routing_thread_id = match acceptance.routing_key() {
            Some(RoutingKey::Thread(tid)) => Some(("thread", tid)),
            Some(RoutingKey::Session(sid)) => Some(("session", sid)),
            None => None,
        };

        if let Some((kind, id)) = routing_thread_id {
            let mut state_event_to_emit: Option<Value> = None;
            let mut target_for_registry: Option<(String, ExecutionGeneration)> = None;

            {
                let mut guard = lock_unpoisoned(&self.inner.state);
                let resolved_tid = if kind == "thread" {
                    guard
                        .sessions
                        .contains_key(id)
                        .then(|| id.to_owned())
                        .or_else(|| {
                            envelope.session_id.as_deref().and_then(|sid| {
                                guard.sessions_by_provider_session_id.get(sid).cloned()
                            })
                        })
                } else {
                    guard
                        .sessions_by_provider_session_id
                        .get(id)
                        .cloned()
                        .or_else(|| {
                            guard
                                .sessions
                                .values()
                                .find(|s| s.provider_session_id() == Some(id) || s.session_id == id)
                                .map(|s| s.thread_id.clone())
                        })
                };

                if let Some(tid) = resolved_tid {
                    let mut newly_discovered_ref: Option<String> = None;
                    if let Some(session) = guard.sessions.get_mut(&tid) {
                        session.has_cli_hook_plugin_activity = true;
                        session.thread_status_source = "cli_hook";
                        if let Some(sid) = envelope.session_id.as_deref()
                            && session.session_ref.is_none()
                        {
                            session.session_ref = Some(json!({
                                "providerSessionId": sid,
                                "discoveredAt": now_iso(),
                            }));
                            session.can_resume_with_config = true;
                            newly_discovered_ref = Some(sid.to_owned());
                        }
                        if let Some(transition) = acceptance.transition {
                            session.status = transition.status;
                            session.attention = transition.attention;
                            if transition.status != ThreadStatus::Error {
                                session.error_message = None;
                            }
                            target_for_registry = Some((tid.clone(), session.generation));
                            state_event_to_emit = Some(session.thread_state_event(false));
                        } else if newly_discovered_ref.is_some() {
                            state_event_to_emit = Some(session.thread_state_event(false));
                        }
                    }
                    if let Some(sid) = newly_discovered_ref {
                        guard.index_session_ref(&tid, None, Some(&sid));
                    }
                } else if kind == "thread"
                    && let Some(reg_session) = self.inner.sessions_registry.get(id)
                    && let Some(transition) = acceptance.transition
                {
                    target_for_registry = Some((id.to_owned(), reg_session.generation()));
                    state_event_to_emit = Some(json!({
                        "type": "thread-state",
                        "threadId": id,
                        "agentKind": reg_session.provider_id(),
                        "status": transition.status.as_str(),
                        "attention": transition.attention.as_str(),
                        "canResumeWithConfig": false,
                        "threadStatusSource": "cli_hook",
                        "updatedAt": now_iso(),
                    }));
                }
            }

            if let Some((tid, generation)) = target_for_registry
                && let Some(transition) = acceptance.transition
            {
                let _ = self.inner.sessions_registry.update_state(
                    &tid,
                    generation,
                    transition.status,
                    transition.attention,
                    envelope.ts,
                );
            }
            if let Some(event) = state_event_to_emit {
                self.inner.publish_thread_state(&event);
            }
        }
    }

    /// Whether `thread_id` currently owns a live or retained terminal PTY session.
    pub fn has_terminal_or_retained(&self, thread_id: &str) -> bool {
        let guard = lock_unpoisoned(&self.inner.state);
        guard
            .sessions
            .get(thread_id)
            .is_some_and(|s| s.terminal.is_some())
            || guard.retained_terminals.contains_key(thread_id)
    }

    /// Whether `thread_id` has an active managed session (PTY or GUI).
    pub fn has_session(&self, thread_id: &str) -> bool {
        lock_unpoisoned(&self.inner.state)
            .sessions
            .contains_key(thread_id)
    }

    /// Cleanly retire every live session, PTY, and pending scrollback buffer.
    /// Idempotent.
    pub fn clean_shutdown(&self) {
        if self.inner.disposed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.drain_sessions();
    }

    /// Retire all currently active sessions on supervisor restart without
    /// permanently disposing the session service.
    pub fn reset_sessions(&self) {
        if self.inner.disposed.load(Ordering::SeqCst) {
            return;
        }
        self.drain_sessions();
    }

    fn drain_sessions(&self) {
        struct DrainedSession {
            thread_id: String,
            generation: ExecutionGeneration,
            structured: Option<Arc<dyn ProviderSessionHandle>>,
            pty: Option<Arc<ExecdExecutionHandle>>,
            state_event: Value,
        }
        let drained: Vec<DrainedSession> = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let keys: Vec<String> = guard.sessions.keys().cloned().collect();
            let mut out = Vec::with_capacity(keys.len());
            for tid in keys {
                if let Some(mut session) = guard.sessions.remove(&tid) {
                    if let Some(prev_sid) = session.provider_session_id().map(str::to_owned) {
                        guard.index_session_ref(&tid, Some(&prev_sid), None);
                    }
                    session.status = ThreadStatus::Inactive;
                    session.attention = ThreadAttention::None;
                    let event = session.thread_state_event(true);
                    let structured = session.structured_handle.take();
                    let pty = session.terminal.take().and_then(|mut t| t.handle.take());
                    out.push(DrainedSession {
                        thread_id: tid,
                        generation: session.generation,
                        structured,
                        pty,
                        state_event: event,
                    });
                }
            }
            guard.follow_up_queues.clear();
            guard.retained_terminals.clear();
            guard.controlled_executions.clear();
            guard.controlled_owners.clear();
            guard.subagents.buffers.clear();
            guard.subagents.subscribed.clear();
            guard.subagents.viewers.clear();
            guard.subagents.child_to_parent.clear();
            out
        };

        for DrainedSession {
            thread_id: tid,
            generation,
            structured,
            pty,
            state_event,
        } in drained
        {
            let _ = self.inner.sessions_registry.remove(&tid, generation);
            self.inner.publish_thread_state(&state_event);
            if let Some(handle) = structured {
                let _ = handle.close();
            }
            if let Some(handle) = pty {
                let _ = handle.close();
            }
            let _ = self.inner.scrollback.flush_thread(&tid);
        }
        if let Some(cu) = lock_unpoisoned(&self.inner.computer_use).clone() {
            cu.stop_all_vision();
            cu.reset_thread_turns();
        }
        let _ = self.inner.scrollback.flush_all();
    }

    // -----------------------------------------------------------------------
    // Optional direct terminal helpers for live thread PTYs
    // -----------------------------------------------------------------------

    /// Forward raw terminal input to a live thread PTY session.
    pub fn write_terminal(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let data = payload
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| "data must be a string".to_owned())?;
        if data.is_empty() {
            return Err("data must not be empty".to_owned());
        }
        let handle = {
            let guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            session
                .terminal
                .as_ref()
                .and_then(|t| t.handle.clone())
                .ok_or_else(|| format!("Thread {thread_id} has no live terminal PTY."))?
        };
        handle.write_input(data.as_bytes())
    }

    /// Resize a live thread PTY session.
    pub fn resize_terminal(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let cols = req_u16_dim(payload, "cols", MIN_TERMINAL_COLS, MAX_TERMINAL_COLS)?;
        let rows = req_u16_dim(payload, "rows", 5, u32::from(MAX_TERMINAL_ROWS))?;
        let handle = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let Some(session) = guard.sessions.get_mut(thread_id) else {
                return Ok(());
            };
            let Some(term) = session.terminal.as_mut() else {
                return Ok(());
            };
            term.cols = cols;
            term.rows = rows;
            term.handle.clone()
        };
        if let Some(h) = handle {
            h.resize(cols, rows)?;
        }
        Ok(())
    }

    /// Read in-memory or retained terminal scrollback for a thread.
    pub fn read_terminal_scrollback(&self, thread_id: &str) -> Option<String> {
        let mut guard = lock_unpoisoned(&self.inner.state);
        if let Some(session) = guard.sessions.get(thread_id)
            && let Some(term) = &session.terminal
        {
            return Some(term.scrollback.materialize());
        }
        guard
            .retained_terminals
            .get(thread_id)
            .map(|r| r.data.clone())
    }

    /// Read live or retained terminal size for a thread.
    pub fn read_terminal_size(&self, thread_id: &str) -> Option<(u16, u16)> {
        let mut guard = lock_unpoisoned(&self.inner.state);
        if let Some(session) = guard.sessions.get(thread_id)
            && let Some(term) = &session.terminal
        {
            return Some((term.cols, term.rows));
        }
        guard
            .retained_terminals
            .get(thread_id)
            .map(|r| (r.cols, r.rows))
    }

    /// Read live or retained terminal snapshot for cursor-sync watches.
    pub fn read_terminal_snapshot(&self, thread_id: &str) -> Option<Value> {
        let mut guard = lock_unpoisoned(&self.inner.state);
        if let Some(session) = guard.sessions.get(thread_id)
            && session.presentation_mode == PresentationMode::Terminal
            && let Some(term) = &session.terminal
        {
            let (from_cursor, to_cursor, data, column_changes) = term
                .scrollback
                .read_tail(MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS);
            let mut obj = json!({
                "generation": term.instance_id,
                "fromCursor": from_cursor,
                "toCursor": to_cursor,
                "data": data,
                "processState": if term.exited { "exited" } else { "running" },
                "terminalSize": { "cols": term.cols, "rows": term.rows },
            });
            if !column_changes.is_empty()
                && let Some(map) = obj.as_object_mut()
                && let Ok(val) = serde_json::to_value(column_changes)
            {
                map.insert("columnChanges".to_owned(), val);
            }
            return Some(obj);
        }
        guard.retained_terminals.get(thread_id).map(|retained| {
            let mut obj = json!({
                "generation": retained.generation,
                "fromCursor": retained.from_cursor,
                "toCursor": retained.to_cursor,
                "data": retained.data,
                "processState": "exited",
                "terminalSize": { "cols": retained.cols, "rows": retained.rows },
            });
            if !retained.column_changes.is_empty()
                && let Some(map) = obj.as_object_mut()
                && let Ok(val) = serde_json::to_value(&retained.column_changes)
            {
                map.insert("columnChanges".to_owned(), val);
            }
            obj
        })
    }

    /// Read live background tasks reported for a thread.
    pub fn read_thread_background_tasks(&self, thread_id: &str) -> Vec<Value> {
        lock_unpoisoned(&self.inner.state)
            .sessions
            .get(thread_id)
            .map(|s| s.background_tasks.clone())
            .unwrap_or_default()
    }

    // -----------------------------------------------------------------------
    // Core IPC Handlers
    // -----------------------------------------------------------------------

    fn get_thread_snapshots(&self) -> Value {
        let guard = lock_unpoisoned(&self.inner.state);
        let list: Vec<Value> = guard
            .sessions
            .values()
            .map(LiveThreadSession::snapshot_json)
            .collect();
        Value::Array(list)
    }

    fn ensure_thread_running(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        if has_reopen_input_or_switch(payload) {
            return Err(
                "Thread reopen requires an existing id and no new input or provider switch."
                    .to_owned(),
            );
        }

        let already_live = {
            let guard = lock_unpoisoned(&self.inner.state);
            guard
                .sessions
                .get(thread_id)
                .is_some_and(|s| s.status != ThreadStatus::Inactive)
        };
        if already_live {
            return Ok(json!({ "threadId": thread_id }));
        }

        let needs_hydration = !payload.get("agentKind").is_some_and(|v| v.is_string())
            || !payload.get("config").is_some_and(|v| v.is_object())
            || !payload
                .get("projectLocation")
                .is_some_and(|v| v.is_object());
        if !needs_hydration {
            return self.start_thread(payload, false);
        }

        let persisted = self
            .inner
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|e| e.message)?;
        if persisted.is_null() {
            return Err(format!("Thread \"{thread_id}\" not found."));
        }
        let project_id = persisted
            .get("projectId")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("Thread \"{thread_id}\" is missing projectId."))?;
        let project = self
            .inner
            .db
            .execute_op("read_project", &json!({ "id": project_id }))
            .map_err(|e| e.message)?;
        if project.is_null() {
            return Err(format!("Project \"{project_id}\" not found."));
        }

        let mut hydrated = payload.as_object().cloned().unwrap_or_default();
        hydrated
            .entry("projectLocation".to_owned())
            .or_insert_with(|| {
                match persisted
                    .get("worktreePath")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    Some(wp) => apply_reopen_worktree_location(&project["location"], wp),
                    None => project["location"].clone(),
                }
            });
        hydrated.entry("agentKind".to_owned()).or_insert_with(|| {
            persisted
                .get("agentKind")
                .cloned()
                .unwrap_or_else(|| json!("claude"))
        });
        hydrated.entry("config".to_owned()).or_insert_with(|| {
            persisted
                .get("config")
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| json!({}))
        });
        if !hydrated.contains_key("agentInstanceId")
            && let Some(inst) = persisted.get("agentInstanceId").filter(|v| !v.is_null())
        {
            hydrated.insert("agentInstanceId".to_owned(), inst.clone());
        }
        if !hydrated.contains_key("sessionRef")
            && let Some(sref) = persisted.get("sessionRef").filter(|v| v.is_object())
        {
            hydrated.insert("sessionRef".to_owned(), sref.clone());
        }
        if !hydrated.contains_key("presentationMode")
            && let Some(mode) = persisted.get("presentationMode").and_then(Value::as_str)
        {
            hydrated.insert("presentationMode".to_owned(), json!(mode));
        }
        if !hydrated.contains_key("canResumeWithConfig")
            && let Some(can_resume) = persisted
                .get("canResumeWithConfig")
                .and_then(Value::as_bool)
        {
            hydrated.insert("canResumeWithConfig".to_owned(), json!(can_resume));
        }
        self.start_thread(&Value::Object(hydrated), false)
    }

    fn start_thread(&self, payload: &Value, controlled: bool) -> Result<Value, String> {
        let thread_id = payload
            .get("threadId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        if !controlled {
            self.assert_unowned(&thread_id)?;
        }

        let agent_kind = req_str(payload, "agentKind")?.trim().to_owned();
        if agent_kind.is_empty() {
            return Err("agentKind is required".to_owned());
        }
        let agent_instance_id = payload
            .get("agentInstanceId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned);

        let presentation_mode = PresentationMode::parse(payload.get("presentationMode"))?;
        let has_provider_switch = payload.get("providerSwitch").is_some_and(|v| !v.is_null());
        let has_session_ref = payload.get("sessionRef").is_some_and(|v| !v.is_null());
        if has_provider_switch {
            if has_session_ref {
                return Err(
                    "A provider switch cannot resume the previous provider's session.".to_owned(),
                );
            }
            if presentation_mode != PresentationMode::Gui {
                return Err("An in-place provider switch requires GUI presentation.".to_owned());
            }
        }

        let config = payload
            .get("config")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or_else(|| "config must be an object".to_owned())?;
        let prompt = payload
            .get("prompt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let segments = payload.get("segments").filter(|v| v.is_array()).cloned();
        let cwd = resolve_project_cwd(payload)?;
        let (cols, rows) = parse_initial_size(payload.get("initialSize"))?;
        let resume_session_id = payload
            .pointer("/sessionRef/providerSessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let initial_session_ref = payload.get("sessionRef").filter(|v| v.is_object()).cloned();

        // Retire any incumbent live session for this thread_id first.
        let _ = self.retire_thread_runtime(&thread_id)?;

        let resolve_target = match agent_instance_id.as_deref() {
            Some(instance_id) if !agent_kind.contains(':') => {
                format!("{agent_kind}:{instance_id}")
            }
            _ => agent_kind.clone(),
        };

        let generation = new_generation();
        let session_id = Uuid::new_v4().to_string();
        let started_at_ms = now_ms();

        match presentation_mode {
            PresentationMode::Gui => {
                let launch_plan = self
                    .inner
                    .backend
                    .dispatcher()
                    .resolve(&resolve_target)
                    .map_err(|err| err.to_string())?;
                self.start_gui_session(
                    thread_id,
                    session_id,
                    agent_kind,
                    config,
                    prompt,
                    segments,
                    cwd,
                    resume_session_id,
                    initial_session_ref,
                    launch_plan,
                    generation,
                    started_at_ms,
                    payload,
                )
            }
            PresentationMode::Terminal => {
                let resolved_plan = self
                    .inner
                    .backend
                    .dispatcher()
                    .resolve(&resolve_target)
                    .ok();
                self.start_terminal_session(
                    thread_id,
                    session_id,
                    agent_kind,
                    config,
                    prompt,
                    segments,
                    cwd,
                    cols,
                    rows,
                    initial_session_ref,
                    resolved_plan,
                    generation,
                    started_at_ms,
                    payload,
                )
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn start_gui_session(
        &self,
        thread_id: String,
        session_id: String,
        agent_kind: String,
        config: Value,
        prompt: String,
        segments: Option<Value>,
        cwd: String,
        resume_session_id: Option<String>,
        initial_session_ref: Option<Value>,
        launch_plan: RuntimeLaunchPlan,
        generation: ExecutionGeneration,
        started_at_ms: u64,
        payload: &Value,
    ) -> Result<Value, String> {
        let model = config
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let approval_policy = config
            .get("approvalPolicy")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let sandbox_mode = config
            .get("sandboxMode")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let mut command_override = payload
            .get("commandOverride")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let mut args_override = parse_string_array(payload.get("argsOverride"));
        let mut env = self.inner.collect_mcp_env();
        if let Some(inst_id) = launch_plan.instance_id.as_deref()
            && let Some(inst) = self.resolve_agent_instance_launch(inst_id)?
        {
            if command_override.is_none() {
                command_override = inst.binary;
            }
            if args_override.is_empty() && !inst.args.is_empty() {
                args_override = inst.args;
            }
            env.extend(inst.env);
        }
        env.extend(parse_env_map(payload.get("env")));
        env.insert("PORACODE_THREAD_ID".to_owned(), thread_id.clone());

        let (disabled_servers, disabled_tools, mcp_overrides) =
            extract_mcp_policies(payload, &config);
        let provider_id = launch_plan.provider_id.clone();
        let instance_id = launch_plan.instance_id.clone();

        let registration = SupervisorSessionRegistration {
            thread_id: thread_id.clone(),
            provider_id: provider_id.clone(),
            instance_id,
            runtime_lane: launch_plan.lane,
            generation,
            started_at_ms,
        };
        self.inner
            .sessions_registry
            .register(registration)
            .map_err(|err| err.to_string())?;

        let mcp_title = first_line_trimmed(&prompt);
        let can_resume = initial_session_ref.is_some()
            || payload
                .get("canResumeWithConfig")
                .and_then(Value::as_bool)
                .unwrap_or(false);
        let initial_provider_sid = initial_session_ref
            .as_ref()
            .and_then(|sr| sr.get("providerSessionId"))
            .and_then(Value::as_str)
            .map(str::to_owned);

        let record = LiveThreadSession {
            thread_id: thread_id.clone(),
            session_id: session_id.clone(),
            agent_kind: agent_kind.clone(),
            provider_id: provider_id.clone(),
            presentation_mode: PresentationMode::Gui,
            generation,
            status: ThreadStatus::Launching,
            attention: ThreadAttention::None,
            config: config.clone(),
            launch_config: Some(config.clone()),
            session_ref: initial_session_ref,
            can_resume_with_config: can_resume,
            error_message: None,
            thread_status_source: "server",
            has_cli_hook_plugin_activity: false,
            slash_commands: None,
            session_config_options: None,
            thread_mention_tools_available: false,
            cross_host_thread_reads_available: false,
            mcp_title,
            disabled_built_in_mcp_servers: disabled_servers,
            disabled_built_in_mcp_tools: disabled_tools,
            mcp_server_overrides: mcp_overrides,
            active_turn_id: None,
            last_completed_event_turn_id: None,
            pending_steer: None,
            structured_handle: None,
            terminal: None,
            pending_requests: BTreeMap::new(),
            voice_connections: HashSet::new(),
            background_tasks: Vec::new(),
        };

        {
            let mut guard = lock_unpoisoned(&self.inner.state);
            guard.sessions.insert(thread_id.clone(), record);
            if let Some(sid) = initial_provider_sid.as_deref() {
                guard.index_session_ref(&thread_id, None, Some(sid));
            }
        }

        let extra = build_provider_extra(payload, &config);
        let session_config = ProviderSessionConfig {
            provider_id,
            thread_id: thread_id.clone(),
            session_id,
            launch_plan: Some(launch_plan),
            cwd,
            model,
            resume_session_id,
            command_override,
            args_override: (!args_override.is_empty()).then_some(args_override),
            env,
            approval_mode: approval_policy,
            sandbox_mode,
            reasoning_effort: config
                .get("reasoningEffort")
                .and_then(Value::as_str)
                .map(str::to_owned),
            mcp_servers: Vec::new(),
            extra,
            client_name: "poracode".to_owned(),
            client_version: env!("CARGO_PKG_VERSION").to_owned(),
        };

        let sink: Arc<dyn ProviderEventSink> = Arc::new(SessionProviderSink {
            inner: Arc::downgrade(&self.inner),
            thread_id: thread_id.clone(),
            generation,
        });

        let handle = match self.inner.backend.open_session(session_config, sink) {
            Ok(h) => h,
            Err(err) => {
                self.cleanup_failed_start(&thread_id, generation, &err);
                return Err(err);
            }
        };

        let mut initial_state_event: Option<Value> = None;
        let mut handle_to_close_if_stale: Option<Arc<dyn ProviderSessionHandle>> = None;
        {
            let mut guard = lock_unpoisoned(&self.inner.state);
            if let Some(session) = guard.sessions.get_mut(&thread_id)
                && session.generation == generation
            {
                session.structured_handle = Some(Arc::clone(&handle));
                if session.status == ThreadStatus::Launching {
                    session.status = ThreadStatus::Idle;
                    session.attention = ThreadAttention::None;
                    let _ = self.inner.sessions_registry.update_state(
                        &thread_id,
                        generation,
                        ThreadStatus::Idle,
                        ThreadAttention::None,
                        now_ms(),
                    );
                }
                initial_state_event = Some(session.thread_state_event(false));
            } else {
                handle_to_close_if_stale = Some(handle.clone());
            }
        }
        if let Some(stale) = handle_to_close_if_stale {
            let _ = stale.close();
            return Err("Session was replaced before startup completed.".to_owned());
        }
        if let Some(ev) = initial_state_event {
            self.inner.publish_thread_state(&ev);
        }

        let formatted = format_prompt_from_segments(segments.as_ref(), &prompt);
        let has_sendable = !formatted.is_empty() || has_attachment_segment(segments.as_ref());
        if has_sendable {
            let user_item_id = payload
                .get("userMessageItemId")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let automatic = payload
                .get("automaticPrompt")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let turn_id = Uuid::new_v4().to_string();
            self.dispatch_structured_turn(
                &thread_id,
                generation,
                &turn_id,
                &formatted,
                segments.as_ref(),
                &config,
                user_item_id.as_deref(),
                automatic,
                false,
            )?;
        }

        Ok(json!({ "threadId": thread_id }))
    }

    #[allow(clippy::too_many_arguments)]
    fn start_terminal_session(
        &self,
        thread_id: String,
        session_id: String,
        agent_kind: String,
        config: Value,
        prompt: String,
        segments: Option<Value>,
        cwd: String,
        cols: u16,
        rows: u16,
        initial_session_ref: Option<Value>,
        resolved_plan: Option<RuntimeLaunchPlan>,
        generation: ExecutionGeneration,
        started_at_ms: u64,
        payload: &Value,
    ) -> Result<Value, String> {
        let (base_provider, instance_id) = split_provider_instance_parts(&agent_kind);
        let provider_id = resolved_plan
            .as_ref()
            .map(|p| p.provider_id.clone())
            .unwrap_or_else(|| base_provider.to_owned());
        let resolved_instance = resolved_plan
            .as_ref()
            .and_then(|p| p.instance_id.clone())
            .or_else(|| instance_id.map(str::to_owned));
        let lane = resolved_plan
            .as_ref()
            .map(|p| p.lane)
            .unwrap_or(RuntimeLane::Acp);

        let command = payload
            .get("commandOverride")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                resolved_plan
                    .as_ref()
                    .and_then(|p| p.manifest.as_ref())
                    .map(|m| m.binary.clone())
                    .filter(|b| !b.is_empty())
            })
            .or_else(|| {
                super::detection_usage::find_detection_spec(&provider_id)
                    .and_then(|spec| spec.binaries.first().copied())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| provider_id.clone());
        let args = parse_string_array(payload.get("argsOverride"));
        let (resolved_cmd, resolved_args) =
            super::binary_exec::resolve_launch_command(&command, &args);

        let mut env = super::binary_exec::collect_sanitized_env_with_merged_path();
        env.extend(self.inner.collect_mcp_env());
        env.extend(parse_env_map(payload.get("env")));
        env.insert("PORACODE_THREAD_ID".to_owned(), thread_id.clone());
        env.entry("TERM".to_owned())
            .or_insert_with(|| "xterm-256color".to_owned());
        env.entry("COLORTERM".to_owned())
            .or_insert_with(|| "truecolor".to_owned());

        let registration = SupervisorSessionRegistration {
            thread_id: thread_id.clone(),
            provider_id: provider_id.clone(),
            instance_id: resolved_instance,
            runtime_lane: lane,
            generation,
            started_at_ms,
        };
        self.inner
            .sessions_registry
            .register(registration)
            .map_err(|err| err.to_string())?;

        self.inner
            .events
            .publish(json!({ "type": "thread-reset", "threadId": thread_id }));
        let _ = self.inner.scrollback.clear_thread(&thread_id);

        let term_instance_id = Uuid::new_v4().to_string();
        let (disabled_servers, disabled_tools, mcp_overrides) =
            extract_mcp_policies(payload, &config);
        let initial_provider_sid = initial_session_ref
            .as_ref()
            .and_then(|sr| sr.get("providerSessionId"))
            .and_then(Value::as_str)
            .map(str::to_owned);

        let record = LiveThreadSession {
            thread_id: thread_id.clone(),
            session_id,
            agent_kind,
            provider_id,
            presentation_mode: PresentationMode::Terminal,
            generation,
            status: ThreadStatus::Launching,
            attention: ThreadAttention::None,
            config,
            launch_config: None,
            session_ref: initial_session_ref,
            can_resume_with_config: initial_provider_sid.is_some(),
            error_message: None,
            thread_status_source: "terminal_parse",
            has_cli_hook_plugin_activity: false,
            slash_commands: None,
            session_config_options: None,
            thread_mention_tools_available: false,
            cross_host_thread_reads_available: false,
            mcp_title: first_line_trimmed(&prompt),
            disabled_built_in_mcp_servers: disabled_servers,
            disabled_built_in_mcp_tools: disabled_tools,
            mcp_server_overrides: mcp_overrides,
            active_turn_id: None,
            last_completed_event_turn_id: None,
            pending_steer: None,
            structured_handle: None,
            terminal: Some(TerminalRuntimeState {
                instance_id: term_instance_id.clone(),
                cols,
                rows,
                scrollback: LiveScrollbackRing::new(MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS),
                utf8: Utf8StreamBuffer::default(),
                exited: false,
                handle: None,
            }),
            pending_requests: BTreeMap::new(),
            voice_connections: HashSet::new(),
            background_tasks: Vec::new(),
        };

        {
            let mut guard = lock_unpoisoned(&self.inner.state);
            guard.retained_terminals.remove(&thread_id);
            guard.sessions.insert(thread_id.clone(), record);
            if let Some(sid) = initial_provider_sid.as_deref() {
                guard.index_session_ref(&thread_id, None, Some(sid));
            }
        }

        let mut params = ExecdStartParams::new(thread_id.clone(), resolved_cmd, cwd);
        params.args = resolved_args;
        params.env = env;
        params.cols = cols;
        params.rows = rows;
        params.mode = StartMode::Pty;

        let callbacks =
            self.build_terminal_callbacks(thread_id.clone(), generation, term_instance_id);
        let handle = match self.inner.backend.execd().open_execution(params, callbacks) {
            Ok(h) => h,
            Err(err) => {
                self.cleanup_failed_start(&thread_id, generation, &err);
                return Err(err);
            }
        };

        let mut state_event: Option<Value> = None;
        let mut stale_handle: Option<Arc<ExecdExecutionHandle>> = None;
        {
            let mut guard = lock_unpoisoned(&self.inner.state);
            if let Some(session) = guard.sessions.get_mut(&thread_id)
                && session.generation == generation
                && let Some(term) = session.terminal.as_mut()
            {
                term.handle = Some(Arc::clone(&handle));
                if session.status == ThreadStatus::Launching {
                    session.status = ThreadStatus::Idle;
                    session.attention = ThreadAttention::None;
                    let _ = self.inner.sessions_registry.update_state(
                        &thread_id,
                        generation,
                        ThreadStatus::Idle,
                        ThreadAttention::None,
                        now_ms(),
                    );
                }
                state_event = Some(session.thread_state_event(false));
            } else {
                stale_handle = Some(handle.clone());
            }
        }
        if let Some(stale) = stale_handle {
            let _ = stale.close();
            return Err("Terminal session was replaced before startup completed.".to_owned());
        }
        if let Some(ev) = state_event {
            self.inner.publish_thread_state(&ev);
        }

        let formatted = format_prompt_from_segments(segments.as_ref(), &prompt);
        if !formatted.is_empty() {
            let mut to_send = formatted;
            if !to_send.ends_with('\r') && !to_send.ends_with('\n') {
                to_send.push('\r');
            }
            handle.write_input(to_send.as_bytes())?;
        }

        Ok(json!({ "threadId": thread_id }))
    }

    fn cleanup_failed_start(&self, thread_id: &str, generation: ExecutionGeneration, err: &str) {
        let mut state_event: Option<Value> = None;
        {
            let mut guard = lock_unpoisoned(&self.inner.state);
            if let Some(existing) = guard.sessions.get(thread_id)
                && existing.generation == generation
                && let Some(mut removed) = guard.sessions.remove(thread_id)
            {
                if let Some(sid) = removed.provider_session_id().map(str::to_owned) {
                    guard.index_session_ref(thread_id, Some(&sid), None);
                }
                removed.status = ThreadStatus::Error;
                removed.attention = ThreadAttention::Error;
                removed.error_message = Some(err.to_owned());
                state_event = Some(removed.thread_state_event(true));
            }
        }
        let _ = self.inner.sessions_registry.remove(thread_id, generation);
        if let Some(ev) = state_event {
            self.inner.publish_thread_state(&ev);
        }
    }

    fn build_terminal_callbacks(
        &self,
        thread_id: String,
        generation: ExecutionGeneration,
        term_instance_id: String,
    ) -> ExecutionCallbacks {
        let inner_out = Arc::downgrade(&self.inner);
        let tid_out = thread_id.clone();
        let inst_out = term_instance_id.clone();
        let on_output = Arc::new(move |chunk: ExecdOutputChunk<'_>| {
            let Some(inner) = inner_out.upgrade() else {
                return;
            };
            let (decoded, output_length, from_cursor, cols, state_event) = {
                let mut guard = lock_unpoisoned(&inner.state);
                let Some(session) = guard.sessions.get_mut(&tid_out) else {
                    return;
                };
                if session.generation != generation {
                    return;
                }
                let Some(term) = session.terminal.as_mut() else {
                    return;
                };
                if term.instance_id != inst_out || term.exited {
                    return;
                }
                let text = term.utf8.push(chunk.data);
                if text.is_empty() {
                    return;
                }
                let cols_val = u32::from(term.cols);
                let col_opt = (MIN_TERMINAL_COLS..=MAX_TERMINAL_COLS)
                    .contains(&cols_val)
                    .then_some(cols_val);
                let (from, to) = term.scrollback.append(&text, col_opt);
                let mut state_ev = None;
                if session.status == ThreadStatus::Launching {
                    session.status = ThreadStatus::Idle;
                    session.attention = ThreadAttention::None;
                    let _ = inner.sessions_registry.update_state(
                        &tid_out,
                        generation,
                        ThreadStatus::Idle,
                        ThreadAttention::None,
                        now_ms(),
                    );
                    state_ev = Some(session.thread_state_event(false));
                }
                (text, to, from, col_opt, state_ev)
            };
            if let Some(ev) = state_event {
                inner.publish_thread_state(&ev);
            }
            let ack_target = if tid_out.starts_with("shell:") {
                chunk
                    .stream_commit
                    .map(|c| (c.execution_generation_id.to_owned(), c.high_water_byte))
            } else {
                None
            };
            publish_terminal_output_chunk(
                &inner.events,
                Some(inner.scrollback.as_ref()),
                &tid_out,
                &inst_out,
                &decoded,
                from_cursor,
                output_length,
                cols,
                chunk.stream_commit.map(|c| StreamCommitRef {
                    execution_generation_id: c.execution_generation_id.to_owned(),
                    stream_generation_id: c.stream_generation_id.to_owned(),
                    scope_key: c.scope_key.to_owned(),
                    root_id: c.root_id.to_owned(),
                    high_water_byte: c.high_water_byte,
                    committed_at: None,
                    cursor: Some(output_length),
                    seq: None,
                }),
            );
            if let Some((exec_gen_id, high_water_byte)) = ack_target {
                let _ = inner
                    .backend
                    .execd()
                    .send_output_ack(&exec_gen_id, high_water_byte);
            }
        });

        let inner_osc = Arc::downgrade(&self.inner);
        let tid_osc = thread_id.clone();
        let on_osc = Arc::new(move |frame: &Value| {
            let Some(inner) = inner_osc.upgrade() else {
                return;
            };
            let current = {
                let guard = lock_unpoisoned(&inner.state);
                guard
                    .sessions
                    .get(&tid_osc)
                    .is_some_and(|s| s.generation == generation)
            };
            if !current {
                return;
            }
            let mut event = Map::new();
            event.insert("type".to_owned(), json!("terminal-osc"));
            event.insert("threadId".to_owned(), json!(tid_osc));
            for key in ["events", "latestTitle", "latestCwd"] {
                if let Some(val) = frame.get(key) {
                    event.insert(key.to_owned(), val.clone());
                }
            }
            inner.events.publish(Value::Object(event));
        });

        let inner_status = Arc::downgrade(&self.inner);
        let tid_status = thread_id.clone();
        let on_status = Arc::new(move |frame: &Value| {
            let Some(inner) = inner_status.upgrade() else {
                return;
            };
            let parsed_status = frame
                .get("status")
                .and_then(Value::as_str)
                .and_then(parse_thread_status);
            let parsed_attention = frame
                .get("attention")
                .and_then(Value::as_str)
                .and_then(parse_thread_attention);

            let state_event = {
                let mut guard = lock_unpoisoned(&inner.state);
                let Some(session) = guard.sessions.get_mut(&tid_status) else {
                    return;
                };
                if session.generation != generation {
                    return;
                }
                if let (Some(st), Some(att)) = (parsed_status, parsed_attention) {
                    session.status = st;
                    session.attention = att;
                    let _ = inner.sessions_registry.update_state(
                        &tid_status,
                        generation,
                        st,
                        att,
                        now_ms(),
                    );
                    Some(session.thread_state_event(false))
                } else {
                    None
                }
            };
            if let Some(ev) = state_event {
                inner.publish_thread_state(&ev);
            }
            let mut event = Map::new();
            event.insert("type".to_owned(), json!("terminal-status"));
            event.insert("threadId".to_owned(), json!(tid_status));
            for key in [
                "ruleId",
                "status",
                "attention",
                "line",
                "planMode",
                "approvalPolicy",
                "model",
                "effort",
                "corroborated",
            ] {
                if let Some(v) = frame.get(key) {
                    event.insert(key.to_owned(), v.clone());
                }
            }
            inner.events.publish(Value::Object(event));
        });

        let inner_exit = Arc::downgrade(&self.inner);
        let tid_exit = thread_id;
        let inst_exit = term_instance_id;
        let on_exit = Arc::new(move |exit_code: Option<i32>| {
            let Some(inner) = inner_exit.upgrade() else {
                return;
            };
            let (tail, tail_from, tail_to, tail_cols, state_event) = {
                let mut guard = lock_unpoisoned(&inner.state);
                let Some(mut session) = guard.sessions.remove(&tid_exit) else {
                    return;
                };
                if session.generation != generation {
                    guard.sessions.insert(tid_exit.clone(), session);
                    return;
                }
                if let Some(sid) = session.provider_session_id().map(str::to_owned) {
                    guard.index_session_ref(&tid_exit, Some(&sid), None);
                }
                let mut tail_out = (String::new(), 0usize, 0usize, None);
                if let Some(term) = session.terminal.as_mut() {
                    let tail = term.utf8.finish();
                    let col_opt = (MIN_TERMINAL_COLS..=MAX_TERMINAL_COLS)
                        .contains(&u32::from(term.cols))
                        .then_some(u32::from(term.cols));
                    let (from, to) = if tail.is_empty() {
                        (term.scrollback.output_length, term.scrollback.output_length)
                    } else {
                        term.scrollback.append(&tail, col_opt)
                    };
                    term.exited = true;
                    term.handle = None;
                    let (r_from, r_to, r_data, r_changes) = term
                        .scrollback
                        .read_tail(MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS);
                    guard.retained_terminals.insert(
                        tid_exit.clone(),
                        RetainedTerminalSnapshot {
                            generation: term.instance_id.clone(),
                            from_cursor: r_from,
                            to_cursor: r_to,
                            data: r_data,
                            cols: term.cols,
                            rows: term.rows,
                            column_changes: r_changes,
                        },
                    );
                    tail_out = (tail, from, to, col_opt);
                }
                session.status = ThreadStatus::Inactive;
                session.attention = ThreadAttention::None;
                let state_ev = session.thread_state_event(true);
                (tail_out.0, tail_out.1, tail_out.2, tail_out.3, state_ev)
            };

            let _ = inner.sessions_registry.remove(&tid_exit, generation);
            if !tail.is_empty() {
                publish_terminal_output_chunk(
                    &inner.events,
                    Some(inner.scrollback.as_ref()),
                    &tid_exit,
                    &inst_exit,
                    &tail,
                    tail_from,
                    tail_to,
                    tail_cols,
                    None,
                );
            }
            let _ =
                inner
                    .scrollback
                    .handle_event(crate::scrollback::ScrollbackEvent::ThreadExited {
                        thread_id: tid_exit.clone(),
                    });
            inner.publish_thread_state(&state_event);
            inner.events.publish(json!({
                "type": "terminal-exited",
                "threadId": tid_exit,
                "exitCode": exit_code,
            }));
            inner.events.publish(json!({
                "type": "thread-exited",
                "threadId": tid_exit,
                "exitCode": exit_code,
            }));
        });

        ExecutionCallbacks {
            on_output,
            on_osc: Some(on_osc),
            on_status: Some(on_status),
            on_auto_response: None,
            on_exit,
            on_error: None,
        }
    }

    // -----------------------------------------------------------------------
    // Input, Interrupt, Steer, Follow-Up Queue
    // -----------------------------------------------------------------------

    fn send_thread_input(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let prompt = payload
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| "prompt must be a string".to_owned())?;
        let segments = payload.get("segments").filter(|v| v.is_array()).cloned();
        validate_sendable_input(prompt, segments.as_ref())?;
        let config = payload
            .get("config")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or_else(|| "config must be an object".to_owned())?;

        let (
            presentation,
            generation,
            status,
            active_turn_id,
            has_pending_steer,
            pty_handle,
            structured_handle,
        ) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            if session.status == ThreadStatus::Inactive {
                return Err(format!("Unknown thread session: {thread_id}"));
            }
            session.config = config.clone();
            if session.mcp_title.is_none()
                && let Some(title) = first_line_trimmed(prompt)
            {
                session.mcp_title = Some(title);
            }
            (
                session.presentation_mode,
                session.generation,
                session.status,
                session.active_turn_id.clone(),
                session.pending_steer.is_some(),
                session.terminal.as_ref().and_then(|t| t.handle.clone()),
                session.structured_handle.clone(),
            )
        };

        let formatted = format_prompt_from_segments(segments.as_ref(), prompt);

        if presentation == PresentationMode::Terminal {
            let pty = pty_handle
                .ok_or_else(|| format!("Thread {thread_id} has no live terminal PTY."))?;
            let mut to_send = formatted;
            if !to_send.ends_with('\r') && !to_send.ends_with('\n') {
                to_send.push('\r');
            }
            return pty.write_input(to_send.as_bytes());
        }

        let handle = structured_handle
            .ok_or_else(|| format!("Thread {thread_id} has no live structured session."))?;

        if status == ThreadStatus::Working {
            if let Some(turn_id) = active_turn_id.as_deref()
                && handle.steer_turn(turn_id, &formatted).is_ok()
            {
                return Ok(());
            }
            let user_item_id = payload
                .get("userMessageItemId")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("user-{}", Uuid::new_v4()));
            self.stage_pending_steer_slot(
                thread_id,
                generation,
                formatted,
                segments,
                config,
                user_item_id,
            )?;
            let _ = handle.interrupt(active_turn_id.as_deref());
            return Ok(());
        }

        if has_pending_steer {
            let user_item_id = payload
                .get("userMessageItemId")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("user-{}", Uuid::new_v4()));
            self.stage_pending_steer_slot(
                thread_id,
                generation,
                formatted,
                segments,
                config,
                user_item_id,
            )?;
            self.inner.maybe_drain_pending_steer(thread_id);
            return Ok(());
        }

        let user_item_id = payload
            .get("userMessageItemId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let automatic = payload
            .get("automaticPrompt")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let turn_id = Uuid::new_v4().to_string();
        self.dispatch_structured_turn(
            thread_id,
            generation,
            &turn_id,
            &formatted,
            segments.as_ref(),
            &config,
            user_item_id.as_deref(),
            automatic,
            false,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn dispatch_structured_turn(
        &self,
        thread_id: &str,
        generation: ExecutionGeneration,
        turn_id: &str,
        prompt: &str,
        segments: Option<&Value>,
        config: &Value,
        user_item_id: Option<&str>,
        automatic: bool,
        is_steer_drain: bool,
    ) -> Result<(), String> {
        let (handle, state_event) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            if session.generation != generation {
                return Err("Session generation changed before turn dispatch.".to_owned());
            }
            let handle = session
                .structured_handle
                .clone()
                .ok_or_else(|| format!("Thread {thread_id} has no live structured session."))?;
            session.config = config.clone();
            session.active_turn_id = Some(turn_id.to_owned());
            session.status = ThreadStatus::Working;
            session.attention = ThreadAttention::Working;
            session.error_message = None;
            let _ = self.inner.sessions_registry.update_state(
                thread_id,
                generation,
                ThreadStatus::Working,
                ThreadAttention::Working,
                now_ms(),
            );
            (handle, session.thread_state_event(false))
        };

        let item_id = user_item_id
            .map(str::to_owned)
            .unwrap_or_else(|| format!("user-{}", Uuid::new_v4()));
        let content_blocks = build_user_message_blocks(prompt, segments);
        let mut msg_payload = Map::new();
        msg_payload.insert("content".to_owned(), Value::Array(content_blocks));
        if let Some(model) = config.get("model").and_then(Value::as_str)
            && !model.is_empty()
        {
            msg_payload.insert("model".to_owned(), json!(model));
        }
        if automatic {
            msg_payload.insert("automatic".to_owned(), json!(true));
        }
        let msg_payload_val = Value::Object(msg_payload);

        self.inner.emit_runtime_event(
            thread_id,
            json!({
                "type": "item.started",
                "threadId": thread_id,
                "itemId": item_id,
                "itemType": "user_message",
                "payload": msg_payload_val,
            }),
        );
        self.inner.emit_runtime_event(
            thread_id,
            json!({
                "type": "item.completed",
                "threadId": thread_id,
                "itemId": item_id,
                "payload": msg_payload_val,
            }),
        );
        self.inner.publish_thread_state(&state_event);

        if is_steer_drain {
            self.inner.events.publish(json!({
                "type": "thread-pending-steer",
                "threadId": thread_id,
                "pending": Value::Null,
            }));
        }

        if let Err(err) = handle.start_turn(turn_id, prompt, Some(config)) {
            let revert_event = {
                let mut guard = lock_unpoisoned(&self.inner.state);
                if let Some(session) = guard.sessions.get_mut(thread_id)
                    && session.generation == generation
                {
                    if session.active_turn_id.as_deref() == Some(turn_id) {
                        session.active_turn_id = None;
                    }
                    session.status = ThreadStatus::Error;
                    session.attention = ThreadAttention::Error;
                    session.error_message = Some(err.clone());
                    let _ = self.inner.sessions_registry.update_state(
                        thread_id,
                        generation,
                        ThreadStatus::Error,
                        ThreadAttention::Error,
                        now_ms(),
                    );
                    Some(session.thread_state_event(false))
                } else {
                    None
                }
            };
            if let Some(ev) = revert_event {
                self.inner.publish_thread_state(&ev);
            }
            return Err(err);
        }

        Ok(())
    }

    fn stage_thread_input(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let prompt = payload
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| "prompt must be a string".to_owned())?;
        let segments = payload.get("segments").filter(|v| v.is_array());

        let pty = {
            let guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            if matches!(
                session.status,
                ThreadStatus::Inactive | ThreadStatus::Launching
            ) {
                return Err("This thread is not ready to receive terminal input yet.".to_owned());
            }
            if session.presentation_mode == PresentationMode::Gui {
                return Err(
                    "stageThreadInput is only supported for terminal-native threads.".to_owned(),
                );
            }
            session
                .terminal
                .as_ref()
                .and_then(|t| t.handle.clone())
                .ok_or_else(|| format!("Thread {thread_id} has no live terminal PTY."))?
        };

        let formatted = format_prompt_from_segments(segments, prompt);
        let single_line = collapse_to_single_line(&formatted);
        if single_line.is_empty() {
            return Ok(());
        }
        pty.write_input(single_line.as_bytes())
    }

    fn interrupt_thread(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;

        let (
            queue_event,
            clear_steer,
            generation,
            structured_handle,
            active_turn_id,
            pty_handle,
            settled_state_event,
        ) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let queue_ev = if let Some(q) = guard.follow_up_queues.get_mut(thread_id)
                && !q.paused
            {
                q.paused = true;
                Some(json!({
                    "type": "thread-follow-up-queue",
                    "threadId": thread_id,
                    "queue": q.to_wire(),
                }))
            } else {
                None
            };

            let Some(session) = guard.sessions.get_mut(thread_id) else {
                drop(guard);
                if let Some(qev) = queue_ev {
                    self.inner.events.publish(qev);
                }
                self.inner.events.publish(json!({
                    "type": "thread-state",
                    "threadId": thread_id,
                    "status": "inactive",
                    "attention": "none",
                    "canResumeWithConfig": false,
                    "forceCloseActiveTurn": true,
                    "interruptedTurn": Value::Null,
                }));
                return Ok(());
            };

            let had_steer = session.pending_steer.take().is_some();
            let active_turn = session.active_turn_id.take();
            let generation = session.generation;
            let structured = session.structured_handle.clone();
            let pty = session.terminal.as_ref().and_then(|t| t.handle.clone());
            let mut state_ev = None;
            if matches!(
                session.status,
                ThreadStatus::Working | ThreadStatus::NeedsApproval | ThreadStatus::NeedsReply
            ) {
                session.status = ThreadStatus::Idle;
                session.attention = ThreadAttention::None;
                let _ = self.inner.sessions_registry.update_state(
                    thread_id,
                    generation,
                    ThreadStatus::Idle,
                    ThreadAttention::None,
                    now_ms(),
                );
                state_ev = Some(session.thread_state_event(true));
            }
            (
                queue_ev,
                had_steer,
                generation,
                structured,
                active_turn,
                pty,
                state_ev,
            )
        };

        if let Some(qev) = queue_event {
            self.inner.events.publish(qev);
        }
        if clear_steer {
            self.inner.events.publish(json!({
                "type": "thread-pending-steer",
                "threadId": thread_id,
                "pending": Value::Null,
            }));
        }
        if let Some(ev) = settled_state_event {
            self.inner.publish_thread_state(&ev);
        }

        let _ = generation;
        if let Some(handle) = structured_handle {
            handle.interrupt(active_turn_id.as_deref())?;
        } else if let Some(pty) = pty_handle {
            pty.write_input(b"\x03")?;
        }
        Ok(())
    }

    fn control_thread_goal(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let action = req_str(payload, "action")?;
        let objective = match action {
            "edit" => {
                let text = payload
                    .get("objective")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "objective is required for edit action".to_owned())?;
                if text.chars().count() > MAX_GOAL_OBJECTIVE_LENGTH {
                    return Err(format!(
                        "objective exceeds maximum length of {MAX_GOAL_OBJECTIVE_LENGTH}"
                    ));
                }
                Some(text.to_owned())
            }
            "pause" | "resume" | "clear" => None,
            other => return Err(format!("Unknown goal control action: {other}")),
        };

        let (presentation, generation, config, handle) = {
            let guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            (
                session.presentation_mode,
                session.generation,
                session.config.clone(),
                session.structured_handle.clone(),
            )
        };

        if presentation == PresentationMode::Gui
            && let Some(h) = handle
        {
            let actions = h.session_actions();
            let supports_goal_action = actions
                .iter()
                .any(|a| a.get("id").and_then(Value::as_str) == Some("control_goal"));
            if supports_goal_action {
                let _ = h.invoke_session_action("control_goal", payload)?;
                return Ok(());
            }
        }

        if action == "pause" {
            return self.interrupt_thread(payload);
        }

        let prompt = match action {
            "edit" => format!(
                "Update the active goal objective to: {}",
                objective.as_deref().unwrap_or("")
            ),
            "resume" => "Resume the paused goal.".to_owned(),
            "clear" => "Clear the active goal.".to_owned(),
            _ => return Err("Unsupported goal control action.".to_owned()),
        };

        if presentation == PresentationMode::Gui {
            let turn_id = Uuid::new_v4().to_string();
            return self.dispatch_structured_turn(
                thread_id, generation, &turn_id, &prompt, None, &config, None, true, false,
            );
        }

        let pty = {
            let guard = lock_unpoisoned(&self.inner.state);
            guard
                .sessions
                .get(thread_id)
                .and_then(|s| s.terminal.as_ref())
                .and_then(|t| t.handle.clone())
                .ok_or_else(|| format!("Thread {thread_id} has no live terminal PTY."))?
        };
        let mut line = prompt;
        line.push('\r');
        pty.write_input(line.as_bytes())
    }

    #[allow(clippy::too_many_arguments)]
    fn stage_pending_steer_slot(
        &self,
        thread_id: &str,
        generation: ExecutionGeneration,
        prompt: String,
        segments: Option<Value>,
        config: Value,
        user_message_item_id: String,
    ) -> Result<(), String> {
        let slot = PendingSteerSlot {
            id: format!("steer-{}", Uuid::new_v4()),
            prompt,
            segments,
            config,
            staged_at: now_ms(),
            user_message_item_id,
        };
        let wire = slot.to_wire();
        {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            if session.generation != generation {
                return Err("Session generation changed before steer was staged.".to_owned());
            }
            session.pending_steer = Some(slot);
        }
        self.inner.events.publish(json!({
            "type": "thread-pending-steer",
            "threadId": thread_id,
            "pending": wire,
        }));
        Ok(())
    }

    fn set_pending_steer(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let prompt = payload
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| "prompt must be a string".to_owned())?;
        let segments = payload.get("segments").filter(|v| v.is_array()).cloned();
        validate_sendable_input(prompt, segments.as_ref())?;
        let config = payload
            .get("config")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or_else(|| "config must be an object".to_owned())?;

        let (generation, status, active_turn_id, has_existing_steer, handle) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            if !session.presentation_mode.is_gui() {
                return Err("Pending steer is only supported for GUI threads.".to_owned());
            }
            session.config = config.clone();
            let handle = session
                .structured_handle
                .clone()
                .ok_or_else(|| format!("Thread {thread_id} has no live structured session."))?;
            (
                session.generation,
                session.status,
                session.active_turn_id.clone(),
                session.pending_steer.is_some(),
                handle,
            )
        };

        let formatted = format_prompt_from_segments(segments.as_ref(), prompt);
        let user_item_id = format!("user-{}", Uuid::new_v4());

        if status == ThreadStatus::Working
            && !has_existing_steer
            && let Some(turn_id) = active_turn_id.as_deref()
            && handle.steer_turn(turn_id, &formatted).is_ok()
        {
            return Ok(());
        }

        if is_steer_drainable_status(status) && !has_existing_steer {
            let turn_id = Uuid::new_v4().to_string();
            return self.dispatch_structured_turn(
                thread_id,
                generation,
                &turn_id,
                &formatted,
                segments.as_ref(),
                &config,
                Some(&user_item_id),
                false,
                false,
            );
        }

        self.stage_pending_steer_slot(
            thread_id,
            generation,
            formatted,
            segments,
            config,
            user_item_id,
        )?;

        if status == ThreadStatus::Working {
            let _ = handle.interrupt(active_turn_id.as_deref());
        } else if is_steer_drainable_status(status) {
            self.inner.maybe_drain_pending_steer(thread_id);
        }
        Ok(())
    }

    fn clear_pending_steer(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let cleared = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            session.pending_steer.take().is_some()
        };
        if cleared {
            self.inner.events.publish(json!({
                "type": "thread-pending-steer",
                "threadId": thread_id,
                "pending": Value::Null,
            }));
        }
        Ok(())
    }

    fn queue_thread_follow_up(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let prompt = payload
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| "prompt must be a string".to_owned())?;
        let segments = payload.get("segments").filter(|v| v.is_array()).cloned();
        validate_sendable_input(prompt, segments.as_ref())?;
        let config = payload
            .get("config")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or_else(|| "config must be an object".to_owned())?;
        let client_context = payload.get("clientContext").cloned();

        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let status = {
                let session = guard
                    .sessions
                    .get(thread_id)
                    .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
                if session.presentation_mode != PresentationMode::Gui {
                    return Err("Follow-up queue is only supported for GUI threads.".to_owned());
                }
                session.status
            };
            let queue = guard
                .follow_up_queues
                .entry(thread_id.to_owned())
                .or_default();
            let next_staged_at = queue
                .items
                .back()
                .map_or_else(now_ms, |last| now_ms().max(last.staged_at));
            queue.items.push_back(QueuedFollowUpItem {
                id: format!("follow-up-{}", Uuid::new_v4()),
                prompt: prompt.to_owned(),
                segments,
                config,
                client_context,
                staged_at: next_staged_at,
                user_message_item_id: format!("user-{}", Uuid::new_v4()),
            });
            if matches!(status, ThreadStatus::Error | ThreadStatus::Inactive) {
                queue.paused = true;
            }
            json!({
                "type": "thread-follow-up-queue",
                "threadId": thread_id,
                "queue": queue.to_wire(),
            })
        };
        self.inner.events.publish(queue_event);
        self.inner.maybe_drain_follow_up_queue(thread_id);
        Ok(())
    }

    fn remove_queued_thread_follow_up(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let id = req_str(payload, "id")?;
        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let queue = guard
                .follow_up_queues
                .get_mut(thread_id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            let pos = queue
                .items
                .iter()
                .position(|item| item.id == id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            queue.items.remove(pos);
            let wire = queue.to_wire();
            if queue.items.is_empty() {
                guard.follow_up_queues.remove(thread_id);
            }
            json!({
                "type": "thread-follow-up-queue",
                "threadId": thread_id,
                "queue": wire,
            })
        };
        self.inner.events.publish(queue_event);
        Ok(())
    }

    fn reorder_queued_thread_follow_up(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let id = req_str(payload, "id")?;
        let before_id = match payload.get("beforeId") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if !s.is_empty() => Some(s.as_str()),
            _ => return Err("beforeId must be a non-empty string or null".to_owned()),
        };

        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let queue = guard
                .follow_up_queues
                .get_mut(thread_id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            let src_idx = queue
                .items
                .iter()
                .position(|item| item.id == id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            if let Some(target_id) = before_id {
                if !queue.items.iter().any(|item| item.id == target_id) {
                    return Err(format!("Follow-up item {target_id} not found."));
                }
                if target_id == id {
                    return Ok(());
                }
            }
            let Some(entry) = queue.items.remove(src_idx) else {
                return Err(format!("Follow-up item {id} not found."));
            };
            if let Some(target_id) = before_id {
                let dst_idx = queue
                    .items
                    .iter()
                    .position(|item| item.id == target_id)
                    .unwrap_or(queue.items.len());
                queue.items.insert(dst_idx, entry);
            } else {
                queue.items.push_back(entry);
            }
            json!({
                "type": "thread-follow-up-queue",
                "threadId": thread_id,
                "queue": queue.to_wire(),
            })
        };
        self.inner.events.publish(queue_event);
        self.inner.maybe_drain_follow_up_queue(thread_id);
        Ok(())
    }

    fn edit_queued_thread_follow_up(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let id = req_str(payload, "id")?;
        let prompt = payload
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| "prompt must be a string".to_owned())?;
        let segments = payload.get("segments").filter(|v| v.is_array()).cloned();
        validate_sendable_input(prompt, segments.as_ref())?;
        let expected_staged_at = payload.get("expectedStagedAt").and_then(Value::as_u64);

        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let queue = guard
                .follow_up_queues
                .get_mut(thread_id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            let paused = queue.paused;
            let item = queue
                .items
                .iter_mut()
                .find(|entry| entry.id == id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            if let Some(expected) = expected_staged_at
                && (expected != item.staged_at || !paused)
            {
                return Err("Follow-up item changed before edit could be saved.".to_owned());
            }
            item.prompt = prompt.to_owned();
            item.segments = segments;
            item.staged_at = now_ms().max(item.staged_at.saturating_add(1));
            json!({
                "type": "thread-follow-up-queue",
                "threadId": thread_id,
                "queue": queue.to_wire(),
            })
        };
        self.inner.events.publish(queue_event);
        self.inner.maybe_drain_follow_up_queue(thread_id);
        Ok(())
    }

    fn steer_queued_thread_follow_up(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let id = req_str(payload, "id")?;
        self.assert_unowned(thread_id)?;

        let item = {
            let guard = lock_unpoisoned(&self.inner.state);
            let queue = guard
                .follow_up_queues
                .get(thread_id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            queue
                .items
                .iter()
                .find(|entry| entry.id == id)
                .cloned()
                .ok_or_else(|| format!("Follow-up item {id} not found."))?
        };

        let mut steer_payload = Map::new();
        steer_payload.insert("threadId".to_owned(), json!(thread_id));
        steer_payload.insert("prompt".to_owned(), json!(item.prompt));
        steer_payload.insert("config".to_owned(), item.config.clone());
        if let Some(segments) = item.segments {
            steer_payload.insert("segments".to_owned(), segments);
        }
        if let Some(ctx) = item.client_context {
            steer_payload.insert("clientContext".to_owned(), ctx);
        }
        self.set_pending_steer(&Value::Object(steer_payload))?;

        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            if let Some(queue) = guard.follow_up_queues.get_mut(thread_id) {
                if let Some(pos) = queue.items.iter().position(|entry| entry.id == id) {
                    queue.items.remove(pos);
                }
                let wire = queue.to_wire();
                if queue.items.is_empty() {
                    guard.follow_up_queues.remove(thread_id);
                }
                Some(json!({
                    "type": "thread-follow-up-queue",
                    "threadId": thread_id,
                    "queue": wire,
                }))
            } else {
                None
            }
        };
        if let Some(ev) = queue_event {
            self.inner.events.publish(ev);
        }
        Ok(())
    }

    fn pause_thread_follow_ups(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let id = req_str(payload, "id")?;
        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let queue = guard
                .follow_up_queues
                .get_mut(thread_id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            if !queue.items.iter().any(|item| item.id == id) {
                return Err(format!("Follow-up item {id} not found."));
            }
            queue.paused = true;
            json!({
                "type": "thread-follow-up-queue",
                "threadId": thread_id,
                "queue": queue.to_wire(),
            })
        };
        self.inner.events.publish(queue_event);
        Ok(())
    }

    fn resume_thread_follow_ups(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let Some(queue) = guard.follow_up_queues.get_mut(thread_id) else {
                return Ok(());
            };
            queue.paused = false;
            json!({
                "type": "thread-follow-up-queue",
                "threadId": thread_id,
                "queue": queue.to_wire(),
            })
        };
        self.inner.events.publish(queue_event);
        self.inner.maybe_drain_follow_up_queue(thread_id);
        Ok(())
    }

    fn get_thread_follow_up_queue(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        let guard = lock_unpoisoned(&self.inner.state);
        Ok(guard
            .follow_up_queues
            .get(thread_id)
            .map_or(Value::Null, ThreadFollowUpQueue::to_wire))
    }

    // -----------------------------------------------------------------------
    // Session Actions, Voice, Rollback & Revert Anchors
    // -----------------------------------------------------------------------

    fn list_thread_session_actions(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        let handle = {
            let guard = lock_unpoisoned(&self.inner.state);
            match guard.sessions.get(thread_id) {
                Some(session) if session.presentation_mode == PresentationMode::Gui => {
                    session.structured_handle.clone()
                }
                _ => None,
            }
        };
        let actions = handle.map_or_else(Vec::new, |h| h.session_actions());
        Ok(json!({ "actions": actions }))
    }

    fn invoke_thread_session_action(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let action_id = req_str(payload, "actionId")?;
        let action_payload = payload
            .get("payload")
            .filter(|v| v.is_object())
            .ok_or_else(|| "payload must be an object".to_owned())?;

        let (generation, handle) = {
            let guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get(thread_id)
                .ok_or_else(|| "Session actions are unavailable for this thread.".to_owned())?;
            if session.presentation_mode != PresentationMode::Gui {
                return Err("Session actions are unavailable for this thread.".to_owned());
            }
            let handle = session
                .structured_handle
                .clone()
                .ok_or_else(|| "Session actions are unavailable for this thread.".to_owned())?;
            (session.generation, handle)
        };

        let result = handle.invoke_session_action(action_id, action_payload)?;
        let still_current = {
            let guard = lock_unpoisoned(&self.inner.state);
            guard.sessions.get(thread_id).is_some_and(|s| {
                s.generation == generation
                    && s.presentation_mode == PresentationMode::Gui
                    && s.structured_handle
                        .as_ref()
                        .is_some_and(|h| Arc::ptr_eq(h, &handle))
            })
        };
        if !still_current {
            return Err("Session actions are unavailable for this thread.".to_owned());
        }
        if !result.is_object() {
            return Err("Session action result must be a JSON object.".to_owned());
        }
        Ok(result)
    }

    fn connect_thread_voice(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let connection_id = req_str(payload, "connectionId")?;
        let offer_sdp = req_str(payload, "offerSdp")?;
        if offer_sdp.len() > MAX_OFFER_SDP_BYTES {
            return Err("offerSdp exceeds maximum size.".to_owned());
        }
        let config = payload
            .get("config")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or_else(|| "config must be an object".to_owned())?;

        let (generation, handle) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            if session.status != ThreadStatus::Idle
                || session.presentation_mode != PresentationMode::Gui
            {
                return Err("Live voice is unavailable for this thread.".to_owned());
            }
            let handle = session
                .structured_handle
                .clone()
                .ok_or_else(|| "Live voice is unavailable for this thread.".to_owned())?;
            session.config = config.clone();
            (session.generation, handle)
        };

        let reply = handle.invoke_session_action(
            "connect_voice",
            &json!({
                "connectionId": connection_id,
                "offerSdp": offer_sdp,
                "config": config,
            }),
        )?;

        let answer_sdp = reply
            .get("answerSdp")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Voice connection did not return answerSdp.".to_owned())?
            .to_owned();

        {
            let mut guard = lock_unpoisoned(&self.inner.state);
            if let Some(session) = guard.sessions.get_mut(thread_id)
                && session.generation == generation
            {
                session.voice_connections.insert(connection_id.to_owned());
            }
        }
        Ok(json!({ "answerSdp": answer_sdp }))
    }

    fn disconnect_thread_voice(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let connection_id = req_str(payload, "connectionId")?;
        let (was_connected, handle) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let Some(session) = guard.sessions.get_mut(thread_id) else {
                return Ok(());
            };
            let removed = session.voice_connections.remove(connection_id);
            (removed, session.structured_handle.clone())
        };
        if let Some(h) = handle {
            let _ = h.invoke_session_action(
                "disconnect_voice",
                &json!({ "connectionId": connection_id }),
            );
        }
        if was_connected {
            self.inner.events.publish(json!({
                "type": "thread-voice",
                "threadId": thread_id,
                "event": {
                    "connectionId": connection_id,
                    "type": "closed",
                },
            }));
        }
        Ok(())
    }

    fn rollback_thread_conversation(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let num_turns = payload
            .get("numTurns")
            .and_then(Value::as_u64)
            .ok_or_else(|| "numTurns must be a non-negative integer".to_owned())?;
        if num_turns == 0 {
            return Ok(());
        }
        let handle = self.require_idle_structured_handle(thread_id)?;
        handle.rollback(num_turns)
    }

    fn create_revert_anchor(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let num_turns = payload
            .get("numTurns")
            .and_then(Value::as_u64)
            .filter(|n| *n >= 1)
            .ok_or_else(|| "numTurns must be >= 1".to_owned())?;
        let handle = self.require_idle_structured_handle(thread_id)?;
        let raw = handle
            .create_revert_anchor(num_turns)?
            .ok_or_else(|| "Provider does not support revert anchors.".to_owned())?;
        let anchor = normalize_revert_anchor(raw);
        Ok(json!({ "anchor": anchor }))
    }

    fn restore_to_revert_anchor(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let anchor = payload
            .get("anchor")
            .filter(|v| v.is_object())
            .ok_or_else(|| "anchor must be an object".to_owned())?;
        let handle = self.require_idle_structured_handle(thread_id)?;
        handle.restore_revert_anchor(anchor)
    }

    fn require_idle_structured_handle(
        &self,
        thread_id: &str,
    ) -> Result<Arc<dyn ProviderSessionHandle>, String> {
        let guard = lock_unpoisoned(&self.inner.state);
        let session = guard
            .sessions
            .get(thread_id)
            .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
        if session.status == ThreadStatus::Working {
            return Err("Cannot roll back a thread while the agent is working.".to_owned());
        }
        session
            .structured_handle
            .clone()
            .ok_or_else(|| format!("Thread {thread_id} does not support structured rollback."))
    }

    // -----------------------------------------------------------------------
    // Server Requests & Controlled Execution
    // -----------------------------------------------------------------------

    fn resolve_thread_server_request(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        self.resolve_owned_server_request(payload)
    }

    fn resolve_owned_server_request(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let request_id = extract_request_id(payload.get("requestId"))?;
        let _method = req_str(payload, "method")?;
        let response = payload.get("response").cloned().unwrap_or(Value::Null);

        let handle = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            if let Some(pending) = session.pending_requests.get_mut(&request_id) {
                if pending.responding {
                    return Err("A reply is already being submitted for this request.".to_owned());
                }
                pending.responding = true;
            }
            session.structured_handle.clone().ok_or_else(|| {
                format!("Thread {thread_id} does not support server request resolution.")
            })?
        };

        let result = handle.respond_server_request(&request_id, response.clone());
        let mut guard = lock_unpoisoned(&self.inner.state);
        if let Some(session) = guard.sessions.get_mut(thread_id) {
            if result.is_ok() {
                session.pending_requests.remove(&request_id);
            } else if let Some(pending) = session.pending_requests.get_mut(&request_id) {
                pending.responding = false;
            }
        }
        result
    }

    fn app_thread_requests(&self, payload: &Value) -> Result<Value, String> {
        let version = payload.get("version").and_then(Value::as_u64);
        if version != Some(APP_THREAD_REQUESTS_VERSION) {
            return Err("Unsupported appThreadRequests version.".to_owned());
        }
        let input = payload
            .get("input")
            .filter(|v| v.is_object())
            .ok_or_else(|| "input must be an object".to_owned())?;
        let action = req_str(input, "action")?;
        let thread_id = req_str(input, "threadId")?;
        self.assert_unowned(thread_id)?;

        if action == "list" {
            let guard = lock_unpoisoned(&self.inner.state);
            let requests: Vec<Value> = guard
                .sessions
                .get(thread_id)
                .map(|session| {
                    session
                        .pending_requests
                        .values()
                        .filter(|req| !req.responding)
                        .map(|req| {
                            json!({
                                "requestId": req.request_id,
                                "requestToken": req.request_token,
                                "requestType": req.request_type,
                                "payload": req.payload,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            return Ok(json!({
                "action": "list",
                "requests": requests,
            }));
        }

        if action == "reply" {
            let request_id = req_str(input, "requestId")?;
            let request_token = req_str(input, "requestToken")?;
            let reply = input
                .get("reply")
                .filter(|v| v.is_object())
                .ok_or_else(|| "reply must be an object".to_owned())?;

            let (handle, provider_response) = {
                let mut guard = lock_unpoisoned(&self.inner.state);
                let session = guard.sessions.get_mut(thread_id).ok_or_else(|| {
                    "This live request is no longer pending. Read the pending requests again."
                        .to_owned()
                })?;
                let pending = session
                    .pending_requests
                    .get_mut(request_id)
                    .ok_or_else(|| {
                        "This live request is no longer pending. Read the pending requests again."
                            .to_owned()
                    })?;
                if pending.responding || pending.request_token != request_token {
                    return Err(
                        "This live request is no longer pending. Read the pending requests again."
                            .to_owned(),
                    );
                }
                let built = build_app_thread_reply(&pending.payload, reply)?;
                let handle = session.structured_handle.clone().ok_or_else(|| {
                    "This live request is no longer pending. Read the pending requests again."
                        .to_owned()
                })?;
                pending.responding = true;
                (handle, built)
            };

            let res = handle.respond_server_request(request_id, provider_response.clone());
            {
                let mut guard = lock_unpoisoned(&self.inner.state);
                if let Some(session) = guard.sessions.get_mut(thread_id) {
                    if res.is_ok() {
                        session.pending_requests.remove(request_id);
                    } else if let Some(pending) = session.pending_requests.get_mut(request_id) {
                        pending.responding = false;
                    }
                }
            }
            res?;
            return Ok(json!({
                "action": "reply",
                "submitted": true,
            }));
        }

        Err(format!("Unsupported appThreadRequests action: {action}"))
    }

    fn control_thread_execution(&self, payload: &Value) -> Result<Value, String> {
        let version = payload.get("version").and_then(Value::as_u64);
        if version != Some(THREAD_EXECUTION_CONTROL_VERSION) {
            return Err("Unsupported controlThreadExecution version.".to_owned());
        }
        let action = req_str(payload, "action")?;
        match action {
            "prepare" => {
                let thread_id = req_str(payload, "threadId")?;
                self.prepare_controlled_execution(thread_id, &Uuid::new_v4().to_string())
            }
            "start" => {
                let operation_id = req_str(payload, "operationId")?;
                let launch = payload
                    .get("launch")
                    .filter(|v| v.is_object())
                    .ok_or_else(|| "launch must be an object".to_owned())?;
                let launch_thread_id = req_str(launch, "threadId")?;
                {
                    let mut guard = lock_unpoisoned(&self.inner.state);
                    let exec = guard
                        .controlled_executions
                        .get_mut(operation_id)
                        .ok_or_else(|| {
                            "Thread execution is unknown or cancelled. Inspect the retained session before preparing another execution; this request did not launch a provider.".to_owned()
                        })?;
                    if exec.cancelled {
                        return Err("Thread execution is unknown or cancelled. Inspect the retained session before preparing another execution; this request did not launch a provider.".to_owned());
                    }
                    if exec.thread_id != launch_thread_id {
                        return Err(
                            "Thread execution does not match the selected thread.".to_owned()
                        );
                    }
                    if exec.started {
                        return Err(
                            "Thread execution was already submitted; the launch was not repeated."
                                .to_owned(),
                        );
                    }
                    exec.started = true;
                    exec.dispatched = true;
                }
                if let Err(err) = self.start_thread(launch, true) {
                    let _ = self.cancel_controlled_execution(operation_id);
                    return Err(err);
                }
                Ok(json!({
                    "version": THREAD_EXECUTION_CONTROL_VERSION,
                    "operationId": operation_id,
                    "threadId": launch_thread_id,
                    "state": "started",
                }))
            }
            "cancel" => {
                let operation_id = req_str(payload, "operationId")?;
                self.cancel_controlled_execution(operation_id)
            }
            _ => Err(format!(
                "Unsupported controlThreadExecution action: {action}"
            )),
        }
    }

    fn reserve_thread_execution(&self, payload: &Value) -> Result<Value, String> {
        let version = payload.get("version").and_then(Value::as_u64);
        if version != Some(THREAD_EXECUTION_RESERVATION_VERSION) {
            return Err("Unsupported reserveThreadExecution version.".to_owned());
        }
        let action = req_str(payload, "action")?;
        let operation_id = req_str(payload, "operationId")?;
        let thread_id = req_str(payload, "threadId")?;

        {
            let guard = lock_unpoisoned(&self.inner.state);
            if let Some(existing) = guard.controlled_executions.get(operation_id)
                && existing.thread_id != thread_id
            {
                return Err(
                    "Thread reservation does not match the selected thread. No other thread was changed.".to_owned(),
                );
            }
            if let Some(existing) = guard.reservations.get(operation_id)
                && existing.thread_id != thread_id
            {
                return Err(
                    "Thread reservation does not match the selected thread. No other thread was changed.".to_owned(),
                );
            }
        }

        match action {
            "prepare" => {
                {
                    let guard = lock_unpoisoned(&self.inner.state);
                    if guard.controlled_executions.contains_key(operation_id)
                        || guard.reservations.contains_key(operation_id)
                    {
                        return Err(
                            "Thread reservation was already used or cancelled. Prepare a new run."
                                .to_owned(),
                        );
                    }
                }
                let prepared = self.prepare_controlled_execution(thread_id, operation_id)?;
                lock_unpoisoned(&self.inner.state).reservations.insert(
                    operation_id.to_owned(),
                    ExecutionReservation {
                        thread_id: thread_id.to_owned(),
                        confirmed: false,
                    },
                );
                Ok(json!({
                    "version": THREAD_EXECUTION_RESERVATION_VERSION,
                    "operationId": prepared["operationId"],
                    "threadId": prepared["threadId"],
                    "state": "prepared",
                }))
            }
            "cancel" => {
                let has_controlled = lock_unpoisoned(&self.inner.state)
                    .controlled_executions
                    .contains_key(operation_id);
                if has_controlled {
                    let cancelled = self.cancel_controlled_execution(operation_id)?;
                    let is_confirmed = cancelled["confirmed"].as_bool().unwrap_or(true);
                    if let Some(res) = lock_unpoisoned(&self.inner.state)
                        .reservations
                        .get_mut(operation_id)
                    {
                        res.confirmed = is_confirmed;
                    }
                    return Ok(json!({
                        "version": THREAD_EXECUTION_RESERVATION_VERSION,
                        "operationId": cancelled["operationId"],
                        "threadId": cancelled["threadId"],
                        "state": "cancelled",
                        "confirmed": cancelled["confirmed"],
                    }));
                }
                let prior_confirmed = {
                    let mut guard = lock_unpoisoned(&self.inner.state);
                    let entry = guard
                        .reservations
                        .entry(operation_id.to_owned())
                        .or_insert_with(|| ExecutionReservation {
                            thread_id: thread_id.to_owned(),
                            confirmed: true,
                        });
                    entry.confirmed
                };
                Ok(json!({
                    "version": THREAD_EXECUTION_RESERVATION_VERSION,
                    "operationId": operation_id,
                    "threadId": thread_id,
                    "state": "cancelled",
                    "confirmed": prior_confirmed,
                }))
            }
            _ => Err(format!(
                "Unsupported reserveThreadExecution action: {action}"
            )),
        }
    }

    fn controlled_thread_request(&self, payload: &Value) -> Result<Value, String> {
        let version = payload.get("version").and_then(Value::as_u64);
        if version != Some(CONTROLLED_THREAD_REQUEST_VERSION) {
            return Err("Unsupported controlledThreadRequest version.".to_owned());
        }
        let operation_id = req_str(payload, "operationId")?;
        let thread_id = req_str(payload, "threadId")?;
        let action = req_str(payload, "action")?;

        let (dispatched, cancelled, owner_matches) = {
            let guard = lock_unpoisoned(&self.inner.state);
            let Some(exec) = guard.controlled_executions.get(operation_id) else {
                return Err(
                    "Controlled request custody is unavailable. No other session was changed."
                        .to_owned(),
                );
            };
            (exec.dispatched, exec.cancelled, exec.thread_id == thread_id)
        };
        if cancelled || !owner_matches {
            return Err(
                "Controlled request custody is unavailable. No other session was changed."
                    .to_owned(),
            );
        }

        match action {
            "qualify" => Ok(json!({
                "version": CONTROLLED_THREAD_REQUEST_VERSION,
                "operationId": operation_id,
                "threadId": thread_id,
                "state": "qualified",
            })),
            "read" => {
                let request_id = extract_request_id(payload.get("requestId"))?;
                let guard = lock_unpoisoned(&self.inner.state);
                let req_view = if dispatched {
                    guard
                        .sessions
                        .get(thread_id)
                        .and_then(|s| s.pending_requests.get(&request_id))
                        .filter(|r| !r.responding)
                        .map(|r| {
                            json!({
                                "requestToken": r.request_token,
                                "requestType": r.request_type,
                                "payload": r.payload,
                            })
                        })
                } else {
                    None
                };
                Ok(json!({
                    "version": CONTROLLED_THREAD_REQUEST_VERSION,
                    "operationId": operation_id,
                    "threadId": thread_id,
                    "state": "read",
                    "request": req_view,
                }))
            }
            "respond" => {
                if !dispatched {
                    return Err(
                        "This request is no longer pending. No answer was replayed.".to_owned()
                    );
                }
                let request_id = extract_request_id(payload.get("requestId"))?;
                let request_token = req_str(payload, "requestToken")?;
                {
                    let guard = lock_unpoisoned(&self.inner.state);
                    let valid = guard
                        .sessions
                        .get(thread_id)
                        .and_then(|s| s.pending_requests.get(&request_id))
                        .is_some_and(|r| !r.responding && r.request_token == request_token);
                    if !valid {
                        return Err(
                            "This request is no longer pending. No answer was replayed.".to_owned()
                        );
                    }
                }
                let response = payload.get("response").cloned().unwrap_or(Value::Null);
                let mut resolve_payload = Map::new();
                resolve_payload.insert("threadId".to_owned(), json!(thread_id));
                resolve_payload.insert("requestId".to_owned(), json!(request_id));
                resolve_payload.insert("method".to_owned(), json!("controlled"));
                resolve_payload.insert("response".to_owned(), response);
                self.resolve_owned_server_request(&Value::Object(resolve_payload))?;
                Ok(json!({
                    "version": CONTROLLED_THREAD_REQUEST_VERSION,
                    "operationId": operation_id,
                    "threadId": thread_id,
                    "state": "responded",
                }))
            }
            _ => Err(format!(
                "Unsupported controlledThreadRequest action: {action}"
            )),
        }
    }

    fn prepare_controlled_execution(
        &self,
        thread_id: &str,
        operation_id: &str,
    ) -> Result<Value, String> {
        self.assert_unowned(thread_id)?;
        let mut guard = lock_unpoisoned(&self.inner.state);
        if guard.sessions.contains_key(thread_id) {
            return Err(format!("Thread {thread_id} already has a live session."));
        }
        if guard.controlled_executions.len() >= MAX_CONTROLLED_EXECUTIONS {
            return Err(
                "Too many reserved thread executions. Cancel unused executions before preparing another."
                    .to_owned(),
            );
        }
        guard.controlled_executions.insert(
            operation_id.to_owned(),
            ControlledExecution {
                thread_id: thread_id.to_owned(),
                dispatched: false,
                started: false,
                cancelled: false,
                confirmed: false,
            },
        );
        guard
            .controlled_owners
            .insert(thread_id.to_owned(), operation_id.to_owned());
        Ok(json!({
            "version": THREAD_EXECUTION_CONTROL_VERSION,
            "operationId": operation_id,
            "threadId": thread_id,
            "state": "prepared",
        }))
    }

    fn cancel_controlled_execution(&self, operation_id: &str) -> Result<Value, String> {
        let (thread_id, dispatched, already_cancelled, prior_confirmed) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let Some(exec) = guard.controlled_executions.get_mut(operation_id) else {
                return Err(format!("Unknown execution operation: {operation_id}"));
            };
            if exec.cancelled {
                (exec.thread_id.clone(), false, true, exec.confirmed)
            } else {
                exec.cancelled = true;
                (exec.thread_id.clone(), exec.dispatched, false, false)
            }
        };
        if already_cancelled {
            return Ok(json!({
                "version": THREAD_EXECUTION_CONTROL_VERSION,
                "operationId": operation_id,
                "threadId": thread_id,
                "state": "cancelled",
                "confirmed": prior_confirmed,
            }));
        }
        let confirmed = if dispatched {
            self.retire_thread_runtime(&thread_id)?
        } else {
            true
        };
        if confirmed {
            let mut guard = lock_unpoisoned(&self.inner.state);
            if let Some(exec) = guard.controlled_executions.get_mut(operation_id) {
                exec.confirmed = true;
            }
            if guard.controlled_owners.get(&thread_id).map(String::as_str) == Some(operation_id) {
                guard.controlled_owners.remove(&thread_id);
            }
        }
        Ok(json!({
            "version": THREAD_EXECUTION_CONTROL_VERSION,
            "operationId": operation_id,
            "threadId": thread_id,
            "state": "cancelled",
            "confirmed": confirmed,
        }))
    }

    fn assert_unowned(&self, thread_id: &str) -> Result<(), String> {
        let guard = lock_unpoisoned(&self.inner.state);
        if guard.controlled_owners.contains_key(thread_id) {
            return Err("Thread is owned by an active controlled execution.".to_owned());
        }
        Ok(())
    }

    // -----------------------------------------------------------------------
    // MCP Reload & Session Identity
    // -----------------------------------------------------------------------

    fn reload_agent_mcp_servers(&self, payload: &Value) -> Result<(), String> {
        let agent_kind = req_str(payload, "agentKind")?;
        let settings = crate::settings_authority::read_compat_shared_object(
            self.inner.settings.as_deref(),
            Some(&self.inner.db),
        )
        .map(|(obj, _)| obj)
        .unwrap_or(Value::Null);
        let global_servers = settings
            .get("mcpServers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        struct ReloadTarget {
            handle: Arc<dyn ProviderSessionHandle>,
            overrides: HashMap<String, bool>,
        }
        let targets: Vec<ReloadTarget> = {
            let guard = lock_unpoisoned(&self.inner.state);
            guard
                .sessions
                .values()
                .filter(|s| s.agent_kind == agent_kind || s.provider_id == agent_kind)
                .filter_map(|s| {
                    s.structured_handle.as_ref().map(|h| ReloadTarget {
                        handle: Arc::clone(h),
                        overrides: s.mcp_server_overrides.clone(),
                    })
                })
                .collect()
        };

        for ReloadTarget { handle, overrides } in targets {
            let servers: Vec<Value> = global_servers
                .iter()
                .filter(|server| {
                    let id = server.get("id").and_then(Value::as_str).unwrap_or("");
                    overrides.get(id).copied().unwrap_or_else(|| {
                        server
                            .get("enabled")
                            .and_then(Value::as_bool)
                            .unwrap_or(true)
                    })
                })
                .cloned()
                .collect();
            let _ = handle.reload_mcp(&servers);
        }
        Ok(())
    }

    fn resolve_mcp_session_identity(&self, payload: &Value) -> Result<Value, String> {
        let metadata = payload
            .get("metadata")
            .and_then(Value::as_object)
            .ok_or_else(|| "metadata must be an object".to_owned())?;
        let server_id = payload.get("serverId").and_then(Value::as_str);

        let guard = lock_unpoisoned(&self.inner.state);
        let mut matched_thread_id: Option<String> = None;

        if let Some(tid) = metadata
            .get("threadId")
            .or_else(|| metadata.get("thread_id"))
            .and_then(Value::as_str)
            && guard.sessions.contains_key(tid)
        {
            matched_thread_id = Some(tid.to_owned());
        }

        if matched_thread_id.is_none() {
            let candidate_session_ids: Vec<&str> = [
                metadata.get("providerSessionId"),
                metadata.get("sessionId"),
                metadata.get("session_id"),
                metadata.get("conversationId"),
                metadata.get("conversation_id"),
            ]
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|s| !s.is_empty())
            .collect();

            for cand in candidate_session_ids {
                if let Some(tid) = guard.sessions_by_provider_session_id.get(cand) {
                    if matched_thread_id.as_deref().is_some_and(|prev| prev != tid) {
                        return Ok(Value::Null);
                    }
                    matched_thread_id = Some(tid.clone());
                    continue;
                }
                for session in guard.sessions.values() {
                    if session.provider_session_id() == Some(cand) || session.session_id == cand {
                        if matched_thread_id
                            .as_deref()
                            .is_some_and(|prev| prev != session.thread_id)
                        {
                            return Ok(Value::Null);
                        }
                        matched_thread_id = Some(session.thread_id.clone());
                    }
                }
            }
        }

        let Some(tid) = matched_thread_id else {
            return Ok(Value::Null);
        };
        let Some(session) = guard.sessions.get(&tid) else {
            return Ok(Value::Null);
        };

        let mut disabled_tools: Option<Vec<String>> = None;
        if let Some(sid) = server_id {
            if session
                .disabled_built_in_mcp_servers
                .iter()
                .any(|d| d == sid)
            {
                return Ok(Value::Null);
            }
            let enabled_flag = match sid {
                "browser" => {
                    session.config.get("browserMcp").and_then(Value::as_bool) == Some(true)
                }
                "chrome" => session.config.get("chromeMcp").and_then(Value::as_bool) == Some(true),
                "computer-use" => {
                    session.config.get("computerUse").and_then(Value::as_bool) == Some(true)
                }
                "app-controls" => true,
                _ => true,
            };
            if !enabled_flag {
                return Ok(Value::Null);
            }
            disabled_tools = session.disabled_built_in_mcp_tools.get(sid).cloned();
        }

        let mut out = Map::new();
        out.insert("threadId".to_owned(), json!(session.thread_id));
        if let Some(title) = &session.mcp_title {
            out.insert("title".to_owned(), json!(title));
        }
        if let Some(tools) = disabled_tools
            && !tools.is_empty()
        {
            out.insert("disabledTools".to_owned(), json!(tools));
        }
        Ok(Value::Object(out))
    }

    // -----------------------------------------------------------------------
    // Close & Subagent Subscriptions
    // -----------------------------------------------------------------------

    fn close_thread(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let _ = self.retire_thread_runtime(thread_id)?;
        Ok(())
    }

    fn close_thread_confirmed(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        let confirmed = self.retire_thread_runtime(thread_id)?;
        Ok(json!({ "confirmed": confirmed }))
    }

    fn retire_thread_runtime(&self, thread_id: &str) -> Result<bool, String> {
        self.inner.events.publish(json!({
            "type": "cross-host-thread-grants-retired",
            "threadId": thread_id,
        }));

        let removed = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            guard.follow_up_queues.remove(thread_id);
            guard.subagents.clear_thread(thread_id);
            let Some(mut session) = guard.sessions.remove(thread_id) else {
                return Ok(true);
            };
            if let Some(sid) = session.provider_session_id().map(str::to_owned) {
                guard.index_session_ref(thread_id, Some(&sid), None);
            }
            session.status = ThreadStatus::Inactive;
            session.attention = ThreadAttention::None;
            session.active_turn_id = None;
            session.last_completed_event_turn_id = None;
            session.pending_steer = None;
            let state_event = session.thread_state_event(true);
            let structured = session.structured_handle.take();
            let pty = session.terminal.take().and_then(|mut t| {
                t.exited = true;
                t.handle.take()
            });
            Some((session.generation, state_event, structured, pty))
        };

        let Some((generation, state_event, structured, pty)) = removed else {
            return Ok(true);
        };

        let _ = self.inner.sessions_registry.remove(thread_id, generation);
        self.inner.publish_thread_state(&state_event);

        let mut confirmed = true;
        if let Some(handle) = structured
            && handle.close().is_err()
        {
            confirmed = false;
        }
        if let Some(handle) = pty {
            match handle.close() {
                Ok(c) => {
                    if !c {
                        confirmed = false;
                    }
                }
                Err(_) => confirmed = false,
            }
            let _ = self.inner.scrollback.handle_event(
                crate::scrollback::ScrollbackEvent::ThreadExited {
                    thread_id: thread_id.to_owned(),
                },
            );
        }

        let _ = &self.inner.base_dir;
        Ok(confirmed)
    }

    fn subagent_subscribe(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        let parent_item_id = req_str(payload, "parentItemId")?;
        let viewer_id = payload
            .get("viewerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());

        let (buffered, lease_ms) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            guard
                .subagents
                .subscribe(thread_id, parent_item_id, viewer_id, now_ms())?
        };
        if !buffered.is_empty() {
            self.inner.emit_runtime_events_batch(thread_id, buffered);
        }
        let mut out = Map::new();
        out.insert("history".to_owned(), json!([]));
        if let Some(lease) = lease_ms {
            out.insert("leaseMs".to_owned(), json!(lease));
        }
        Ok(Value::Object(out))
    }

    fn subagent_unsubscribe(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let parent_item_id = req_str(payload, "parentItemId")?;
        let viewer_id = payload
            .get("viewerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());

        let mut guard = lock_unpoisoned(&self.inner.state);
        guard
            .subagents
            .unsubscribe(thread_id, parent_item_id, viewer_id);
        Ok(())
    }
}

impl Drop for ThreadSessionService {
    fn drop(&mut self) {
        self.clean_shutdown();
    }
}

// ---------------------------------------------------------------------------
// ThreadSessionInner shared event/drain helpers & ProviderEventSink
// ---------------------------------------------------------------------------

impl ThreadSessionInner {
    fn collect_mcp_env(&self) -> BTreeMap<String, String> {
        let mut env = lock_unpoisoned(&self.extra_env).clone();
        if let Some(cu) = lock_unpoisoned(&self.computer_use).clone()
            && let Some(info) = cu.mcp_info()
        {
            env.insert("PORACODE_COMPUTER_USE_MCP_URL".to_owned(), info.url);
            env.insert("PORACODE_COMPUTER_USE_MCP_TOKEN".to_owned(), info.token);
        }
        env
    }

    fn publish_thread_state(&self, event: &Value) {
        if let Some(cu) = lock_unpoisoned(&self.computer_use).clone()
            && let Some(thread_id) = event
                .get("threadId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        {
            let status = event.get("status").and_then(Value::as_str).unwrap_or("");
            let active = matches!(status, "working" | "launching");
            if !active {
                cu.stop_vision(thread_id);
            }
            cu.set_thread_turn_active(thread_id, active);
        }
        let _ = self.db.persist_thread_state_event(event);
        self.events.publish(event.clone());
    }

    fn emit_runtime_event(&self, thread_id: &str, event: Value) {
        if let Err(err) = self.event_buffer.append(thread_id, event.clone()) {
            if matches!(
                err,
                poracode_supervisor::EventBufferError::Backpressure { .. }
            ) {
                if let Some(batch) = self.event_buffer.drain_thread(thread_id) {
                    let drained: Vec<Value> = batch
                        .into_events()
                        .into_iter()
                        .map(|q| q.event().clone())
                        .collect();
                    self.publish_runtime_events(thread_id, drained);
                }
                let _ = self.event_buffer.append(thread_id, event);
            } else {
                self.publish_runtime_events(thread_id, vec![event]);
                return;
            }
        }
        if let Some(batch) = self.event_buffer.drain_thread(thread_id) {
            let drained: Vec<Value> = batch
                .into_events()
                .into_iter()
                .map(|q| q.event().clone())
                .collect();
            self.publish_runtime_events(thread_id, drained);
        }
    }

    fn emit_runtime_events_batch(&self, thread_id: &str, events: Vec<Value>) {
        if events.is_empty() {
            return;
        }
        let mut fallback = Vec::new();
        for ev in events {
            match self.event_buffer.append(thread_id, ev.clone()) {
                Ok(_) => {}
                Err(poracode_supervisor::EventBufferError::Backpressure { .. }) => {
                    if let Some(batch) = self.event_buffer.drain_thread(thread_id) {
                        let drained: Vec<Value> = batch
                            .into_events()
                            .into_iter()
                            .map(|q| q.event().clone())
                            .collect();
                        self.publish_runtime_events(thread_id, drained);
                    }
                    let _ = self.event_buffer.append(thread_id, ev);
                }
                Err(_) => fallback.push(ev),
            }
        }
        if let Some(batch) = self.event_buffer.drain_thread(thread_id) {
            let drained: Vec<Value> = batch
                .into_events()
                .into_iter()
                .map(|q| q.event().clone())
                .collect();
            self.publish_runtime_events(thread_id, drained);
        }
        if !fallback.is_empty() {
            self.publish_runtime_events(thread_id, fallback);
        }
    }

    fn publish_runtime_events(&self, thread_id: &str, events: Vec<Value>) {
        if events.is_empty() {
            return;
        }
        match self
            .db
            .apply_thread_runtime_events(thread_id, &events, &self.events)
        {
            Ok(Some(_)) => {}
            _ => {
                self.events.publish(json!({
                    "type": "thread-runtime-events",
                    "kind": "thread-runtime-events",
                    "threadId": thread_id,
                    "events": events,
                }));
            }
        }
    }

    fn maybe_drain_pending_steer(&self, thread_id: &str) {
        let candidate = {
            let mut guard = lock_unpoisoned(&self.state);
            let Some(session) = guard.sessions.get_mut(thread_id) else {
                return;
            };
            if session.presentation_mode != PresentationMode::Gui
                || !is_steer_drainable_status(session.status)
            {
                return;
            }
            let Some(slot) = session.pending_steer.take() else {
                return;
            };
            let Some(handle) = session.structured_handle.clone() else {
                session.pending_steer = Some(slot);
                return;
            };
            let turn_id = Uuid::new_v4().to_string();
            let generation = session.generation;
            session.config = slot.config.clone();
            session.active_turn_id = Some(turn_id.clone());
            session.status = ThreadStatus::Working;
            session.attention = ThreadAttention::Working;
            session.error_message = None;
            let _ = self.sessions_registry.update_state(
                thread_id,
                generation,
                ThreadStatus::Working,
                ThreadAttention::Working,
                now_ms(),
            );
            let state_event = session.thread_state_event(false);
            (slot, handle, turn_id, generation, state_event)
        };

        let (slot, handle, turn_id, generation, state_event) = candidate;
        self.events.publish(json!({
            "type": "thread-pending-steer",
            "threadId": thread_id,
            "pending": Value::Null,
        }));

        let content_blocks = build_user_message_blocks(&slot.prompt, slot.segments.as_ref());
        let mut msg_payload = Map::new();
        msg_payload.insert("content".to_owned(), Value::Array(content_blocks));
        if let Some(model) = slot.config.get("model").and_then(Value::as_str)
            && !model.is_empty()
        {
            msg_payload.insert("model".to_owned(), json!(model));
        }
        let msg_payload_val = Value::Object(msg_payload);
        self.emit_runtime_event(
            thread_id,
            json!({
                "type": "item.started",
                "threadId": thread_id,
                "itemId": slot.user_message_item_id,
                "itemType": "user_message",
                "payload": msg_payload_val,
            }),
        );
        self.emit_runtime_event(
            thread_id,
            json!({
                "type": "item.completed",
                "threadId": thread_id,
                "itemId": slot.user_message_item_id,
                "payload": msg_payload_val,
            }),
        );
        self.publish_thread_state(&state_event);

        if let Err(err) = handle.start_turn(&turn_id, &slot.prompt, Some(&slot.config)) {
            self.mark_turn_dispatch_failed(thread_id, generation, &turn_id, &err);
        }
    }

    fn maybe_drain_follow_up_queue(&self, thread_id: &str) {
        let candidate = {
            let mut guard = lock_unpoisoned(&self.state);
            let can_drain = guard.sessions.get(thread_id).is_some_and(|s| {
                s.presentation_mode == PresentationMode::Gui
                    && matches!(s.status, ThreadStatus::Idle | ThreadStatus::Finished)
                    && s.pending_steer.is_none()
                    && s.active_turn_id.is_none()
                    && s.structured_handle.is_some()
            });
            if !can_drain {
                return;
            }
            let queue_item_and_event = {
                let Some(queue) = guard.follow_up_queues.get_mut(thread_id) else {
                    return;
                };
                if queue.paused {
                    return;
                }
                let Some(item) = queue.items.pop_front() else {
                    return;
                };
                let wire = queue.to_wire();
                if queue.items.is_empty() {
                    guard.follow_up_queues.remove(thread_id);
                }
                (
                    item,
                    json!({
                        "type": "thread-follow-up-queue",
                        "threadId": thread_id,
                        "queue": wire,
                    }),
                )
            };

            let (item, queue_event) = queue_item_and_event;
            let Some(session) = guard.sessions.get_mut(thread_id) else {
                return;
            };
            let Some(handle) = session.structured_handle.clone() else {
                return;
            };
            let turn_id = Uuid::new_v4().to_string();
            let generation = session.generation;
            session.config = item.config.clone();
            session.active_turn_id = Some(turn_id.clone());
            session.status = ThreadStatus::Working;
            session.attention = ThreadAttention::Working;
            session.error_message = None;
            let _ = self.sessions_registry.update_state(
                thread_id,
                generation,
                ThreadStatus::Working,
                ThreadAttention::Working,
                now_ms(),
            );
            let state_event = session.thread_state_event(false);
            (item, queue_event, handle, turn_id, generation, state_event)
        };

        let (item, queue_event, handle, turn_id, generation, state_event) = candidate;
        self.events.publish(queue_event);

        let formatted = format_prompt_from_segments(item.segments.as_ref(), &item.prompt);
        let content_blocks = build_user_message_blocks(&formatted, item.segments.as_ref());
        let mut msg_payload = Map::new();
        msg_payload.insert("content".to_owned(), Value::Array(content_blocks));
        if let Some(model) = item.config.get("model").and_then(Value::as_str)
            && !model.is_empty()
        {
            msg_payload.insert("model".to_owned(), json!(model));
        }
        let msg_payload_val = Value::Object(msg_payload);
        self.emit_runtime_event(
            thread_id,
            json!({
                "type": "item.started",
                "threadId": thread_id,
                "itemId": item.user_message_item_id,
                "itemType": "user_message",
                "payload": msg_payload_val,
            }),
        );
        self.emit_runtime_event(
            thread_id,
            json!({
                "type": "item.completed",
                "threadId": thread_id,
                "itemId": item.user_message_item_id,
                "payload": msg_payload_val,
            }),
        );
        self.publish_thread_state(&state_event);

        if let Err(err) = handle.start_turn(&turn_id, &formatted, Some(&item.config)) {
            self.mark_turn_dispatch_failed(thread_id, generation, &turn_id, &err);
        }
    }

    fn mark_turn_dispatch_failed(
        &self,
        thread_id: &str,
        generation: ExecutionGeneration,
        turn_id: &str,
        err: &str,
    ) {
        let state_event = {
            let mut guard = lock_unpoisoned(&self.state);
            if let Some(session) = guard.sessions.get_mut(thread_id)
                && session.generation == generation
            {
                if session.active_turn_id.as_deref() == Some(turn_id) {
                    session.active_turn_id = None;
                }
                session.status = ThreadStatus::Error;
                session.attention = ThreadAttention::Error;
                session.error_message = Some(err.to_owned());
                let _ = self.sessions_registry.update_state(
                    thread_id,
                    generation,
                    ThreadStatus::Error,
                    ThreadAttention::Error,
                    now_ms(),
                );
                Some(session.thread_state_event(false))
            } else {
                None
            }
        };
        if let Some(ev) = state_event {
            self.publish_thread_state(&ev);
        }
    }
}

struct SessionProviderSink {
    inner: Weak<ThreadSessionInner>,
    thread_id: String,
    generation: ExecutionGeneration,
}

impl ProviderEventSink for SessionProviderSink {
    fn on_runtime_event(&self, mut event: Value) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        if let Some(obj) = event.as_object_mut() {
            obj.entry("threadId".to_owned())
                .or_insert_with(|| json!(self.thread_id));
        }

        let mut turn_completed_state_event: Option<Value> = None;
        let decision = {
            let mut guard = lock_unpoisoned(&inner.state);
            let Some(session) = guard.sessions.get_mut(&self.thread_id) else {
                return;
            };
            if session.generation != self.generation {
                return;
            }

            let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
            match event_type {
                "request.opened" => {
                    if let Ok(req_id) = extract_request_id(event.get("requestId")) {
                        let req_type = event
                            .get("requestType")
                            .and_then(Value::as_str)
                            .unwrap_or("tool_call_approval")
                            .to_owned();
                        let req_payload = event.get("payload").cloned().unwrap_or(Value::Null);
                        session.pending_requests.insert(
                            req_id.clone(),
                            PendingServerRequest {
                                request_id: req_id,
                                request_token: Uuid::new_v4().to_string(),
                                request_type: req_type,
                                payload: req_payload,
                                responding: false,
                            },
                        );
                    }
                }
                "request.resolved" => {
                    if let Ok(req_id) = extract_request_id(event.get("requestId")) {
                        session.pending_requests.remove(&req_id);
                    }
                }
                "turn.completed" => {
                    session.pending_requests.clear();
                    if let Some(tid) = event.get("turnId").and_then(Value::as_str) {
                        session.last_completed_event_turn_id = Some(tid.to_owned());
                    }
                    session.active_turn_id = None;
                    if session.status == ThreadStatus::Working {
                        session.status = ThreadStatus::Idle;
                        session.attention = ThreadAttention::None;
                        let _ = inner.sessions_registry.update_state(
                            &self.thread_id,
                            self.generation,
                            ThreadStatus::Idle,
                            ThreadAttention::None,
                            now_ms(),
                        );
                        turn_completed_state_event = Some(session.thread_state_event(false));
                    }
                }
                "background_tasks.changed" => {
                    if let Some(tasks) = event.get("tasks").and_then(Value::as_array) {
                        session.background_tasks = tasks.clone();
                    }
                }
                _ => {}
            }

            guard
                .subagents
                .route_event(&self.thread_id, &event, now_ms())
        };

        match decision {
            SubagentRouteDecision::Buffered => {}
            SubagentRouteDecision::EmitDirect => inner.emit_runtime_event(&self.thread_id, event),
            SubagentRouteDecision::FlushPrefixThenEmit(mut prefix) => {
                prefix.push(event);
                inner.emit_runtime_events_batch(&self.thread_id, prefix);
            }
        }
        if let Some(ev) = turn_completed_state_event {
            inner.publish_thread_state(&ev);
        }
    }

    fn on_session_ref(&self, session_ref: &str) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let state_event = {
            let mut guard = lock_unpoisoned(&inner.state);
            let (prev_sid, state_ev) = {
                let Some(session) = guard.sessions.get_mut(&self.thread_id) else {
                    return;
                };
                if session.generation != self.generation {
                    return;
                }
                let prev = session.provider_session_id().map(str::to_owned);
                session.session_ref = Some(json!({
                    "providerSessionId": session_ref,
                    "discoveredAt": now_iso(),
                }));
                session.can_resume_with_config = true;
                (prev, session.thread_state_event(false))
            };
            guard.index_session_ref(&self.thread_id, prev_sid.as_deref(), Some(session_ref));
            state_ev
        };
        inner.publish_thread_state(&state_event);
    }

    fn on_status_change(&self, status: ThreadStatus, attention: ThreadAttention) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let state_event = {
            let mut guard = lock_unpoisoned(&inner.state);
            let Some(session) = guard.sessions.get_mut(&self.thread_id) else {
                return;
            };
            if session.generation != self.generation {
                return;
            }
            if inner
                .sessions_registry
                .update_state(
                    &self.thread_id,
                    self.generation,
                    status,
                    attention,
                    now_ms(),
                )
                .is_err()
            {
                return;
            }
            session.status = status;
            session.attention = attention;
            if status != ThreadStatus::Error {
                session.error_message = None;
            }
            if matches!(status, ThreadStatus::Idle | ThreadStatus::Finished) {
                session.active_turn_id = None;
            }
            session.thread_state_event(false)
        };
        inner.publish_thread_state(&state_event);
        if is_steer_drainable_status(status) {
            inner.maybe_drain_pending_steer(&self.thread_id);
        }
        if matches!(status, ThreadStatus::Idle | ThreadStatus::Finished) {
            inner.maybe_drain_follow_up_queue(&self.thread_id);
        }
    }

    fn on_turn_completed(&self, turn_id: &str, stop_reason: Option<&str>) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let state_event = {
            let mut guard = lock_unpoisoned(&inner.state);
            let Some(session) = guard.sessions.get_mut(&self.thread_id) else {
                return;
            };
            if session.generation != self.generation {
                return;
            }
            if session.last_completed_event_turn_id.as_deref() == Some(turn_id) {
                session.last_completed_event_turn_id = None;
                None
            } else {
                if session.active_turn_id.as_deref() == Some(turn_id)
                    || session.active_turn_id.is_some()
                {
                    session.active_turn_id = None;
                }
                session.pending_requests.clear();
                if session.status == ThreadStatus::Working {
                    session.status = ThreadStatus::Idle;
                    session.attention = ThreadAttention::None;
                    let _ = inner.sessions_registry.update_state(
                        &self.thread_id,
                        self.generation,
                        ThreadStatus::Idle,
                        ThreadAttention::None,
                        now_ms(),
                    );
                    Some(session.thread_state_event(false))
                } else {
                    None
                }
            }
        };
        let _ = stop_reason;
        if let Some(ev) = state_event {
            inner.publish_thread_state(&ev);
        }
        inner.maybe_drain_pending_steer(&self.thread_id);
        inner.maybe_drain_follow_up_queue(&self.thread_id);
    }

    fn on_exit(&self, code: Option<i32>, message: Option<&str>) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let state_event = {
            let mut guard = lock_unpoisoned(&inner.state);
            let Some(existing) = guard.sessions.get(&self.thread_id) else {
                return;
            };
            if existing.generation != self.generation {
                return;
            }
            let Some(mut session) = guard.sessions.remove(&self.thread_id) else {
                return;
            };
            if let Some(sid) = session.provider_session_id().map(str::to_owned) {
                guard.index_session_ref(&self.thread_id, Some(&sid), None);
            }
            session.active_turn_id = None;
            session.structured_handle = None;
            let failed = code.is_some_and(|c| c != 0) || message.is_some();
            if failed {
                session.status = ThreadStatus::Error;
                session.attention = ThreadAttention::Error;
                session.error_message = message
                    .map(str::to_owned)
                    .or_else(|| code.map(|c| format!("Session exited with code {c}")));
            } else {
                session.status = ThreadStatus::Inactive;
                session.attention = ThreadAttention::None;
            }
            session.thread_state_event(true)
        };
        let _ = inner
            .sessions_registry
            .remove(&self.thread_id, self.generation);
        inner.publish_thread_state(&state_event);
        inner.events.publish(json!({
            "type": "thread-exited",
            "threadId": self.thread_id,
            "exitCode": code,
        }));
    }
}

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

fn req_str<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| format!("{key} is required"))
}

fn req_u16_dim(value: &Value, key: &str, min: u32, max: u32) -> Result<u16, String> {
    let n = value
        .get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("{key} must be an integer"))?;
    if n < u64::from(min) || n > u64::from(max) {
        return Err(format!("{key} must be between {min} and {max}"));
    }
    u16::try_from(n).map_err(|_| format!("{key} out of range"))
}

fn parse_initial_size(size: Option<&Value>) -> Result<(u16, u16), String> {
    let Some(obj) = size else {
        return Ok((DEFAULT_TERMINAL_COLS, DEFAULT_TERMINAL_ROWS));
    };
    let cols = if obj.get("cols").is_some() {
        req_u16_dim(obj, "cols", MIN_TERMINAL_COLS, MAX_TERMINAL_COLS)?
    } else {
        DEFAULT_TERMINAL_COLS
    };
    let rows = if obj.get("rows").is_some() {
        req_u16_dim(obj, "rows", 5, u32::from(MAX_TERMINAL_ROWS))?
    } else {
        DEFAULT_TERMINAL_ROWS
    };
    Ok((cols, rows))
}

fn resolve_project_cwd(payload: &Value) -> Result<String, String> {
    if let Some(wt) = payload
        .get("worktreePath")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return Ok(wt.to_owned());
    }
    let loc = payload
        .get("projectLocation")
        .and_then(Value::as_object)
        .ok_or_else(|| "projectLocation is required".to_owned())?;
    let kind = loc
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| "projectLocation.kind is required".to_owned())?;
    match kind {
        "posix" | "windows" => loc
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .ok_or_else(|| "projectLocation.path is required".to_owned()),
        "wsl" => loc
            .get("linuxPath")
            .or_else(|| loc.get("uncPath"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .ok_or_else(|| "projectLocation.linuxPath is required".to_owned()),
        other => Err(format!("Unsupported projectLocation.kind: {other}")),
    }
}

fn split_provider_instance_parts(agent_kind: &str) -> (&str, Option<&str>) {
    match agent_kind.split_once(':') {
        Some((base, inst)) if !base.is_empty() && !inst.is_empty() => (base, Some(inst)),
        _ => (agent_kind, None),
    }
}

struct AgentInstanceLaunch {
    binary: Option<String>,
    args: Vec<String>,
    env: BTreeMap<String, String>,
}

impl ThreadSessionService {
    fn resolve_agent_instance_launch(
        &self,
        instance_id: &str,
    ) -> Result<Option<AgentInstanceLaunch>, String> {
        fn find_instance<'a>(root: &'a Value, instance_id: &str) -> Option<&'a Value> {
            root.get("agentInstances")
                .and_then(Value::as_object)
                .and_then(|map| map.get(instance_id))
                .or_else(|| {
                    root.pointer("/settings/shared-settings/agentInstances")
                        .and_then(Value::as_object)
                        .and_then(|map| map.get(instance_id))
                })
                .or_else(|| {
                    root.pointer("/shared-settings/agentInstances")
                        .and_then(Value::as_object)
                        .and_then(|map| map.get(instance_id))
                })
        }

        let auth_doc = self
            .inner
            .settings
            .as_deref()
            .filter(|auth| auth.sequence() > 0 || auth.persisted_contents().is_some())
            .and_then(|auth| {
                crate::settings_authority::read_compat_settings_doc(Some(auth), None).ok()
            });
        let file_doc = std::fs::read_to_string(self.inner.base_dir.join("settings.json"))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok());
        let db_doc = self.inner.db.settings().ok();

        let Some(instance) = auth_doc
            .as_ref()
            .and_then(|root| find_instance(root, instance_id))
            .or_else(|| {
                file_doc
                    .as_ref()
                    .and_then(|root| find_instance(root, instance_id))
            })
            .or_else(|| {
                db_doc
                    .as_ref()
                    .and_then(|root| find_instance(root, instance_id))
            })
        else {
            return Ok(None);
        };

        if instance.get("enabled").and_then(Value::as_bool) == Some(false) {
            return Err(format!("agent instance '{instance_id}' is disabled"));
        }

        let mut env = BTreeMap::new();
        if let Some(vars) = instance.get("environment").and_then(Value::as_object) {
            for (key, entry) in vars {
                if let Some(value) = entry.get("value").and_then(Value::as_str) {
                    env.insert(key.clone(), value.to_owned());
                }
            }
        }
        if let Some(cfg_env) = instance.pointer("/config/env").and_then(Value::as_object) {
            for (key, val) in cfg_env {
                if let Some(value) = val.as_str() {
                    env.insert(key.clone(), value.to_owned());
                }
            }
        }

        let binary = instance
            .pointer("/config/binary")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let args = parse_string_array(instance.pointer("/config/args"));

        Ok(Some(AgentInstanceLaunch { binary, args, env }))
    }
}

fn parse_string_array(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn parse_env_map(val: Option<&Value>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    if let Some(obj) = val.and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                out.insert(k.clone(), s.to_owned());
            }
        }
    }
    out
}

type ExtractedMcpPolicies = (
    Vec<String>,
    HashMap<String, Vec<String>>,
    HashMap<String, bool>,
);

fn extract_mcp_policies(payload: &Value, config: &Value) -> ExtractedMcpPolicies {
    let mut disabled_servers = parse_string_array(payload.get("disabledBuiltInMcpServerIds"));
    for invariant in parse_string_array(payload.get("invariantDisabledBuiltInMcpServerIds")) {
        if !disabled_servers.contains(&invariant) {
            disabled_servers.push(invariant);
        }
    }
    let mut disabled_tools = HashMap::new();
    if let Some(obj) = payload
        .get("disabledBuiltInMcpTools")
        .and_then(Value::as_object)
    {
        for (server_id, list) in obj {
            let names = parse_string_array(Some(list));
            if !names.is_empty() {
                disabled_tools.insert(server_id.clone(), names);
            }
        }
    }
    let mut mcp_overrides = HashMap::new();
    if let Some(obj) = config.get("mcpServerOverrides").and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(b) = v.as_bool() {
                mcp_overrides.insert(k.clone(), b);
            }
        }
    }
    (disabled_servers, disabled_tools, mcp_overrides)
}

fn build_provider_extra(payload: &Value, config: &Value) -> Value {
    let mut extra = payload
        .get("extra")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    extra.insert("config".to_owned(), config.clone());
    for key in [
        "projectLocation",
        "presentationMode",
        "agentInstanceId",
        "mcpServers",
        "disabledBuiltInMcpServerIds",
        "invariantDisabledBuiltInMcpServerIds",
        "disabledBuiltInMcpTools",
        "projectPluginOverrides",
        "initialInstructions",
        "clientContext",
    ] {
        if let Some(val) = payload.get(key) {
            extra.insert(key.to_owned(), val.clone());
        }
    }
    Value::Object(extra)
}

fn first_line_trimmed(text: &str) -> Option<String> {
    let first = text.lines().next()?.trim();
    if first.is_empty() {
        None
    } else {
        Some(first.to_owned())
    }
}

fn has_attachment_segment(segments: Option<&Value>) -> bool {
    segments.and_then(Value::as_array).is_some_and(|arr| {
        arr.iter()
            .any(|seg| seg.get("kind").and_then(Value::as_str) == Some("attachment"))
    })
}

fn validate_sendable_input(prompt: &str, segments: Option<&Value>) -> Result<(), String> {
    if !prompt.is_empty() || has_attachment_segment(segments) {
        return Ok(());
    }
    Err("prompt or an attachment is required".to_owned())
}

fn format_prompt_from_segments(segments: Option<&Value>, fallback_prompt: &str) -> String {
    let Some(arr) = segments.and_then(Value::as_array) else {
        return fallback_prompt.to_owned();
    };
    if arr.is_empty() {
        return fallback_prompt.to_owned();
    }
    let mut out = String::new();
    for seg in arr {
        let kind = seg.get("kind").and_then(Value::as_str).unwrap_or("");
        match kind {
            "text" => {
                if let Some(content) = seg.get("content").and_then(Value::as_str) {
                    out.push_str(content);
                }
            }
            "file" | "attachment" => {
                if let Some(path) = seg.get("path").and_then(Value::as_str) {
                    if !out.is_empty() && !out.ends_with(char::is_whitespace) {
                        out.push(' ');
                    }
                    out.push('@');
                    out.push_str(path);
                }
            }
            "skill" => {
                if let Some(invocation) = seg.get("invocation").and_then(Value::as_str) {
                    if !out.is_empty() && !out.ends_with(char::is_whitespace) {
                        out.push(' ');
                    }
                    out.push_str(invocation);
                }
            }
            "mcp" => {
                if let Some(name) = seg.get("name").and_then(Value::as_str) {
                    if !out.is_empty() && !out.ends_with(char::is_whitespace) {
                        out.push(' ');
                    }
                    out.push('@');
                    out.push_str(name);
                }
            }
            "thread" => {
                if let Some(tid) = seg.get("threadId").and_then(Value::as_str) {
                    if !out.is_empty() && !out.ends_with(char::is_whitespace) {
                        out.push(' ');
                    }
                    out.push_str(&format!("@thread:{tid}"));
                }
            }
            "diff_comment" => {
                let path = seg.get("path").and_then(Value::as_str).unwrap_or("");
                let line = seg.get("lineNumber").and_then(Value::as_u64).unwrap_or(1);
                let body = seg.get("body").and_then(Value::as_str).unwrap_or("");
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push('\n');
                }
                out.push_str(&format!("{path}:{line}: {body}"));
            }
            _ => {}
        }
    }
    if out.is_empty() {
        fallback_prompt.to_owned()
    } else {
        out
    }
}

fn build_user_message_blocks(prompt: &str, segments: Option<&Value>) -> Vec<Value> {
    if let Some(arr) = segments.and_then(Value::as_array)
        && !arr.is_empty()
    {
        let mut blocks = Vec::with_capacity(arr.len());
        for seg in arr {
            let kind = seg.get("kind").and_then(Value::as_str).unwrap_or("");
            match kind {
                "text" => {
                    let text = seg.get("content").and_then(Value::as_str).unwrap_or("");
                    blocks.push(json!({ "kind": "text", "text": text }));
                }
                "file" | "attachment" => {
                    let path = seg.get("path").and_then(Value::as_str).unwrap_or("");
                    let mut block = Map::new();
                    block.insert("kind".to_owned(), json!("file"));
                    block.insert("path".to_owned(), json!(path));
                    if let Some(mime) = seg.get("mimeType").and_then(Value::as_str) {
                        block.insert("mimeType".to_owned(), json!(mime));
                    }
                    blocks.push(Value::Object(block));
                }
                "skill" => {
                    let name = seg.get("name").and_then(Value::as_str).unwrap_or("");
                    let invocation = seg.get("invocation").and_then(Value::as_str).unwrap_or("");
                    blocks.push(json!({
                        "kind": "skill",
                        "name": name,
                        "invocation": invocation,
                    }));
                }
                "mcp" => {
                    let name = seg.get("name").and_then(Value::as_str).unwrap_or("");
                    blocks.push(json!({ "kind": "mcp", "name": name }));
                }
                "thread" => {
                    let tid = seg.get("threadId").and_then(Value::as_str).unwrap_or("");
                    let title = seg.get("title").and_then(Value::as_str).unwrap_or("");
                    blocks.push(json!({
                        "kind": "thread",
                        "threadId": tid,
                        "title": title,
                    }));
                }
                "diff_comment" => {
                    blocks.push(seg.clone());
                }
                _ => {}
            }
        }
        if !blocks.is_empty() {
            return blocks;
        }
    }
    vec![json!({ "kind": "text", "text": prompt })]
}

fn collapse_to_single_line(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for part in text.split(&['\r', '\n'][..]) {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(trimmed);
    }
    out
}

fn is_steer_drainable_status(status: ThreadStatus) -> bool {
    matches!(
        status,
        ThreadStatus::Idle | ThreadStatus::NeedsReply | ThreadStatus::Error
    )
}

fn extract_request_id(val: Option<&Value>) -> Result<String, String> {
    match val {
        Some(Value::String(s)) if !s.is_empty() => Ok(s.clone()),
        Some(Value::Number(n)) => Ok(n.to_string()),
        _ => Err("requestId is required".to_owned()),
    }
}

fn normalize_revert_anchor(raw: Value) -> Value {
    if let Some(obj) = raw.as_object()
        && obj.get("version").and_then(Value::as_u64) == Some(1)
        && obj.contains_key("data")
    {
        return raw;
    }
    json!({
        "version": 1,
        "data": raw,
    })
}

fn build_app_thread_reply(request_payload: &Value, reply: &Value) -> Result<Value, String> {
    let kind = req_str(reply, "kind")?;
    let details = request_payload.get("details");
    let is_form = details.and_then(|d| d.get("mode")).and_then(Value::as_str) == Some("form");
    if is_form {
        return match kind {
            "dismiss" => Ok(json!({ "action": "decline" })),
            "form" => {
                let values = reply
                    .get("values")
                    .filter(|v| v.is_object())
                    .cloned()
                    .ok_or_else(|| "values must be an object".to_owned())?;
                Ok(json!({
                    "action": "accept",
                    "content": values,
                }))
            }
            _ => Err("This request requires a structured form reply.".to_owned()),
        };
    }

    let is_questions = details
        .and_then(|d| d.get("questions"))
        .and_then(Value::as_array)
        .is_some();
    if is_questions {
        return match kind {
            "dismiss" => Ok(json!({ "action": "cancel" })),
            "questions" => {
                let answers = reply
                    .get("answers")
                    .filter(|v| v.is_object())
                    .cloned()
                    .ok_or_else(|| "answers must be an object".to_owned())?;
                Ok(json!({ "answers": answers }))
            }
            _ => Err("This request requires answers by question ID.".to_owned()),
        };
    }

    if kind != "options" {
        return Err("Choose an option from the pending request.".to_owned());
    }
    let option_ids = reply
        .get("optionIds")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .ok_or_else(|| "optionIds must be a non-empty array".to_owned())?;
    let first = option_ids
        .first()
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "optionIds entries must be non-empty strings".to_owned())?;
    let mut out = Map::new();
    out.insert("optionId".to_owned(), json!(first));
    if option_ids.len() > 1 {
        out.insert("optionIds".to_owned(), Value::Array(option_ids.clone()));
    }
    Ok(Value::Object(out))
}

fn parse_thread_status(s: &str) -> Option<ThreadStatus> {
    match s {
        "inactive" => Some(ThreadStatus::Inactive),
        "launching" => Some(ThreadStatus::Launching),
        "working" => Some(ThreadStatus::Working),
        "idle" => Some(ThreadStatus::Idle),
        "finished" => Some(ThreadStatus::Finished),
        "needs_approval" => Some(ThreadStatus::NeedsApproval),
        "needs_reply" => Some(ThreadStatus::NeedsReply),
        "error" => Some(ThreadStatus::Error),
        _ => None,
    }
}

fn parse_thread_attention(s: &str) -> Option<ThreadAttention> {
    match s {
        "none" => Some(ThreadAttention::None),
        "working" => Some(ThreadAttention::Working),
        "needs_approval" => Some(ThreadAttention::NeedsApproval),
        "needs_reply" => Some(ThreadAttention::NeedsReply),
        "error" => Some(ThreadAttention::Error),
        _ => None,
    }
}

fn hook_rejection_body(rejection: &HookEventRejection) -> Value {
    let mut body = json!({ "error": rejection.error_code() });
    if let Some(object) = body.as_object_mut() {
        match rejection {
            HookEventRejection::UpgradeRequired {
                supported_protocol,
                min_protocol,
            } => {
                object.insert("supportedProtocol".to_owned(), json!(supported_protocol));
                object.insert("minProtocol".to_owned(), json!(min_protocol));
            }
            HookEventRejection::InvalidEnvelope { issues } => {
                object.insert("issues".to_owned(), json!(issues));
            }
            HookEventRejection::PayloadTooLarge { .. } | HookEventRejection::InvalidJson { .. } => {
            }
        }
    }
    body
}

#[allow(clippy::too_many_arguments)]
fn publish_terminal_output_chunk(
    events: &EventBus,
    scrollback_persistence: Option<&TerminalScrollbackPersistence<EmbeddedDb>>,
    thread_id: &str,
    instance_id: &str,
    text: &str,
    from_cursor: usize,
    output_length: usize,
    cols: Option<u32>,
    stream_commit: Option<StreamCommitRef>,
) {
    if let Some(sb) = scrollback_persistence
        && !thread_id.starts_with("shell:")
    {
        sb.enqueue_output(
            thread_id,
            text.to_owned(),
            output_length,
            instance_id,
            cols,
            stream_commit.clone(),
        );
    }

    let mut thread_out = Map::new();
    thread_out.insert("type".to_owned(), json!("thread-output"));
    thread_out.insert("threadId".to_owned(), json!(thread_id));
    thread_out.insert("data".to_owned(), json!(text));
    thread_out.insert("fromCursor".to_owned(), json!(from_cursor));
    thread_out.insert("outputLength".to_owned(), json!(output_length));
    thread_out.insert("terminalInstanceId".to_owned(), json!(instance_id));
    if let Some(c) = cols {
        thread_out.insert("terminalColumns".to_owned(), json!(c));
    }
    if let Some(c) = stream_commit {
        thread_out.insert(
            "streamCommit".to_owned(),
            json!({
                "executionGenerationId": c.execution_generation_id,
                "streamGenerationId": c.stream_generation_id,
                "scopeKey": c.scope_key,
                "rootId": c.root_id,
                "highWaterByte": c.high_water_byte,
            }),
        );
    }
    events.publish(Value::Object(thread_out));
}

// ---------------------------------------------------------------------------
// Comprehensive unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use std::sync::mpsc::Receiver;
    #[cfg(unix)]
    use std::time::{Duration, Instant};

    use poracode_supervisor::AcpProviderManifest;
    #[cfg(unix)]
    use poracode_supervisor::{AGENT_EVENT_PROTOCOL_VERSION, MIN_AGENT_EVENT_PROTOCOL_VERSION};
    use tempfile::TempDir;

    use super::super::execd_client::ExecdClientConfig;
    use crate::events::BusMessage;

    fn fake_manifest(id: &str) -> AcpProviderManifest {
        AcpProviderManifest {
            id: id.to_owned(),
            display_name: format!("Fake {id}"),
            binary: "sh".to_owned(),
            acp_args: vec![],
            supports_mcp: true,
            supports_steering: false,
            supports_session_resume: true,
            hook_supported: true,
        }
    }

    #[allow(dead_code)]
    #[derive(Clone, Debug)]
    enum RecordedCall {
        StartTurn {
            turn_id: String,
            prompt: String,
            config: Option<Value>,
        },
        SteerTurn {
            turn_id: String,
            prompt: String,
        },
        Interrupt {
            turn_id: Option<String>,
        },
        RespondServerRequest {
            request_id: String,
            response: Value,
        },
        CreateRevertAnchor {
            num_turns: u64,
        },
        RestoreRevertAnchor {
            anchor: Value,
        },
        Rollback {
            num_turns: u64,
        },
        ReloadMcp {
            servers: Vec<Value>,
        },
        InvokeAction {
            action_id: String,
            payload: Value,
        },
        Close,
    }

    struct MockSessionState {
        calls: Vec<RecordedCall>,
        supports_native_steer: bool,
        revert_anchor: Option<Value>,
        actions: Vec<Value>,
        voice_answer_sdp: Option<String>,
        fail_start_turn: Option<String>,
        fail_close: bool,
    }

    impl Default for MockSessionState {
        fn default() -> Self {
            Self {
                calls: Vec::new(),
                supports_native_steer: false,
                revert_anchor: Some(json!({ "turn": 2 })),
                actions: vec![
                    json!({ "id": "summarize" }),
                    json!({ "id": "control_goal" }),
                ],
                voice_answer_sdp: Some("v=0\r\ns=mock-answer\r\n".to_owned()),
                fail_start_turn: None,
                fail_close: false,
            }
        }
    }

    struct MockProviderHandle {
        sink: Arc<dyn ProviderEventSink>,
        state: Mutex<MockSessionState>,
    }

    impl MockProviderHandle {
        fn new(sink: Arc<dyn ProviderEventSink>, initial: MockSessionState) -> Self {
            Self {
                sink,
                state: Mutex::new(initial),
            }
        }

        fn calls(&self) -> Vec<RecordedCall> {
            lock_unpoisoned(&self.state).calls.clone()
        }
    }

    impl ProviderSessionHandle for MockProviderHandle {
        fn provider_id(&self) -> &str {
            "codex"
        }

        fn thread_id(&self) -> &str {
            "mock-thread"
        }

        fn session_id(&self) -> Option<String> {
            Some("mock-session".to_owned())
        }

        fn lane(&self) -> RuntimeLane {
            RuntimeLane::CodexJsonRpc
        }

        fn send_prompt(&self, turn_id: &str, prompt: &str) -> Result<(), String> {
            self.start_turn(turn_id, prompt, None)
        }

        fn cancel(&self) -> Result<(), String> {
            self.interrupt(None)
        }

        fn start_turn(
            &self,
            turn_id: &str,
            prompt: &str,
            config: Option<&Value>,
        ) -> Result<(), String> {
            let mut st = lock_unpoisoned(&self.state);
            st.calls.push(RecordedCall::StartTurn {
                turn_id: turn_id.to_owned(),
                prompt: prompt.to_owned(),
                config: config.cloned(),
            });
            if let Some(err) = st.fail_start_turn.clone() {
                return Err(err);
            }
            Ok(())
        }

        fn steer_turn(&self, turn_id: &str, prompt: &str) -> Result<(), String> {
            let mut st = lock_unpoisoned(&self.state);
            st.calls.push(RecordedCall::SteerTurn {
                turn_id: turn_id.to_owned(),
                prompt: prompt.to_owned(),
            });
            if st.supports_native_steer {
                Ok(())
            } else {
                Err("Native mid-turn steer is unsupported.".to_owned())
            }
        }

        fn interrupt(&self, turn_id: Option<&str>) -> Result<(), String> {
            lock_unpoisoned(&self.state)
                .calls
                .push(RecordedCall::Interrupt {
                    turn_id: turn_id.map(str::to_owned),
                });
            Ok(())
        }

        fn respond_server_request(&self, request_id: &str, response: Value) -> Result<(), String> {
            lock_unpoisoned(&self.state)
                .calls
                .push(RecordedCall::RespondServerRequest {
                    request_id: request_id.to_owned(),
                    response,
                });
            Ok(())
        }

        fn create_revert_anchor(&self, num_turns: u64) -> Result<Option<Value>, String> {
            let mut st = lock_unpoisoned(&self.state);
            st.calls
                .push(RecordedCall::CreateRevertAnchor { num_turns });
            Ok(st.revert_anchor.clone())
        }

        fn restore_revert_anchor(&self, anchor: &Value) -> Result<(), String> {
            lock_unpoisoned(&self.state)
                .calls
                .push(RecordedCall::RestoreRevertAnchor {
                    anchor: anchor.clone(),
                });
            Ok(())
        }

        fn rollback(&self, num_turns: u64) -> Result<(), String> {
            lock_unpoisoned(&self.state)
                .calls
                .push(RecordedCall::Rollback { num_turns });
            Ok(())
        }

        fn reload_mcp(&self, servers: &[Value]) -> Result<(), String> {
            lock_unpoisoned(&self.state)
                .calls
                .push(RecordedCall::ReloadMcp {
                    servers: servers.to_vec(),
                });
            Ok(())
        }

        fn session_actions(&self) -> Vec<Value> {
            lock_unpoisoned(&self.state).actions.clone()
        }

        fn invoke_session_action(&self, action_id: &str, payload: &Value) -> Result<Value, String> {
            let mut st = lock_unpoisoned(&self.state);
            st.calls.push(RecordedCall::InvokeAction {
                action_id: action_id.to_owned(),
                payload: payload.clone(),
            });
            if action_id == "connect_voice" {
                let sdp = st
                    .voice_answer_sdp
                    .clone()
                    .ok_or_else(|| "Voice unavailable.".to_owned())?;
                return Ok(json!({ "answerSdp": sdp }));
            }
            Ok(json!({ "ok": true, "actionId": action_id }))
        }

        fn close(&self) -> Result<(), String> {
            let mut st = lock_unpoisoned(&self.state);
            st.calls.push(RecordedCall::Close);
            if st.fail_close {
                Err("close failed".to_owned())
            } else {
                Ok(())
            }
        }
    }

    struct MockBackend {
        execd: Arc<ExecdClient>,
        dispatcher: Arc<ProviderRuntimeDispatcher>,
        next_state: Mutex<MockSessionState>,
        opened: Mutex<Vec<(ProviderSessionConfig, Arc<MockProviderHandle>)>>,
        open_error: Mutex<Option<String>>,
    }

    impl MockBackend {
        fn new(dir: &TempDir, manifests: Vec<AcpProviderManifest>) -> Self {
            let execd = Arc::new(
                ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
                    .expect("direct execd"),
            );
            let dispatcher =
                Arc::new(ProviderRuntimeDispatcher::from_manifests(manifests).expect("dispatcher"));
            Self {
                execd,
                dispatcher,
                next_state: Mutex::new(MockSessionState::default()),
                opened: Mutex::new(Vec::new()),
                open_error: Mutex::new(None),
            }
        }

        fn latest_handle(&self) -> Arc<MockProviderHandle> {
            lock_unpoisoned(&self.opened)
                .last()
                .expect("at least one opened session")
                .1
                .clone()
        }

        fn handle_at(&self, index: usize) -> Arc<MockProviderHandle> {
            lock_unpoisoned(&self.opened)[index].1.clone()
        }

        fn opened_configs(&self) -> Vec<ProviderSessionConfig> {
            lock_unpoisoned(&self.opened)
                .iter()
                .map(|(cfg, _)| cfg.clone())
                .collect()
        }
    }

    impl ProviderBackend for MockBackend {
        fn execd(&self) -> &Arc<ExecdClient> {
            &self.execd
        }

        fn dispatcher(&self) -> &Arc<ProviderRuntimeDispatcher> {
            &self.dispatcher
        }

        fn open_session(
            &self,
            config: ProviderSessionConfig,
            sink: Arc<dyn ProviderEventSink>,
        ) -> Result<Arc<dyn ProviderSessionHandle>, String> {
            if let Some(err) = lock_unpoisoned(&self.open_error).clone() {
                return Err(err);
            }
            let template = {
                let st = lock_unpoisoned(&self.next_state);
                MockSessionState {
                    calls: Vec::new(),
                    supports_native_steer: st.supports_native_steer,
                    revert_anchor: st.revert_anchor.clone(),
                    actions: st.actions.clone(),
                    voice_answer_sdp: st.voice_answer_sdp.clone(),
                    fail_start_turn: st.fail_start_turn.clone(),
                    fail_close: st.fail_close,
                }
            };
            let handle = Arc::new(MockProviderHandle::new(sink, template));
            lock_unpoisoned(&self.opened).push((config, Arc::clone(&handle)));
            Ok(handle)
        }
    }

    #[allow(dead_code)]
    struct Harness {
        _dir: TempDir,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        registry: Arc<SupervisorSessionRegistry>,
        backend: Arc<MockBackend>,
        service: ThreadSessionService,
        rx: Receiver<BusMessage>,
    }

    impl Harness {
        fn new(manifests: Vec<AcpProviderManifest>) -> Self {
            let dir = TempDir::new().expect("temp dir");
            let db = Arc::new(EmbeddedDb::open(&dir.path().join("host.db")).expect("open db"));
            let events = Arc::new(EventBus::new());
            let (_, rx) = events.subscribe_v3(true);
            let scrollback = Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::clone(
                &db,
            )));
            let registry = Arc::new(SupervisorSessionRegistry::new());
            let hooks = Arc::new(HookCoordinator::new());
            let backend = Arc::new(MockBackend::new(&dir, manifests));
            let service = ThreadSessionService::with_backend(
                dir.path().to_path_buf(),
                Arc::clone(&db),
                Arc::clone(&events),
                Arc::clone(&scrollback),
                Arc::clone(&registry),
                hooks,
                Arc::clone(&backend) as Arc<dyn ProviderBackend>,
            );
            Self {
                _dir: dir,
                db,
                events,
                scrollback,
                registry,
                backend,
                service,
                rx,
            }
        }

        fn drain_events(&self) -> Vec<Value> {
            let mut out = Vec::new();
            while let Ok(msg) = self.rx.try_recv() {
                match msg {
                    BusMessage::Shared(_, v)
                    | BusMessage::Desktop(_, v)
                    | BusMessage::TerminalOutput(v) => out.push(v),
                }
            }
            out
        }

        #[cfg(unix)]
        fn wait_for_event<F>(&self, timeout: Duration, mut pred: F) -> Option<Value>
        where
            F: FnMut(&Value) -> bool,
        {
            let deadline = Instant::now() + timeout;
            while Instant::now() < deadline {
                let remaining = deadline.saturating_duration_since(Instant::now());
                match self
                    .rx
                    .recv_timeout(remaining.min(Duration::from_millis(50)))
                {
                    Ok(msg) => {
                        let val = match msg {
                            BusMessage::Shared(_, v)
                            | BusMessage::Desktop(_, v)
                            | BusMessage::TerminalOutput(v) => v,
                        };
                        if pred(&val) {
                            return Some(val);
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            None
        }
    }

    fn gui_start_payload(thread_id: &str, agent_kind: &str, prompt: &str) -> Value {
        json!({
            "threadId": thread_id,
            "projectLocation": { "kind": "posix", "path": "/tmp" },
            "agentKind": agent_kind,
            "presentationMode": "gui",
            "config": {
                "model": "test-model",
                "browserMcp": true,
                "chromeMcp": true,
                "computerUse": true
            },
            "prompt": prompt,
            "initialSize": { "cols": 100, "rows": 30 }
        })
    }

    #[test]
    fn handles_all_35_methods_and_const_matches() {
        let h = Harness::new(vec![fake_manifest("mock-acp")]);
        assert_eq!(THREAD_SESSION_METHODS.len(), 35);
        let unique: HashSet<&str> = THREAD_SESSION_METHODS.iter().copied().collect();
        assert_eq!(unique.len(), 35);
        for method in THREAD_SESSION_METHODS {
            assert!(h.service.handles_method(method), "missing {method}");
        }
        assert!(!h.service.handles_method("unknownMethod"));
        assert!(!h.service.handles_method("startShell"));
    }

    #[cfg(unix)]
    #[test]
    fn presentation_mode_terminal_opens_pty_streams_output_and_updates_scrollback() {
        let h = Harness::new(vec![]);
        let res = h
            .service
            .dispatch(
                "startThread",
                &json!({
                    "threadId": "term-1",
                    "projectLocation": { "kind": "posix", "path": "/tmp" },
                    "agentKind": "mock-cli",
                    "presentationMode": "terminal",
                    "commandOverride": "/bin/sh",
                    "argsOverride": ["-c", "printf 'hello-pty\\n'; read line; printf 'echo:%s\\n' \"$line\"; sleep 30"],
                    "config": { "model": "auto" },
                    "prompt": "",
                    "initialSize": { "cols": 90, "rows": 25 }
                }),
            )
            .expect("start terminal thread");
        assert_eq!(res, json!({ "threadId": "term-1" }));
        assert_eq!(h.backend.opened_configs().len(), 0);
        assert!(h.registry.get("term-1").is_some());

        let seen_hello = h.wait_for_event(Duration::from_secs(3), |ev| {
            ev.get("type") == Some(&json!("thread-output"))
                && ev.get("threadId") == Some(&json!("term-1"))
                && ev
                    .get("data")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s.contains("hello-pty"))
        });
        assert!(seen_hello.is_some(), "expected hello-pty in thread-output");

        let snapshots = h
            .service
            .dispatch("getThreadSnapshots", &json!({}))
            .expect("snapshots");
        assert_eq!(snapshots.as_array().map(Vec::len), Some(1));
        assert_eq!(snapshots[0]["threadStatusSource"], "terminal_parse");

        // stageThreadInput writes single line without submitting
        h.service
            .dispatch(
                "stageThreadInput",
                &json!({ "threadId": "term-1", "prompt": "staged\nvalue" }),
            )
            .expect("stage input");
        // sendThreadInput appends \r to submit
        h.service
            .dispatch(
                "sendThreadInput",
                &json!({
                    "threadId": "term-1",
                    "prompt": "",
                    "segments": [{ "kind": "text", "content": "" }],
                    "config": { "model": "auto" }
                }),
            )
            .expect_err("empty prompt without attachment rejected");
        h.service
            .dispatch(
                "sendThreadInput",
                &json!({
                    "threadId": "term-1",
                    "prompt": "world",
                    "config": { "model": "auto" }
                }),
            )
            .expect("send input");

        let seen_echo = h.wait_for_event(Duration::from_secs(3), |ev| {
            ev.get("type") == Some(&json!("thread-output"))
                && ev
                    .get("data")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s.contains("echo:"))
        });
        assert!(seen_echo.is_some(), "expected echo: in thread-output");

        let scroll = h
            .service
            .read_terminal_scrollback("term-1")
            .expect("scrollback");
        assert!(scroll.contains("hello-pty"), "scrollback: {scroll:?}");

        h.service
            .resize_terminal(&json!({ "threadId": "term-1", "cols": 110, "rows": 32 }))
            .expect("resize");
        assert_eq!(h.service.read_terminal_size("term-1"), Some((110, 32)));

        let closed = h
            .service
            .dispatch("closeThreadConfirmed", &json!({ "threadId": "term-1" }))
            .expect("closeThreadConfirmed");
        assert_eq!(closed, json!({ "confirmed": true }));
        assert!(h.registry.get("term-1").is_none());
    }

    #[test]
    fn presentation_mode_gui_resolves_dispatcher_and_opens_structured_session() {
        let h = Harness::new(vec![fake_manifest("mock-acp")]);
        let res = h
            .service
            .dispatch(
                "startThread",
                &gui_start_payload("gui-1", "mock-acp", "hello structured"),
            )
            .expect("start gui thread");
        assert_eq!(res, json!({ "threadId": "gui-1" }));

        let configs = h.backend.opened_configs();
        assert_eq!(configs.len(), 1);
        assert_eq!(configs[0].provider_id, "mock-acp");
        assert_eq!(
            configs[0].launch_plan.as_ref().expect("launch_plan").lane,
            RuntimeLane::Acp
        );

        let handle = h.backend.latest_handle();
        assert!(handle.calls().iter().any(
            |c| matches!(c, RecordedCall::StartTurn { prompt, .. } if prompt == "hello structured")
        ));

        // ensureThreadRunning does not replace a live session
        let reopened = h
            .service
            .dispatch(
                "ensureThreadRunning",
                &gui_start_payload("gui-1", "mock-acp", ""),
            )
            .expect("ensureThreadRunning");
        assert_eq!(reopened, json!({ "threadId": "gui-1" }));
        assert_eq!(h.backend.opened_configs().len(), 1);

        // ensureThreadRunning accepts empty prompt/segments/userMessageItemId and hydrates from DB
        h.db.upsert_project(
            &json!({
                "id": "p-reopen",
                "name": "Reopen Repo",
                "location": { "kind": "posix", "path": "/tmp/reopen-repo" },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &h.events,
        )
        .expect("reopen project");
        h.db.upsert_thread(
            &json!({
                "id": "gui-db-reopen",
                "projectId": "p-reopen",
                "title": "Persisted thread",
                "agentKind": "mock-acp",
                "config": { "model": "persisted-model" },
                "sessionRef": { "providerSessionId": "persisted-sid-1", "discoveredAt": "2026-01-01T00:00:00.000Z" },
                "worktreePath": "/tmp/reopen-wt",
                "status": "idle",
                "attention": "none",
                "canResumeWithConfig": true,
                "archived": false,
                "done": false,
                "starred": false,
                "presentationMode": "gui",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &h.events,
        )
        .expect("reopen thread");
        let hydrated_reopen = h
            .service
            .dispatch(
                "ensureThreadRunning",
                &json!({
                    "threadId": "gui-db-reopen",
                    "prompt": "",
                    "segments": [],
                    "userMessageItemId": ""
                }),
            )
            .expect("ensureThreadRunning hydrated");
        assert_eq!(hydrated_reopen, json!({ "threadId": "gui-db-reopen" }));
        let opened_after_hydrate = h.backend.opened_configs();
        assert_eq!(opened_after_hydrate.len(), 2);
        assert_eq!(opened_after_hydrate[1].cwd, "/tmp/reopen-wt");
        assert_eq!(
            opened_after_hydrate[1].resume_session_id.as_deref(),
            Some("persisted-sid-1")
        );
        assert_eq!(
            opened_after_hydrate[1].model.as_deref(),
            Some("persisted-model")
        );
        for bad_reopen in [
            json!({ "threadId": "gui-1", "prompt": "hi" }),
            json!({ "threadId": "gui-1", "segments": [{ "kind": "text", "text": "hi" }] }),
            json!({ "threadId": "gui-1", "providerSwitch": { "fromAgentKind": "claude" } }),
            json!({ "threadId": "gui-1", "userMessageItemId": "msg-1" }),
        ] {
            let err = h
                .service
                .dispatch("ensureThreadRunning", &bad_reopen)
                .expect_err("non-empty reopen must fail");
            assert!(err.contains("Thread reopen"), "unexpected error: {err}");
        }

        // stageThreadInput rejects GUI threads
        let err = h
            .service
            .dispatch(
                "stageThreadInput",
                &json!({ "threadId": "gui-1", "prompt": "hi" }),
            )
            .expect_err("stageThreadInput must reject GUI");
        assert!(err.contains("terminal-native"));

        // on_session_ref & resolveMcpSessionIdentity
        handle.sink.on_session_ref("provider-sess-42");
        let identity = h
            .service
            .dispatch(
                "resolveMcpSessionIdentity",
                &json!({
                    "metadata": { "sessionId": "provider-sess-42" },
                    "serverId": "browser"
                }),
            )
            .expect("resolveMcpSessionIdentity");
        assert_eq!(identity["threadId"], "gui-1");
        assert_eq!(identity["title"], "hello structured");

        // Runtime event emission
        handle.sink.on_runtime_event(json!({
            "type": "content.delta",
            "itemId": "asst-1",
            "stream": "assistant_text",
            "delta": "hi there"
        }));
        let events = h.drain_events();
        assert!(events.iter().any(|ev| {
            ev.get("type") == Some(&json!("thread-runtime-events"))
                && ev["events"].as_array().is_some_and(|arr| {
                    arr.iter()
                        .any(|item| item.get("delta") == Some(&json!("hi there")))
                })
        }));
    }

    #[test]
    fn generation_fencing_drops_stale_callbacks_after_replacement() {
        let h = Harness::new(vec![fake_manifest("mock-acp")]);
        h.service
            .dispatch("startThread", &gui_start_payload("t-fence", "mock-acp", ""))
            .expect("start gen 1");
        let handle1 = h.backend.handle_at(0);
        let gen1 = h
            .registry
            .get("t-fence")
            .expect("gen1 registered")
            .generation();

        // Replace with gen 2
        h.service
            .dispatch("startThread", &gui_start_payload("t-fence", "mock-acp", ""))
            .expect("start gen 2");
        let gen2 = h
            .registry
            .get("t-fence")
            .expect("gen2 registered")
            .generation();
        assert_ne!(gen1, gen2);

        // Fire stale gen 1 callbacks
        handle1
            .sink
            .on_status_change(ThreadStatus::Error, ThreadAttention::Error);
        handle1.sink.on_runtime_event(json!({
            "type": "warning",
            "message": "stale"
        }));
        handle1.sink.on_exit(Some(1), Some("stale exit"));

        let current = h.registry.get("t-fence").expect("gen2 still live");
        assert_eq!(current.generation(), gen2);
        assert_eq!(current.status(), ThreadStatus::Idle);
    }

    #[test]
    fn follow_up_queue_fifo_reorder_edit_pause_resume_and_drain_on_turn_completed() {
        let h = Harness::new(vec![fake_manifest("mock-acp")]);
        h.service
            .dispatch(
                "startThread",
                &gui_start_payload("t-q", "mock-acp", "turn 1"),
            )
            .expect("start");
        let handle = h.backend.latest_handle();

        // Thread is currently Working from initial prompt. Queue 3 follow-ups.
        for label in ["first", "second", "third"] {
            h.service
                .dispatch(
                    "queueThreadFollowUp",
                    &json!({
                        "threadId": "t-q",
                        "prompt": label,
                        "config": { "model": "test-model" }
                    }),
                )
                .expect("queue follow-up");
        }

        let q = h
            .service
            .dispatch("getThreadFollowUpQueue", &json!({ "threadId": "t-q" }))
            .expect("get queue");
        assert_eq!(q["paused"], false);
        let items = q["items"].as_array().expect("items");
        assert_eq!(items.len(), 3);
        let id1 = items[0]["id"].as_str().unwrap().to_owned();
        let id2 = items[1]["id"].as_str().unwrap().to_owned();
        let id3 = items[2]["id"].as_str().unwrap().to_owned();
        let staged2 = items[1]["stagedAt"].as_u64().unwrap();

        // Reorder third before first
        h.service
            .dispatch(
                "reorderQueuedThreadFollowUp",
                &json!({ "threadId": "t-q", "id": id3, "beforeId": id1 }),
            )
            .expect("reorder");

        // Edit without pause + wrong token fails; pause then edit succeeds
        assert!(
            h.service
                .dispatch(
                    "editQueuedThreadFollowUp",
                    &json!({
                        "threadId": "t-q",
                        "id": id2,
                        "expectedStagedAt": staged2,
                        "prompt": "second-edited"
                    })
                )
                .is_err()
        );
        h.service
            .dispatch(
                "pauseThreadFollowUps",
                &json!({ "threadId": "t-q", "id": id2 }),
            )
            .expect("pause");
        h.service
            .dispatch(
                "editQueuedThreadFollowUp",
                &json!({
                    "threadId": "t-q",
                    "id": id2,
                    "expectedStagedAt": staged2,
                    "prompt": "second-edited"
                }),
            )
            .expect("edit while paused");
        h.service
            .dispatch(
                "removeQueuedThreadFollowUp",
                &json!({ "threadId": "t-q", "id": id1 }),
            )
            .expect("remove id1");

        // Completing turn while paused does NOT drain
        handle.sink.on_turn_completed("turn-1", Some("end_turn"));
        let q_paused = h
            .service
            .dispatch("getThreadFollowUpQueue", &json!({ "threadId": "t-q" }))
            .expect("get paused queue");
        assert_eq!(q_paused["items"].as_array().unwrap().len(), 2);

        // Resuming drains head (id3 = "third")
        h.service
            .dispatch("resumeThreadFollowUps", &json!({ "threadId": "t-q" }))
            .expect("resume");
        assert!(
            handle.calls().iter().any(|c| {
                matches!(c, RecordedCall::StartTurn { prompt, .. } if prompt == "third")
            })
        );
        let q_after = h
            .service
            .dispatch("getThreadFollowUpQueue", &json!({ "threadId": "t-q" }))
            .expect("get queue after drain");
        assert_eq!(q_after["items"].as_array().unwrap().len(), 1);
        assert_eq!(q_after["items"][0]["prompt"], "second-edited");
    }

    #[test]
    fn pending_steer_replace_latest_and_drain_and_clear() {
        let h = Harness::new(vec![fake_manifest("mock-acp")]);
        h.service
            .dispatch(
                "startThread",
                &gui_start_payload("t-steer", "mock-acp", "initial"),
            )
            .expect("start");
        let handle = h.backend.latest_handle();

        // Stage first steer while Working -> triggers interrupt
        h.service
            .dispatch(
                "setPendingSteer",
                &json!({
                    "threadId": "t-steer",
                    "prompt": "steer-1",
                    "config": { "model": "test-model" }
                }),
            )
            .expect("steer 1");
        // Replace-latest with steer-2
        h.service
            .dispatch(
                "setPendingSteer",
                &json!({
                    "threadId": "t-steer",
                    "prompt": "steer-2",
                    "config": { "model": "test-model" }
                }),
            )
            .expect("steer 2");
        assert!(
            handle
                .calls()
                .iter()
                .any(|c| matches!(c, RecordedCall::Interrupt { .. }))
        );

        // Completing turn drains only steer-2
        handle.sink.on_turn_completed("t1", Some("cancelled"));
        let starts: Vec<String> = handle
            .calls()
            .into_iter()
            .filter_map(|c| match c {
                RecordedCall::StartTurn { prompt, .. } => Some(prompt),
                _ => None,
            })
            .collect();
        assert_eq!(starts, vec!["initial".to_owned(), "steer-2".to_owned()]);

        // Clear pending steer before turn completes
        h.service
            .dispatch(
                "setPendingSteer",
                &json!({
                    "threadId": "t-steer",
                    "prompt": "steer-3",
                    "config": { "model": "test-model" }
                }),
            )
            .expect("steer 3");
        h.service
            .dispatch("clearPendingSteer", &json!({ "threadId": "t-steer" }))
            .expect("clearPendingSteer");
        handle.sink.on_turn_completed("t2", Some("cancelled"));
        let starts_after: Vec<String> = handle
            .calls()
            .into_iter()
            .filter_map(|c| match c {
                RecordedCall::StartTurn { prompt, .. } => Some(prompt),
                _ => None,
            })
            .collect();
        assert_eq!(
            starts_after,
            vec!["initial".to_owned(), "steer-2".to_owned()]
        );
    }

    #[test]
    fn revert_anchors_and_rollback() {
        let h = Harness::new(vec![fake_manifest("mock-acp")]);
        h.service
            .dispatch("startThread", &gui_start_payload("t-rev", "mock-acp", ""))
            .expect("start");
        let handle = h.backend.latest_handle();

        let anchor_res = h
            .service
            .dispatch(
                "createRevertAnchor",
                &json!({ "threadId": "t-rev", "numTurns": 2 }),
            )
            .expect("createRevertAnchor");
        assert_eq!(anchor_res["anchor"]["version"], 1);
        assert_eq!(anchor_res["anchor"]["data"], json!({ "turn": 2 }));

        h.service
            .dispatch(
                "restoreToRevertAnchor",
                &json!({ "threadId": "t-rev", "anchor": anchor_res["anchor"] }),
            )
            .expect("restoreToRevertAnchor");
        h.service
            .dispatch(
                "rollbackThreadConversation",
                &json!({ "threadId": "t-rev", "numTurns": 1 }),
            )
            .expect("rollback");

        // Refuses while working
        handle
            .sink
            .on_status_change(ThreadStatus::Working, ThreadAttention::Working);
        assert!(
            h.service
                .dispatch(
                    "createRevertAnchor",
                    &json!({ "threadId": "t-rev", "numTurns": 1 })
                )
                .is_err()
        );
    }

    #[test]
    fn server_requests_app_thread_requests_and_controlled_execution() {
        let h = Harness::new(vec![fake_manifest("mock-acp")]);

        // 1. Controlled execution prepare -> start -> request qualify/read/respond -> cancel
        let prep = h
            .service
            .dispatch(
                "controlThreadExecution",
                &json!({ "version": 2, "action": "prepare", "threadId": "t-ctrl" }),
            )
            .expect("prepare");
        assert_eq!(prep["state"], "prepared");
        let op_id = prep["operationId"].as_str().unwrap().to_owned();

        // Direct sendThreadInput must be refused while owned
        assert!(
            h.service
                .dispatch(
                    "sendThreadInput",
                    &json!({
                        "threadId": "t-ctrl",
                        "prompt": "direct",
                        "config": { "model": "test-model" }
                    })
                )
                .is_err()
        );

        let started = h
            .service
            .dispatch(
                "controlThreadExecution",
                &json!({
                    "version": 2,
                    "action": "start",
                    "operationId": op_id,
                    "launch": gui_start_payload("t-ctrl", "mock-acp", "go")
                }),
            )
            .expect("start controlled");
        assert_eq!(started["state"], "started");

        let handle = h.backend.latest_handle();
        handle.sink.on_runtime_event(json!({
            "type": "request.opened",
            "requestId": "req-1",
            "requestType": "command_execution_approval",
            "payload": {
                "summary": "Run test",
                "options": [{ "optionId": "allow_once", "label": "Allow" }]
            }
        }));

        let qual = h
            .service
            .dispatch(
                "controlledThreadRequest",
                &json!({
                    "version": 2,
                    "operationId": op_id,
                    "threadId": "t-ctrl",
                    "action": "qualify"
                }),
            )
            .expect("qualify");
        assert_eq!(qual["state"], "qualified");

        let read_req = h
            .service
            .dispatch(
                "controlledThreadRequest",
                &json!({
                    "version": 2,
                    "operationId": op_id,
                    "threadId": "t-ctrl",
                    "action": "read",
                    "requestId": "req-1"
                }),
            )
            .expect("read");
        let req_token = read_req["request"]["requestToken"]
            .as_str()
            .unwrap()
            .to_owned();

        let resp = h
            .service
            .dispatch(
                "controlledThreadRequest",
                &json!({
                    "version": 2,
                    "operationId": op_id,
                    "threadId": "t-ctrl",
                    "action": "respond",
                    "requestId": "req-1",
                    "requestToken": req_token,
                    "response": { "optionId": "allow_once" }
                }),
            )
            .expect("respond");
        assert_eq!(resp["state"], "responded");

        let cancelled = h
            .service
            .dispatch(
                "controlThreadExecution",
                &json!({ "version": 2, "action": "cancel", "operationId": op_id }),
            )
            .expect("cancel");
        assert_eq!(cancelled["state"], "cancelled");
        assert_eq!(cancelled["confirmed"], true);

        // 2. Uncontrolled appThreadRequests + resolveThreadServerRequest
        h.service
            .dispatch("startThread", &gui_start_payload("t-app", "mock-acp", "hi"))
            .expect("start app thread");
        let h2 = h.backend.latest_handle();
        h2.sink.on_runtime_event(json!({
            "type": "request.opened",
            "requestId": "req-app-1",
            "requestType": "tool_call_approval",
            "payload": {
                "summary": "Allow tool?",
                "options": [{ "optionId": "allow_once", "label": "Allow" }]
            }
        }));
        let listed = h
            .service
            .dispatch(
                "appThreadRequests",
                &json!({
                    "version": 1,
                    "input": { "action": "list", "threadId": "t-app" }
                }),
            )
            .expect("list appThreadRequests");
        let token = listed["requests"][0]["requestToken"]
            .as_str()
            .unwrap()
            .to_owned();
        let replied = h
            .service
            .dispatch(
                "appThreadRequests",
                &json!({
                    "version": 1,
                    "input": {
                        "action": "reply",
                        "threadId": "t-app",
                        "requestId": "req-app-1",
                        "requestToken": token,
                        "reply": { "kind": "options", "optionIds": ["allow_once"] }
                    }
                }),
            )
            .expect("reply appThreadRequests");
        assert_eq!(replied, json!({ "action": "reply", "submitted": true }));

        // reserveThreadExecution prepare/cancel
        let res_op = Uuid::new_v4().to_string();
        let r_prep = h
            .service
            .dispatch(
                "reserveThreadExecution",
                &json!({
                    "version": 1,
                    "action": "prepare",
                    "operationId": res_op,
                    "threadId": "t-res"
                }),
            )
            .expect("reserve prepare");
        assert_eq!(r_prep["state"], "prepared");
        let r_cancel = h
            .service
            .dispatch(
                "reserveThreadExecution",
                &json!({
                    "version": 1,
                    "action": "cancel",
                    "operationId": res_op,
                    "threadId": "t-res"
                }),
            )
            .expect("reserve cancel");
        assert_eq!(r_cancel["state"], "cancelled");
        assert_eq!(r_cancel["confirmed"], true);
    }

    #[test]
    fn session_actions_voice_and_mcp_reload() {
        let h = Harness::new(vec![fake_manifest("mock-acp")]);
        h.service
            .dispatch("startThread", &gui_start_payload("t-act", "mock-acp", ""))
            .expect("start");
        let handle = h.backend.latest_handle();

        let actions = h
            .service
            .dispatch("listThreadSessionActions", &json!({ "threadId": "t-act" }))
            .expect("list actions");
        assert_eq!(actions["actions"].as_array().unwrap().len(), 2);

        let invoked = h
            .service
            .dispatch(
                "invokeThreadSessionAction",
                &json!({
                    "threadId": "t-act",
                    "actionId": "summarize",
                    "payload": { "limit": 5 }
                }),
            )
            .expect("invoke action");
        assert_eq!(invoked["ok"], true);

        let conn_id = Uuid::new_v4().to_string();
        let voice = h
            .service
            .dispatch(
                "connectThreadVoice",
                &json!({
                    "threadId": "t-act",
                    "connectionId": conn_id,
                    "offerSdp": "v=0\r\ns=offer\r\n",
                    "config": { "model": "test-model" }
                }),
            )
            .expect("connect voice");
        assert!(voice["answerSdp"].as_str().unwrap().contains("mock-answer"));

        h.service
            .dispatch(
                "disconnectThreadVoice",
                &json!({ "threadId": "t-act", "connectionId": conn_id }),
            )
            .expect("disconnect voice");

        h.service
            .dispatch("reloadAgentMcpServers", &json!({ "agentKind": "mock-acp" }))
            .expect("reload mcp");
        assert!(
            handle
                .calls()
                .iter()
                .any(|c| matches!(c, RecordedCall::ReloadMcp { .. }))
        );
    }

    #[test]
    fn subagent_subscribe_buffers_child_events_until_subscribed_or_parent_completes() {
        let h = Harness::new(vec![fake_manifest("mock-acp")]);
        h.service
            .dispatch("startThread", &gui_start_payload("t-sub", "mock-acp", ""))
            .expect("start");
        let handle = h.backend.latest_handle();
        let _ = h.drain_events();

        // Child event while unsubscribed is buffered
        handle.sink.on_runtime_event(json!({
            "type": "item.started",
            "itemId": "child-1",
            "parentItemId": "parent-1",
            "itemType": "tool_call"
        }));
        handle.sink.on_runtime_event(json!({
            "type": "content.delta",
            "itemId": "child-1",
            "stream": "assistant_text",
            "delta": "buffered-child"
        }));
        assert!(
            !h.drain_events()
                .iter()
                .any(|ev| ev.get("type") == Some(&json!("thread-runtime-events")))
        );

        let viewer = Uuid::new_v4().to_string();
        let sub = h
            .service
            .dispatch(
                "subagentSubscribe",
                &json!({
                    "threadId": "t-sub",
                    "parentItemId": "parent-1",
                    "viewerId": viewer
                }),
            )
            .expect("subscribe");
        assert_eq!(sub["history"], json!([]));
        assert_eq!(sub["leaseMs"], SUBAGENT_VIEWER_LEASE_MS);

        let flushed = h.drain_events();
        assert!(flushed.iter().any(|ev| {
            ev.get("type") == Some(&json!("thread-runtime-events"))
                && ev["events"].as_array().is_some_and(|arr| arr.len() == 2)
        }));

        // Unsubscribe, emit more buffered events, then complete parent -> auto-flushes
        h.service
            .dispatch(
                "subagentUnsubscribe",
                &json!({
                    "threadId": "t-sub",
                    "parentItemId": "parent-1",
                    "viewerId": viewer
                }),
            )
            .expect("unsubscribe");
        handle.sink.on_runtime_event(json!({
            "type": "item.started",
            "itemId": "child-2",
            "parentItemId": "parent-1",
            "itemType": "tool_call"
        }));
        assert!(
            !h.drain_events()
                .iter()
                .any(|ev| ev.get("type") == Some(&json!("thread-runtime-events")))
        );

        handle.sink.on_runtime_event(json!({
            "type": "item.completed",
            "itemId": "parent-1"
        }));
        let completed_flush = h.drain_events();
        assert!(completed_flush.iter().any(|ev| {
            ev.get("type") == Some(&json!("thread-runtime-events"))
                && ev["events"].as_array().is_some_and(|arr| {
                    arr.iter()
                        .any(|i| i.get("itemId") == Some(&json!("child-2")))
                        && arr
                            .iter()
                            .any(|i| i.get("itemId") == Some(&json!("parent-1")))
                })
        }));
    }

    #[cfg(unix)]
    #[test]
    fn accept_hook_event_validates_updates_registry_and_publishes_thread_state() {
        let h = Harness::new(vec![fake_manifest("mock-acp")]);
        h.service
            .dispatch(
                "startThread",
                &json!({
                    "threadId": "t-hook",
                    "projectLocation": { "kind": "posix", "path": "/tmp" },
                    "agentKind": "mock-cli",
                    "presentationMode": "terminal",
                    "commandOverride": "/bin/sh",
                    "argsOverride": ["-c", "sleep 2"],
                    "config": { "model": "auto" },
                    "prompt": "",
                    "initialSize": { "cols": 80, "rows": 24 }
                }),
            )
            .expect("start terminal");
        let _ = h.drain_events();

        let hook_body = json!({
            "protocolVersion": AGENT_EVENT_PROTOCOL_VERSION,
            "agentKind": "mock-cli",
            "pluginVersion": "1.0.0",
            "sessionId": "hook-sess-1",
            "threadId": "t-hook",
            "ts": 1_700_000_000_123u64,
            "intent": "session.turn_started"
        })
        .to_string();

        let ok = h
            .service
            .accept_hook_event(hook_body.as_bytes())
            .expect("accept hook");
        assert_eq!(ok, json!({ "ok": true }));
        let reg = h.registry.get("t-hook").expect("registry entry");
        assert_eq!(reg.status(), ThreadStatus::Working);
        assert_eq!(reg.attention(), ThreadAttention::Working);

        let events = h.drain_events();
        assert!(events.iter().any(|ev| {
            ev.get("type") == Some(&json!("thread-state"))
                && ev.get("threadId") == Some(&json!("t-hook"))
                && ev.get("status") == Some(&json!("working"))
                && ev.get("threadStatusSource") == Some(&json!("cli_hook"))
        }));

        // Old protocol version rejected with 426
        let old_body = json!({
            "protocolVersion": MIN_AGENT_EVENT_PROTOCOL_VERSION - 1,
            "agentKind": "mock-cli",
            "pluginVersion": "1.0.0",
            "threadId": "t-hook",
            "ts": 1_700_000_000_124u64,
            "intent": "session.turn_finished"
        })
        .to_string();
        let (status, err_body) = h
            .service
            .accept_hook_event(old_body.as_bytes())
            .expect_err("old protocol rejected");
        assert_eq!(status, 426);
        assert_eq!(err_body["error"], "upgrade_required");

        h.service.clean_shutdown();
        assert!(h.registry.is_empty());
    }

    #[test]
    fn start_thread_resolves_persisted_acp_generic_agent_instance_config() {
        let mut generic = fake_manifest("acp-generic");
        generic.binary = String::new();
        generic.acp_args = Vec::new();
        let h = Harness::new(vec![generic]);

        let settings_path = h._dir.path().join("settings.json");
        std::fs::write(
            &settings_path,
            serde_json::to_string(&json!({
                "$poracodeSettingsVersion": 5,
                "agentInstances": {
                    "fixture": {
                        "id": "fixture",
                        "driver": "acp-generic",
                        "displayName": "Structured Fixture",
                        "enabled": true,
                        "environment": {
                            "FROM_ENV": { "value": "1" },
                            "OVERRIDE_ME": { "value": "from-settings" }
                        },
                        "config": {
                            "binary": "/usr/local/bin/node",
                            "args": ["/path/to/fixture.mjs", "--acp"],
                            "env": {
                                "FROM_CFG": "2"
                            },
                            "cwd": "project",
                            "authMode": "none"
                        }
                    },
                    "disabled-fixture": {
                        "id": "disabled-fixture",
                        "driver": "acp-generic",
                        "enabled": false,
                        "config": {
                            "binary": "/usr/local/bin/node",
                            "args": []
                        }
                    }
                }
            }))
            .expect("serialize settings"),
        )
        .expect("write settings.json");

        h.service
            .dispatch(
                "startThread",
                &json!({
                    "threadId": "t-generic",
                    "projectLocation": { "kind": "posix", "path": "/tmp" },
                    "agentKind": "acp-generic:fixture",
                    "agentInstanceId": "fixture",
                    "presentationMode": "gui",
                    "env": { "OVERRIDE_ME": "from-payload" },
                    "config": { "model": "structured-load-model" },
                    "prompt": "hello",
                    "initialSize": { "cols": 80, "rows": 24 }
                }),
            )
            .expect("start acp-generic instance");

        let opened = h.backend.opened_configs();
        assert_eq!(opened.len(), 1);
        let cfg = &opened[0];
        assert_eq!(cfg.command_override.as_deref(), Some("/usr/local/bin/node"));
        assert_eq!(
            cfg.args_override.as_deref(),
            Some(&["/path/to/fixture.mjs".to_owned(), "--acp".to_owned()][..])
        );
        assert_eq!(cfg.env.get("FROM_ENV").map(String::as_str), Some("1"));
        assert_eq!(cfg.env.get("FROM_CFG").map(String::as_str), Some("2"));
        assert_eq!(
            cfg.env.get("OVERRIDE_ME").map(String::as_str),
            Some("from-payload")
        );
        assert_eq!(
            cfg.env.get("PORACODE_THREAD_ID").map(String::as_str),
            Some("t-generic")
        );

        let disabled_err = h
            .service
            .dispatch(
                "startThread",
                &json!({
                    "threadId": "t-generic-disabled",
                    "projectLocation": { "kind": "posix", "path": "/tmp" },
                    "agentKind": "acp-generic:disabled-fixture",
                    "agentInstanceId": "disabled-fixture",
                    "presentationMode": "gui",
                    "config": { "model": "structured-load-model" },
                    "prompt": "hello",
                    "initialSize": { "cols": 80, "rows": 24 }
                }),
            )
            .expect_err("disabled instance should fail");
        assert!(disabled_err.contains("disabled"), "{disabled_err}");

        h.service.clean_shutdown();
    }

    #[test]
    fn turn_completed_runtime_event_settles_before_hook_and_trailing_callback() {
        let h = Harness::new(vec![fake_manifest("mock-acp")]);
        h.service
            .dispatch(
                "startThread",
                &gui_start_payload("t-settle", "mock-acp", "turn 1"),
            )
            .expect("start");
        let handle = h.backend.latest_handle();
        assert_eq!(
            h.registry.get("t-settle").expect("working").status(),
            ThreadStatus::Working
        );

        // Runtime emits `turn.completed` before calling `sink.on_turn_completed`.
        handle.sink.on_runtime_event(json!({
            "type": "turn.completed",
            "threadId": "t-settle",
            "turnId": "turn-1",
            "state": "completed",
        }));
        assert_eq!(
            h.registry.get("t-settle").expect("idle").status(),
            ThreadStatus::Idle
        );

        // A subsequent hook turn transition arriving before the trailing callback
        // must not be clobbered back to Idle.
        let acceptance = HookCoordinator::new()
            .accept(
                json!({
                    "protocolVersion": 1,
                    "agentKind": "mock-acp",
                    "pluginVersion": "1.0.0",
                    "sessionId": "acp-sess-1",
                    "threadId": "t-settle",
                    "ts": 1_700_000_000_123u64,
                    "intent": "session.turn_started",
                })
                .to_string()
                .as_bytes(),
            )
            .expect("valid hook");
        h.service.observe_hook_acceptance(&acceptance);
        assert_eq!(
            h.registry.get("t-settle").expect("hook working").status(),
            ThreadStatus::Working
        );

        handle.sink.on_turn_completed("turn-1", Some("completed"));
        assert_eq!(
            h.registry.get("t-settle").expect("still working").status(),
            ThreadStatus::Working
        );

        h.service.clean_shutdown();
    }

    #[test]
    fn retained_terminals_evicts_least_recently_used_beyond_16_entries() {
        let make_snapshot = |idx: usize| RetainedTerminalSnapshot {
            generation: format!("gen-{idx}"),
            from_cursor: 0,
            to_cursor: idx,
            data: format!("scrollback-{idx}"),
            cols: 120,
            rows: 30,
            column_changes: Vec::new(),
        };

        let mut cache = RetainedTerminalCache::default();
        for i in 0..MAX_RETAINED_TERMINALS {
            cache.insert(format!("t-{i}"), make_snapshot(i));
        }
        assert_eq!(cache.len(), MAX_RETAINED_TERMINALS);

        // Reading t-0 promotes it to most-recently-used, making t-1 the LRU victim.
        assert_eq!(
            cache.get("t-0").map(|s| s.data.as_str()),
            Some("scrollback-0")
        );

        // Inserting a 17th entry evicts t-1 while retaining t-0 and t-16.
        cache.insert("t-16".to_owned(), make_snapshot(16));
        assert_eq!(cache.len(), MAX_RETAINED_TERMINALS);
        assert!(cache.contains_key("t-0"));
        assert!(!cache.contains_key("t-1"));
        assert!(cache.contains_key("t-16"));

        // Re-inserting an existing key updates it without growing past the cap.
        cache.insert("t-2".to_owned(), make_snapshot(200));
        assert_eq!(cache.len(), MAX_RETAINED_TERMINALS);
        assert_eq!(
            cache.get("t-2").map(|s| s.data.as_str()),
            Some("scrollback-200")
        );

        // Removing an entry shrinks the cache and allows another without eviction.
        assert!(cache.remove("t-2").is_some());
        assert_eq!(cache.len(), MAX_RETAINED_TERMINALS - 1);
        cache.insert("t-17".to_owned(), make_snapshot(17));
        assert_eq!(cache.len(), MAX_RETAINED_TERMINALS);
        assert!(cache.contains_key("t-0"));
        assert!(cache.contains_key("t-17"));
    }
}
