//! Shared persisted-format registry for export and managed reads.
//! Selection is pinned to the proved origin and the original SQLite snapshot.
use super::{Connection, ExportResult, JVal, jval_string, parse_jval, sql_failed};
use rusqlite::params;
use serde_json::Value;

mod codex;

fn applies(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    item_type: &str,
    units: i64,
) -> ExportResult<bool> {
    if !codex::accepts(item_type, units) {
        return Ok(false);
    }
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM thread_runtime_item_payload_origins o
         JOIN thread_runtime_items i ON i.thread_id = o.thread_id AND i.item_id = o.item_id
         WHERE o.thread_id = ? AND o.item_id = ? AND o.format_owner_key = ?
           AND o.origin_format_version = 1 AND i.type = ?
           AND NOT EXISTS (SELECT 1 FROM thread_runtime_item_stream_state s
             WHERE s.thread_id = o.thread_id AND s.item_id = o.item_id AND s.elided_chars > 0))",
    )
    .map_err(sql_failed)?
    .query_row(
        params![thread_id, item_id, codex::OWNER, item_type],
        |row| row.get(0),
    )
    .map_err(sql_failed)
}

pub(crate) fn expansion(
    conn: &Connection,
    thread: &str,
    id: &str,
    item_type: &str,
) -> ExportResult<i64> {
    Ok(if applies(conn, thread, id, item_type, 0)? {
        codex::WIRE_EXPANSION
    } else {
        0
    })
}

pub(crate) fn metadata_bytes(
    conn: &Connection,
    thread_id: &str,
    newest_limit: Option<i64>,
) -> rusqlite::Result<i64> {
    if newest_limit == Some(0) {
        return Ok(0);
    }
    let selection = if newest_limit.is_some() {
        " AND o.item_id IN (SELECT item_id FROM thread_runtime_items WHERE thread_id = ?1 ORDER BY position DESC LIMIT ?4)"
    } else {
        ""
    };
    let sql = format!("SELECT COALESCE(SUM(length(CAST(o.item_id AS BLOB)) + length(CAST(o.format_owner_key AS BLOB))),0)
        FROM thread_runtime_item_payload_origins o JOIN thread_runtime_items i ON i.thread_id = o.thread_id AND i.item_id = o.item_id
        WHERE o.thread_id = ?1 AND o.format_owner_key = ?2 AND o.origin_format_version = 1 AND i.type = ?3 {selection}
        AND NOT EXISTS (SELECT 1 FROM thread_runtime_item_stream_state s
            WHERE s.thread_id = o.thread_id AND s.item_id = o.item_id AND s.elided_chars > 0)");
    match newest_limit {
        Some(limit) => conn.query_row(
            &sql,
            params![thread_id, codex::OWNER, codex::ITEM_TYPE, limit],
            |row| row.get(0),
        ),
        None => conn.query_row(
            &sql,
            params![thread_id, codex::OWNER, codex::ITEM_TYPE],
            |row| row.get(0),
        ),
    }
}

pub(super) fn project_payload(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    item_type: &str,
    payload: JVal,
    effective_len: i64,
) -> ExportResult<JVal> {
    if applies(conn, thread_id, item_id, item_type, effective_len)? {
        return Ok(codex::normalize(&payload, effective_len).unwrap_or(payload));
    }
    Ok(payload)
}

pub(crate) fn project_for_read(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    item_type: &str,
    payload: &mut Value,
    raw: &str,
    delta: i64,
) -> ExportResult<()> {
    if item_type != codex::ITEM_TYPE {
        return Ok(());
    }
    let units = (raw.encode_utf16().count() as i64 + delta).max(0);
    if !applies(conn, thread_id, item_id, item_type, units)? {
        return Ok(());
    }
    // Only proved matching rows need the lossless UTF-16 projection codec.
    if let Some(original) = parse_jval(&crate::js_json::json_string(payload))
        && let Some(next) = codex::normalize(&original, units)
    {
        *payload = serde_json::from_str(&jval_string(&next))
            .map_err(|e| super::ExportError::failed(e.to_string()))?;
    }
    Ok(())
}
