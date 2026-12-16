//! A commit-ordered projection for synchronous supervisor event admission.
//! TEMP triggers participate in the original transaction (including rollback
//! and FK cascades). No journal, config, session or transcript leaves SQLite.
use super::{OpResult, sql_failed};
use rusqlite::{Connection, Row};
use serde_json::{Value, json};

const COLUMNS: &str = "t.id,t.project_id,t.agent_kind,t.status,t.attention,t.updated_at,
t.created_at,t.archived,t.done,t.can_resume_with_config,t.error_message,
t.active_turn_started_at,t.last_turn_started_at,t.last_turn_ended_at,t.interrupted_turn,
t.worktree_path,t.worktree_branch,t.pr_number,t.sort_order,t.rowid,t.workspace_id,
CASE WHEN json_valid(t.config) THEN CASE WHEN json_type(t.config,'$.pluginOverrides')='object'
THEN json_extract(t.config,'$.pluginOverrides') END END";

fn entry(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut record = json!({
        "id":row.get::<_,String>(0)?,"projectId":row.get::<_,String>(1)?,
        "agentKind":row.get::<_,String>(2)?,"status":row.get::<_,String>(3)?,
        "attention":row.get::<_,String>(4)?,"updatedAt":row.get::<_,String>(5)?,
        "createdAt":row.get::<_,String>(6)?,"archived":row.get::<_,i64>(7)?==1,
        "done":row.get::<_,i64>(8)?==1,"canResumeWithConfig":row.get::<_,i64>(9)?==1,
        "order":row.get::<_,f64>(18)?,"sequence":row.get::<_,i64>(19)?
    });
    for (i, key) in [
        "errorMessage",
        "activeTurnStartedAt",
        "lastTurnStartedAt",
        "lastTurnEndedAt",
        "interruptedTurn",
        "worktreePath",
        "worktreeBranch",
    ]
    .into_iter()
    .enumerate()
    {
        if let Some(s) = row.get::<_, Option<String>>(10 + i)?
            && !s.is_empty()
            && (key != "errorMessage" || record["status"] == "error")
            && (key != "interruptedTurn" || matches!(s.as_str(), "error" | "restart"))
        {
            record[key] = Value::String(s);
        }
    }
    if let Some(n) = row.get::<_, Option<i64>>(17)? {
        record["prNumber"] = n.into();
    }
    if let Some(id) = row.get::<_, Option<String>>(20)?.filter(|s| !s.is_empty()) {
        record["workspaceId"] = id.into();
    }
    // Device authorization rechecks caller switches synchronously even
    // inside native device actions. Do not expose the remaining launch config.
    if let Some(raw) = row.get::<_, Option<String>>(21)?
        && let Ok(switches) = serde_json::from_str::<Value>(&raw)
    {
        record["config"] = json!({"pluginOverrides":switches});
    }
    Ok(record)
}

// The sparse evidence set must also include deleted and orphaned rows.
// A null pair retires a previous episode without exposing it to clients.
fn evidence(db: &Connection) -> OpResult<Value> {
    let mut stmt=db.prepare_cached(
        "SELECT c.id,g.reason,g.refused_events,g.refused_bytes,g.epoch,g.created_at,g.episode_id,
         n.acknowledged_token,n.source,n.reason,n.refused_events,n.refused_bytes,
         n.acknowledged_count,n.first_acknowledged_at,n.last_acknowledged_at
         FROM temp.evidence_changes c
         LEFT JOIN thread_runtime_gaps g ON g.thread_id=c.id
         LEFT JOIN thread_runtime_gap_notices n ON n.thread_id=c.id"
    ).map_err(sql_failed)?;
    let mut out = Vec::new();
    let mut rows = stmt.query([]).map_err(sql_failed)?;
    while let Some(row) = rows.next().map_err(sql_failed)? {
        let get = |i: usize| row.get::<_, i64>(i).map_err(sql_failed);
        let text = |i: usize| row.get::<_, String>(i).map_err(sql_failed);
        let mut update = json!({"id":text(0)?});
        if let Some(reason) = row.get::<_, Option<String>>(1).map_err(sql_failed)? {
            update["gap"] = json!({"reason":reason,"refused_events":get(2)?,"refused_bytes":get(3)?,
                "epoch":get(4)?,"created_at":get(5)?,"episode_id":row.get::<_,Option<String>>(6).map_err(sql_failed)?});
        }
        if let Some(token) = row.get::<_, Option<String>>(7).map_err(sql_failed)? {
            update["notice"] = json!({"acknowledged_token":token,"source":text(8)?,"reason":text(9)?,
                "refused_events":get(10)?,"refused_bytes":get(11)?,"acknowledged_count":get(12)?,
                "first_acknowledged_at":get(13)?,"last_acknowledged_at":get(14)?});
        }
        out.push(update);
    }
    drop(rows);
    db.execute("DELETE FROM temp.evidence_changes", [])
        .map_err(sql_failed)?;
    Ok(Value::Array(out))
}

pub(crate) fn subscribe(db: &Connection) -> OpResult<Value> {
    db.execute_batch(
        "CREATE TEMP TABLE activity_changes(id TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TEMP TABLE evidence_changes(id TEXT PRIMARY KEY) WITHOUT ROWID;
      INSERT INTO evidence_changes SELECT thread_id FROM thread_runtime_gaps
        UNION SELECT thread_id FROM thread_runtime_gap_notices;
      CREATE TEMP TABLE project_changes(changed INTEGER PRIMARY KEY);
      CREATE TEMP TRIGGER activity_add AFTER INSERT ON main.threads BEGIN
        INSERT INTO activity_changes VALUES(new.id) ON CONFLICT DO NOTHING; END;
      CREATE TEMP TRIGGER activity_edit AFTER UPDATE ON main.threads BEGIN
        INSERT INTO activity_changes VALUES(old.id),(new.id) ON CONFLICT DO NOTHING; END;
      CREATE TEMP TRIGGER activity_delete AFTER DELETE ON main.threads BEGIN
        INSERT INTO activity_changes VALUES(old.id) ON CONFLICT DO NOTHING; END;
      CREATE TEMP TRIGGER project_add AFTER INSERT ON main.projects BEGIN
        INSERT INTO project_changes VALUES(1) ON CONFLICT DO NOTHING; END;
      CREATE TEMP TRIGGER project_edit AFTER UPDATE ON main.projects BEGIN
        INSERT INTO project_changes VALUES(1) ON CONFLICT DO NOTHING; END;
      CREATE TEMP TRIGGER project_delete AFTER DELETE ON main.projects BEGIN
        INSERT INTO project_changes VALUES(1) ON CONFLICT DO NOTHING; END;",
    )
    .map_err(sql_failed)?;
    for table in ["thread_runtime_gaps", "thread_runtime_gap_notices"] {
        for (event, from) in [("INSERT", "new"), ("UPDATE", "new"), ("DELETE", "old")] {
            db.execute_batch(&format!(
                "CREATE TEMP TRIGGER {table}_{event} AFTER {event} ON main.{table} BEGIN
              INSERT INTO evidence_changes VALUES({from}.thread_id) ON CONFLICT DO NOTHING; END;"
            ))
            .map_err(sql_failed)?;
        }
    }
    let mut query = db
        .prepare(&format!("SELECT {COLUMNS} FROM threads t"))
        .map_err(sql_failed)?;
    let threads = query
        .query_map([], entry)
        .map_err(sql_failed)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql_failed)?;
    let mut snapshot = json!({"version":2});
    snapshot["evidence"] = evidence(db)?;
    snapshot["threads"] = Value::Array(threads);
    snapshot["projects"] = crate::reader::op_read_projects(db, &Value::Null)?;
    Ok(snapshot)
}

pub(crate) fn changes(db: &Connection) -> OpResult<Option<Value>> {
    let (threads, projects, has_evidence) = db
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM temp.activity_changes),
                EXISTS(SELECT 1 FROM temp.project_changes),
                EXISTS(SELECT 1 FROM temp.evidence_changes)",
        )
        .map_err(sql_failed)?
        .query_row([], |row| {
            Ok((
                row.get::<_, bool>(0)?,
                row.get::<_, bool>(1)?,
                row.get::<_, bool>(2)?,
            ))
        })
        .map_err(sql_failed)?;
    if !threads && !projects && !has_evidence {
        return Ok(None);
    }
    let mut patch = json!({});
    if has_evidence {
        patch["evidence"] = evidence(db)?;
    }
    if threads {
        let mut query=db.prepare_cached(&format!("SELECT {COLUMNS},c.id FROM temp.activity_changes c LEFT JOIN threads t ON c.id=t.id")).map_err(sql_failed)?;
        let mut rows = query.query([]).map_err(sql_failed)?;
        let mut upserts = Vec::new();
        let mut removed = Vec::new();
        while let Some(row) = rows.next().map_err(sql_failed)? {
            if matches!(
                row.get_ref(0).map_err(sql_failed)?,
                rusqlite::types::ValueRef::Null
            ) {
                removed.push(Value::String(row.get(22).map_err(sql_failed)?));
            } else {
                upserts.push(entry(row).map_err(sql_failed)?);
            }
        }
        patch["threads"] = Value::Array(upserts);
        patch["removed"] = Value::Array(removed);
    }
    if projects {
        patch["projects"] = crate::reader::op_read_projects(db, &Value::Null)?;
    }
    db.execute_batch("DELETE FROM temp.activity_changes;DELETE FROM temp.project_changes;")
        .map_err(sql_failed)?;
    Ok(Some(patch))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn evidence_tracks_acknowledgement_and_removal() -> Result<(), String> {
        let db = super::super::tests::thread_fixture()?;
        db.execute_batch("INSERT INTO thread_runtime_gaps(thread_id,reason,refused_events,refused_bytes,epoch,created_at) VALUES('t1','age',2,5,1,7)").map_err(|e|e.to_string())?;
        let snapshot = subscribe(&db).map_err(|e| e.message)?;
        assert_eq!(snapshot["evidence"][0]["gap"]["refused_events"], 2);
        db.execute_batch("BEGIN;DELETE FROM thread_runtime_gaps;
            INSERT INTO thread_runtime_gap_notices VALUES('t1','gap2:s5','suspect','age',2,5,1,50,50);COMMIT;").map_err(|e|e.to_string())?;
        let drain = || {
            changes(&db)
                .map_err(|e| e.message)?
                .ok_or_else(|| "missing patch".to_string())
        };
        let patch = drain()?;
        assert_eq!(
            patch["evidence"][0]["notice"]["acknowledged_token"],
            "gap2:s5"
        );
        assert!(patch["evidence"][0].get("gap").is_none());
        db.execute_batch("DELETE FROM thread_runtime_gap_notices;")
            .map_err(|e| e.to_string())?;
        assert_eq!(drain()?["evidence"], json!([{"id":"t1"}]));
        Ok(())
    }

    #[test]
    fn projection_tracks_only_committed_changes() -> Result<(), String> {
        let db = super::super::tests::thread_fixture()?;
        let snapshot = subscribe(&db).map_err(|e| e.message)?;
        let row = &snapshot["threads"][0];
        assert_eq!(row["agentKind"], "claude");
        assert!(row.get("config").is_none());
        let drain = || changes(&db).map_err(|e| e.message);
        db.execute_batch("BEGIN;DELETE FROM threads;UPDATE projects SET name='ignored';ROLLBACK;")
            .map_err(|e| e.to_string())?;
        assert!(drain()?.is_none());
        db.execute_batch("UPDATE threads SET status='error',error_message='failure';UPDATE threads SET agent_kind='codex',sort_order=1.5, config=json_set(config,'$.pluginOverrides.devices',json('false'));").map_err(|e|e.to_string())?;
        let update = drain()?.ok_or("missing changes")?;
        assert_eq!(update["threads"][0]["agentKind"], "codex");
        assert_eq!(update["threads"][0]["errorMessage"], "failure");
        assert_eq!(update["threads"][0]["order"], 1.5);
        assert_eq!(
            update["threads"][0]["config"],
            json!({"pluginOverrides":{"devices":false}})
        );
        assert!(update["threads"][1].is_null() && update.get("projects").is_none());
        db.execute_batch("DELETE FROM threads;DELETE FROM projects;")
            .map_err(|e| e.to_string())?;
        let after = drain()?.ok_or("missing changes")?;
        assert_eq!(after["removed"], json!(["t1"]));
        assert_eq!(after["projects"], json!([]));
        assert!(drain()?.is_none());
        Ok(())
    }
}
