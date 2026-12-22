//! Terminal output for one connection: attaching with a baseline, then live.

use std::cmp::Reverse;

use super::*;
use crate::ws_scoping::{
    TerminalCursorSyncRequest, build_terminal_watch_result_message,
    resolve_terminal_baseline_resume,
};

const DEFAULT_CHUNK_BYTES: u64 = 8 * 1024;
const MIN_CHUNK_BYTES: u64 = 1024;
const MAX_CHUNK_BYTES: u64 = 64 * 1024;
const MAX_WINDOW_BYTES: u64 = 1024 * 1024;

#[derive(Debug)]
pub(super) enum TerminalWatchMode {
    Legacy,
    /// The baseline is being read; output that arrives meanwhile follows it.
    Installing(LiveBuffer),
    Reliable {
        watch_id: String,
        generation: Option<String>,
        sent_through_cursor: u64,
    },
}

/// Output held back until the client has its baseline.
#[derive(Debug, Default)]
pub(super) struct LiveBuffer {
    events: Vec<Value>,
    bytes: usize,
}

impl LiveBuffer {
    /// `false` when the client is too far behind to keep.
    fn push(&mut self, event: &Value, max_bytes: usize) -> bool {
        let bytes = event["data"].as_str().map_or(0, str::len);
        // Bound metadata and allocation overhead even for empty output events.
        if self.events.len() >= 4096 || self.bytes.saturating_add(bytes) > max_bytes {
            return false;
        }
        self.bytes += bytes;
        self.events.push(event.clone());
        true
    }

    /// What was held from `generation` on. Anything before it belongs to an
    /// earlier process.
    fn since(self, generation: Option<&str>) -> impl Iterator<Item = Value> {
        let generation = generation.map(str::to_owned);
        self.events.into_iter().skip_while(move |event| {
            generation.is_none() || event["terminalInstanceId"].as_str() != generation.as_deref()
        })
    }
}

#[derive(Clone, Debug, Default)]
pub(super) struct BaselineChunk {
    pub(super) from_cursor: u64,
    pub(super) to_cursor: u64,
    pub(super) data: String,
    /// Encoded size, kept after the text is released.
    pub(super) bytes: usize,
    columns: Option<u64>,
    boundaries: Vec<Value>,
}

/// Where the width or the process changed inside a snapshot.
#[derive(Default)]
pub(super) struct SnapshotSpans {
    columns: Vec<(u64, Option<u64>)>,
    boundaries: Vec<(u64, Value)>,
}

impl SnapshotSpans {
    pub(super) fn read(snapshot: &Value) -> Self {
        let entries = |key: &str| {
            snapshot[key]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|entry| Some((entry["fromCursor"].as_u64()?, entry)))
                .collect::<Vec<_>>()
        };
        Self {
            columns: entries("columnChanges")
                .into_iter()
                .map(|(at, entry)| (at, entry["columns"].as_u64()))
                .collect(),
            boundaries: entries("generationBoundaries")
                .into_iter()
                .map(|(at, entry)| (at, entry.clone()))
                .collect(),
        }
    }

    fn columns_at(&self, cursor: u64) -> Option<u64> {
        self.columns
            .iter()
            .rev()
            .find(|(at, _)| *at <= cursor)
            .and_then(|(_, columns)| *columns)
    }

    fn cuts_after(&self, from: u64) -> Vec<u64> {
        let columns = self.columns.iter().map(|(at, _)| *at);
        let boundaries = self.boundaries.iter().map(|(at, _)| *at);
        let mut cuts: Vec<u64> = columns.chain(boundaries).filter(|at| *at > from).collect();
        cuts.sort_unstable();
        cuts
    }
}

#[derive(Default)]
pub(super) struct PendingV2Baseline {
    pub(super) terminal_id: String,
    pub(super) watch_id: String,
    pub(super) generation: Option<String>,
    pub(super) process_state: String,
    pub(super) terminal_size: Value,
    pub(super) resume_served: bool,
    pub(super) replies_from_cursor: Option<u64>,
    pub(super) chunks: Vec<BaselineChunk>,
    pub(super) max_window_bytes: usize,
    pub(super) next_chunk_index: usize,
    pub(super) acked_cursor: u64,
    /// Bytes sent and not yet acknowledged, from chunk `first_unacked` on.
    pub(super) in_flight: usize,
    pub(super) first_unacked: usize,
    pub(super) live: LiveBuffer,
}

impl PendingV2Baseline {
    pub(super) fn frame(&self, index: usize, count: usize, chunk: &BaselineChunk) -> String {
        let mut sync = json!({
            "version": 2,
            "watchId": self.watch_id,
            "generation": self.generation,
            "chunkIndex": index,
            "chunkCount": count,
            "fromCursor": chunk.from_cursor,
            "toCursor": chunk.to_cursor,
            "data": chunk.data,
            "processState": self.process_state,
            "terminalSize": self.terminal_size,
            "resumeServed": self.resume_served,
        });
        if let Some(cursor) = self.replies_from_cursor {
            sync["repliesFromCursor"] = json!(cursor);
        }
        if let Some(columns) = chunk.columns {
            sync["terminalColumns"] = json!(columns);
        }
        if !chunk.boundaries.is_empty() {
            sync["generationBoundaries"] = json!(chunk.boundaries);
        }
        json!({
            "type": "terminal-watch-baseline-chunk",
            "id": self.terminal_id,
            "cursorSync": sync,
        })
        .to_string()
    }

    /// Splits `data` so that each encoded frame stays within `max_bytes`.
    pub(super) fn split(&mut self, from: u64, data: &str, max_bytes: usize, spans: &SnapshotSpans) {
        // The frame around the text, with its numbers at their widest. A chunk
        // carries at most the boundary it starts at and the one it ends at.
        let mut boundaries: Vec<&Value> = spans
            .boundaries
            .iter()
            .filter(|(at, _)| *at >= from)
            .map(|(_, boundary)| boundary)
            .collect();
        boundaries.sort_by_cached_key(|boundary| Reverse(boundary.to_string().len()));
        let widest = BaselineChunk {
            from_cursor: u64::MAX,
            to_cursor: u64::MAX,
            columns: Some(u64::from(u16::MAX)),
            boundaries: boundaries.into_iter().take(2).cloned().collect(),
            ..BaselineChunk::default()
        };
        let overhead = self.frame(data.len(), data.len(), &widest).len();
        self.chunks = baseline_chunks(from, data, max_bytes.saturating_sub(overhead), spans);
        for chunk in &mut self.chunks {
            chunk.bytes += overhead;
        }
    }
}

/// Bytes `ch` takes inside a JSON string.
fn encoded_len(ch: char) -> usize {
    match ch {
        '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
        ch if u32::from(ch) < 0x20 => 6,
        ch => ch.len_utf8(),
    }
}

/// Chunks of at most `limit` encoded bytes, each of one width and one process.
/// Always one chunk, empty when there is no text.
pub(super) fn baseline_chunks(
    from: u64,
    data: &str,
    limit: usize,
    spans: &SnapshotSpans,
) -> Vec<BaselineChunk> {
    let mut chunks = Vec::new();
    let mut push = |from: u64, to: u64, data: &str, bytes: usize, last: bool| {
        chunks.push(BaselineChunk {
            from_cursor: from,
            to_cursor: to,
            data: data.to_owned(),
            bytes,
            // Without text there is nothing the width applies to.
            columns: spans.columns_at(from).filter(|_| !data.is_empty()),
            boundaries: spans
                .boundaries
                .iter()
                .filter(|(at, _)| *at == from || (last && *at == to))
                .map(|(_, boundary)| boundary.clone())
                .collect(),
        });
    };
    let cuts = spans.cuts_after(from);
    let mut cuts = cuts.iter().peekable();
    let (mut start, mut chunk_from, mut bytes) = (0, from, 0);
    let mut cursor = from;
    for (index, ch) in data.char_indices() {
        let mut cut = false;
        while cuts.next_if(|at| **at <= cursor).is_some() {
            cut = true;
        }
        let len = encoded_len(ch);
        if index > start && (cut || bytes + len > limit) {
            push(chunk_from, cursor, &data[start..index], bytes, false);
            (start, chunk_from, bytes) = (index, cursor, 0);
        }
        bytes += len;
        cursor += ch.len_utf16() as u64;
    }
    push(chunk_from, cursor, &data[start..], bytes, true);
    chunks
}

/// `text` without its first `units` UTF-16 code units.
fn skip_utf16(text: &str, units: u64) -> String {
    let skip = usize::try_from(units).unwrap_or(usize::MAX);
    let utf16: Vec<u16> = text.encode_utf16().skip(skip).collect();
    String::from_utf16_lossy(&utf16)
}

impl WsOutbound {
    pub(super) fn handle_v2_baseline_ack(
        &mut self,
        terminal_id: &str,
        watch_id: &str,
        through_cursor: u64,
    ) -> bool {
        let Some(pending) = self.pending_v2_baselines.get_mut(terminal_id) else {
            return true;
        };
        if pending.watch_id != watch_id {
            return true;
        }
        pending.acked_cursor = pending.acked_cursor.max(through_cursor);
        self.flush_v2_baseline(terminal_id)
    }

    pub(super) fn flush_v2_baseline(&mut self, terminal_id: &str) -> bool {
        let Some(pending) = self.pending_v2_baselines.get_mut(terminal_id) else {
            return true;
        };
        // Chunks end in order, so acknowledged ones leave the window from the front.
        while pending.first_unacked < pending.next_chunk_index
            && pending.chunks[pending.first_unacked].to_cursor <= pending.acked_cursor
        {
            pending.in_flight -= pending.chunks[pending.first_unacked].bytes;
            pending.first_unacked += 1;
        }
        let count = pending.chunks.len();
        let mut frames = Vec::new();
        while pending.next_chunk_index < count {
            let index = pending.next_chunk_index;
            let bytes = pending.chunks[index].bytes;
            if pending.in_flight > 0
                && pending.in_flight.saturating_add(bytes) > pending.max_window_bytes
            {
                break;
            }
            frames.push(pending.frame(index, count, &pending.chunks[index]));
            pending.in_flight = pending.in_flight.saturating_add(bytes);
            // Sent data is never retransmitted. Keep cursor and byte metadata
            // for acknowledgements without retaining the baseline text.
            pending.chunks[index].data = String::new();
            pending.next_chunk_index += 1;
        }
        let live = if pending.next_chunk_index >= count {
            self.pending_v2_baselines
                .remove(terminal_id)
                .map(|pending| pending.live.events)
        } else {
            None
        };
        frames.iter().all(|frame| self.enqueue_text(frame))
            && live
                .into_iter()
                .flatten()
                .all(|event| self.send_terminal_output_event(&event))
    }

    pub(super) fn send_terminal_output_event(&mut self, event: &Value) -> bool {
        let Some(thread_id) = event.get("threadId").and_then(Value::as_str) else {
            return true;
        };
        let held = match self.pending_v2_baselines.get_mut(thread_id) {
            Some(pending) => Some(&mut pending.live),
            None => match self.terminal_watches.get_mut(thread_id) {
                Some(TerminalWatchMode::Installing(live)) => Some(live),
                _ => None,
            },
        };
        if let Some(live) = held {
            if !live.push(event, self.max_outbound_bytes) {
                self.close_abort();
                return false;
            }
            return true;
        }
        let Some(mode) = self.terminal_watches.get_mut(thread_id) else {
            return true;
        };
        let raw_data = event.get("data").and_then(Value::as_str).unwrap_or("");
        let out = match mode {
            TerminalWatchMode::Installing(_) => return true,
            TerminalWatchMode::Legacy => json!({
                "type": "terminal-output",
                "id": thread_id,
                "data": raw_data,
            }),
            TerminalWatchMode::Reliable {
                watch_id,
                generation,
                sent_through_cursor,
            } => {
                if let Some(ev_gen) = event.get("terminalInstanceId").and_then(Value::as_str)
                    && generation.as_deref() != Some(ev_gen)
                {
                    *generation = Some(ev_gen.to_owned());
                    *sent_through_cursor = 0;
                }
                let to_cursor = event
                    .get("outputLength")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                if to_cursor <= *sent_through_cursor {
                    return true;
                }
                let raw_from = event
                    .get("fromCursor")
                    .and_then(Value::as_u64)
                    .unwrap_or_else(|| {
                        to_cursor.saturating_sub(raw_data.encode_utf16().count() as u64)
                    });
                let (from_cursor, data) = if raw_from < *sent_through_cursor {
                    let sent = *sent_through_cursor;
                    (sent, skip_utf16(raw_data, sent - raw_from))
                } else {
                    (raw_from, raw_data.to_owned())
                };
                *sent_through_cursor = to_cursor;
                let mut sync = json!({
                    "version": 1,
                    "watchId": watch_id,
                    "generation": generation.as_deref().unwrap_or(""),
                    "fromCursor": from_cursor,
                    "toCursor": to_cursor,
                });
                if let Some(columns) = event.get("terminalColumns").filter(|cols| !cols.is_null()) {
                    sync["terminalColumns"] = columns.clone();
                }
                json!({
                    "type": "terminal-output",
                    "id": thread_id,
                    "data": data,
                    "cursorSync": sync,
                })
            }
        };
        self.deliveries.streamed(event);
        self.enqueue_text(&out.to_string())
    }
}

fn watch_error(
    terminal_id: &str,
    watch_id: &str,
    code: &str,
    retryable: bool,
    reason: Option<&str>,
) -> String {
    let mut result = json!({"status": "error", "code": code, "retryable": retryable});
    if let Some(reason) = reason {
        result["reason"] = json!(reason);
    }
    build_terminal_watch_result_message(terminal_id, watch_id, result).to_string()
}

pub(super) fn handle_terminal_watch_msg(
    outbound: &Mutex<WsOutbound>,
    terminal_id: &str,
    cursor_sync: Option<TerminalCursorSyncRequest>,
    options: &WsConnectionOptions,
) -> bool {
    let mut out = lock_outbound(outbound);
    if let Some(sync) = cursor_sync.as_ref()
        && sync.version != 1
        && sync.version != 2
    {
        out.pending_v2_baselines.remove(terminal_id);
        out.terminal_watches.remove(terminal_id);
        out.sync_watched_threads();
        return out.enqueue_text(&watch_error(
            terminal_id,
            &sync.watch_id,
            "unavailable",
            false,
            Some("unsupported-version"),
        ));
    }
    if !out.terminal_watches.contains_key(terminal_id)
        && out.terminal_watches.len() >= crate::ws_scoping::MAX_TERMINAL_WATCHES_PER_CLIENT
    {
        return cursor_sync.is_none_or(|sync| {
            out.enqueue_text(&watch_error(
                terminal_id,
                &sync.watch_id,
                "unavailable",
                true,
                Some("client-watch-capacity"),
            ))
        });
    }
    out.pending_v2_baselines.remove(terminal_id);
    let Some(sync) = cursor_sync else {
        out.terminal_watches
            .insert(terminal_id.to_owned(), TerminalWatchMode::Legacy);
        out.sync_watched_threads();
        return true;
    };
    // Watching starts before the snapshot is read, so nothing falls between.
    out.terminal_watches.insert(
        terminal_id.to_owned(),
        TerminalWatchMode::Installing(LiveBuffer::default()),
    );
    out.sync_watched_threads();
    drop(out);
    let snapshot = read_snapshot(terminal_id, options);
    let mut out = lock_outbound(outbound);
    match snapshot {
        Ok(snapshot) => out.install_terminal_watch(terminal_id, sync, &snapshot),
        Err((code, retryable)) => {
            out.terminal_watches.remove(terminal_id);
            out.sync_watched_threads();
            out.enqueue_text(&watch_error(
                terminal_id,
                &sync.watch_id,
                code,
                retryable,
                None,
            ))
        }
    }
}

fn read_snapshot(
    terminal_id: &str,
    options: &WsConnectionOptions,
) -> Result<Value, (&'static str, bool)> {
    let not_found = ("not-found", false);
    let unavailable = ("unavailable", true);
    if options.native_supervisor.is_none() && options.supervisor_bridge.is_none() {
        return Err(unavailable);
    }
    match crate::native_supervisor::dispatch_native_or_bridge(
        options.native_supervisor.as_deref(),
        options.supervisor_bridge.as_deref(),
        "readTerminalSnapshot",
        json!({ "threadId": terminal_id }),
    ) {
        Ok(Value::Null) => Err(not_found),
        Ok(snapshot) => Ok(snapshot),
        Err(SupervisorBridgeError::Reply(message))
            if ["not-found", "not found"]
                .iter()
                .any(|text| message.to_ascii_lowercase().contains(text)) =>
        {
            Err(not_found)
        }
        Err(_) => Err(unavailable),
    }
}

impl WsOutbound {
    pub(super) fn install_terminal_watch(
        &mut self,
        terminal_id: &str,
        sync: TerminalCursorSyncRequest,
        snapshot: &Value,
    ) -> bool {
        let generation = snapshot["generation"].as_str().map(str::to_owned);
        let from = snapshot["fromCursor"].as_u64().unwrap_or(0);
        let to = snapshot["toCursor"].as_u64().unwrap_or(0);
        let data = snapshot["data"].as_str().unwrap_or("");
        let process_state = snapshot["processState"].as_str().unwrap_or("exited");
        let terminal_size = snapshot
            .get("terminalSize")
            .cloned()
            .unwrap_or_else(|| json!({ "cols": 80, "rows": 24 }));
        // Claimed now, so a client attaching meanwhile is not told the same.
        let claim = generation
            .as_deref()
            .filter(|_| process_state == "running")
            .and_then(|generation| {
                self.deliveries
                    .claim_replies(terminal_id, generation, from, to)
            });
        let replies_from = claim.as_ref().map(|claim| claim.from);
        let held = match self.terminal_watches.insert(
            terminal_id.to_owned(),
            TerminalWatchMode::Reliable {
                watch_id: sync.watch_id.clone(),
                generation: generation.clone(),
                sent_through_cursor: to,
            },
        ) {
            Some(TerminalWatchMode::Installing(live)) => live,
            _ => LiveBuffer::default(),
        };
        self.sync_watched_threads();

        let sent = if sync.version == 2 {
            let (resume_served, start) = resolve_terminal_baseline_resume(
                sync.resume.as_ref(),
                generation.as_deref(),
                from,
                to,
            );
            let max_chunk_bytes = sync
                .max_chunk_bytes
                .unwrap_or(DEFAULT_CHUNK_BYTES)
                .clamp(MIN_CHUNK_BYTES, MAX_CHUNK_BYTES) as usize;
            let max_window_bytes =
                sync.max_window_bytes
                    .unwrap_or(DEFAULT_CHUNK_BYTES)
                    .clamp(MIN_CHUNK_BYTES, MAX_WINDOW_BYTES) as usize;
            let mut pending = PendingV2Baseline {
                terminal_id: terminal_id.to_owned(),
                watch_id: sync.watch_id,
                generation: generation.clone(),
                process_state: process_state.to_owned(),
                terminal_size,
                resume_served,
                replies_from_cursor: replies_from,
                max_window_bytes: max_window_bytes.max(max_chunk_bytes),
                acked_cursor: start,
                ..PendingV2Baseline::default()
            };
            pending.split(
                start,
                &skip_utf16(data, start - from),
                max_chunk_bytes,
                &SnapshotSpans::read(snapshot),
            );
            self.pending_v2_baselines
                .insert(terminal_id.to_owned(), pending);
            self.flush_v2_baseline(terminal_id)
        } else {
            let mut result = json!({
                "status": "ready",
                "generation": generation,
                "fromCursor": from,
                "toCursor": to,
                "data": data,
                "processState": process_state,
                "terminalSize": terminal_size,
            });
            if let Some(cursor) = replies_from {
                result["repliesFromCursor"] = json!(cursor);
            }
            for key in ["columnChanges", "generationBoundaries"] {
                if let Some(value) = snapshot.get(key) {
                    result[key] = value.clone();
                }
            }
            self.enqueue_text(
                &build_terminal_watch_result_message(terminal_id, &sync.watch_id, result)
                    .to_string(),
            )
        };
        if !sent && let Some(claim) = claim {
            self.deliveries.release(claim);
        }
        sent && held
            .since(generation.as_deref())
            .all(|event| self.send_terminal_output_event(&event))
    }
}
