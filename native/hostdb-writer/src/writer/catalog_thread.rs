//! Thread edits bind only the fields owned by the command. No projected
//! thread or sort index is ever written back to the catalog.
use super::{OpResult, cluster5, experiment_revision, failed, housekeeping, sql_failed};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Edit {
    thread_id: String,
    changes: Vec<Change>,
    now: String,
    expected_owner: Option<String>,
    transfer: Option<Transfer>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Transfer {
    updated_at: String,
    session_ref: Value,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Change {
    Rename {
        title: String,
    },
    Acknowledge,
    SetDone {
        done: bool,
    },
    SetStarred {
        starred: bool,
    },
    Archive,
    Unarchive,
    Workspace {
        workspace_id: Value,
    },
    Group {
        #[serde(default)]
        all: bool,
        expected_siblings: Option<Vec<String>>,
        expected_group_id: Option<String>,
        group_id: Option<String>,
        group_name: Option<String>,
        revision: String,
    },
    AssignWorktree {
        project_id: String,
        worktree_path: String,
        worktree_branch: Option<String>,
    },
    /// Takes an assignment back that did not lead to a running thread.
    UnassignWorktree {
        project_id: String,
        worktree_path: String,
        /// The branch the thread had before.
        worktree_branch: Option<String>,
    },
    RenameBranch {
        project_id: String,
        worktree_path: String,
        worktree_branch: String,
    },
}

pub(super) fn edit(conn: &Connection, input: &Value) -> OpResult<Value> {
    let Edit {
        thread_id: id,
        changes,
        now,
        expected_owner,
        transfer,
    } = Edit::deserialize(input).map_err(|_| failed("Invalid thread edit."))?;
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    if let Some(expected) = &expected_owner {
        let exists: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?)",
                [&id],
                |r| r.get(0),
            )
            .map_err(sql_failed)?;
        if !exists {
            return Ok(Value::Null);
        }
        if cluster5::read_grant_owner(&tx, &id)?.0 != *expected {
            return Err(failed(
                "The session execution identity changed. Metadata was not changed; inspect it before retrying.",
            ));
        }
    }
    if let Some(guard) = transfer {
        let current: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT updated_at,session_ref FROM threads WHERE id=?",
                [&id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(sql_failed)?;
        let Some((updated, raw)) = current else {
            return Ok(Value::Null);
        };
        let session = raw
            .as_deref()
            .map(serde_json::from_str::<Value>)
            .transpose()
            .map_err(|_| failed("Invalid session reference."))?
            .unwrap_or(Value::Null);
        if updated != guard.updated_at || session != guard.session_ref {
            return Ok(Value::Null);
        }
    }
    if changes.is_empty() {
        return Err(failed("Empty thread edit."));
    }
    for change in changes {
        if !apply(&tx, &id, &now, change)? {
            // Missing or stale targets invalidate the entire multi-field edit.
            return Ok(Value::Null);
        }
    }
    let result = if expected_owner.is_some() {
        crate::reader::edited_thread(&tx, &id)?
    } else {
        Value::Bool(true)
    };
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

fn apply(tx: &Transaction<'_>, id: &str, now: &str, change: Change) -> OpResult<bool> {
    let count = match change {
        Change::Rename {title} => tx.execute(
            "UPDATE threads SET title=? WHERE id=?",params![title,id]),
        Change::Acknowledge => tx.execute(
            "UPDATE threads SET status=CASE WHEN status='finished' THEN 'idle' ELSE status END WHERE id=?",[id]),
        Change::SetDone {done} => tx.execute(
            "UPDATE threads SET done=?1, done_at=CASE WHEN ?1 THEN ?2 END,
             starred=CASE WHEN ?1 THEN 0 ELSE starred END WHERE id=?3",
             params![done,now,id]),
        Change::SetStarred {starred} => tx.execute(
            "UPDATE threads SET starred=? WHERE id=?",params![starred,id]),
        Change::Archive | Change::Unarchive => tx.execute(
            "UPDATE threads SET archived=?1, archived_at=CASE WHEN ?1 THEN ?2 END,
             updated_at=?2 WHERE id=?3",
             params![matches!(change,Change::Archive),now,id]),
        Change::Workspace {workspace_id} => tx.execute(
            "UPDATE threads SET workspace_id=?,updated_at=? WHERE id=?",
            params![super::catalog_intents::nullable_id(&workspace_id)?,now,id]),
        Change::Group {expected_group_id,group_id,group_name,revision,all,expected_siblings} => {
            if experiment_revision(housekeeping::experiments(tx)?.as_deref()) != revision {
                return Err(failed("Experiment ownership changed during group edit."));
            }
            let count=tx.execute(
                "UPDATE threads SET group_id=?,group_name=? WHERE id=? AND NULLIF(group_id,'') IS ?",
                params![group_id,group_id.as_ref().map(|g|group_name.as_ref().unwrap_or(g)),id,expected_group_id]
            ).map_err(sql_failed)?;
            if count>0 && group_id.is_none() && let Some(previous)=expected_group_id {
                clear_siblings(tx,&previous,all,expected_siblings)?;
            }
            return Ok(count>0);
        }
        Change::AssignWorktree {project_id,worktree_path,worktree_branch} => tx.execute(
            "UPDATE threads SET worktree_path=?, worktree_branch=?, updated_at=?
             WHERE id=? AND project_id=? AND archived=0 AND (worktree_path IS NULL OR worktree_path='')",
            params![worktree_path,worktree_branch,now,id,project_id]),
        Change::UnassignWorktree {project_id,worktree_path,worktree_branch} => tx.execute(
            "UPDATE threads SET worktree_path=NULL, worktree_branch=?, updated_at=?
             WHERE id=? AND project_id=? AND worktree_path=?",
            params![worktree_branch,now,id,project_id,worktree_path]),
        Change::RenameBranch {project_id,worktree_path,worktree_branch} => tx.execute(
            "UPDATE threads SET worktree_branch=?, updated_at=? WHERE id=? AND project_id=? AND worktree_path=?",
            params![worktree_branch,now,id,project_id,worktree_path]),
    }.map_err(sql_failed)?;
    Ok(count > 0)
}

/// A pair dissolves together. The app-controls mirror can only publish the
/// IDs it planned, so reject a change in the affected set before committing.
fn clear_siblings(
    tx: &Transaction<'_>,
    group: &str,
    all: bool,
    expected: Option<Vec<String>>,
) -> OpResult<()> {
    let mut stmt = tx
        .prepare("SELECT id FROM threads WHERE group_id=?1 LIMIT ?2")
        .map_err(sql_failed)?;
    let mut ids = stmt
        .query_map(params![group, if all { -1 } else { 2 }], |r| {
            r.get::<_, String>(0)
        })
        .map_err(sql_failed)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql_failed)?;
    if !all && ids.len() != 1 {
        ids.clear();
    }
    if let Some(mut expected) = expected {
        expected.sort_unstable();
        ids.sort_unstable();
        if expected != ids {
            return Err(failed("Thread group membership changed."));
        }
    }
    if !ids.is_empty() {
        tx.execute(
            "UPDATE threads SET group_id=NULL,group_name=NULL WHERE group_id=?",
            [group],
        )
        .map_err(sql_failed)?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Archive {
    thread_ids: Vec<String>,
    now: String,
}

/// The v1 HTTP API accepts independent metadata fields, including explicit
/// null timestamps. Omitted fields must survive a partial PATCH.
pub(super) fn patch(conn: &Connection, input: &Value) -> OpResult<Value> {
    use rusqlite::types::Value as Sql;
    let id = super::req_str(input, "threadId")?;
    let fields = input["update"]
        .as_object()
        .filter(|m| !m.is_empty())
        .ok_or_else(|| failed("Missing thread metadata."))?;
    let mut assignments = Vec::new();
    let mut values = Vec::new();
    for (key, value) in fields {
        let column = match key.as_str() {
            "title" => "title",
            "updatedAt" => "updated_at",
            "done" => "done",
            "doneAt" => "done_at",
            "starred" => "starred",
            "archived" => "archived",
            "archivedAt" => "archived_at",
            _ => return Err(failed("Unknown thread metadata field.")),
        };
        let slot = match (key.as_str(), value) {
            ("done" | "starred" | "archived", Value::Bool(b)) => Sql::Integer(i64::from(*b)),
            ("doneAt" | "archivedAt", Value::Null) => Sql::Null,
            ("title" | "updatedAt" | "doneAt" | "archivedAt", Value::String(v)) => {
                Sql::Text(v.clone())
            }
            _ => return Err(failed("Invalid thread metadata value.")),
        };
        assignments.push(format!("{column}=?"));
        values.push(slot);
    }
    values.push(Sql::Text(id));
    let sql = format!("UPDATE threads SET {} WHERE id=?", assignments.join(","));
    let affected = conn
        .execute(&sql, rusqlite::params_from_iter(values))
        .map_err(sql_failed)?;
    Ok(Value::Bool(affected == 1))
}

pub(super) fn archive(conn: &Connection, input: &Value) -> OpResult<Value> {
    let Archive { thread_ids, now } =
        Archive::deserialize(input).map_err(|_| failed("Invalid archive request."))?;
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let mut archived = Vec::new();
    {
        let mut stmt = tx
            .prepare("UPDATE threads SET archived=1,archived_at=?1,updated_at=?1 WHERE id=?2")
            .map_err(sql_failed)?;
        for id in thread_ids {
            if stmt.execute(params![now, id]).map_err(sql_failed)? == 1 {
                archived.push(id);
            }
        }
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::from(archived))
}

#[cfg(test)]
mod tests {
    use super::super::tests::thread_fixture;
    use super::*;
    use serde_json::json;

    #[test]
    fn edits_preserve_opaque_fields_and_validate_owner_under_lock() -> Result<(), String> {
        let db = thread_fixture()?;
        db.execute_batch("UPDATE threads SET sort_order=2.5,starred=1,config='{ \"model\":\"m\", \"future\":1 }'").map_err(|e|e.to_string())?;
        let mut req = json!({"threadId":"t1","now":"2026-02-03T00:00:00.000Z","changes":[{"kind":"set-done","done":true}],"expectedOwner":"stale"});
        assert!(edit(&db, &req).is_err_and(|e| e.message.contains("identity changed")));
        req["expectedOwner"] = Value::from(
            cluster5::read_grant_owner(&db, "t1")
                .map_err(|e| e.message)?
                .0,
        );
        let updated = edit(&db, &req).map_err(|e| e.message)?;
        assert_eq!(updated["done"], true);
        assert_eq!(updated["starred"], false);
        assert_eq!(
            db.query_row("SELECT sort_order,config FROM threads", [], |r| Ok((
                r.get::<_, f64>(0)?,
                r.get::<_, String>(1)?
            )))
            .map_err(|e| e.to_string())?,
            (2.5, "{ \"model\":\"m\", \"future\":1 }".into())
        );
        req["transfer"] = json!({"updatedAt":"stale","sessionRef":null});
        req["changes"][0] = json!({"kind":"archive"});
        assert_eq!(edit(&db, &req).map_err(|e| e.message)?, Value::Null);
        Ok(())
    }

    #[test]
    fn combined_edits_roll_back_if_mirror_membership_changed() -> Result<(), String> {
        let db = thread_fixture()?;
        db.execute_batch("UPDATE threads SET group_id='g'")
            .map_err(|e| e.to_string())?;
        let mut request = json!({"threadId":"t1","now":"now","changes":[
            {"kind":"rename","title":"Renamed"},
            {"kind":"workspace","workspaceId":"w"},
            {"kind":"group","expectedGroupId":"g","revision":experiment_revision(None),"all":true,"expectedSiblings":["gone"]}
        ]});
        assert!(edit(&db, &request).is_err_and(|e| e.message.contains("membership changed")));
        let read = || {
            db.query_row(
                "SELECT title,workspace_id,group_id FROM threads WHERE id='t1'",
                [],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .map_err(|e| e.to_string())
        };
        assert_eq!(read()?, ("T".into(), None, Some("g".into())));
        request["changes"][2]["expectedSiblings"] = json!([]);
        assert_eq!(edit(&db, &request).map_err(|e| e.message)?, true);
        assert_eq!(read()?, ("Renamed".into(), Some("w".into()), None));
        Ok(())
    }

    #[test]
    fn group_compare_and_set_and_pair_rollback() -> Result<(), String> {
        let db = Connection::open_in_memory().map_err(|e| e.to_string())?;
        db.execute_batch("CREATE TABLE app_state(key TEXT,value TEXT);
        CREATE TABLE threads(id TEXT,group_id TEXT,group_name TEXT);
        INSERT INTO threads VALUES('a','g','Group'),('b','g','Group');
        CREATE TRIGGER refuse BEFORE UPDATE ON threads WHEN OLD.id='b' BEGIN SELECT RAISE(ABORT,'busy sibling'); END;").map_err(|e|e.to_string())?;
        let mut req = json!({"threadId":"a","now":"time","changes":[{"kind":"group","expectedGroupId":"g","revision":"stale"}]});
        assert!(edit(&db, &req).is_err_and(|e| e.message.contains("ownership changed")));
        req["changes"][0]["revision"] = Value::from(experiment_revision(None));
        assert!(edit(&db, &req).is_err_and(|e| e.message.contains("busy sibling")));
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM threads WHERE group_id='g'", [], |r| r
                .get::<_, i64>(0))
                .map_err(|e| e.to_string())?,
            2
        );
        Ok(())
    }
}
