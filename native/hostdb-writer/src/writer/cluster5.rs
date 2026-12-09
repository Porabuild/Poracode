//! Cluster 5 write operations: checkpoint-revert journal, conversation-search
//! pending rebuild, remote-command receipts, thread fork contexts, and thread
//! workspace-grant operations, mirroring the TypeScript writers in
//! `checkpointRevertOperations.ts`, `conversationSearch.ts` (+ schema/reads),
//! `remoteCommandReceipts.ts`, `threadForks.ts`, and `threadWorkspaceGrants.ts`.
//!
//! Deviations: the search batch builder does not rehydrate externalized inline
//! images (payload stubs are read as stored) and does not run inline-visual
//! fence splitting; plain assistant/user text is indexed identically.

use rusqlite::{Connection, params};
use serde_json::{Map, Value};

use super::{
    OpResult, failed, json_string, opt_str_value, req_str, req_value, sql_failed, str_field,
};

pub fn execute(conn: &Connection, op: &str, params: &Value) -> Option<OpResult<Value>> {
    match op {
        "claim_checkpoint_revert_operation" => Some(op_claim_checkpoint(conn, params)),
        "update_checkpoint_revert_phases" => Some(op_update_checkpoint_phases(conn, params)),
        "rebuild_conversation_search_pending" => Some(op_rebuild_search(conn, params)),
        "claim_remote_command" => Some(op_claim_remote(conn, params)),
        "complete_remote_command" => Some(op_complete_remote(conn, params)),
        "fail_remote_command" => Some(op_fail_remote(conn, params)),
        "mark_remote_command_uncertain" => Some(op_mark_remote_uncertain(conn, params)),
        "reset_remote_command" => Some(op_reset_remote(conn, params)),
        "create_thread_fork_context" => Some(op_create_fork_context(conn, params)),
        "acknowledge_thread_fork_initial_instructions" => Some(op_ack_fork_context(conn, params)),
        "begin_thread_workspace_grant_operation" => Some(op_begin_grant(conn, params)),
        "mark_thread_workspace_grant_dispatched" => Some(op_mark_grant_dispatched(conn, params)),
        "commit_thread_workspace_grants" => Some(op_commit_grants(conn, params)),
        "settle_thread_workspace_grant_failure" => Some(op_settle_grant_failure(conn, params)),
        _ => None,
    }
}

fn now_ms(params: &Value) -> i64 {
    if let Some(value) = params.get("now").and_then(Value::as_i64) {
        return value;
    }
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn text_field(map: &Map<String, Value>, key: &str) -> String {
    str_field(map, key).unwrap_or("").to_string()
}

// ── Checkpoint revert operations ─────────────────────────────────────

const PROVIDER_PHASES: &[&str] = &[
    "pending",
    "completed",
    "failed",
    "ambiguous",
    "skipped_no_turns",
    "skipped_missing_checkpoint",
];
const FILES_PHASES: &[&str] = &[
    "pending",
    "completed",
    "failed",
    "skipped_no_location",
    "skipped_missing_checkpoint",
];
const TRUNCATE_PHASES: &[&str] = &["pending", "completed", "noop"];
const OUTCOMES: &[&str] = &[
    "running",
    "completed",
    "completed_local_only",
    "ambiguous",
    "failed",
];

fn parse_enum<'a>(value: &str, allowed: &[&'a str]) -> &'a str {
    allowed
        .iter()
        .find(|candidate| **candidate == value)
        .copied()
        .unwrap_or_else(|| allowed.first().copied().unwrap_or("pending"))
}

type TextRowTuple = (
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
);

type CheckpointRowTuple = (
    String,
    String,
    String,
    i64,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    String,
    String,
    Option<String>,
    String,
    i64,
    i64,
);

fn checkpoint_row_to_json(conn: &Connection, operation_key: &str) -> OpResult<Option<Value>> {
    let row: Option<CheckpointRowTuple> = conn
        .query_row(
            "SELECT operation_key, thread_id, checkpoint_item_id, num_turns, \
             project_location_json, config_json, provider_anchor_json, provider_phase, \
             files_phase, truncate_phase, removed_anchors_json, outcome, created_at, updated_at \
             FROM checkpoint_revert_operations WHERE operation_key = ?",
            [operation_key],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                    row.get(9)?,
                    row.get(10)?,
                    row.get(11)?,
                    row.get(12)?,
                    row.get(13)?,
                ))
            },
        )
        .ok();
    let Some(row) = row else {
        return Ok(None);
    };
    let removed_anchors: Vec<Value> = row
        .10
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default()
        .into_iter()
        .filter(|value| value.is_string())
        .collect();
    Ok(Some(serde_json::json!({
        "operationKey": row.0,
        "threadId": row.1,
        "checkpointItemId": row.2,
        "numTurns": row.3,
        "projectLocationJson": row.4,
        "configJson": row.5,
        "providerAnchorJson": row.6,
        "providerPhase": parse_enum(&row.7, PROVIDER_PHASES),
        "filesPhase": parse_enum(&row.8, FILES_PHASES),
        "truncatePhase": parse_enum(&row.9, TRUNCATE_PHASES),
        "removedAnchors": removed_anchors,
        "outcome": parse_enum(&row.11, OUTCOMES),
        "createdAt": row.12,
        "updatedAt": row.13,
    })))
}

fn count_rollback_turns(
    conn: &Connection,
    thread_id: &str,
    checkpoint_item_id: &str,
) -> OpResult<i64> {
    let checkpoint: Option<i64> = conn
        .query_row(
            "SELECT position FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
            params![thread_id, checkpoint_item_id],
            |row| row.get(0),
        )
        .ok();
    let Some(position) = checkpoint else {
        return Ok(0);
    };
    let completed: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM thread_completed_turns WHERE thread_id = ?",
            [thread_id],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    if completed > 0 {
        return conn
            .query_row(
                "SELECT COUNT(DISTINCT c.anchor_item_id) FROM thread_completed_turns c \
                 JOIN thread_runtime_items i \
                   ON i.thread_id = c.thread_id AND i.item_id = c.anchor_item_id \
                 WHERE c.thread_id = ? AND i.position > ?",
                params![thread_id, position],
                |row| row.get(0),
            )
            .map_err(sql_failed);
    }
    conn.query_row(
        "SELECT COUNT(*) FROM thread_runtime_items \
         WHERE thread_id = ? AND position > ? AND type = 'assistant_message'",
        params![thread_id, position],
        |row| row.get(0),
    )
    .map_err(sql_failed)
}

fn op_claim_checkpoint(conn: &Connection, params: &Value) -> OpResult<Value> {
    let operation_key = req_str(params, "operationKey")?;
    let thread_id = req_str(params, "threadId")?;
    let checkpoint_item_id = req_str(params, "checkpointItemId")?;
    let explicit_location: Option<Option<String>> = match params.get("explicitProjectLocationJson")
    {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(text)) => Some(Some(text.clone())),
        Some(_) => None,
    };
    let now = now_ms(params);
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    if let Some(existing) = checkpoint_row_to_json(&tx, &operation_key)? {
        let stored_thread = existing
            .get("threadId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let stored_checkpoint = existing
            .get("checkpointItemId")
            .and_then(Value::as_str)
            .unwrap_or("");
        if stored_thread != thread_id || stored_checkpoint != checkpoint_item_id {
            return Err(failed(format!(
                "Checkpoint revert operation key \"{operation_key}\" was already used for a different target."
            )));
        }
        if let Some(explicit) = &explicit_location {
            let stored_location = existing
                .get("projectLocationJson")
                .and_then(Value::as_str)
                .map(str::to_string);
            if explicit != &stored_location {
                return Err(failed(format!(
                    "Checkpoint revert operation key \"{operation_key}\" was already used with a different project location."
                )));
            }
        }
        let outcome = existing
            .get("outcome")
            .and_then(Value::as_str)
            .unwrap_or("");
        let kind = if matches!(outcome, "completed" | "completed_local_only" | "ambiguous") {
            "replay"
        } else {
            "resume"
        };
        return Ok(serde_json::json!({"kind": kind, "row": existing}));
    }
    let num_turns = count_rollback_turns(&tx, &thread_id, &checkpoint_item_id)?;
    tx.execute(
        "INSERT INTO checkpoint_revert_operations \
           (operation_key, thread_id, checkpoint_item_id, num_turns, \
            project_location_json, config_json, provider_phase, files_phase, \
            truncate_phase, removed_anchors_json, outcome, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 'pending', 'pending', NULL, 'running', ?, ?)",
        params![
            operation_key,
            thread_id,
            checkpoint_item_id,
            num_turns,
            opt_str_value(params.get("projectLocationJson")),
            opt_str_value(params.get("configJson")),
            now,
            now,
        ],
    )
    .map_err(sql_failed)?;
    let row = checkpoint_row_to_json(&tx, &operation_key)?
        .ok_or_else(|| failed("Failed to read back the claimed checkpoint revert operation."))?;
    tx.commit().map_err(sql_failed)?;
    Ok(serde_json::json!({"kind": "claimed", "row": row}))
}

fn op_update_checkpoint_phases(conn: &Connection, params: &Value) -> OpResult<Value> {
    let operation_key = req_str(params, "operationKey")?;
    let update = params
        .get("update")
        .and_then(Value::as_object)
        .ok_or_else(|| failed("params.update must be an object"))?
        .clone();
    let now = now_ms(params);
    let mut sets: Vec<String> = vec!["updated_at = ?".to_string()];
    let mut values: Vec<Value> = vec![Value::Number(now.into())];
    for (field, column) in [
        ("providerPhase", "provider_phase"),
        ("providerAnchorJson", "provider_anchor_json"),
        ("filesPhase", "files_phase"),
        ("truncatePhase", "truncate_phase"),
        ("outcome", "outcome"),
    ] {
        if let Some(value) = update.get(field) {
            sets.push(format!("{column} = ?"));
            values.push(value.clone());
        }
    }
    if let Some(anchors) = update.get("removedAnchors") {
        sets.push("removed_anchors_json = ?".to_string());
        values.push(Value::String(json_string(anchors)));
    }
    values.push(Value::String(operation_key.clone()));
    // Rebuild in TS field order: the sets above append outcome before
    // removedAnchors; column order in the UPDATE does not affect row values.
    let sql = format!(
        "UPDATE checkpoint_revert_operations SET {} \
         WHERE operation_key = ? AND outcome IN ('running', 'failed')",
        sets.join(", ")
    );
    let mut refs: Vec<rusqlite::types::Value> = Vec::new();
    for value in &values {
        refs.push(match value {
            Value::Null => rusqlite::types::Value::Null,
            Value::String(text) => rusqlite::types::Value::Text(text.clone()),
            Value::Bool(flag) => rusqlite::types::Value::Integer(i64::from(*flag)),
            Value::Number(number) => {
                if let Some(int) = number.as_i64() {
                    rusqlite::types::Value::Integer(int)
                } else if let Some(float) = number.as_f64() {
                    rusqlite::types::Value::Real(float)
                } else {
                    rusqlite::types::Value::Null
                }
            }
            other => rusqlite::types::Value::Text(json_string(other)),
        });
    }
    let mut statement = conn.prepare(&sql).map_err(sql_failed)?;
    let changes = statement
        .execute(rusqlite::params_from_iter(refs.iter()))
        .map_err(sql_failed)?;
    if changes == 0 {
        return Err(failed(format!(
            "Cannot update checkpoint revert operation \"{operation_key}\": missing or already settled."
        )));
    }
    Ok(Value::Null)
}

// ── Conversation search pending rebuild ──────────────────────────────

const SEARCH_GENERATION: &str = "4.visual2";
const KEY_MOVE_TRIGGERS: &[&str] = &[
    "search_runtime_item_key_move",
    "search_thread_runtime_item_stream_chunks_owner_move",
    "search_thread_runtime_item_stream_heads_owner_move",
    "search_head_block_owner_move",
];

fn dirty_sql(thread: &str, item: &str) -> String {
    format!(
        "DELETE FROM conversation_search_documents WHERE thread_id = {thread} AND item_id = {item}; \
         INSERT INTO conversation_search_pending(thread_id, item_id) \
           SELECT thread_id, item_id FROM thread_runtime_items \
           WHERE thread_id = {thread} AND item_id = {item} \
             AND parent_item_id IS NULL AND type IN ('user_message', 'assistant_message') \
           ON CONFLICT(thread_id, item_id) DO UPDATE SET revision = excluded.revision;"
    )
}

fn install_key_move_triggers(conn: &Connection) -> OpResult<()> {
    conn.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS search_runtime_item_key_move \
          BEFORE UPDATE OF thread_id, item_id ON thread_runtime_items \
          WHEN OLD.thread_id != NEW.thread_id OR OLD.item_id != NEW.item_id BEGIN \
            DELETE FROM conversation_search_documents WHERE thread_id = OLD.thread_id AND item_id = OLD.item_id; \
            DELETE FROM conversation_search_pending WHERE thread_id = OLD.thread_id AND item_id = OLD.item_id; \
          END;"
    )
    .map_err(sql_failed)?;
    for table in [
        "thread_runtime_item_stream_chunks",
        "thread_runtime_item_stream_heads",
    ] {
        conn.execute_batch(&format!(
            "CREATE TRIGGER IF NOT EXISTS search_{table}_owner_move \
              BEFORE UPDATE OF thread_id, item_id ON {table} \
              WHEN OLD.thread_id != NEW.thread_id OR OLD.item_id != NEW.item_id BEGIN \
                {} END;",
            dirty_sql("OLD.thread_id", "OLD.item_id")
        ))
        .map_err(sql_failed)?;
    }
    let owner = |column: &str| {
        format!(
            "(SELECT {column} FROM thread_runtime_item_stream_heads WHERE head_id = OLD.head_id)"
        )
    };
    conn.execute_batch(&format!(
        "CREATE TRIGGER IF NOT EXISTS search_head_block_owner_move \
          BEFORE UPDATE OF head_id ON thread_runtime_item_stream_head_blocks \
          WHEN OLD.head_id != NEW.head_id BEGIN {} END;",
        dirty_sql(&owner("thread_id"), &owner("item_id"))
    ))
    .map_err(sql_failed)?;
    Ok(())
}

fn search_generation(conn: &Connection) -> OpResult<String> {
    let exists: bool = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_search_meta'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .is_ok();
    if !exists {
        return Err(failed("Conversation search index metadata is missing."));
    }
    let generation: Option<String> = conn
        .query_row(
            "SELECT generation FROM conversation_search_meta WHERE id = 1",
            [],
            |row| row.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten();
    let Some(generation) = generation else {
        return Err(failed(
            "Conversation search index metadata is incomplete or malformed.",
        ));
    };
    if !generation.is_empty() {
        let valid = generation
            .split_once(".visual")
            .and_then(|(policy, visual)| {
                let policy_ok: i64 = policy.parse().ok()?;
                let visual_ok: i64 = visual.parse().ok()?;
                let canonical = policy.chars().all(|c| c.is_ascii_digit())
                    && visual.chars().all(|c| c.is_ascii_digit())
                    && !policy.starts_with('0')
                    && !visual.starts_with('0');
                canonical.then_some((policy_ok, visual_ok))
            })
            .is_some_and(|(policy, visual)| policy <= 4 && visual <= 2);
        if !valid {
            return Err(failed(
                "Conversation search index has a newer or unknown generation.",
            ));
        }
    }
    Ok(generation)
}

fn ensure_search_generation(conn: &Connection) -> OpResult<()> {
    let generation = search_generation(conn)?;
    if generation == SEARCH_GENERATION {
        for trigger in KEY_MOVE_TRIGGERS {
            let present: bool = conn
                .query_row(
                    "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?",
                    [trigger],
                    |row| row.get::<_, i64>(0),
                )
                .is_ok();
            if !present {
                return Err(failed(format!(
                    "Conversation search projection is missing {trigger}."
                )));
            }
        }
        return Ok(());
    }
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    install_key_move_triggers(&tx)?;
    tx.execute_batch(
        "DELETE FROM conversation_search_documents; DELETE FROM conversation_search_pending;",
    )
    .map_err(sql_failed)?;
    tx.execute_batch(
        "INSERT INTO conversation_search_pending(thread_id, item_id) \
         SELECT thread_id, item_id FROM thread_runtime_items \
         WHERE parent_item_id IS NULL AND type IN ('user_message', 'assistant_message') \
         ORDER BY rowid ASC",
    )
    .map_err(sql_failed)?;
    tx.execute(
        "UPDATE conversation_search_meta SET generation = ? WHERE id = 1",
        [SEARCH_GENERATION],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(())
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(|ch: char| {
        matches!(
            ch,
            '\t' | '\n' | '\x0b' | '\x0c' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
                ..='\u{200a}'
                    | '\u{2028}'
                    | '\u{2029}'
                    | '\u{202f}'
                    | '\u{205f}'
                    | '\u{3000}'
                    | '\u{feff}'
        )
    })
}

fn payload_texts(payload: Option<&Value>) -> Option<(Vec<String>, bool)> {
    let object = payload?.as_object()?;
    let content = object.get("content")?.as_array()?;
    let mut texts = Vec::new();
    for block in content {
        if block
            .get("kind")
            .and_then(Value::as_str)
            .is_some_and(|kind| kind == "text")
            && let Some(text) = block.get("text").and_then(Value::as_str)
        {
            texts.push(text.to_string());
        }
    }
    if texts.is_empty() {
        return None;
    }
    let authoritative = object
        .get("displayAuthoritative")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Some((texts, authoritative))
}

fn joined_payload_text(texts: &[String], authoritative: bool) -> String {
    let joined = texts
        .iter()
        .filter(|text| !text.is_empty())
        .cloned()
        .collect::<Vec<_>>()
        .join("\n");
    if authoritative && js_trim(&joined).is_empty() {
        String::new()
    } else {
        joined
    }
}

fn reply_form_text(form: &Value) -> String {
    let Some(questions) = form.get("questions").and_then(Value::as_array) else {
        return String::new();
    };
    let rendered: Vec<String> = questions
        .iter()
        .map(|question| {
            let mut parts = vec![
                question
                    .get("question")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            ];
            if let Some(options) = question.get("options").and_then(Value::as_array) {
                for option in options {
                    parts.push(format!(
                        "- {}",
                        option.get("label").and_then(Value::as_str).unwrap_or("")
                    ));
                }
            }
            parts.join("\n")
        })
        .collect();
    rendered.join("\n\n")
}

fn without_trailing_partial_line(text: &str) -> &str {
    if text.is_empty() || text.ends_with('\n') {
        return text;
    }
    match text.rfind('\n') {
        Some(index) => &text[..=index],
        None => "",
    }
}

fn without_leading_partial_line(text: &str) -> &str {
    if text.is_empty() {
        return text;
    }
    match text.find('\n') {
        Some(index) => &text[index + 1..],
        None => text,
    }
}

/// Assemble one item's streams from seed JSON + head blocks + tail chunks.
fn assembled_streams(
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
    let mut head_texts: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();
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
                data.as_chunks::<2>()
                    .0
                    .iter()
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]])),
            );
        }
        head_texts.insert(stream, String::from_utf16_lossy(&units));
    }
    // Elided counts per stream from tail state.
    let mut elided: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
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
    let mut tail_texts: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();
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
            let entry = tail_texts.entry(stream).or_default();
            entry.push_str(&text);
        }
    }
    let mut streams: Vec<String> = Vec::new();
    for key in head_texts.keys() {
        if !streams.contains(key) {
            streams.push(key.clone());
        }
    }
    for key in tail_texts.keys() {
        if !streams.contains(key) {
            streams.push(key.clone());
        }
    }
    for key in elided.keys() {
        if !streams.contains(key) {
            streams.push(key.clone());
        }
    }
    for stream in streams {
        let head = head_texts.get(&stream).cloned().unwrap_or_default();
        let tail = tail_texts.get(&stream).cloned().unwrap_or_default();
        let elided_chars = elided.get(&stream).copied().unwrap_or(0);
        let assembled = if elided_chars <= 0 {
            format!("{head}{tail}")
        } else {
            let aligned_head = without_trailing_partial_line(&head);
            let aligned_tail = without_leading_partial_line(&tail);
            let lead = if aligned_head.is_empty() || aligned_head.ends_with('\n') {
                ""
            } else {
                "\n"
            };
            format!(
                "{aligned_head}{lead}[... poracode elided {elided_chars} characters of earlier output ...]\n{aligned_tail}"
            )
        };
        result.insert(stream, Value::String(assembled));
    }
    Ok(result)
}

fn build_search_documents(conn: &Connection) -> OpResult<Vec<Value>> {
    let mut stmt = conn
        .prepare(
            "SELECT thread_id, item_id, revision FROM conversation_search_pending \
             ORDER BY rowid DESC LIMIT 32",
        )
        .map_err(sql_failed)?;
    let mapped = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .map_err(sql_failed)?;
    let mut pending = Vec::new();
    for row in mapped {
        pending.push(row.map_err(sql_failed)?);
    }
    drop(stmt);
    let mut documents = Vec::new();
    let mut chars: i64 = 0;
    for (thread_id, item_id, revision) in pending {
        let item: Option<TextRowTuple> = conn
            .query_row(
                "SELECT type, state, payload, streams, parent_item_id FROM thread_runtime_items \
                 WHERE thread_id = ? AND item_id = ?",
                params![thread_id, item_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .ok();
        let mut text = String::new();
        if let Some((item_type, state, payload_raw, streams_raw, parent)) = item
            && parent.is_none()
            && state == "completed"
        {
            let payload: Option<Value> = payload_raw
                .as_deref()
                .and_then(|raw| serde_json::from_str(raw).ok());
            if item_type == "assistant_message" {
                let streams =
                    assembled_streams(conn, &thread_id, &item_id, streams_raw.as_deref())?;
                let stream_text = streams
                    .get("assistant_text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let payload_info = payload_texts(payload.as_ref());
                let mut displayed = if state == "completed"
                    && payload_info
                        .as_ref()
                        .is_some_and(|(_, authoritative)| *authoritative)
                {
                    let (texts, _) = payload_info.clone().unwrap_or_default();
                    joined_payload_text(&texts, true)
                } else if !stream_text.is_empty() {
                    stream_text.clone()
                } else if let Some((texts, authoritative)) = &payload_info {
                    joined_payload_text(texts, *authoritative)
                } else {
                    String::new()
                };
                if let Some(form) = payload.as_ref().and_then(|value| value.get("replyForm"))
                    && !form.is_null()
                    && (js_trim(&displayed).is_empty()
                        || js_trim(&displayed) == js_trim(&reply_form_text(form)))
                {
                    displayed = String::new();
                }
                const ELISION_PREFIX: &str = "[... poracode elided ";
                if let Some(gap) = displayed.find(ELISION_PREFIX) {
                    displayed.truncate(gap);
                } else if displayed == stream_text {
                    let elided: Option<i64> = conn
                        .query_row(
                            "SELECT elided_chars FROM thread_runtime_item_stream_state \
                             WHERE thread_id = ? AND item_id = ? AND stream = 'assistant_text'",
                            params![thread_id, item_id],
                            |row| row.get(0),
                        )
                        .ok();
                    if elided.unwrap_or(0) > 0 {
                        displayed = String::new();
                    }
                }
                text = displayed;
            } else if item_type == "user_message"
                && let Some(content) = payload
                    .as_ref()
                    .and_then(|value| value.get("content"))
                    .and_then(Value::as_array)
            {
                let parts: Vec<String> = content
                    .iter()
                    .filter(|block| block.get("kind").and_then(Value::as_str) == Some("text"))
                    .filter_map(|block| block.get("text").and_then(Value::as_str))
                    .map(str::to_string)
                    .collect();
                text = parts.join("\n");
            }
        }
        chars += text.encode_utf16().count() as i64;
        documents.push(serde_json::json!({
            "threadId": thread_id,
            "itemId": item_id,
            "revision": revision,
            "text": text,
        }));
        if chars >= 512 * 1024 {
            break;
        }
    }
    Ok(documents)
}

fn op_rebuild_search(conn: &Connection, params: &Value) -> OpResult<Value> {
    ensure_search_generation(conn)?;
    let documents: Vec<Value> = match params.get("documents") {
        Some(value) => value.as_array().cloned().unwrap_or_default(),
        None => build_search_documents(conn)?,
    };
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    for document in &documents {
        let Some(map) = document.as_object() else {
            continue;
        };
        let thread_id = text_field(map, "threadId");
        let item_id = text_field(map, "itemId");
        let revision = map.get("revision").and_then(Value::as_i64).unwrap_or(0);
        let text = text_field(map, "text");
        let current: Option<i64> = tx
            .query_row(
                "SELECT revision FROM conversation_search_pending WHERE thread_id = ? AND item_id = ?",
                params![thread_id, item_id],
                |row| row.get(0),
            )
            .ok();
        if current != Some(revision) {
            continue;
        }
        tx.execute(
            "DELETE FROM conversation_search_documents WHERE thread_id = ? AND item_id = ?",
            params![thread_id, item_id],
        )
        .map_err(sql_failed)?;
        if !js_trim(&text).is_empty() {
            tx.execute(
                "INSERT INTO conversation_search_documents(id, thread_id, item_id, text) \
                 SELECT rowid, thread_id, item_id, ? FROM thread_runtime_items \
                 WHERE thread_id = ? AND item_id = ?",
                params![text, thread_id, item_id],
            )
            .map_err(sql_failed)?;
        }
        tx.execute(
            "DELETE FROM conversation_search_pending WHERE thread_id = ? AND item_id = ?",
            params![thread_id, item_id],
        )
        .map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

// ── Remote command receipts ──────────────────────────────────────────

fn read_response(raw: &Option<String>) -> Value {
    match raw {
        None => Value::Null,
        Some(text) => serde_json::from_str(text).unwrap_or(Value::Null),
    }
}

fn op_claim_remote(conn: &Connection, params: &Value) -> OpResult<Value> {
    let command_id = req_str(params, "commandId")?;
    let route = req_str(params, "route")?;
    let principal_id = opt_str_value(params.get("principalId"));
    let request_digest = opt_str_value(params.get("requestDigest"));
    let retryable_flag = params
        .get("isCompletedResponseRetryable")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let legacy_replayable_flag = params
        .get("isLegacyCompletedResponseReplayable")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let now = now_ms(params);
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let existing: Option<TextRowTuple> = tx
        .query_row(
            "SELECT route, state, response, principal_id, request_digest \
             FROM remote_command_receipts WHERE command_id = ?",
            [&command_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .ok();
    let Some((stored_route, state, response_raw, stored_principal, stored_digest)) = existing
    else {
        tx.execute(
            "INSERT INTO remote_command_receipts \
               (command_id, route, state, response, principal_id, request_digest, created_at, updated_at) \
             VALUES (?, ?, 'in_progress', NULL, ?, ?, ?, ?)",
            params![command_id, route, principal_id, request_digest, now, now],
        )
        .map_err(sql_failed)?;
        tx.commit().map_err(sql_failed)?;
        return Ok(serde_json::json!({"state": "claimed"}));
    };
    if stored_route != route {
        return Ok(serde_json::json!({"state": "conflict"}));
    }
    let response = read_response(&response_raw);
    if stored_principal.is_some() {
        let matches = principal_id.is_some()
            && principal_id == stored_principal
            && request_digest.is_some()
            && stored_digest == request_digest;
        if !matches {
            return Ok(serde_json::json!({"state": "conflict"}));
        }
    } else if principal_id.is_some() {
        match state.as_str() {
            "completed" => {
                if retryable_flag {
                    return Ok(serde_json::json!({"state": "claimed"}));
                }
                if legacy_replayable_flag {
                    return Ok(serde_json::json!({"state": "completed", "response": response}));
                }
                return Ok(serde_json::json!({"state": "uncertain", "bound": false}));
            }
            "retryable" => return Ok(serde_json::json!({"state": "claimed"})),
            "failed" => return Ok(serde_json::json!({"state": "failed"})),
            _ => return Ok(serde_json::json!({"state": "uncertain", "bound": false})),
        }
    }
    match state.as_str() {
        "completed" => {
            if retryable_flag {
                tx.execute(
                    "UPDATE remote_command_receipts \
                     SET state = 'in_progress', response = NULL, updated_at = ? WHERE command_id = ?",
                    params![now, command_id],
                )
                .map_err(sql_failed)?;
                tx.commit().map_err(sql_failed)?;
                return Ok(serde_json::json!({"state": "claimed"}));
            }
            Ok(serde_json::json!({"state": "completed", "response": response}))
        }
        "retryable" => {
            tx.execute(
                "UPDATE remote_command_receipts \
                 SET state = 'in_progress', response = NULL, updated_at = ? WHERE command_id = ?",
                params![now, command_id],
            )
            .map_err(sql_failed)?;
            tx.commit().map_err(sql_failed)?;
            Ok(serde_json::json!({"state": "claimed"}))
        }
        "failed" => Ok(serde_json::json!({"state": "failed"})),
        "uncertain" => Ok(serde_json::json!({
            "state": "uncertain",
            "bound": stored_principal.is_some(),
        })),
        _ => Ok(serde_json::json!({"state": "in_progress"})),
    }
}

fn remote_command_id(params: &Value) -> OpResult<String> {
    req_str(params, "commandId")
}

fn op_complete_remote(conn: &Connection, params: &Value) -> OpResult<Value> {
    let command_id = remote_command_id(params)?;
    let response = params.get("response").cloned().unwrap_or(Value::Null);
    conn.execute(
        "UPDATE remote_command_receipts \
         SET state = 'completed', response = ?, updated_at = ? WHERE command_id = ?",
        params![json_string(&response), now_ms(params), command_id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_fail_remote(conn: &Connection, params: &Value) -> OpResult<Value> {
    let command_id = remote_command_id(params)?;
    conn.execute(
        "UPDATE remote_command_receipts \
         SET state = 'failed', updated_at = ? WHERE command_id = ?",
        params![now_ms(params), command_id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_mark_remote_uncertain(conn: &Connection, params: &Value) -> OpResult<Value> {
    let command_id = remote_command_id(params)?;
    conn.execute(
        "UPDATE remote_command_receipts \
         SET state = 'uncertain', updated_at = ? \
         WHERE command_id = ? AND state IN ('in_progress', 'uncertain')",
        params![now_ms(params), command_id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_reset_remote(conn: &Connection, params: &Value) -> OpResult<Value> {
    let command_id = remote_command_id(params)?;
    conn.execute(
        "UPDATE remote_command_receipts \
         SET state = 'retryable', response = NULL, updated_at = ? WHERE command_id = ?",
        params![now_ms(params), command_id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

// ── Thread fork contexts ─────────────────────────────────────────────

fn op_create_fork_context(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let version = params.get("version").and_then(Value::as_i64).unwrap_or(1);
    let content_value = req_value(params, "content")?;
    let content = match content_value {
        Value::String(text) => text.clone(),
        other => json_string(other),
    };
    conn.execute(
        "INSERT INTO thread_fork_contexts (thread_id, version, content) VALUES (?, ?, ?)",
        params![thread_id, version, content],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_ack_fork_context(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    conn.execute(
        "UPDATE thread_fork_contexts SET delivered = 1 WHERE thread_id = ?",
        [&thread_id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

// ── Thread workspace grants ──────────────────────────────────────────

fn read_grant_owner(conn: &Connection, thread_id: &str) -> OpResult<(String, i64)> {
    let row: Option<(String, i64, String, i64)> = conn
        .query_row(
            "SELECT t.workspace_owner_incarnation, t.workspace_grant_revision, \
             json_array(t.id, t.created_at, t.project_id, p.created_at, \
               p.location_kind, p.location_path, p.location_distro, p.location_linux_path, \
               p.location_unc_path, t.worktree_path, t.agent_kind, t.agent_instance_id, \
               t.presentation_mode, json_extract(t.config, '$.executionEnvironment'), \
               t.workspace_owner_incarnation, t.workspace_grant_revision) AS owner, \
             t.workspace_grants_initialized, t.additional_directories \
             FROM threads t JOIN projects p ON p.id = t.project_id WHERE t.id = ?",
            [thread_id],
            |row| {
                Ok((
                    row.get::<_, String>(0).unwrap_or_default(),
                    row.get::<_, i64>(1).unwrap_or(0),
                    row.get::<_, String>(2).unwrap_or_default(),
                    row.get::<_, i64>(3).unwrap_or(0),
                ))
            },
        )
        .ok();
    let Some((incarnation, revision, owner, initialized)) = row else {
        return Err(failed("Workspace grant owner does not exist"));
    };
    let valid_incarnation = incarnation.len() == 32
        && incarnation
            .chars()
            .all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase());
    if !valid_incarnation || (initialized != 0 && initialized != 1) {
        return Err(failed("Invalid workspace grant owner metadata"));
    }
    Ok((owner, revision))
}

fn assert_grant_owner(
    conn: &Connection,
    thread_id: &str,
    owner: &str,
    revision: i64,
) -> OpResult<()> {
    let (current_owner, current_revision) = read_grant_owner(conn, thread_id)?;
    if current_owner != owner || current_revision != revision {
        return Err(failed("Workspace grant owner or revision conflict"));
    }
    Ok(())
}

struct GrantOperation {
    thread_id: String,
    operation_token: String,
    expected_revision: i64,
    owner: String,
    candidate_json: String,
    state: String,
}

fn read_grant_operation(
    conn: &Connection,
    thread_id: &str,
    token: &str,
) -> OpResult<Option<GrantOperation>> {
    let found = conn.query_row(
        "SELECT thread_id, operation_token, expected_revision, owner_json, candidate_json, state \
         FROM thread_workspace_grant_operations WHERE thread_id = ? AND operation_token = ?",
        params![thread_id, token],
        |row| {
            Ok(GrantOperation {
                thread_id: row.get(0)?,
                operation_token: row.get(1)?,
                expected_revision: row.get(2)?,
                owner: row.get(3)?,
                candidate_json: row.get(4)?,
                state: row.get(5)?,
            })
        },
    )
    .ok();
    Ok(found)
}

fn grant_operation_json(operation: &GrantOperation, candidate: Value) -> Value {
    serde_json::json!({
        "threadId": operation.thread_id,
        "operationToken": operation.operation_token,
        "expectedRevision": operation.expected_revision,
        "owner": operation.owner,
        "candidate": candidate,
        "state": operation.state,
    })
}

fn require_grant_operation(
    conn: &Connection,
    thread_id: &str,
    token: &str,
) -> OpResult<GrantOperation> {
    read_grant_operation(conn, thread_id, token)?
        .ok_or_else(|| failed("Workspace grant operation token not found"))
}

fn op_begin_grant(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let token = req_str(params, "operationToken")?;
    if token.is_empty()
        || token.chars().count() > 128
        || !token
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ':' | '-'))
    {
        return Err(failed("Invalid workspace grant operation token."));
    }
    let expected_revision = params
        .get("expectedRevision")
        .and_then(Value::as_i64)
        .ok_or_else(|| failed("params.expectedRevision must be a number"))?;
    let owner = req_str(params, "owner")?;
    if owner.is_empty() || owner.chars().count() > 32_768 {
        return Err(failed("Invalid workspace grant owner."));
    }
    let candidate = req_value(params, "candidate")?.clone();
    if !candidate.is_array() {
        return Err(failed("params.candidate must be an array."));
    }
    let candidate_json = json_string(&candidate);
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    if let Some(existing) = read_grant_operation(&tx, &thread_id, &token)? {
        if existing.owner != owner
            || existing.expected_revision != expected_revision
            || existing.candidate_json != candidate_json
        {
            return Err(failed("Workspace grant operation token conflict"));
        }
        let existing_candidate: Value =
            serde_json::from_str(&existing.candidate_json).unwrap_or(Value::Array(vec![]));
        return Ok(grant_operation_json(&existing, existing_candidate));
    }
    assert_grant_owner(&tx, &thread_id, &owner, expected_revision)?;
    tx.execute(
        "INSERT INTO thread_workspace_grant_operations \
           (thread_id, operation_token, expected_revision, owner_json, candidate_json, state) \
         VALUES (?, ?, ?, ?, ?, 'pending')",
        params![thread_id, token, expected_revision, owner, candidate_json],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(serde_json::json!({
        "threadId": thread_id,
        "operationToken": token,
        "expectedRevision": expected_revision,
        "owner": owner,
        "candidate": candidate,
        "state": "pending",
    }))
}

fn op_mark_grant_dispatched(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let token = req_str(params, "operationToken")?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let operation = require_grant_operation(&tx, &thread_id, &token)?;
    if operation.state != "pending" {
        return Err(failed("Workspace grant operation is not pending"));
    }
    assert_grant_owner(
        &tx,
        &thread_id,
        &operation.owner,
        operation.expected_revision,
    )?;
    tx.execute(
        "UPDATE thread_workspace_grant_operations SET state = 'dispatched' \
         WHERE thread_id = ? AND operation_token = ? AND state = 'pending'",
        params![thread_id, token],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_commit_grants(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let token = req_str(params, "operationToken")?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let operation = require_grant_operation(&tx, &thread_id, &token)?;
    if operation.state != "dispatched" {
        return Err(failed("Workspace grant operation is not dispatched"));
    }
    assert_grant_owner(
        &tx,
        &thread_id,
        &operation.owner,
        operation.expected_revision,
    )?;
    let changes = tx
        .execute(
            "UPDATE threads SET additional_directories = ?, \
             workspace_grant_revision = workspace_grant_revision + 1, \
             workspace_grants_initialized = 1 \
             WHERE id = ? AND workspace_grant_revision = ?",
            params![
                operation.candidate_json,
                thread_id,
                operation.expected_revision
            ],
        )
        .map_err(sql_failed)?;
    if changes != 1 {
        return Err(failed("Workspace grant revision conflict"));
    }
    tx.execute(
        "UPDATE thread_workspace_grant_operations SET state = 'committed' \
         WHERE thread_id = ? AND operation_token = ? AND state = 'dispatched'",
        params![thread_id, token],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Number((operation.expected_revision + 1).into()))
}

fn op_settle_grant_failure(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let token = req_str(params, "operationToken")?;
    let state = req_str(params, "state")?;
    if state != "ambiguous" && state != "failed" {
        return Err(failed("Invalid workspace grant failure state."));
    }
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let operation = require_grant_operation(&tx, &thread_id, &token)?;
    if operation.state == "committed"
        || operation.state == "failed"
        || (state == "ambiguous" && operation.state != "dispatched")
    {
        return Err(failed("Invalid workspace grant failure transition"));
    }
    tx.execute(
        "UPDATE thread_workspace_grant_operations SET state = ? \
         WHERE thread_id = ? AND operation_token = ? AND state = ?",
        params![state, thread_id, token, operation.state],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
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
    fn checkpoint_claim_and_remote_receipt_round_trip() -> Result<(), String> {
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
        conn.execute(
            "INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state) \
             VALUES ('t1', 'i1', 0, 'user_message', 'completed'), ('t1', 'i2', 1, 'assistant_message', 'completed')",
            [],
        )
        .map_err(|e| e.to_string())?;
        let claimed = op(
            &conn,
            "claim_checkpoint_revert_operation",
            serde_json::json!({
                "operationKey": "op-1", "threadId": "t1", "checkpointItemId": "i1",
                "projectLocationJson": null, "configJson": null, "now": 1000
            }),
        )?;
        assert_eq!(claimed.get("kind").and_then(Value::as_str), Some("claimed"));
        assert_eq!(
            claimed.pointer("/row/numTurns").and_then(Value::as_i64),
            Some(1)
        );
        op(
            &conn,
            "update_checkpoint_revert_phases",
            serde_json::json!({"operationKey": "op-1", "update": {"outcome": "completed"}, "now": 2000}),
        )?;
        let replay = op(
            &conn,
            "claim_checkpoint_revert_operation",
            serde_json::json!({
                "operationKey": "op-1", "threadId": "t1", "checkpointItemId": "i1",
                "projectLocationJson": null, "configJson": null, "now": 3000
            }),
        )?;
        assert_eq!(replay.get("kind").and_then(Value::as_str), Some("replay"));
        let claim = op(
            &conn,
            "claim_remote_command",
            serde_json::json!({
                "commandId": "c1", "route": "/r", "principalId": "p",
                "requestDigest": "d", "now": 1000
            }),
        )?;
        assert_eq!(claim.get("state").and_then(Value::as_str), Some("claimed"));
        op(
            &conn,
            "complete_remote_command",
            serde_json::json!({"commandId": "c1", "response": {"ok": true}, "now": 2000}),
        )?;
        let completed = op(
            &conn,
            "claim_remote_command",
            serde_json::json!({
                "commandId": "c1", "route": "/r", "principalId": "p",
                "requestDigest": "d", "now": 3000
            }),
        )?;
        assert_eq!(
            completed.get("state").and_then(Value::as_str),
            Some("completed")
        );
        Ok(())
    }
}
