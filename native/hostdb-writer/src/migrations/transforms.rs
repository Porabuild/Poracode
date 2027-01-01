//! Non-SQL data transforms ported from `src/host/db/migrations.ts` and its
//! helper modules (`projectDeduplication.ts`, `runtimeInlineImages.ts`,
//! `scheduleAutomationMigration.ts`, `grokRuntimeSelectionMigration.ts`, …).

use std::collections::{BTreeMap, HashMap, HashSet};

use base64::Engine as _;
use rusqlite::{Connection, params};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use super::sql::{HEAD_CHARS, create_terminal_scrollback_chunks_schema};
use super::{add_column_if_missing, column_names};

pub const TAIL_CHARS: i64 = 4_000_000;
const CHUNK_MAX_CHARS: usize = 256_000;
pub(crate) const INLINE_IMAGE_REF_MIN_BYTES: usize = 8 * 1024;

fn exec(conn: &Connection, sql: &str) -> Result<(), String> {
    conn.execute_batch(sql).map_err(|e| e.to_string())
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn parse_json(raw: &str) -> Option<Value> {
    serde_json::from_str(raw).ok()
}

fn json_string(value: &Value) -> String {
    crate::js_json::json_string(value)
}

/// JS `String.length` (UTF-16 code units).
pub fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn to_units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn from_units(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

fn utf16_safe_slice_end_units(units: &[u16], end: usize) -> usize {
    if end > 0
        && end < units.len()
        && (0xD800..=0xDBFF).contains(&units[end - 1])
        && (0xDC00..=0xDFFF).contains(&units[end])
    {
        end - 1
    } else {
        end.min(units.len())
    }
}

/// Slice `[start, end)` in JS UTF-16 code units, returned as a Rust string
/// (complete surrogate pairs preserved; lone halves become U+FFFD, matching
/// the limits of a UTF-8 host string).
pub fn js_slice(text: &str, start: usize, end: usize) -> String {
    let units = to_units(text);
    let end = end.min(units.len());
    let start = start.min(end);
    from_units(&units[start..end])
}

/// Dispatch for transform migrations. Returns `Ok(true)` when handled.
pub fn apply_transform(conn: &Connection, version: i64) -> Result<bool, String> {
    match version {
        7 => {
            fold_context_suffix(conn, "threads", "config")?;
            fold_context_suffix(conn, "projects", "last_draft_config")?;
        }
        30 => repair_empty_thread_models(conn)?,
        36 => {
            exec(
                conn,
                "
        CREATE TABLE IF NOT EXISTS thread_runtime_item_stream_chunks (
          thread_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          stream TEXT NOT NULL,
          seq INTEGER NOT NULL,
          chars INTEGER NOT NULL,
          text TEXT NOT NULL,
          PRIMARY KEY (thread_id, item_id, stream, seq),
          FOREIGN KEY (thread_id, item_id)
            REFERENCES thread_runtime_items (thread_id, item_id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS thread_runtime_item_stream_state (
          thread_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          stream TEXT NOT NULL,
          next_seq INTEGER NOT NULL,
          tail_chars INTEGER NOT NULL,
          elided_chars INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (thread_id, item_id, stream),
          FOREIGN KEY (thread_id, item_id)
            REFERENCES thread_runtime_items (thread_id, item_id) ON DELETE CASCADE
        );
      ",
            )?;
            normalize_runtime_streams(conn)?;
        }
        39 => adopt_antigravity_legacy_kind(conn)?,
        40 | 41 => normalize_antigravity_acp_configs(conn)?,
        49 => migrate_v49_runtime_history_notice(conn)?,
        50 => {
            exec(
                conn,
                "
        CREATE TABLE IF NOT EXISTS main_created_threads (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE
        );
      ",
            )?;
            repair_duplicate_projects(conn)?;
        }
        52 => create_terminal_scrollback_chunks_schema(conn)?,
        56 => {
            super::repair_safe_schema_drift(conn)?;
            super::sql::create_thread_workspace_grants_schema56(conn)?;
        }
        59 => migrate_schedule_automation(conn)?,
        72 => {
            super::sql::create_runtime_inline_image_schema(conn)?;
            backfill_runtime_inline_images(conn)?;
        }
        75 => clear_antigravity_prompt_consumption_context_usage(conn)?,
        79 => migrate_opencode_provider(conn)?,
        81 => migrate_grok_sdk_runtime_selections(conn)?,
        _ => return Ok(false),
    }
    Ok(true)
}

// ── v7 foldContextSuffix ─────────────────────────────────────────────

fn fold_context_suffix(conn: &Connection, table: &str, column: &str) -> Result<(), String> {
    let sql =
        format!("SELECT rowid AS rowid, {column} AS json FROM {table} WHERE {column} IS NOT NULL");
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows: Vec<(i64, String)> = {
        let mapped = stmt
            .query_map([], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let mut collected = Vec::new();
        for row in mapped {
            collected.push(row.map_err(|e| e.to_string())?);
        }
        collected
    };
    drop(stmt);
    let update_sql = format!("UPDATE {table} SET {column} = ? WHERE rowid = ?");
    for (rowid, raw) in rows {
        let Some(mut parsed) = parse_json(&raw) else {
            continue;
        };
        if !parsed.is_object() {
            continue;
        }
        let Some(obj) = parsed.as_object_mut() else {
            continue;
        };
        let Some(model) = obj.get("model").and_then(Value::as_str).map(str::to_string) else {
            continue;
        };
        // /\[([0-9]+[mk])\]$/i
        let Some(match_info) = match_context_suffix(&model) else {
            continue;
        };
        let (suffix_len, captured) = match_info;
        let new_model = model[..model.len() - suffix_len].to_string();
        obj.insert("model".to_string(), Value::String(new_model));
        let context_is_string = obj.get("contextSize").is_some_and(|v| v.is_string());
        if !context_is_string {
            obj.insert(
                "contextSize".to_string(),
                Value::String(captured.to_lowercase()),
            );
        }
        conn.execute(&update_sql, params![json_string(&parsed), rowid])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn match_context_suffix(model: &str) -> Option<(usize, String)> {
    let trimmed = model.strip_suffix(']')?;
    let open = trimmed.rfind('[')?;
    let inner = &trimmed[open + 1..];
    if inner.len() < 2 {
        return None;
    }
    // Check the final ASCII unit before splitting: a non-ASCII final scalar is
    // multi-byte in UTF-8, and splitting one byte before `len()` can panic.
    if !matches!(inner.as_bytes().last(), Some(b'm' | b'M' | b'k' | b'K')) {
        return None;
    }
    let (digits, unit) = inner.split_at(inner.len() - 1);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if !unit.eq_ignore_ascii_case("m") && !unit.eq_ignore_ascii_case("k") {
        return None;
    }
    Some((model.len() - open, inner.to_string()))
}

// ── v30 repairEmptyThreadModels ──────────────────────────────────────

fn repair_empty_thread_models(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("SELECT rowid, config FROM threads")
        .map_err(|e| e.to_string())?;
    let rows: Vec<(i64, String)> = {
        let mapped = stmt
            .query_map([], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let mut collected = Vec::new();
        for row in mapped {
            collected.push(row.map_err(|e| e.to_string())?);
        }
        collected
    };
    drop(stmt);
    for (rowid, raw) in rows {
        let Some(mut parsed) = parse_json(&raw) else {
            continue;
        };
        if !parsed.is_object() {
            continue;
        }
        let needs = {
            let Some(obj) = parsed.as_object() else {
                continue;
            };
            match obj.get("model") {
                Some(Value::String(s)) => s.trim().is_empty(),
                _ => continue,
            }
        };
        if !needs {
            continue;
        }
        if let Some(obj) = parsed.as_object_mut() {
            obj.insert("model".to_string(), Value::String("auto".to_string()));
        }
        conn.execute(
            "UPDATE threads SET config = ? WHERE rowid = ?",
            params![json_string(&parsed), rowid],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ── v36 normalizeRuntimeStreams + legacy stream append ───────────────

fn normalize_runtime_streams(conn: &Connection) -> Result<(), String> {
    let mut rowid: i64 = 0;
    loop {
        let next: Option<(i64, String, String, String)> = conn
            .query_row(
                "SELECT rowid, thread_id, item_id, streams FROM thread_runtime_items
                 WHERE rowid > ? AND streams IS NOT NULL AND LENGTH(CAST(streams AS BLOB)) > ?
                 ORDER BY rowid ASC LIMIT 1",
                params![rowid, HEAD_CHARS],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .ok();
        let Some((next_rowid, thread_id, item_id, raw)) = next else {
            return Ok(());
        };
        rowid = next_rowid;
        let Some(parsed) = parse_json(&raw) else {
            continue;
        };
        if !parsed.is_object() {
            continue;
        }
        let Some(obj) = parsed.as_object() else {
            continue;
        };
        let has_long = obj
            .values()
            .any(|v| v.as_str().is_some_and(|s| js_len(s) as i64 > HEAD_CHARS));
        if !has_long {
            continue;
        }
        write_legacy_migration_item_streams(conn, &thread_id, &item_id, obj.clone())?;
    }
}

fn write_legacy_migration_item_streams(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    streams: Map<String, Value>,
) -> Result<(), String> {
    let mut heads = Map::new();
    for (stream, text) in &streams {
        let Some(text) = text.as_str() else { continue };
        let result_head = append_stream_delta(conn, thread_id, item_id, stream, text, "")?;
        heads.insert(
            stream.clone(),
            Value::String(result_head.unwrap_or_default()),
        );
    }
    conn.execute(
        "UPDATE thread_runtime_items SET streams = ? WHERE thread_id = ? AND item_id = ?",
        params![json_string(&Value::Object(heads)), thread_id, item_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Port of `appendStreamDelta` (legacy head primitive). Returns the new head.
pub fn append_stream_delta(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    stream: &str,
    delta: &str,
    head: &str,
) -> Result<Option<String>, String> {
    let delta_units = to_units(delta);
    if delta_units.is_empty() {
        return Ok(None);
    }
    let head_units = to_units(head);
    let mut next_head: Option<Vec<u16>> = None;
    let mut remainder_start = 0usize;
    if (head_units.len() as i64) < HEAD_CHARS {
        let room = (HEAD_CHARS as usize) - head_units.len();
        let safe_end = utf16_safe_slice_end_units(&delta_units, room.min(delta_units.len()));
        let head_end = if safe_end < delta_units.len().min(room) {
            safe_end + 2
        } else {
            safe_end
        };
        let mut new_head = head_units.clone();
        new_head.extend_from_slice(&delta_units[..head_end.min(delta_units.len())]);
        remainder_start = head_end.min(delta_units.len());
        if remainder_start >= delta_units.len() {
            return Ok(Some(from_units(&new_head)));
        }
        next_head = Some(new_head);
    }
    append_stream_tail(
        conn,
        thread_id,
        item_id,
        stream,
        &delta_units[remainder_start..],
    )?;
    Ok(next_head.map(|u| from_units(&u)))
}

fn append_stream_tail(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    stream: &str,
    delta_units: &[u16],
) -> Result<(), String> {
    if delta_units.is_empty() {
        return Ok(());
    }
    let state: (i64, i64, i64) = conn
        .query_row(
            "SELECT next_seq, tail_chars, elided_chars FROM thread_runtime_item_stream_state
             WHERE thread_id = ? AND item_id = ? AND stream = ?",
            params![thread_id, item_id, stream],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap_or((0, 0, 0));
    let (mut next_seq, mut tail_chars, mut elided_chars) = state;
    let mut offset = 0usize;
    while offset < delta_units.len() {
        let end_bound = (offset + CHUNK_MAX_CHARS).min(delta_units.len());
        let end = utf16_safe_slice_end_units(delta_units, end_bound);
        let end = if end <= offset { end_bound } else { end };
        let text = from_units(&delta_units[offset..end]);
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_chunks (thread_id, item_id, stream, seq, chars, text)
             VALUES (?, ?, ?, ?, ?, ?)",
            params![thread_id, item_id, stream, next_seq, js_len(&text) as i64, text],
        )
        .map_err(|e| e.to_string())?;
        next_seq += 1;
        tail_chars += js_len(&from_units(&delta_units[offset..end])) as i64;
        // chars must be the unit count of the inserted slice; recompute from units.
        offset = end;
    }
    let newest_seq = next_seq - 1;
    if tail_chars > TAIL_CHARS {
        loop {
            if tail_chars <= TAIL_CHARS {
                break;
            }
            let mut stmt = conn
                .prepare(
                    "SELECT seq, chars FROM thread_runtime_item_stream_chunks
                     WHERE thread_id = ? AND item_id = ? AND stream = ?
                     ORDER BY seq ASC LIMIT 64",
                )
                .map_err(|e| e.to_string())?;
            let candidates: Vec<(i64, i64)> = {
                let mapped = stmt
                    .query_map(params![thread_id, item_id, stream], |row| {
                        Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                let mut collected = Vec::new();
                for row in mapped {
                    collected.push(row.map_err(|e| e.to_string())?);
                }
                collected
            };
            drop(stmt);
            let mut removed_any = false;
            for (seq, chars) in candidates {
                if tail_chars <= TAIL_CHARS {
                    break;
                }
                if seq >= newest_seq {
                    break;
                }
                conn.execute(
                    "DELETE FROM thread_runtime_item_stream_chunks
                     WHERE thread_id = ? AND item_id = ? AND stream = ? AND seq = ?",
                    params![thread_id, item_id, stream, seq],
                )
                .map_err(|e| e.to_string())?;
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
        "INSERT INTO thread_runtime_item_stream_state
           (thread_id, item_id, stream, next_seq, tail_chars, elided_chars)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id, item_id, stream) DO UPDATE SET
           next_seq = excluded.next_seq,
           tail_chars = excluded.tail_chars,
           elided_chars = excluded.elided_chars",
        params![
            thread_id,
            item_id,
            stream,
            next_seq,
            tail_chars,
            elided_chars
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// ── Antigravity helpers (v39/v40/v41/v75) ────────────────────────────

const LEGACY_ANTIGRAVITY_KIND: &str = "acp-generic:antigravity-acp";

pub fn base_agent_kind(kind: &str) -> &str {
    match kind.find(':') {
        Some(index) if index > 0 => &kind[..index],
        _ => kind,
    }
}

pub fn is_antigravity_agent_kind(kind: &str) -> bool {
    base_agent_kind(kind) == "antigravity" || kind == LEGACY_ANTIGRAVITY_KIND
}

fn antigravity_variant(model: &str) -> Option<(&'static str, &'static str)> {
    Some(match model {
        "gemini-4-argon-high" => ("gemini-4-argon", "High"),
        "gemini-4-argon-medium" => ("gemini-4-argon", "Medium"),
        "gemini-4-argon-low" => ("gemini-4-argon", "Low"),
        "gemini-3.8-flash-high" => ("gemini-3.8-flash", "High"),
        "gemini-3.8-flash-medium" => ("gemini-3.8-flash", "Medium"),
        "gemini-3.8-flash-low" => ("gemini-3.8-flash", "Low"),
        "gemini-3.7-flash-high" => ("gemini-3.7-flash", "High"),
        "gemini-3.7-flash-medium" => ("gemini-3.7-flash", "Medium"),
        "gemini-3.7-flash-low" => ("gemini-3.7-flash", "Low"),
        "gemini-3.6-flash-high" => ("gemini-3.6-flash", "High"),
        "gemini-3.6-flash-medium" => ("gemini-3.6-flash", "Medium"),
        "gemini-3.6-flash-low" => ("gemini-3.6-flash", "Low"),
        "gemini-3-flash-agent" => ("gemini-3.5-flash", "High"),
        "gemini-3.5-flash-low" => ("gemini-3.5-flash", "Medium"),
        "gemini-3.5-flash-extra-low" => ("gemini-3.5-flash", "Low"),
        "gemini-pro-agent" => ("gemini-3.1-pro", "High"),
        "gemini-3.1-pro-low" => ("gemini-3.1-pro", "Low"),
        _ => return None,
    })
}

/// `(model, effort?)` mirroring `normalizePersistedAntigravityModelSelection`.
pub fn normalize_persisted_antigravity(
    model: &str,
    effort: Option<&str>,
    acp_origin: bool,
) -> (String, Option<String>) {
    if !acp_origin && model == "gemini-3.5-flash-low" {
        return (
            model.to_string(),
            effort.filter(|e| !e.is_empty()).map(str::to_string),
        );
    }
    match antigravity_variant(model) {
        Some((normalized, normalized_effort)) => {
            (normalized.to_string(), Some(normalized_effort.to_string()))
        }
        None => (
            model.to_string(),
            effort.filter(|e| !e.is_empty()).map(str::to_string),
        ),
    }
}

fn adopt_antigravity_legacy_kind(conn: &Connection) -> Result<(), String> {
    let thread_columns = column_names(conn, "threads");
    if thread_columns.contains("agent_kind") {
        let sql = if thread_columns.contains("agent_instance_id") {
            "UPDATE threads SET agent_kind = 'antigravity', agent_instance_id = NULL WHERE agent_kind = ?"
        } else {
            "UPDATE threads SET agent_kind = 'antigravity' WHERE agent_kind = ?"
        };
        conn.execute(sql, [LEGACY_ANTIGRAVITY_KIND])
            .map_err(|e| e.to_string())?;
    }
    for table in ["scheduled_tasks", "pr_watches"] {
        if column_names(conn, table).contains("agent_kind") {
            conn.execute(
                &format!("UPDATE {table} SET agent_kind = 'antigravity' WHERE agent_kind = ?"),
                [LEGACY_ANTIGRAVITY_KIND],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    if column_names(conn, "projects").contains("last_draft_config") {
        let rows: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare("SELECT id, last_draft_config FROM projects WHERE last_draft_config IS NOT NULL")
                .map_err(|e| e.to_string())?;
            let mapped = stmt
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| e.to_string())?;
            let mut collected = Vec::new();
            for row in mapped {
                collected.push(row.map_err(|e| e.to_string())?);
            }
            collected
        };
        for (id, raw) in rows {
            let Some(mut parsed) = parse_json(&raw) else {
                continue;
            };
            let Some(obj) = parsed.as_object_mut() else {
                continue;
            };
            if obj.get("agentKind").and_then(Value::as_str) != Some(LEGACY_ANTIGRAVITY_KIND) {
                continue;
            }
            obj.insert(
                "agentKind".to_string(),
                Value::String("antigravity".to_string()),
            );
            obj.insert(
                "presentationMode".to_string(),
                Value::String("gui".to_string()),
            );
            conn.execute(
                "UPDATE projects SET last_draft_config = ? WHERE id = ?",
                params![json_string(&parsed), id],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn normalize_antigravity_acp_configs(conn: &Connection) -> Result<(), String> {
    for table in ["threads", "scheduled_tasks", "pr_watches"] {
        let columns = column_names(conn, table);
        if !columns.contains("agent_kind") || !columns.contains("config") {
            continue;
        }
        let presentation_expr = if columns.contains("presentation_mode") {
            "presentation_mode"
        } else {
            "NULL"
        };
        let sql = format!(
            "SELECT rowid, config, {presentation_expr} AS presentation_mode FROM {table} WHERE agent_kind = 'antigravity'"
        );
        let rows: Vec<(i64, Option<String>, Option<String>)> = {
            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
            let mapped = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            let mut collected = Vec::new();
            for row in mapped {
                collected.push(row.map_err(|e| e.to_string())?);
            }
            collected
        };
        let update_sql = format!("UPDATE {table} SET config = ? WHERE rowid = ?");
        for (rowid, config_raw, presentation_mode) in rows {
            let Some(raw) = config_raw else { continue };
            let Some(mut parsed) = parse_json(&raw) else {
                continue;
            };
            if !parsed.is_object() {
                continue;
            }
            let (model, effort) = {
                let Some(obj) = parsed.as_object() else {
                    continue;
                };
                let Some(model) = obj.get("model").and_then(Value::as_str).map(str::to_string)
                else {
                    continue;
                };
                let effort = obj
                    .get("effort")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                (model, effort)
            };
            let acp_origin = table != "threads" || presentation_mode.as_deref() == Some("gui");
            let (normalized_model, normalized_effort) =
                normalize_persisted_antigravity(&model, effort.as_deref(), acp_origin);
            if normalized_model == model {
                continue;
            }
            if let Some(obj) = parsed.as_object_mut() {
                obj.insert("model".to_string(), Value::String(normalized_model));
                if let Some(effort) = normalized_effort {
                    obj.insert("effort".to_string(), Value::String(effort));
                }
            }
            conn.execute(&update_sql, params![json_string(&parsed), rowid])
                .map_err(|e| e.to_string())?;
        }
    }
    if !column_names(conn, "projects").contains("last_draft_config") {
        return Ok(());
    }
    let rows: Vec<(String, String)> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, last_draft_config FROM projects WHERE last_draft_config IS NOT NULL",
            )
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let mut collected = Vec::new();
        for row in mapped {
            collected.push(row.map_err(|e| e.to_string())?);
        }
        collected
    };
    for (id, raw) in rows {
        let Some(mut parsed) = parse_json(&raw) else {
            continue;
        };
        if !parsed.is_object() {
            continue;
        }
        let (model, effort, presentation_mode) = {
            let Some(obj) = parsed.as_object() else {
                continue;
            };
            if obj.get("agentKind").and_then(Value::as_str) != Some("antigravity") {
                continue;
            }
            let Some(model) = obj.get("model").and_then(Value::as_str).map(str::to_string) else {
                continue;
            };
            let effort = obj
                .get("effort")
                .and_then(Value::as_str)
                .map(str::to_string);
            let pm = obj
                .get("presentationMode")
                .and_then(Value::as_str)
                .map(str::to_string);
            (model, effort, pm)
        };
        let (normalized_model, normalized_effort) = normalize_persisted_antigravity(
            &model,
            effort.as_deref(),
            presentation_mode.as_deref() == Some("gui"),
        );
        if normalized_model == model {
            continue;
        }
        if let Some(obj) = parsed.as_object_mut() {
            obj.insert("model".to_string(), Value::String(normalized_model));
            if let Some(effort) = normalized_effort {
                obj.insert("effort".to_string(), Value::String(effort));
            }
        }
        conn.execute(
            "UPDATE projects SET last_draft_config = ? WHERE id = ?",
            params![json_string(&parsed), id],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

enum UsageSanitize {
    Keep,
    Update(String),
    Delete,
}

fn sanitize_antigravity_context_usage(raw: &str) -> UsageSanitize {
    let Some(parsed) = parse_json(raw) else {
        return UsageSanitize::Keep;
    };
    let Some(obj) = parsed.as_object() else {
        return UsageSanitize::Keep;
    };
    if !obj.get("breakdown").is_some_and(Value::is_array) {
        return UsageSanitize::Keep;
    }
    let max_tokens = obj.get("maxTokens").cloned();
    let valid_max = max_tokens.as_ref().is_some_and(|value| {
        value
            .as_i64()
            .is_some_and(|n| n > 0 && (n as f64) <= 9_007_199_254_740_991.0)
            && value.as_f64().is_some_and(|f| f.fract() == 0.0)
    });
    let mut next = Map::new();
    for (key, value) in obj {
        if key == "usedTokens" || key == "breakdown" || key == "maxTokens" {
            continue;
        }
        next.insert(key.clone(), value.clone());
    }
    if valid_max && let Some(max_tokens) = max_tokens {
        next.insert("maxTokens".to_string(), max_tokens);
    }
    if next.is_empty() {
        UsageSanitize::Delete
    } else {
        UsageSanitize::Update(json_string(&Value::Object(next)))
    }
}

fn clear_antigravity_prompt_consumption_context_usage(conn: &Connection) -> Result<(), String> {
    let rows: Vec<(String, String, String)> = {
        let mut stmt = conn
            .prepare(
                "SELECT u.thread_id, u.usage, t.agent_kind
                 FROM thread_context_usage AS u
                 JOIN threads AS t ON t.id = u.thread_id",
            )
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut collected = Vec::new();
        for row in mapped {
            collected.push(row.map_err(|e| e.to_string())?);
        }
        collected
    };
    for (thread_id, usage, agent_kind) in rows {
        if !is_antigravity_agent_kind(&agent_kind) {
            continue;
        }
        match sanitize_antigravity_context_usage(&usage) {
            UsageSanitize::Update(next) => {
                conn.execute(
                    "UPDATE thread_context_usage SET usage = ? WHERE thread_id = ?",
                    params![next, thread_id],
                )
                .map_err(|e| e.to_string())?;
            }
            UsageSanitize::Delete => {
                conn.execute(
                    "DELETE FROM thread_context_usage WHERE thread_id = ?",
                    [thread_id],
                )
                .map_err(|e| e.to_string())?;
            }
            UsageSanitize::Keep => {}
        }
    }
    Ok(())
}

// ── v49 runtime history notice acknowledgement ───────────────────────

fn migrate_v49_runtime_history_notice(conn: &Connection) -> Result<(), String> {
    add_column_if_missing(conn, "thread_runtime_gaps", "episode_id", "TEXT")?;
    let rows: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT thread_id FROM thread_runtime_gaps WHERE episode_id IS NULL")
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut collected = Vec::new();
        for row in mapped {
            collected.push(row.map_err(|e| e.to_string())?);
        }
        collected
    };
    for thread_id in rows {
        let episode = uuid::Uuid::new_v4().to_string();
        conn.execute(
            "UPDATE thread_runtime_gaps SET episode_id = ? WHERE thread_id = ? AND episode_id IS NULL",
            params![episode, thread_id],
        )
        .map_err(|e| e.to_string())?;
    }
    exec(
        conn,
        "
        CREATE TABLE IF NOT EXISTS thread_runtime_gap_notices (
          thread_id              TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
          acknowledged_token     TEXT NOT NULL,
          source                 TEXT NOT NULL,
          reason                 TEXT NOT NULL,
          refused_events         INTEGER NOT NULL DEFAULT 0,
          refused_bytes          INTEGER NOT NULL DEFAULT 0,
          acknowledged_count     INTEGER NOT NULL DEFAULT 1,
          first_acknowledged_at  INTEGER NOT NULL,
          last_acknowledged_at   INTEGER NOT NULL
        );
      ",
    )
}

// ── v59 schedule automation ──────────────────────────────────────────

fn migrate_schedule_automation(conn: &Connection) -> Result<(), String> {
    let add = |table: &str, column: &str, definition: &str| -> Result<(), String> {
        if !column_names(conn, table).contains(column) {
            exec(
                conn,
                &format!("ALTER TABLE {table} ADD COLUMN {column} {definition}"),
            )
        } else {
            Ok(())
        }
    };
    add("scheduled_tasks", "automation", "TEXT")?;
    add(
        "scheduled_tasks",
        "iteration_count",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    for (column, definition) in [
        ("scheduled_for", "TEXT"),
        ("trigger", "TEXT NOT NULL DEFAULT 'scheduled'"),
        ("attempt", "INTEGER NOT NULL DEFAULT 1"),
        ("iteration", "INTEGER NOT NULL DEFAULT 1"),
        ("result", "TEXT"),
        ("automation_snapshot", "TEXT"),
        ("unread", "INTEGER NOT NULL DEFAULT 0"),
        ("archived_at", "TEXT"),
    ] {
        add("scheduled_task_runs", column, definition)?;
    }
    exec(
        conn,
        "
    UPDATE scheduled_task_runs SET scheduled_for = started_at WHERE scheduled_for IS NULL;
    CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_inbox
      ON scheduled_task_runs (unread, archived_at, started_at DESC, id DESC);
  ",
    )?;
    let rows: Vec<(String, String, Option<String>, Option<String>)> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, status, summary, completed_at FROM scheduled_task_runs WHERE result IS NULL AND status != 'running'",
            )
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut collected = Vec::new();
        for row in mapped {
            collected.push(row.map_err(|e| e.to_string())?);
        }
        collected
    };
    for (id, status, summary, completed_at) in rows {
        let needs_attention = status == "failed" || status == "interrupted";
        let archived_at: Option<String> = if needs_attention {
            None
        } else {
            completed_at.clone()
        };
        let mut result = Map::new();
        result.insert(
            "outcome".to_string(),
            Value::String(
                if needs_attention {
                    "needs-attention"
                } else {
                    "unknown"
                }
                .to_string(),
            ),
        );
        result.insert(
            "summary".to_string(),
            summary.map_or(Value::Null, |s| Value::String(js_slice(&s, 0, 2_000))),
        );
        result.insert(
            "severity".to_string(),
            Value::String(
                if status == "failed" {
                    "error"
                } else if needs_attention {
                    "warning"
                } else {
                    "info"
                }
                .to_string(),
            ),
        );
        result.insert("unread".to_string(), Value::Bool(needs_attention));
        result.insert(
            "archivedAt".to_string(),
            archived_at.clone().map_or(Value::Null, Value::String),
        );
        result.insert("changedFiles".to_string(), Value::Array(vec![]));
        result.insert(
            "stopReason".to_string(),
            Value::String("legacy-run".to_string()),
        );
        conn.execute(
            "UPDATE scheduled_task_runs SET result = ?, unread = ?, archived_at = ? WHERE id = ?",
            params![
                json_string(&Value::Object(result)),
                if needs_attention { 1 } else { 0 },
                archived_at,
                id
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ── v79 OpenCode provider adoption ───────────────────────────────────

const LEGACY_OPENCODE2_KIND: &str = "opencode2";
const OPENCODE_PROVIDER_KIND: &str = "opencode";

fn migrate_opencode_record(value: &mut Value) -> bool {
    let Some(obj) = value.as_object_mut() else {
        return false;
    };
    let mut changed = false;
    if obj.get("agentKind").and_then(Value::as_str) == Some(LEGACY_OPENCODE2_KIND) {
        obj.insert(
            "agentKind".to_string(),
            Value::String(OPENCODE_PROVIDER_KIND.to_string()),
        );
        changed = true;
    }
    if let Some(binding) = obj.get_mut("selectionBinding")
        && let Some(binding_obj) = binding.as_object_mut()
        && let Some(owner) = binding_obj.get_mut("owner")
        && let Some(owner_obj) = owner.as_object_mut()
        && owner_obj.get("agentKind").and_then(Value::as_str) == Some(LEGACY_OPENCODE2_KIND)
    {
        owner_obj.insert(
            "agentKind".to_string(),
            Value::String(OPENCODE_PROVIDER_KIND.to_string()),
        );
        changed = true;
    }
    if let Some(crew) = obj.get_mut("crew")
        && let Some(crew_obj) = crew.as_object_mut()
    {
        if let Some(lead) = crew_obj.get_mut("lead")
            && migrate_opencode_record(lead)
        {
            changed = true;
        }
        if let Some(roles) = crew_obj.get_mut("roles").and_then(Value::as_array_mut) {
            for role in roles.iter_mut() {
                let Some(role_obj) = role.as_object_mut() else {
                    continue;
                };
                if let Some(selection) = role_obj.get_mut("selection")
                    && migrate_opencode_record(selection)
                {
                    changed = true;
                }
                if let Some(fallbacks) = role_obj.get_mut("fallbacks").and_then(Value::as_array_mut)
                {
                    for fallback in fallbacks.iter_mut() {
                        if migrate_opencode_record(fallback) {
                            changed = true;
                        }
                    }
                }
            }
        }
    }
    changed
}

fn migrate_opencode_json_column(
    conn: &Connection,
    table: &str,
    id_column: &str,
    json_column: &str,
) -> Result<(), String> {
    if !column_names(conn, table).contains(json_column) {
        return Ok(());
    }
    let sql = format!(
        "SELECT {id_column} AS id, {json_column} AS raw FROM {table} WHERE {json_column} IS NOT NULL AND {json_column} LIKE '%' || ? || '%'"
    );
    let rows: Vec<(String, String)> = {
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([LEGACY_OPENCODE2_KIND], |row| {
                Ok((
                    match row.get::<_, rusqlite::types::Value>(0)? {
                        rusqlite::types::Value::Text(s) => s,
                        rusqlite::types::Value::Integer(n) => n.to_string(),
                        rusqlite::types::Value::Real(f) => f.to_string(),
                        _ => String::new(),
                    },
                    row.get::<_, String>(1)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut collected = Vec::new();
        for row in mapped {
            collected.push(row.map_err(|e| e.to_string())?);
        }
        collected
    };
    let update_sql = format!("UPDATE {table} SET {json_column} = ? WHERE {id_column} = ?");
    for (id, raw) in rows {
        let Some(mut parsed) = parse_json(&raw) else {
            continue;
        };
        if !migrate_opencode_record(&mut parsed) {
            continue;
        }
        conn.execute(&update_sql, params![json_string(&parsed), id])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn migrate_opencode_provider(conn: &Connection) -> Result<(), String> {
    for table in ["threads", "scheduled_tasks", "pr_watches"] {
        if column_names(conn, table).contains("agent_kind") {
            conn.execute(
                &format!("UPDATE {table} SET agent_kind = ? WHERE agent_kind = ?"),
                params![OPENCODE_PROVIDER_KIND, LEGACY_OPENCODE2_KIND],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    migrate_opencode_json_column(conn, "projects", "id", "last_draft_config")?;
    migrate_opencode_json_column(conn, "threads", "id", "config")?;
    migrate_opencode_json_column(conn, "scheduled_tasks", "id", "config")?;
    if column_names(conn, "pr_watches").contains("config") {
        let rows: Vec<(String, i64, String)> = {
            let mut stmt = conn
                .prepare(
                    "SELECT project_id, pr_number, config AS raw FROM pr_watches WHERE config IS NOT NULL AND config LIKE '%' || ? || '%'",
                )
                .map_err(|e| e.to_string())?;
            let mapped = stmt
                .query_map([LEGACY_OPENCODE2_KIND], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            let mut collected = Vec::new();
            for row in mapped {
                collected.push(row.map_err(|e| e.to_string())?);
            }
            collected
        };
        for (project_id, pr_number, raw) in rows {
            let Some(mut parsed) = parse_json(&raw) else {
                continue;
            };
            if !migrate_opencode_record(&mut parsed) {
                continue;
            }
            conn.execute(
                "UPDATE pr_watches SET config = ? WHERE project_id = ? AND pr_number = ?",
                params![json_string(&parsed), project_id, pr_number],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    if column_names(conn, "usage_events").contains("provider") {
        conn.execute(
            "UPDATE usage_events SET provider = ? WHERE provider = ?",
            params![OPENCODE_PROVIDER_KIND, LEGACY_OPENCODE2_KIND],
        )
        .map_err(|e| e.to_string())?;
    }
    let ledger_cols = column_names(conn, "usage_token_ledger");
    if ledger_cols.contains("provider") {
        if ledger_cols.contains("cost_details") {
            conn.execute(
                "INSERT INTO usage_token_ledger (provider, scope_id, epoch, last_counter, cost_details)
                 SELECT ?, scope_id, epoch, last_counter, cost_details
                 FROM usage_token_ledger
                 WHERE provider = ?
                 ON CONFLICT(provider, scope_id, epoch) DO UPDATE SET
                   cost_details = CASE
                     WHEN excluded.last_counter > usage_token_ledger.last_counter
                       THEN excluded.cost_details
                     ELSE usage_token_ledger.cost_details
                   END,
                   last_counter = MAX(usage_token_ledger.last_counter, excluded.last_counter)",
                params![OPENCODE_PROVIDER_KIND, LEGACY_OPENCODE2_KIND],
            )
            .map_err(|e| e.to_string())?;
        } else {
            conn.execute(
                "INSERT INTO usage_token_ledger (provider, scope_id, epoch, last_counter)
                 SELECT ?, scope_id, epoch, last_counter
                 FROM usage_token_ledger
                 WHERE provider = ?
                 ON CONFLICT(provider, scope_id, epoch) DO UPDATE SET
                   last_counter = MAX(usage_token_ledger.last_counter, excluded.last_counter)",
                params![OPENCODE_PROVIDER_KIND, LEGACY_OPENCODE2_KIND],
            )
            .map_err(|e| e.to_string())?;
        }
        conn.execute(
            "DELETE FROM usage_token_ledger WHERE provider = ?",
            [LEGACY_OPENCODE2_KIND],
        )
        .map_err(|e| e.to_string())?;
    }
    if column_names(conn, "thread_token_usage").contains("provider") {
        conn.execute(
            "INSERT INTO thread_token_usage
                (thread_id, member, provider, model, input, output, cache_read, cache_write, total,
                 cost_usd, priced_total, updated_at)
              SELECT thread_id, member, ?, model, input, output, cache_read, cache_write, total,
                     cost_usd, priced_total, updated_at
              FROM thread_token_usage
              WHERE provider = ?
              ON CONFLICT(thread_id, member, provider, model) DO UPDATE SET
                input = thread_token_usage.input + excluded.input,
                output = thread_token_usage.output + excluded.output,
                cache_read = thread_token_usage.cache_read + excluded.cache_read,
                cache_write = thread_token_usage.cache_write + excluded.cache_write,
                total = thread_token_usage.total + excluded.total,
                cost_usd = thread_token_usage.cost_usd + excluded.cost_usd,
                priced_total = thread_token_usage.priced_total + excluded.priced_total,
                updated_at = MAX(thread_token_usage.updated_at, excluded.updated_at)",
            params![OPENCODE_PROVIDER_KIND, LEGACY_OPENCODE2_KIND],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM thread_token_usage WHERE provider = ?",
            [LEGACY_OPENCODE2_KIND],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ── v81 Grok SDK runtime selections ──────────────────────────────────

const LEGACY_GROK_SDK_AGENT_KIND: &str = "cursor";

fn legacy_grok_target(kind: &str) -> Option<String> {
    if kind == LEGACY_GROK_SDK_AGENT_KIND
        || kind.starts_with(&format!("{LEGACY_GROK_SDK_AGENT_KIND}:"))
    {
        Some(format!("grok{}", &kind[LEGACY_GROK_SDK_AGENT_KIND.len()..]))
    } else {
        None
    }
}

fn read_config_object(raw: Option<&str>) -> Option<Map<String, Value>> {
    let raw = raw?;
    let parsed = parse_json(raw)?;
    parsed.as_object().cloned()
}

/// Returns `(agentKind, config)` after `migrateLegacyGrokSdkSelection`.
fn migrate_grok_selection(
    agent_kind: &str,
    config: Map<String, Value>,
    session_ref_present: bool,
    session_provider_id: Option<String>,
    has_saved_history: bool,
) -> Option<(String, Map<String, Value>)> {
    let target = legacy_grok_target(agent_kind)?;
    let runtime_variant = if session_ref_present {
        if session_provider_id
            .as_deref()
            .is_some_and(|id| id.starts_with("sdk:"))
        {
            "sdk"
        } else {
            "retired"
        }
    } else if has_saved_history {
        "history-without-session"
    } else {
        "sdk"
    };
    let mut next_config = config;
    next_config.insert(
        "runtimeVariant".to_string(),
        Value::String(runtime_variant.to_string()),
    );
    let binding_matches = next_config
        .get("selectionBinding")
        .and_then(Value::as_object)
        .is_some_and(|binding| {
            binding.get("version").and_then(Value::as_i64) == Some(1)
                && binding
                    .get("owner")
                    .and_then(Value::as_object)
                    .and_then(|owner| owner.get("agentKind"))
                    .and_then(Value::as_str)
                    == Some(agent_kind)
        });
    if binding_matches
        && let Some(binding) = next_config
            .get_mut("selectionBinding")
            .and_then(Value::as_object_mut)
        && let Some(owner) = binding.get_mut("owner").and_then(Value::as_object_mut)
    {
        owner.insert("agentKind".to_string(), Value::String(target.clone()));
    }
    Some((target, next_config))
}

const GROK_THREAD_HAS_HISTORY: &str = "(
    active_turn_started_at IS NOT NULL OR last_turn_started_at IS NOT NULL
    OR last_turn_ended_at IS NOT NULL OR interrupted_turn IS NOT NULL
    OR NULLIF(terminal_prompt, '') IS NOT NULL
    OR EXISTS (SELECT 1 FROM thread_runtime_items WHERE thread_id = threads.id)
    OR EXISTS (SELECT 1 FROM thread_completed_turns WHERE thread_id = threads.id)
    OR EXISTS (SELECT 1 FROM thread_terminal_scrollback WHERE thread_id = threads.id AND output_length > 0)
  )";

type GrokSelectionRow = (
    Option<String>,
    Option<String>,
    Option<i64>,
    String,
    Option<String>,
    Option<String>,
    i64,
);

fn migrate_grok_sdk_runtime_selections(conn: &Connection) -> Result<(), String> {
    for (table, keys) in [
        ("threads", "id"),
        ("scheduled_tasks", "id"),
        ("pr_watches", "project_id, pr_number"),
    ] {
        let history_expr = if table == "threads" {
            GROK_THREAD_HAS_HISTORY
        } else {
            "0"
        };
        let session_expr = if table == "threads" {
            "session_ref"
        } else {
            "NULL AS session_ref"
        };
        let sql = format!(
            "SELECT {keys}, agent_kind, config, {session_expr}, {history_expr} AS has_saved_history FROM {table} \
             WHERE agent_kind = ? OR agent_kind GLOB ?"
        );
        let star_rows = select_star_rows_params(
            conn,
            &sql,
            &[
                LEGACY_GROK_SDK_AGENT_KIND.to_string(),
                format!("{LEGACY_GROK_SDK_AGENT_KIND}:*"),
            ],
        )?;
        let rows: Vec<GrokSelectionRow> = star_rows
            .into_iter()
            .map(|row| {
                let agent_kind = row
                    .get("agent_kind")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let config = row
                    .get("config")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let session_ref = row
                    .get("session_ref")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let has_history = row
                    .get("has_saved_history")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                if table == "pr_watches" {
                    (
                        row.get("project_id")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        None,
                        row.get("pr_number").and_then(Value::as_i64),
                        agent_kind,
                        config,
                        session_ref,
                        has_history,
                    )
                } else {
                    (
                        row.get("id").and_then(Value::as_str).map(str::to_string),
                        None,
                        None,
                        agent_kind,
                        config,
                        session_ref,
                        has_history,
                    )
                }
            })
            .collect();
        let write_sql = format!(
            "UPDATE {table} SET agent_kind = ?, config = ? WHERE {}",
            if table == "pr_watches" {
                "project_id = ? AND pr_number = ?"
            } else {
                "id = ?"
            }
        );
        for (id0, id1, pr_number, agent_kind, config_raw, session_ref, has_history) in rows {
            let Some(config) = read_config_object(config_raw.as_deref()) else {
                continue;
            };
            let session_present = session_ref.is_some();
            let session_provider_id = if session_present {
                read_config_object(session_ref.as_deref()).and_then(|session| {
                    session
                        .get("providerSessionId")?
                        .as_str()
                        .map(str::to_string)
                })
            } else {
                None
            };
            let Some((new_kind, new_config)) = migrate_grok_selection(
                &agent_kind,
                config,
                session_present,
                session_provider_id,
                has_history == 1,
            ) else {
                continue;
            };
            let config_json = json_string(&Value::Object(new_config));
            if table == "pr_watches" {
                // id0=project_id, pr_number sits in the pr_number slot.
                conn.execute(&write_sql, params![new_kind, config_json, id0, pr_number])
                    .map_err(|e| e.to_string())?;
                let _ = id1;
            } else {
                conn.execute(&write_sql, params![new_kind, config_json, id0])
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    let rows: Vec<(String, String)> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, last_draft_config FROM projects WHERE last_draft_config LIKE '%' || ? || '%'",
            )
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([LEGACY_GROK_SDK_AGENT_KIND], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let mut collected = Vec::new();
        for row in mapped {
            collected.push(row.map_err(|e| e.to_string())?);
        }
        collected
    };
    for (id, raw) in rows {
        let Some(config) = read_config_object(Some(&raw)) else {
            continue;
        };
        let Some(agent_kind) = config
            .get("agentKind")
            .and_then(Value::as_str)
            .map(str::to_string)
        else {
            continue;
        };
        if legacy_grok_target(&agent_kind).is_none() {
            continue;
        }
        let Some((new_kind, new_config)) =
            migrate_grok_selection(&agent_kind, config, false, None, false)
        else {
            continue;
        };
        let mut out = new_config;
        out.insert("agentKind".to_string(), Value::String(new_kind));
        conn.execute(
            "UPDATE projects SET last_draft_config = ? WHERE id = ?",
            params![json_string(&Value::Object(out)), id],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ── v50 duplicate project repair ─────────────────────────────────────

pub(crate) fn is_home_project_id(project_id: &str) -> bool {
    project_id == "__lightcode_home__"
        || (project_id.starts_with("remote:")
            && project_id.ends_with(":project:__lightcode_home__"))
}

fn normalize_path(path: &str, case_insensitive: bool, windows_path: bool) -> String {
    let separators: String = if windows_path {
        path.replace('\\', "/")
    } else {
        path.to_string()
    };
    let has_unc_prefix =
        windows_path && separators.starts_with("//") && !separators.starts_with("///");
    let mut normalized = String::new();
    let mut previous_slash = false;
    for ch in separators.chars() {
        if ch == '/' {
            if previous_slash {
                continue;
            }
            previous_slash = true;
        } else {
            previous_slash = false;
        }
        normalized.push(ch);
    }
    if has_unc_prefix {
        normalized = format!("/{normalized}");
    }
    let is_drive_root = windows_path
        && normalized.len() == 3
        && normalized.as_bytes()[1] == b':'
        && (normalized.as_bytes()[0].is_ascii_alphabetic())
        && normalized.ends_with('/');
    if normalized.len() > 1 && !is_drive_root {
        while normalized.ends_with('/') {
            normalized.pop();
        }
    }
    if case_insensitive {
        normalized = normalized.to_lowercase();
    }
    normalized
}

fn project_location_key(location: &Value, case_insensitive_posix: bool) -> String {
    let kind = location.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind == "wsl" {
        let distro = location
            .get("distro")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_lowercase();
        let linux_path = location
            .get("linuxPath")
            .and_then(Value::as_str)
            .unwrap_or("");
        return format!("wsl:{distro}:{}", normalize_path(linux_path, false, false));
    }
    let path = location.get("path").and_then(Value::as_str).unwrap_or("");
    let case_insensitive = kind == "windows" || (kind == "posix" && case_insensitive_posix);
    format!(
        "{kind}:{}",
        normalize_path(path, case_insensitive, kind == "windows")
    )
}

pub(crate) fn project_identity_key(
    project: &Map<String, Value>,
    case_insensitive_posix: bool,
) -> String {
    let id = project.get("id").and_then(Value::as_str).unwrap_or("");
    if is_home_project_id(id) {
        return format!("home:{id}");
    }
    let location = project
        .get("location")
        .cloned()
        .unwrap_or(Value::Object(Map::new()));
    let remote = project
        .get("remoteServerId")
        .or_else(|| location.get("remoteServerId"))
        .and_then(Value::as_str);
    format!(
        "{}:{}",
        remote.unwrap_or("local"),
        project_location_key(&location, case_insensitive_posix && remote.is_none())
    )
}

/// Parse an ISO-8601 timestamp to epoch milliseconds (JS `Date.parse` subset).
pub fn parse_date_ms(raw: &str) -> Option<f64> {
    let text = raw.trim();
    // Date only: YYYY-MM-DD
    let bytes = text.as_bytes();
    if bytes.len() < 10 {
        return None;
    }
    let year: i64 = text.get(0..4)?.parse().ok()?;
    if bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    let month: i64 = text.get(5..7)?.parse().ok()?;
    let day: i64 = text.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let mut ms = (days as f64) * 86_400_000.0;
    if bytes.len() > 10 {
        if bytes.get(10) != Some(&b'T') && bytes.get(10) != Some(&b' ') {
            return None;
        }
        let time = &text[11..];
        let (hms, offset_part) = split_time_offset(time);
        let mut parts = hms.split(':');
        let hour: i64 = parts.next()?.parse().ok()?;
        let minute: i64 = parts.next()?.parse().ok()?;
        let second_part = parts.next().unwrap_or("0");
        let (seconds, millis_part) = match second_part.split_once('.') {
            Some((s, frac)) => {
                let millis: i64 = {
                    let mut digits = frac.to_string();
                    while digits.len() < 3 {
                        digits.push('0');
                    }
                    digits.truncate(3);
                    digits.parse().unwrap_or(0)
                };
                (s.parse().unwrap_or(0), millis)
            }
            None => (second_part.parse().unwrap_or(0), 0),
        };
        ms += ((hour * 3600 + minute * 60 + seconds) as f64) * 1000.0 + millis_part as f64;
        if let Some(offset) = offset_part
            && offset != "Z"
            && offset != "z"
            && !offset.is_empty()
        {
            let sign = if offset.starts_with('-') { -1.0 } else { 1.0 };
            let digits = offset.trim_start_matches(['+', '-']);
            let (oh, om) = digits.split_once(':').unwrap_or((digits, "0"));
            let oh: f64 = oh.parse().unwrap_or(0.0);
            let om: f64 = om.parse().unwrap_or(0.0);
            ms -= sign * (oh * 3600.0 + om * 60.0) * 1000.0;
        }
    }
    Some(ms)
}

fn split_time_offset(time: &str) -> (&str, Option<&str>) {
    if let Some(pos) = time.find('Z').or_else(|| time.find('z')) {
        return (&time[..pos], Some(&time[pos..pos + 1]));
    }
    // Offset sign after the time's seconds part.
    let search_from = time.find(':').map(|i| i + 1).unwrap_or(0);
    if let Some(rel) = time[search_from..].find(['+', '-']) {
        let pos = search_from + rel;
        return (&time[..pos], Some(&time[pos..]));
    }
    (time, None)
}

pub fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    // Howard Hinnant's days_from_civil (epoch 1970-01-01).
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn compare_project_age(
    left: &Map<String, Value>,
    right: &Map<String, Value>,
) -> std::cmp::Ordering {
    let age = |project: &Map<String, Value>| -> f64 {
        project
            .get("createdAt")
            .and_then(Value::as_str)
            .and_then(parse_date_ms)
            .unwrap_or(f64::INFINITY)
    };
    let left_age = age(left);
    let right_age = age(right);
    if left_age < right_age {
        std::cmp::Ordering::Less
    } else if left_age > right_age {
        std::cmp::Ordering::Greater
    } else {
        let left_id = left.get("id").and_then(Value::as_str).unwrap_or("");
        let right_id = right.get("id").and_then(Value::as_str).unwrap_or("");
        left_id.cmp(right_id)
    }
}

fn has_setting(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(Value::Object(map)) => map.values().any(|v| has_setting(Some(v))),
        Some(Value::Array(items)) => items.iter().any(|v| has_setting(Some(v))),
        Some(_) => true,
    }
}

fn merge_project_settings(
    canonical: &Map<String, Value>,
    duplicate: &Map<String, Value>,
) -> Map<String, Value> {
    let mut merged = canonical.clone();
    for key in [
        "icon",
        "lastDraftConfig",
        "worktreeLocation",
        "worktreeBaseBranch",
        "pinnedBranches",
        "ghAccount",
        "workspaceId",
    ] {
        if !has_setting(merged.get(key))
            && has_setting(duplicate.get(key))
            && let Some(value) = duplicate.get(key)
        {
            merged.insert(key.to_string(), value.clone());
        }
    }
    if merged.contains_key("scripts") || duplicate.contains_key("scripts") {
        let canonical_scripts = merged.get("scripts").and_then(Value::as_object).cloned();
        let duplicate_scripts = duplicate.get("scripts").and_then(Value::as_object).cloned();
        merged.insert(
            "scripts".to_string(),
            Value::Object(merge_scripts(
                canonical_scripts.as_ref(),
                duplicate_scripts.as_ref(),
            )),
        );
    }
    if merged.contains_key("mcpServers") || duplicate.contains_key("mcpServers") {
        let canonical_servers = merged
            .get("mcpServers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let duplicate_servers = duplicate
            .get("mcpServers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let servers = merge_entries(&canonical_servers, &duplicate_servers, |entry| {
            entry
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase()
        });
        let duplicate_id = duplicate
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let mut seen_ids: HashSet<String> = HashSet::new();
        let remapped: Vec<Value> = servers
            .into_iter()
            .map(|mut server| {
                let old_id = server
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let mut id = old_id.clone();
                let mut suffix = 0;
                while seen_ids.contains(&id) {
                    id = format!("{duplicate_id}:{old_id}:{suffix}");
                    suffix += 1;
                }
                seen_ids.insert(id.clone());
                if id != old_id
                    && let Some(obj) = server.as_object_mut()
                {
                    obj.insert("id".to_string(), Value::String(id));
                }
                server
            })
            .collect();
        merged.insert("mcpServers".to_string(), Value::Array(remapped));
    }
    if merged.contains_key("pluginOverrides") || duplicate.contains_key("pluginOverrides") {
        let mut combined = duplicate
            .get("pluginOverrides")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if let Some(canonical_overrides) = merged.get("pluginOverrides").and_then(Value::as_object)
        {
            for (key, value) in canonical_overrides {
                combined.insert(key.clone(), value.clone());
            }
        }
        merged.insert("pluginOverrides".to_string(), Value::Object(combined));
    }
    if merged.contains_key("searchSettings") || duplicate.contains_key("searchSettings") {
        let primary = merged
            .get("searchSettings")
            .and_then(Value::as_object)
            .cloned();
        let fallback = duplicate
            .get("searchSettings")
            .and_then(Value::as_object)
            .cloned();
        let use_ignore_files = primary
            .as_ref()
            .and_then(|p| p.get("useIgnoreFiles"))
            .cloned()
            .or_else(|| {
                fallback
                    .as_ref()
                    .and_then(|f| f.get("useIgnoreFiles"))
                    .cloned()
            });
        let mut result = Map::new();
        if let Some(value) = use_ignore_files
            && !value.is_null()
        {
            result.insert("useIgnoreFiles".to_string(), value);
        }
        let primary_exclude = primary
            .as_ref()
            .and_then(|p| p.get("exclude"))
            .and_then(Value::as_object);
        let fallback_exclude = fallback
            .as_ref()
            .and_then(|f| f.get("exclude"))
            .and_then(Value::as_object);
        if primary_exclude.is_some() || fallback_exclude.is_some() {
            let mut exclude = fallback_exclude.cloned().unwrap_or_default();
            if let Some(primary_exclude) = primary_exclude {
                for (key, value) in primary_exclude {
                    exclude.insert(key.clone(), value.clone());
                }
            }
            result.insert("exclude".to_string(), Value::Object(exclude));
        }
        merged.insert("searchSettings".to_string(), Value::Object(result));
    }
    merged
}

fn merge_scripts(
    canonical: Option<&Map<String, Value>>,
    duplicate: Option<&Map<String, Value>>,
) -> Map<String, Value> {
    let mut merged = duplicate.cloned().unwrap_or_default();
    if let Some(canonical) = canonical {
        for (key, value) in canonical {
            merged.insert(key.clone(), value.clone());
        }
    }
    let canonical_actions = canonical
        .and_then(|c| c.get("actions"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let duplicate_actions = duplicate
        .and_then(|d| d.get("actions"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let actions = merge_entries(&canonical_actions, &duplicate_actions, |entry| {
        entry
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    });
    merged.insert("actions".to_string(), Value::Array(actions));
    for key in ["setupScript", "cleanupScript"] {
        let canonical_value = canonical.and_then(|c| c.get(key));
        let duplicate_value = duplicate.and_then(|d| d.get(key));
        if !has_setting(canonical_value)
            && has_setting(duplicate_value)
            && let Some(value) = duplicate_value
        {
            merged.insert(key.to_string(), value.clone());
        }
    }
    if canonical.is_some_and(|c| c.contains_key("worktreeCopyPatterns"))
        || duplicate.is_some_and(|d| d.contains_key("worktreeCopyPatterns"))
    {
        let mut seen: HashSet<String> = HashSet::new();
        let mut patterns: Vec<Value> = Vec::new();
        for source in [canonical, duplicate] {
            if let Some(list) = source
                .and_then(|s| s.get("worktreeCopyPatterns"))
                .and_then(Value::as_array)
            {
                for item in list {
                    let key = json_string(item);
                    if seen.insert(key) {
                        patterns.push(item.clone());
                    }
                }
            }
        }
        merged.insert("worktreeCopyPatterns".to_string(), Value::Array(patterns));
    }
    merged
}

fn merge_entries(
    canonical: &[Value],
    duplicate: &[Value],
    key_fn: impl Fn(&Value) -> String,
) -> Vec<Value> {
    let mut keys: Vec<String> = Vec::new();
    let mut by_key: HashMap<String, Value> = HashMap::new();
    for entry in canonical {
        let key = key_fn(entry);
        if !by_key.contains_key(&key) {
            keys.push(key.clone());
        }
        by_key.insert(key, entry.clone());
    }
    for entry in duplicate {
        let key = key_fn(entry);
        by_key.entry(key.clone()).or_insert_with(|| {
            keys.push(key.clone());
            entry.clone()
        });
    }
    keys.into_iter()
        .filter_map(|key| by_key.remove(&key))
        .collect()
}

/// `rowToProject` equivalent over a `SELECT *` row map (column -> Value).
pub(crate) fn row_to_project_value(row: &Map<String, Value>) -> Map<String, Value> {
    let get_str = |name: &str| -> Option<String> {
        row.get(name).and_then(Value::as_str).map(str::to_string)
    };
    let get_parsed =
        |name: &str| -> Option<Value> { get_str(name).and_then(|raw| parse_json(&raw)) };
    let mut project = Map::new();
    project.insert(
        "id".to_string(),
        Value::String(get_str("id").unwrap_or_default()),
    );
    project.insert(
        "name".to_string(),
        Value::String(get_str("name").unwrap_or_default()),
    );
    if let Some(icon) = get_str("icon")
        && !icon.is_empty()
    {
        project.insert("icon".to_string(), Value::String(icon));
    }
    let location_kind = get_str("location_kind").unwrap_or_default();
    let mut location = Map::new();
    location.insert("kind".to_string(), Value::String(location_kind.clone()));
    if location_kind == "wsl" {
        location.insert(
            "distro".to_string(),
            Value::String(get_str("location_distro").unwrap_or_default()),
        );
        location.insert(
            "linuxPath".to_string(),
            Value::String(get_str("location_linux_path").unwrap_or_default()),
        );
        location.insert(
            "uncPath".to_string(),
            Value::String(get_str("location_unc_path").unwrap_or_default()),
        );
    } else {
        location.insert(
            "path".to_string(),
            Value::String(get_str("location_path").unwrap_or_default()),
        );
    }
    project.insert("location".to_string(), Value::Object(location));
    if row.get("last_draft_config").is_some_and(|v| !v.is_null())
        && let Some(parsed) = get_parsed("last_draft_config")
    {
        project.insert("lastDraftConfig".to_string(), parsed);
    }
    if let Some(scripts) = get_parsed("scripts") {
        project.insert("scripts".to_string(), scripts);
    }
    if let Some(search) = get_parsed("search_settings") {
        project.insert("searchSettings".to_string(), search);
    }
    if let Some(wt) = get_parsed("worktree_location") {
        project.insert("worktreeLocation".to_string(), wt);
    }
    if let Some(mcp) = get_parsed("mcp_servers") {
        project.insert("mcpServers".to_string(), mcp);
    }
    if let Some(account) = get_str("gh_account")
        && !account.is_empty()
    {
        project.insert("ghAccount".to_string(), Value::String(account));
    }
    if let Some(branch) = get_str("worktree_base_branch")
        && !branch.is_empty()
    {
        project.insert("worktreeBaseBranch".to_string(), Value::String(branch));
    }
    if let Some(pinned_raw) = get_str("pinned_branches")
        && let Some(pinned) = parse_json(&pinned_raw)
    {
        project.insert("pinnedBranches".to_string(), pinned);
    }
    if let Some(overrides_raw) = get_str("plugin_overrides")
        && let Some(Value::Object(overrides)) = parse_json(&overrides_raw)
        && !overrides.is_empty()
    {
        project.insert("pluginOverrides".to_string(), Value::Object(overrides));
    }
    if let Some(workspace) = get_str("workspace_id")
        && !workspace.is_empty()
    {
        project.insert("workspaceId".to_string(), Value::String(workspace));
    }
    let disabled = row.get("disabled").and_then(Value::as_i64).unwrap_or(0);
    if disabled != 0 {
        project.insert("disabled".to_string(), Value::Bool(true));
    }
    project.insert(
        "createdAt".to_string(),
        Value::String(get_str("created_at").unwrap_or_default()),
    );
    project
}

pub fn sqlite_value_to_json(value: &rusqlite::types::Value) -> Value {
    match value {
        rusqlite::types::Value::Null => Value::Null,
        rusqlite::types::Value::Integer(n) => Value::from(*n),
        rusqlite::types::Value::Real(f) => {
            serde_json::Number::from_f64(*f).map_or(Value::Null, Value::Number)
        }
        rusqlite::types::Value::Text(s) => Value::String(s.clone()),
        rusqlite::types::Value::Blob(bytes) => {
            Value::String(bytes.iter().map(|b| format!("{b:02x}")).collect())
        }
    }
}

pub(crate) fn select_star_rows(
    conn: &Connection,
    sql: &str,
) -> Result<Vec<Map<String, Value>>, String> {
    select_star_rows_params(conn, sql, &[])
}

fn select_star_rows_params(
    conn: &Connection,
    sql: &str,
    bind: &[String],
) -> Result<Vec<Map<String, Value>>, String> {
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let column_names: Vec<String> = stmt.column_names().map(str::to_string).collect();
    let mut rows = Vec::new();
    let row_iter = stmt
        .query(rusqlite::params_from_iter(bind.iter()))
        .map_err(|e| e.to_string())?;
    let names = column_names.clone();
    for row in row_iter.mapped(move |row| {
        let mut map = Map::new();
        for (index, name) in names.iter().enumerate() {
            let raw: rusqlite::types::Value = match row.get(index) {
                Ok(v) => v,
                Err(_) => rusqlite::types::Value::Null,
            };
            map.insert(name.clone(), sqlite_value_to_json(&raw));
        }
        Ok(map)
    }) {
        match row {
            Ok(map) => rows.push(map),
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(rows)
}

fn repair_duplicate_projects(conn: &Connection) -> Result<(), String> {
    let case_insensitive_posix = std::env::consts::OS == "macos";
    let rows = select_star_rows(
        conn,
        "SELECT * FROM projects ORDER BY sort_order ASC, rowid ASC",
    )?;
    let projects: Vec<Map<String, Value>> = rows.iter().map(row_to_project_value).collect();
    let (unique, duplicate_ids) = dedupe_projects(&projects, case_insensitive_posix);
    if duplicate_ids.is_empty() {
        return Ok(());
    }
    // The upsert below writes every current column. A database from before
    // schema 50 gets some of them only from later migrations, which accept
    // columns that already exist.
    for (table, column, definition) in super::SAFE_COLUMN_REPAIRS {
        if *table == "projects" {
            add_column_if_missing(conn, table, column, definition)?;
        }
    }
    for (index, project) in unique.iter().enumerate() {
        crate::writer::run_project_upsert(conn, &Value::Object(project.clone()), index as i64)
            .map_err(|error| error.message)?;
    }
    rehome_project_references(conn, &duplicate_ids)?;
    for (duplicate_id, _canonical) in &duplicate_ids {
        conn.execute("DELETE FROM projects WHERE id = ?", [duplicate_id])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

type ProjectGroups = (Vec<Map<String, Value>>, Vec<(String, String)>);

pub(crate) fn dedupe_projects(
    projects: &[Map<String, Value>],
    case_insensitive_posix: bool,
) -> ProjectGroups {
    // Group by identity in first-appearance order.
    let mut group_order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Vec<Map<String, Value>>> = HashMap::new();
    for project in projects {
        let identity = project_identity_key(project, case_insensitive_posix);
        if !groups.contains_key(&identity) {
            group_order.push(identity.clone());
        }
        groups.entry(identity).or_default().push(project.clone());
    }
    let mut unique: Vec<Map<String, Value>> = Vec::new();
    let mut duplicate_ids: Vec<(String, String)> = Vec::new();
    for identity in &group_order {
        let Some(group) = groups.get(identity) else {
            continue;
        };
        let mut sorted = group.clone();
        sorted.sort_by(compare_project_age);
        let mut iter = sorted.into_iter();
        let Some(mut canonical) = iter.next() else {
            continue;
        };
        for duplicate in iter {
            canonical = merge_project_settings(&canonical, &duplicate);
            let canonical_id = canonical
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let duplicate_id = duplicate
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if duplicate_id != canonical_id {
                duplicate_ids.push((duplicate_id, canonical_id.clone()));
            }
        }
        unique.push(canonical);
    }
    (unique, duplicate_ids)
}

pub(crate) fn rehome_project_references(
    conn: &Connection,
    duplicate_ids: &[(String, String)],
) -> Result<(), String> {
    let dup_map: HashMap<String, String> = duplicate_ids.iter().cloned().collect();
    let guarded_notes = column_names(conn, "project_notes").contains("revision");
    let notes_select = format!(
        "SELECT doc, todos, updated_at{} FROM project_notes WHERE project_id = ?",
        if guarded_notes { ", revision" } else { "" }
    );
    for (duplicate_id, canonical_id) in duplicate_ids {
        let thread_ids: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT id FROM threads WHERE project_id = ?")
                .map_err(|e| e.to_string())?;
            let mapped = stmt
                .query_map([duplicate_id], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            let mut collected = Vec::new();
            for row in mapped {
                collected.push(row.map_err(|e| e.to_string())?);
            }
            collected
        };
        let _ = thread_ids;
        conn.execute(
            "UPDATE threads SET project_id = ? WHERE project_id = ?",
            params![canonical_id, duplicate_id],
        )
        .map_err(|e| e.to_string())?;
        if column_names(conn, "scheduled_tasks").contains("project_id") {
            conn.execute(
                "UPDATE scheduled_tasks SET project_id = ? WHERE project_id = ?",
                params![canonical_id, duplicate_id],
            )
            .map_err(|e| e.to_string())?;
        }
        rehome_project_watches(conn, duplicate_id, canonical_id)?;
        let duplicate_notes: Option<(Option<String>, String, String, Option<String>)> = {
            let mut stmt = conn.prepare(&notes_select).map_err(|e| e.to_string())?;
            stmt.query_row([duplicate_id], |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    if guarded_notes {
                        row.get::<_, Option<String>>(3)?
                    } else {
                        None
                    },
                ))
            })
            .ok()
        };
        if let Some((doc, todos, updated_at, revision)) = duplicate_notes {
            let canonical_notes: Option<(Option<String>, String, String, Option<String>)> = {
                let mut stmt = conn.prepare(&notes_select).map_err(|e| e.to_string())?;
                stmt.query_row([canonical_id], |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        if guarded_notes {
                            row.get::<_, Option<String>>(3)?
                        } else {
                            None
                        },
                    ))
                })
                .ok()
            };
            let (merged_doc, merged_todos, merged_updated, merged_revision) =
                if let Some((c_doc, c_todos, c_updated, c_revision)) = canonical_notes {
                    let merged = merge_notes(
                        &(c_doc, c_todos, c_updated),
                        &(doc.clone(), todos.clone(), updated_at.clone()),
                        duplicate_id,
                    );
                    (
                        merged.0,
                        merged.1,
                        merged.2,
                        if guarded_notes {
                            c_revision.clone().or(revision.clone())
                        } else {
                            None
                        },
                    )
                } else {
                    (
                        doc.clone(),
                        todos.clone(),
                        updated_at.clone(),
                        revision.clone(),
                    )
                };
            if guarded_notes {
                conn.execute(
                    "INSERT INTO project_notes (project_id, doc, todos, updated_at, revision)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT(project_id) DO UPDATE SET doc = excluded.doc, todos = excluded.todos,
                       updated_at = excluded.updated_at, revision = excluded.revision",
                    params![canonical_id, merged_doc, merged_todos, merged_updated, merged_revision],
                )
                .map_err(|e| e.to_string())?;
            } else {
                conn.execute(
                    "INSERT INTO project_notes (project_id, doc, todos, updated_at)
                     VALUES (?, ?, ?, ?)
                     ON CONFLICT(project_id) DO UPDATE SET doc = excluded.doc, todos = excluded.todos,
                       updated_at = excluded.updated_at",
                    params![canonical_id, merged_doc, merged_todos, merged_updated],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        conn.execute(
            "DELETE FROM project_notes WHERE project_id = ?",
            [duplicate_id],
        )
        .map_err(|e| e.to_string())?;
        // The canonical project's own choice wins; what is left of the
        // duplicate's goes with its row. Absent before schema 86.
        for table in [
            "project_repositories",
            "project_repository_selections",
            "worktree_repositories",
        ] {
            if conn.table_exists(None, table).map_err(|e| e.to_string())? {
                conn.execute(
                    &format!("UPDATE OR IGNORE {table} SET project_id = ? WHERE project_id = ?"),
                    params![canonical_id, duplicate_id],
                )
                .map_err(|e| e.to_string())?;
            }
        }
    }
    repair_state(conn, "view", &dup_map, RemapKind::View)?;
    repair_state(conn, "groupLayouts", &dup_map, RemapKind::GroupLayouts)?;
    repair_state(
        conn,
        "poracode-experiments-v1",
        &dup_map,
        RemapKind::Experiments,
    )?;
    Ok(())
}

type NotesTriple = (Option<String>, String, String);

fn merge_notes(
    canonical: &NotesTriple,
    duplicate: &NotesTriple,
    duplicate_id: &str,
) -> NotesTriple {
    let parse_todos = |raw: &str| -> Vec<Value> {
        match parse_json(raw) {
            Some(Value::Array(items)) => items,
            _ => vec![],
        }
    };
    let mut todos = parse_todos(&canonical.1);
    let mut by_id: HashMap<String, String> = HashMap::new();
    for todo in &todos {
        if let Some(id) = todo.get("id").and_then(Value::as_str) {
            by_id.insert(id.to_string(), json_string(todo));
        }
    }
    let mut seen_ids: HashSet<String> = by_id.keys().cloned().collect();
    for mut todo in parse_todos(&duplicate.1) {
        let todo_id = todo
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if let Some(prior_json) = by_id.get(&todo_id) {
            if *prior_json == json_string(&todo) {
                continue;
            }
            if let Some(obj) = todo.as_object_mut() {
                obj.insert(
                    "id".to_string(),
                    Value::String(format!("{duplicate_id}:{todo_id}")),
                );
            }
        }
        let _ = seen_ids.insert(todo_id);
        todos.push(todo);
    }
    (
        merge_note_documents(canonical.0.as_deref(), duplicate.0.as_deref()),
        json_string(&Value::Array(todos)),
        if canonical.2 > duplicate.2 {
            canonical.2.clone()
        } else {
            duplicate.2.clone()
        },
    )
}

fn merge_note_documents(canonical: Option<&str>, duplicate: Option<&str>) -> Option<String> {
    let canonical = canonical?;
    let Some(duplicate) = duplicate else {
        return Some(canonical.to_string());
    };
    if duplicate == canonical {
        return Some(canonical.to_string());
    }
    let content = |raw: &str| -> Vec<Value> {
        if let Some(parsed) = parse_json(raw)
            && let Some(obj) = parsed.as_object()
            && let Some(items) = obj.get("content").and_then(Value::as_array)
        {
            return items.clone();
        }
        vec![serde_json::json!({
            "type": "paragraph",
            "content": [{"type": "text", "text": raw}]
        })]
    };
    let mut combined = content(canonical);
    combined.extend(content(duplicate));
    Some(json_string(
        &serde_json::json!({"type": "doc", "content": combined}),
    ))
}

fn rehome_project_watches(
    conn: &Connection,
    duplicate_id: &str,
    canonical_id: &str,
) -> Result<(), String> {
    if !conn
        .prepare("SELECT * FROM pr_watches WHERE project_id = ?")
        .is_ok()
    {
        return Ok(());
    }
    let duplicates = select_star_rows_params(
        conn,
        "SELECT * FROM pr_watches WHERE project_id = ?",
        &[duplicate_id.to_string()],
    )?;
    for duplicate in duplicates {
        let pr_number = duplicate
            .get("pr_number")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let canonical_rows = select_star_rows_params(
            conn,
            "SELECT * FROM pr_watches WHERE project_id = ? AND pr_number = ?",
            &[canonical_id.to_string(), pr_number.to_string()],
        )?;
        let Some(canonical) = canonical_rows.into_iter().next() else {
            conn.execute(
                "UPDATE pr_watches SET project_id = ? WHERE project_id = ? AND pr_number = ?",
                params![canonical_id, duplicate_id, pr_number],
            )
            .map_err(|e| e.to_string())?;
            continue;
        };
        let duplicate_active = duplicate
            .get("active_thread_id")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty());
        let canonical_active = canonical
            .get("active_thread_id")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty());
        let duplicate_enabled = duplicate
            .get("watch_enabled")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            != 0
            || duplicate
                .get("auto_merge")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                != 0;
        let canonical_enabled = canonical
            .get("watch_enabled")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            != 0
            || canonical
                .get("auto_merge")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                != 0;
        let prefer_duplicate =
            !canonical_active && (duplicate_active || (!canonical_enabled && duplicate_enabled));
        // The losing row is deleted below: never discard a selection a newer
        // app wrote.
        let loser = if prefer_duplicate {
            &canonical
        } else {
            &duplicate
        };
        if let Some(raw) = loser.get("config").and_then(Value::as_str) {
            let config: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
            if config
                .get("selectionBinding")
                .is_some_and(|binding| !crate::reader::is_recognized_selection_binding(binding))
            {
                return Err(crate::reader::UNSUPPORTED_SELECTION.to_owned());
            }
        }
        if prefer_duplicate {
            conn.execute(
                "DELETE FROM pr_watches WHERE project_id = ? AND pr_number = ?",
                params![canonical_id, pr_number],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE pr_watches SET project_id = ? WHERE project_id = ? AND pr_number = ?",
                params![canonical_id, duplicate_id, pr_number],
            )
            .map_err(|e| e.to_string())?;
        } else {
            conn.execute(
                "DELETE FROM pr_watches WHERE project_id = ? AND pr_number = ?",
                params![duplicate_id, pr_number],
            )
            .map_err(|e| e.to_string())?;
        }
        let canonical_blocked = canonical.get("blocked_reason").and_then(Value::as_str)
            == Some("duplicate-project-watches");
        let duplicate_blocked = duplicate.get("blocked_reason").and_then(Value::as_str)
            == Some("duplicate-project-watches");
        let both_active = canonical_active && duplicate_active;
        if canonical_blocked || duplicate_blocked || both_active {
            conn.execute(
                "UPDATE pr_watches SET watch_enabled = 0, auto_merge = 0, last_error = NULL, blocked_reason = 'duplicate-project-watches' WHERE project_id = ? AND pr_number = ?",
                params![canonical_id, pr_number],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

enum RemapKind {
    View,
    GroupLayouts,
    Experiments,
}

fn repair_state(
    conn: &Connection,
    key: &str,
    dup_map: &HashMap<String, String>,
    kind: RemapKind,
) -> Result<(), String> {
    let row_value: Option<String> = conn
        .query_row("SELECT value FROM app_state WHERE key = ?", [key], |row| {
            row.get::<_, String>(0)
        })
        .ok();
    let Some(raw) = row_value else { return Ok(()) };
    let Some(mut parsed) = parse_json(&raw) else {
        return Ok(());
    };
    match kind {
        RemapKind::View => parsed = remap_project_view(&parsed, dup_map),
        RemapKind::GroupLayouts => parsed = remap_project_group_layouts(&parsed, dup_map),
        RemapKind::Experiments => {
            if let Some(experiments) = parsed
                .get_mut("state")
                .and_then(Value::as_object_mut)
                .and_then(|state| state.get_mut("experiments"))
                .and_then(Value::as_object_mut)
            {
                for experiment in experiments.values_mut() {
                    let project_id = experiment
                        .get("projectId")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    if let Some(project_id) = project_id
                        && let Some(canonical) = dup_map.get(&project_id)
                        && let Some(obj) = experiment.as_object_mut()
                    {
                        obj.insert("projectId".to_string(), Value::String(canonical.clone()));
                    }
                }
            }
        }
    }
    let next = json_string(&parsed);
    if next != raw {
        conn.execute(
            "UPDATE app_state SET value = ? WHERE key = ?",
            params![next, key],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn remap_pane_id(pane_id: &str, dup_map: &HashMap<String, String>) -> String {
    if !pane_id.starts_with("draft:") {
        return pane_id.to_string();
    }
    let rest = &pane_id["draft:".len()..];
    let project_id = match rest.find('#') {
        Some(index) => &rest[..index],
        None => rest,
    };
    match dup_map.get(project_id) {
        Some(canonical) => pane_id.replacen(
            &format!("draft:{project_id}"),
            &format!("draft:{canonical}"),
            1,
        ),
        None => pane_id.to_string(),
    }
}

fn remap_pane_layout(layout: &Value, dup_map: &HashMap<String, String>) -> Value {
    let Some(obj) = layout.as_object() else {
        return layout.clone();
    };
    if obj.get("kind").and_then(Value::as_str) == Some("leaf") {
        let mut next = obj.clone();
        if let Some(pane_id) = obj.get("paneId").and_then(Value::as_str) {
            let remapped = remap_pane_id(pane_id, dup_map);
            if remapped != pane_id {
                next.insert("paneId".to_string(), Value::String(remapped));
            }
        }
        return Value::Object(next);
    }
    let mut next = obj.clone();
    if let Some(children) = obj.get("children").and_then(Value::as_array) {
        let remapped_children: Vec<Value> = children
            .iter()
            .map(|child| remap_pane_layout(child, dup_map))
            .collect();
        next.insert("children".to_string(), Value::Array(remapped_children));
    }
    Value::Object(next)
}

fn remap_project_panes(state: &Value, dup_map: &HashMap<String, String>) -> Value {
    let Some(obj) = state.as_object() else {
        return state.clone();
    };
    let panes = obj
        .get("panes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let remapped_panes: Vec<Value> = panes
        .iter()
        .map(|pane| {
            pane.as_str()
                .map(|pane_id| Value::String(remap_pane_id(pane_id, dup_map)))
                .unwrap_or_else(|| pane.clone())
        })
        .collect();
    let pane_layout = obj.get("paneLayout").cloned();
    let remapped_layout = pane_layout
        .as_ref()
        .map(|layout| remap_pane_layout(layout, dup_map));
    let panes_equal = remapped_panes == panes;
    let layout_equal = remapped_layout == pane_layout;
    if panes_equal && layout_equal {
        return state.clone();
    }
    let mut next = obj.clone();
    next.insert("panes".to_string(), Value::Array(remapped_panes));
    if let Some(layout) = remapped_layout {
        next.insert("paneLayout".to_string(), layout);
    }
    Value::Object(next)
}

pub(crate) fn remap_project_view(view: &Value, dup_map: &HashMap<String, String>) -> Value {
    let Some(obj) = view.as_object() else {
        return view.clone();
    };
    let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind == "draft" || kind == "experiment" {
        let mut next = obj.clone();
        if let Some(project_id) = obj.get("projectId").and_then(Value::as_str)
            && let Some(canonical) = dup_map.get(project_id)
        {
            next.insert("projectId".to_string(), Value::String(canonical.clone()));
        }
        return Value::Object(next);
    }
    if kind != "thread" {
        return view.clone();
    }
    remap_project_panes(view, dup_map)
}

fn remap_project_group_layouts(layouts: &Value, dup_map: &HashMap<String, String>) -> Value {
    let Some(obj) = layouts.as_object() else {
        return layouts.clone();
    };
    let mut changed = false;
    let mut next = Map::new();
    for (group_id, layout) in obj {
        let remapped = remap_project_panes(layout, dup_map);
        if remapped != *layout {
            changed = true;
        }
        next.insert(group_id.clone(), remapped);
    }
    if changed {
        Value::Object(next)
    } else {
        layouts.clone()
    }
}

// ── v72 inline image backfill ────────────────────────────────────────

#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum ImageKind {
    DataUrl,
    RawSvg,
    Base64,
}

#[derive(Clone)]
pub(crate) struct ImageClassification {
    pub(crate) kind: ImageKind,
    pub(crate) mime: String,
}

const BASE64_SIGNATURES: &[(&str, &str)] = &[
    ("iVBORw0KGgo", "image/png"),
    ("/9j/", "image/jpeg"),
    ("R0lGOD", "image/gif"),
    ("UklGR", "image/webp"),
    ("PHN2Zw", "image/svg+xml"),
    ("PD94bWwg", "image/svg+xml"),
];

/// Byte-prefix comparison that never panics on a non-ASCII boundary: a
/// candidate whose first `prefix.len()` bytes cross a multi-byte character
/// simply cannot match an ASCII prefix.
fn ascii_prefix_ignore_case(value: &str, prefix: &str) -> bool {
    value
        .as_bytes()
        .get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix.as_bytes()))
}

fn sniff_text_image_mime(head: &str) -> Option<String> {
    let trimmed = head.trim_start();
    if ascii_prefix_ignore_case(trimmed, "<svg")
        && trimmed
            .get(4..)
            .and_then(|rest| rest.chars().next())
            .is_some_and(|c| c.is_whitespace() || c == '>')
    {
        return Some("image/svg+xml".to_string());
    }
    if ascii_prefix_ignore_case(trimmed, "<?xml") {
        return Some("image/svg+xml".to_string());
    }
    None
}

fn parse_data_url_mime(value: &str) -> String {
    // /^\s*data:([^;,]+)[;,]/i
    let trimmed = value.trim_start();
    if ascii_prefix_ignore_case(trimmed, "data:")
        && let Some(rest) = trimmed.get(5..)
    {
        let end = rest.find([';', ',']).unwrap_or(rest.len());
        if end > 0 && end < rest.len() {
            let mime = rest[..end].to_lowercase();
            if mime.starts_with("image/") {
                return mime;
            }
        }
    }
    "image/png".to_string()
}

pub(crate) fn classify_inline_image(value: &str) -> Option<ImageClassification> {
    // Match the JavaScript 16-unit prefix without allocating a UTF-16 copy.
    // A split surrogate cannot match an ASCII signature or whitespace.
    let mut units = 0;
    let mut end = 0;
    for ch in value.chars() {
        units += ch.len_utf16();
        if units > 16 {
            break;
        }
        end += ch.len_utf8();
    }
    let trimmed_head = value[..end].trim_start();
    if ascii_prefix_ignore_case(trimmed_head, "data:image/") {
        let comma = value.find(',')?;
        if !value[comma + 1..].chars().any(|c| !c.is_whitespace()) {
            return None;
        }
        return Some(ImageClassification {
            kind: ImageKind::DataUrl,
            mime: parse_data_url_mime(value),
        });
    }
    if let Some(mime) = sniff_text_image_mime(trimmed_head) {
        return Some(ImageClassification {
            kind: ImageKind::RawSvg,
            mime,
        });
    }
    for (prefix, mime) in BASE64_SIGNATURES {
        if value.starts_with(prefix) {
            return Some(ImageClassification {
                kind: ImageKind::Base64,
                mime: (*mime).to_string(),
            });
        }
    }
    None
}

pub(crate) struct ExtractedImage {
    pub(crate) hash: String,
    pub(crate) encoding: &'static str,
    pub(crate) header: String,
    pub(crate) mime: String,
    pub(crate) raw_bytes: Vec<u8>,
    pub(crate) inline_utf8_bytes: i64,
    pub(crate) width: Option<i64>,
    pub(crate) height: Option<i64>,
}

fn decode_base64_lenient(text: &str) -> Option<Vec<u8>> {
    base64::engine::general_purpose::STANDARD.decode(text).ok()
}

pub(crate) fn reconstruct_inline_image(encoding: &str, header: &str, raw: &[u8]) -> String {
    match encoding {
        "data_url" => format!(
            "{header}{}",
            base64::engine::general_purpose::STANDARD.encode(raw)
        ),
        "raw_base64" => base64::engine::general_purpose::STANDARD.encode(raw),
        _ => String::from_utf8_lossy(raw).to_string(),
    }
}

pub(crate) fn extract_canonical_inline_image(
    value: &str,
    classification: &ImageClassification,
) -> Option<ExtractedImage> {
    let inline_utf8_bytes = value.len() as i64;
    if (inline_utf8_bytes as usize) < INLINE_IMAGE_REF_MIN_BYTES {
        return None;
    }
    let (encoding, header, raw_bytes) = match classification.kind {
        ImageKind::DataUrl => {
            let comma = value.find(',')?;
            let header = value[..comma + 1].to_string();
            if !header.to_lowercase().ends_with(";base64,") {
                return None;
            }
            let raw = decode_base64_lenient(&value[comma + 1..])?;
            ("data_url", header, raw)
        }
        ImageKind::Base64 => {
            let raw = decode_base64_lenient(value)?;
            ("raw_base64", String::new(), raw)
        }
        ImageKind::RawSvg => ("raw_svg", String::new(), value.as_bytes().to_vec()),
    };
    if raw_bytes.is_empty() {
        return None;
    }
    if reconstruct_inline_image(encoding, &header, &raw_bytes) != value {
        return None;
    }
    let dimensions = read_image_dimensions(value, classification);
    let hash = sha256_hex(value.as_bytes());
    Some(ExtractedImage {
        hash,
        encoding,
        header,
        mime: classification.mime.clone(),
        raw_bytes,
        inline_utf8_bytes,
        width: dimensions.map(|d| d.0),
        height: dimensions.map(|d| d.1),
    })
}

#[derive(Clone, Copy)]
enum PathSeg<'a> {
    Key(&'a str),
    Index(usize),
}

type ImageLocation = (Vec<Value>, String, ImageClassification);

pub(crate) fn collect_deep_locations(value: &Value) -> Vec<ImageLocation> {
    // Match the persisted path depth limit. Only materialize a JSON path on a hit.
    let mut path = [PathSeg::Index(0); 12];
    let mut out = Vec::new();
    visit_images(value, &mut path, 0, &mut out);
    out
}

fn visit_images<'a>(
    value: &'a Value,
    path: &mut [PathSeg<'a>],
    depth: usize,
    out: &mut Vec<ImageLocation>,
) {
    match value {
        Value::String(s) if s.len() >= INLINE_IMAGE_REF_MIN_BYTES => {
            if let Some(classification) = classify_inline_image(s) {
                let owned = path[..depth]
                    .iter()
                    .map(|seg| match seg {
                        PathSeg::Key(key) => Value::from(*key),
                        PathSeg::Index(index) => Value::from(*index),
                    })
                    .collect();
                out.push((owned, s.clone(), classification));
            }
        }
        Value::Array(items) if depth < path.len() => {
            for (index, item) in items.iter().enumerate() {
                path[depth] = PathSeg::Index(index);
                visit_images(item, path, depth + 1, out);
            }
        }
        Value::Object(map) if depth < path.len() => {
            for (key, item) in map {
                path[depth] = PathSeg::Key(key);
                visit_images(item, path, depth + 1, out);
            }
        }
        _ => {}
    }
}

pub(crate) fn set_at_path(root: &mut Value, path: &[Value], new_value: Value) {
    if path.is_empty() {
        *root = new_value;
        return;
    }
    let mut current = root;
    for (index, part) in path.iter().enumerate() {
        let is_last = index + 1 == path.len();
        match part {
            Value::Number(n) => {
                let Some(i) = n.as_u64() else { return };
                let Some(arr) = current.as_array_mut() else {
                    return;
                };
                if (i as usize) >= arr.len() {
                    return;
                }
                if is_last {
                    arr[i as usize] = new_value;
                    return;
                }
                current = &mut arr[i as usize];
            }
            Value::String(key) => {
                let Some(obj) = current.as_object_mut() else {
                    return;
                };
                if is_last {
                    obj.insert(key.clone(), new_value);
                    return;
                }
                let Some(next) = obj.get_mut(key) else { return };
                current = next;
            }
            _ => return,
        }
    }
}

pub(crate) fn read_at_path<'a>(root: &'a Value, path: &[Value]) -> Option<&'a Value> {
    let mut current = root;
    for part in path {
        match part {
            Value::Number(n) => {
                current = current.as_array()?.get(n.as_u64()? as usize)?;
            }
            Value::String(key) => {
                current = current.as_object()?.get(key)?;
            }
            _ => return None,
        }
    }
    Some(current)
}

pub(crate) fn is_persisted_stub(value: &Value) -> Option<Map<String, Value>> {
    let obj = value.as_object()?;
    if obj.get("$poracodeInlineImageBlob").and_then(Value::as_i64) != Some(1) {
        return None;
    }
    let hash = obj.get("hash").and_then(Value::as_str)?;
    if hash.len() != 64
        || !hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let mime = obj.get("mime").and_then(Value::as_str)?;
    if mime.is_empty() {
        return None;
    }
    let bytes = obj.get("bytes").and_then(Value::as_i64)?;
    if bytes <= 0 {
        return None;
    }
    for dim in ["width", "height"] {
        if let Some(v) = obj.get(dim)
            && v.as_i64().is_none_or(|n| n <= 0)
        {
            return None;
        }
    }
    if let Some(oriented) = obj.get("oriented")
        && oriented.as_i64() != Some(1)
    {
        return None;
    }
    Some(obj.clone())
}

pub(crate) fn parse_stored_path(path_json: &str) -> Option<Vec<Value>> {
    let parsed = parse_json(path_json)?;
    let arr = parsed.as_array()?;
    if arr.iter().any(|part| {
        !(part.is_string()
            || part.as_i64().is_some_and(|n| {
                (n as f64) <= 9_007_199_254_740_991.0
                    && part.as_f64().is_some_and(|f| f.fract() == 0.0)
            }))
    }) {
        return None;
    }
    Some(arr.clone())
}

pub(crate) fn read_item_refs(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
) -> Result<Vec<(String, String)>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT path_json, blob_hash FROM thread_runtime_item_image_refs WHERE thread_id = ? AND item_id = ?",
        )
        .map_err(|e| e.to_string())?;
    let mapped = stmt
        .query_map(params![thread_id, item_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut collected = Vec::new();
    for row in mapped {
        collected.push(row.map_err(|e| e.to_string())?);
    }
    Ok(collected)
}

pub(crate) fn is_valid_owner_key(key: &str) -> bool {
    !key.is_empty()
        && key.chars().count() <= 128
        && key
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && key.chars().all(|c| {
            c.is_ascii_lowercase()
                || c.is_ascii_digit()
                || c == '.'
                || c == '_'
                || c == '/'
                || c == '-'
        })
}

pub(crate) fn read_runtime_payload_origin(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
) -> Option<(String, i64)> {
    let row: Option<(String, i64)> = conn
        .query_row(
            "SELECT format_owner_key, origin_format_version FROM thread_runtime_item_payload_origins WHERE thread_id = ? AND item_id = ?",
            params![thread_id, item_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .ok();
    let (key, version) = row?;
    if version != 1 || !is_valid_owner_key(&key) {
        return None;
    }
    Some((key, version))
}

fn backfill_runtime_inline_images(conn: &Connection) -> Result<(), String> {
    const BATCH_SIZE: i64 = 128;
    let mut first = conn
        .prepare(
            "SELECT thread_id, item_id, payload FROM thread_runtime_items
             WHERE payload IS NOT NULL AND octet_length(payload) >= ?
             ORDER BY thread_id ASC, item_id ASC LIMIT ?",
        )
        .map_err(|e| e.to_string())?;
    let mut next = conn
        .prepare(
            "SELECT thread_id, item_id, payload FROM thread_runtime_items
             WHERE payload IS NOT NULL AND octet_length(payload) >= ?
               AND (thread_id, item_id) > (?, ?)
             ORDER BY thread_id ASC, item_id ASC LIMIT ?",
        )
        .map_err(|e| e.to_string())?;
    let read_row = |row: &rusqlite::Row<'_>| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    };
    let mut cursor: Option<(String, String)> = None;
    loop {
        let mapped = match &cursor {
            Some((thread_id, item_id)) => next.query_map(
                params![
                    INLINE_IMAGE_REF_MIN_BYTES as i64,
                    thread_id,
                    item_id,
                    BATCH_SIZE
                ],
                read_row,
            ),
            None => first.query_map(
                params![INLINE_IMAGE_REF_MIN_BYTES as i64, BATCH_SIZE],
                read_row,
            ),
        }
        .map_err(|e| e.to_string())?;
        let mut rows = Vec::new();
        let mut bytes = 0;
        for row in mapped {
            let row = row.map_err(|e| e.to_string())?;
            bytes += row.2.len();
            rows.push(row);
            if bytes >= 4 * 1024 * 1024 {
                break;
            }
        }
        let Some((thread_id, item_id, _)) = rows.last() else {
            break;
        };
        cursor = Some((thread_id.clone(), item_id.clone()));
        for (thread_id, item_id, payload_raw) in rows {
            let Some(parsed) = parse_json(&payload_raw) else {
                continue;
            };
            if parsed.is_null() || !(parsed.is_object() || parsed.is_array()) {
                continue;
            }
            let existing_refs = read_item_refs(conn, &thread_id, &item_id)?;
            let mut refs: Vec<(String, String)> = Vec::new();
            let mut next_payload = parsed;
            // Retained verified stubs (previous === current at migration start).
            for (path_json, blob_hash) in &existing_refs {
                let Some(path) = parse_stored_path(path_json) else {
                    continue;
                };
                if let Some(cur) = read_at_path(&next_payload, &path)
                    && let Some(stub) = is_persisted_stub(cur)
                    && stub.get("hash").and_then(Value::as_str) == Some(blob_hash.as_str())
                {
                    refs.push((path_json.clone(), blob_hash.clone()));
                }
            }
            for (path, value, classification) in collect_deep_locations(&next_payload) {
                if path.is_empty() {
                    continue;
                }
                let Some(extracted) = extract_canonical_inline_image(&value, &classification)
                else {
                    continue;
                };
                conn.execute(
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
                .map_err(|e| e.to_string())?;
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
                        Value::from(extracted.width.unwrap_or(0)),
                    );
                    stub.insert(
                        "height".to_string(),
                        Value::from(extracted.height.unwrap_or(0)),
                    );
                    stub.insert("oriented".to_string(), Value::from(1));
                }
                set_at_path(&mut next_payload, &path, Value::Object(stub));
                refs.push((json_string(&Value::Array(path)), extracted.hash));
            }
            if refs.is_empty() {
                continue;
            }
            let persisted = json_string(&next_payload);
            if persisted == payload_raw {
                continue;
            }
            let prior_origin = read_runtime_payload_origin(conn, &thread_id, &item_id);
            conn.execute(
                "UPDATE thread_runtime_items SET payload = ? WHERE thread_id = ? AND item_id = ?",
                params![persisted, thread_id, item_id],
            )
            .map_err(|e| e.to_string())?;
            sync_item_image_refs(conn, &thread_id, &item_id, &refs, &existing_refs)?;
            if let Some((key, version)) = prior_origin {
                conn.execute(
                    "INSERT INTO thread_runtime_item_payload_origins
                       (thread_id, item_id, format_owner_key, origin_format_version)
                     VALUES (?, ?, ?, ?)",
                    params![thread_id, item_id, key, version],
                )
                .map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

pub(crate) fn sync_item_image_refs(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    refs: &[(String, String)],
    existing_refs: &[(String, String)],
) -> Result<(), String> {
    let ref_map: HashMap<String, String> = refs.iter().cloned().collect();
    if refs.is_empty() {
        if !existing_refs.is_empty() {
            conn.execute(
                "DELETE FROM thread_runtime_item_image_refs WHERE thread_id = ? AND item_id = ?",
                params![thread_id, item_id],
            )
            .map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    let prior_map: HashMap<String, String> = existing_refs.iter().cloned().collect();
    for old_path in prior_map.keys() {
        if !ref_map.contains_key(old_path) {
            conn.execute(
                "DELETE FROM thread_runtime_item_image_refs WHERE thread_id = ? AND item_id = ? AND path_json = ?",
                params![thread_id, item_id, old_path],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    for (path_json, blob_hash) in refs {
        if prior_map.get(path_json) == Some(blob_hash) {
            continue;
        }
        conn.execute(
            "INSERT INTO thread_runtime_item_image_refs (thread_id, item_id, path_json, blob_hash)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(thread_id, item_id, path_json) DO UPDATE SET blob_hash = excluded.blob_hash",
            params![thread_id, item_id, path_json, blob_hash],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ── Image dimension probes (shared/imageDimensions.ts subset) ────────

fn read_positive_dimensions(width: i64, height: i64) -> Option<(i64, i64)> {
    if width > 0 && height > 0 {
        Some((width, height))
    } else {
        None
    }
}

fn u16le(bytes: &[u8], offset: usize) -> i64 {
    i64::from(bytes.get(offset).copied().unwrap_or(0))
        + (i64::from(bytes.get(offset + 1).copied().unwrap_or(0)) << 8)
}

fn u16be(bytes: &[u8], offset: usize) -> i64 {
    (i64::from(bytes.get(offset).copied().unwrap_or(0)) << 8)
        + i64::from(bytes.get(offset + 1).copied().unwrap_or(0))
}

fn u32be(bytes: &[u8], offset: usize) -> i64 {
    (i64::from(bytes.get(offset).copied().unwrap_or(0)) << 24)
        + (i64::from(bytes.get(offset + 1).copied().unwrap_or(0)) << 16)
        + (i64::from(bytes.get(offset + 2).copied().unwrap_or(0)) << 8)
        + i64::from(bytes.get(offset + 3).copied().unwrap_or(0))
}

fn u32le(bytes: &[u8], offset: usize) -> i64 {
    i64::from(bytes.get(offset).copied().unwrap_or(0))
        + (i64::from(bytes.get(offset + 1).copied().unwrap_or(0)) << 8)
        + (i64::from(bytes.get(offset + 2).copied().unwrap_or(0)) << 16)
        + (i64::from(bytes.get(offset + 3).copied().unwrap_or(0)) << 24)
}

fn read_tiff_u16(bytes: &[u8], offset: usize, little_endian: bool) -> i64 {
    if little_endian {
        u16le(bytes, offset)
    } else {
        u16be(bytes, offset)
    }
}

fn read_exif_orientation(bytes: &[u8]) -> Option<i64> {
    let has_exif_header = bytes.len() >= 6
        && bytes[0] == 0x45
        && bytes[1] == 0x78
        && bytes[2] == 0x69
        && bytes[3] == 0x66
        && bytes[4] == 0x00
        && bytes[5] == 0x00;
    let tiff: &[u8] = if has_exif_header { &bytes[6..] } else { bytes };
    if tiff.len() < 8 {
        return None;
    }
    let little_endian = if tiff[0] == 0x49 && tiff[1] == 0x49 {
        true
    } else if tiff[0] == 0x4D && tiff[1] == 0x4D {
        false
    } else {
        return None;
    };
    if read_tiff_u16(tiff, 2, little_endian) != 0x002A {
        return None;
    }
    let ifd_offset = if little_endian {
        u32le(tiff, 4)
    } else {
        u32be(tiff, 4)
    };
    if ifd_offset < 8 || ifd_offset + 2 > tiff.len() as i64 {
        return None;
    }
    let offset = ifd_offset as usize;
    let entry_count = read_tiff_u16(tiff, offset, little_endian);
    for index in 0..entry_count {
        let entry = offset + 2 + (index as usize) * 12;
        if entry + 12 > tiff.len() {
            break;
        }
        if read_tiff_u16(tiff, entry, little_endian) != 0x0112 {
            continue;
        }
        let typ = read_tiff_u16(tiff, entry + 2, little_endian);
        let value = if typ == 3 {
            read_tiff_u16(tiff, entry + 8, little_endian)
        } else if typ == 4 {
            if little_endian {
                u32le(tiff, entry + 8)
            } else {
                u32be(tiff, entry + 8)
            }
        } else {
            0
        };
        return if (1..=8).contains(&value) {
            Some(value)
        } else {
            None
        };
    }
    None
}

fn apply_exif_orientation(
    dimensions: Option<(i64, i64)>,
    orientation: Option<i64>,
) -> Option<(i64, i64)> {
    match (dimensions, orientation) {
        (Some((w, h)), Some(o)) if (5..=8).contains(&o) => Some((h, w)),
        (dimensions, _) => dimensions,
    }
}

/// `(settled, dimensions, need_more_fallback)`
enum Probe {
    Settled(Option<(i64, i64)>),
    NeedMore(Option<(i64, i64)>),
}

fn probe_png(bytes: &[u8], truncated: bool) -> Probe {
    if bytes.len() < 24
        || bytes[0] != 0x89
        || bytes[1] != 0x50
        || bytes[2] != 0x4E
        || bytes[3] != 0x47
        || bytes[12] != 0x49
        || bytes[13] != 0x48
        || bytes[14] != 0x44
        || bytes[15] != 0x52
    {
        return Probe::Settled(None);
    }
    let Some(dimensions) = read_positive_dimensions(u32be(bytes, 16), u32be(bytes, 20)) else {
        return Probe::Settled(None);
    };
    let mut offset = 8usize;
    while offset + 8 <= bytes.len() {
        let length = u32be(bytes, offset);
        let c0 = bytes[offset + 4];
        let c1 = bytes[offset + 5];
        let c2 = bytes[offset + 6];
        let c3 = bytes[offset + 7];
        let is_idat_or_iend = (c0 == 0x49 && c1 == 0x44 && c2 == 0x41 && c3 == 0x54)
            || (c0 == 0x49 && c1 == 0x45 && c2 == 0x4E && c3 == 0x44);
        if is_idat_or_iend {
            return Probe::Settled(Some(dimensions));
        }
        // eXIf
        if c0 == 0x65 && c1 == 0x58 && c2 == 0x49 && c3 == 0x66 {
            if truncated && offset as i64 + 8 + length > bytes.len() as i64 {
                return Probe::NeedMore(Some(dimensions));
            }
            let data_end = (offset + 8 + length as usize).min(bytes.len());
            return Probe::Settled(apply_exif_orientation(
                Some(dimensions),
                read_exif_orientation(&bytes[offset + 8..data_end]),
            ));
        }
        if length > 0x7FFF_FFFF {
            return Probe::Settled(Some(dimensions));
        }
        if offset + 12 + length as usize > bytes.len() {
            return if truncated {
                Probe::NeedMore(Some(dimensions))
            } else {
                Probe::Settled(Some(dimensions))
            };
        }
        offset += 12 + length as usize;
    }
    if truncated {
        Probe::NeedMore(Some(dimensions))
    } else {
        Probe::Settled(Some(dimensions))
    }
}

fn probe_jpeg(bytes: &[u8], truncated: bool) -> Probe {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return Probe::Settled(None);
    }
    let mut offset = 2usize;
    let mut dimensions: Option<(i64, i64)> = None;
    let mut orientation: Option<i64> = None;
    while offset < bytes.len() {
        if bytes[offset] != 0xFF {
            offset += 1;
            continue;
        }
        while offset < bytes.len() && bytes[offset] == 0xFF {
            offset += 1;
        }
        let Some(marker) = bytes.get(offset).copied() else {
            break;
        };
        offset += 1;
        if marker == 0x00 || marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        if marker == 0xDA || marker == 0xD9 {
            return Probe::Settled(apply_exif_orientation(dimensions, orientation));
        }
        if offset + 2 > bytes.len() {
            break;
        }
        let length = u16be(bytes, offset) as usize;
        if length < 2 {
            return Probe::Settled(apply_exif_orientation(dimensions, orientation));
        }
        let segment_end = (offset + length).min(bytes.len());
        if marker == 0xE1
            && orientation.is_none()
            && segment_end >= offset + 8
            && bytes.get(offset + 2) == Some(&0x45)
            && bytes.get(offset + 3) == Some(&0x78)
            && bytes.get(offset + 4) == Some(&0x69)
            && bytes.get(offset + 5) == Some(&0x66)
            && bytes.get(offset + 6) == Some(&0x00)
            && bytes.get(offset + 7) == Some(&0x00)
        {
            orientation = read_exif_orientation(&bytes[offset + 2..segment_end]);
            if orientation.is_none() && truncated && offset + length > bytes.len() {
                return Probe::NeedMore(dimensions);
            }
        } else if is_jpeg_sof(marker) && dimensions.is_none() && offset + 7 <= bytes.len() {
            dimensions =
                read_positive_dimensions(u16be(bytes, offset + 5), u16be(bytes, offset + 3));
        }
        if dimensions.is_some() && orientation.is_some() {
            return Probe::Settled(apply_exif_orientation(dimensions, orientation));
        }
        if offset + length > bytes.len() {
            break;
        }
        offset += length;
    }
    let resolved = apply_exif_orientation(dimensions, orientation);
    if truncated {
        Probe::NeedMore(resolved)
    } else {
        Probe::Settled(resolved)
    }
}

fn is_jpeg_sof(marker: u8) -> bool {
    matches!(
        marker,
        0xC0 | 0xC1 | 0xC2 | 0xC3 | 0xC5 | 0xC6 | 0xC7 | 0xC9 | 0xCA | 0xCB | 0xCD | 0xCE | 0xCF
    )
}

fn probe_webp(bytes: &[u8], truncated: bool) -> Probe {
    if bytes.len() < 30
        || bytes[0] != 0x52
        || bytes[1] != 0x49
        || bytes[2] != 0x46
        || bytes[3] != 0x46
        || bytes[8] != 0x57
        || bytes[9] != 0x45
        || bytes[10] != 0x42
        || bytes[11] != 0x50
    {
        return Probe::Settled(None);
    }
    let chunk = String::from_utf8_lossy(&bytes[12..16]).to_string();
    if chunk == "VP8X" {
        let width =
            1 + i64::from(bytes[24]) + (i64::from(bytes[25]) << 8) + (i64::from(bytes[26]) << 16);
        let height =
            1 + i64::from(bytes[27]) + (i64::from(bytes[28]) << 8) + (i64::from(bytes[29]) << 16);
        let Some(dimensions) = read_positive_dimensions(width, height) else {
            return Probe::Settled(None);
        };
        if bytes[20] & 0x08 == 0 {
            return Probe::Settled(Some(dimensions));
        }
        let vp8x_size = u32le(bytes, 16) as usize;
        let mut offset = 20 + vp8x_size + (vp8x_size & 1);
        while offset + 8 <= bytes.len() {
            let sub_size = u32le(bytes, offset + 4) as usize;
            if &bytes[offset..offset + 4] == b"EXIF" {
                if truncated && offset + 8 + sub_size > bytes.len() {
                    return Probe::NeedMore(Some(dimensions));
                }
                let data_end = (offset + 8 + sub_size).min(bytes.len());
                return Probe::Settled(apply_exif_orientation(
                    Some(dimensions),
                    read_exif_orientation(&bytes[offset + 8..data_end]),
                ));
            }
            if sub_size > 0x7FFF_FFFF {
                return Probe::Settled(Some(dimensions));
            }
            let padded = sub_size + (sub_size & 1);
            if offset + 8 + padded > bytes.len() {
                return if truncated {
                    Probe::NeedMore(Some(dimensions))
                } else {
                    Probe::Settled(Some(dimensions))
                };
            }
            offset += 8 + padded;
        }
        return if truncated {
            Probe::NeedMore(Some(dimensions))
        } else {
            Probe::Settled(Some(dimensions))
        };
    }
    if chunk == "VP8L" {
        let width = 1 + i64::from(bytes[21]) + ((i64::from(bytes[22]) & 0x3F) << 8);
        let height = 1
            + ((i64::from(bytes[22]) & 0xC0) >> 6)
            + (i64::from(bytes[23]) << 2)
            + ((i64::from(bytes[24]) & 0x0F) << 10);
        return Probe::Settled(read_positive_dimensions(width, height));
    }
    if chunk == "VP8 " && bytes[23] == 0x9D && bytes[24] == 0x01 && bytes[25] == 0x2A {
        let width = u16le(bytes, 26) & 0x3FFF;
        let height = u16le(bytes, 28) & 0x3FFF;
        return Probe::Settled(read_positive_dimensions(width, height));
    }
    Probe::Settled(None)
}

fn probe_dimensions(bytes: &[u8], mime: &str, truncated: bool) -> Probe {
    match mime {
        "image/png" => probe_png(bytes, truncated),
        "image/jpeg" => probe_jpeg(bytes, truncated),
        "image/gif" => Probe::Settled(read_gif_dimensions(bytes)),
        "image/webp" => probe_webp(bytes, truncated),
        _ => Probe::Settled(None),
    }
}

fn read_gif_dimensions(bytes: &[u8]) -> Option<(i64, i64)> {
    if bytes.len() < 10
        || bytes[0] != 0x47
        || bytes[1] != 0x49
        || bytes[2] != 0x46
        || bytes[3] != 0x38
    {
        return None;
    }
    read_positive_dimensions(u16le(bytes, 6), u16le(bytes, 8))
}

fn decode_base64_prefix(
    value: &str,
    start_offset: usize,
    byte_count: usize,
) -> Option<(Vec<u8>, bool)> {
    let target_chars = byte_count.div_ceil(3) * 4;
    let bytes = value.as_bytes();
    let mut collected = String::new();
    let mut cursor = start_offset;
    while cursor < bytes.len() && collected.len() < target_chars {
        // JS checks charCode <= 32 per UTF-16 unit; ASCII whitespace dominates here.
        let code = bytes[cursor];
        if code > 32 {
            let run_end = (cursor + 1)
                .min(bytes.len())
                .min(cursor + (target_chars - collected.len()));
            let mut end = run_end;
            while end < bytes.len()
                && end < cursor + (target_chars - collected.len())
                && bytes[end] > 32
            {
                end += 1;
            }
            // The run cap is counted in bytes while `value` is UTF-8; move to
            // the next code-point boundary so slicing cannot panic on a
            // non-ASCII body (which base64 decoding rejects below anyway).
            while end < bytes.len() && !value.is_char_boundary(end) {
                end += 1;
            }
            collected.push_str(&value[cursor..end]);
            cursor = end;
        } else {
            cursor += 1;
        }
    }
    let has_more = cursor < bytes.len();
    if collected.is_empty() {
        return None;
    }
    while !collected.len().is_multiple_of(4) {
        collected.push('=');
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(collected.as_bytes())
        .ok()?;
    if decoded.is_empty() {
        None
    } else {
        Some((decoded, has_more))
    }
}

fn read_svg_length(svg: &str, attr: &str) -> Option<f64> {
    // /\b<attr>\s*=\s*["']\s*([.\d]+)/
    let mut search_from = 0usize;
    while let Some(rel) = svg[search_from..].find(attr) {
        let pos = search_from + rel;
        let word_before_ok = pos == 0
            || !svg.as_bytes()[pos - 1].is_ascii_alphanumeric() && svg.as_bytes()[pos - 1] != b'_';
        if word_before_ok {
            let rest = svg[pos + attr.len()..].trim_start();
            if let Some(after_eq) = rest.strip_prefix('=') {
                let after_eq = after_eq.trim_start();
                if after_eq.starts_with('"') || after_eq.starts_with('\'') {
                    let num_text = after_eq[1..].trim_start();
                    let num_len = num_text
                        .bytes()
                        .take_while(|b| b.is_ascii_digit() || *b == b'.')
                        .count();
                    if num_len > 0
                        && let Ok(value) = num_text[..num_len].parse::<f64>()
                    {
                        if value.is_finite() && value > 0.0 {
                            return Some(value);
                        }
                        return None;
                    }
                    return None;
                }
            }
        }
        search_from = pos + attr.len();
    }
    None
}

fn read_svg_dimensions(value: &str, classification: &ImageClassification) -> Option<(i64, i64)> {
    let svg: String = match classification.kind {
        ImageKind::RawSvg => value.to_string(),
        ImageKind::DataUrl => {
            let comma = value.find(',')?;
            let body = &value[comma + 1..];
            if value[..comma + 1].to_lowercase().contains(";base64") {
                let raw = base64::engine::general_purpose::STANDARD
                    .decode(body)
                    .ok()?;
                String::from_utf8_lossy(&raw).to_string()
            } else {
                percent_decode(body).unwrap_or_else(|| body.to_string())
            }
        }
        ImageKind::Base64 => return None,
    };
    let width = read_svg_length(&svg, "width");
    let height = read_svg_length(&svg, "height");
    if let (Some(width), Some(height)) = (width, height) {
        let w = width as i64;
        let h = height as i64;
        // JS Number(...) may be fractional; readPositiveDimensions keeps the
        // float, but the blob columns are INTEGER - TS would bind the float
        // via better-sqlite3. Preserve integral fixtures exactly; fractional
        // widths truncate here (documented subset).
        return read_positive_dimensions(w, h);
    }
    // viewBox regex
    let lower = svg.to_lowercase();
    if let Some(pos) = lower.find("viewbox") {
        let rest = &svg[pos + "viewbox".len()..];
        let rest = rest.trim_start();
        if let Some(after_eq) = rest.strip_prefix('=') {
            let after_eq = after_eq.trim_start();
            if after_eq.starts_with('"') || after_eq.starts_with('\'') {
                let inner = &after_eq[1..];
                let numbers: Vec<f64> = inner
                    .split(|c: char| !c.is_ascii_digit() && c != '.' && c != '-')
                    .filter(|part| !part.is_empty())
                    .filter_map(|part| part.parse::<f64>().ok())
                    .collect();
                if numbers.len() >= 4 {
                    return read_positive_dimensions(numbers[2] as i64, numbers[3] as i64);
                }
            }
        }
    }
    None
}

fn percent_decode(body: &str) -> Option<String> {
    let bytes = body.as_bytes();
    let mut out: Vec<u8> = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok()?;
            let value = u8::from_str_radix(hex, 16).ok()?;
            out.push(value);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    Some(String::from_utf8_lossy(&out).to_string())
}

pub(crate) fn stored_image_dimensions(
    bytes: &[u8],
    mime: &str,
    truncated: bool,
) -> Option<(i64, i64)> {
    match probe_dimensions(bytes, mime, truncated) {
        Probe::Settled(size) | Probe::NeedMore(size) => size,
    }
}

pub(crate) fn read_image_dimensions(
    value: &str,
    classification: &ImageClassification,
) -> Option<(i64, i64)> {
    if classification.mime == "image/svg+xml" {
        return read_svg_dimensions(value, classification);
    }
    let initial_budget = match classification.mime.as_str() {
        "image/gif" => 16,
        "image/webp" => 32,
        "image/png" => 1_024,
        "image/jpeg" => 4_096,
        _ => return None,
    };
    let start_offset = match classification.kind {
        ImageKind::Base64 => 0,
        ImageKind::DataUrl => {
            let comma = value.find(',')?;
            if !value[..comma].to_lowercase().contains(";base64") {
                return None;
            }
            comma + 1
        }
        ImageKind::RawSvg => return None,
    };
    let (first_bytes, has_more) = decode_base64_prefix(value, start_offset, initial_budget)?;
    match probe_dimensions(&first_bytes, &classification.mime, has_more) {
        Probe::Settled(dimensions) => dimensions,
        Probe::NeedMore(fallback) => {
            let extended = decode_base64_prefix(value, start_offset, 32_768);
            match extended {
                Some((bytes, _)) => match probe_dimensions(&bytes, &classification.mime, false) {
                    Probe::Settled(dimensions) => dimensions.or(fallback),
                    Probe::NeedMore(fallback2) => fallback2.or(fallback),
                },
                None => fallback,
            }
        }
    }
}

// Keep BTreeMap referenced for deterministic auxiliary maps used by callers.
#[allow(dead_code)]
type _DeterministicMap = BTreeMap<String, String>;

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::{
        Connection, ImageKind, Probe, classify_inline_image, match_context_suffix, params,
        probe_webp, stored_image_dimensions,
    };

    #[test]
    fn inline_image_backfill_covers_multiple_batches() -> Result<(), String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        crate::migrations::migrate_on_connection(&conn)?;
        conn.execute_batch(
            "INSERT INTO projects (id, name, location_kind, location_path, created_at)
             VALUES ('p', 'P', 'posix', '/tmp/p', '2026-01-01');
             INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
             VALUES ('a', 'p', 'A', 'claude', '{}', 'inactive', 'none', '2026-01-01', '2026-01-01'),
                    ('b', 'p', 'B', 'claude', '{}', 'inactive', 'none', '2026-01-01', '2026-01-01');",
        )
        .map_err(|e| e.to_string())?;
        let image = format!(
            "<svg xmlns='http://www.w3.org/2000/svg'><desc>{}</desc></svg>",
            "x".repeat(9000)
        );
        let payload = serde_json::json!({"image": image}).to_string();
        for index in 0..130 {
            conn.execute(
                "INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
                 VALUES (?, ?, ?, 'user_message', 'completed', ?)",
                params![if index < 129 { "a" } else { "b" }, format!("i{index:03}"), index, payload],
            )
            .map_err(|e| e.to_string())?;
        }
        super::backfill_runtime_inline_images(&conn)?;
        super::backfill_runtime_inline_images(&conn)?;
        let refs: i64 = conn
            .query_row(
                "SELECT count(*) FROM thread_runtime_item_image_refs",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let blobs: i64 = conn
            .query_row(
                "SELECT count(*) FROM runtime_inline_image_blobs",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(refs, 130);
        assert_eq!(blobs, 1);
        Ok(())
    }

    #[test]
    fn context_suffix_matching_is_utf8_boundary_safe() {
        assert_eq!(
            match_context_suffix("model[128k]"),
            Some((6, "128k".to_string()))
        );
        assert_eq!(match_context_suffix("model[128μ]"), None);
        assert_eq!(match_context_suffix("model[μk]"), None);
        assert_eq!(
            match_context_suffix("μ-model[2M]"),
            Some((4, "2M".to_string()))
        );
    }

    #[test]
    fn base64_dimension_probe_is_utf8_boundary_safe() {
        use super::{ImageClassification, ImageKind, read_image_dimensions};

        // The probe caps each run in bytes; a multi-byte character straddling
        // the cap must not panic on `&value[cursor..end]`.
        let mut body = "A".repeat(1_367);
        body.push('μ');
        let value = format!("data:image/png;base64,{body}");
        let classification = ImageClassification {
            kind: ImageKind::DataUrl,
            mime: "image/png".to_string(),
        };
        assert_eq!(read_image_dimensions(&value, &classification), None);
    }

    #[test]
    fn classify_inline_image_is_utf8_boundary_safe() {
        // Ordinary non-ASCII text sits exactly on the old 5/11-byte slice
        // boundaries; these must classify as non-images instead of panicking.
        assert!(classify_inline_image("Привет, мир!").is_none());
        assert!(classify_inline_image("日本語のテキスト").is_none());
        assert!(classify_inline_image("данн:image/png").is_none());
        assert!(classify_inline_image("      Привет 👋").is_none());
        assert!(classify_inline_image("👋👋👋👋👋👋👋👋").is_none());
        // JS `slice(0, 16)` counts UTF-16 units, so a split surrogate pair is
        // lossy but never an image prefix.
        assert!(classify_inline_image("👋 data:image/png;base64,AAAA").is_none());
    }

    #[test]
    fn classify_inline_image_keeps_javascript_prefix_semantics() {
        let image = |size| format!("<svg>{}", "a".repeat(size - 5));
        let min = super::INLINE_IMAGE_REF_MIN_BYTES;
        let mut payload = serde_json::json!({"content": [image(min - 1), image(min)]});
        let found = super::collect_deep_locations(&payload);
        assert_eq!(found.len(), 1);
        assert_eq!(
            found[0].0,
            [serde_json::json!("content"), serde_json::json!(1)]
        );
        for _ in 2..12 {
            payload = serde_json::Value::Array(vec![payload]);
        }
        assert_eq!(super::collect_deep_locations(&payload).len(), 1);
        assert!(super::collect_deep_locations(&serde_json::Value::Array(vec![payload])).is_empty());
        let data_url = classify_inline_image("data:image/png;base64,iVBORw0KGgo=")
            .expect("canonical data URL classifies");
        assert_eq!(data_url.kind, ImageKind::DataUrl);
        assert_eq!(data_url.mime, "image/png");

        let upper = classify_inline_image("  DATA:IMAGE/WEBP;base64,UklGRg==")
            .expect("prefix matching is ASCII case-insensitive");
        assert_eq!(upper.kind, ImageKind::DataUrl);
        assert_eq!(upper.mime, "image/webp");

        // A `data:` prefix that is not `data:image/` is not an image; it must
        // keep probing the raw SVG/base64 signatures like the TS classifier.
        assert!(classify_inline_image("data:text/plain,hello").is_none());
        assert!(classify_inline_image("data:image/png;base64,").is_none());
        assert_eq!(
            classify_inline_image("<svg xmlns='http://www.w3.org/2000/svg'></svg>")
                .expect("raw SVG classifies")
                .kind,
            ImageKind::RawSvg
        );
    }

    #[test]
    fn a_project_merge_keeps_a_watch_selection_from_a_newer_app() -> Result<(), String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        crate::migrations::migrate_on_connection(&conn)?;
        conn.execute_batch(
            r#"INSERT INTO projects (id, name, location_kind, location_path, created_at)
             VALUES ('keep', 'P', 'posix', '/tmp/p', '2026-01-01'),
                    ('drop', 'P', 'posix', '/tmp/p', '2026-01-02');
             INSERT INTO pr_watches (project_id, pr_number, head_branch, config)
             VALUES ('keep', 7, 'topic', '{"model":"m"}'),
                    ('drop', 7, 'topic', '{"model":"m","selectionBinding":{"version":2}}');"#,
        )
        .map_err(|e| e.to_string())?;

        let refused = super::rehome_project_watches(&conn, "drop", "keep");

        assert_eq!(
            refused,
            Err(crate::reader::UNSUPPORTED_SELECTION.to_owned())
        );
        let watches: i64 = conn
            .query_row("SELECT count(*) FROM pr_watches", [], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        assert_eq!(watches, 2);
        Ok(())
    }

    /// A TIFF block whose only entry is the orientation.
    fn orientation(turn: u8) -> Vec<u8> {
        let mut block = b"MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0".to_vec();
        block.extend([turn, 0, 0]);
        block
    }

    fn png_chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut chunk = (data.len() as u32).to_be_bytes().to_vec();
        chunk.extend(kind);
        chunk.extend(data);
        chunk.extend([0; 4]);
        chunk
    }

    #[test]
    fn jpeg_height_comes_from_the_frame_header() {
        // SOF0: length 17, precision 8, height 200, width 300, 3 components.
        let mut jpeg = b"\xff\xd8\xff\xc0\0\x11\x08\0\xc8\x01\x2c\x03".to_vec();
        jpeg.extend([1, 34, 0, 2, 17, 1, 3, 17, 1, 0xff, 0xda]);
        assert_eq!(
            stored_image_dimensions(&jpeg, "image/jpeg", false),
            Some((300, 200))
        );
    }

    #[test]
    fn png_orientation_comes_from_the_exif_chunk() {
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend(png_chunk(
            b"IHDR",
            b"\0\0\x02\x80\0\0\x01\xe0\x08\x06\0\0\0",
        ));
        png.extend(png_chunk(b"eXIf", &orientation(6)));
        png.extend(png_chunk(b"IDAT", &[0; 8]));
        assert_eq!(
            stored_image_dimensions(&png, "image/png", false),
            Some((480, 640))
        );
    }

    #[test]
    fn a_cut_webp_exif_chunk_asks_for_more_bytes() {
        let mut webp = b"RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\x08\0\0\0\x63\0\0\x31\0\0".to_vec();
        let block = orientation(6);
        webp.extend(b"EXIF");
        webp.extend((block.len() as u32).to_le_bytes());
        webp.extend(&block);
        assert!(matches!(
            probe_webp(&webp[..46], true),
            Probe::NeedMore(Some((100, 50)))
        ));
        assert!(matches!(
            probe_webp(&webp, true),
            Probe::Settled(Some((50, 100)))
        ));
    }

    #[test]
    fn duplicate_folders_merge_when_upgrading_from_before_schema_50() -> Result<(), String> {
        for stored in [1, 33, 49] {
            let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
            let path = dir.path().join("state.sqlite");
            let conn =
                crate::migrations::tests::database_at(&path, stored).map_err(|e| e.to_string())?;
            conn.execute_batch(
                "INSERT INTO projects (id, name, location_kind, location_path, created_at)
                 VALUES ('old', 'Old', 'posix', '/work/app', '2026-01-01'),
                        ('new', 'New', 'posix', '/work/app/', '2026-01-02');
                 INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
                 VALUES ('t', 'new', 'T', 'claude', '{}', 'inactive', 'none', '2026-01-02', '2026-01-02');",
            )
            .map_err(|e| e.to_string())?;
            drop(conn);
            crate::migrations::migrate_database(&path)
                .map_err(|error| format!("from schema {stored}: {error}"))?;
            let conn = Connection::open(&path).map_err(|e| e.to_string())?;
            let kept: (String, String, i64) = conn
                .query_row(
                    "SELECT p.id, t.project_id, (SELECT count(*) FROM projects)
                     FROM projects p, threads t",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .map_err(|e| e.to_string())?;
            assert_eq!(kept, ("old".to_string(), "old".to_string(), 1));
        }
        Ok(())
    }
}
