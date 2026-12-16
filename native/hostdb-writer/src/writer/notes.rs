//! Read revisions from the stored bytes inside the same transaction as
//! each write. Only an absent row permits a first save with a null base.
use super::{
    OpError, OpResult, failed, json_string, now_iso, obj, opt_str_value, req_str, req_value,
    sha256_hex, sql_failed,
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};

struct NotesRow {
    project_id: String,
    doc: Option<String>,
    todos: Option<String>,
    updated_at: String,
    revision: Option<String>,
}

fn read_notes_row(conn: &Connection, project_id: &str) -> OpResult<Option<NotesRow>> {
    conn.query_row(
        "SELECT project_id,doc,todos,updated_at,revision FROM project_notes WHERE project_id=?",
        [project_id],
        |row| {
            Ok(NotesRow {
                project_id: row.get(0)?,
                doc: row.get(1)?,
                todos: row.get(2)?,
                updated_at: row.get(3)?,
                revision: row.get(4)?,
            })
        },
    )
    .optional()
    .map_err(sql_failed)
}

fn require_project(conn: &Connection, id: &str) -> OpResult<()> {
    if !conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?)",
            [id],
            |r| r.get::<_, bool>(0),
        )
        .map_err(sql_failed)?
    {
        return Err(OpError::new("project_not_found", "Project not found."));
    }
    Ok(())
}

pub(crate) fn read(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "projectId")?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    if params["requireProject"] == true {
        require_project(&tx, &id)?;
    }
    let existing = read_notes_row(&tx, &id)?;
    tx.commit().map_err(sql_failed)?;
    Ok(existing.as_ref().map_or(Value::Null, notes_value))
}

fn notes_row_revision(row: &NotesRow) -> String {
    let payload = Value::Array(vec![
        row.revision.clone().map_or(Value::Null, Value::String),
        Value::String(row.updated_at.clone()),
        row.doc.clone().map_or(Value::Null, Value::String),
        row.todos.clone().map_or(Value::Null, Value::String),
    ]);
    sha256_hex(json_string(&payload).as_bytes())
}

fn notes_value(row: &NotesRow) -> Value {
    let doc = row
        .doc
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
    let todos = row
        .todos
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .filter(|value| value.is_array())
        .unwrap_or_else(|| Value::Array(vec![]));
    serde_json::json!({
        "projectId": row.project_id,
        "doc": doc.unwrap_or(Value::Null),
        "todos": todos,
        "updatedAt": row.updated_at,
        "revision": notes_row_revision(row),
    })
}

fn write_notes_row(
    conn: &Connection,
    project_id: &str,
    doc_json: Option<String>,
    todos_json: String,
    updated_at: &str,
    revision: Option<String>,
) -> OpResult<()> {
    conn.execute(
        "INSERT INTO project_notes (project_id, doc, todos, updated_at, revision)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
             doc=excluded.doc, todos=excluded.todos,
             updated_at=excluded.updated_at, revision=excluded.revision",
        params![project_id, doc_json, todos_json, updated_at, revision],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn begin_write<'a>(conn: &'a Connection, id: &str) -> OpResult<Transaction<'a>> {
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    require_project(&tx, id)?;
    Ok(tx)
}

fn notes_doc_json(doc: Option<&Value>) -> Option<String> {
    match doc {
        None | Some(Value::Null) => None,
        Some(value) => Some(json_string(value)),
    }
}

fn notes_todos_json(todos: Option<&Value>) -> String {
    match todos {
        None | Some(Value::Null) => "[]".to_string(),
        Some(value) => json_string(value),
    }
}

pub(super) fn set(conn: &Connection, params: &Value) -> OpResult<Value> {
    let notes = obj(params)?.get("notes").unwrap_or(params);
    let notes_map = notes
        .as_object()
        .ok_or_else(|| failed("notes must be an object"))?;
    let project_id = req_str(notes, "projectId")?;
    let doc_json = notes_doc_json(notes_map.get("doc"));
    let todos_json = notes_todos_json(notes_map.get("todos"));
    let updated_at = req_str(notes, "updatedAt")?;
    let tx = begin_write(conn, &project_id)?;
    if let Some(previous) = read_notes_row(&tx, &project_id)?
        && previous.revision.is_some()
    {
        if previous.doc == doc_json && previous.todos.as_deref() == Some(todos_json.as_str()) {
            return Ok(Value::Null);
        }
        return Err(OpError::new(
            "project_notes_conflict",
            "Project Notes changed. Reload the saved notes before editing again.",
        ));
    }
    write_notes_row(&tx, &project_id, doc_json, todos_json, &updated_at, None)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

pub(super) fn compare_and_set(conn: &Connection, params: &Value) -> OpResult<Value> {
    let project_id = req_str(params, "projectId")?;
    let base_revision = req_value(params, "baseRevision")?;
    let replacement_map = obj(req_value(params, "replacement")?)?;
    let updated_at_override = opt_str_value(obj(params)?.get("updatedAt"));
    let revision_override = opt_str_value(obj(params)?.get("revision"));
    let tx = begin_write(conn, &project_id)?;
    let previous = read_notes_row(&tx, &project_id)?;
    let current_revision: Option<String> = previous.as_ref().map(notes_row_revision);
    let base_matches = match (base_revision, current_revision.as_deref()) {
        (Value::Null, None) => true,
        (Value::String(base), Some(current)) => base == current,
        _ => false,
    };
    if !base_matches {
        let notes = previous.as_ref().map(notes_value).unwrap_or(Value::Null);
        return Ok(serde_json::json!({"status": "conflict", "notes": notes}));
    }
    let updated_at = updated_at_override.unwrap_or_else(now_iso);
    let revision = revision_override.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    write_notes_row(
        &tx,
        &project_id,
        notes_doc_json(replacement_map.get("doc")),
        notes_todos_json(replacement_map.get("todos")),
        &updated_at,
        Some(revision),
    )?;
    let row = read_notes_row(&tx, &project_id)?
        .ok_or_else(|| failed("Missing project notes after save."))?;
    let saved = notes_value(&row);
    tx.commit().map_err(sql_failed)?;
    Ok(json!({"status":"saved","notes":saved}))
}

#[cfg(test)]
mod tests {
    use super::super::tests::thread_fixture;
    use super::*;

    #[test]
    fn first_guarded_edit_requires_an_explicit_base() -> Result<(), String> {
        let db = thread_fixture()?;
        let missing = json!({"projectId":"p1","replacement":{"doc":"new","todos":[]}});
        assert!(compare_and_set(&db, &missing).is_err());
        assert!(read_notes_row(&db, "p1").map_err(|e| e.message)?.is_none());
        Ok(())
    }

    fn edit() -> Value {
        json!({"projectId":"p1","baseRevision":null,"replacement":{"doc":"new","todos":[]}})
    }

    #[test]
    fn unreadable_protected_row_is_never_treated_as_absent() -> Result<(), String> {
        let db = thread_fixture()?;
        db.execute_batch(
            "INSERT INTO project_notes(project_id,doc,todos,updated_at,revision)
        VALUES ('p1',X'FF','[]','old','protected')",
        )
        .map_err(|e| e.to_string())?;
        assert!(compare_and_set(&db, &edit()).is_err());
        assert!(
            set(
                &db,
                &json!({"projectId":"p1","doc":"legacy","todos":[],"updatedAt":"new"})
            )
            .is_err()
        );
        let bytes: Vec<u8> = db
            .query_row(
                "SELECT doc FROM project_notes WHERE revision='protected'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(bytes, [255]);
        Ok(())
    }

    #[test]
    fn failed_readback_rolls_back_before_reporting_success() -> Result<(), String> {
        let db = thread_fixture()?;
        db.execute_batch("CREATE TRIGGER invalidate AFTER INSERT ON project_notes BEGIN UPDATE project_notes SET doc=X'FF'; END;").map_err(|e|e.to_string())?;
        assert!(compare_and_set(&db, &edit()).is_err());
        assert!(read_notes_row(&db, "p1").map_err(|e| e.message)?.is_none());
        Ok(())
    }

    #[test]
    fn project_disappearing_before_commit_never_creates_orphan_notes() -> Result<(), String> {
        let db = thread_fixture()?;
        let missing = json!({"projectId":"gone","requireProject":true,"updatedAt":"new","replacement":{},"baseRevision":null});
        for result in [
            read(&db, &missing),
            set(&db, &missing),
            compare_and_set(&db, &missing),
        ] {
            assert!(matches!(result,Err(error) if error.code=="project_not_found"));
        }
        assert!(
            read_notes_row(&db, "gone")
                .map_err(|e| e.message)?
                .is_none()
        );
        Ok(())
    }
}
