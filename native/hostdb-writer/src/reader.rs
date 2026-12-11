//! Bounded transcript reads (`read_bounded_transcript`).
//!
//! Handoff and `read_thread` context need the newest part of a thread's chat
//! history, not the whole row set. This op prices every item from stored
//! lengths (payload JSON plus assembled stream head and retained tail), walks
//! the thread newest-first, and materializes only the contiguous slice whose
//! formatted-text estimate fits `maxChars`. A multi-megabyte transcript never
//! crosses the child-process boundary and never lands in the host's Node heap.
//!
//! Returned rows use the persisted wire shape (`id`, `type`, `state`,
//! `parentItemId`, `payload`, `streams`) the renderer expects from
//! `formatTranscriptItems`, in chronological (oldest-first) order.

use std::collections::HashMap;

use rusqlite::{Connection, params};
use serde_json::{Map, Value};

use crate::writer::{OpResult, failed, req_str, sql_failed};

/// Fixed per-item allowance for the formatted row label, separators, and the
/// elision notice when a stream's middle was dropped.
const ITEM_OVERHEAD_CHARS: i64 = 96;

const CANDIDATE_SQL: &str = "SELECT i.item_id, i.position, i.type, i.state, i.parent_item_id, \
     length(COALESCE(i.payload, '')), length(COALESCE(i.streams, '')), \
     COALESCE((SELECT SUM(h.head_chars) FROM thread_runtime_item_stream_heads h \
               WHERE h.thread_id = i.thread_id AND h.item_id = i.item_id), 0), \
     COALESCE((SELECT SUM(length(c.text)) FROM thread_runtime_item_stream_chunks c \
               WHERE c.thread_id = i.thread_id AND c.item_id = i.item_id), 0) \
     FROM thread_runtime_items i \
     WHERE i.thread_id = ? \
     ORDER BY i.position DESC \
     LIMIT ?";

/// Indexed metadata plus estimated text size for one candidate row. No text
/// column is selected here: only the rows that fit the budget are loaded.
struct Candidate {
    item_id: String,
    position: i64,
    item_type: String,
    state: String,
    parent_item_id: Option<String>,
    payload_chars: i64,
    seed_chars: i64,
    head_chars: i64,
    tail_chars: i64,
}

impl Candidate {
    /// Rough formatted cost: payload text, the effective stream head (indexed
    /// head blocks replace the legacy seed), the retained tail, and overhead.
    fn cost(&self) -> i64 {
        let stream_chars = if self.head_chars > 0 {
            self.head_chars
        } else {
            self.seed_chars
        };
        self.payload_chars + stream_chars + self.tail_chars + ITEM_OVERHEAD_CHARS
    }
}

fn required_chars(params: &Value, key: &str) -> OpResult<i64> {
    params
        .get(key)
        .and_then(Value::as_i64)
        .filter(|value| *value >= 0)
        .ok_or_else(|| failed(format!("params.{key} must be a non-negative integer")))
}

/// Read the newest transcript slice whose estimated formatted size fits
/// `maxChars`, capped at `maxItems` rows. The slice is returned in
/// chronological order; items older than the slice are dropped, not trimmed.
pub fn op_read_bounded_transcript(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let max_chars = required_chars(params, "maxChars")?;
    let max_items = match params.get("maxItems") {
        None | Some(Value::Null) => None,
        Some(_) => Some(required_chars(params, "maxItems")?),
    };

    let total_items: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM thread_runtime_items WHERE thread_id = ?",
            [thread_id.as_str()],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;

    if total_items == 0 || max_items == Some(0) {
        return Ok(serde_json::json!({
            "items": [],
            "totalItems": total_items,
            "truncated": total_items > 0,
            "totalChars": 0,
        }));
    }

    let limit = max_items.unwrap_or(-1);
    let mut stmt = conn.prepare(CANDIDATE_SQL).map_err(sql_failed)?;
    let mapped = stmt
        .query_map(params![thread_id.as_str(), limit], |row| {
            Ok(Candidate {
                item_id: row.get(0)?,
                position: row.get(1)?,
                item_type: row.get(2)?,
                state: row.get(3)?,
                parent_item_id: row.get(4)?,
                payload_chars: row.get(5)?,
                seed_chars: row.get(6)?,
                head_chars: row.get(7)?,
                tail_chars: row.get(8)?,
            })
        })
        .map_err(sql_failed)?;

    // Newest first: keep the tail until the next item would cross the budget.
    let mut selected: Vec<Candidate> = Vec::new();
    let mut used: i64 = 0;
    for row in mapped {
        let candidate = row.map_err(sql_failed)?;
        let cost = candidate.cost();
        if used.saturating_add(cost) > max_chars {
            break;
        }
        used += cost;
        selected.push(candidate);
    }
    drop(stmt);

    // Reverse the newest-first selection back into thread order and load only
    // the chosen rows' text.
    selected.reverse();
    selected.sort_by_key(|candidate| candidate.position);
    let mut items = Vec::with_capacity(selected.len());
    for candidate in &selected {
        let (payload_raw, streams_raw): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT payload, streams FROM thread_runtime_items \
                 WHERE thread_id = ? AND item_id = ?",
                params![thread_id.as_str(), candidate.item_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(sql_failed)?;
        let streams = assemble_streams(
            conn,
            &thread_id,
            &candidate.item_id,
            streams_raw.as_deref(),
        )?;
        let mut item = Map::new();
        item.insert("id".into(), Value::String(candidate.item_id.clone()));
        item.insert("type".into(), Value::String(candidate.item_type.clone()));
        item.insert("state".into(), Value::String(candidate.state.clone()));
        if let Some(parent) = &candidate.parent_item_id {
            item.insert("parentItemId".into(), Value::String(parent.clone()));
        }
        if let Some(raw) = payload_raw
            && let Ok(payload) = serde_json::from_str::<Value>(&raw)
        {
            item.insert("payload".into(), payload);
        }
        item.insert("streams".into(), Value::Object(streams));
        items.push(Value::Object(item));
    }

    Ok(serde_json::json!({
        "items": items,
        "totalItems": total_items,
        "truncated": (selected.len() as i64) < total_items,
        "totalChars": used,
    }))
}

/// Elision marker shared with the TypeScript retention policy; it is stored
/// history content, so the wording is a compatibility contract.
fn elision_notice(elided_chars: i64) -> String {
    format!("[... poracode elided {elided_chars} characters of earlier output ...]")
}

/// Drop a trailing partial line so the notice can start on its own line.
/// Text without a line break is kept whole.
fn without_trailing_partial_line(text: &str) -> &str {
    if text.is_empty() || text.ends_with('\n') {
        return text;
    }
    match text.rfind('\n') {
        Some(index) => &text[..=index],
        None => text,
    }
}

/// Drop a leading partial line so retained output resumes at a line start.
fn without_leading_partial_line(text: &str) -> &str {
    if text.is_empty() {
        return text;
    }
    match text.find('\n') {
        Some(index) => &text[index + 1..],
        None => text,
    }
}

fn join_with_elision(head: &str, tail: &str, elided_chars: i64) -> String {
    if elided_chars <= 0 {
        return format!("{head}{tail}");
    }
    let aligned_head = without_trailing_partial_line(head);
    let aligned_tail = without_leading_partial_line(tail);
    let lead = if aligned_head.is_empty() || aligned_head.ends_with('\n') {
        ""
    } else {
        "\n"
    };
    format!(
        "{aligned_head}{lead}{}\n{aligned_tail}",
        elision_notice(elided_chars)
    )
}

/// Rebuild one item's streams from the legacy seed JSON, the indexed head
/// blocks (UTF-16LE), and the retained tail chunks. Mirrors
/// `assembleItemStreams` in `src/host/db/runtimeStreamStore.ts`.
fn assemble_streams(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    seed_raw: Option<&str>,
) -> OpResult<Map<String, Value>> {
    let seed: Map<String, Value> = seed_raw
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();

    let mut heads: Vec<(i64, String, i64)> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT head_id, stream_key, seed_chars FROM thread_runtime_item_stream_heads \
                 WHERE thread_id = ? AND item_id = ? ORDER BY stream_order",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![thread_id, item_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .map_err(sql_failed)?;
        for row in mapped {
            heads.push(row.map_err(sql_failed)?);
        }
    }
    let mut result: Map<String, Value> = Map::new();
    if heads.is_empty() {
        return Ok(seed);
    }

    let mut head_texts: HashMap<String, String> = HashMap::new();
    for (head_id, stream_key, seed_chars) in &heads {
        let stream: String = serde_json::from_str(stream_key)
            .ok()
            .and_then(|value: Value| value.as_str().map(str::to_string))
            .unwrap_or_else(|| stream_key.clone());
        let visible_seed = if *seed_chars > 0 {
            seed.get(&stream)
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        } else {
            String::new()
        };
        let mut units: Vec<u16> = visible_seed.encode_utf16().collect();
        let mut stmt = conn
            .prepare(
                "SELECT data FROM thread_runtime_item_stream_head_blocks \
                 WHERE head_id = ? ORDER BY seq",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map([head_id], |row| row.get::<_, Vec<u8>>(0))
            .map_err(sql_failed)?;
        for row in mapped {
            let data = row.map_err(sql_failed)?;
            units.extend(
                data.chunks_exact(2)
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]])),
            );
        }
        head_texts.insert(stream, String::from_utf16_lossy(&units));
    }

    let mut elided: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT stream, elided_chars FROM thread_runtime_item_stream_state \
                 WHERE thread_id = ? AND item_id = ?",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![thread_id, item_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(sql_failed)?;
        for row in mapped {
            let (stream, chars) = row.map_err(sql_failed)?;
            elided.insert(stream, chars);
        }
    }

    let mut tail_texts: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT stream, text FROM thread_runtime_item_stream_chunks \
                 WHERE thread_id = ? AND item_id = ? ORDER BY stream, seq",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![thread_id, item_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(sql_failed)?;
        for row in mapped {
            let (stream, text) = row.map_err(sql_failed)?;
            tail_texts.entry(stream).or_default().push_str(&text);
        }
    }

    let mut streams: Vec<&String> = Vec::new();
    for key in head_texts.keys() {
        if !streams.contains(&key) {
            streams.push(key);
        }
    }
    for key in tail_texts.keys() {
        if !streams.contains(&key) {
            streams.push(key);
        }
    }
    for key in elided.keys() {
        if !streams.contains(&key) {
            streams.push(key);
        }
    }
    for stream in streams {
        let head = head_texts.get(stream).cloned().unwrap_or_default();
        let tail = tail_texts.get(stream).cloned().unwrap_or_default();
        let elided_chars = elided.get(stream).copied().unwrap_or(0);
        result.insert(
            stream.clone(),
            Value::String(join_with_elision(&head, &tail, elided_chars)),
        );
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::run_database_migrations;
    use serde_json::json;

    fn migrated_memory_db() -> Result<Connection, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| e.to_string())?;
        conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
            .map_err(|e| e.to_string())?;
        run_database_migrations(&conn, 0)?;
        Ok(conn)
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
             VALUES ('t1', 'p1', 'T', 'claude', '{}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn insert_item(
        conn: &Connection,
        item_id: &str,
        position: i64,
        item_type: &str,
        payload: Option<&str>,
        streams: &str,
    ) -> Result<(), String> {
        conn.execute(
            "INSERT INTO thread_runtime_items \
               (thread_id, item_id, position, type, state, payload, streams) \
             VALUES ('t1', ?, ?, ?, 'completed', ?, ?)",
            params![item_id, position, item_type, payload, streams],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn op(conn: &Connection, params: Value) -> Result<Value, String> {
        crate::writer::execute_op(conn, "read_bounded_transcript", &params)
            .map_err(|e| e.message)
    }

    #[test]
    fn empty_thread_reads_nothing() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let result = op(&conn, json!({"threadId": "t1", "maxChars": 1000}))?;
        assert_eq!(result["items"].as_array().map(Vec::len), Some(0));
        assert_eq!(result["totalItems"].as_i64(), Some(0));
        assert_eq!(result["truncated"].as_bool(), Some(false));
        assert_eq!(result["totalChars"].as_i64(), Some(0));
        Ok(())
    }

    #[test]
    fn small_transcript_returns_every_item_in_thread_order() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_item(
            &conn,
            "u1",
            0,
            "user_message",
            Some(r#"{"content":[{"kind":"text","text":"hello"}]}"#),
            "{}",
        )?;
        insert_item(
            &conn,
            "a1",
            1,
            "assistant_message",
            Some(r#"{"model":"m"}"#),
            r#"{"assistant_text":"hi there"}"#,
        )?;
        insert_item(
            &conn,
            "c1",
            2,
            "command_execution",
            Some(r#"{"command":"bun test"}"#),
            "{}",
        )?;

        let result = op(&conn, json!({"threadId": "t1", "maxChars": 10_000}))?;
        let items = result["items"].as_array().ok_or("items must be an array")?;
        let ids: Vec<&str> = items
            .iter()
            .map(|item| item["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["u1", "a1", "c1"]);
        assert_eq!(items[0]["type"].as_str(), Some("user_message"));
        assert_eq!(items[1]["state"].as_str(), Some("completed"));
        assert_eq!(
            items[1]["streams"]["assistant_text"].as_str(),
            Some("hi there")
        );
        assert_eq!(
            items[0]["payload"]["content"][0]["text"].as_str(),
            Some("hello")
        );
        assert!(items.iter().all(|item| item.get("parentItemId").is_none()));
        assert_eq!(result["totalItems"].as_i64(), Some(3));
        assert_eq!(result["truncated"].as_bool(), Some(false));
        let total_chars = result["totalChars"].as_i64().ok_or("totalChars missing")?;
        assert!(total_chars > 0);
        assert!(total_chars <= 10_000);
        Ok(())
    }

    #[test]
    fn large_transcript_keeps_the_newest_slice_inside_the_budget() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        for index in 0..10 {
            let payload = format!(r#"{{"n":{index}}}"#);
            let streams = format!(r#"{{"assistant_text":"{}"}}"#, "x".repeat(200));
            insert_item(
                &conn,
                &format!("item-{index:02}"),
                index,
                "assistant_message",
                Some(&payload),
                &streams,
            )?;
        }
        let (payload_chars, seed_chars): (i64, i64) = conn
            .query_row(
                "SELECT length(payload), length(streams) FROM thread_runtime_items \
                 WHERE thread_id = 't1' AND item_id = 'item-09'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| e.to_string())?;
        let item_cost = payload_chars + seed_chars + ITEM_OVERHEAD_CHARS;
        // Room for exactly two newest items; the third would cross the budget.
        let budget = item_cost * 2 + item_cost / 2;

        let result = op(&conn, json!({"threadId": "t1", "maxChars": budget}))?;
        let items = result["items"].as_array().ok_or("items must be an array")?;
        let ids: Vec<&str> = items
            .iter()
            .map(|item| item["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["item-08", "item-09"]);
        assert_eq!(result["totalItems"].as_i64(), Some(10));
        assert_eq!(result["truncated"].as_bool(), Some(true));
        let total_chars = result["totalChars"].as_i64().ok_or("totalChars missing")?;
        assert!(total_chars <= budget, "{total_chars} must fit {budget}");
        assert_eq!(total_chars, item_cost * 2);
        Ok(())
    }

    #[test]
    fn max_items_bounds_the_newest_slice() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        for index in 0..5 {
            insert_item(
                &conn,
                &format!("item-{index}"),
                index,
                "assistant_message",
                Some("{}"),
                r#"{"assistant_text":"hello"}"#,
            )?;
        }
        let result = op(
            &conn,
            json!({"threadId": "t1", "maxChars": 1_000_000, "maxItems": 2}),
        )?;
        let items = result["items"].as_array().ok_or("items must be an array")?;
        let ids: Vec<&str> = items
            .iter()
            .map(|item| item["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["item-3", "item-4"]);
        assert_eq!(result["totalItems"].as_i64(), Some(5));
        assert_eq!(result["truncated"].as_bool(), Some(true));
        Ok(())
    }

    #[test]
    fn stream_head_tail_and_elision_are_included() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_item(
            &conn,
            "s1",
            0,
            "assistant_message",
            Some(r#"{"model":"m"}"#),
            r#"{"assistant_text":"seed-"}"#,
        )?;
        let block: Vec<u8> = "block!"
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect();
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_heads \
               (head_id, thread_id, item_id, stream_key, stream_order, seed_chars, head_chars, \
                next_seq, open_seq, open_chars, head_wire_bytes, head_json_units, head_has_content, \
                head_last_unit) \
             VALUES (1, 't1', 's1', '\"assistant_text\"', 0, 5, 11, 1, 0, 6, 6, 6, 1, 33)",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_head_blocks (head_id, seq, chars, data) \
             VALUES (1, 0, 6, ?)",
            params![block],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_state \
               (thread_id, item_id, stream, next_seq, tail_chars, elided_chars) \
             VALUES ('t1', 's1', 'assistant_text', 2, 8, 42)",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_chunks \
               (thread_id, item_id, stream, seq, chars, text) \
             VALUES ('t1', 's1', 'assistant_text', 0, 5, 'tail-'), \
                    ('t1', 's1', 'assistant_text', 1, 3, 'end')",
            [],
        )
        .map_err(|e| e.to_string())?;

        let result = op(&conn, json!({"threadId": "t1", "maxChars": 10_000}))?;
        let items = result["items"].as_array().ok_or("items must be an array")?;
        assert_eq!(items.len(), 1);
        assert_eq!(
            items[0]["streams"]["assistant_text"].as_str(),
            Some(
                "seed-block!\n[... poracode elided 42 characters of earlier output ...]\ntail-end"
            )
        );
        Ok(())
    }

    #[test]
    fn rejects_invalid_parameters() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        assert!(op(&conn, json!({"maxChars": 10})).is_err());
        assert!(op(&conn, json!({"threadId": "t1", "maxChars": -1})).is_err());
        assert!(op(&conn, json!({"threadId": "t1", "maxChars": 1.5})).is_err());
        assert!(
            op(
                &conn,
                json!({"threadId": "t1", "maxChars": 10, "maxItems": -1})
            )
            .is_err()
        );
        Ok(())
    }
}
