//! Remote-v3 WebSocket scoping, replay planning, and flow-control helpers
//! for `poracode-hostd`.
//!
//! Ready to plug into `native/hostd/src/ws.rs` and `native/hostd/src/events.rs`.
//! Mirrors the TypeScript Remote-v3 server semantics:
//! - [`REMOTELY_CONSUMED_EVENT_TYPES`] allowlist (`RemoteAccessServer.ts` /
//!   `protocolFacts.ts`) so desktop/internal-only events never leak to WS
//!   clients.
//! - [`ClientScope`] supporting `thread-item-interests` (`threadIds`),
//!   `git-state-interests` (`projectIds` and PR review-bundle interests), and
//!   `terminal-watch` (`threadId` + cursor resync via [`TerminalCursorSync`]).
//! - [`OutboundByteBudget`] bounded per-principal & global outbound frame/byte
//!   budget accounting (`outboundBudget.ts`).
//! - Generation-fenced [`ReplayWindow`] issuing `resync-required` ONLY when a
//!   client lags past ring capacity, misses an event, or crosses an epoch/seq
//!   boundary (`eventReplay.ts`).
//! - Inbound `terminal-input` / `interest-update` / `terminal-watch` validation
//!   helpers enforcing scopes and max payload limits.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

/// Maximum raw inbound WebSocket message size (16 MiB).
pub const MAX_WS_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
/// Maximum UTF-16 code units allowed in one `terminal-input` payload (`MAX_TERMINAL_WS_INPUT_CHARS`).
pub const MAX_TERMINAL_WS_INPUT_CHARS: usize = 65_536;
/// Maximum thread IDs accepted in one `thread-item-interests` message.
pub const MAX_THREAD_ITEM_INTERESTS: usize = 200;
/// Maximum interest entries accepted in one `git-state-interests` message.
pub const MAX_GIT_STATE_INTERESTS: usize = 500;
/// Maximum concurrent terminal watches per client connection.
pub const MAX_TERMINAL_WATCHES_PER_CLIENT: usize = 256;

/// Supported `terminal-watch` cursorSync protocol versions.
pub const TERMINAL_CURSOR_SYNC_VERSION: u32 = 1;
pub const TERMINAL_CURSOR_SYNC_V2_VERSION: u32 = 2;

/// Default per-socket outbound buffer cap (4 MiB).
pub const DEFAULT_MAX_WEBSOCKET_OUTBOUND_BUFFER_BYTES: usize = 4 * 1024 * 1024;
/// Frames at or above 64 KiB bypass permessage-deflate.
pub const MAX_COMPRESSED_FRAME_BYTES: usize = 64 * 1024;
/// Ground-truth transport reconciliation tolerance (8 KiB).
pub const OUTBOUND_RECONCILE_SLACK_BYTES: usize = 8 * 1024;

const DEFLATE_STORED_BLOCK_PAYLOAD_BYTES: usize = 65_535;
const DEFLATE_STORED_BLOCK_OVERHEAD_BYTES: usize = 5;
const DEFLATE_SYNC_FLUSH_OVERHEAD_BYTES: usize = 5;

/// Default replay buffer count limit (`EVENT_BUFFER_LIMIT` in `remoteAccessServerTypes.ts`).
pub const DEFAULT_REPLAY_EVENT_LIMIT: usize = 4_000;
/// Default replay buffer byte limit (8 MiB, `DEFAULT_EVENT_BUFFER_MAX_BYTES`).
pub const DEFAULT_REPLAY_BUFFER_MAX_BYTES: usize = 8 * 1024 * 1024;

/// Maximum terminals tracked by [`TerminalLiveDeliveryTracker`].
pub const MAX_TRACKED_TERMINALS: usize = 1_024;
/// Freshness window for unstreamed query replies (5 seconds).
pub const TERMINAL_UNSTREAMED_REPLY_WINDOW_MS: u64 = 5_000;

/// Minimum/maximum/default chunk & window bounds for cursor-sync v2 baselines.
pub const TERMINAL_BASELINE_CHUNK_MIN_BYTES: usize = 1_024;
pub const TERMINAL_BASELINE_CHUNK_MAX_BYTES: usize = 65_536;
pub const TERMINAL_BASELINE_CHUNK_DEFAULT_BYTES: usize = 8_192;
pub const TERMINAL_BASELINE_WINDOW_MIN_BYTES: usize = 1_024;
pub const TERMINAL_BASELINE_WINDOW_MAX_BYTES: usize = 262_144;
pub const TERMINAL_BASELINE_WINDOW_DEFAULT_BYTES: usize = 8_192;

const MAX_SAFE_INTEGER_U64: u64 = 9_007_199_254_740_991;

/// Exact Remote-v3 replayable broadcast event allowlist matching
/// `REMOTELY_CONSUMED_EVENT_TYPES` in `src/host/remote/RemoteAccessServer.ts`
/// and `REMOTE_REPLAYABLE_EVENT_TYPES` in `src/shared/remote/contract/protocolFacts.ts`.
pub const REMOTELY_CONSUMED_EVENT_TYPES: [&str; 19] = [
    "thread-runtime-event",
    "thread-runtime-events",
    "thread-runtime-events-multi",
    "thread-state",
    "thread-pending-steer",
    "thread-follow-up-queue",
    "thread-reset",
    "thread-scrollback-resync",
    "thread-stream-generation",
    "thread-exited",
    "agent-status-updated",
    "windows-agent-statuses",
    "wsl-agent-statuses",
    "remote-forge-activity",
    "remote-git-summaries",
    "remote-git-state",
    "remote-projects-changed",
    "remote-threads-changed",
    "remote-user-notification",
];

/// Desktop-internal event types that MUST NEVER leak onto the shared Remote-v3 WS stream.
pub const DESKTOP_INTERNAL_EVENT_TYPES: [&str; 13] = [
    "crossagent-routing-override-changed",
    "crossagent-selection-used",
    "experiment-judge-progress",
    "thread-voice",
    "thread-osc-notification",
    "thread-osc-shell",
    "agent-detected",
    "provider-usage",
    "provider-usage-all",
    "git-changed",
    "project-tree-changed",
    "lsp-message",
    "lsp-status",
];

/// Bulk runtime content event types scoped by `thread-item-interests`
/// (`isBulkRuntimeContentEvent` in `src/shared/liveEventInterests.ts`).
pub const BULK_RUNTIME_CONTENT_EVENT_TYPES: [&str; 4] = [
    "item.started",
    "item.updated",
    "item.completed",
    "content.delta",
];

const HEAVY_PR_FIELDS: [&str; 3] = ["diff", "files", "reviewThreads"];

/// Whether `event_type` is in [`REMOTELY_CONSUMED_EVENT_TYPES`].
#[inline]
pub fn is_remotely_consumed_event_type(event_type: &str) -> bool {
    REMOTELY_CONSUMED_EVENT_TYPES.contains(&event_type)
}

/// Whether `event` has a `type` in [`REMOTELY_CONSUMED_EVENT_TYPES`].
#[inline]
pub fn is_remotely_consumed_event(event: &Value) -> bool {
    event
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(is_remotely_consumed_event_type)
}

/// Whether `event_type` is a desktop-internal event that must never reach remote WS clients.
#[inline]
pub fn is_desktop_internal_event_type(event_type: &str) -> bool {
    DESKTOP_INTERNAL_EVENT_TYPES.contains(&event_type)
}

/// Whether a single runtime event is bulk transcript content that may be
/// withheld for threads outside a client's `thread-item-interests`.
#[inline]
pub fn is_bulk_runtime_content_event(runtime_event: &Value) -> bool {
    runtime_event
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|t| BULK_RUNTIME_CONTENT_EVENT_TYPES.contains(&t))
}

/// Git-state interest entry matching `GitStateInterest` in `src/shared/gitState.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum GitStateInterest {
    Target {
        #[serde(rename = "projectId")]
        project_id: String,
        #[serde(rename = "worktreePath", skip_serializing_if = "Option::is_none")]
        worktree_path: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
        #[serde(rename = "includePrDetails", skip_serializing_if = "Option::is_none")]
        include_pr_details: Option<bool>,
    },
    PullRequest {
        #[serde(rename = "projectId")]
        project_id: String,
        #[serde(rename = "prNumber")]
        pr_number: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
        #[serde(
            rename = "includeReviewBundle",
            skip_serializing_if = "Option::is_none"
        )]
        include_review_bundle: Option<bool>,
    },
    ProjectPullRequests {
        #[serde(rename = "projectId")]
        project_id: String,
    },
}

impl GitStateInterest {
    pub fn project_id(&self) -> &str {
        match self {
            Self::Target { project_id, .. }
            | Self::PullRequest { project_id, .. }
            | Self::ProjectPullRequests { project_id } => project_id.as_str(),
        }
    }

    pub fn validate(&self) -> Result<(), InboundValidationError> {
        if self.project_id().is_empty() {
            return Err(InboundValidationError::InvalidMessage {
                message: "Git interest requires a non-empty projectId.".to_owned(),
            });
        }
        match self {
            Self::Target {
                worktree_path,
                branch,
                ..
            } => {
                if worktree_path.as_deref().is_some_and(str::is_empty)
                    || branch.as_deref().is_some_and(str::is_empty)
                {
                    return Err(InboundValidationError::InvalidMessage {
                        message: "Optional target fields must be non-empty when present."
                            .to_owned(),
                    });
                }
            }
            Self::PullRequest {
                pr_number, branch, ..
            } => {
                if *pr_number == 0 || branch.as_deref().is_some_and(str::is_empty) {
                    return Err(InboundValidationError::InvalidMessage {
                        message: "Pull-request interest requires positive prNumber.".to_owned(),
                    });
                }
            }
            Self::ProjectPullRequests { .. } => {}
        }
        Ok(())
    }
}

/// Cursor-sync resume token for v2 baselines.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalResumeCursor {
    pub generation: String,
    pub cursor: u64,
}

/// Opt-in `cursorSync` configuration carried by `terminal-watch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCursorSyncRequest {
    pub version: u32,
    pub watch_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_chunk_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_window_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resume: Option<TerminalResumeCursor>,
}

impl TerminalCursorSyncRequest {
    pub fn validate(&self) -> Result<(), InboundValidationError> {
        if self.version == 0 || self.watch_id.is_empty() {
            return Err(InboundValidationError::InvalidMessage {
                message: "cursorSync requires positive version and non-empty watchId.".to_owned(),
            });
        }
        if self.max_chunk_bytes.is_some_and(|v| v == 0)
            || self.max_window_bytes.is_some_and(|v| v == 0)
        {
            return Err(InboundValidationError::InvalidMessage {
                message: "cursorSync byte bounds must be positive.".to_owned(),
            });
        }
        if let Some(resume) = &self.resume
            && (resume.generation.is_empty() || resume.cursor > MAX_SAFE_INTEGER_U64)
        {
            return Err(InboundValidationError::InvalidMessage {
                message: "cursorSync.resume is invalid.".to_owned(),
            });
        }
        Ok(())
    }
}

/// Whether `version` is a supported `cursorSync` version (`1` or `2`).
#[inline]
pub fn is_supported_terminal_cursor_sync_version(version: u32) -> bool {
    version == TERMINAL_CURSOR_SYNC_VERSION || version == TERMINAL_CURSOR_SYNC_V2_VERSION
}

/// Active reliable watch metadata registered for one `(connection, terminalId)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReliableTerminalWatch {
    pub version: u32,
    pub watch_id: String,
    pub epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StoredReliableWatch {
    version: u32,
    watch_id: String,
    epoch: u64,
    baseline: Option<(Option<String>, u64)>,
    pre_baseline_sent: Option<(String, u64)>,
}

/// Per-connection reliable (cursor-sync) watch registry (`TerminalCursorSyncRegistry`).
#[derive(Debug, Default)]
pub struct TerminalCursorSync {
    reliable: HashMap<String, HashMap<String, StoredReliableWatch>>,
    next_epoch: u64,
}

impl TerminalCursorSync {
    pub fn new() -> Self {
        Self {
            reliable: HashMap::new(),
            next_epoch: 1,
        }
    }

    /// Install or replace reliable watch state for `(connection_id, terminal_id)`.
    /// Returns the install `epoch` token.
    pub fn set_reliable(
        &mut self,
        connection_id: &str,
        terminal_id: &str,
        version: u32,
        watch_id: String,
    ) -> u64 {
        let epoch = self.next_epoch;
        self.next_epoch += 1;
        self.reliable
            .entry(connection_id.to_owned())
            .or_default()
            .insert(
                terminal_id.to_owned(),
                StoredReliableWatch {
                    version,
                    watch_id,
                    epoch,
                    baseline: None,
                    pre_baseline_sent: None,
                },
            );
        epoch
    }

    pub fn clear_reliable(&mut self, connection_id: &str, terminal_id: &str) {
        if let Some(by_terminal) = self.reliable.get_mut(connection_id) {
            by_terminal.remove(terminal_id);
            if by_terminal.is_empty() {
                self.reliable.remove(connection_id);
            }
        }
    }

    pub fn clear_reliable_if_match(
        &mut self,
        connection_id: &str,
        terminal_id: &str,
        watch_id: &str,
        epoch: u64,
    ) -> bool {
        if !self.is_current(connection_id, terminal_id, watch_id, epoch) {
            return false;
        }
        self.clear_reliable(connection_id, terminal_id);
        true
    }

    pub fn clear_connection(&mut self, connection_id: &str) {
        self.reliable.remove(connection_id);
    }

    pub fn clear_all(&mut self) {
        self.reliable.clear();
    }

    pub fn get_reliable(
        &self,
        connection_id: &str,
        terminal_id: &str,
    ) -> Option<ReliableTerminalWatch> {
        self.reliable
            .get(connection_id)?
            .get(terminal_id)
            .map(|entry| ReliableTerminalWatch {
                version: entry.version,
                watch_id: entry.watch_id.clone(),
                epoch: entry.epoch,
            })
    }

    pub fn is_current(
        &self,
        connection_id: &str,
        terminal_id: &str,
        watch_id: &str,
        epoch: u64,
    ) -> bool {
        self.reliable
            .get(connection_id)
            .and_then(|by_term| by_term.get(terminal_id))
            .is_some_and(|entry| entry.watch_id == watch_id && entry.epoch == epoch)
    }

    pub fn has_reliable_watcher(&self, connection_id: &str, terminal_id: &str) -> bool {
        self.reliable
            .get(connection_id)
            .is_some_and(|by_term| by_term.contains_key(terminal_id))
    }

    /// Record the baseline handed to this registration. Returns the highest
    /// pre-baseline live `toCursor` sent for the same generation if it exceeds
    /// the baseline's `toCursor`.
    pub fn mark_baseline(
        &mut self,
        connection_id: &str,
        terminal_id: &str,
        watch_id: &str,
        epoch: u64,
        generation: Option<String>,
        to_cursor: u64,
    ) -> Option<u64> {
        if !self.is_current(connection_id, terminal_id, watch_id, epoch) {
            return None;
        }
        let entry = self.reliable.get_mut(connection_id)?.get_mut(terminal_id)?;
        entry.baseline = Some((generation.clone(), to_cursor));
        let gen_str = generation.as_deref()?;
        if let Some((pre_gen, pre_cursor)) = &entry.pre_baseline_sent
            && pre_gen == gen_str
            && *pre_cursor > to_cursor
        {
            return Some(*pre_cursor);
        }
        None
    }

    /// Record that a cursor-tagged live frame ending at `to_cursor` was sent.
    /// Returns `true` when applied post-baseline (same generation, strictly past baseline).
    pub fn record_sent(
        &mut self,
        connection_id: &str,
        terminal_id: &str,
        generation: &str,
        to_cursor: u64,
    ) -> bool {
        let Some(entry) = self
            .reliable
            .get_mut(connection_id)
            .and_then(|by_term| by_term.get_mut(terminal_id))
        else {
            return false;
        };
        if let Some((base_gen, base_cursor)) = &entry.baseline {
            return base_gen.as_deref() == Some(generation) && to_cursor > *base_cursor;
        }
        match &mut entry.pre_baseline_sent {
            Some((pre_gen, pre_cursor)) if pre_gen == generation => {
                *pre_cursor = (*pre_cursor).max(to_cursor);
            }
            slot => {
                *slot = Some((generation.to_owned(), to_cursor));
            }
        }
        false
    }
}

/// Cursor-range append compatibility check (`canAppendTerminalCursorRange`).
/// Null generation is snapshot/replace-only and never append-compatible.
pub fn can_append_terminal_cursor_range(
    previous: Option<(Option<&str>, u64)>,
    next_generation: Option<&str>,
    next_from_cursor: u64,
) -> bool {
    let Some((prev_gen, prev_to_cursor)) = previous else {
        return true;
    };
    let (Some(p_gen), Some(n_gen)) = (prev_gen, next_generation) else {
        return false;
    };
    p_gen == n_gen && next_from_cursor == prev_to_cursor
}

/// Cursor-sync v2 resume decision (`resolveTerminalBaselineResume`).
pub fn resolve_terminal_baseline_resume(
    resume: Option<&TerminalResumeCursor>,
    generation: Option<&str>,
    from_cursor: u64,
    to_cursor: u64,
) -> (bool, u64) {
    let resume_served = match (resume, generation) {
        (Some(res), Some(generation_id)) => {
            res.generation == generation_id && from_cursor <= res.cursor && res.cursor <= to_cursor
        }
        _ => false,
    };
    let slice_from = if resume_served {
        resume.map_or(from_cursor, |r| r.cursor)
    } else {
        from_cursor
    };
    (resume_served, slice_from)
}

/// Build a `terminal-watch-result` frame (`buildTerminalWatchResultMessage`).
pub fn build_terminal_watch_result_message(
    terminal_id: &str,
    watch_id: &str,
    result: Value,
) -> Value {
    json!({
        "type": "terminal-watch-result",
        "id": terminal_id,
        "cursorSync": {
            "version": TERMINAL_CURSOR_SYNC_VERSION,
            "watchId": watch_id,
            "result": result,
        }
    })
}

/// Build a cursor-tagged `terminal-output` frame (`buildCursorTaggedTerminalOutput`).
pub fn build_cursor_tagged_terminal_output(
    terminal_id: &str,
    data: &str,
    watch_id: &str,
    generation: &str,
    to_cursor: u64,
    terminal_columns: Option<u32>,
) -> Value {
    let utf16_units = utf16_len(data) as u64;
    let from_cursor = to_cursor.saturating_sub(utf16_units);
    let mut cursor_sync = json!({
        "version": TERMINAL_CURSOR_SYNC_VERSION,
        "watchId": watch_id,
        "generation": generation,
        "fromCursor": from_cursor,
        "toCursor": to_cursor,
    });
    if let Some(cols) = terminal_columns
        && let Some(obj) = cursor_sync.as_object_mut()
    {
        obj.insert("terminalColumns".to_owned(), json!(cols));
    }
    json!({
        "type": "terminal-output",
        "id": terminal_id,
        "data": data,
        "cursorSync": cursor_sync,
    })
}

/// One baseline slice produced by [`slice_terminal_baseline_chunks`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BaselineSlice {
    pub from_cursor: u64,
    pub to_cursor: u64,
    pub data: String,
}

/// Slice a terminal baseline string into chunks whose JSON-escaped payload +
/// `envelope_overhead_bytes` stays within `budget_bytes`, without splitting
/// UTF-16 surrogate pairs.
pub fn slice_terminal_baseline_chunks(
    data: &str,
    from_cursor: u64,
    budget_bytes: usize,
    envelope_overhead_bytes: usize,
) -> Vec<BaselineSlice> {
    if data.is_empty() {
        return vec![BaselineSlice {
            from_cursor,
            to_cursor: from_cursor,
            data: String::new(),
        }];
    }
    let data_budget = budget_bytes.saturating_sub(envelope_overhead_bytes);
    if data_budget == 0 {
        return vec![BaselineSlice {
            from_cursor,
            to_cursor: from_cursor + utf16_len(data) as u64,
            data: data.to_owned(),
        }];
    }

    let mut chunks = Vec::new();
    let mut byte_pos = 0usize;
    let mut cursor = from_cursor;

    while byte_pos < data.len() {
        let remaining = &data[byte_pos..];
        let mut used_bytes = 0usize;
        let mut split_byte = 0usize;
        let mut chunk_utf16 = 0u64;

        for (idx, ch) in remaining.char_indices() {
            let escaped = json_escaped_char_bytes(ch);
            if idx > 0 && used_bytes + escaped > data_budget {
                break;
            }
            used_bytes += escaped;
            split_byte = idx + ch.len_utf8();
            chunk_utf16 += ch.len_utf16() as u64;
            if used_bytes >= data_budget {
                break;
            }
        }
        if split_byte == 0
            && let Some(ch) = remaining.chars().next()
        {
            split_byte = ch.len_utf8();
            chunk_utf16 = ch.len_utf16() as u64;
        }
        let slice_str = &remaining[..split_byte];
        chunks.push(BaselineSlice {
            from_cursor: cursor,
            to_cursor: cursor + chunk_utf16,
            data: slice_str.to_owned(),
        });
        cursor += chunk_utf16;
        byte_pos += split_byte;
    }

    chunks
}

fn json_escaped_char_bytes(ch: char) -> usize {
    let code = ch as u32;
    if code < 0x20 {
        match ch {
            '\x08' | '\x0c' | '\n' | '\r' | '\t' => 2,
            _ => 6,
        }
    } else if ch == '"' || ch == '\\' {
        2
    } else {
        ch.len_utf8()
    }
}

#[derive(Debug, Clone)]
struct DeliveryEntry {
    generation: String,
    observed_through: u64,
    delivered_through: u64,
    first_unstreamed_at: Option<Instant>,
}

/// Tracks per-terminal observed vs live-delivered output cursors for query-reply
/// suppression (`TerminalLiveDeliveryTracker` in `terminalLiveDelivery.ts`).
#[derive(Debug, Default)]
pub struct TerminalLiveDeliveryTracker {
    entries: HashMap<String, DeliveryEntry>,
    order: VecDeque<String>,
}

impl TerminalLiveDeliveryTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn observe_output(
        &mut self,
        terminal_id: &str,
        generation: &str,
        from_cursor: u64,
        to_cursor: u64,
        streamed_live: bool,
        now: Instant,
    ) {
        let same_gen = self
            .entries
            .get(terminal_id)
            .is_some_and(|e| e.generation == generation);
        if same_gen {
            self.order.retain(|id| id != terminal_id);
            self.order.push_back(terminal_id.to_owned());
        } else {
            self.order.retain(|id| id != terminal_id);
            self.order.push_back(terminal_id.to_owned());
            self.entries.insert(
                terminal_id.to_owned(),
                DeliveryEntry {
                    generation: generation.to_owned(),
                    observed_through: from_cursor,
                    delivered_through: from_cursor,
                    first_unstreamed_at: None,
                },
            );
            while self.entries.len() > MAX_TRACKED_TERMINALS {
                let Some(oldest) = self.order.pop_front() else {
                    break;
                };
                self.entries.remove(&oldest);
            }
        }

        let Some(entry) = self.entries.get_mut(terminal_id) else {
            return;
        };
        if from_cursor != entry.observed_through {
            entry.observed_through = entry.observed_through.max(to_cursor);
            entry.delivered_through = entry.observed_through;
            entry.first_unstreamed_at = None;
            return;
        }
        entry.observed_through = to_cursor;
        if streamed_live {
            entry.delivered_through = to_cursor;
            entry.first_unstreamed_at = None;
        } else if entry.first_unstreamed_at.is_none() && to_cursor > entry.delivered_through {
            entry.first_unstreamed_at = Some(now);
        }
    }

    pub fn replies_from_cursor(
        &self,
        terminal_id: &str,
        generation: Option<&str>,
        from_cursor: u64,
        to_cursor: u64,
        now: Instant,
    ) -> Option<u64> {
        let generation_id = generation?;
        let entry = self.entries.get(terminal_id)?;
        if entry.generation != generation_id {
            return None;
        }
        let start = from_cursor.max(entry.delivered_through);
        if start >= to_cursor {
            return None;
        }
        if let Some(since) = entry.first_unstreamed_at
            && now.saturating_duration_since(since)
                > Duration::from_millis(TERMINAL_UNSTREAMED_REPLY_WINDOW_MS)
        {
            return None;
        }
        Some(start)
    }

    pub fn mark_delivered(&mut self, terminal_id: &str, generation: &str, through_cursor: u64) {
        let Some(entry) = self.entries.get_mut(terminal_id) else {
            return;
        };
        if entry.generation != generation {
            return;
        }
        entry.delivered_through = entry.delivered_through.max(through_cursor);
        if entry.delivered_through >= entry.observed_through {
            entry.first_unstreamed_at = None;
        }
    }

    pub fn forget(&mut self, terminal_id: &str) {
        self.entries.remove(terminal_id);
        self.order.retain(|id| id != terminal_id);
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
    }
}

/// Scoped broadcast event plus optional `omittedRuntimeThreadIds` envelope metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopedBroadcast {
    pub event: Value,
    pub omitted_runtime_thread_ids: Vec<String>,
}

/// Per-connection Remote-v3 scoping state (`thread-item-interests`,
/// `git-state-interests`, and `terminal-watch` + `TerminalCursorSync`).
#[derive(Debug, Clone)]
pub struct ClientScope {
    pub connection_id: String,
    pub session_id: String,
    pub scopes: HashSet<String>,
    /// `None` = legacy client that never declared `thread-item-interests`
    /// (receives all threads' runtime events). `Some(set)` = scoped to `set`.
    item_interests: Option<HashSet<String>>,
    git_interests: Vec<GitStateInterest>,
    git_project_ids: HashSet<String>,
    terminal_watches: HashSet<String>,
    /// Optional per-terminal cursor-sync watch metadata mirrored on the connection.
    reliable_watches: HashMap<String, ReliableTerminalWatch>,
    next_watch_epoch: u64,
}

impl ClientScope {
    pub fn new(
        connection_id: impl Into<String>,
        session_id: impl Into<String>,
        scopes: HashSet<String>,
    ) -> Self {
        Self {
            connection_id: connection_id.into(),
            session_id: session_id.into(),
            scopes,
            item_interests: None,
            git_interests: Vec::new(),
            git_project_ids: HashSet::new(),
            terminal_watches: HashSet::new(),
            reliable_watches: HashMap::new(),
            next_watch_epoch: 1,
        }
    }

    pub fn has_scope(&self, scope: &str) -> bool {
        self.scopes.contains(scope)
    }

    /// Current `thread-item-interests` set (`None` means unscoped / legacy).
    pub fn item_interests(&self) -> Option<&HashSet<String>> {
        self.item_interests.as_ref()
    }

    /// Current `git-state-interests` entries.
    pub fn git_interests(&self) -> &[GitStateInterest] {
        &self.git_interests
    }

    /// Distinct project IDs derived from `git-state-interests`.
    pub fn git_project_ids(&self) -> &HashSet<String> {
        &self.git_project_ids
    }

    /// Currently watched terminal IDs (`terminal-watch`).
    pub fn terminal_watches(&self) -> &HashSet<String> {
        &self.terminal_watches
    }

    /// Update `thread-item-interests` (`threadIds`), enforcing `session:read`
    /// and [`MAX_THREAD_ITEM_INTERESTS`].
    pub fn update_item_interests(
        &mut self,
        thread_ids: Vec<String>,
    ) -> Result<(), InboundValidationError> {
        if !self.has_scope("session:read") {
            return Err(InboundValidationError::ForbiddenScope {
                required: "session:read",
                action: "thread-item-interests",
            });
        }
        if thread_ids.len() > MAX_THREAD_ITEM_INTERESTS {
            return Err(InboundValidationError::PayloadLimitExceeded {
                field: "threadIds",
                len: thread_ids.len(),
                max: MAX_THREAD_ITEM_INTERESTS,
            });
        }
        if thread_ids.iter().any(String::is_empty) {
            return Err(InboundValidationError::InvalidMessage {
                message: "threadIds entries must be non-empty.".to_owned(),
            });
        }
        self.item_interests = Some(thread_ids.into_iter().collect());
        Ok(())
    }

    /// Update `git-state-interests`, enforcing `session:read` and
    /// [`MAX_GIT_STATE_INTERESTS`].
    pub fn update_git_interests(
        &mut self,
        interests: Vec<GitStateInterest>,
    ) -> Result<(), InboundValidationError> {
        if !self.has_scope("session:read") {
            return Err(InboundValidationError::ForbiddenScope {
                required: "session:read",
                action: "git-state-interests",
            });
        }
        if interests.len() > MAX_GIT_STATE_INTERESTS {
            return Err(InboundValidationError::PayloadLimitExceeded {
                field: "interests",
                len: interests.len(),
                max: MAX_GIT_STATE_INTERESTS,
            });
        }
        let mut project_ids = HashSet::with_capacity(interests.len());
        for interest in &interests {
            interest.validate()?;
            project_ids.insert(interest.project_id().to_owned());
        }
        self.git_interests = interests;
        self.git_project_ids = project_ids;
        Ok(())
    }

    /// Convenience helper to scope git-state by project IDs directly.
    pub fn update_git_project_ids(
        &mut self,
        project_ids: Vec<String>,
    ) -> Result<(), InboundValidationError> {
        let interests = project_ids
            .into_iter()
            .map(|project_id| GitStateInterest::ProjectPullRequests { project_id })
            .collect();
        self.update_git_interests(interests)
    }

    /// Register a `terminal-watch` (legacy or `cursorSync`), enforcing
    /// `terminal:read`, [`MAX_TERMINAL_WATCHES_PER_CLIENT`], and supported
    /// `cursorSync` versions (`1` or `2`).
    pub fn watch_terminal(
        &mut self,
        thread_id: &str,
        cursor_sync: Option<TerminalCursorSyncRequest>,
        registry: Option<&mut TerminalCursorSync>,
    ) -> Result<Option<ReliableTerminalWatch>, InboundValidationError> {
        if thread_id.is_empty() {
            return Err(InboundValidationError::InvalidMessage {
                message: "terminal-watch requires non-empty id.".to_owned(),
            });
        }
        if let Some(req) = cursor_sync {
            req.validate()?;
            if !is_supported_terminal_cursor_sync_version(req.version) {
                // Replacement semantics: unsupported version clears any prior watch.
                self.terminal_watches.remove(thread_id);
                self.reliable_watches.remove(thread_id);
                if let Some(reg) = registry {
                    reg.clear_reliable(&self.connection_id, thread_id);
                }
                return Err(InboundValidationError::UnsupportedCursorSyncVersion {
                    version: req.version,
                });
            }
            if !self.has_scope("terminal:read") {
                return Err(InboundValidationError::ForbiddenScope {
                    required: "terminal:read",
                    action: "terminal-watch",
                });
            }
            if !self.terminal_watches.contains(thread_id)
                && self.terminal_watches.len() >= MAX_TERMINAL_WATCHES_PER_CLIENT
            {
                return Err(InboundValidationError::PayloadLimitExceeded {
                    field: "terminalWatches",
                    len: self.terminal_watches.len() + 1,
                    max: MAX_TERMINAL_WATCHES_PER_CLIENT,
                });
            }
            self.terminal_watches.insert(thread_id.to_owned());
            let epoch = if let Some(reg) = registry {
                reg.set_reliable(
                    &self.connection_id,
                    thread_id,
                    req.version,
                    req.watch_id.clone(),
                )
            } else {
                let e = self.next_watch_epoch;
                self.next_watch_epoch += 1;
                e
            };
            let watch = ReliableTerminalWatch {
                version: req.version,
                watch_id: req.watch_id,
                epoch,
            };
            self.reliable_watches
                .insert(thread_id.to_owned(), watch.clone());
            return Ok(Some(watch));
        }

        if !self.has_scope("terminal:read") {
            return Err(InboundValidationError::ForbiddenScope {
                required: "terminal:read",
                action: "terminal-watch",
            });
        }
        if !self.terminal_watches.contains(thread_id)
            && self.terminal_watches.len() >= MAX_TERMINAL_WATCHES_PER_CLIENT
        {
            return Err(InboundValidationError::PayloadLimitExceeded {
                field: "terminalWatches",
                len: self.terminal_watches.len() + 1,
                max: MAX_TERMINAL_WATCHES_PER_CLIENT,
            });
        }
        self.terminal_watches.insert(thread_id.to_owned());
        self.reliable_watches.remove(thread_id);
        if let Some(reg) = registry {
            reg.clear_reliable(&self.connection_id, thread_id);
        }
        Ok(None)
    }

    pub fn unwatch_terminal(&mut self, thread_id: &str, registry: Option<&mut TerminalCursorSync>) {
        self.terminal_watches.remove(thread_id);
        self.reliable_watches.remove(thread_id);
        if let Some(reg) = registry {
            reg.clear_reliable(&self.connection_id, thread_id);
        }
    }

    #[inline]
    pub fn watches_terminal(&self, thread_id: &str) -> bool {
        self.terminal_watches.contains(thread_id)
    }

    /// Filter and scope one candidate broadcast event for this connection.
    /// Returns `None` if the event type is not in [`REMOTELY_CONSUMED_EVENT_TYPES`]
    /// (preventing internal-only events from ever leaking to WS clients).
    pub fn scope_event(&self, event: &Value) -> Option<ScopedBroadcast> {
        if !is_remotely_consumed_event(event) {
            return None;
        }
        let item_scoped = filter_event_for_item_interests(event, self.item_interests.as_ref());
        let git_scoped = project_git_event_for_interests(&item_scoped.event, &self.git_interests);
        Some(ScopedBroadcast {
            event: git_scoped,
            omitted_runtime_thread_ids: item_scoped.omitted_runtime_thread_ids,
        })
    }
}

/// Filter live runtime transcript content per `thread-item-interests`
/// (`filterEventForItemInterests` + `runtimeContentOmissionMetadata`).
pub fn filter_event_for_item_interests(
    event: &Value,
    interests: Option<&HashSet<String>>,
) -> ScopedBroadcast {
    let Some(wanted_threads) = interests else {
        return ScopedBroadcast {
            event: event.clone(),
            omitted_runtime_thread_ids: Vec::new(),
        };
    };

    let Some(kind) = event.get("type").and_then(Value::as_str) else {
        return ScopedBroadcast {
            event: event.clone(),
            omitted_runtime_thread_ids: Vec::new(),
        };
    };

    match kind {
        "thread-runtime-event" => {
            let thread_id = event
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let Some(inner) = event.get("event") else {
                return ScopedBroadcast {
                    event: event.clone(),
                    omitted_runtime_thread_ids: Vec::new(),
                };
            };
            if !is_bulk_runtime_content_event(inner) || wanted_threads.contains(thread_id) {
                return ScopedBroadcast {
                    event: event.clone(),
                    omitted_runtime_thread_ids: Vec::new(),
                };
            }
            ScopedBroadcast {
                event: json!({
                    "type": "thread-runtime-events",
                    "threadId": thread_id,
                    "events": [],
                }),
                omitted_runtime_thread_ids: vec![thread_id.to_owned()],
            }
        }
        "thread-runtime-events" => {
            let thread_id = event
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if wanted_threads.contains(thread_id) {
                return ScopedBroadcast {
                    event: event.clone(),
                    omitted_runtime_thread_ids: Vec::new(),
                };
            }
            let Some(items) = event.get("events").and_then(Value::as_array) else {
                return ScopedBroadcast {
                    event: event.clone(),
                    omitted_runtime_thread_ids: Vec::new(),
                };
            };
            let kept: Vec<Value> = items
                .iter()
                .filter(|item| !is_bulk_runtime_content_event(item))
                .cloned()
                .collect();
            if kept.len() == items.len() {
                return ScopedBroadcast {
                    event: event.clone(),
                    omitted_runtime_thread_ids: Vec::new(),
                };
            }
            let mut next = event.clone();
            if let Some(obj) = next.as_object_mut() {
                obj.insert("events".to_owned(), Value::Array(kept));
            }
            ScopedBroadcast {
                event: next,
                omitted_runtime_thread_ids: vec![thread_id.to_owned()],
            }
        }
        "thread-runtime-events-multi" => {
            let Some(batches) = event.get("batches").and_then(Value::as_array) else {
                return ScopedBroadcast {
                    event: event.clone(),
                    omitted_runtime_thread_ids: Vec::new(),
                };
            };
            let mut changed = false;
            let mut omitted_threads = Vec::new();
            let mut next_batches = Vec::with_capacity(batches.len());
            for batch in batches {
                let thread_id = batch
                    .get("threadId")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let Some(items) = batch.get("events").and_then(Value::as_array) else {
                    next_batches.push(batch.clone());
                    continue;
                };
                if wanted_threads.contains(thread_id) {
                    next_batches.push(batch.clone());
                    continue;
                }
                let kept: Vec<Value> = items
                    .iter()
                    .filter(|item| !is_bulk_runtime_content_event(item))
                    .cloned()
                    .collect();
                if kept.len() < items.len() {
                    changed = true;
                    if !omitted_threads.iter().any(|t| t == thread_id) {
                        omitted_threads.push(thread_id.to_owned());
                    }
                    let mut next_batch = batch.clone();
                    if let Some(obj) = next_batch.as_object_mut() {
                        obj.insert("events".to_owned(), Value::Array(kept));
                    }
                    next_batches.push(next_batch);
                } else {
                    next_batches.push(batch.clone());
                }
            }
            if !changed {
                return ScopedBroadcast {
                    event: event.clone(),
                    omitted_runtime_thread_ids: Vec::new(),
                };
            }
            let mut next = event.clone();
            if let Some(obj) = next.as_object_mut() {
                obj.insert("batches".to_owned(), Value::Array(next_batches));
            }
            ScopedBroadcast {
                event: next,
                omitted_runtime_thread_ids: omitted_threads,
            }
        }
        _ => ScopedBroadcast {
            event: event.clone(),
            omitted_runtime_thread_ids: Vec::new(),
        },
    }
}

/// Project `remote-git-state` patches according to a connection's
/// `git-state-interests` (`projectGitStatePatchForInterests` in
/// `gitStateProjection.ts`), stripping heavy PR fields (`diff`, `files`,
/// `reviewThreads`) unless `includeReviewBundle: true` was declared for that PR.
pub fn project_git_event_for_interests(event: &Value, interests: &[GitStateInterest]) -> Value {
    if event.get("type").and_then(Value::as_str) != Some("remote-git-state") {
        return event.clone();
    }
    let Some(patch_obj) = event.get("patch").and_then(Value::as_object) else {
        return event.clone();
    };
    let Some(pull_requests) = patch_obj.get("pullRequests").and_then(Value::as_object) else {
        return event.clone();
    };

    // Match the length-prefixed project and PR suffix of gitState.ts pullRequestKey.
    let wanted_bundles: Vec<String> = interests
        .iter()
        .filter_map(|interest| match interest {
            GitStateInterest::PullRequest {
                project_id,
                pr_number,
                include_review_bundle: Some(true),
                ..
            } => Some(format!(
                "\0{}:{project_id}\0{}:{pr_number}",
                project_id.encode_utf16().count(),
                pr_number.to_string().len()
            )),
            _ => None,
        })
        .collect();

    let mut changed = false;
    let mut next_prs = Map::with_capacity(pull_requests.len());
    for (key, state_val) in pull_requests {
        let keep_bundle = wanted_bundles.iter().any(|suffix| key.ends_with(suffix));
        if keep_bundle {
            next_prs.insert(key.clone(), state_val.clone());
            continue;
        }
        if let Some(state_obj) = state_val.as_object() {
            let has_heavy = HEAVY_PR_FIELDS.iter().any(|f| state_obj.contains_key(*f));
            if has_heavy {
                changed = true;
                let mut stripped = state_obj.clone();
                for field in HEAVY_PR_FIELDS {
                    stripped.remove(field);
                }
                next_prs.insert(key.clone(), Value::Object(stripped));
                continue;
            }
        }
        next_prs.insert(key.clone(), state_val.clone());
    }

    if !changed {
        return event.clone();
    }
    let mut next_event = event.clone();
    if let Some(patch) = next_event.get_mut("patch").and_then(Value::as_object_mut) {
        patch.insert("pullRequests".to_owned(), Value::Object(next_prs));
    }
    next_event
}

/// Conservative encoded frame size in transport bytes (`outboundFrameBytes` in `outboundBudget.ts`).
pub fn outbound_frame_bytes(payload_bytes: usize, compress: bool) -> usize {
    if payload_bytes == 0 {
        return 0;
    }
    let header_bytes = if payload_bytes >= 65_536 {
        10
    } else if payload_bytes > 125 {
        4
    } else {
        2
    };
    if !compress {
        return payload_bytes + header_bytes;
    }
    let blocks = payload_bytes.div_ceil(DEFLATE_STORED_BLOCK_PAYLOAD_BYTES);
    let deflate_bytes =
        DEFLATE_SYNC_FLUSH_OVERHEAD_BYTES + blocks * DEFLATE_STORED_BLOCK_OVERHEAD_BYTES;
    payload_bytes + header_bytes + deflate_bytes
}

/// Limits enforced by [`OutboundByteBudget`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutboundBudgetLimits {
    pub max_queued_bytes_per_principal: usize,
    pub max_total_queued_bytes: usize,
}

impl Default for OutboundBudgetLimits {
    fn default() -> Self {
        Self {
            max_queued_bytes_per_principal: DEFAULT_MAX_WEBSOCKET_OUTBOUND_BUFFER_BYTES * 2,
            max_total_queued_bytes: DEFAULT_MAX_WEBSOCKET_OUTBOUND_BUFFER_BYTES * 8,
        }
    }
}

/// Reason a frame reservation was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BudgetRefusal {
    FrameExceedsBudget,
    ConnectionClosedOrEvicting,
    PrincipalBudgetExhausted { evicted_connections: Vec<String> },
    GlobalBudgetExhausted { evicted_connections: Vec<String> },
}

/// Result of admitting one frame into [`OutboundByteBudget`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboundReservation {
    pub ticket_id: u64,
    pub bytes: usize,
    pub evicted_connections: Vec<String>,
}

#[derive(Debug)]
struct BudgetAccount {
    connection_id: String,
    principal_id: String,
    queued_bytes: usize,
    tickets: HashMap<u64, usize>,
    closed: bool,
    evicting: bool,
}

/// Immediate aggregate per-principal and global outbound byte budget
/// (`OutboundByteBudget` in `src/host/remote/server/outboundBudget.ts`).
#[derive(Debug)]
pub struct OutboundByteBudget {
    limits: OutboundBudgetLimits,
    accounts: HashMap<String, BudgetAccount>,
    accounts_by_principal: HashMap<String, HashSet<String>>,
    principal_queued: HashMap<String, usize>,
    total_queued: usize,
    next_ticket_id: u64,
}

impl OutboundByteBudget {
    pub fn new(limits: OutboundBudgetLimits) -> Self {
        Self {
            limits,
            accounts: HashMap::new(),
            accounts_by_principal: HashMap::new(),
            principal_queued: HashMap::new(),
            total_queued: 0,
            next_ticket_id: 1,
        }
    }

    pub fn total_queued_bytes(&self) -> usize {
        self.total_queued
    }

    pub fn queued_bytes_for_principal(&self, principal_id: &str) -> usize {
        self.principal_queued
            .get(principal_id)
            .copied()
            .unwrap_or(0)
    }

    pub fn queued_bytes_for_connection(&self, connection_id: &str) -> usize {
        self.accounts
            .get(connection_id)
            .map_or(0, |acc| acc.queued_bytes)
    }

    pub fn is_evicting(&self, connection_id: &str) -> bool {
        self.accounts
            .get(connection_id)
            .is_some_and(|acc| acc.evicting)
    }

    /// Reserve `bytes` for one outbound frame to `connection_id` under `principal_id`.
    /// When the per-principal or global budget would be exceeded, congested
    /// victim connections are marked `evicting` and returned in `evicted_connections`
    /// so the caller closes them; their reserved bytes remain held until
    /// [`Self::release_reservation`] or [`Self::release_connection`].
    pub fn try_reserve(
        &mut self,
        connection_id: &str,
        principal_id: &str,
        bytes: usize,
    ) -> Result<OutboundReservation, BudgetRefusal> {
        if bytes == 0 {
            return Ok(OutboundReservation {
                ticket_id: 0,
                bytes: 0,
                evicted_connections: Vec::new(),
            });
        }
        if bytes > self.limits.max_queued_bytes_per_principal
            || bytes > self.limits.max_total_queued_bytes
        {
            return Err(BudgetRefusal::FrameExceedsBudget);
        }

        self.ensure_account(connection_id, principal_id);
        if self
            .accounts
            .get(connection_id)
            .is_none_or(|acc| acc.closed || acc.evicting)
        {
            return Err(BudgetRefusal::ConnectionClosedOrEvicting);
        }

        let mut evicted_connections = Vec::new();
        while self.queued_bytes_for_principal(principal_id) + bytes
            > self.limits.max_queued_bytes_per_principal
        {
            let Some(victim_id) = self.most_congested_account(principal_id) else {
                return Err(BudgetRefusal::PrincipalBudgetExhausted {
                    evicted_connections,
                });
            };
            let queued_before = self.queued_bytes_for_principal(principal_id);
            self.mark_evicting(&victim_id);
            evicted_connections.push(victim_id);
            if self
                .accounts
                .get(connection_id)
                .is_none_or(|acc| acc.closed || acc.evicting)
            {
                return Err(BudgetRefusal::PrincipalBudgetExhausted {
                    evicted_connections,
                });
            }
            if self.queued_bytes_for_principal(principal_id) == queued_before {
                return Err(BudgetRefusal::PrincipalBudgetExhausted {
                    evicted_connections,
                });
            }
        }

        while self.total_queued + bytes > self.limits.max_total_queued_bytes {
            let Some(victim_id) = self.largest_principal_victim() else {
                return Err(BudgetRefusal::GlobalBudgetExhausted {
                    evicted_connections,
                });
            };
            let total_before = self.total_queued;
            self.mark_evicting(&victim_id);
            evicted_connections.push(victim_id);
            if self
                .accounts
                .get(connection_id)
                .is_none_or(|acc| acc.closed || acc.evicting)
            {
                return Err(BudgetRefusal::GlobalBudgetExhausted {
                    evicted_connections,
                });
            }
            if self.total_queued == total_before {
                return Err(BudgetRefusal::GlobalBudgetExhausted {
                    evicted_connections,
                });
            }
        }

        let ticket_id = self.next_ticket_id;
        self.next_ticket_id += 1;
        if let Some(account) = self.accounts.get_mut(connection_id) {
            account.tickets.insert(ticket_id, bytes);
            account.queued_bytes += bytes;
        }
        *self
            .principal_queued
            .entry(principal_id.to_owned())
            .or_insert(0) += bytes;
        self.total_queued += bytes;

        Ok(OutboundReservation {
            ticket_id,
            bytes,
            evicted_connections,
        })
    }

    /// Release one completed frame reservation when its socket write finishes.
    pub fn release_reservation(&mut self, connection_id: &str, ticket_id: u64) -> bool {
        if ticket_id == 0 {
            return false;
        }
        let Some(account) = self.accounts.get_mut(connection_id) else {
            return false;
        };
        let Some(bytes) = account.tickets.remove(&ticket_id) else {
            return false;
        };
        account.queued_bytes = account.queued_bytes.saturating_sub(bytes);
        let principal_id = account.principal_id.clone();
        self.subtract_principal_bytes(&principal_id, bytes);
        self.total_queued = self.total_queued.saturating_sub(bytes);
        true
    }

    /// Drop every reservation held by `connection_id` once the socket closes.
    pub fn release_connection(&mut self, connection_id: &str) {
        let Some(mut account) = self.accounts.remove(connection_id) else {
            return;
        };
        account.closed = true;
        if let Some(set) = self.accounts_by_principal.get_mut(&account.principal_id) {
            set.remove(connection_id);
            if set.is_empty() {
                self.accounts_by_principal.remove(&account.principal_id);
            }
        }
        let remaining = account.queued_bytes;
        if remaining > 0 {
            self.subtract_principal_bytes(&account.principal_id, remaining);
            self.total_queued = self.total_queued.saturating_sub(remaining);
        }
    }

    fn ensure_account(&mut self, connection_id: &str, principal_id: &str) {
        if self.accounts.contains_key(connection_id) {
            return;
        }
        self.accounts.insert(
            connection_id.to_owned(),
            BudgetAccount {
                connection_id: connection_id.to_owned(),
                principal_id: principal_id.to_owned(),
                queued_bytes: 0,
                tickets: HashMap::new(),
                closed: false,
                evicting: false,
            },
        );
        self.accounts_by_principal
            .entry(principal_id.to_owned())
            .or_default()
            .insert(connection_id.to_owned());
    }

    fn mark_evicting(&mut self, connection_id: &str) {
        if let Some(account) = self.accounts.get_mut(connection_id) {
            account.evicting = true;
        }
    }

    fn most_congested_account(&self, principal_id: &str) -> Option<String> {
        let conn_ids = self.accounts_by_principal.get(principal_id)?;
        let mut best: Option<(&BudgetAccount, usize)> = None;
        for conn_id in conn_ids {
            let Some(acc) = self.accounts.get(conn_id) else {
                continue;
            };
            if acc.closed || acc.evicting || acc.queued_bytes == 0 {
                continue;
            }
            if best.is_none_or(|(_, best_bytes)| acc.queued_bytes > best_bytes) {
                best = Some((acc, acc.queued_bytes));
            }
        }
        best.map(|(acc, _)| acc.connection_id.clone())
    }

    fn largest_principal_victim(&self) -> Option<String> {
        let mut largest_principal: Option<&str> = None;
        let mut largest_bytes = 0usize;
        for (principal_id, &bytes) in &self.principal_queued {
            if bytes > largest_bytes {
                largest_bytes = bytes;
                largest_principal = Some(principal_id.as_str());
            }
        }
        largest_principal.and_then(|p| self.most_congested_account(p))
    }

    fn subtract_principal_bytes(&mut self, principal_id: &str, bytes: usize) {
        if let Some(entry) = self.principal_queued.get_mut(principal_id) {
            *entry = entry.saturating_sub(bytes);
            if *entry == 0 {
                self.principal_queued.remove(principal_id);
            }
        }
    }
}

/// Reason a reconnecting or lagging client requires a full snapshot resync.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResyncReason {
    MissingEpoch,
    EpochMismatch,
    SeqAhead,
    SeqEvicted,
    MissedEvent,
}

impl ResyncReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MissingEpoch => "missing_epoch",
            Self::EpochMismatch => "epoch_mismatch",
            Self::SeqAhead => "seq_ahead",
            Self::SeqEvicted => "seq_evicted",
            Self::MissedEvent => "missed_event",
        }
    }
}

/// One retained entry in [`ReplayWindow`].
#[derive(Debug, Clone)]
pub struct ReplayEntry {
    pub seq: u64,
    pub event: Value,
    pub bytes: usize,
}

/// Outcome of planning replay for a client resume cursor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplayOutcome {
    /// Ordered scoped frames ready to transmit (`{"type":"event",...}`).
    Replay(Vec<Value>),
    /// The client lagged past ring capacity, missed an event, or presented an
    /// incompatible epoch/seq; emit one `resync-required` frame.
    ResyncRequired {
        seq: u64,
        epoch: String,
        reason: ResyncReason,
    },
}

/// Generation-fenced bounded replay window (`EventBus` / `eventReplay.ts`).
///
/// Only events in [`REMOTELY_CONSUMED_EVENT_TYPES`] enter the window; internal
/// events are filtered out BEFORE assigning a sequence number so clients never
/// see gaps or spurious `resync-required` frames.
#[derive(Debug)]
pub struct ReplayWindow {
    epoch: String,
    head_seq: u64,
    max_entries: usize,
    max_bytes: usize,
    total_bytes: usize,
    entries: VecDeque<ReplayEntry>,
}

impl ReplayWindow {
    pub fn new(epoch: impl Into<String>, max_entries: usize, max_bytes: usize) -> Self {
        Self {
            epoch: epoch.into(),
            head_seq: 0,
            max_entries: max_entries.max(1),
            max_bytes: max_bytes.max(1),
            total_bytes: 0,
            entries: VecDeque::new(),
        }
    }

    pub fn with_defaults(epoch: impl Into<String>) -> Self {
        Self::new(
            epoch,
            DEFAULT_REPLAY_EVENT_LIMIT,
            DEFAULT_REPLAY_BUFFER_MAX_BYTES,
        )
    }

    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    pub fn head_seq(&self) -> u64 {
        self.head_seq
    }

    pub fn oldest_seq(&self) -> u64 {
        self.entries
            .front()
            .map_or(self.head_seq + 1, |entry| entry.seq)
    }

    pub fn retained_len(&self) -> usize {
        self.entries.len()
    }

    /// Push a remotely-consumed event into the replay window, advancing `head_seq`.
    /// Returns `None` without advancing `head_seq` if the event is internal-only
    /// (not in [`REMOTELY_CONSUMED_EVENT_TYPES`]).
    pub fn push(&mut self, event: Value) -> Option<u64> {
        if !is_remotely_consumed_event(&event) {
            return None;
        }
        let bytes = serde_json::to_vec(&event).map_or(0, |buf| buf.len());
        self.head_seq += 1;
        let seq = self.head_seq;
        self.entries.push_back(ReplayEntry { seq, event, bytes });
        self.total_bytes += bytes;

        while self.entries.len() > self.max_entries {
            if let Some(dropped) = self.entries.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(dropped.bytes);
            }
        }
        // Never empty the buffer completely on a single oversized entry if more than 1 exists.
        while self.entries.len() > 1 && self.total_bytes > self.max_bytes {
            if let Some(dropped) = self.entries.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(dropped.bytes);
            }
        }
        Some(seq)
    }

    /// Advance `head_seq` without buffering an undeliverable oversized entry,
    /// forcing lagging or reconnecting clients across this seq to `resync-required`.
    pub fn record_undeliverable_gap(&mut self) -> u64 {
        self.head_seq += 1;
        self.head_seq
    }

    /// Compute the replay plan for a connection declaring `after_seq` and
    /// `declared_epoch`, scoped to `scope`.
    ///
    /// Emits `ResyncRequired` ONLY when:
    /// - `after_seq > 0` without `declared_epoch` (`MissingEpoch`),
    /// - `declared_epoch != self.epoch` (`EpochMismatch`),
    /// - `after_seq > self.head_seq` (`SeqAhead`),
    /// - `after_seq + 1 < oldest_seq` (`SeqEvicted` — lagged past ring capacity), or
    /// - an entry inside `(after_seq ..= head_seq)` is non-contiguous (`MissedEvent`).
    pub fn plan_replay(
        &self,
        after_seq: Option<u64>,
        declared_epoch: Option<&str>,
        scope: &ClientScope,
    ) -> ReplayOutcome {
        let Some(after) = after_seq else {
            return ReplayOutcome::Replay(Vec::new());
        };
        if after > 0 && declared_epoch.is_none() {
            return ReplayOutcome::ResyncRequired {
                seq: self.head_seq,
                epoch: self.epoch.clone(),
                reason: ResyncReason::MissingEpoch,
            };
        }
        if let Some(declared) = declared_epoch
            && declared != self.epoch
        {
            return ReplayOutcome::ResyncRequired {
                seq: self.head_seq,
                epoch: self.epoch.clone(),
                reason: ResyncReason::EpochMismatch,
            };
        }
        if after > self.head_seq {
            return ReplayOutcome::ResyncRequired {
                seq: self.head_seq,
                epoch: self.epoch.clone(),
                reason: ResyncReason::SeqAhead,
            };
        }
        if after == self.head_seq {
            return ReplayOutcome::Replay(Vec::new());
        }
        let oldest = self.oldest_seq();
        if after + 1 < oldest {
            return ReplayOutcome::ResyncRequired {
                seq: self.head_seq,
                epoch: self.epoch.clone(),
                reason: ResyncReason::SeqEvicted,
            };
        }

        let mut expected_seq = after + 1;
        let mut frames = Vec::new();
        for entry in &self.entries {
            if entry.seq <= after {
                continue;
            }
            if entry.seq != expected_seq {
                return ReplayOutcome::ResyncRequired {
                    seq: self.head_seq,
                    epoch: self.epoch.clone(),
                    reason: ResyncReason::MissedEvent,
                };
            }
            if let Some(scoped) = scope.scope_event(&entry.event) {
                let mut frame = json!({
                    "type": "event",
                    "seq": entry.seq,
                    "space": "loopback",
                    "event": scoped.event,
                });
                if !scoped.omitted_runtime_thread_ids.is_empty()
                    && let Some(obj) = frame.as_object_mut()
                {
                    obj.insert(
                        "omittedRuntimeThreadIds".to_owned(),
                        json!(scoped.omitted_runtime_thread_ids),
                    );
                }
                frames.push(frame);
            }
            expected_seq += 1;
        }
        if expected_seq <= self.head_seq {
            return ReplayOutcome::ResyncRequired {
                seq: self.head_seq,
                epoch: self.epoch.clone(),
                reason: ResyncReason::MissedEvent,
            };
        }
        ReplayOutcome::Replay(frames)
    }

    /// Detect a live delivery gap or generation change when forwarding an event.
    pub fn check_live_continuity(
        &self,
        last_sent_seq: u64,
        next_seq: u64,
        client_epoch: &str,
    ) -> Option<Value> {
        if client_epoch != self.epoch {
            return Some(json!({
                "type": "resync-required",
                "seq": self.head_seq,
                "epoch": self.epoch,
                "reason": ResyncReason::EpochMismatch.as_str(),
            }));
        }
        if next_seq > last_sent_seq + 1 {
            return Some(json!({
                "type": "resync-required",
                "seq": self.head_seq,
                "epoch": self.epoch,
                "reason": ResyncReason::MissedEvent.as_str(),
            }));
        }
        None
    }
}

/// Validated inbound client WebSocket message.
#[derive(Debug, Clone, PartialEq)]
pub enum InboundWsMessage {
    BrowserWatch,
    BrowserUnwatch,
    BrowserInput(Value),
    VisionWatch {
        thread_id: String,
        watch_id: String,
    },
    VisionUnwatch {
        watch_id: String,
    },
    CrossHostReadResult(Value),
    Ping {
        id: Option<String>,
        sent_at: Option<Value>,
    },
    ThreadItemInterests {
        thread_ids: Vec<String>,
    },
    GitStateInterests {
        interests: Vec<GitStateInterest>,
    },
    TerminalWatch {
        id: String,
        cursor_sync: Option<TerminalCursorSyncRequest>,
    },
    TerminalUnwatch {
        id: String,
    },
    TerminalInput {
        id: String,
        data: String,
    },
    TerminalWatchBaselineAck {
        id: String,
        watch_id: String,
        through_cursor: u64,
    },
}

/// Validation error for inbound WS frames.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InboundValidationError {
    MessageTooLarge {
        bytes: usize,
        max_bytes: usize,
    },
    InvalidJson,
    InvalidMessage {
        message: String,
    },
    PayloadLimitExceeded {
        field: &'static str,
        len: usize,
        max: usize,
    },
    ForbiddenScope {
        required: &'static str,
        action: &'static str,
    },
    UnsupportedCursorSyncVersion {
        version: u32,
    },
}

impl InboundValidationError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::MessageTooLarge { .. } => "message_too_large",
            Self::InvalidJson | Self::InvalidMessage { .. } => "invalid_message",
            Self::PayloadLimitExceeded { .. } => "payload_limit_exceeded",
            Self::ForbiddenScope { .. } => "scope_denied",
            Self::UnsupportedCursorSyncVersion { .. } => "unsupported_version",
        }
    }
}

impl fmt::Display for InboundValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MessageTooLarge { bytes, max_bytes } => {
                write!(
                    f,
                    "WebSocket message {bytes} bytes exceeds cap {max_bytes}."
                )
            }
            Self::InvalidJson => f.write_str("WebSocket payload is not valid JSON object."),
            Self::InvalidMessage { message } => f.write_str(message),
            Self::PayloadLimitExceeded { field, len, max } => {
                write!(f, "Field '{field}' length {len} exceeds maximum {max}.")
            }
            Self::ForbiddenScope { required, action } => {
                write!(f, "Action '{action}' requires scope '{required}'.")
            }
            Self::UnsupportedCursorSyncVersion { version } => {
                write!(f, "Unsupported terminal cursorSync version {version}.")
            }
        }
    }
}

impl std::error::Error for InboundValidationError {}

/// Parse and validate one inbound client WebSocket payload against size caps
/// and `scopes` (`session:read`, `session:operate` / `terminal:operate`,
/// `terminal:read`).
pub fn validate_inbound_ws_message(
    raw_bytes: &[u8],
    scopes: &HashSet<String>,
) -> Result<InboundWsMessage, InboundValidationError> {
    if raw_bytes.len() > MAX_WS_MESSAGE_BYTES {
        return Err(InboundValidationError::MessageTooLarge {
            bytes: raw_bytes.len(),
            max_bytes: MAX_WS_MESSAGE_BYTES,
        });
    }
    let parsed: Value =
        serde_json::from_slice(raw_bytes).map_err(|_| InboundValidationError::InvalidJson)?;
    let Some(obj) = parsed.as_object() else {
        return Err(InboundValidationError::InvalidJson);
    };
    let Some(kind) = obj.get("type").and_then(Value::as_str) else {
        return Err(InboundValidationError::InvalidMessage {
            message: "WebSocket message missing 'type' field.".to_owned(),
        });
    };

    match kind {
        "ping" => {
            let id = match obj.get("id") {
                None => None,
                Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
                Some(_) => {
                    return Err(InboundValidationError::InvalidMessage {
                        message: "ping.id must be a non-empty string.".to_owned(),
                    });
                }
            };
            let sent_at = match obj.get("sentAt") {
                None => None,
                Some(v) if v.is_number() => Some(v.clone()),
                Some(_) => {
                    return Err(InboundValidationError::InvalidMessage {
                        message: "ping.sentAt must be a number.".to_owned(),
                    });
                }
            };
            Ok(InboundWsMessage::Ping { id, sent_at })
        }
        "browser-watch"
        | "browser-unwatch"
        | "browser-input"
        | "agent-vision-watch"
        | "agent-vision-unwatch"
        | "cross-host-read-result" => {
            let (required, action) = match kind {
                "browser-input" => ("session:operate", "browser-input"),
                "cross-host-read-result" => ("session:operate", "cross-host-read-result"),
                "browser-watch" => ("session:read", "browser-watch"),
                "browser-unwatch" => ("session:read", "browser-unwatch"),
                "agent-vision-watch" => ("session:read", "agent-vision-watch"),
                _ => ("session:read", "agent-vision-unwatch"),
            };
            if !scopes.contains(required) {
                return Err(InboundValidationError::ForbiddenScope { required, action });
            }
            if !crate::managed_listener::ws::valid_message(kind, &parsed) {
                return Err(InboundValidationError::InvalidMessage {
                    message: format!("Invalid {kind} payload."),
                });
            }
            Ok(match kind {
                "browser-watch" => InboundWsMessage::BrowserWatch,
                "browser-unwatch" => InboundWsMessage::BrowserUnwatch,
                "browser-input" => InboundWsMessage::BrowserInput(parsed["input"].clone()),
                "agent-vision-watch" => InboundWsMessage::VisionWatch {
                    thread_id: non_empty_str(obj, "threadId")?,
                    watch_id: non_empty_str(obj, "watchId")?,
                },
                "agent-vision-unwatch" => InboundWsMessage::VisionUnwatch {
                    watch_id: non_empty_str(obj, "watchId")?,
                },
                _ => InboundWsMessage::CrossHostReadResult(parsed),
            })
        }
        "thread-item-interests" => validate_thread_item_interests(obj, scopes),
        "git-state-interests" => validate_git_state_interests(obj, scopes),
        "terminal-watch" => validate_terminal_watch(obj, scopes),
        "terminal-unwatch" => {
            let id = non_empty_str(obj, "id")?;
            Ok(InboundWsMessage::TerminalUnwatch { id })
        }
        "terminal-input" => validate_terminal_input(obj, scopes),
        "terminal-watch-baseline-ack" => validate_terminal_baseline_ack(obj),
        other => Err(InboundValidationError::InvalidMessage {
            message: format!("Unsupported WebSocket message type '{other}'."),
        }),
    }
}

/// Validate `thread-item-interests` (`session:read` scope, max 200 non-empty IDs).
pub fn validate_thread_item_interests(
    obj: &Map<String, Value>,
    scopes: &HashSet<String>,
) -> Result<InboundWsMessage, InboundValidationError> {
    if !scopes.contains("session:read") {
        return Err(InboundValidationError::ForbiddenScope {
            required: "session:read",
            action: "thread-item-interests",
        });
    }
    let Some(arr) = obj.get("threadIds").and_then(Value::as_array) else {
        return Err(InboundValidationError::InvalidMessage {
            message: "thread-item-interests requires threadIds array.".to_owned(),
        });
    };
    if arr.len() > MAX_THREAD_ITEM_INTERESTS {
        return Err(InboundValidationError::PayloadLimitExceeded {
            field: "threadIds",
            len: arr.len(),
            max: MAX_THREAD_ITEM_INTERESTS,
        });
    }
    let mut thread_ids = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(id) = item.as_str().filter(|s| !s.is_empty()) else {
            return Err(InboundValidationError::InvalidMessage {
                message: "threadIds entries must be non-empty strings.".to_owned(),
            });
        };
        thread_ids.push(id.to_owned());
    }
    Ok(InboundWsMessage::ThreadItemInterests { thread_ids })
}

/// Validate `git-state-interests` (`session:read` scope, max 500 entries).
pub fn validate_git_state_interests(
    obj: &Map<String, Value>,
    scopes: &HashSet<String>,
) -> Result<InboundWsMessage, InboundValidationError> {
    if !scopes.contains("session:read") {
        return Err(InboundValidationError::ForbiddenScope {
            required: "session:read",
            action: "git-state-interests",
        });
    }
    let Some(arr) = obj.get("interests").and_then(Value::as_array) else {
        return Err(InboundValidationError::InvalidMessage {
            message: "git-state-interests requires interests array.".to_owned(),
        });
    };
    if arr.len() > MAX_GIT_STATE_INTERESTS {
        return Err(InboundValidationError::PayloadLimitExceeded {
            field: "interests",
            len: arr.len(),
            max: MAX_GIT_STATE_INTERESTS,
        });
    }
    let mut interests = Vec::with_capacity(arr.len());
    for item in arr {
        let parsed: GitStateInterest = serde_json::from_value(item.clone()).map_err(|_| {
            InboundValidationError::InvalidMessage {
                message: "Invalid git-state-interests entry.".to_owned(),
            }
        })?;
        parsed.validate()?;
        interests.push(parsed);
    }
    Ok(InboundWsMessage::GitStateInterests { interests })
}

/// Validate `terminal-watch` (`terminal:read` scope + optional `cursorSync`).
pub fn validate_terminal_watch(
    obj: &Map<String, Value>,
    scopes: &HashSet<String>,
) -> Result<InboundWsMessage, InboundValidationError> {
    if !scopes.contains("terminal:read") {
        return Err(InboundValidationError::ForbiddenScope {
            required: "terminal:read",
            action: "terminal-watch",
        });
    }
    let id = non_empty_str(obj, "id")?;
    let cursor_sync =
        match obj.get("cursorSync") {
            None => None,
            Some(raw) => {
                let parsed: TerminalCursorSyncRequest = serde_json::from_value(raw.clone())
                    .map_err(|_| InboundValidationError::InvalidMessage {
                        message: "Invalid cursorSync object on terminal-watch.".to_owned(),
                    })?;
                parsed.validate()?;
                Some(parsed)
            }
        };
    Ok(InboundWsMessage::TerminalWatch { id, cursor_sync })
}

/// Validate `terminal-input`: it needs `terminal:operate`, like the HTTP
/// `terminal-write` route, and obeys [`MAX_TERMINAL_WS_INPUT_CHARS`] UTF-16 limit.
pub fn validate_terminal_input(
    obj: &Map<String, Value>,
    scopes: &HashSet<String>,
) -> Result<InboundWsMessage, InboundValidationError> {
    if !scopes.contains("terminal:operate") {
        return Err(InboundValidationError::ForbiddenScope {
            required: "terminal:operate",
            action: "terminal-input",
        });
    }
    let id = non_empty_str(obj, "id")?;
    let data = non_empty_str(obj, "data")?;
    let data_len = utf16_len(&data);
    if data_len > MAX_TERMINAL_WS_INPUT_CHARS {
        return Err(InboundValidationError::PayloadLimitExceeded {
            field: "data",
            len: data_len,
            max: MAX_TERMINAL_WS_INPUT_CHARS,
        });
    }
    Ok(InboundWsMessage::TerminalInput { id, data })
}

fn validate_terminal_baseline_ack(
    obj: &Map<String, Value>,
) -> Result<InboundWsMessage, InboundValidationError> {
    let id = non_empty_str(obj, "id")?;
    let Some(cs) = obj.get("cursorSync").and_then(Value::as_object) else {
        return Err(InboundValidationError::InvalidMessage {
            message: "terminal-watch-baseline-ack requires cursorSync.".to_owned(),
        });
    };
    if cs.get("version").and_then(Value::as_u64) != Some(u64::from(TERMINAL_CURSOR_SYNC_V2_VERSION))
    {
        return Err(InboundValidationError::InvalidMessage {
            message: "terminal-watch-baseline-ack requires cursorSync.version == 2.".to_owned(),
        });
    }
    let watch_id = non_empty_str(cs, "watchId")?;
    let Some(through_cursor) = cs
        .get("throughCursor")
        .and_then(Value::as_u64)
        .filter(|c| *c <= MAX_SAFE_INTEGER_U64)
    else {
        return Err(InboundValidationError::InvalidMessage {
            message: "Invalid throughCursor on terminal-watch-baseline-ack.".to_owned(),
        });
    };
    Ok(InboundWsMessage::TerminalWatchBaselineAck {
        id,
        watch_id,
        through_cursor,
    })
}

fn non_empty_str(obj: &Map<String, Value>, key: &str) -> Result<String, InboundValidationError> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| InboundValidationError::InvalidMessage {
            message: format!("Field '{key}' must be a non-empty string."),
        })
}

#[inline]
fn utf16_len(text: &str) -> usize {
    if text.is_ascii() {
        text.len()
    } else {
        text.encode_utf16().count()
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;

    fn operator_scopes() -> HashSet<String> {
        [
            "session:read",
            "session:operate",
            "terminal:read",
            "terminal:operate",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect()
    }

    fn viewer_scopes() -> HashSet<String> {
        ["session:read", "terminal:read"]
            .into_iter()
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn remotely_consumed_allowlist_blocks_internal_events() {
        assert_eq!(REMOTELY_CONSUMED_EVENT_TYPES.len(), 19);
        for allowed in REMOTELY_CONSUMED_EVENT_TYPES {
            assert!(is_remotely_consumed_event(&json!({ "type": allowed })));
            assert!(!is_desktop_internal_event_type(allowed));
        }
        for internal in DESKTOP_INTERNAL_EVENT_TYPES {
            assert!(
                !is_remotely_consumed_event(&json!({ "type": internal })),
                "internal event {internal} must never pass REMOTELY_CONSUMED_EVENT_TYPES"
            );
        }

        let mut window = ReplayWindow::with_defaults("epoch-1");
        assert!(window.push(json!({ "type": "agent-detected" })).is_none());
        assert!(window.push(json!({ "type": "lsp-message" })).is_none());
        assert!(window.push(json!({ "type": "git-changed" })).is_none());
        assert_eq!(window.head_seq(), 0);
        assert_eq!(
            window.push(json!({ "type": "thread-state", "threadId": "t1" })),
            Some(1)
        );
        assert_eq!(window.head_seq(), 1);
    }

    #[test]
    fn client_scope_filters_bulk_runtime_content_and_keeps_requests_and_seq_contiguous() {
        let mut scope = ClientScope::new("c1", "s1", viewer_scopes());
        scope
            .update_item_interests(vec!["t-watched".to_owned()])
            .expect("set item interests");

        // Bulk item delta on unwatched thread collapses to empty plural envelope.
        let unwatched_delta = json!({
            "type": "thread-runtime-event",
            "threadId": "t-other",
            "event": { "type": "content.delta", "delta": "secret payload" },
        });
        let scoped = scope.scope_event(&unwatched_delta).expect("allowed type");
        assert_eq!(scoped.omitted_runtime_thread_ids, vec!["t-other"]);
        assert_eq!(
            scoped.event,
            json!({
                "type": "thread-runtime-events",
                "threadId": "t-other",
                "events": [],
            })
        );

        // Approval / request.opened on unwatched thread MUST pass through!
        let approval_batch = json!({
            "type": "thread-runtime-events",
            "threadId": "t-other",
            "events": [
                { "type": "item.updated", "payload": { "text": "bulk" } },
                { "type": "request.opened", "requestId": "req-1" },
            ],
        });
        let scoped_batch = scope.scope_event(&approval_batch).expect("allowed");
        assert_eq!(scoped_batch.omitted_runtime_thread_ids, vec!["t-other"]);
        assert_eq!(
            scoped_batch.event["events"],
            json!([{ "type": "request.opened", "requestId": "req-1" }])
        );

        // Watched thread passes untouched.
        let watched_batch = json!({
            "type": "thread-runtime-events",
            "threadId": "t-watched",
            "events": [{ "type": "item.updated", "payload": { "text": "visible" } }],
        });
        let scoped_watched = scope.scope_event(&watched_batch).expect("allowed");
        assert!(scoped_watched.omitted_runtime_thread_ids.is_empty());
        assert_eq!(scoped_watched.event, watched_batch);
    }

    #[test]
    fn client_scope_git_interests_strips_heavy_pr_bundles_unless_requested() {
        let mut scope = ClientScope::new("c1", "s1", viewer_scopes());
        scope
            .update_git_interests(vec![GitStateInterest::PullRequest {
                project_id: "proj-1".to_owned(),
                pr_number: 42,
                branch: None,
                include_review_bundle: Some(true),
            }])
            .expect("git interests");
        assert!(scope.git_project_ids().contains("proj-1"));

        let wanted = ["pr", "2:h1", "6:proj-1", "2:42"].join("\0");
        let other = ["pr", "2:h1", "6:proj-2", "2:99"].join("\0");
        let git_event = json!({
            "type": "remote-git-state",
            "patch": {
                "revision": 2,
                "pullRequests": {
                    (wanted.clone()): { "freshness": {}, "diff": "keep-me", "files": [1] },
                    (other.clone()): { "freshness": {}, "diff": "strip-me", "files": [2], "reviewThreads": [3] }
                }
            }
        });
        let scoped = scope.scope_event(&git_event).expect("allowed");
        let prs = &scoped.event["patch"]["pullRequests"];
        assert_eq!(prs[&wanted]["diff"], json!("keep-me"));
        let stripped = &prs[&other];
        assert!(stripped.get("diff").is_none());
        assert!(stripped.get("files").is_none());
        assert!(stripped.get("reviewThreads").is_none());
        assert!(stripped.get("freshness").is_some());
    }

    #[test]
    fn replay_window_emits_resync_required_only_on_lag_gap_or_epoch_mismatch() {
        let mut window = ReplayWindow::new("epoch-1", 4, 1024 * 1024);
        let scope = ClientScope::new("c1", "s1", viewer_scopes());

        for i in 1..=6 {
            window.push(json!({ "type": "thread-state", "threadId": format!("t{i}") }));
        }
        // Retained window holds seq 3..=6; oldest_seq = 3.
        assert_eq!(window.head_seq(), 6);
        assert_eq!(window.oldest_seq(), 3);

        // Caught up: zero frames, NO resync-required.
        assert_eq!(
            window.plan_replay(Some(6), Some("epoch-1"), &scope),
            ReplayOutcome::Replay(vec![])
        );

        // Within retained window (after_seq = 2 -> replays 3..=6): NO resync-required.
        match window.plan_replay(Some(2), Some("epoch-1"), &scope) {
            ReplayOutcome::Replay(frames) => {
                let seqs: Vec<u64> = frames.iter().filter_map(|f| f["seq"].as_u64()).collect();
                assert_eq!(seqs, vec![3, 4, 5, 6]);
            }
            other => panic!("expected replay, got {other:?}"),
        }

        // Lagged past ring capacity (after_seq = 1): emits resync-required(seq_evicted).
        assert_eq!(
            window.plan_replay(Some(1), Some("epoch-1"), &scope),
            ReplayOutcome::ResyncRequired {
                seq: 6,
                epoch: "epoch-1".to_owned(),
                reason: ResyncReason::SeqEvicted,
            }
        );

        // Generation/epoch mismatch: emits resync-required(epoch_mismatch).
        assert_eq!(
            window.plan_replay(Some(5), Some("old-epoch"), &scope),
            ReplayOutcome::ResyncRequired {
                seq: 6,
                epoch: "epoch-1".to_owned(),
                reason: ResyncReason::EpochMismatch,
            }
        );

        // Oversized event gap: emits resync-required(missed_event).
        window.record_undeliverable_gap(); // seq 7 missing from ring
        window.push(json!({ "type": "thread-state", "threadId": "t8" })); // seq 8
        assert_eq!(
            window.plan_replay(Some(6), Some("epoch-1"), &scope),
            ReplayOutcome::ResyncRequired {
                seq: 8,
                epoch: "epoch-1".to_owned(),
                reason: ResyncReason::MissedEvent,
            }
        );
    }

    #[test]
    fn outbound_byte_budget_enforces_per_principal_and_global_limits() {
        let mut budget = OutboundByteBudget::new(OutboundBudgetLimits {
            max_queued_bytes_per_principal: 1000,
            max_total_queued_bytes: 1500,
        });

        let r1 = budget
            .try_reserve("conn-a1", "p-a", 600)
            .expect("reserve 600 on conn-a1");
        assert!(r1.evicted_connections.is_empty());
        let r2 = budget
            .try_reserve("conn-a2", "p-a", 300)
            .expect("reserve 300 on conn-a2");
        assert_eq!(budget.queued_bytes_for_principal("p-a"), 900);

        // Crossing 1000 evicts most congested socket (conn-a1), but bytes stay held
        // until socket closes/writes settle!
        let refused = budget
            .try_reserve("conn-a2", "p-a", 200)
            .expect_err("evicted bytes still retained");
        assert!(matches!(
            refused,
            BudgetRefusal::PrincipalBudgetExhausted { ref evicted_connections }
            if evicted_connections == &vec!["conn-a1".to_owned()]
        ));
        assert!(budget.is_evicting("conn-a1"));

        // Once conn-a1 finishes/closes, its bytes are freed and new frames succeed.
        budget.release_connection("conn-a1");
        assert_eq!(budget.queued_bytes_for_principal("p-a"), 300);
        let r3 = budget
            .try_reserve("conn-a2", "p-a", 200)
            .expect("succeeds after release");
        assert!(budget.release_reservation("conn-a2", r2.ticket_id));
        assert!(budget.release_reservation("conn-a2", r3.ticket_id));
        assert_eq!(budget.total_queued_bytes(), 0);
    }

    #[test]
    fn terminal_cursor_sync_and_inbound_validation_helpers() {
        // Terminal watch + cursor resync
        let mut reg = TerminalCursorSync::new();
        let mut scope = ClientScope::new("c1", "s1", viewer_scopes());
        let watch = scope
            .watch_terminal(
                "t1",
                Some(TerminalCursorSyncRequest {
                    version: TERMINAL_CURSOR_SYNC_V2_VERSION,
                    watch_id: "w1".to_owned(),
                    max_chunk_bytes: Some(4096),
                    max_window_bytes: Some(8192),
                    resume: Some(TerminalResumeCursor {
                        generation: "gen-1".to_owned(),
                        cursor: 50,
                    }),
                }),
                Some(&mut reg),
            )
            .expect("install v2 watch")
            .expect("reliable watch");
        assert!(scope.watches_terminal("t1"));
        assert!(reg.is_current("c1", "t1", "w1", watch.epoch));

        // Same generation resumes at cursor 50; generation change falls back to from_cursor 10.
        assert_eq!(
            resolve_terminal_baseline_resume(
                Some(&TerminalResumeCursor {
                    generation: "gen-1".to_owned(),
                    cursor: 50
                }),
                Some("gen-1"),
                10,
                100
            ),
            (true, 50)
        );
        assert_eq!(
            resolve_terminal_baseline_resume(
                Some(&TerminalResumeCursor {
                    generation: "gen-1".to_owned(),
                    cursor: 50
                }),
                Some("gen-2"),
                10,
                100
            ),
            (false, 10)
        );

        // Surrogate-pair-safe baseline slicing
        let slices = slice_terminal_baseline_chunks("😀😀abc", 0, 12, 4); // data_budget = 8 bytes
        assert!(slices.len() >= 2);
        let reassembled: String = slices.iter().map(|s| s.data.as_str()).collect();
        assert_eq!(reassembled, "😀😀abc");
        assert_eq!(slices.last().unwrap().to_cursor, 7);

        // Inbound validation: terminal-input requires operate scope & <= 65536 UTF-16 units
        let input_payload = br#"{"type":"terminal-input","id":"t1","data":"ls\r"}"#;
        let denied = validate_inbound_ws_message(input_payload, &viewer_scopes())
            .expect_err("viewer must not send terminal-input");
        assert_eq!(denied.code(), "scope_denied");

        let session_only = HashSet::from(["session:read".into(), "session:operate".into()]);
        let denied = validate_inbound_ws_message(input_payload, &session_only)
            .expect_err("session:operate alone must not type into terminals");
        assert_eq!(denied.code(), "scope_denied");

        let ok = validate_inbound_ws_message(input_payload, &operator_scopes())
            .expect("operator may send terminal-input");
        assert!(matches!(ok, InboundWsMessage::TerminalInput { .. }));

        let too_big = json!({
            "type": "terminal-input",
            "id": "t1",
            "data": "x".repeat(MAX_TERMINAL_WS_INPUT_CHARS + 1),
        })
        .to_string();
        let err_big = validate_inbound_ws_message(too_big.as_bytes(), &operator_scopes())
            .expect_err("oversized terminal input must fail");
        assert_eq!(err_big.code(), "payload_limit_exceeded");

        // Interest-update validation: max 200 threadIds
        let too_many_threads = json!({
            "type": "thread-item-interests",
            "threadIds": (0..=MAX_THREAD_ITEM_INTERESTS).map(|i| format!("t{i}")).collect::<Vec<_>>(),
        })
        .to_string();
        let err_threads =
            validate_inbound_ws_message(too_many_threads.as_bytes(), &viewer_scopes())
                .expect_err("must enforce 200 threadId limit");
        assert_eq!(err_threads.code(), "payload_limit_exceeded");
    }
}
