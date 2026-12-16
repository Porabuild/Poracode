//! Narrow catalog edits. Lock before reading the order, validating membership
//! or checking an existing draft so a concurrent edit cannot invalidate the plan.
use std::collections::HashSet;

use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{OpResult, crew, failed, json_string, mirror, sql_failed};

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Intent {
    ProjectWorkspace {
        project_id: String,
        workspace_id: Value,
    },
    ThreadWorkspace {
        thread_id: String,
        workspace_id: Value,
    },
    ProjectDraft {
        project_id: String,
        last_draft_config: Value,
    },
    ReorderProject {
        project_id: String,
        target_project_id: String,
        placement: Placement,
    },
    ReorderThreads {
        project_id: String,
        anchor_thread_id: String,
        thread_ids: Vec<String>,
        target_thread_id: String,
        placement: Placement,
        #[serde(default)]
        scope: Scope,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Placement {
    Before,
    After,
}

#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Scope {
    #[default]
    Project,
    Catalog,
}

pub(super) fn apply(conn: &Connection, params: &Value) -> OpResult<Value> {
    let intent = Intent::deserialize(params).map_err(|_| failed("Invalid catalog intent."))?;
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let receipt = match intent {
        Intent::ProjectWorkspace {
            project_id,
            workspace_id,
        } => set_column(
            &tx,
            "UPDATE projects SET workspace_id = ? WHERE id = ?",
            &project_id,
            nullable_id(&workspace_id)?,
        )?,
        Intent::ThreadWorkspace {
            thread_id,
            workspace_id,
        } => set_column(
            &tx,
            "UPDATE threads SET workspace_id = ? WHERE id = ?",
            &thread_id,
            nullable_id(&workspace_id)?,
        )?,
        Intent::ProjectDraft {
            project_id,
            mut last_draft_config,
        } => {
            if !last_draft_config.is_null() && !last_draft_config.is_object() {
                return Err(failed("Invalid project draft."));
            }
            mirror::guard_selection(
                &tx,
                "SELECT last_draft_config FROM projects WHERE id = ?",
                &project_id,
            )?;
            mirror::guard_incoming(Some(&last_draft_config))?;
            crew::pin_config(&mut last_draft_config);
            let draft = (!last_draft_config.is_null()).then(|| json_string(&last_draft_config));
            set_column(
                &tx,
                "UPDATE projects SET last_draft_config = ? WHERE id = ?",
                &project_id,
                draft.as_deref(),
            )?
        }
        Intent::ReorderProject {
            project_id,
            target_project_id,
            placement,
        } => {
            let rows = read_order(
                &tx,
                "SELECT id, sort_order FROM projects ORDER BY sort_order, id",
                [],
            )?;
            if !rows.iter().any(|row| row.id == project_id) {
                json!({"status":"project_missing"})
            } else {
                reorder(
                    &tx,
                    rows,
                    &HashSet::from([project_id.as_str()]),
                    &target_project_id,
                    placement,
                    Order::Projects,
                )?
            }
        }
        Intent::ReorderThreads {
            project_id,
            anchor_thread_id,
            thread_ids,
            target_thread_id,
            placement,
            scope,
        } => reorder_threads(
            &tx,
            &project_id,
            &anchor_thread_id,
            &thread_ids,
            &target_thread_id,
            placement,
            scope,
        )?,
    };
    tx.commit().map_err(sql_failed)?;
    Ok(receipt)
}

pub(super) fn nullable_id(value: &Value) -> OpResult<Option<&str>> {
    match value {
        Value::String(id) => Ok(Some(id)),
        Value::Null => Ok(None),
        _ => Err(failed("Invalid workspace id.")),
    }
}

fn set_column(tx: &Transaction<'_>, sql: &str, id: &str, value: Option<&str>) -> OpResult<Value> {
    let changed = tx.execute(sql, params![value, id]).map_err(sql_failed)?;
    Ok(Value::Bool(changed > 0))
}

struct Row {
    id: String,
    // INTEGER affinity permits fractional REAL keys. Preserve each exact SQL value.
    order: SqlValue,
}

enum Order {
    Projects,
    AllThreads,
    ProjectThreads,
}

const ALL_THREADS: &str = "SELECT id, sort_order FROM threads ORDER BY sort_order, id";

fn read_order(
    tx: &Transaction<'_>,
    sql: &str,
    params: impl rusqlite::Params,
) -> OpResult<Vec<Row>> {
    tx.prepare(sql)
        .map_err(sql_failed)?
        .query_map(params, |row| {
            Ok(Row {
                id: row.get(0)?,
                order: match row.get(1)? {
                    key @ (SqlValue::Integer(_) | SqlValue::Real(_)) => key,
                    _ => return Err(rusqlite::Error::InvalidQuery),
                },
            })
        })
        .map_err(sql_failed)?
        .collect::<Result<_, _>>()
        .map_err(sql_failed)
}

fn reorder_threads(
    tx: &Transaction<'_>,
    project: &str,
    anchor: &str,
    ids: &[String],
    target: &str,
    placement: Placement,
    scope: Scope,
) -> OpResult<Value> {
    let sources: HashSet<_> = ids.iter().map(String::as_str).collect();
    if sources.len() != ids.len() {
        return Ok(json!({"status":"block_duplicate"}));
    }
    if ids.first().map(String::as_str) != Some(anchor) {
        return Ok(json!({"status":"anchor_mismatch"}));
    }
    let exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?)",
            [project],
            |r| r.get(0),
        )
        .map_err(sql_failed)?;
    if !exists {
        return Ok(json!({"status":"project_missing"}));
    }

    // Preserve request order for errors. Only a flat move's destination
    // may be foreign, and never if the destination is itself a source.
    let mut lookup = tx
        .prepare("SELECT project_id FROM threads WHERE id=?")
        .map_err(sql_failed)?;
    let mut missing = Vec::new();
    let mut mismatched = Vec::new();
    let destination = (!sources.contains(target)).then_some(target);
    for id in ids.iter().map(String::as_str).chain(destination) {
        match lookup
            .query_row([id], |r| r.get::<_, String>(0))
            .optional()
            .map_err(sql_failed)?
        {
            None => missing.push(id),
            Some(owner)
                if owner != project && (scope == Scope::Project || sources.contains(id)) =>
            {
                mismatched.push(id)
            }
            _ => {}
        }
    }
    if !missing.is_empty() {
        return Ok(json!({"status":"thread_missing","threadIds":missing}));
    }
    if !mismatched.is_empty() {
        return Ok(json!({"status":"project_mismatch","threadIds":mismatched}));
    }
    let (rows, order) = match scope {
        Scope::Catalog => (read_order(tx, ALL_THREADS, [])?, Order::AllThreads),
        Scope::Project => (
            read_order(
                tx,
                "SELECT id, sort_order FROM threads WHERE project_id=? ORDER BY sort_order, id",
                [project],
            )?,
            Order::ProjectThreads,
        ),
    };
    reorder(tx, rows, &sources, target, placement, order)
}

fn reorder(
    tx: &Transaction<'_>,
    rows: Vec<Row>,
    sources: &HashSet<&str>,
    target: &str,
    placement: Placement,
    order: Order,
) -> OpResult<Value> {
    if sources.contains(target) {
        return Ok(json!({"status":"noop"}));
    }
    let (block, mut next): (Vec<_>, Vec<_>) = rows
        .iter()
        .partition(|row| sources.contains(row.id.as_str()));
    let Some(index) = next.iter().position(|row| row.id == target) else {
        return Ok(json!({"status":"target_missing"}));
    };
    let insert = index + usize::from(matches!(placement, Placement::After));
    next.splice(insert..insert, block);
    if next.iter().zip(&rows).all(|(new, old)| new.id == old.id) {
        return Ok(json!({"status":"noop"}));
    }

    let mut stmt = tx
        .prepare(match order {
            Order::Projects => "UPDATE projects SET sort_order=? WHERE id=?",
            _ => "UPDATE threads SET sort_order=? WHERE id=?",
        })
        .map_err(sql_failed)?;
    let mut changed = 0;
    let mut assign = |row: &Row, slot: &SqlValue| -> OpResult<()> {
        if &row.order != slot {
            if stmt.execute(params![slot, row.id]).map_err(sql_failed)? != 1 {
                return Err(failed("Catalog order update failed."));
            }
            changed += 1;
        }
        Ok(())
    };
    if rows.windows(2).all(|pair| pair[0].order != pair[1].order) {
        for (row, slot) in next.iter().zip(&rows) {
            assign(row, &slot.order)?;
        }
    } else if matches!(order, Order::ProjectThreads) {
        // Ties require renumbering. Place this project's permutation into
        // its original global slots, retaining the other projects' order.
        let scoped: HashSet<_> = rows.iter().map(|row| row.id.as_str()).collect();
        let mut moved = next.into_iter();
        for (slot, row) in read_order(tx, ALL_THREADS, [])?.iter().enumerate() {
            let item = if scoped.contains(row.id.as_str()) {
                moved
                    .next()
                    .ok_or_else(|| failed("Invalid catalog order."))?
            } else {
                row
            };
            assign(item, &SqlValue::Integer(slot as i64))?;
        }
    } else {
        for (slot, row) in next.iter().enumerate() {
            assign(row, &SqlValue::Integer(slot as i64))?;
        }
    }
    Ok(json!({"status":"applied","changed":changed}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::writer::{execute_op, tests::thread_fixture};

    #[test]
    fn drafts_require_explicit_values_and_protect_future_bindings() -> Result<(), String> {
        let db = thread_fixture()?;
        let set = |params: Value| execute_op(&db, "catalog_intent_v2", &params);
        let draft = |config: Value| json!({"kind":"project-draft","projectId":"p1","lastDraftConfig":config});
        let read = || {
            db.query_row(
                "SELECT last_draft_config FROM projects WHERE id='p1'",
                [],
                |r| r.get::<_, String>(0),
            )
            .map_err(|e| e.to_string())
        };
        let crew = json!({"version":3,"policy":"crew-only","roles":[{"id":"a","label":"A","selection":{"agentKind":"codex","model":"m"}}]});
        set(draft(json!({"crew":crew}))).map_err(|e| e.message)?;
        let pinned = read()?;
        assert_eq!(
            serde_json::from_str::<Value>(&pinned).map_err(|e| e.to_string())?["crew"]["version"],
            1
        );
        assert!(set(json!({"kind":"project-draft","projectId":"p1"})).is_err());
        assert!(set(draft(json!(false))).is_err());
        let future = json!({"selectionBinding":{"version":999}});
        assert!(set(draft(future.clone())).is_err());
        assert_eq!(read()?, pinned);
        db.execute(
            "UPDATE projects SET last_draft_config=?",
            [future.to_string()],
        )
        .map_err(|e| e.to_string())?;
        assert!(set(draft(Value::Null)).is_err());
        assert_eq!(read()?, future.to_string());
        assert!(set(json!({"kind":"project-workspace","projectId":"p1"})).is_err());
        assert!(set(json!({"kind":"thread-workspace","threadId":"t1","workspaceId":1})).is_err());
        Ok(())
    }

    #[test]
    fn preserves_exact_fractional_and_integer_slots() -> Result<(), String> {
        let db = Connection::open_in_memory().map_err(|e| e.to_string())?;
        db.execute_batch(
            "CREATE TABLE projects(id TEXT, sort_order INTEGER);
        INSERT INTO projects VALUES ('a',2.5),('b',9007199254740993);",
        )
        .map_err(|e| e.to_string())?;
        let result=apply(&db,&json!({"kind":"reorder-project","projectId":"b","targetProjectId":"a","placement":"before"})).map_err(|e|e.message)?;
        assert_eq!(result, json!({"status":"applied","changed":2}));
        let slots = db.query_row("SELECT a.sort_order,b.sort_order FROM projects a,projects b WHERE a.id='a' AND b.id='b'",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,f64>(1)?))).map_err(|e|e.to_string())?;
        assert_eq!(slots, (9007199254740993, 2.5));
        Ok(())
    }

    #[test]
    fn sql_failures_roll_back_and_do_not_report_missing_rows() -> Result<(), String> {
        let db = Connection::open_in_memory().map_err(|e| e.to_string())?;
        let mut input = json!({"kind":"reorder-threads","projectId":"p","threadIds":["a"],"anchorThreadId":"a","targetThreadId":"b","placement":"after"});
        assert!(apply(&db, &input).is_err());
        db.execute_batch(
            "CREATE TABLE projects(id TEXT);
            INSERT INTO projects VALUES('p');
            CREATE TABLE threads(id TEXT, project_id TEXT, sort_order INTEGER);
            INSERT INTO threads VALUES('a','p',0),('b','p',1);
            CREATE TRIGGER reject_move BEFORE UPDATE ON threads WHEN NEW.id='a'
            BEGIN SELECT RAISE(ABORT,'move failed'); END;",
        )
        .map_err(|e| e.to_string())?;
        input["scope"] = json!("unknown");
        assert!(apply(&db, &input).is_err());
        input["scope"] = json!("project");
        assert!(apply(&db, &input).is_err_and(|e| e.message.contains("move failed")));
        assert_eq!(
            db.query_row("SELECT sort_order FROM threads WHERE id='b'", [], |r| r
                .get::<_, i64>(0))
                .map_err(|e| e.to_string())?,
            1
        );
        Ok(())
    }
}
