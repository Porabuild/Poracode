//! Resolve final catalog membership, capture eligible memory and apply the mirror atomically.
use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{
    OpResult, ThreadUpsertOptions, failed, now_ms, req_str, run_project_upsert, run_thread_upsert,
    sql_failed,
};
use crate::migrations::transforms::{
    dedupe_projects, project_identity_key, rehome_project_references, remap_project_view,
    row_to_project_value, select_star_rows,
};
use crate::reader::is_recognized_selection_binding;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectRow {
    project: Value,
    sort_order: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadRow {
    thread: Value,
    sort_order: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Changes {
    projects: Vec<ProjectRow>,
    threads: Vec<ThreadRow>,
    deleted_project_ids: Vec<String>,
    deleted_thread_ids: Vec<String>,
    project_order: Option<Vec<String>>,
    thread_order: Option<Vec<String>>,
    view_json: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    projects: Vec<Value>,
    threads: Vec<Value>,
    view_json: String,
}

#[derive(Default)]
struct Repair {
    duplicates: Vec<(String, String)>,
    recovered_threads: Vec<String>,
}

pub(super) fn guard_selection(conn: &Connection, sql: &str, id: &str) -> OpResult<()> {
    let stored: Option<String> = conn
        .query_row(sql, [id], |row| row.get(0))
        .optional()
        .map_err(sql_failed)?
        .flatten();
    if let Some(raw) = stored {
        guard_json(&raw)?;
    }
    Ok(())
}

pub(super) fn guard_json(raw: &str) -> OpResult<()> {
    let value: Value = serde_json::from_str(raw).map_err(|e| failed(e.to_string()))?;
    guard_incoming(Some(&value))
}

pub(super) fn guard_incoming(value: Option<&Value>) -> OpResult<()> {
    if value
        .and_then(|v| v.get("selectionBinding"))
        .is_some_and(|binding| !is_recognized_selection_binding(binding))
    {
        return Err(failed(
            "These model settings contain unsupported selection data. Update the app before changing them.",
        ));
    }
    Ok(())
}

fn snapshot_changes(conn: &Connection, snapshot: Snapshot) -> OpResult<(Changes, Repair)> {
    let insensitive = cfg!(target_os = "macos");
    let mut projects = Vec::with_capacity(snapshot.projects.len());
    let mut supplied = HashSet::new();
    let mut identities = HashSet::new();
    for project in snapshot.projects {
        supplied.insert(req_str(&project, "id")?);
        let Value::Object(map) = project else {
            return Err(failed("Invalid project"));
        };
        identities.insert(project_identity_key(&map, insensitive));
        projects.push(map);
    }
    // Recover omitted ids only for folders the renderer still owns. Including
    // older copies of supplied ids would restore deliberately cleared settings.
    let mut existing = Vec::new();
    for row in select_star_rows(conn, "SELECT * FROM projects").map_err(failed)? {
        let project = row_to_project_value(&row);
        let id = project
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| failed("Missing stored project id"))?
            .to_owned();
        if !supplied.contains(&id)
            && identities.contains(&project_identity_key(&project, insensitive))
        {
            projects.push(project);
        }
        existing.push(id);
    }
    let (unique, duplicates) = dedupe_projects(&projects, insensitive);
    let remap: HashMap<_, _> = duplicates.iter().cloned().collect();
    let projects: Vec<_> = unique
        .into_iter()
        .enumerate()
        .map(|(i, p)| ProjectRow {
            project: Value::Object(p),
            sort_order: i as i64,
        })
        .collect();
    let kept = projects
        .iter()
        .map(|p| req_str(&p.project, "id"))
        .collect::<OpResult<HashSet<_>>>()?;
    let mut threads = Vec::with_capacity(snapshot.threads.len());
    let mut mirrored = HashSet::new();
    for (i, mut thread) in snapshot.threads.into_iter().enumerate() {
        mirrored.insert(req_str(&thread, "id")?);
        if let Some(target) = remap.get(&req_str(&thread, "projectId")?) {
            thread["projectId"] = Value::String(target.clone());
        }
        threads.push(ThreadRow {
            thread,
            sort_order: i as i64,
        });
    }
    let mut recovered_threads = Vec::new();
    let mut deleted_thread_ids = Vec::new();
    let mut stmt = conn.prepare("SELECT t.id, t.project_id, m.thread_id IS NOT NULL FROM threads t LEFT JOIN main_created_threads m ON t.id = m.thread_id").map_err(sql_failed)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, bool>(2)?,
            ))
        })
        .map_err(sql_failed)?;
    for row in rows {
        let (id, project, unmirrored) = row.map_err(sql_failed)?;
        if mirrored.contains(&id) {
            continue;
        }
        if remap.contains_key(&project) || (kept.contains(&project) && !supplied.contains(&project))
        {
            recovered_threads.push(id);
        } else if !kept.contains(&project) || !unmirrored {
            deleted_thread_ids.push(id);
        }
    }
    let mut view_json = snapshot.view_json;
    if !remap.is_empty()
        && let Ok(view) = serde_json::from_str(&view_json)
    {
        view_json = remap_project_view(&view, &remap).to_string();
    }
    Ok((
        Changes {
            projects,
            threads,
            view_json,
            deleted_project_ids: existing
                .into_iter()
                .filter(|id| !kept.contains(id))
                .collect(),
            deleted_thread_ids,
            project_order: None,
            thread_order: None,
        },
        Repair {
            duplicates,
            recovered_threads,
        },
    ))
}

fn reindex(conn: &Connection, sql: &str, order: Option<Vec<String>>) -> OpResult<()> {
    if let Some(ids) = order {
        let mut stmt = conn.prepare(sql).map_err(sql_failed)?;
        for (index, id) in ids.into_iter().enumerate() {
            stmt.execute(params![index as i64, id])
                .map_err(sql_failed)?;
        }
    }
    Ok(())
}

fn running(conn: &Connection, ids: &str) -> OpResult<(Vec<String>, Vec<String>)> {
    let mut blocked = Vec::<String>::new();
    let mut keys = Vec::<String>::new();
    {
        let mut query = conn
            .prepare(
                "SELECT thread_id, operation_key FROM checkpoint_revert_operations
            WHERE outcome='running' AND thread_id IN (SELECT value FROM json_each(?))
            ORDER BY thread_id,operation_key",
            )
            .map_err(sql_failed)?;
        let rows = query
            .query_map([ids], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(sql_failed)?;
        for row in rows {
            let (thread, key) = row.map_err(sql_failed)?;
            if blocked.last() != Some(&thread) {
                blocked.push(thread);
            }
            keys.push(key);
        }
    }
    Ok((blocked, keys))
}

pub(super) fn admission(conn: &Connection, input: &Value) -> OpResult<Value> {
    let ids = input["threadIds"]
        .as_array()
        .filter(|ids| ids.iter().all(Value::is_string))
        .ok_or_else(|| failed("Expected thread IDs"))?;
    let ids = serde_json::to_string(ids).map_err(|e| failed(e.to_string()))?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let (blocked, keys) = running(&tx, &ids)?;
    let unresolved=input["workspace"]==true && tx.query_row("SELECT EXISTS(SELECT 1 FROM thread_workspace_grant_operations WHERE thread_id IN (SELECT value FROM json_each(?)) AND state IN ('pending','dispatched','ambiguous'))",[ids],|r|r.get::<_,bool>(0)).map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(json!({"threadIds":blocked,"operationKeys":keys,"unresolved":unresolved}))
}

pub(super) enum Target {
    Project(String),
    Thread(String),
}

// Explicit deletes must refuse an active checkpoint revert. A renderer
// mirror instead reconciles a previously accepted snapshot (see sync).
pub(super) fn delete(
    conn: &Connection,
    input: &Value,
    target: Target,
    reviewed: bool,
) -> OpResult<Value> {
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let deleted = match &target {
        Target::Thread(id) => {
            if let Some(guard) = input.get("housekeeping") {
                super::housekeeping::check_purge(&tx, id, guard)?;
            }
            vec![id.clone()]
        }
        Target::Project(id) => {
            let mut query = tx
                .prepare("SELECT id FROM threads WHERE project_id=? ORDER BY id")
                .map_err(sql_failed)?;
            query
                .query_map([id], |row| row.get::<_, String>(0))
                .map_err(sql_failed)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(sql_failed)?
        }
    };
    let ids = serde_json::to_string(&deleted).map_err(|e| failed(e.to_string()))?;
    let (blocked, keys) = running(&tx, &ids)?;
    if !blocked.is_empty() {
        if !reviewed {
            return Err(super::OpError::new(
                "CHECKPOINT_REVERT_ACTIVE",
                "Complete the running checkpoint revert before deleting.",
            ));
        }
        return Ok(json!({"blockedIds":blocked,"operationKeys":keys}));
    }
    if reviewed {
        super::cluster3::spool_deletions(&tx, input, &deleted)?;
    }
    match target {
        Target::Thread(id) => {
            tx.execute("DELETE FROM threads WHERE id = ?", [id])
                .map_err(sql_failed)?;
        }
        Target::Project(id) => {
            tx.execute("DELETE FROM projects WHERE id = ?", [&id])
                .map_err(sql_failed)?;
            tx.execute("DELETE FROM project_notes WHERE project_id = ?", [id])
                .map_err(sql_failed)?;
        }
    }
    tx.commit().map_err(sql_failed)?;
    Ok(if reviewed {
        json!({"deletedIds":deleted})
    } else {
        Value::Null
    })
}

pub(super) fn sync(conn: &Connection, input: &Value, full: bool) -> OpResult<Value> {
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let decode_error = |e: serde_json::Error| failed(e.to_string());
    let (changes, repair) = if full {
        snapshot_changes(&tx, Snapshot::deserialize(input).map_err(decode_error)?)?
    } else {
        (
            Changes::deserialize(input).map_err(decode_error)?,
            Repair::default(),
        )
    };
    // Check original rows before a cascade could erase unsupported metadata.
    let project_sql = "SELECT last_draft_config FROM projects WHERE id = ?";
    for row in &changes.projects {
        guard_selection(&tx, project_sql, &req_str(&row.project, "id")?)?;
    }
    for (id, _) in &repair.duplicates {
        guard_selection(&tx, project_sql, id)?;
    }
    for row in &changes.threads {
        guard_selection(
            &tx,
            "SELECT config FROM threads WHERE id = ?",
            &req_str(&row.thread, "id")?,
        )?;
    }
    let mut deleted = changes.deleted_thread_ids.clone();
    let mut seen: HashSet<_> = deleted.iter().cloned().collect();
    let rehomed: HashSet<_> = repair.duplicates.iter().map(|(id, _)| id).collect();
    for id in &changes.deleted_project_ids {
        if rehomed.contains(id) {
            continue;
        }
        let mut stmt = tx
            .prepare("SELECT id FROM threads WHERE project_id = ?")
            .map_err(sql_failed)?;
        let rows = stmt
            .query_map([id], |r| r.get::<_, String>(0))
            .map_err(sql_failed)?;
        for row in rows {
            let thread = row.map_err(sql_failed)?;
            if seen.insert(thread.clone()) {
                deleted.push(thread);
            }
        }
    }
    super::cluster3::spool_deletions(&tx, input, &deleted)?;

    let write_projects = || -> OpResult<()> {
        for row in &changes.projects {
            run_project_upsert(&tx, &row.project, row.sort_order)?;
        }
        Ok(())
    };
    if full {
        write_projects()?;
        if !repair.duplicates.is_empty() {
            rehome_project_references(&tx, &repair.duplicates).map_err(failed)?;
        }
    }
    for id in &changes.deleted_project_ids {
        tx.execute("DELETE FROM projects WHERE id = ?", [id])
            .map_err(sql_failed)?;
        tx.execute("DELETE FROM project_notes WHERE project_id = ?", [id])
            .map_err(sql_failed)?;
    }
    if !full {
        write_projects()?;
    }
    let now = now_ms();
    for id in &changes.deleted_thread_ids {
        tx.execute("DELETE FROM threads WHERE id = ?", [id])
            .map_err(sql_failed)?;
        tx.execute("DELETE FROM main_created_threads WHERE thread_id = ?", [id])
            .map_err(sql_failed)?;
        tx.execute("UPDATE checkpoint_revert_operations SET outcome = 'ambiguous', updated_at = ? WHERE thread_id = ? AND outcome = 'running'", params![now, id]).map_err(sql_failed)?;
    }
    let options = ThreadUpsertOptions {
        runtime_owner: Some("replica".into()),
        write_thread_status_source: false,
        write_error_message: false,
    };
    for row in &changes.threads {
        run_thread_upsert(&tx, &row.thread, row.sort_order, &options)?;
        tx.execute(
            "DELETE FROM main_created_threads WHERE thread_id = ?",
            [req_str(&row.thread, "id")?],
        )
        .map_err(sql_failed)?;
    }
    for id in repair.recovered_threads {
        tx.execute(
            "INSERT OR IGNORE INTO main_created_threads (thread_id) VALUES (?)",
            [id],
        )
        .map_err(sql_failed)?;
    }
    reindex(
        &tx,
        "UPDATE projects SET sort_order = ? WHERE id = ?",
        changes.project_order,
    )?;
    reindex(
        &tx,
        "UPDATE threads SET sort_order = ? WHERE id = ?",
        changes.thread_order,
    )?;
    tx.execute("INSERT INTO app_state (key,value) VALUES ('view',?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [changes.view_json]).map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(json!({"deletedIds": deleted,"repaired":!repair.duplicates.is_empty()}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::run_database_migrations;
    use crate::writer::execute_op;

    fn project(id: &str, year: u16) -> Value {
        json!({"id":id,"name":id,"location":{"kind":"posix","path":"/repo"},"createdAt":format!("{year}-01-01T00:00:00.000Z")})
    }

    fn thread(id: &str) -> Value {
        json!({"id":id,"projectId":"p","title":"title","agentKind":"claude","config":{"model":"m"},"status":"inactive","attention":"none","createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"})
    }

    fn seed() -> Result<Connection, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| e.to_string())?;
        conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
            .map_err(|e| e.to_string())?;
        run_database_migrations(&conn, 0)?;
        run(
            &conn,
            "sync_all",
            json!({"projects":[project("p",2026)],"threads":[thread("t")],"viewJson":"first"}),
        )?;
        Ok(conn)
    }

    fn run(conn: &Connection, name: &str, input: Value) -> Result<Value, String> {
        execute_op(conn, name, &input).map_err(|e| e.message)
    }

    fn scalar(conn: &Connection, sql: &str) -> Result<String, String> {
        conn.query_row(sql, [], |r| r.get(0))
            .map_err(|e| e.to_string())
    }

    #[test]
    fn explicit_delete_rechecks_journal_and_cascade_in_transaction() -> Result<(), String> {
        let conn = seed()?;
        let op = "delete_project_reviewed";
        let input = json!({"projectId":"p"});
        run(&conn, "upsert_thread", json!({"thread":thread("late")}))?;
        conn.execute_batch("INSERT INTO checkpoint_revert_operations (operation_key,thread_id,checkpoint_item_id,num_turns,provider_phase,files_phase,truncate_phase,outcome,created_at,updated_at) VALUES ('key','late','item',1,'pending','pending','pending','running',1,1)").map_err(|e|e.to_string())?;
        let blocked = json!({"blockedIds":["late"],"operationKeys":["key"]});
        assert_eq!(run(&conn, op, input.clone())?, blocked);
        assert_eq!(
            run(&conn, "delete_thread_reviewed", json!({"threadId":"late"}))?,
            blocked
        );
        assert!(run(&conn, "delete_thread", json!({"threadId":"late"})).is_err());
        assert!(run(&conn, "delete_project", input.clone()).is_err());
        assert_eq!(
            scalar(&conn, "SELECT CAST(count(*) AS TEXT) FROM threads")?,
            "2"
        );
        conn.execute_batch("DELETE FROM checkpoint_revert_operations; INSERT INTO project_notes(project_id,updated_at) VALUES ('p','today'); CREATE TRIGGER block_notes BEFORE DELETE ON project_notes BEGIN SELECT RAISE(ABORT, 'blocked'); END;").map_err(|e|e.to_string())?;
        assert!(run(&conn, op, input.clone()).is_err());
        assert_eq!(
            scalar(&conn, "SELECT CAST(count(*) AS TEXT) FROM threads")?,
            "2"
        );
        conn.execute_batch("DROP TRIGGER block_notes")
            .map_err(|e| e.to_string())?;
        assert_eq!(run(&conn, op, input)?, json!({"deletedIds":["late","t"]}));
        assert_eq!(
            scalar(&conn, "SELECT CAST(count(*) AS TEXT) FROM threads")?,
            "0"
        );
        assert_eq!(
            scalar(&conn, "SELECT value FROM app_state WHERE key='view'")?,
            "first"
        );
        Ok(())
    }

    #[test]
    fn capture_rechecks_project_cascade_and_commits_view_once() -> Result<(), String> {
        let conn = seed()?;
        let change = json!({"projects":[],"threads":[],"deletedThreadIds":[],"deletedProjectIds":["p"],"viewJson":"second","memorySpoolAt":"today"});
        run(&conn, "upsert_thread", json!({"thread":thread("late")}))?;
        conn.execute_batch("INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload) VALUES ('late','u',0,'user_message','completed','Always use bun')").map_err(|e|e.to_string())?;
        let result = run(&conn, "sync_changes", change)?;
        assert_eq!(result["deletedIds"].as_array().map(Vec::len), Some(2));
        assert_eq!(
            scalar(
                &conn,
                "SELECT text FROM memory_capture_spool WHERE thread_id='late'"
            )?,
            "User: Always use bun"
        );
        assert_eq!(
            scalar(&conn, "SELECT CAST(count(*) AS TEXT) FROM threads")?,
            "0"
        );
        assert_eq!(
            scalar(&conn, "SELECT value FROM app_state WHERE key='view'")?,
            "second"
        );
        Ok(())
    }

    #[test]
    fn rehomes_omitted_duplicate_and_protects_history_until_mirrored() -> Result<(), String> {
        let conn = seed()?;
        let view = json!({"kind":"draft","projectId":"p"}).to_string();
        let mut snapshot = json!({"projects":[project("older",2024)],"threads":[],"viewJson":view});
        assert_eq!(run(&conn, "sync_all", snapshot.clone())?["repaired"], true);
        assert_eq!(
            scalar(&conn, "SELECT project_id FROM threads WHERE id='t'")?,
            "older"
        );
        assert_eq!(
            scalar(
                &conn,
                "SELECT json_extract(value,'$.projectId') FROM app_state WHERE key='view'"
            )?,
            "older"
        );
        assert_eq!(
            run(&conn, "sync_all", snapshot.clone())?["deletedIds"],
            json!([])
        );
        let mut t = thread("t");
        t["projectId"] = json!("older");
        snapshot["threads"] = json!([t]);
        run(&conn, "sync_all", snapshot.clone())?;
        snapshot["threads"] = json!([]);
        assert_eq!(
            run(&conn, "sync_all", snapshot)?["deletedIds"],
            json!(["t"])
        );
        Ok(())
    }

    #[test]
    fn mirror_rejects_unknown_binding_before_delete_and_rolls_back_failed_insert()
    -> Result<(), String> {
        let conn = seed()?;
        conn.execute(
            "UPDATE threads SET config = ?",
            [r#"{"selectionBinding":{"version":99}}"#],
        )
        .map_err(|e| e.to_string())?;
        let mut change = json!({"projects":[],"threads":[{"thread":thread("t"),"sortOrder":1}],"deletedThreadIds":["t"],"deletedProjectIds":[],"viewJson":"second"});
        assert!(
            run(&conn, "sync_changes", change.clone())
                .is_err_and(|e| e.contains("unsupported selection"))
        );
        change["threads"][0]["thread"]["id"] = json!("new");
        change["threads"][0]["thread"]["projectId"] = json!("missing");
        assert!(run(&conn, "sync_changes", change).is_err());
        assert_eq!(
            scalar(&conn, "SELECT config FROM threads WHERE id='t'")?,
            r#"{"selectionBinding":{"version":99}}"#
        );
        assert_eq!(
            scalar(&conn, "SELECT value FROM app_state WHERE key='view'")?,
            "first"
        );
        Ok(())
    }

    #[test]
    fn incremental_acknowledges_created_rows_reorders_and_releases_revert() -> Result<(), String> {
        let conn = seed()?;
        run(&conn, "upsert_thread", json!({"thread":thread("new")}))?;
        conn.execute_batch("INSERT INTO checkpoint_revert_operations (operation_key,thread_id,checkpoint_item_id,num_turns,provider_phase,files_phase,truncate_phase,outcome,created_at,updated_at) VALUES ('key','t','item',1,'pending','pending','pending','running',1,1)").map_err(|e|e.to_string())?;
        run(
            &conn,
            "sync_changes",
            json!({"projects":[],"threads":[{"thread":thread("new"),"sortOrder":7}],"threadOrder":["new"],"deletedProjectIds":[],"deletedThreadIds":["t"],"viewJson":"v"}),
        )?;
        assert_eq!(
            scalar(
                &conn,
                "SELECT CAST(sort_order AS TEXT) FROM threads WHERE id='new'"
            )?,
            "0"
        );
        assert_eq!(
            scalar(
                &conn,
                "SELECT CAST(count(*) AS TEXT) FROM main_created_threads"
            )?,
            "0"
        );
        assert_eq!(
            scalar(&conn, "SELECT outcome FROM checkpoint_revert_operations")?,
            "ambiguous"
        );
        Ok(())
    }
}
