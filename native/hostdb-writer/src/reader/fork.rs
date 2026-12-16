//! Fork plans return only attachment work and the new catalog row. The
//! transcript never leaves the profile owner during fork creation.
use super::{
    RUNTIME_ITEM_COLUMNS, RuntimeItemRow, bind_int, bind_text, lookup, op_read_completed_turns,
    query_runtime_items,
};
use crate::writer::{OpResult, failed, json_string, req_str, sql_failed};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub(crate) struct Plan {
    pub thread: Value,
    rows: Vec<RuntimeItemRow>,
    turns: Value,
    proof: String,
}

pub(crate) fn select(
    conn: &Connection,
    params: &Value,
    commit: bool,
) -> OpResult<Result<Plan, &'static str>> {
    let id = req_str(params, "threadId")?;
    let source = req_str(params, "sourceThreadId")?;
    if conn
        .prepare_cached("SELECT 1 FROM threads WHERE id=?")
        .map_err(sql_failed)?
        .exists([&id])
        .map_err(sql_failed)?
    {
        return Ok(Err("alreadyExists"));
    }
    let Some(owner) = conn.query_row("SELECT t.workspace_owner_incarnation FROM threads t JOIN projects p ON p.id=t.project_id WHERE t.id=?", [&source], |row|row.get::<_,String>(0)).optional().map_err(sql_failed)? else {
        return Ok(Err("forkSourceUnavailable"));
    };
    let original = lookup::thread(conn, &json!({"id":source}))?;
    if original["presentationMode"] != "gui"
        || !matches!(
            original["status"].as_str(),
            Some("idle" | "inactive" | "error")
        )
    {
        return Ok(Err("forkSourceActive"));
    }
    let key = json!({"threadId":source});
    let revision = lookup::history_revision(conn, &key)?;
    let proof = hex::encode(Sha256::digest(json_string(&json!([
        owner,
        revision,
        original,
        id,
        params["throughItemId"]
    ]))));
    if commit && params["proof"] != proof {
        return Ok(Err("forkSourceUnavailable"));
    }
    let mut turns = op_read_completed_turns(conn, &key)?;
    let list = turns
        .as_array_mut()
        .ok_or_else(|| failed("Invalid completed turns"))?;
    let Some(anchor) = params
        .get("throughItemId")
        .or_else(|| list.last()?.get("anchorItemId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return Ok(Err("forkBoundaryUnavailable"));
    };
    let Some(index) = list.iter().position(|t| t["anchorItemId"] == anchor) else {
        return Ok(Err("forkBoundaryUnavailable"));
    };
    let Some(end) = conn
        .query_row(
            "SELECT position FROM thread_runtime_items WHERE thread_id=? AND item_id=?",
            rusqlite::params![source, anchor],
            |r| r.get::<_, i64>(0),
        )
        .optional()
        .map_err(sql_failed)?
    else {
        return Ok(Err("forkBoundaryUnavailable"));
    };
    // A subagent can emit descendants beyond the completed turn. Read just
    // their links until we know which ones belong to the selected prefix.
    let columns = if commit {
        RUNTIME_ITEM_COLUMNS
    } else {
        "item_id,position,type,state,payload,NULL,parent_item_id"
    };
    let mut rows = query_runtime_items(
        conn,
        &format!(
            "SELECT {columns} FROM thread_runtime_items WHERE thread_id=? AND position<=? ORDER BY position"
        ),
        &[bind_text(&source), bind_int(end)],
    )?;
    let mut included = HashSet::new();
    let mut excluded = HashSet::new();
    rows.retain(|row| settle(row, &mut included, &mut excluded));
    let Some(boundary) = rows
        .iter()
        .rev()
        .find(|r| r.parent_item_id.is_none())
        .map(|r| r.item_id.clone())
    else {
        return Ok(Err("forkBoundaryActive"));
    };
    let mut late=conn.prepare_cached("SELECT item_id,parent_item_id FROM thread_runtime_items WHERE thread_id=? AND position>? AND parent_item_id IS NOT NULL ORDER BY position").map_err(sql_failed)?;
    let mut child = conn
        .prepare_cached(&format!(
            "SELECT {columns} FROM thread_runtime_items WHERE thread_id=? AND item_id=?"
        ))
        .map_err(sql_failed)?;
    let mut links = late
        .query(rusqlite::params![source, end])
        .map_err(sql_failed)?;
    while let Some(link) = links.next().map_err(sql_failed)? {
        if !included.contains(&link.get::<_, String>(1).map_err(sql_failed)?) {
            continue;
        }
        let row = child
            .query_row(
                [&source, &link.get::<_, String>(0).map_err(sql_failed)?],
                super::read_runtime_item_row,
            )
            .map_err(sql_failed)?;
        if settle(&row, &mut included, &mut excluded) {
            rows.push(row);
        }
    }
    list.truncate(index + 1);
    list[index]["anchorItemId"] = json!(boundary);
    let now = req_str(params, "createdAt")?;
    let mut thread = json!({"id":id,"title":req_str(params,"title")?,"projectId":original["projectId"],
      "agentKind":original["agentKind"],"config":original["config"],"status":"inactive","attention":"none",
      "canResumeWithConfig":true,"archived":false,"done":false,"starred":false,"presentationMode":"gui",
      "threadStatusSource":"server","createdAt":now,"updatedAt":now,
      "forkedFrom":{"version":1,"threadId":source,"title":original["title"],"throughItemId":boundary,
                    "inheritedTurnCount":index+1,"contextStrategy":"transcript"}});
    for field in [
        "agentInstanceId",
        "workspaceId",
        "worktreePath",
        "worktreeBranch",
    ] {
        if let Some(value) = original.get(field) {
            thread[field] = value.clone();
        }
    }
    Ok(Ok(Plan {
        thread,
        rows,
        turns,
        proof,
    }))
}

fn settle(
    row: &RuntimeItemRow,
    included: &mut HashSet<String>,
    excluded: &mut HashSet<String>,
) -> bool {
    let running = row.payload.as_deref().is_some_and(|raw| {
        serde_json::from_str::<Value>(raw).is_ok_and(|p| p["status"] == "running")
    });
    if running
        || matches!(row.item_type.as_str(), "goal" | "pending_request")
        || row
            .parent_item_id
            .as_ref()
            .is_some_and(|parent| excluded.contains(parent))
    {
        excluded.insert(row.item_id.clone());
        return false;
    }
    included.insert(row.item_id.clone());
    true
}

pub(crate) fn prepare(conn: &Connection, params: &Value) -> OpResult<Value> {
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let plan = match select(&tx, params, false)? {
        Ok(plan) => plan,
        Err(reason) => return Ok(json!(reason)),
    };
    let mut attachments = Vec::new();
    for row in &plan.rows {
        if !matches!(row.item_type.as_str(), "user_message" | "assistant_message") {
            continue;
        }
        let Some(raw) = &row.payload else { continue };
        let payload: Value =
            serde_json::from_str(raw).map_err(|_| failed("Invalid fork message"))?;
        if let Some(content) = payload["content"].as_array() {
            for (index, block) in content.iter().enumerate() {
                if matches!(block["kind"].as_str(), Some("image" | "file"))
                    && block["path"].as_str().is_some_and(|p| !p.is_empty())
                {
                    attachments.push(json!({"itemId":row.item_id,"index":index,"block":block}));
                }
            }
        }
    }
    tx.commit().map_err(sql_failed)?;
    Ok(json!({"thread":plan.thread,"proof":plan.proof,"attachments":attachments}))
}

impl Plan {
    pub fn materialize(self, conn: &Connection, params: &Value) -> OpResult<(Value, Value)> {
        let source = req_str(params, "sourceThreadId")?;
        let mut items =
            super::materialize_runtime_items(conn, &source, &self.rows, true, true, true)?;
        let mut edits = HashMap::new();
        for edit in params["copies"]
            .as_array()
            .ok_or_else(|| failed("Missing attachment copies"))?
        {
            let index = edit["index"]
                .as_u64()
                .ok_or_else(|| failed("Invalid attachment index"))?;
            if edits
                .insert((req_str(edit, "itemId")?, index), edit)
                .is_some()
            {
                return Err(failed("Duplicate attachment copy"));
            }
        }
        for item in items
            .as_array_mut()
            .ok_or_else(|| failed("Invalid fork items"))?
        {
            item["state"] = json!("completed");
            if edits.is_empty()
                || !matches!(
                    item["type"].as_str(),
                    Some("user_message" | "assistant_message")
                )
            {
                continue;
            }
            let id = req_str(item, "id")?;
            if let Some(content) = item
                .get_mut("payload")
                .and_then(|p| p.get_mut("content"))
                .and_then(Value::as_array_mut)
            {
                for (index, block) in content.iter_mut().enumerate() {
                    let Some(edit) = edits.remove(&(id.clone(), index as u64)) else {
                        continue;
                    };
                    if block["path"] != req_str(edit, "from")?
                        || !matches!(block["kind"].as_str(), Some("file" | "image"))
                    {
                        return Err(failed("Attachment source changed"));
                    }
                    block["path"] = json!(req_str(edit, "path")?);
                    if block["kind"] == "image" {
                        block["dataUrl"] = json!(req_str(edit, "dataUrl")?);
                    }
                }
            }
        }
        if !edits.is_empty() {
            return Err(failed("Unknown attachment copy"));
        }
        Ok((items, self.turns))
    }
}

pub(crate) fn inherited(conn: &Connection, id: &str, item: &str) -> OpResult<bool> {
    conn.query_row("SELECT EXISTS(SELECT 1 FROM thread_fork_contexts f, json_each(f.content) i WHERE f.thread_id=? AND json_extract(i.value,'$.id')=?)", [id,item],|r|r.get(0)).map_err(sql_failed)
}

/// Launch and checkpoint decisions must see the same incarnation of the
/// thread, its project and its immutable inherited history.
pub(crate) fn context(conn: &Connection, params: &Value, launch: bool) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let thread = lookup::thread(&tx, params)?;
    let mut context = json!({"thread":null,"project":null});
    if !thread.is_null() {
        let fork = !thread["forkedFrom"].is_null();
        if !launch || !thread["forkedFrom"]["transfer"].is_null() {
            context["project"] = lookup::project(&tx, &json!({"id":thread["projectId"]}))?;
        }
        if launch && fork {
            // Once delivered, never materialize even a byte of transcript.
            let content=tx.query_row("SELECT CASE WHEN delivered=1 THEN NULL ELSE content END FROM thread_fork_contexts WHERE thread_id=? AND version=1",[&id],|r|r.get::<_,Option<String>>(0)).optional().map_err(sql_failed)?;
            if let Some(text) = content {
                context["content"] = json!(text);
            }
        }
        if !launch {
            context["inherited"] = json!(fork && inherited(&tx, &id, &req_str(params, "itemId")?)?);
        }
    }
    context["thread"] = thread;
    tx.commit().map_err(sql_failed)?;
    Ok(context)
}
