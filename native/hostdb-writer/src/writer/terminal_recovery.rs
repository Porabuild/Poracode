//! One SQLite snapshot for the execution metadata, UTF-16 cursor, and the
//! corresponding raw-byte ledger. The two cursor units are never interchangeable.
use super::{
    EXECUTION_CUSTODY_ERROR, MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS, OpResult, ScrollbackRow,
    TERMINAL_SCROLLBACK_CHUNK_CHARS, TerminalColumnHistory, column_changes_to_json, failed,
    read_column_changes, read_generation_boundaries, read_scrollback_row, read_stored_thread,
    req_str, sql_failed, utf16le_bytes,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};

const MAX_JS_INTEGER: i64 = 9_007_199_254_740_991;

struct Metadata {
    kind: String,
    path: Option<String>,
    distro: Option<String>,
    linux: Option<String>,
    unc: Option<String>,
    worktree: Option<String>,
    status: String,
    attention: String,
    error: Option<String>,
    active: bool,
}

impl Metadata {
    fn location(&self) -> Option<Value> {
        let worktree = self.worktree.as_deref().filter(|p| !p.is_empty());
        match self.kind.as_str() {
            "windows" | "posix" => Some(json!({
                "kind": self.kind, "path": worktree.or(self.path.as_deref())?,
            })),
            "wsl" => {
                let distro = self.distro.as_deref()?;
                let linux = worktree.or(self.linux.as_deref())?;
                let unc = if worktree.is_some() {
                    let path = linux.trim_start_matches('/').replace('/', "\\");
                    format!("\\\\wsl.localhost\\{distro}\\{path}")
                } else {
                    self.unc.clone()?
                };
                Some(json!({"kind":"wsl","distro":distro,"linuxPath":linux,"uncPath":unc}))
            }
            _ => None,
        }
    }
}

fn metadata(conn: &Connection, thread: &str) -> OpResult<Option<Metadata>> {
    conn.query_row(
        "SELECT p.location_kind,p.location_path,p.location_distro,p.location_linux_path,
                p.location_unc_path,t.worktree_path,t.status,t.attention,t.error_message,
                (coalesce(t.active_turn_started_at,'') <> '' OR coalesce(t.interrupted_turn,'') = 'restart')
         FROM threads t JOIN projects p ON p.id=t.project_id WHERE t.id=?",
        [thread],
        |row| {
            Ok(Metadata {
                kind: row.get(0)?,
                path: row.get(1)?,
                distro: row.get(2)?,
                linux: row.get(3)?,
                unc: row.get(4)?,
                worktree: row.get(5)?,
                status: row.get(6)?,
                attention: row.get(7)?,
                error: row.get(8)?,
                active: row.get(9)?,
            })
        },
    )
    .optional()
    .map_err(sql_failed)
}

fn retained_bytes(conn: &Connection, id: &str, row: &ScrollbackRow) -> OpResult<Vec<u8>> {
    const LIMIT: usize = MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS as usize;
    if row.chunked == 0 {
        let units: Vec<u16> = row.transcript.encode_utf16().collect();
        return Ok(utf16le_bytes(&units[units.len().saturating_sub(LIMIT)..]));
    }
    // Pruning keeps at most one partially retained chunk before the window.
    let size = usize::try_from(row.stored_chars)
        .ok()
        .filter(|n| *n < LIMIT + TERMINAL_SCROLLBACK_CHUNK_CHARS)
        .ok_or_else(|| failed("Invalid retained terminal length."))?;
    let mut bytes = Vec::with_capacity(size * 2);
    let mut query = conn.prepare(
        "SELECT seq,chars,data FROM thread_terminal_scrollback_chunks WHERE thread_id=? ORDER BY seq",
    ).map_err(sql_failed)?;
    let mut chunks = query.query([id]).map_err(sql_failed)?;
    let mut next = None;
    while let Some(chunk) = chunks.next().map_err(sql_failed)? {
        let seq: i64 = chunk.get(0).map_err(sql_failed)?;
        let chars = usize::from(chunk.get::<_, u16>(1).map_err(sql_failed)?);
        let data = chunk
            .get_ref(2)
            .map_err(sql_failed)?
            .as_blob()
            .map_err(|_| failed("Invalid terminal chunk encoding."))?;
        if seq < 0
            || seq == i64::MAX
            || next.is_some_and(|v| v != seq)
            || !(1..=TERMINAL_SCROLLBACK_CHUNK_CHARS).contains(&chars)
            || data.len() != chars * 2
            || bytes.len() + data.len() > size * 2
        {
            return Err(failed("Invalid terminal recovery chunk."));
        }
        bytes.extend_from_slice(data);
        next = Some(seq + 1);
    }
    if next.unwrap_or(0) != row.next_seq || bytes.len() != size * 2 {
        return Err(failed("Incomplete terminal recovery window."));
    }
    let skip = bytes.len().saturating_sub(LIMIT * 2);
    if skip != 0 {
        bytes.drain(..skip);
    }
    Ok(bytes)
}

fn ledger(conn: &Connection, id: &str, execution: &str) -> OpResult<Option<Value>> {
    let latest = conn
        .query_row(
            "SELECT scope_key, root_id, stream_generation_id, committed_high_water_byte
         FROM thread_terminal_stream_ledger
         WHERE execution_generation_id=? ORDER BY rowid DESC LIMIT 1",
            [execution],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()
        .map_err(sql_failed)?;
    let Some((scope, root, generation, offset)) = latest else {
        return Ok(None);
    };
    if scope != id
        || root.is_empty()
        || generation.is_empty()
        || !(0..=MAX_JS_INTEGER).contains(&offset)
    {
        return Err(failed(
            "Invalid terminal recovery ledger identity or offset.",
        ));
    }
    Ok(Some(
        json!({"rootId":root,"streamGenerationId":generation,"highWaterByte":offset}),
    ))
}

fn add_boundaries(target: &mut Value, row: &ScrollbackRow, from: i64, to: i64) {
    let boundaries: Vec<_> = read_generation_boundaries(row.generation_boundaries.as_deref())
        .into_iter()
        .filter(|boundary| {
            boundary
                .get("fromCursor")
                .and_then(Value::as_i64)
                .is_some_and(|cursor| (from..=to).contains(&cursor))
        })
        .collect();
    if !boundaries.is_empty() {
        target["generationBoundaries"] = json!(boundaries);
    }
}

/// Exited terminals, including GUI threads with historical PTY output, have
/// no live generation. A cleared thread gets an empty baseline. Only a
/// missing thread is a watch miss.
pub(super) fn baseline(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "threadId")?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    // Missing and malformed cursors both give a replace-only watch the
    // empty origin. Executor recovery must instead reject malformed cursors.
    let valid = tx
        .query_row(
            "SELECT typeof(s.output_length)='integer' AND s.output_length BETWEEN 0 AND ?
         FROM threads t LEFT JOIN thread_terminal_scrollback s ON t.id=s.thread_id WHERE t.id=?",
            rusqlite::params![MAX_JS_INTEGER, id],
            |row| row.get::<_, bool>(0),
        )
        .optional()
        .map_err(sql_failed)?;
    let Some(valid) = valid else {
        return Ok(Value::Null);
    };
    let mut result = json!({"threadId":id, "utf16le":"", "fromCursor":0, "toCursor":0});
    if valid && let Some(row) = read_scrollback_row(&tx, &id)? {
        let bytes = retained_bytes(&tx, &id, &row)?;
        let to = row.output_length;
        let units = to.min((bytes.len() / 2) as i64);
        let from = to - units;
        result["fromCursor"] = from.into();
        result["toCursor"] = to.into();
        result["utf16le"] = STANDARD
            .encode(&bytes[bytes.len() - units as usize * 2..])
            .into();
        add_boundaries(&mut result, &row, from, to);
        let changes = read_column_changes(row.column_changes.as_deref(), to);
        let mut history = TerminalColumnHistory::new();
        history.record_changes(from, to, &changes);
        let clipped = history.snapshot(from, to);
        if clipped.iter().any(|change| change.columns.is_some()) {
            result["columnChanges"] = column_changes_to_json(&clipped);
        }
    }
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

pub(super) fn read(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "threadId")?;
    let execution = req_str(params, "executionGenerationId")?;
    if id.is_empty() || execution.is_empty() {
        return Err(failed("Missing terminal recovery identity."));
    }
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let Some(thread) = read_stored_thread(&tx, &id)? else {
        return Ok(Value::Null);
    };
    if thread.presentation_mode == "gui" {
        return Ok(Value::Null);
    }
    let Some(meta) = metadata(&tx, &id)? else {
        return Ok(Value::Null);
    };
    let Some(location) = meta.location() else {
        return Ok(Value::Null);
    };
    let config = crate::reader::project_selection_binding(
        serde_json::from_str(&thread.config)
            .map_err(|_| failed("Invalid terminal thread configuration."))?,
    );
    if meta.kind == "windows" && config["executionEnvironment"]["kind"] == "wsl" {
        return Ok(Value::Null);
    }
    let fenced = meta.status == "error" && meta.error.as_deref() == Some(EXECUTION_CUSTODY_ERROR);
    let (status, attention) = match (fenced, meta.active) {
        (true, true) => ("working", "working"),
        (true, false) => ("idle", "none"),
        _ => (meta.status.as_str(), meta.attention.as_str()),
    };
    let mut session = json!({
        "threadId":id,"agentKind":thread.agent_kind,"config":config,"projectLocation":location,
        "status":status,"attention":attention,"canResumeWithConfig":thread.can_resume_with_config==1,
        "outputLength":0
    });
    if let Some(raw) = thread.session_ref.filter(|s| !s.is_empty()) {
        let reference: Value = serde_json::from_str(&raw)
            .map_err(|_| failed("Invalid terminal session reference."))?;
        if !reference.is_null() {
            session["sessionRef"] = reference;
        }
    }
    let mut result = json!({});
    let bytes = if let Some(row) = read_scrollback_row(&tx, &id)? {
        let bytes = retained_bytes(&tx, &id, &row)?;
        let units = (bytes.len() / 2) as i64;
        if !(units..=MAX_JS_INTEGER).contains(&row.output_length) {
            return Err(failed("Invalid terminal output cursor."));
        }
        session["outputLength"] = row.output_length.into();
        add_boundaries(
            &mut session,
            &row,
            row.output_length - units,
            row.output_length,
        );
        if let Some(mark) = ledger(&tx, &id, &execution)? {
            result["ledger"] = mark;
        }
        bytes
    } else {
        // An older host’s clear can leave a prior generation's ledger. No history means
        // no continuity proof. Force a fresh replay from the executor.
        Vec::new()
    };
    tx.commit().map_err(sql_failed)?;
    result["session"] = session;
    // A retained window may begin in the middle of a surrogate pair.
    result["utf16le"] = STANDARD.encode(bytes).into();
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::writer::{execute_op, tests::thread_fixture};

    fn setup() -> Result<Connection, String> {
        let db = thread_fixture()?;
        db.execute("UPDATE threads SET presentation_mode='terminal'", [])
            .map_err(|e| e.to_string())?;
        Ok(db)
    }
    fn snapshot(db: &Connection) -> Result<Value, String> {
        execute_op(
            db,
            "read_terminal_recovery",
            &json!({"threadId":"t1","executionGenerationId":"e1"}),
        )
        .map_err(|e| e.message)
    }
    fn seed(db: &Connection) -> Result<(), String> {
        execute_op(db,"append_thread_terminal_output_v2",&json!({
            "threadId":"t1","data":"X🌐","outputLength":3,
            "streamCommit":{"executionGenerationId":"e1","scopeKey":"t1","rootId":"r1","streamGenerationId":"s1","highWaterByte":5}
        })).map_err(|e|e.message)?;
        Ok(())
    }

    #[test]
    fn terminal_recovery_returns_metadata_history_and_matching_ledger() -> Result<(), String> {
        let db = setup()?;
        seed(&db)?;
        db.execute("UPDATE threads SET status='error',attention='error',error_message=?,interrupted_turn='restart',worktree_path='/other'",[EXECUTION_CUSTODY_ERROR]).map_err(|e|e.to_string())?;
        db.execute(
            "UPDATE thread_terminal_scrollback SET generation_boundaries=?",
            [r#"[{"generation":"s1","fromCursor":1},{"generation":"future","fromCursor":4}]"#],
        )
        .map_err(|e| e.to_string())?;
        let value = snapshot(&db)?;
        assert_eq!(
            value["session"]["projectLocation"],
            json!({"kind":"posix","path":"/other"})
        );
        assert_eq!(value["session"]["status"], "working");
        assert_eq!(value["session"]["attention"], "working");
        assert_eq!(value["session"]["outputLength"], 3);
        assert_eq!(
            value["session"]["generationBoundaries"],
            json!([{"generation":"s1","fromCursor":1}])
        );
        assert_eq!(
            value["utf16le"],
            STANDARD.encode(utf16le_bytes(&[88, 0xd83c, 0xdf10]))
        );
        assert_eq!(
            value["ledger"],
            json!({"highWaterByte":5,"streamGenerationId":"s1","rootId":"r1"})
        );
        db.execute(
            "INSERT INTO thread_terminal_stream_ledger VALUES ('e1','s2','t1','r1',1,1,'now')",
            [],
        )
        .map_err(|e| e.to_string())?;
        assert_eq!(snapshot(&db)?["ledger"]["highWaterByte"], 1);
        db.execute("DELETE FROM thread_terminal_scrollback", [])
            .map_err(|e| e.to_string())?;
        let cleared = snapshot(&db)?;
        assert!(cleared.get("ledger").is_none());
        assert_eq!(cleared["utf16le"], "");
        Ok(())
    }

    #[test]
    fn terminal_reset_is_atomic_scoped_and_does_not_reuse_an_old_ledger() -> Result<(), String> {
        let db = setup()?;
        seed(&db)?;
        db.execute_batch(
            "INSERT INTO thread_terminal_stream_ledger VALUES ('other','s2','t2','r1',3,1,'now');
          CREATE TRIGGER fail_clear BEFORE DELETE ON thread_terminal_stream_ledger
          BEGIN SELECT RAISE(ABORT,'injected failure'); END;",
        )
        .map_err(|e| e.to_string())?;
        let before = snapshot(&db)?;
        let clear = || {
            execute_op(
                &db,
                "clear_thread_terminal_scrollback_v2",
                &json!({"threadId":"t1"}),
            )
        };
        assert!(clear().is_err());
        assert_eq!(snapshot(&db)?, before);
        db.execute_batch("DROP TRIGGER fail_clear")
            .map_err(|e| e.to_string())?;
        assert_eq!(clear().map_err(|e| e.message)?, true);
        assert_eq!(watch(&db, "t1")?["toCursor"], 0);
        execute_op(
            &db,
            "append_thread_terminal_output_v2",
            &json!({
               "threadId":"t1","data":"new","outputLength":3
            }),
        )
        .map_err(|e| e.message)?;
        let replacement = snapshot(&db)?;
        assert_eq!(replacement["session"]["outputLength"], 3);
        assert!(replacement.get("ledger").is_none());
        assert!(ledger(&db, "t2", "other").map_err(|e| e.message)?.is_some());
        Ok(())
    }

    #[test]
    fn terminal_recovery_rejects_mismatched_identity_or_damaged_tail() -> Result<(), String> {
        let db = setup()?;
        seed(&db)?;
        db.execute(
            "UPDATE thread_terminal_stream_ledger SET scope_key='other'",
            [],
        )
        .map_err(|e| e.to_string())?;
        assert!(snapshot(&db).is_err());
        db.execute("DELETE FROM thread_terminal_stream_ledger", [])
            .map_err(|e| e.to_string())?;
        db.execute("DELETE FROM thread_terminal_scrollback_chunks", [])
            .map_err(|e| e.to_string())?;
        assert!(snapshot(&db).is_err());
        Ok(())
    }
    fn watch(db: &Connection, thread: &str) -> Result<Value, String> {
        execute_op(db, "read_terminal_baseline", &json!({"threadId": thread}))
            .map_err(|e| e.message)
    }

    #[test]
    fn terminal_watch_distinguishes_absent_cleared_and_legacy_gui_rows() -> Result<(), String> {
        let db = setup()?;
        assert!(watch(&db, "absent")?.is_null());
        let empty = json!({"threadId":"t1","utf16le":"","fromCursor":0,"toCursor":0});
        assert_eq!(watch(&db, "t1")?, empty);
        db.execute_batch(r#"UPDATE threads SET presentation_mode='gui';
            INSERT INTO thread_terminal_scrollback(thread_id, transcript, output_length, column_changes,generation_boundaries)
            VALUES('t1','🌐ok',100,'{"toCursor":100,"changes":[{"fromCursor":92,"columns":48},{"fromCursor":98,"columns":100}]}',
                   '[{"fromCursor":95,"generation":"old"},{"fromCursor":100,"generation":"new"}]')"#)
            .map_err(|e|e.to_string())?;
        let value = watch(&db, "t1")?;
        assert_eq!(value["fromCursor"], 96);
        assert_eq!(value["toCursor"], 100);
        assert_eq!(
            value["columnChanges"],
            json!([{"fromCursor":96,"columns":48},{"fromCursor":98,"columns":100}])
        );
        assert_eq!(
            value["generationBoundaries"],
            json!([{"fromCursor":100,"generation":"new"}])
        );
        db.execute("UPDATE thread_terminal_scrollback SET output_length=3", [])
            .map_err(|e| e.to_string())?;
        let clipped = watch(&db, "t1")?;
        assert_eq!(
            clipped["utf16le"],
            STANDARD.encode(utf16le_bytes(&[0xdf10, 111, 107]))
        );
        assert!(clipped.get("columnChanges").is_none());
        for cursor in [4.7, f64::INFINITY, f64::NEG_INFINITY] {
            db.execute(
                "UPDATE thread_terminal_scrollback SET output_length=?",
                [cursor],
            )
            .map_err(|e| e.to_string())?;
            assert_eq!(watch(&db, "t1")?, empty);
        }
        for cursor in [0, -1, MAX_JS_INTEGER + 1] {
            db.execute(
                "UPDATE thread_terminal_scrollback SET output_length=?",
                [cursor],
            )
            .map_err(|e| e.to_string())?;
            assert_eq!(watch(&db, "t1")?, empty);
        }
        Ok(())
    }

    #[test]
    fn terminal_watch_and_recovery_preserve_a_split_surrogate_at_the_window_edge()
    -> Result<(), String> {
        let db = setup()?;
        let limit = MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS as usize;
        let data = format!("🌐{}", "x".repeat(limit - 1));
        execute_op(
            &db,
            "append_thread_terminal_output_v2",
            &json!({"threadId":"t1","data":data,"outputLength":limit+1}),
        )
        .map_err(|e| e.message)?;
        let value = watch(&db, "t1")?;
        assert_eq!(value["fromCursor"], 1);
        assert_eq!(value["toCursor"], limit + 1);
        assert_eq!(value["utf16le"], snapshot(&db)?["utf16le"]);
        let bytes = STANDARD
            .decode(value["utf16le"].as_str().ok_or("missing bytes")?)
            .map_err(|e| e.to_string())?;
        assert_eq!(bytes.len(), 2 * limit);
        assert_eq!(&bytes[..2], &0xdf10u16.to_le_bytes());
        Ok(())
    }

    #[test]
    fn terminal_recovery_uses_persisted_location_and_presentation() -> Result<(), String> {
        let db = setup()?;
        db.execute_batch("UPDATE projects SET location_kind='wsl', location_distro='Ubuntu',location_linux_path='/home',location_unc_path='unc';
             UPDATE threads SET worktree_path='/tmp/w tree'").map_err(|e|e.to_string())?;
        assert_eq!(
            snapshot(&db)?["session"]["projectLocation"],
            json!({"kind":"wsl","distro":"Ubuntu","linuxPath":"/tmp/w tree","uncPath":r"\\wsl.localhost\Ubuntu\tmp\w tree"})
        );
        db.execute_batch(
            r#"UPDATE projects SET location_kind='windows';
            UPDATE threads SET config='{"executionEnvironment":{"kind":"wsl"}}'"#,
        )
        .map_err(|e| e.to_string())?;
        assert!(snapshot(&db)?.is_null());
        db.execute("UPDATE threads SET config='{}',presentation_mode='gui'", [])
            .map_err(|e| e.to_string())?;
        assert!(snapshot(&db)?.is_null());
        Ok(())
    }
}
