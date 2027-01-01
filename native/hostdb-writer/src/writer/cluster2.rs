//! Cluster 2 write operations: thread runtime items, completed turns, and
//! context usage, mirroring `src/host/db/runtimeItems.ts` and
//! `runtimeItemsWriter.ts` (including the schema-53 stream head/tail store in
//! `runtimeStreamStore.ts` / `runtimeStreamHeadStore.ts`).
//!
//! `apply_runtime_event_batches` / `apply_thread_runtime_events` port
//! `applyRuntimeEventBatchesNow` / `applyThreadRuntimeEventsNow` from
//! `runtimeItemsWriter.ts` (inline-image externalization, payload-origin
//! custody, same-transaction usage ledger). Stream heads/tails, durable-gap
//! clearing, completed-turn dedupe, truncation, and trailing-reasoning pruning
//! mirror the TypeScript writers row-for-row. Historical list-price estimation
//! is shared with Cluster 6 from `usage_pricing`.

mod runtime_usage;
use std::collections::HashMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Map, Value};

use super::usage_ledger::{account_sample, finalize_sample, parse_money, parse_tokens};
use super::{
    Cached, OpError, OpResult, error_json, failed, json_string, opt_str_value, req_str, req_value,
    sql_failed, str_field,
};
use crate::migrations::transforms::{
    collect_deep_locations, extract_canonical_inline_image, is_persisted_stub, is_valid_owner_key,
    parse_stored_path, read_at_path, read_item_refs, read_runtime_payload_origin, set_at_path,
    sync_item_image_refs,
};

const HEAD_CHARS: i64 = 256_000;
const TAIL_CHARS: i64 = 4_000_000;
const HEAD_BLOCK_CHARS: i64 = 8_192;
const CHUNK_MAX_CHARS: i64 = 256_000;

pub fn execute(conn: &Connection, op: &str, params: &Value) -> Option<OpResult<Value>> {
    match op {
        "replace_thread_runtime_items" => Some(op_replace_items(conn, params)),
        "clear_thread_runtime_items" => Some(op_clear_items(conn, params)),
        "truncate_thread_runtime_after" => Some(op_truncate_after(conn, params)),
        "append_thread_completed_turn" => Some(op_append_turn(conn, params)),
        "replace_thread_completed_turns" => Some(op_replace_turns(conn, params)),
        "replace_thread_context_usage" => Some(op_replace_context_usage(conn, params)),
        "prune_trailing_interrupted_reasoning_items" => Some(op_prune_reasoning(conn, params)),
        "apply_runtime_event_batches" => Some(op_apply_runtime_event_batches(conn, params)),
        "apply_thread_runtime_events" => Some(op_apply_thread_runtime_events(conn, params)),
        _ => None,
    }
}

// ── UTF-16 helpers (JS string lengths count UTF-16 code units) ───────

fn utf16_len(text: &str) -> i64 {
    text.encode_utf16().count() as i64
}

fn utf16_units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn units_to_string(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

fn utf16_safe_slice_end(units: &[u16], end: i64) -> i64 {
    let end = end.clamp(0, units.len() as i64);
    if end > 0
        && end < units.len() as i64
        && (0xd800..=0xdbff).contains(&units[(end - 1) as usize])
        && (0xdc00..=0xdfff).contains(&units[end as usize])
    {
        return end - 1;
    }
    end
}

fn is_js_whitespace(unit: u16) -> bool {
    matches!(unit,
        0x09..=0x0d | 0x20 | 0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f
        | 0x205f | 0x3000 | 0xfeff)
}

fn has_content_units(units: &[u16]) -> bool {
    units.iter().any(|unit| !is_js_whitespace(*unit))
}

fn last_unit(units: &[u16]) -> i64 {
    units.last().map_or(-1, |unit| i64::from(*unit))
}

/// `(head_wire_bytes, head_json_units)` for the JSON-escaped contents of a
/// string, matching `JSON.stringify(text)` minus the surrounding quotes.
fn json_escaped_metrics(units: &[u16]) -> (i64, i64) {
    let mut wire: i64 = 0;
    let mut json_units: i64 = 0;
    let mut index = 0;
    while index < units.len() {
        let unit = units[index];
        if (0xd800..=0xdbff).contains(&unit)
            && index + 1 < units.len()
            && (0xdc00..=0xdfff).contains(&units[index + 1])
        {
            let combined = 0x1_0000
                + (((u32::from(unit) - 0xd800) << 10) | (u32::from(units[index + 1]) - 0xdc00));
            if let Some(ch) = char::from_u32(combined) {
                let mut buf = [0u8; 4];
                wire += ch.encode_utf8(&mut buf).len() as i64;
            } else {
                wire += 4;
            }
            json_units += 2;
            index += 2;
            continue;
        }
        if (0xd800..=0xdfff).contains(&unit) {
            wire += 6;
            json_units += 6;
        } else if unit == b'"' as u16
            || unit == b'\\' as u16
            || matches!(unit, 0x08 | 0x09 | 0x0a | 0x0c | 0x0d)
        {
            wire += 2;
            json_units += 2;
        } else if unit < 0x20 {
            wire += 6;
            json_units += 6;
        } else if let Some(ch) = char::from_u32(u32::from(unit)) {
            let mut buf = [0u8; 4];
            wire += ch.encode_utf8(&mut buf).len() as i64;
            json_units += 1;
        } else {
            wire += 3;
            json_units += 1;
        }
        index += 1;
    }
    (wire, json_units)
}

struct HeadCounters {
    head_chars: i64,
    head_wire_bytes: i64,
    head_json_units: i64,
    head_has_content: i64,
    head_last_unit: i64,
}

fn counters_for(units: &[u16]) -> HeadCounters {
    let (wire, json_units) = json_escaped_metrics(units);
    HeadCounters {
        head_chars: units.len() as i64,
        head_wire_bytes: wire,
        head_json_units: json_units,
        head_has_content: i64::from(has_content_units(units)),
        head_last_unit: last_unit(units),
    }
}

fn append_counters(previous: &HeadMeta, addition: &[u16]) -> HeadCounters {
    if addition.is_empty() {
        return HeadCounters {
            head_chars: previous.head_chars,
            head_wire_bytes: previous.head_wire_bytes,
            head_json_units: previous.head_json_units,
            head_has_content: previous.head_has_content,
            head_last_unit: previous.head_last_unit,
        };
    }
    let incoming = counters_for(addition);
    let first = i64::from(addition[0]);
    let joins_pair =
        (0xd800..=0xdbff).contains(&previous.head_last_unit) && (0xdc00..=0xdfff).contains(&first);
    HeadCounters {
        head_chars: previous.head_chars + incoming.head_chars,
        head_wire_bytes: previous.head_wire_bytes + incoming.head_wire_bytes
            - if joins_pair { 8 } else { 0 },
        head_json_units: previous.head_json_units + incoming.head_json_units
            - if joins_pair { 10 } else { 0 },
        head_has_content: if previous.head_has_content != 0 || incoming.head_has_content != 0 {
            1
        } else {
            0
        },
        head_last_unit: incoming.head_last_unit,
    }
}

struct HeadMeta {
    head_chars: i64,
    next_seq: i64,
    open_seq: Option<i64>,
    open_chars: i64,
    head_wire_bytes: i64,
    head_json_units: i64,
    head_has_content: i64,
    head_last_unit: i64,
}

fn read_head_by_id(conn: &Connection, head_id: i64) -> OpResult<HeadMeta> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT head_chars, next_seq, open_seq, open_chars, \
             head_wire_bytes, head_json_units, head_has_content, head_last_unit \
             FROM thread_runtime_item_stream_heads WHERE head_id = ?",
        )
        .map_err(sql_failed)?;
    stmt.query_row([head_id], |row| {
        Ok(HeadMeta {
            head_chars: row.get(0)?,
            next_seq: row.get(1)?,
            open_seq: row.get(2)?,
            open_chars: row.get(3)?,
            head_wire_bytes: row.get(4)?,
            head_json_units: row.get(5)?,
            head_has_content: row.get(6)?,
            head_last_unit: row.get(7)?,
        })
    })
    .map_err(|_| failed("Runtime stream head is missing."))
}

fn insert_head(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    stream: &str,
    ordinal: i64,
    seed: &str,
) -> OpResult<i64> {
    let counters = counters_for(&utf16_units(seed));
    let stream_key = json_string(&Value::String(stream.to_string()));
    conn.execute_cached(
        "INSERT INTO thread_runtime_item_stream_heads \
         (thread_id, item_id, stream_key, stream_order, seed_chars, head_chars, next_seq, \
          open_seq, open_chars, head_wire_bytes, head_json_units, head_has_content, head_last_unit) \
         VALUES (?, ?, ?, ?, ?, ?, 0, NULL, 0, ?, ?, ?, ?)",
        params![
            thread_id,
            item_id,
            stream_key,
            ordinal,
            utf16_len(seed),
            counters.head_chars,
            counters.head_wire_bytes,
            counters.head_json_units,
            counters.head_has_content,
            counters.head_last_unit,
        ],
    )
    .map_err(sql_failed)?;
    Ok(conn.last_insert_rowid())
}

/// Mirror `prepareRuntimeStreamHead` for the indexed (''{}'' seed) path used by
/// `writeItemStreams`, returning the head id to append to. `None` means the
/// item row is missing and the caller must stop (TS `kind: "missing"`).
fn prepare_head(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    stream: &str,
) -> OpResult<Option<i64>> {
    let indexed: i64 = conn
        .query_row_cached(
            "SELECT CASE WHEN EXISTS (SELECT 1 FROM thread_runtime_item_stream_heads \
             WHERE thread_id = ? AND item_id = ?) THEN 1 ELSE 0 END",
            params![thread_id, item_id],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    let seed_raw: Option<String> = conn
        .query_row_cached(
            "SELECT streams FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
            params![thread_id, item_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?
        .flatten();
    let Some(seed_raw) = seed_raw else {
        return Ok(None);
    };
    if indexed == 0 {
        let seed: Value = serde_json::from_str(&seed_raw).unwrap_or(Value::Object(Map::new()));
        let mut ordinal: i64 = 0;
        if let Some(seed_map) = seed.as_object() {
            for (key, text) in seed_map {
                if let Some(text) = text.as_str() {
                    insert_head(conn, thread_id, item_id, key, ordinal, text)?;
                    ordinal += 1;
                }
            }
        }
    }
    let stream_key = json_string(&Value::String(stream.to_string()));
    let existing: Option<i64> = conn
        .query_row_cached(
            "SELECT head_id FROM thread_runtime_item_stream_heads \
             WHERE thread_id = ? AND item_id = ? AND stream_key = ?",
            params![thread_id, item_id, stream_key],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?;
    if let Some(head_id) = existing {
        return Ok(Some(head_id));
    }
    let ordinal: i64 = conn
        .query_row_cached(
            "SELECT COALESCE(MAX(stream_order), -1) + 1 FROM thread_runtime_item_stream_heads \
             WHERE thread_id = ? AND item_id = ?",
            params![thread_id, item_id],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    let head_id = insert_head(conn, thread_id, item_id, stream, ordinal, "")?;
    Ok(Some(head_id))
}

fn utf16le_bytes(units: &[u16]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(units.len() * 2);
    for unit in units {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

/// Mirror `appendRuntimeStreamHead`; returns the remainder past the head cap.
fn append_head(conn: &Connection, head_id: i64, delta: &str) -> OpResult<String> {
    let head = read_head_by_id(conn, head_id)?;
    let units = utf16_units(delta);
    if units.is_empty() || head.head_chars >= HEAD_CHARS {
        return Ok(delta.to_string());
    }
    let room = HEAD_CHARS - head.head_chars;
    let safe_end = utf16_safe_slice_end(&units, room);
    let head_end = if safe_end < (units.len() as i64).min(room) {
        safe_end + 2
    } else {
        safe_end
    }
    .min(units.len() as i64);
    let accepted = &units[..head_end as usize];
    let counters = append_counters(&head, accepted);
    let mut next_seq = head.next_seq;
    let mut open_seq = head.open_seq;
    let mut open_chars = head.open_chars;
    let mut offset: i64 = 0;
    if let Some(seq) = open_seq {
        let block: Option<(i64, Vec<u8>)> = conn
            .query_row_cached(
                "SELECT chars, data FROM thread_runtime_item_stream_head_blocks \
                 WHERE head_id = ? AND seq = ?",
                params![head_id, seq],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .ok();
        let Some((block_chars, block_data)) = block else {
            return Err(failed("Runtime stream head open block is missing."));
        };
        if block_chars != open_chars {
            return Err(failed("Invalid runtime stream head open block length."));
        }
        let addition_len = (accepted.len() as i64).min(HEAD_BLOCK_CHARS - open_chars);
        let mut data = block_data;
        data.extend_from_slice(&utf16le_bytes(&accepted[..addition_len as usize]));
        open_chars += addition_len;
        {
            let mut stmt = conn
                .prepare_cached(
                    "UPDATE thread_runtime_item_stream_head_blocks SET chars = ?, data = ? \
                     WHERE head_id = ? AND seq = ?",
                )
                .map_err(sql_failed)?;
            stmt.execute(params![open_chars, data, head_id, seq])
                .map_err(sql_failed)?;
        }
        offset = addition_len;
        if open_chars == HEAD_BLOCK_CHARS {
            open_seq = None;
            open_chars = 0;
        }
    }
    while offset < accepted.len() as i64 {
        let end = (offset + HEAD_BLOCK_CHARS).min(accepted.len() as i64);
        let text = &accepted[offset as usize..end as usize];
        let seq = next_seq;
        next_seq += 1;
        {
            let mut stmt = conn
                .prepare_cached(
                    "INSERT INTO thread_runtime_item_stream_head_blocks (head_id, seq, chars, data) \
                     VALUES (?, ?, ?, ?)",
                )
                .map_err(sql_failed)?;
            stmt.execute(params![
                head_id,
                seq,
                text.len() as i64,
                utf16le_bytes(text)
            ])
            .map_err(sql_failed)?;
        }
        if (text.len() as i64) < HEAD_BLOCK_CHARS {
            open_seq = Some(seq);
            open_chars = text.len() as i64;
        } else {
            open_seq = None;
            open_chars = 0;
        }
        offset = end;
    }
    if counters.head_chars >= HEAD_CHARS {
        open_seq = None;
        open_chars = 0;
    }
    {
        let mut stmt = conn
            .prepare_cached(
                "UPDATE thread_runtime_item_stream_heads SET head_chars = ?, next_seq = ?, \
                 open_seq = ?, open_chars = ?, head_wire_bytes = ?, head_json_units = ?, \
                 head_has_content = ?, head_last_unit = ? WHERE head_id = ?",
            )
            .map_err(sql_failed)?;
        stmt.execute(params![
            counters.head_chars,
            next_seq,
            open_seq,
            open_chars,
            counters.head_wire_bytes,
            counters.head_json_units,
            counters.head_has_content,
            counters.head_last_unit,
            head_id,
        ])
        .map_err(sql_failed)?;
    }
    Ok(units_to_string(&units[head_end as usize..]))
}

fn append_tail(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    stream: &str,
    delta: &str,
) -> OpResult<()> {
    if delta.is_empty() {
        return Ok(());
    }
    let units = utf16_units(delta);
    let state: (i64, i64, i64) = {
        let mut stmt = conn
            .prepare_cached(
                "SELECT next_seq, tail_chars, elided_chars FROM thread_runtime_item_stream_state \
             WHERE thread_id = ? AND item_id = ? AND stream = ?",
            )
            .map_err(sql_failed)?;
        // A failed read must not restart the sequence at zero.
        stmt.query_row(params![thread_id, item_id, stream], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .optional()
        .map_err(sql_failed)?
        .unwrap_or((0, 0, 0))
    };
    let mut next_seq = state.0;
    let mut tail_chars = state.1;
    let mut elided_chars = state.2;
    let mut offset: i64 = 0;
    while offset < units.len() as i64 {
        let end = utf16_safe_slice_end(&units, (units.len() as i64).min(offset + CHUNK_MAX_CHARS));
        let text = units_to_string(&units[offset as usize..end as usize]);
        {
            let mut stmt = conn
                .prepare_cached(
                    "INSERT INTO thread_runtime_item_stream_chunks \
                     (thread_id, item_id, stream, seq, chars, text) VALUES (?, ?, ?, ?, ?, ?)",
                )
                .map_err(sql_failed)?;
            stmt.execute(params![
                thread_id,
                item_id,
                stream,
                next_seq,
                end - offset,
                text
            ])
            .map_err(sql_failed)?;
        }
        next_seq += 1;
        tail_chars += end - offset;
        offset = end;
    }
    let newest_seq = next_seq - 1;
    if tail_chars > TAIL_CHARS {
        while tail_chars > TAIL_CHARS {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT seq, chars FROM thread_runtime_item_stream_chunks \
                     WHERE thread_id = ? AND item_id = ? AND stream = ? ORDER BY seq ASC LIMIT 64",
                )
                .map_err(sql_failed)?;
            let mapped = stmt
                .query_map(params![thread_id, item_id, stream], |row| {
                    Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
                })
                .map_err(sql_failed)?;
            let mut candidates = Vec::new();
            for row in mapped {
                candidates.push(row.map_err(sql_failed)?);
            }
            let mut removed_any = false;
            for (seq, chars) in candidates {
                if tail_chars <= TAIL_CHARS {
                    break;
                }
                if seq >= newest_seq {
                    break;
                }
                conn.execute_cached(
                    "DELETE FROM thread_runtime_item_stream_chunks \
                     WHERE thread_id = ? AND item_id = ? AND stream = ? AND seq = ?",
                    params![thread_id, item_id, stream, seq],
                )
                .map_err(sql_failed)?;
                tail_chars -= chars;
                elided_chars += chars;
                removed_any = true;
            }
            if !removed_any {
                break;
            }
        }
    }
    {
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO thread_runtime_item_stream_state \
                 (thread_id, item_id, stream, next_seq, tail_chars, elided_chars) VALUES (?, ?, ?, ?, ?, ?) \
                 ON CONFLICT(thread_id, item_id, stream) DO UPDATE SET \
                   next_seq = excluded.next_seq, tail_chars = excluded.tail_chars, \
                   elided_chars = excluded.elided_chars",
            )
            .map_err(sql_failed)?;
        stmt.execute(params![
            thread_id,
            item_id,
            stream,
            next_seq,
            tail_chars,
            elided_chars
        ])
        .map_err(sql_failed)?;
    }
    Ok(())
}

fn is_head_key_eligible(stream: &str) -> bool {
    !matches!(
        stream,
        "__proto__"
            | "__defineGetter__"
            | "__defineSetter__"
            | "__lookupGetter__"
            | "__lookupSetter__"
            | "constructor"
            | "hasOwnProperty"
            | "isPrototypeOf"
            | "propertyIsEnumerable"
            | "toLocaleString"
            | "toString"
            | "valueOf"
    )
}

/// Legacy `appendStreamDelta` with an explicit head string; returns the new
/// head text when the head grew.
fn append_stream_delta(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    stream: &str,
    delta: &str,
    head: &str,
) -> OpResult<Option<String>> {
    if delta.is_empty() {
        return Ok(None);
    }
    let head_units = utf16_units(head);
    let delta_units = utf16_units(delta);
    let mut next_head: Option<String> = None;
    let mut remainder_start: i64 = 0;
    if (head_units.len() as i64) < HEAD_CHARS {
        let room = HEAD_CHARS - head_units.len() as i64;
        let safe_end = utf16_safe_slice_end(&delta_units, room);
        let head_end = if safe_end < (delta_units.len() as i64).min(room) {
            safe_end + 2
        } else {
            safe_end
        }
        .min(delta_units.len() as i64);
        let mut combined = head_units.clone();
        combined.extend_from_slice(&delta_units[..head_end as usize]);
        next_head = Some(units_to_string(&combined));
        remainder_start = head_end;
        if remainder_start >= delta_units.len() as i64 {
            return Ok(next_head);
        }
    }
    let remainder = units_to_string(&delta_units[remainder_start as usize..]);
    append_tail(conn, thread_id, item_id, stream, &remainder)?;
    Ok(next_head)
}

/// Mirror `writeItemStreams` (`runtimeStreamStore.ts`).
pub(crate) fn write_item_streams(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    streams: &Map<String, Value>,
) -> OpResult<()> {
    conn.execute_cached(
        "UPDATE thread_runtime_items SET streams = '{}' WHERE thread_id = ? AND item_id = ?",
        params![thread_id, item_id],
    )
    .map_err(sql_failed)?;
    for sql in [
        "DELETE FROM thread_runtime_item_stream_chunks WHERE thread_id = ? AND item_id = ?",
        "DELETE FROM thread_runtime_item_stream_state WHERE thread_id = ? AND item_id = ?",
    ] {
        conn.execute_cached(sql, params![thread_id, item_id])
            .map_err(sql_failed)?;
    }
    let entries: Vec<(&String, &str)> = streams
        .iter()
        .filter_map(|(key, value)| value.as_str().map(|text| (key, text)))
        .collect();
    if entries.iter().all(|(key, _)| is_head_key_eligible(key)) {
        for (stream, text) in entries {
            let Some(head_id) = prepare_head(conn, thread_id, item_id, stream)? else {
                return Ok(());
            };
            let remainder = append_head(conn, head_id, text)?;
            append_tail(conn, thread_id, item_id, stream, &remainder)?;
        }
        return Ok(());
    }
    let mut heads = Map::new();
    for (stream, text) in entries {
        let next = append_stream_delta(conn, thread_id, item_id, stream, text, "")?;
        heads.insert(stream.clone(), Value::String(next.unwrap_or_default()));
    }
    conn.execute_cached(
        "UPDATE thread_runtime_items SET streams = ? WHERE thread_id = ? AND item_id = ?",
        params![json_string(&Value::Object(heads)), thread_id, item_id],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn clear_gap_rows(conn: &Connection, thread_id: &str) -> OpResult<()> {
    conn.execute(
        "DELETE FROM thread_runtime_gaps WHERE thread_id = ?",
        [thread_id],
    )
    .map_err(sql_failed)?;
    // The TypeScript rebase preserves the current boot epoch's touch; the
    // standalone writer has no boot epoch, so every touch is cleared.
    conn.execute(
        "DELETE FROM thread_runtime_epoch_touches WHERE thread_id = ?",
        [thread_id],
    )
    .map_err(sql_failed)?;
    Ok(())
}

pub(super) fn replace_items_in_tx(
    conn: &Connection,
    thread_id: &str,
    items: &[Value],
) -> OpResult<()> {
    conn.execute(
        "DELETE FROM thread_runtime_item_stream_heads WHERE thread_id = ?",
        [thread_id],
    )
    .map_err(sql_failed)?;
    for table in [
        "thread_runtime_item_stream_chunks",
        "thread_runtime_item_stream_state",
    ] {
        conn.execute(
            &format!("DELETE FROM {table} WHERE thread_id = ?"),
            [thread_id],
        )
        .map_err(sql_failed)?;
    }
    if items.is_empty() {
        conn.execute(
            "DELETE FROM thread_runtime_items WHERE thread_id = ?",
            [thread_id],
        )
        .map_err(sql_failed)?;
        return Ok(());
    }
    let mut incoming = std::collections::HashSet::with_capacity(items.len());
    for item in items {
        let id = item["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| failed("Missing snapshot item id"))?;
        if !incoming.insert(id) {
            return Err(failed("Duplicate snapshot item id"));
        }
    }
    let mut stmt = conn
        .prepare("SELECT item_id FROM thread_runtime_items WHERE thread_id = ?")
        .map_err(sql_failed)?;
    let mapped = stmt
        .query_map([thread_id], |row| row.get::<_, String>(0))
        .map_err(sql_failed)?;
    let mut existing = Vec::new();
    for row in mapped {
        existing.push(row.map_err(sql_failed)?);
    }
    drop(stmt);
    for item_id in &existing {
        if !incoming.contains(item_id.as_str()) {
            conn.execute(
                "DELETE FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
                params![thread_id, item_id],
            )
            .map_err(sql_failed)?;
        }
    }
    for (index, item) in items.iter().enumerate() {
        let item_map = super::obj(item)?;
        let item_id = item["id"]
            .as_str()
            .ok_or_else(|| failed("Invalid item id"))?;
        let existing_refs = read_item_refs(conn, thread_id, item_id).map_err(failed)?;
        let (payload_json, refs) = externalize_payload(conn, item_map.get("payload"), None)?;
        conn.execute(
            "INSERT INTO thread_runtime_items \
             (thread_id, item_id, position, type, state, payload, streams, parent_item_id) \
             VALUES (?, ?, ?, ?, ?, ?, '{}', ?) \
             ON CONFLICT(thread_id, item_id) DO UPDATE SET \
               position = excluded.position, type = excluded.type, state = excluded.state, \
               payload = excluded.payload, streams = excluded.streams, \
               parent_item_id = excluded.parent_item_id",
            params![
                thread_id,
                item_id,
                index as i64,
                req_str(item, "type")?,
                req_str(item, "state")?,
                payload_json,
                opt_str_value(item_map.get("parentItemId")),
            ],
        )
        .map_err(sql_failed)?;
        sync_item_refs(conn, thread_id, item_id, &refs, &existing_refs)?;
        let empty = Map::new();
        let streams = item_map
            .get("streams")
            .and_then(Value::as_object)
            .unwrap_or(&empty);
        write_item_streams(conn, thread_id, item_id, streams)?;
    }
    Ok(())
}

fn op_replace_items(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let items = req_value(params, "items")?
        .as_array()
        .ok_or_else(|| failed("items must be an array"))?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    if super::thread_exists(&tx, &thread_id)? {
        clear_gap_rows(&tx, &thread_id)?;
        replace_items_in_tx(&tx, &thread_id, items)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_clear_items(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    tx.execute(
        "DELETE FROM thread_runtime_items WHERE thread_id = ?",
        [&thread_id],
    )
    .map_err(sql_failed)?;
    clear_gap_rows(&tx, &thread_id)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_truncate_after(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let item_id = req_str(params, "itemId")?;
    // Serialize the final activity check with the destructive write. A turn
    // can start while the host is waiting for the accepted prefix to flush.
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let receipt = truncate_in_transaction(&tx, &thread_id, &item_id)?;
    tx.commit().map_err(sql_failed)?;
    Ok(receipt)
}

pub(super) fn truncate_in_transaction(
    tx: &Transaction<'_>,
    thread_id: &str,
    item_id: &str,
) -> OpResult<Value> {
    let active: Option<String> = tx
        .query_row(
            "SELECT status FROM threads WHERE id = ? AND status IN ('working', 'launching')",
            [&thread_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?;
    if let Some(status) = active {
        return Ok(serde_json::json!({"activeStatus": status}));
    }
    if crate::reader::fork::inherited(tx, thread_id, item_id)? {
        return Ok(serde_json::json!({"inherited":true}));
    }
    let checkpoint: Option<i64> = tx
        .query_row(
            "SELECT position FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
            params![thread_id, item_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?;
    let Some(position) = checkpoint else {
        return Ok(
            serde_json::json!({"truncated": false, "clearedInterruptedTurn": false, "removedCompletedTurnAnchors": []}),
        );
    };
    let mut stmt = tx
        .prepare(
            "SELECT anchor_item_id FROM thread_completed_turns \
             WHERE thread_id = ? AND anchor_item_id IN (\
               SELECT item_id FROM thread_runtime_items WHERE thread_id = ? AND position > ?)",
        )
        .map_err(sql_failed)?;
    let mapped = stmt
        .query_map(params![thread_id, thread_id, position], |row| {
            row.get::<_, String>(0)
        })
        .map_err(sql_failed)?;
    let mut anchors = Vec::new();
    for row in mapped {
        anchors.push(row.map_err(sql_failed)?);
    }
    drop(stmt);
    tx.execute(
        "DELETE FROM thread_completed_turns \
         WHERE thread_id = ? AND anchor_item_id IN (\
           SELECT item_id FROM thread_runtime_items WHERE thread_id = ? AND position > ?)",
        params![thread_id, thread_id, position],
    )
    .map_err(sql_failed)?;
    tx.execute(
        "DELETE FROM checkpoint_repositories \
         WHERE thread_id = ? AND restore_phase = 'none' AND checkpoint_item_id IN (\
           SELECT item_id FROM thread_runtime_items WHERE thread_id = ? AND position > ?)",
        params![thread_id, thread_id, position],
    )
    .map_err(sql_failed)?;
    let deleted = tx
        .execute(
            "DELETE FROM thread_runtime_items WHERE thread_id = ? AND position > ?",
            params![thread_id, position],
        )
        .map_err(sql_failed)?;
    let truncated = deleted > 0;
    let cleared_interrupted_turn = truncated && tx.execute(
            "UPDATE threads SET interrupted_turn = NULL WHERE id = ? AND interrupted_turn IS NOT NULL",
            [&thread_id],
        )
        .map_err(sql_failed)? > 0;
    let mut deduped: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for anchor in anchors {
        if seen.insert(anchor.clone()) {
            deduped.push(Value::String(anchor));
        }
    }
    Ok(serde_json::json!({
        "truncated": truncated,
        "clearedInterruptedTurn": cleared_interrupted_turn,
        "removedCompletedTurnAnchors": deduped,
    }))
}

fn turn_fields(turn: &Value) -> OpResult<(String, String, Option<String>)> {
    let map = turn
        .as_object()
        .ok_or_else(|| failed("turn must be an object"))?;
    Ok((
        str_field(map, "startedAt").unwrap_or("").to_string(),
        str_field(map, "endedAt").unwrap_or("").to_string(),
        opt_str_value(map.get("anchorItemId")),
    ))
}

fn nested_turn(params: &Value) -> OpResult<&Value> {
    match params.get("turn") {
        Some(value) => Ok(value),
        None => Ok(params),
    }
}

fn op_append_turn(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let (started_at, ended_at, anchor) = turn_fields(nested_turn(params)?)?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    if !super::thread_exists(&tx, &thread_id)? {
        return Ok(Value::Null);
    }
    let duplicate: bool = tx
        .query_row(
            "SELECT 1 FROM thread_completed_turns WHERE thread_id = ? AND started_at = ? AND ended_at = ? LIMIT 1",
            params![thread_id, started_at, ended_at],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(sql_failed)?
        .is_some();
    if duplicate {
        return Ok(Value::Null);
    }
    let idx: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(idx), -1) + 1 FROM thread_completed_turns WHERE thread_id = ?",
            [&thread_id],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    tx.execute(
        "INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id) \
         VALUES (?, ?, ?, ?, ?)",
        params![thread_id, idx, started_at, ended_at, anchor],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_replace_turns(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let turns = req_value(params, "turns")?
        .as_array()
        .ok_or_else(|| failed("turns must be an array"))?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    if super::thread_exists(&tx, &thread_id)? {
        replace_turns_in_tx(&tx, &thread_id, turns)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

pub(super) fn replace_turns_in_tx(
    tx: &Connection,
    thread_id: &str,
    turns: &[Value],
) -> OpResult<()> {
    tx.execute(
        "DELETE FROM thread_completed_turns WHERE thread_id = ? AND idx >= ?",
        params![thread_id, turns.len() as i64],
    )
    .map_err(sql_failed)?;
    for (index, turn) in turns.iter().enumerate() {
        let (started_at, ended_at, anchor) = turn_fields(turn)?;
        tx.execute(
            "INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id) \
             VALUES (?, ?, ?, ?, ?) \
             ON CONFLICT(thread_id, idx) DO UPDATE SET \
               started_at = excluded.started_at, ended_at = excluded.ended_at, \
               anchor_item_id = excluded.anchor_item_id",
            params![thread_id, index as i64, started_at, ended_at, anchor],
        )
        .map_err(sql_failed)?;
    }
    Ok(())
}

fn op_replace_context_usage(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    replace_usage_in_tx(conn, &thread_id, params.get("usage"))?;
    Ok(Value::Null)
}

pub(super) fn replace_usage_in_tx(
    conn: &Connection,
    thread_id: &str,
    usage: Option<&Value>,
) -> OpResult<()> {
    match usage {
        None | Some(Value::Null) => {
            conn.execute(
                "DELETE FROM thread_context_usage WHERE thread_id = ?",
                [thread_id],
            )
            .map_err(sql_failed)?;
        }
        Some(value) => {
            conn.execute(
                "INSERT INTO thread_context_usage (thread_id, usage) VALUES (?, ?) \
                 ON CONFLICT(thread_id) DO UPDATE SET usage = excluded.usage",
                params![thread_id, json_string(value)],
            )
            .map_err(sql_failed)?;
        }
    }
    Ok(())
}

fn prune_trailing_reasoning(conn: &Connection, thread_id: &str) -> OpResult<()> {
    conn.execute(
        "DELETE FROM thread_runtime_items \
         WHERE thread_id = ? AND type = 'reasoning' AND parent_item_id IS NULL \
           AND position > COALESCE((\
             SELECT MAX(position) FROM thread_runtime_items \
             WHERE thread_id = ? AND parent_item_id IS NULL \
               AND type NOT IN ('reasoning', 'plan', 'error')\
           ), -1)",
        params![thread_id, thread_id],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn op_prune_reasoning(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    prune_trailing_reasoning(conn, &thread_id)?;
    Ok(Value::Null)
}

// ── apply_runtime_event_batches / apply_thread_runtime_events ────────
//
// Port of `applyRuntimeEventBatchesNow` / `applyThreadRuntimeEventsNow`
// (`runtimeItemsWriter.ts`) including SQLite inline-image externalization,
// payload-origin custody, the schema-53 stream head/tail writer, and the
// same-transaction usage ledger (`usageLedger.ts`, including historical
// price estimation via `usage_ledger::finalize_sample`, matching `cluster6`).

const RUNTIME_BUSY_TIMEOUT_MS: u64 = 250;
const RUNTIME_REQUEST_ITEM_TYPE: &str = "pending_request";
const PAYLOAD_ORIGIN_FORMAT_VERSION: i64 = 1;

#[derive(Clone, Debug)]
struct PayloadOrigin {
    format_owner_key: String,
    origin_format_version: i64,
}

fn make_origin(format_owner_key: &str) -> Option<PayloadOrigin> {
    if is_valid_owner_key(format_owner_key) {
        Some(PayloadOrigin {
            format_owner_key: format_owner_key.to_string(),
            origin_format_version: PAYLOAD_ORIGIN_FORMAT_VERSION,
        })
    } else {
        None
    }
}

fn owns_payload(event: &Value) -> bool {
    let Some(map) = event.as_object() else {
        return false;
    };
    match str_field(map, "type").unwrap_or("") {
        "item.started" => {
            str_field(map, "itemType").unwrap_or("") != "user_message"
                && map.contains_key("payload")
        }
        "item.updated" | "item.completed" => map.contains_key("payload"),
        _ => false,
    }
}

fn build_origin_map(
    batches: &[ParsedBatch],
    origins: Option<&Value>,
) -> HashMap<(usize, usize), PayloadOrigin> {
    let mut out: HashMap<(usize, usize), PayloadOrigin> = HashMap::new();
    let Some(entries) = origins.and_then(Value::as_array) else {
        return out;
    };
    for entry in entries {
        let Some(parts) = entry.as_array() else {
            continue;
        };
        if parts.len() != 3 {
            continue;
        }
        let (Some(batch_idx), Some(event_idx), Some(key)) =
            (parts[0].as_u64(), parts[1].as_u64(), parts[2].as_str())
        else {
            continue;
        };
        let Some(origin) = make_origin(key) else {
            continue;
        };
        let Some(event) = batches
            .get(batch_idx as usize)
            .and_then(|batch| batch.events.get(event_idx as usize))
        else {
            continue;
        };
        if !owns_payload(event) {
            continue;
        }
        out.insert((batch_idx as usize, event_idx as usize), origin);
    }
    out
}

struct ParsedBatch<'a> {
    thread_id: String,
    events: &'a [Value],
}

fn parse_batches(params: &Value) -> OpResult<Vec<ParsedBatch<'_>>> {
    let Some(batch_values) = params.get("batches").and_then(Value::as_array) else {
        return Err(failed("params.batches must be an array"));
    };
    let mut batches = Vec::with_capacity(batch_values.len());
    for batch in batch_values {
        let Some(map) = batch.as_object() else {
            return Err(failed("params.batches entries must be objects"));
        };
        let thread_id = str_field(map, "threadId")
            .ok_or_else(|| failed("batch.threadId must be a string"))?
            .to_string();
        let Some(events) = map.get("events").and_then(Value::as_array) else {
            return Err(failed("batch.events must be an array"));
        };
        batches.push(ParsedBatch { thread_id, events });
    }
    Ok(batches)
}

struct ItemRow {
    item_type: String,
    state: String,
    payload: Option<String>,
}

fn read_item_row(conn: &Connection, thread_id: &str, item_id: &str) -> OpResult<Option<ItemRow>> {
    match conn.query_row_cached(
        "SELECT type, state, payload FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
        params![thread_id, item_id],
        |row| {
            Ok(ItemRow {
                item_type: row.get(0)?,
                state: row.get(1)?,
                payload: row.get(2)?,
            })
        },
    ) {
        Ok(row) => Ok(Some(row)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(error) => Err(sql_failed(error)),
    }
}

fn update_runtime_item(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    state: &str,
    payload: Option<&str>,
) -> OpResult<usize> {
    conn.execute_cached(
        "UPDATE thread_runtime_items SET state = ?, payload = ? WHERE thread_id = ? AND item_id = ?",
        params![state, payload, thread_id, item_id],
    )
    .map_err(sql_failed)
}

fn previous_payload(row: &ItemRow) -> Option<Value> {
    match &row.payload {
        Some(raw) if !raw.is_empty() => serde_json::from_str(raw).ok(),
        _ => None,
    }
}

fn existing_item_refs(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    row: &ItemRow,
) -> OpResult<Vec<(String, String)>> {
    match &row.payload {
        Some(raw) if !raw.is_empty() => read_item_refs(conn, thread_id, item_id).map_err(failed),
        _ => Ok(Vec::new()),
    }
}

fn is_json_object(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

fn object_entries(value: &Value) -> Vec<(String, Value)> {
    match value {
        Value::Object(map) => map
            .iter()
            .map(|(key, entry)| (key.clone(), entry.clone()))
            .collect(),
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(index, entry)| (index.to_string(), entry.clone()))
            .collect(),
        _ => Vec::new(),
    }
}

/// `mergePayload`: shallow object merge; either side non-object replaces.
fn merge_payload(previous: &Option<Value>, next: Option<&Value>) -> Option<Value> {
    match (previous, next) {
        (Some(prev), Some(next_value)) if is_json_object(prev) && is_json_object(next_value) => {
            let mut merged = Map::new();
            for (key, entry) in object_entries(prev) {
                merged.insert(key, entry);
            }
            for (key, entry) in object_entries(next_value) {
                merged.insert(key, entry);
            }
            Some(Value::Object(merged))
        }
        (_, Some(next_value)) => Some(next_value.clone()),
        (_, None) => None,
    }
}

pub(crate) type ItemImageRefs = Vec<(String, String)>;
pub(crate) type RetainedImageRefs<'a> = (&'a Option<Value>, &'a ItemImageRefs);
pub(crate) type ExternalizedPayload = (Option<String>, ItemImageRefs);

/// `externalizeRuntimeItemPayload`: returns `(persisted_json, refs)`.
/// `retained` is `(previous_payload, existing_refs)` for merge writes.
pub(crate) fn externalize_payload(
    conn: &Connection,
    payload: Option<&Value>,
    retained: Option<RetainedImageRefs<'_>>,
) -> OpResult<ExternalizedPayload> {
    let Some(payload) = payload else {
        return Ok((None, Vec::new()));
    };
    let mut next_payload = std::borrow::Cow::Borrowed(payload);
    let mut refs: Vec<(String, String)> = Vec::new();
    let push_ref = |refs: &mut Vec<(String, String)>, path_json: String, hash: String| {
        if let Some(existing) = refs.iter_mut().find(|(path, _)| *path == path_json) {
            existing.1 = hash;
        } else {
            refs.push((path_json, hash));
        }
    };
    if let Some((previous, existing_refs)) = retained
        && !existing_refs.is_empty()
    {
        for (path_json, blob_hash) in existing_refs {
            let Some(path) = parse_stored_path(path_json) else {
                continue;
            };
            let previous_value = previous.as_ref().and_then(|prev| read_at_path(prev, &path));
            let current_value = read_at_path(&next_payload, &path);
            if let (Some(prev_value), Some(cur_value)) = (previous_value, current_value)
                && prev_value == cur_value
                && let Some(stub) = is_persisted_stub(cur_value)
                && stub.get("hash").and_then(Value::as_str) == Some(blob_hash.as_str())
            {
                push_ref(&mut refs, path_json.clone(), blob_hash.clone());
            }
        }
    }
    let mut locations: Vec<(
        Vec<Value>,
        String,
        crate::migrations::transforms::ImageClassification,
    )> = Vec::new();
    collect_deep_locations(&next_payload, &mut Vec::new(), 0, &mut locations);
    for (path, value, classification) in locations {
        if path.is_empty() {
            continue;
        }
        let Some(extracted) = extract_canonical_inline_image(&value, &classification) else {
            continue;
        };
        conn.execute_cached(
            "INSERT OR IGNORE INTO runtime_inline_image_blobs
               (blob_hash, encoding, header, mime, raw_bytes, inline_utf8_bytes, width, height)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                extracted.hash,
                extracted.encoding,
                extracted.header,
                extracted.mime,
                extracted.raw_bytes,
                extracted.inline_utf8_bytes,
                extracted.width,
                extracted.height
            ],
        )
        .map_err(sql_failed)?;
        let mut stub = Map::new();
        stub.insert("$poracodeInlineImageBlob".to_string(), Value::from(1));
        stub.insert("hash".to_string(), Value::String(extracted.hash.clone()));
        stub.insert("mime".to_string(), Value::String(extracted.mime.clone()));
        stub.insert(
            "bytes".to_string(),
            Value::from(extracted.inline_utf8_bytes),
        );
        if extracted.width.is_some() && extracted.height.is_some() {
            stub.insert(
                "width".to_string(),
                Value::from(extracted.width.unwrap_or_default()),
            );
            stub.insert(
                "height".to_string(),
                Value::from(extracted.height.unwrap_or_default()),
            );
            stub.insert("oriented".to_string(), Value::from(1));
        }
        let path_json = json_string(&Value::Array(path.clone()));
        set_at_path(next_payload.to_mut(), &path, Value::Object(stub));
        push_ref(&mut refs, path_json, extracted.hash);
    }
    Ok((Some(json_string(&next_payload)), refs))
}

pub(crate) fn sync_item_refs(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    refs: &[(String, String)],
    existing_refs: &[(String, String)],
) -> OpResult<()> {
    sync_item_image_refs(conn, thread_id, item_id, refs, existing_refs).map_err(failed)
}

fn read_stored_origin(conn: &Connection, thread_id: &str, item_id: &str) -> Option<PayloadOrigin> {
    read_runtime_payload_origin(conn, thread_id, item_id).map(|(key, version)| PayloadOrigin {
        format_owner_key: key,
        origin_format_version: version,
    })
}

/// `originForRuntimePayloadMerge` (runtimePayloadOriginWriteCustody.ts).
fn origin_for_payload_merge(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    current: Option<PayloadOrigin>,
    previous: &Option<Value>,
    next: Option<&Value>,
) -> Option<PayloadOrigin> {
    let current = current?;
    let previous_is_object = previous.as_ref().is_some_and(is_json_object);
    let next_is_object = next.is_some_and(is_json_object);
    if !previous_is_object || !next_is_object {
        return Some(current);
    }
    let prior = read_stored_origin(conn, thread_id, item_id)?;
    if prior.format_owner_key == current.format_owner_key
        && prior.origin_format_version == current.origin_format_version
    {
        Some(current)
    } else {
        None
    }
}

/// `installRuntimeItemPayloadOrigin`: runs after the item SQL write, inside
/// the same transaction; the update trigger has already cleared stale proof.
fn install_payload_origin(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    item_type: &str,
    installed_payload: Option<&str>,
    sql_changes: usize,
    origin: Option<&PayloadOrigin>,
) -> OpResult<()> {
    if sql_changes != 1 || item_type == "user_message" {
        return Ok(());
    }
    let Some(origin) = origin else {
        return Ok(());
    };
    if origin.origin_format_version != PAYLOAD_ORIGIN_FORMAT_VERSION
        || !is_valid_owner_key(&origin.format_owner_key)
    {
        return Err(failed(
            "Unsupported payload origin format version or format owner key.",
        ));
    }
    let foreign_keys: i64 = conn
        .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
        .map_err(sql_failed)?;
    if foreign_keys != 1 {
        return Err(failed(
            "Payload origin installation requires foreign-key enforcement.",
        ));
    }
    let row = read_item_row(conn, thread_id, item_id)?;
    let Some(row) = row else {
        return Err(failed(
            "Payload origin installation requires an existing runtime item.",
        ));
    };
    if row.item_type != item_type || row.payload.as_deref() != installed_payload {
        return Err(failed(
            "Payload origin installation does not match the installed type and payload.",
        ));
    }
    conn.execute(
        "INSERT INTO thread_runtime_item_payload_origins
           (thread_id, item_id, format_owner_key, origin_format_version)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(thread_id, item_id) DO UPDATE SET
           format_owner_key = excluded.format_owner_key,
           origin_format_version = excluded.origin_format_version",
        params![
            thread_id,
            item_id,
            origin.format_owner_key,
            origin.origin_format_version
        ],
    )
    .map_err(sql_failed)?;
    Ok(())
}

// ── RuntimeItemStreamWriter (content.delta) ──────────────────────────

enum PreparedHead {
    Missing,
    Legacy {
        state: String,
        streams: Option<String>,
    },
    Ready {
        state: String,
        head_id: Option<i64>,
    },
}

fn peek_head_id(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    stream: &str,
) -> OpResult<Option<(i64, i64)>> {
    let row: Option<(i64, i64)> = conn
        .query_row_cached(
            "SELECT head_id, head_has_content FROM thread_runtime_item_stream_heads \
             WHERE thread_id = ? AND item_id = ? AND stream_key = ?",
            params![
                thread_id,
                item_id,
                json_string(&Value::String(stream.to_string()))
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sql_failed)?;
    Ok(row)
}

fn item_stream_indexed(conn: &Connection, thread_id: &str, item_id: &str) -> OpResult<bool> {
    let indexed: i64 = conn
        .query_row_cached(
            "SELECT CASE WHEN EXISTS (SELECT 1 FROM thread_runtime_item_stream_heads \
             WHERE thread_id = ? AND item_id = ?) THEN 1 ELSE 0 END",
            params![thread_id, item_id],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    Ok(indexed != 0)
}

fn is_stream_head_seed(value: &Value) -> bool {
    let Some(map) = value.as_object() else {
        return false;
    };
    map.iter().all(|(key, entry)| {
        is_head_key_eligible(key)
            && entry
                .as_str()
                .is_some_and(|text| utf16_len(text) <= HEAD_CHARS + 1)
    })
}

fn read_effective_heads(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    seed_raw: Option<&str>,
) -> OpResult<Map<String, Value>> {
    let seed: Value = match seed_raw {
        None | Some("") => Value::Object(Map::new()),
        Some(raw) => serde_json::from_str(raw)
            .map_err(|_| failed("Invalid indexed runtime stream head seed."))?,
    };
    if !is_stream_head_seed(&seed) {
        return Err(failed("Invalid indexed runtime stream head seed."));
    }
    let mut stmt = conn
        .prepare(
            "SELECT head_id, stream_key, seed_chars, next_seq \
             FROM thread_runtime_item_stream_heads \
             WHERE thread_id = ? AND item_id = ? ORDER BY stream_order ASC",
        )
        .map_err(sql_failed)?;
    let mapped = stmt
        .query_map(params![thread_id, item_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(sql_failed)?;
    let mut heads = Vec::new();
    for row in mapped {
        heads.push(row.map_err(sql_failed)?);
    }
    drop(stmt);
    let mut result = Map::new();
    for (head_id, stream_key, seed_chars, next_seq) in heads {
        let stream: String = serde_json::from_str::<Value>(&stream_key)
            .ok()
            .and_then(|value| value.as_str().map(str::to_string))
            .ok_or_else(|| failed("Invalid runtime stream head key."))?;
        let mut text = String::new();
        if seed_chars > 0 {
            let visible = seed
                .as_object()
                .and_then(|map| map.get(&stream))
                .and_then(Value::as_str)
                .ok_or_else(|| failed("Invalid runtime stream head seed length."))?;
            if utf16_len(visible) != seed_chars {
                return Err(failed("Invalid runtime stream head seed length."));
            }
            text.push_str(visible);
        }
        // A pair can lie across two blocks, so decode all units at once.
        let mut units: Vec<u16> = Vec::new();
        for seq in 0..next_seq {
            let data: Vec<u8> = conn
                .query_row(
                    "SELECT data FROM thread_runtime_item_stream_head_blocks \
                     WHERE head_id = ? AND seq = ?",
                    params![head_id, seq],
                    |row| row.get(0),
                )
                .map_err(|_| failed("Runtime stream head block is missing."))?;
            units.extend(
                data.as_chunks::<2>()
                    .0
                    .iter()
                    .map(|chunk| u16::from_le_bytes(*chunk)),
            );
        }
        text.push_str(&String::from_utf16_lossy(&units));
        result.insert(stream, Value::String(text));
    }
    Ok(result)
}

fn prepare_stream_head(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    stream: &str,
    create_stream: bool,
) -> OpResult<PreparedHead> {
    let item: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT state, streams FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
            params![thread_id, item_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sql_failed)?;
    let Some((state, streams_raw)) = item else {
        return Ok(PreparedHead::Missing);
    };
    let indexed = item_stream_indexed(conn, thread_id, item_id)?;
    if !is_head_key_eligible(stream) {
        if !indexed {
            return Ok(PreparedHead::Legacy {
                state,
                streams: streams_raw,
            });
        }
        let effective = read_effective_heads(conn, thread_id, item_id, streams_raw.as_deref())?;
        return Ok(PreparedHead::Legacy {
            state,
            streams: Some(json_string(&Value::Object(effective))),
        });
    }
    if !indexed {
        let seed: Option<Value> = match streams_raw.as_deref() {
            None | Some("") => Some(Value::Object(Map::new())),
            Some(raw) => serde_json::from_str(raw).ok(),
        };
        match &seed {
            Some(seed_value) if is_stream_head_seed(seed_value) => {
                let mut ordinal: i64 = 0;
                if let Some(seed_map) = seed_value.as_object() {
                    for (key, text) in seed_map {
                        if let Some(text) = text.as_str() {
                            insert_head(conn, thread_id, item_id, key, ordinal, text)?;
                            ordinal += 1;
                        }
                    }
                }
            }
            _ => {
                return Ok(PreparedHead::Legacy {
                    state,
                    streams: streams_raw,
                });
            }
        }
    }
    let existing = peek_head_id(conn, thread_id, item_id, stream)?;
    if let Some((head_id, _)) = existing {
        return Ok(PreparedHead::Ready {
            state,
            head_id: Some(head_id),
        });
    }
    if create_stream {
        let ordinal: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(stream_order), -1) + 1 FROM thread_runtime_item_stream_heads \
                 WHERE thread_id = ? AND item_id = ?",
                params![thread_id, item_id],
                |row| row.get(0),
            )
            .map_err(sql_failed)?;
        let head_id = insert_head(conn, thread_id, item_id, stream, ordinal, "")?;
        return Ok(PreparedHead::Ready {
            state,
            head_id: Some(head_id),
        });
    }
    Ok(PreparedHead::Ready {
        state,
        head_id: None,
    })
}

fn legacy_head_map(streams: Option<&str>) -> OpResult<Map<String, Value>> {
    match streams {
        None | Some("") => Ok(Map::new()),
        Some(raw) => {
            let parsed: Value = serde_json::from_str(raw)
                .map_err(|_| failed("Invalid runtime stream head seed."))?;
            match parsed {
                Value::Object(map) => Ok(map),
                _ => Ok(Map::new()),
            }
        }
    }
}

fn clear_item_stream(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    stream: &str,
) -> OpResult<()> {
    for table in [
        "thread_runtime_item_stream_chunks",
        "thread_runtime_item_stream_state",
    ] {
        conn.execute(
            &format!("DELETE FROM {table} WHERE thread_id = ? AND item_id = ? AND stream = ?"),
            params![thread_id, item_id, stream],
        )
        .map_err(sql_failed)?;
    }
    Ok(())
}

fn reset_stream_head(conn: &Connection, head_id: i64) -> OpResult<()> {
    conn.execute(
        "DELETE FROM thread_runtime_item_stream_head_blocks WHERE head_id = ?",
        [head_id],
    )
    .map_err(sql_failed)?;
    conn.execute(
        "UPDATE thread_runtime_item_stream_heads SET seed_chars = 0, head_chars = 0, \
         next_seq = 0, open_seq = NULL, open_chars = 0, head_wire_bytes = 0, \
         head_json_units = 0, head_has_content = 0, head_last_unit = -1 WHERE head_id = ?",
        [head_id],
    )
    .map_err(sql_failed)?;
    Ok(())
}

enum CachedStream {
    Indexed {
        item_id: String,
        stream: String,
        state: String,
        head_id: Option<i64>,
    },
    Legacy {
        item_id: String,
        stream: String,
        state: String,
        head: Map<String, Value>,
    },
}

/// Port of `RuntimeItemStreamWriter`: one consecutive stream cached per
/// transaction prefix; invalidated by every non-`content.delta` event.
struct StreamWriter {
    cached: Option<CachedStream>,
}

impl StreamWriter {
    fn new() -> Self {
        Self { cached: None }
    }

    fn invalidate(&mut self) {
        self.cached = None;
    }

    fn append(&mut self, conn: &Connection, thread_id: &str, event: &Value) -> OpResult<()> {
        let Some(event_map) = event.as_object() else {
            return Err(failed("content.delta event must be an object"));
        };
        let item_id = str_field(event_map, "itemId")
            .ok_or_else(|| failed("content.delta itemId must be a string"))?
            .to_string();
        let stream = str_field(event_map, "stream")
            .ok_or_else(|| failed("content.delta stream must be a string"))?
            .to_string();
        let delta = str_field(event_map, "delta")
            .ok_or_else(|| failed("content.delta delta must be a string"))?
            .to_string();
        let replace = event_map
            .get("replace")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if replace {
            self.invalidate();
        }
        let create_stream = replace || !delta.is_empty();
        let needs_prepare = match &self.cached {
            None => true,
            Some(CachedStream::Indexed {
                item_id: cached_item,
                stream: cached_stream,
                head_id,
                ..
            }) => {
                cached_item != &item_id
                    || cached_stream != &stream
                    || (head_id.is_none() && create_stream)
            }
            Some(CachedStream::Legacy {
                item_id: cached_item,
                stream: cached_stream,
                ..
            }) => cached_item != &item_id || cached_stream != &stream,
        };
        if needs_prepare {
            match prepare_stream_head(conn, thread_id, &item_id, &stream, create_stream)? {
                PreparedHead::Missing => {
                    self.cached = None;
                    return Ok(());
                }
                PreparedHead::Ready { state, head_id } => {
                    self.cached = Some(CachedStream::Indexed {
                        item_id: item_id.clone(),
                        stream: stream.clone(),
                        state,
                        head_id,
                    });
                }
                PreparedHead::Legacy { state, streams } => {
                    let head = legacy_head_map(streams.as_deref())?;
                    self.cached = Some(CachedStream::Legacy {
                        item_id: item_id.clone(),
                        stream: stream.clone(),
                        state,
                        head,
                    });
                }
            }
        }
        let Some(cached) = self.cached.take() else {
            return Ok(());
        };
        match cached {
            CachedStream::Indexed { state, head_id, .. } => {
                let next_state = if state == "completed" {
                    "completed"
                } else {
                    "updated"
                };
                if replace {
                    clear_item_stream(conn, thread_id, &item_id, &stream)?;
                    let head_id =
                        head_id.ok_or_else(|| failed("Runtime stream head is missing."))?;
                    reset_stream_head(conn, head_id)?;
                }
                if let Some(head_id) = head_id
                    && !delta.is_empty()
                {
                    let remainder = append_head(conn, head_id, &delta)?;
                    append_tail(conn, thread_id, &item_id, &stream, &remainder)?;
                }
                if state != next_state {
                    conn.execute(
                        "UPDATE thread_runtime_items SET state = ? WHERE thread_id = ? AND item_id = ?",
                        params![next_state, thread_id, item_id],
                    )
                    .map_err(sql_failed)?;
                }
                self.cached = Some(CachedStream::Indexed {
                    item_id,
                    stream,
                    state: next_state.to_string(),
                    head_id,
                });
            }
            CachedStream::Legacy {
                state, mut head, ..
            } => {
                let next_state = if state == "completed" {
                    "completed"
                } else {
                    "updated"
                };
                if replace {
                    clear_item_stream(conn, thread_id, &item_id, &stream)?;
                    head.insert(stream.clone(), Value::String(String::new()));
                }
                let current_head = head
                    .get(&stream)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let appended =
                    append_stream_delta(conn, thread_id, &item_id, &stream, &delta, &current_head)?;
                if appended.is_none() && !replace {
                    if state != next_state {
                        conn.execute(
                            "UPDATE thread_runtime_items SET state = ? WHERE thread_id = ? AND item_id = ?",
                            params![next_state, thread_id, item_id],
                        )
                        .map_err(sql_failed)?;
                    }
                } else {
                    head.insert(stream.clone(), Value::String(appended.unwrap_or_default()));
                    conn.execute(
                        "UPDATE thread_runtime_items SET state = ?, streams = ? \
                         WHERE thread_id = ? AND item_id = ?",
                        params![
                            next_state,
                            json_string(&Value::Object(head.clone())),
                            thread_id,
                            item_id
                        ],
                    )
                    .map_err(sql_failed)?;
                }
                self.cached = Some(CachedStream::Legacy {
                    item_id,
                    stream,
                    state: next_state.to_string(),
                    head,
                });
            }
        }
        Ok(())
    }
}

fn js_text_has_content(text: &str) -> bool {
    text.encode_utf16().any(|unit| !is_js_whitespace(unit))
}

fn tail_has_content(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    stream: &str,
) -> OpResult<bool> {
    let mut stmt = conn
        .prepare(
            "SELECT text FROM thread_runtime_item_stream_chunks \
             WHERE thread_id = ? AND item_id = ? AND stream = ?",
        )
        .map_err(sql_failed)?;
    let mapped = stmt
        .query_map(params![thread_id, item_id, stream], |row| {
            row.get::<_, String>(0)
        })
        .map_err(sql_failed)?;
    for row in mapped {
        if js_text_has_content(&row.map_err(sql_failed)?) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `runtimeWriterStreamHasContent`: indexed heads answer from counters plus
/// tails; legacy seeds keep the writer's refusal on malformed shapes.
fn writer_stream_has_content(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    stream: &str,
) -> OpResult<bool> {
    let peeked = peek_head_id(conn, thread_id, item_id, stream)?;
    if let Some((_, has_content)) = peeked
        && has_content == 1
    {
        return Ok(true);
    }
    if peeked.is_some() || item_stream_indexed(conn, thread_id, item_id)? {
        return tail_has_content(conn, thread_id, item_id, stream);
    }
    let raw: Option<String> = conn
        .query_row(
            "SELECT streams FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
            params![thread_id, item_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?
        .flatten();
    let seed: Value = match raw.as_deref() {
        None | Some("") => Value::Object(Map::new()),
        Some(text) => {
            serde_json::from_str(text).map_err(|_| failed("Invalid runtime stream head seed."))?
        }
    };
    let value = match &seed {
        Value::Object(map) => map.get(stream).cloned(),
        Value::Array(_) => None,
        _ => return Err(failed("Invalid runtime stream head seed.")),
    };
    match value {
        None | Some(Value::Null) => tail_has_content(conn, thread_id, item_id, stream),
        Some(Value::String(text)) => {
            Ok(js_text_has_content(&text) || tail_has_content(conn, thread_id, item_id, stream)?)
        }
        Some(_) => Err(failed("Invalid runtime stream head seed.")),
    }
}

// ── Usage ledger (same transaction as the runtime items) ─────────────

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

struct UiEventRow {
    ts: i64,
    provider: String,
    model: Option<String>,
    value: i64,
    cost_details: String,
}

fn process_usage_event(
    conn: &Connection,
    thread_id: &str,
    thread_provider: &str,
    thread_model: Option<&str>,
    event: &Value,
) -> OpResult<Option<UiEventRow>> {
    let Some(usage) = event.get("usage").and_then(Value::as_object) else {
        return Ok(None);
    };
    let helper = usage.get("helper").and_then(Value::as_object).cloned();
    let provider = helper
        .as_ref()
        .and_then(|map| map.get("agentKind").and_then(Value::as_str))
        .map(str::to_string)
        .unwrap_or_else(|| thread_provider.to_string());
    let ts = usage
        .get("occurredAt")
        .and_then(Value::as_i64)
        .unwrap_or_else(now_ms);
    let counter = usage
        .get("counter")
        .and_then(Value::as_i64)
        .ok_or_else(|| failed("usage.counter must be a number"))?;
    let scope_id = usage
        .get("scopeId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let epoch = usage.get("epoch").and_then(Value::as_i64).unwrap_or(0);
    let fresh = usage.get("fresh").and_then(Value::as_bool).unwrap_or(false);
    let cumulative = usage
        .get("counterKind")
        .and_then(Value::as_str)
        .is_some_and(|kind| kind == "cumulative");
    let sample_id = usage
        .get("sampleId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let tokens = parse_tokens(usage.get("tokens"));
    let observed = usage.get("cost").and_then(|value| parse_money(Some(value)));

    let Some(outcome) = account_sample(
        conn, &provider, &scope_id, epoch, counter, fresh, cumulative, &sample_id, ts, tokens,
        observed,
    )?
    else {
        return Ok(None);
    };
    let usage_model = usage
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_string);
    let accounted = finalize_sample(
        conn,
        thread_id,
        &provider,
        usage_model.as_deref(),
        thread_model,
        helper.as_ref(),
        outcome,
        ts,
    )?;
    Ok(Some(UiEventRow {
        ts,
        provider,
        model: accounted.model,
        value: accounted.amount,
        cost_details: accounted.cost_details,
    }))
}

fn record_usage_spent(conn: &Connection, thread_id: &str, events: &[Value]) -> OpResult<()> {
    let spent: Vec<&Value> = events
        .iter()
        .filter(|event| {
            event
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|kind| kind == "usage.spent")
        })
        .collect();
    if spent.is_empty() {
        return Ok(());
    }
    let thread: Option<(String, String)> = conn
        .query_row(
            "SELECT agent_kind, config FROM threads WHERE id = ?",
            [thread_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sql_failed)?;
    let Some((thread_provider, config_raw)) = thread else {
        return Ok(());
    };
    let thread_model: Option<String> =
        serde_json::from_str::<Value>(&config_raw)
            .ok()
            .and_then(|value| {
                value
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            });
    let mut rows: Vec<UiEventRow> = Vec::new();
    for event in spent {
        if let Some(row) = process_usage_event(
            conn,
            thread_id,
            &thread_provider,
            thread_model.as_deref(),
            event,
        )? {
            rows.push(row);
        }
    }
    for row in rows {
        conn.execute(
            "INSERT INTO usage_events (ts, kind, provider, model, mode, fast, effort, name, value, cost_details) \
             VALUES (?, 'tokens_v2', ?, ?, NULL, 0, NULL, NULL, ?, ?)",
            params![row.ts, row.provider, row.model, row.value, row.cost_details],
        )
        .map_err(sql_failed)?;
    }
    Ok(())
}

// ── Transaction runner (scoped busy_timeout, certified rollback) ─────

enum ImmediateOutcome {
    Committed,
    RolledBack(OpError),
    Thrown(OpError),
}

fn restore_busy_timeout(conn: &Connection, previous_ms: i64) {
    let _ = conn.busy_timeout(Duration::from_millis(previous_ms.max(0) as u64));
}

fn run_immediate<F>(conn: &Connection, body: F) -> ImmediateOutcome
where
    F: FnOnce(&Connection) -> OpResult<()>,
{
    let previous_busy: i64 = conn
        .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
        .unwrap_or(5_000);
    let _ = conn.busy_timeout(Duration::from_millis(RUNTIME_BUSY_TIMEOUT_MS));
    if let Err(error) = conn.execute_batch("BEGIN IMMEDIATE") {
        let outcome = if conn.is_autocommit() {
            ImmediateOutcome::RolledBack(sql_failed(error))
        } else {
            ImmediateOutcome::Thrown(sql_failed(error))
        };
        restore_busy_timeout(conn, previous_busy);
        return outcome;
    }
    match body(conn) {
        Ok(()) => match conn.execute_batch("COMMIT") {
            Ok(()) => {
                restore_busy_timeout(conn, previous_busy);
                ImmediateOutcome::Committed
            }
            Err(error) => {
                let rolled_back = conn.execute_batch("ROLLBACK").is_ok() || conn.is_autocommit();
                restore_busy_timeout(conn, previous_busy);
                if rolled_back && conn.is_autocommit() {
                    ImmediateOutcome::RolledBack(sql_failed(error))
                } else {
                    ImmediateOutcome::Thrown(sql_failed(error))
                }
            }
        },
        Err(op_error) => {
            let rolled_back = conn.execute_batch("ROLLBACK").is_ok() || conn.is_autocommit();
            restore_busy_timeout(conn, previous_busy);
            if rolled_back && conn.is_autocommit() {
                ImmediateOutcome::RolledBack(op_error)
            } else {
                ImmediateOutcome::Thrown(op_error)
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn append_runtime_item(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    item_type: &str,
    state: &str,
    payload: Option<&Value>,
    parent_item_id: Option<String>,
    origin: Option<PayloadOrigin>,
    next_position: &mut Option<i64>,
) -> OpResult<()> {
    let position = match *next_position {
        Some(position) => position,
        None => {
            let position: i64 = conn
                .query_row_cached(
                    "SELECT COALESCE(MAX(position), -1) + 1 FROM thread_runtime_items \
                     WHERE thread_id = ?",
                    [thread_id],
                    |row| row.get(0),
                )
                .map_err(sql_failed)?;
            *next_position = Some(position);
            position
        }
    };
    let (installed_payload, refs) = externalize_payload(conn, payload, None)?;
    let changes = conn
        .execute_cached(
            "INSERT OR IGNORE INTO thread_runtime_items
               (thread_id, item_id, position, type, state, payload, streams, parent_item_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                thread_id,
                item_id,
                position,
                item_type,
                state,
                installed_payload,
                "{}",
                parent_item_id
            ],
        )
        .map_err(sql_failed)?;
    if changes == 1 && !refs.is_empty() {
        sync_item_refs(conn, thread_id, item_id, &refs, &[])?;
    }
    install_payload_origin(
        conn,
        thread_id,
        item_id,
        item_type,
        installed_payload.as_deref(),
        changes,
        origin.as_ref(),
    )?;
    *next_position = Some(position + 1);
    Ok(())
}

pub(super) fn apply_unattributed_events(
    conn: &Connection,
    thread_id: &str,
    events: &[Value],
) -> OpResult<()> {
    apply_thread_events(conn, thread_id, events, 0, &HashMap::new())
}

fn apply_thread_events(
    conn: &Connection,
    thread_id: &str,
    events: &[Value],
    batch_idx: usize,
    origins: &HashMap<(usize, usize), PayloadOrigin>,
) -> OpResult<()> {
    if !super::thread_exists(conn, thread_id)? {
        return Ok(());
    }
    let mut stream_writer = StreamWriter::new();
    let mut next_position: Option<i64> = None;
    for (event_idx, event) in events.iter().enumerate() {
        let event_type = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if event_type != "content.delta" {
            stream_writer.invalidate();
        }
        let admitted = origins.get(&(batch_idx, event_idx)).cloned();
        match event_type.as_str() {
            "item.started" => {
                let Some(map) = event.as_object() else {
                    return Err(failed("item.started event must be an object"));
                };
                let item_id = str_field(map, "itemId")
                    .ok_or_else(|| failed("item.started itemId must be a string"))?
                    .to_string();
                let item_type = str_field(map, "itemType")
                    .ok_or_else(|| failed("item.started itemType must be a string"))?
                    .to_string();
                let parent_item_id = opt_str_value(map.get("parentItemId"));
                append_runtime_item(
                    conn,
                    thread_id,
                    &item_id,
                    &item_type,
                    "started",
                    map.get("payload"),
                    parent_item_id,
                    admitted,
                    &mut next_position,
                )?;
            }
            "item.updated" => {
                let Some(map) = event.as_object() else {
                    return Err(failed("item.updated event must be an object"));
                };
                let item_id = str_field(map, "itemId")
                    .ok_or_else(|| failed("item.updated itemId must be a string"))?
                    .to_string();
                let Some(row) = read_item_row(conn, thread_id, &item_id)? else {
                    continue;
                };
                let previous = previous_payload(&row);
                let existing_refs = existing_item_refs(conn, thread_id, &item_id, &row)?;
                let origin = origin_for_payload_merge(
                    conn,
                    thread_id,
                    &item_id,
                    admitted,
                    &previous,
                    map.get("payload"),
                );
                let merged = merge_payload(&previous, map.get("payload"));
                let (installed_payload, refs) =
                    externalize_payload(conn, merged.as_ref(), Some((&previous, &existing_refs)))?;
                let state = if row.state == "completed" {
                    "completed"
                } else {
                    "updated"
                };
                let changes = update_runtime_item(
                    conn,
                    thread_id,
                    &item_id,
                    state,
                    installed_payload.as_deref(),
                )?;
                sync_item_refs(conn, thread_id, &item_id, &refs, &existing_refs)?;
                install_payload_origin(
                    conn,
                    thread_id,
                    &item_id,
                    &row.item_type,
                    installed_payload.as_deref(),
                    changes,
                    origin.as_ref(),
                )?;
            }
            "item.completed" => {
                let Some(map) = event.as_object() else {
                    return Err(failed("item.completed event must be an object"));
                };
                let item_id = str_field(map, "itemId")
                    .ok_or_else(|| failed("item.completed itemId must be a string"))?
                    .to_string();
                let Some(row) = read_item_row(conn, thread_id, &item_id)? else {
                    continue;
                };
                if row.item_type == "reasoning"
                    && !writer_stream_has_content(conn, thread_id, &item_id, "reasoning_text")?
                {
                    conn.execute(
                        "DELETE FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
                        params![thread_id, item_id],
                    )
                    .map_err(sql_failed)?;
                    continue;
                }
                let previous = previous_payload(&row);
                let existing_refs = existing_item_refs(conn, thread_id, &item_id, &row)?;
                let event_has_payload = map.contains_key("payload");
                let merged = if event_has_payload {
                    merge_payload(&previous, map.get("payload"))
                } else {
                    None
                };
                let payload = if event_has_payload {
                    merged.as_ref()
                } else {
                    previous.as_ref()
                };
                let (installed_payload, refs) =
                    externalize_payload(conn, payload, Some((&previous, &existing_refs)))?;
                let origin = if event_has_payload {
                    origin_for_payload_merge(
                        conn,
                        thread_id,
                        &item_id,
                        admitted,
                        &previous,
                        map.get("payload"),
                    )
                } else if previous.is_some()
                    || installed_payload.as_deref() == row.payload.as_deref()
                {
                    read_stored_origin(conn, thread_id, &item_id)
                } else {
                    None
                };
                let changes = update_runtime_item(
                    conn,
                    thread_id,
                    &item_id,
                    "completed",
                    installed_payload.as_deref(),
                )?;
                sync_item_refs(conn, thread_id, &item_id, &refs, &existing_refs)?;
                install_payload_origin(
                    conn,
                    thread_id,
                    &item_id,
                    &row.item_type,
                    installed_payload.as_deref(),
                    changes,
                    origin.as_ref(),
                )?;
            }
            "content.delta" => {
                stream_writer.append(conn, thread_id, event)?;
            }
            "context.updated" => {
                let previous_text: Option<String> = conn
                    .query_row(
                        "SELECT usage FROM thread_context_usage WHERE thread_id = ?",
                        [thread_id],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(sql_failed)?
                    .flatten();
                let previous_value: Option<Value> = previous_text.as_deref().and_then(|raw| {
                    serde_json::from_str::<Value>(raw)
                        .ok()
                        .filter(|value| value.is_object() || value.is_array())
                });
                let mut merged = Map::new();
                if let Some(previous_value) = &previous_value {
                    for (key, entry) in object_entries(previous_value) {
                        merged.insert(key, entry);
                    }
                }
                if let Some(usage) = event.get("usage")
                    && (usage.is_object() || usage.is_array())
                {
                    for (key, entry) in object_entries(usage) {
                        merged.insert(key, entry);
                    }
                }
                conn.execute(
                    "INSERT INTO thread_context_usage (thread_id, usage) VALUES (?, ?) \
                     ON CONFLICT(thread_id) DO UPDATE SET usage = excluded.usage",
                    params![thread_id, json_string(&Value::Object(merged))],
                )
                .map_err(sql_failed)?;
            }
            "turn.completed" => {
                let state = event.get("state").and_then(Value::as_str).unwrap_or("");
                if state == "interrupted" || state == "cancelled" {
                    prune_trailing_reasoning(conn, thread_id)?;
                }
                conn.execute(
                    "UPDATE thread_runtime_items SET state = 'completed' \
                     WHERE thread_id = ? AND type = ? AND state != 'completed'",
                    params![thread_id, RUNTIME_REQUEST_ITEM_TYPE],
                )
                .map_err(sql_failed)?;
            }
            "usage.spent" => {}
            "request.opened" => {
                let Some(map) = event.as_object() else {
                    return Err(failed("request.opened event must be an object"));
                };
                let request_id = str_field(map, "requestId")
                    .ok_or_else(|| failed("request.opened requestId must be a string"))?
                    .to_string();
                let item_id = format!("{RUNTIME_REQUEST_ITEM_TYPE}:{request_id}");
                let mut payload_map = Map::new();
                payload_map.insert("requestId".to_string(), Value::String(request_id.clone()));
                payload_map.insert(
                    "requestType".to_string(),
                    Value::String(str_field(map, "requestType").unwrap_or("").to_string()),
                );
                if let Some(payload) = map.get("payload") {
                    payload_map.insert("payload".to_string(), payload.clone());
                }
                let payload = Value::Object(payload_map);
                match read_item_row(conn, thread_id, &item_id)? {
                    Some(row) => {
                        let previous = previous_payload(&row);
                        let existing_refs = existing_item_refs(conn, thread_id, &item_id, &row)?;
                        let (installed_payload, refs) = externalize_payload(
                            conn,
                            Some(&payload),
                            Some((&previous, &existing_refs)),
                        )?;
                        update_runtime_item(
                            conn,
                            thread_id,
                            &item_id,
                            "started",
                            installed_payload.as_deref(),
                        )?;
                        sync_item_refs(conn, thread_id, &item_id, &refs, &existing_refs)?;
                    }
                    None => {
                        append_runtime_item(
                            conn,
                            thread_id,
                            &item_id,
                            RUNTIME_REQUEST_ITEM_TYPE,
                            "started",
                            Some(&payload),
                            None,
                            None,
                            &mut next_position,
                        )?;
                    }
                }
            }
            "request.resolved" => {
                let Some(map) = event.as_object() else {
                    return Err(failed("request.resolved event must be an object"));
                };
                let request_id = str_field(map, "requestId")
                    .ok_or_else(|| failed("request.resolved requestId must be a string"))?
                    .to_string();
                let item_id = format!("{RUNTIME_REQUEST_ITEM_TYPE}:{request_id}");
                if let Some(row) = read_item_row(conn, thread_id, &item_id)? {
                    update_runtime_item(
                        conn,
                        thread_id,
                        &item_id,
                        "completed",
                        row.payload.as_deref(),
                    )?;
                }
            }
            _ => {}
        }
    }
    record_usage_spent(conn, thread_id, events)?;
    Ok(())
}

fn apply_batches_inner(
    conn: &Connection,
    batches: &[ParsedBatch],
    origins: &HashMap<(usize, usize), PayloadOrigin>,
) -> OpResult<()> {
    for (batch_idx, batch) in batches.iter().enumerate() {
        apply_thread_events(conn, &batch.thread_id, batch.events, batch_idx, origins)?;
    }
    Ok(())
}

fn op_apply_runtime_event_batches(conn: &Connection, params: &Value) -> OpResult<Value> {
    let batches = parse_batches(params)?;
    let origins = build_origin_map(&batches, params.get("origins"));
    let mut stats = Some(false);
    Ok(
        match run_immediate(conn, |tx| {
            apply_batches_inner(tx, &batches, &origins)?;
            stats = runtime_usage::capture(tx, &batches, &params["usageTimes"])?;
            Ok(())
        }) {
            ImmediateOutcome::Committed if stats == Some(true) => {
                serde_json::json!({"outcome":"committed","usageRecorded":true})
            }
            ImmediateOutcome::Committed if stats.is_none() => {
                serde_json::json!({"outcome":"committed","usageFailed":true})
            }
            ImmediateOutcome::Committed => serde_json::json!({"outcome": "committed"}),
            ImmediateOutcome::RolledBack(error) => {
                serde_json::json!({"outcome": "rolled-back", "error": error_json(&error)})
            }
            ImmediateOutcome::Thrown(error) => {
                serde_json::json!({"outcome": "thrown", "error": error_json(&error)})
            }
        },
    )
}

fn op_apply_thread_runtime_events(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let Some(events) = params.get("events").and_then(Value::as_array) else {
        return Err(failed("params.events must be an array"));
    };
    if events.is_empty() {
        return Ok(serde_json::json!({"outcome": "committed"}));
    }
    let batches = vec![ParsedBatch { thread_id, events }];
    let origins = build_origin_map(&batches, params.get("origins"));
    let mut stats = Some(false);
    Ok(
        match run_immediate(conn, |tx| {
            apply_batches_inner(tx, &batches, &origins)?;
            stats = runtime_usage::capture(tx, &batches, &params["usageTimes"])?;
            Ok(())
        }) {
            ImmediateOutcome::Committed if stats == Some(true) => {
                serde_json::json!({"outcome":"committed","usageRecorded":true})
            }
            ImmediateOutcome::Committed if stats.is_none() => {
                serde_json::json!({"outcome":"committed","usageFailed":true})
            }
            ImmediateOutcome::Committed => serde_json::json!({"outcome": "committed"}),
            ImmediateOutcome::RolledBack(error) | ImmediateOutcome::Thrown(error) => {
                serde_json::json!({"outcome": "failed", "error": error_json(&error)})
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::run_database_migrations;

    fn migrated_memory_db() -> Result<Connection, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| e.to_string())?;
        conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
            .map_err(|e| e.to_string())?;
        run_database_migrations(&conn, 0)?;
        Ok(conn)
    }

    fn op(conn: &Connection, name: &str, params: Value) -> Result<Value, String> {
        super::super::execute_op(conn, name, &params).map_err(|e| e.message)
    }

    #[test]
    fn parsed_batches_borrow_event_payloads() -> Result<(), String> {
        let params = serde_json::json!({"batches": [
            {"threadId": "t1", "events": [{"payload": {"text": "first"}}]},
            {"threadId": "t2", "events": [{"payload": {"text": "second"}}]}
        ]});
        let batches = parse_batches(&params).map_err(|e| e.message)?;
        assert_eq!(batches.len(), 2);
        for (index, batch) in batches.iter().enumerate() {
            let events = params["batches"][index]["events"]
                .as_array()
                .ok_or("missing events")?;
            assert!(std::ptr::eq(batch.events.as_ptr(), events.as_ptr()));
        }
        Ok(())
    }

    #[test]
    fn runtime_items_replace_truncate_and_turns() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, created_at) \
             VALUES ('p1', 'P', 'posix', '/tmp/p1', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) \
             VALUES ('t1', 'p1', 'T', 'claude', '{}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        op(
            &conn,
            "replace_thread_runtime_items",
            serde_json::json!({
                "threadId": "t1",
                "items": [
                    {"id": "i1", "type": "user_message", "state": "completed", "payload": {"content": []}, "streams": {"assistant_text": "hello"}},
                    {"id": "i2", "type": "assistant_message", "state": "completed", "streams": {}}
                ]
            }),
        )?;
        let streams: String = conn
            .query_row(
                "SELECT streams FROM thread_runtime_items WHERE thread_id = 't1' AND item_id = 'i1'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(streams, "{}");
        let head_chars: i64 = conn
            .query_row(
                "SELECT head_chars FROM thread_runtime_item_stream_heads WHERE thread_id = 't1' AND item_id = 'i1'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(head_chars, 5);
        op(
            &conn,
            "append_thread_completed_turn",
            serde_json::json!({"threadId": "t1", "turn": {"startedAt": "2026-01-01T00:00:00.000Z", "endedAt": "2026-01-02T00:00:00.000Z", "anchorItemId": "i2"}}),
        )?;
        op(
            &conn,
            "append_thread_completed_turn",
            serde_json::json!({"threadId": "t1", "turn": {"startedAt": "2026-01-01T00:00:00.000Z", "endedAt": "2026-01-02T00:00:00.000Z", "anchorItemId": "i2"}}),
        )?;
        let turns: i64 = conn
            .query_row(
                "SELECT count(*) FROM thread_completed_turns WHERE thread_id = 't1'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(turns, 1);
        let truncate = || {
            op(
                &conn,
                "truncate_thread_runtime_after",
                serde_json::json!({"threadId": "t1", "itemId": "i1"}),
            )
        };
        conn.execute("UPDATE threads SET status = 'working' WHERE id = 't1'", [])
            .map_err(|e| e.to_string())?;
        assert_eq!(truncate()?["activeStatus"], "working");
        conn.execute(
            "UPDATE threads SET status = 'inactive', interrupted_turn = '{}' WHERE id = 't1'",
            [],
        )
        .map_err(|e| e.to_string())?;
        let truncated = truncate()?;
        assert_eq!(truncated["clearedInterruptedTurn"], true);
        assert_eq!(truncate()?["clearedInterruptedTurn"], false);
        assert_eq!(
            truncated
                .get("removedCompletedTurnAnchors")
                .and_then(Value::as_array)
                .map(|a| a.len()),
            Some(1)
        );
        op(
            &conn,
            "replace_thread_context_usage",
            serde_json::json!({"threadId": "t1", "usage": {"usedTokens": 5}}),
        )?;
        let usage: String = conn
            .query_row(
                "SELECT usage FROM thread_context_usage WHERE thread_id = 't1'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(usage, "{\"usedTokens\":5}");
        op(&conn, "integrity_check", serde_json::json!({}))?;
        Ok(())
    }

    #[test]
    fn runtime_usage_is_transactional_and_never_rejects_a_transcript_on_stat_failure()
    -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let send = |time: i64, event: Value| {
            op_apply_thread_runtime_events(
                &conn,
                &serde_json::json!({"threadId":"t1","events":[event],"usageTimes":[[time]]}),
            )
            .map_err(|_| "writer failed".to_string())
        };
        let start = serde_json::json!({"type":"turn.started","turnId":"one"});
        let end = serde_json::json!({"type":"turn.completed","turnId":"one","state":"completed"});
        assert_eq!(send(100, start)?["outcome"], "committed");
        for _ in 0..2 {
            assert_eq!(send(3600, end.clone())?["outcome"], "committed");
        }
        assert_eq!(
            conn.query_row("SELECT COUNT(*),SUM(value) FROM usage_events", [], |r| Ok(
                (r.get::<_, i64>(0)?, r.get::<_, f64>(1)?)
            ))
            .map_err(|error| error.to_string())?,
            (1, 3500.0)
        );
        conn.execute_batch("CREATE TRIGGER fail_stats BEFORE INSERT ON usage_events BEGIN SELECT RAISE(ABORT,'stats rejected');END;").map_err(|error| error.to_string())?;
        let msg = serde_json::json!({"type":"item.started","itemId":"message","itemType":"user_message","payload":{"text":"saved"}});
        let result = send(4000, msg)?;
        assert_eq!(result["outcome"], "committed");
        assert_eq!(result["usageFailed"], true);
        assert_eq!(
            conn.query_row(
                "SELECT count(*) FROM thread_runtime_items WHERE thread_id='t1'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .map_err(|error| error.to_string())?,
            1
        );
        Ok(())
    }

    #[test]
    fn a_pair_across_two_blocks_survives_the_return_to_json() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let text = format!("{}😀z", "a".repeat(8191));
        op(
            &conn,
            "apply_thread_runtime_events",
            serde_json::json!({"threadId":"t1","events":[
                {"type":"item.started","itemId":"s","itemType":"assistant_message"},
                {"type":"content.delta","itemId":"s","stream":"assistant_text","delta":text},
                {"type":"content.delta","itemId":"s","stream":"constructor","delta":"c"}]}),
        )?;
        let raw: String = conn
            .query_row(
                "SELECT streams FROM thread_runtime_items WHERE item_id='s'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let streams: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        assert!(
            streams["assistant_text"] == text,
            "the pair across the blocks was lost"
        );
        Ok(())
    }

    #[test]
    fn failed_reads_never_count_as_a_stored_batch() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let send = |event: Value| -> Result<Value, String> {
            let reply = op(
                &conn,
                "apply_thread_runtime_events",
                serde_json::json!({"threadId":"t1","events":[event]}),
            )?;
            Ok(reply["outcome"].clone())
        };
        let delta = serde_json::json!({"type":"content.delta","itemId":"s",
            "stream":"assistant_text","delta":"text"});
        send(
            serde_json::json!({"type":"item.started","itemId":"s","itemType":"assistant_message"}),
        )?;
        send(serde_json::json!({"type":"context.updated","usage":{"a":1}}))?;
        // No stored text is normal and is not a failed read.
        conn.execute_batch("UPDATE thread_runtime_items SET streams=NULL")
            .map_err(|e| e.to_string())?;
        assert_eq!(send(delta.clone())?, "committed");
        conn.execute_batch(
            "UPDATE thread_runtime_items SET streams=x'00';
             UPDATE thread_context_usage SET usage=CAST(usage AS BLOB);",
        )
        .map_err(|e| e.to_string())?;
        assert_eq!(send(delta)?, "failed");
        assert_eq!(
            send(serde_json::json!({"type":"context.updated","usage":{"b":2}}))?,
            "failed"
        );
        conn.execute_batch("ALTER TABLE threads RENAME COLUMN id TO gone")
            .map_err(|e| e.to_string())?;
        assert_eq!(
            send(
                serde_json::json!({"type":"item.started","itemId":"lost","itemType":"assistant_message"})
            )?,
            "failed"
        );
        Ok(())
    }

    fn seed_thread(conn: &Connection) -> Result<(), String> {
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, created_at) \
             VALUES ('p1', 'P', 'posix', '/tmp/p1', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) \
             VALUES ('t1', 'p1', 'T', 'claude', '{\"model\":\"m\"}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn scalar_i64(conn: &Connection, sql: &str) -> Result<i64, String> {
        conn.query_row(sql, [], |row| row.get(0))
            .map_err(|e| e.to_string())
    }

    #[test]
    fn rebase_rolls_back_and_preserves_newer_refusals_and_current_touch() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let operation = "replace_thread_runtime_snapshot";
        let mut request = json!({"threadId":"t1","currentEpoch":2,"gap":null,
            "items":[{"id":"a","type":"assistant_message","state":"completed","streams":{"assistant_text":"text"}}],
            "turns":[{"startedAt":"2026-01-01","endedAt":"2026-01-02","anchorItemId":"a"}],"contextUsage":{"used":9}});
        op(&conn, operation, request.clone())?;
        conn.execute_batch("INSERT INTO thread_runtime_epoch_touches VALUES ('t1',1,1),('t1',2,2);
          INSERT INTO thread_runtime_gaps(thread_id,reason,refused_events,refused_bytes,epoch,created_at,episode_id)
             VALUES ('t1','thread-events',3,6,2,2,'gap');
          CREATE TRIGGER reject_reset BEFORE DELETE ON thread_context_usage BEGIN SELECT RAISE(ABORT,'blocked reset'); END;").map_err(|e|e.to_string())?;
        request["items"] = json!([]);
        request["turns"] = json!([]);
        request["contextUsage"] = Value::Null;
        request["gap"] = json!({"episodeId":"gap","refusedEvents":3,"refusedBytes":6});
        assert!(op(&conn, operation, request.clone()).is_err());
        for table in [
            "thread_runtime_items",
            "thread_completed_turns",
            "thread_runtime_gaps",
            "thread_context_usage",
        ] {
            assert_eq!(
                scalar_i64(&conn, &format!("SELECT count(*) FROM {table}"))?,
                1
            );
        }
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM thread_runtime_epoch_touches")?,
            2
        );
        conn.execute_batch(
            "DROP TRIGGER reject_reset; UPDATE thread_runtime_gaps SET refused_events=4",
        )
        .map_err(|e| e.to_string())?;
        op(&conn, operation, request.clone())?;
        assert_eq!(
            scalar_i64(&conn, "SELECT refused_events FROM thread_runtime_gaps")?,
            4
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT sum(epoch) FROM thread_runtime_epoch_touches")?,
            2
        );
        request["gap"]["refusedEvents"] = json!(4);
        op(&conn, operation, request)?;
        for table in [
            "thread_runtime_items",
            "thread_completed_turns",
            "thread_runtime_gaps",
            "thread_context_usage",
            "thread_runtime_item_stream_heads",
        ] {
            assert_eq!(
                scalar_i64(&conn, &format!("SELECT count(*) FROM {table}"))?,
                0
            );
        }
        Ok(())
    }

    #[test]
    fn fork_rechecks_source_and_commits_context_with_image_refs_and_owner() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let diagram = format!(
            "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 120 80'>{}</svg>",
            "<rect width='10' height='10' />".repeat(400)
        );
        let item = json!({"type":"command_execution","id":"a","state":"completed","payload":{"diagram":diagram}});
        op(
            &conn,
            "apply_runtime_event_batches",
            json!({"batches":[{"threadId":"t1","events":[{"type":"item.started","threadId":"t1","itemId":"a","itemType":"command_execution","payload":item["payload"]}]}],"origins":[[0,0,"codex"]]}),
        )?;
        conn.execute_batch("UPDATE threads SET presentation_mode='gui',status='idle';
        INSERT INTO thread_completed_turns(thread_id,idx,started_at,ended_at,anchor_item_id) VALUES ('t1',0,'s','e','a');")
            .map_err(|e| e.to_string())?;
        let mut request = json!({"threadId":"copy","sourceThreadId":"t1","copies":[],"currentEpoch":null,"gap":null,"sortOrder":-2,"title":"fork","createdAt":"2026-01-01"});
        let stale = op(&conn, "plan_thread_fork", request.clone())?;
        request["proof"] = stale["proof"].clone();
        conn.execute_batch(
            "UPDATE thread_runtime_items SET state='completed' WHERE thread_id='t1'",
        )
        .map_err(|e| e.to_string())?;
        assert_eq!(
            op(&conn, "fork_thread_snapshot", request.clone())?,
            json!("forkSourceUnavailable")
        );
        request["proof"] = op(&conn, "plan_thread_fork", request.clone())?["proof"].clone();
        conn.execute_batch("UPDATE threads SET status='working'")
            .map_err(|e| e.to_string())?;
        let fork = || op(&conn, "fork_thread_snapshot", request.clone());
        assert_eq!(fork()?, json!("forkSourceActive"));
        conn.execute_batch("UPDATE threads SET status='idle';
          CREATE TRIGGER reject_fork BEFORE INSERT ON thread_fork_contexts BEGIN SELECT RAISE(ABORT,'blocked fork'); END;").map_err(|e|e.to_string())?;
        assert!(fork().is_err());
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM threads")?, 1);
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM main_created_threads")?,
            0
        );
        conn.execute_batch("DROP TRIGGER reject_fork")
            .map_err(|e| e.to_string())?;
        assert_eq!(fork()?, json!("applied"));
        assert_eq!(fork()?, json!("alreadyExists"));
        assert_eq!(
            op(
                &conn,
                "truncate_thread_runtime_after",
                json!({"threadId":"copy","itemId":"a"})
            )?,
            json!({"inherited":true})
        );
        for table in [
            "thread_fork_contexts",
            "main_created_threads",
            "thread_runtime_item_image_refs",
            "thread_runtime_item_payload_origins",
            "memory_thread_state",
        ] {
            assert_eq!(
                scalar_i64(
                    &conn,
                    &format!("SELECT count(*) FROM {table} WHERE thread_id='copy'")
                )?,
                1,
                "{table}"
            );
        }
        // Forking inherits memory privacy mode (e.g. incognito) and advances the
        // capture cursor past inherited parent items so they are not re-captured.
        conn.execute_batch(
            "INSERT INTO memory_thread_state(thread_id,mode,last_item_position,updated_at)
               VALUES ('t1','incognito',0,'2026-01-01')
             ON CONFLICT(thread_id) DO UPDATE SET mode='incognito';",
        )
        .map_err(|e| e.to_string())?;
        let mut incog_req = json!({"threadId":"copy-incog","sourceThreadId":"t1","copies":[],"currentEpoch":null,"gap":null,"sortOrder":-3,"title":"fork2","createdAt":"2026-01-02"});
        incog_req["proof"] = op(&conn, "plan_thread_fork", incog_req.clone())?["proof"].clone();
        assert_eq!(
            op(&conn, "fork_thread_snapshot", incog_req)?,
            json!("applied")
        );
        let (mode, pos): (String, i64) = conn
            .query_row(
                "SELECT mode, last_item_position FROM memory_thread_state WHERE thread_id='copy-incog'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(mode, "incognito");
        assert_eq!(pos, 0);
        Ok(())
    }

    #[test]
    fn apply_batches_externalizes_images_origins_and_usage_in_one_tx() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let mut diagram =
            String::from("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 120 80\">");
        for _ in 0..400 {
            diagram.push_str("<rect width=\"10\" height=\"10\" />");
        }
        diagram.push_str("</svg>");
        assert!(diagram.len() > 8 * 1024);
        let result = op(
            &conn,
            "apply_runtime_event_batches",
            serde_json::json!({
                "batches": [{
                    "threadId": "t1",
                    "events": [
                        {"type": "item.started", "threadId": "t1", "itemId": "tool-1", "itemType": "command_execution", "payload": {"command": "echo hi", "diagram": diagram}},
                        {"type": "usage.spent", "threadId": "t1", "usage": {"counterKind": "per-call", "counter": 150, "scopeId": "t1", "epoch": 0, "sampleId": "sample-1", "occurredAt": 1000, "tokens": {"input": 100, "output": 50, "cacheRead": 0, "cacheWrite": 0}}}
                    ]
                }],
                "origins": [[0, 0, "codex"]]
            }),
        )?;
        assert_eq!(
            result.get("outcome").and_then(Value::as_str),
            Some("committed"),
            "{result}"
        );
        let payload_text: String = conn
            .query_row(
                "SELECT payload FROM thread_runtime_items WHERE thread_id = 't1' AND item_id = 'tool-1'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let payload: Value = serde_json::from_str(&payload_text).map_err(|e| e.to_string())?;
        let expected_hash = crate::migrations::transforms::sha256_hex(diagram.as_bytes());
        let stub = payload
            .get("diagram")
            .ok_or_else(|| "missing diagram stub".to_string())?;
        assert_eq!(
            stub.get("$poracodeInlineImageBlob").and_then(Value::as_i64),
            Some(1)
        );
        assert_eq!(
            stub.get("hash").and_then(Value::as_str),
            Some(expected_hash.as_str())
        );
        assert_eq!(
            stub.get("bytes").and_then(Value::as_i64),
            Some(diagram.len() as i64)
        );
        let (encoding, mime, inline_bytes): (String, String, i64) = conn
            .query_row(
                "SELECT encoding, mime, inline_utf8_bytes FROM runtime_inline_image_blobs WHERE blob_hash = ?",
                [&expected_hash],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(encoding, "raw_svg");
        assert_eq!(mime, "image/svg+xml");
        assert_eq!(inline_bytes, diagram.len() as i64);
        let ref_count: i64 = conn
            .query_row(
                "SELECT count(*) FROM thread_runtime_item_image_refs \
                 WHERE thread_id = 't1' AND item_id = 'tool-1' AND path_json = ? AND blob_hash = ?",
                params!["[\"diagram\"]", expected_hash],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(ref_count, 1);
        let (owner_key, version): (String, i64) = conn
            .query_row(
                "SELECT format_owner_key, origin_format_version FROM thread_runtime_item_payload_origins WHERE thread_id = 't1' AND item_id = 'tool-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(owner_key, "codex");
        assert_eq!(version, 1);
        let completion = op(
            &conn,
            "apply_thread_runtime_events",
            serde_json::json!({"threadId": "t1", "events": [
                {"type": "item.completed", "threadId": "t1", "itemId": "tool-1"}
            ]}),
        )?;
        assert_eq!(completion["outcome"], "committed");
        let (completed_payload, state): (String, String) = conn
            .query_row(
                "SELECT payload, state FROM thread_runtime_items WHERE thread_id = 't1' AND item_id = 'tool-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(completed_payload, payload_text);
        assert_eq!(state, "completed");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM thread_runtime_item_image_refs WHERE thread_id = 't1' AND item_id = 'tool-1'"
            )?,
            1
        );
        // usage.spent committed in the same transaction as the item.
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM usage_events")?, 1);
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT total FROM thread_token_usage WHERE thread_id = 't1'"
            )?,
            150
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM usage_token_samples WHERE sample_id = 'sample-1'"
            )?,
            1
        );
        Ok(())
    }

    #[test]
    fn apply_non_ascii_payload_and_historical_usage_estimate() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        conn.execute(
            "UPDATE threads SET config = ? WHERE id = 't1'",
            [r#"{"model":"claude-sonnet-4-6"}"#],
        )
        .map_err(|e| e.to_string())?;
        let result = op(
            &conn,
            "apply_thread_runtime_events",
            serde_json::json!({
                "threadId": "t1",
                "events": [
                    {
                        "type": "item.started",
                        "threadId": "t1",
                        "itemId": "unicode-1",
                        "itemType": "assistant_message",
                        "payload": {"content": [{"kind": "text", "text": "Привет, мир 👋"}]}
                    },
                    {
                        "type": "content.delta",
                        "threadId": "t1",
                        "itemId": "unicode-1",
                        "stream": "assistant_text",
                        "delta": "Продолжение 👋"
                    },
                    {
                        "type": "usage.spent",
                        "threadId": "t1",
                        "usage": {
                            "counterKind": "per-call",
                            "counter": 1_600_000,
                            "scopeId": "unicode-scope",
                            "epoch": 0,
                            "sampleId": "unicode-sample-1",
                            "occurredAt": 1_792_152_000_000_i64,
                            "model": "claude-sonnet-4-6",
                            "tokens": {"input": 1_000_000, "output": 100_000, "cacheRead": 500_000, "cacheWrite": 0}
                        }
                    }
                ]
            }),
        )?;
        assert_eq!(
            result.get("outcome").and_then(Value::as_str),
            Some("committed"),
            "{result}"
        );

        let payload_text: String = conn
            .query_row(
                "SELECT payload FROM thread_runtime_items WHERE thread_id = 't1' AND item_id = 'unicode-1'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert!(payload_text.contains("Привет, мир 👋"), "{payload_text}");
        let stream_head_chars: i64 = conn
            .query_row(
                "SELECT head_chars FROM thread_runtime_item_stream_heads \
                 WHERE thread_id = 't1' AND item_id = 'unicode-1'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(
            stream_head_chars,
            "Продолжение 👋".encode_utf16().count() as i64
        );

        let cost_details: String = conn
            .query_row(
                "SELECT cost_details FROM usage_events WHERE kind = 'tokens_v2'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let cost_json: Value = serde_json::from_str(&cost_details).map_err(|e| e.to_string())?;
        let estimate = cost_json
            .get("estimate")
            .ok_or_else(|| format!("missing estimate in {cost_details}"))?;
        let amount = estimate
            .get("amount")
            .and_then(Value::as_f64)
            .ok_or_else(|| "estimate.amount missing".to_string())?;
        assert!((amount - 4.65).abs() < 1e-12, "{cost_details}");
        assert_eq!(
            estimate
                .get("pricing")
                .and_then(|pricing| pricing.get("id"))
                .and_then(Value::as_str),
            Some("claude-sonnet-4-6:2026-10-16")
        );

        let (cost_usd, priced_total): (f64, i64) = conn
            .query_row(
                "SELECT cost_usd, priced_total FROM thread_token_usage WHERE thread_id = 't1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| e.to_string())?;
        assert!((cost_usd - 4.65).abs() < 1e-12, "{cost_usd}");
        assert_eq!(priced_total, 1_600_000);
        Ok(())
    }

    #[test]
    fn apply_single_merge_origin_rules_and_stream_replace() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        // Cross-owner shallow merge must not replace the stored origin.
        let first = op(
            &conn,
            "apply_thread_runtime_events",
            serde_json::json!({
                "threadId": "t1",
                "events": [
                    {"type": "item.started", "threadId": "t1", "itemId": "m1", "itemType": "assistant_message", "payload": {"a": 1, "b": 2}},
                    {"type": "content.delta", "threadId": "t1", "itemId": "m1", "stream": "assistant_text", "delta": "abc"},
                    {"type": "content.delta", "threadId": "t1", "itemId": "m1", "stream": "assistant_text", "delta": "xy", "replace": true}
                ],
                "origins": [[0, 0, "codex"]]
            }),
        )?;
        assert_eq!(
            first.get("outcome").and_then(Value::as_str),
            Some("committed")
        );
        let head_chars = scalar_i64(
            &conn,
            "SELECT head_chars FROM thread_runtime_item_stream_heads WHERE thread_id = 't1' AND item_id = 'm1'",
        )?;
        assert_eq!(head_chars, 2);
        let second = op(
            &conn,
            "apply_thread_runtime_events",
            serde_json::json!({
                "threadId": "t1",
                "events": [
                    {"type": "item.updated", "threadId": "t1", "itemId": "m1", "payload": {"b": 3}},
                    {"type": "request.opened", "threadId": "t1", "requestId": "r1", "requestType": "permission", "payload": {"summary": "ok?"}}
                ],
                "origins": [[0, 0, "other-owner"]]
            }),
        )?;
        assert_eq!(
            second.get("outcome").and_then(Value::as_str),
            Some("committed")
        );
        // The payload UPDATE trigger clears the prior proof and a cross-owner
        // merge installs nothing, so the origin row is gone (TS parity).
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM thread_runtime_item_payload_origins WHERE thread_id = 't1' AND item_id = 'm1'"
            )?,
            0
        );
        let payload_text: String = conn
            .query_row(
                "SELECT payload FROM thread_runtime_items WHERE thread_id = 't1' AND item_id = 'm1'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(payload_text, "{\"a\":1,\"b\":3}");
        // turn.completed retires the open request item.
        let third = op(
            &conn,
            "apply_thread_runtime_events",
            serde_json::json!({
                "threadId": "t1",
                "events": [
                    {"type": "turn.completed", "threadId": "t1", "turnId": "turn-1", "state": "completed"}
                ]
            }),
        )?;
        assert_eq!(
            third.get("outcome").and_then(Value::as_str),
            Some("committed")
        );
        let request_state: String = conn
            .query_row(
                "SELECT state FROM thread_runtime_items WHERE thread_id = 't1' AND item_id = 'pending_request:r1'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(request_state, "completed");
        // Reasoning item completed without stream content is deleted.
        let fourth = op(
            &conn,
            "apply_thread_runtime_events",
            serde_json::json!({
                "threadId": "t1",
                "events": [
                    {"type": "item.started", "threadId": "t1", "itemId": "reason-1", "itemType": "reasoning"},
                    {"type": "item.completed", "threadId": "t1", "itemId": "reason-1"}
                ]
            }),
        )?;
        assert_eq!(
            fourth.get("outcome").and_then(Value::as_str),
            Some("committed")
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM thread_runtime_items WHERE thread_id = 't1' AND item_id = 'reason-1'"
            )?,
            0
        );
        Ok(())
    }

    #[test]
    fn apply_batches_rolls_back_certified_on_failure() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let result = op(
            &conn,
            "apply_runtime_event_batches",
            serde_json::json!({
                "batches": [{
                    "threadId": "t1",
                    "events": [
                        {"type": "item.started", "threadId": "t1", "itemId": "gone-1", "itemType": "assistant_message"},
                        {"type": "item.started", "threadId": "t1", "itemId": 123, "itemType": "assistant_message"}
                    ]
                }]
            }),
        )?;
        assert_eq!(
            result.get("outcome").and_then(Value::as_str),
            Some("rolled-back"),
            "{result}"
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM thread_runtime_items WHERE thread_id = 't1' AND item_id = 'gone-1'"
            )?,
            0
        );
        assert!(conn.is_autocommit());
        let busy: i64 = conn
            .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        assert_ne!(busy, 250);
        // Single-thread form reports `failed` and rolls back too.
        let single = op(
            &conn,
            "apply_thread_runtime_events",
            serde_json::json!({
                "threadId": "t1",
                "events": [
                    {"type": "item.started", "threadId": "t1", "itemId": "gone-2", "itemType": "assistant_message"},
                    {"type": "content.delta", "threadId": "t1", "itemId": "gone-2"}
                ]
            }),
        )?;
        assert_eq!(
            single.get("outcome").and_then(Value::as_str),
            Some("failed"),
            "{single}"
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM thread_runtime_items WHERE thread_id = 't1' AND item_id = 'gone-2'"
            )?,
            0
        );
        Ok(())
    }
}
