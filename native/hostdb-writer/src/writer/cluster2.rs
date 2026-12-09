//! Cluster 2 write operations: thread runtime items, completed turns, and
//! context usage, mirroring `src/host/db/runtimeItems.ts` and
//! `runtimeItemsWriter.ts` (including the schema-53 stream head/tail store in
//! `runtimeStreamStore.ts` / `runtimeStreamHeadStore.ts`).
//!
//! Inline-image externalization (>= 8 KiB canonical images) and payload-origin
//! custody rows are not reproduced here: payloads are stored verbatim. Stream
//! heads/tails, durable-gap clearing, completed-turn dedupe, truncation, and
//! trailing-reasoning pruning mirror the TypeScript writers row-for-row.

use rusqlite::{Connection, params};
use serde_json::{Map, Value};

use super::{
    OpResult, failed, json_string, opt_str_value, req_str, req_value, sql_failed, str_field,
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
    conn.query_row(
        "SELECT head_chars, next_seq, open_seq, open_chars, \
         head_wire_bytes, head_json_units, head_has_content, head_last_unit \
         FROM thread_runtime_item_stream_heads WHERE head_id = ?",
        [head_id],
        |row| {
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
        },
    )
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
    conn.execute(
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
        .query_row(
            "SELECT CASE WHEN EXISTS (SELECT 1 FROM thread_runtime_item_stream_heads \
             WHERE thread_id = ? AND item_id = ?) THEN 1 ELSE 0 END",
            params![thread_id, item_id],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    let seed_raw: Option<String> = conn
        .query_row(
            "SELECT streams FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
            params![thread_id, item_id],
            |row| row.get(0),
        )
        .ok();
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
        .query_row(
            "SELECT head_id FROM thread_runtime_item_stream_heads \
             WHERE thread_id = ? AND item_id = ? AND stream_key = ?",
            params![thread_id, item_id, stream_key],
            |row| row.get(0),
        )
        .ok();
    if let Some(head_id) = existing {
        return Ok(Some(head_id));
    }
    let ordinal: i64 = conn
        .query_row(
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
            .query_row(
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
        conn.execute(
            "UPDATE thread_runtime_item_stream_head_blocks SET chars = ?, data = ? \
             WHERE head_id = ? AND seq = ?",
            params![open_chars, data, head_id, seq],
        )
        .map_err(sql_failed)?;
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
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_head_blocks (head_id, seq, chars, data) \
             VALUES (?, ?, ?, ?)",
            params![head_id, seq, text.len(), utf16le_bytes(text)],
        )
        .map_err(sql_failed)?;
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
    conn.execute(
        "UPDATE thread_runtime_item_stream_heads SET head_chars = ?, next_seq = ?, \
         open_seq = ?, open_chars = ?, head_wire_bytes = ?, head_json_units = ?, \
         head_has_content = ?, head_last_unit = ? WHERE head_id = ?",
        params![
            counters.head_chars,
            next_seq,
            open_seq,
            open_chars,
            counters.head_wire_bytes,
            counters.head_json_units,
            counters.head_has_content,
            counters.head_last_unit,
            head_id,
        ],
    )
    .map_err(sql_failed)?;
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
    let state: (i64, i64, i64) = conn
        .query_row(
            "SELECT next_seq, tail_chars, elided_chars FROM thread_runtime_item_stream_state \
             WHERE thread_id = ? AND item_id = ? AND stream = ?",
            params![thread_id, item_id, stream],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap_or((0, 0, 0));
    let mut next_seq = state.0;
    let mut tail_chars = state.1;
    let mut elided_chars = state.2;
    let mut offset: i64 = 0;
    while offset < units.len() as i64 {
        let end = utf16_safe_slice_end(&units, (units.len() as i64).min(offset + CHUNK_MAX_CHARS));
        let text = units_to_string(&units[offset as usize..end as usize]);
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_chunks \
             (thread_id, item_id, stream, seq, chars, text) VALUES (?, ?, ?, ?, ?, ?)",
            params![thread_id, item_id, stream, next_seq, end - offset, text],
        )
        .map_err(sql_failed)?;
        next_seq += 1;
        tail_chars += end - offset;
        offset = end;
    }
    let newest_seq = next_seq - 1;
    if tail_chars > TAIL_CHARS {
        while tail_chars > TAIL_CHARS {
            let mut stmt = conn
                .prepare(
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
                conn.execute(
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
    conn.execute(
        "INSERT INTO thread_runtime_item_stream_state \
         (thread_id, item_id, stream, next_seq, tail_chars, elided_chars) VALUES (?, ?, ?, ?, ?, ?) \
         ON CONFLICT(thread_id, item_id, stream) DO UPDATE SET \
           next_seq = excluded.next_seq, tail_chars = excluded.tail_chars, \
           elided_chars = excluded.elided_chars",
        params![thread_id, item_id, stream, next_seq, tail_chars, elided_chars],
    )
    .map_err(sql_failed)?;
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
fn write_item_streams(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    streams: &Map<String, Value>,
) -> OpResult<()> {
    conn.execute(
        "UPDATE thread_runtime_items SET streams = '{}' WHERE thread_id = ? AND item_id = ?",
        params![thread_id, item_id],
    )
    .map_err(sql_failed)?;
    for table in [
        "thread_runtime_item_stream_chunks",
        "thread_runtime_item_stream_state",
    ] {
        conn.execute(
            &format!("DELETE FROM {table} WHERE thread_id = ? AND item_id = ?"),
            params![thread_id, item_id],
        )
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
    conn.execute(
        "UPDATE thread_runtime_items SET streams = ? WHERE thread_id = ? AND item_id = ?",
        params![json_string(&Value::Object(heads)), thread_id, item_id],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn thread_exists(conn: &Connection, thread_id: &str) -> bool {
    conn.query_row("SELECT 1 FROM threads WHERE id = ?", [thread_id], |row| {
        row.get::<_, i64>(0)
    })
    .is_ok()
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

fn replace_items_in_tx(conn: &Connection, thread_id: &str, items: &[Value]) -> OpResult<()> {
    clear_gap_rows(conn, thread_id)?;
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
    let mut incoming = std::collections::HashSet::new();
    for item in items {
        if let Some(id) = item.get("id").and_then(Value::as_str) {
            incoming.insert(id.to_string());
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
        if !incoming.contains(item_id) {
            conn.execute(
                "DELETE FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
                params![thread_id, item_id],
            )
            .map_err(sql_failed)?;
        }
    }
    for (index, item) in items.iter().enumerate() {
        let Some(item_map) = item.as_object() else {
            continue;
        };
        let item_id = str_field(item_map, "id").unwrap_or("");
        let payload_json: Option<String> = item_map.get("payload").map(json_string);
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
                str_field(item_map, "type").unwrap_or(""),
                str_field(item_map, "state").unwrap_or(""),
                payload_json,
                opt_str_value(item_map.get("parentItemId")),
            ],
        )
        .map_err(sql_failed)?;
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
    let items_value = req_value(params, "items")?;
    let items: Vec<Value> = items_value.as_array().cloned().unwrap_or_default();
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    if thread_exists(&tx, &thread_id) {
        replace_items_in_tx(&tx, &thread_id, &items)?;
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
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let checkpoint: Option<i64> = tx
        .query_row(
            "SELECT position FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
            params![thread_id, item_id],
            |row| row.get(0),
        )
        .ok();
    let Some(position) = checkpoint else {
        return Ok(serde_json::json!({"truncated": false, "removedCompletedTurnAnchors": []}));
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
    let deleted = tx
        .execute(
            "DELETE FROM thread_runtime_items WHERE thread_id = ? AND position > ?",
            params![thread_id, position],
        )
        .map_err(sql_failed)?;
    let truncated = deleted > 0;
    if truncated {
        tx.execute(
            "UPDATE threads SET interrupted_turn = NULL WHERE id = ? AND interrupted_turn IS NOT NULL",
            [&thread_id],
        )
        .map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    let mut deduped: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for anchor in anchors {
        if seen.insert(anchor.clone()) {
            deduped.push(Value::String(anchor));
        }
    }
    Ok(serde_json::json!({
        "truncated": truncated,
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
    if !thread_exists(&tx, &thread_id) {
        return Ok(Value::Null);
    }
    let duplicate: bool = tx
        .query_row(
            "SELECT 1 FROM thread_completed_turns WHERE thread_id = ? AND started_at = ? AND ended_at = ? LIMIT 1",
            params![thread_id, started_at, ended_at],
            |row| row.get::<_, i64>(0),
        )
        .is_ok();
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
    let turns_value = match params.get("turns") {
        Some(value) => value.clone(),
        None => req_value(params, "turns")?.clone(),
    };
    let turns: Vec<Value> = turns_value.as_array().cloned().unwrap_or_default();
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    if !thread_exists(&tx, &thread_id) {
        return Ok(Value::Null);
    }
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
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_replace_context_usage(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let usage = params.get("usage");
    match usage {
        None | Some(Value::Null) => {
            conn.execute(
                "DELETE FROM thread_context_usage WHERE thread_id = ?",
                [&thread_id],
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
    Ok(Value::Null)
}

fn op_prune_reasoning(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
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
    Ok(Value::Null)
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
        let truncated = op(
            &conn,
            "truncate_thread_runtime_after",
            serde_json::json!({"threadId": "t1", "itemId": "i1"}),
        )?;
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
}
