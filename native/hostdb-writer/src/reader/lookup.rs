//! Point reads on the profile owner's connection.
use super::{
    PROJECT_COLUMNS, THREAD_COLUMNS, project_value_with_icon_cache,
    read_project_icon_cache_entries, read_project_row, read_thread_row, thread_value,
};
use crate::writer::{OpResult, failed, req_str, sql_failed};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(crate) fn thread(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    let row = conn
        .prepare_cached(&format!("SELECT {THREAD_COLUMNS} FROM threads WHERE id=?"))
        .map_err(sql_failed)?
        .query_row([id], read_thread_row)
        .optional()
        .map_err(sql_failed)?;
    let Some(row) = row else {
        return Ok(Value::Null);
    };
    let mut thread = thread_value(row)?;
    crate::writer::thread_pull_requests::attach_for_thread(conn, &mut thread)?;
    Ok(thread)
}

pub(crate) fn project(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    let row = conn
        .prepare_cached(&format!(
            "SELECT {PROJECT_COLUMNS} FROM projects WHERE id=?"
        ))
        .map_err(sql_failed)?
        .query_row([id], read_project_row)
        .optional()
        .map_err(sql_failed)?;
    let Some(row) = row else {
        return Ok(Value::Null);
    };
    let icon_cache = read_project_icon_cache_entries(conn);
    project_value_with_icon_cache(row, Some(&icon_cache))
}

/// Capture only registered roots. A file request must never hydrate every
/// thread configuration or mix projects and worktrees from different commits.
pub(crate) fn location_registry(conn: &Connection, params: &Value) -> OpResult<Value> {
    let kind = params
        .get("kind")
        .map(|_| req_str(params, "kind"))
        .transpose()?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let projects = tx.prepare_cached("SELECT id,location_kind,location_path,location_distro,location_linux_path,location_unc_path FROM projects WHERE ?1 IS NULL OR location_kind=?1 ORDER BY sort_order,rowid").map_err(sql_failed)?
        .query_map([&kind],|r|{
            let location=super::project_location(&r.get::<_,String>(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?);
            Ok(json!({"id":r.get::<_,String>(0)?,"location":location}))
        }).map_err(sql_failed)?.collect::<Result<Vec<_>,_>>().map_err(sql_failed)?;
    let worktrees=tx.prepare_cached("SELECT t.project_id,t.worktree_path FROM threads t JOIN projects p ON p.id=t.project_id WHERE t.worktree_path IS NOT NULL AND t.worktree_path<>'' AND (?1 IS NULL OR p.location_kind=?1) ORDER BY t.sort_order,t.rowid").map_err(sql_failed)?
        .query_map([&kind],|r|Ok(json!({"projectId":r.get::<_,String>(0)?,"worktreePath":r.get::<_,String>(1)?}))).map_err(sql_failed)?.collect::<Result<Vec<_>,_>>().map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    let mut registry = json!({});
    registry["projects"] = Value::Array(projects);
    registry["worktrees"] = Value::Array(worktrees);
    Ok(registry)
}

/// Relocation needs only the first active id, removal needs all ids in
/// catalog order. Neither operation depends on thread configuration.
pub(crate) fn project_thread_ids(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "projectId")?;
    let query = if params["workingOnly"] == true {
        "SELECT id FROM threads WHERE project_id=? AND status='working' LIMIT 1"
    } else {
        "SELECT id FROM threads WHERE project_id=? ORDER BY sort_order,rowid"
    };
    let mut stmt = conn.prepare_cached(query).map_err(sql_failed)?;
    let ids = stmt
        .query_map([id], |row| row.get::<_, String>(0).map(Value::String))
        .map_err(sql_failed)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql_failed)?;
    Ok(Value::Array(ids))
}

/// Push, web and desktop notifications share one indexed join. Avoid
/// decoding the thread config or sending project settings to the publisher.
pub(crate) fn notification_info(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    conn.prepare_cached("SELECT t.title,t.thread_status_source,p.name FROM threads t LEFT JOIN projects p ON p.id=t.project_id WHERE t.id=?").map_err(sql_failed)?
      .query_row([id],|r|{
        let mut row=json!({"title":r.get::<_,String>(0)?,"project":r.get::<_,Option<String>>(2)?});
        if let Some(source)=r.get::<_,Option<String>>(1)?.filter(|s|!s.is_empty()){row["threadStatusSource"]=Value::String(source);}
        Ok(row)
      }).optional().map(|r|r.unwrap_or(Value::Null)).map_err(sql_failed)
}

pub(crate) fn history_revision(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "threadId")?;
    let revision: Option<String> = conn
        .query_row(
            "SELECT incarnation || '.' || revision FROM thread_history_revisions WHERE thread_id=?",
            [id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?;
    Ok(json!(revision))
}

pub(crate) fn wsl_distros(conn: &Connection) -> OpResult<Value> {
    // Preserve first occurrence in catalog order without decoding settings blobs.
    let mut stmt = conn.prepare(
        "SELECT location_distro FROM projects WHERE location_kind='wsl' AND disabled=0 AND location_distro IS NOT NULL ORDER BY sort_order, rowid",
    ).map_err(sql_failed)?;
    let mut seen = HashSet::new();
    let mut distros = Vec::new();
    for row in stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(sql_failed)?
    {
        let distro = row.map_err(sql_failed)?;
        if seen.insert(distro.clone()) {
            distros.push(Value::String(distro));
        }
    }
    Ok(Value::Array(distros))
}

fn existing(conn: &Connection, table: &str, ids: Option<&Value>) -> OpResult<Vec<String>> {
    let Some(ids) = ids else { return Ok(vec![]) };
    let ids = ids
        .as_array()
        .filter(|ids| ids.len() <= 200)
        .ok_or_else(|| failed("expected at most 200 catalog ids per list"))?;
    let mut seen = HashSet::with_capacity(ids.len());
    let mut result = Vec::new();
    let mut stmt = conn
        .prepare_cached(&format!("SELECT 1 FROM {table} WHERE id=?"))
        .map_err(sql_failed)?;
    for id in ids {
        let id = id
            .as_str()
            .filter(|id| !id.is_empty() && id.encode_utf16().count() <= 512)
            .ok_or_else(|| failed("invalid catalog id"))?;
        if !seen.insert(id) {
            return Err(failed("duplicate catalog id"));
        }
        if stmt.exists([id]).map_err(sql_failed)? {
            result.push(id.to_owned());
        }
    }
    Ok(result)
}

pub(crate) fn membership(conn: &Connection, params: &Value) -> OpResult<Value> {
    // Both sets inform one deletion decision. Never combine two catalog revisions.
    if !params.is_object() {
        return Err(failed("expected membership request"));
    }
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let threads = existing(&tx, "threads", params.get("threadIds"))?;
    let projects = existing(&tx, "projects", params.get("projectIds"))?;
    tx.commit().map_err(sql_failed)?;
    Ok(json!({"existingThreadIds": threads, "existingProjectIds": projects}))
}

/// Bound both the batch and each payload before materialization. Streams never
/// enter the response, even when the caller requests a whole command group.
pub(crate) fn presentations(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread = req_str(params, "threadId")?;
    let ids = params["itemIds"]
        .as_array()
        .filter(|ids| ids.len() <= 32)
        .ok_or_else(|| failed("Invalid presentation batch."))?;
    let commands = params["commands"]
        .as_bool()
        .ok_or_else(|| failed("Missing presentation kind."))?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let mut remaining = 16 * 1024 * 1024;
    let mut results = Vec::with_capacity(ids.len());
    let mut seen = HashSet::new();
    let unavailable = |reason: &str| json!({"status":"unavailable","reason":reason});
    for id in ids {
        let id = id
            .as_str()
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 512 && seen.insert(*s))
            .ok_or_else(|| failed("Invalid presentation item id."))?;
        let Some((kind,state,bytes))=tx.prepare_cached(
            "SELECT type,state,coalesce(octet_length(payload),0) FROM thread_runtime_items WHERE thread_id=? AND item_id=?"
        ).map_err(sql_failed)?.query_row([thread.as_str(),id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,i64>(2)?))).optional().map_err(sql_failed)? else {
            results.push(unavailable("missing"));
            continue;
        };
        let supported = if commands {
            kind == "command_execution"
        } else {
            matches!(
                kind.as_str(),
                "tool_call" | "dynamic_tool_call" | "mcp_tool_call"
            )
        };
        if !supported {
            results.push(unavailable("unsupported"));
            continue;
        }
        if bytes > remaining.min(4 * 1024 * 1024) {
            results.push(unavailable("too_large"));
            continue;
        }
        let raw: Option<String> = tx
            .prepare_cached(
                "SELECT payload FROM thread_runtime_items WHERE thread_id=? AND item_id=?",
            )
            .map_err(sql_failed)?
            .query_row([thread.as_str(), id], |r| r.get(0))
            .map_err(sql_failed)?;
        let mut source = json!({"status":"ready","type":kind,"state":state,"sourceBytes":bytes});
        if let Some(raw) = raw {
            let Ok(payload) = serde_json::from_str::<Value>(&raw) else {
                results.push(unavailable("unsupported"));
                continue;
            };
            source["payload"] = payload;
        }
        remaining -= bytes;
        results.push(source);
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Array(results))
}

/// A launch must never combine a thread with a different revision of its project.
pub(crate) fn thread_context(conn: &Connection, params: &Value) -> OpResult<Value> {
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let saved = thread(&tx, params)?;
    let project_id = params.get("projectId").unwrap_or(&saved["projectId"]);
    let owner = if project_id.is_null() {
        Value::Null
    } else {
        project(&tx, &json!({"id":project_id}))?
    };
    tx.commit().map_err(sql_failed)?;
    let mut context = json!({});
    context["thread"] = saved;
    context["project"] = owner;
    Ok(context)
}

/// Only location and identity are needed for grouping and deletion checks.
pub(crate) fn worktrees(conn: &Connection, params: &Value) -> OpResult<Value> {
    let project = params
        .get("projectId")
        .map(|_| req_str(params, "projectId"))
        .transpose()?;
    let mut stmt=conn.prepare_cached("SELECT t.id,t.project_id,t.worktree_path,t.worktree_branch,p.location_kind FROM threads t JOIN projects p ON t.project_id=p.id WHERE t.worktree_path IS NOT NULL AND t.worktree_path<>'' AND (?1 IS NULL OR t.project_id=?1) ORDER BY t.sort_order,t.rowid").map_err(sql_failed)?;
    let rows=stmt.query_map([project],|row|{
        let mut result=json!({"id":row.get::<_,String>(0)?,"projectId":row.get::<_,String>(1)?,"worktreePath":row.get::<_,String>(2)?,"isWindows":row.get::<_,String>(4)?=="windows"});
        if let Some(branch)=row.get::<_,Option<String>>(3)?.filter(|s|!s.is_empty()){result["worktreeBranch"]=Value::String(branch);}
        Ok(result)
    }).map_err(sql_failed)?;
    Ok(Value::Array(
        rows.collect::<Result<_, _>>().map_err(sql_failed)?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn membership_is_bounded_ordered_and_atomic() -> rusqlite::Result<()> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "CREATE TABLE threads(id TEXT PRIMARY KEY);
            CREATE TABLE projects(id TEXT PRIMARY KEY);
            INSERT INTO threads VALUES ('a'),('b'); INSERT INTO projects VALUES ('p');",
        )?;
        for bad in [
            json!(null),
            json!(["a", "a"]),
            json!([0]),
            json!([""]),
            json!(["🦀".repeat(257)]),
            json!(vec!["a"; 201]),
        ] {
            assert!(membership(&conn, &json!({"threadIds": ["a"],"projectIds":bad})).is_err());
            assert!(conn.is_autocommit());
        }
        let result = membership(
            &conn,
            &json!({"threadIds":["b","missing","a"],"projectIds":["p"]}),
        );
        assert_eq!(
            result.ok(),
            Some(json!({"existingThreadIds":["b","a"],"existingProjectIds":["p"]}))
        );
        Ok(())
    }
}
