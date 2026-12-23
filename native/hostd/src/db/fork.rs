//! Forking a conversation. The writer selects and commits the settled prefix;
//! the host copies the attachment files that prefix owns in between, so file
//! I/O never runs inside a database transaction.

use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

use poracode_hostdb_writer::writer::{execute_op, now_iso};
use rusqlite::Connection;
use serde_json::{Value, json};

use super::{EmbeddedDb, ForkThreadError, thread_row_locked};
use crate::events::EventBus;

const ATTACHMENT_UNAVAILABLE: &str = "The fork's saved conversation is unavailable.";

impl EmbeddedDb {
    /// Copy a settled, idle chat through `through_item_id` (default: its last
    /// completed turn) into a new inactive one, returning its stored record.
    pub fn fork_thread(
        &self,
        thread_id: &str,
        source_thread_id: &str,
        title: &str,
        through_item_id: Option<&str>,
        sort_order: i64,
        events: &EventBus,
    ) -> Result<Value, ForkThreadError> {
        if thread_id.trim().is_empty()
            || source_thread_id.trim().is_empty()
            || title.trim().is_empty()
        {
            return Err(ForkThreadError::Invalid(
                "threadId, sourceThreadId, and title must be non-empty strings".to_owned(),
            ));
        }
        let mut request = json!({
            "threadId": thread_id,
            "sourceThreadId": source_thread_id,
            "title": title,
            "createdAt": now_iso(),
            "sortOrder": sort_order,
            "currentEpoch": null,
            "gap": null,
        });
        if let Some(item) = through_item_id {
            request["throughItemId"] = json!(item);
        }
        let database =
            |error: poracode_hostdb_writer::writer::OpError| ForkThreadError::Db(error.message);
        let (plan, attachments) = {
            let conn = self.lock();
            self.drain_states(&conn, true)
                .map_err(ForkThreadError::Db)?;
            let plan = execute_op(&conn, "plan_thread_fork", &request).map_err(database)?;
            if let Some(reason) = plan.as_str() {
                return Err(refusal(&conn, reason, &request));
            }
            let attachments = conn
                .path()
                .and_then(|path| Path::new(path).parent())
                .map(|data| data.join("attachments"));
            (plan, attachments)
        };
        request["copies"] = copy_attachments(attachments, thread_id, &plan["attachments"])?;
        // The commit refuses when the source moved on while files were copied.
        request["proof"] = plan["proof"].clone();

        let conn = self.lock();
        self.drain_states(&conn, true)
            .map_err(ForkThreadError::Db)?;
        let outcome = execute_op(&conn, "fork_thread_snapshot", &request).map_err(database)?;
        if outcome != "applied" {
            let reason = outcome.as_str().unwrap_or_default();
            return Err(refusal(&conn, reason, &request));
        }
        let stored =
            execute_op(&conn, "read_thread", &json!({ "id": thread_id })).map_err(database)?;
        let row = thread_row_locked(&conn, thread_id)
            .map_err(ForkThreadError::Db)?
            .unwrap_or_else(|| stored.clone());
        events.publish(json!({
            "type": "thread-upserted",
            "kind": "thread-upserted",
            "thread": row,
        }));
        Ok(stored)
    }
}

fn refusal(conn: &Connection, reason: &str, request: &Value) -> ForkThreadError {
    let message = match reason {
        "alreadyExists" => return ForkThreadError::AlreadyExists,
        "forkSourceUnavailable" => return ForkThreadError::SourceNotFound,
        "forkSourceActive" => "Wait for the source conversation to finish before forking.",
        "forkBoundaryActive" => "The selected turn still contains active work.",
        _ => {
            let missing = request["throughItemId"].as_str().is_some_and(|item| {
                execute_op(
                    conn,
                    "read_thread_runtime_item",
                    &json!({ "threadId": request["sourceThreadId"], "itemId": item }),
                )
                .is_ok_and(|item| item.is_null())
            });
            if missing {
                return ForkThreadError::ItemNotFound;
            }
            "Choose a completed turn to fork from."
        }
    };
    ForkThreadError::Invalid(message.to_owned())
}

/// Give the fork its own copy of every attached file that lives in attachment
/// storage, so deleting the source cannot break it. Mentions of other files
/// stay references.
fn copy_attachments(
    root: Option<PathBuf>,
    thread_id: &str,
    planned: &Value,
) -> Result<Value, ForkThreadError> {
    let unavailable = || ForkThreadError::Invalid(ATTACHMENT_UNAVAILABLE.to_owned());
    let mut copies = Vec::new();
    let Some(root) = root else {
        return Ok(Value::Array(copies));
    };
    let mut copied: HashMap<&str, String> = HashMap::new();
    let mut real_root = None;
    for entry in planned.as_array().into_iter().flatten() {
        let Some(from) = entry["block"]["path"].as_str() else {
            continue;
        };
        let source = Path::new(from);
        if real_root.is_none() {
            real_root = fs::canonicalize(&root).ok();
        }
        // Uploads hand out resolved paths, so compare against both spellings.
        if !is_inside(&root, source)
            && !real_root
                .as_deref()
                .is_some_and(|real| is_inside(real, source))
        {
            continue;
        }
        let path = if let Some(path) = copied.get(from) {
            path.clone()
        } else {
            let real = fs::canonicalize(source).map_err(|_| unavailable())?;
            if !real_root
                .as_deref()
                .is_some_and(|root| real.starts_with(root))
            {
                return Err(unavailable());
            }
            let name = source.file_name().and_then(|name| name.to_str());
            let saved = fs::read(&real)
                .and_then(|bytes| {
                    crate::managed_upload::save_attachment(
                        &root,
                        thread_id,
                        name.unwrap_or("attachment"),
                        &bytes,
                    )
                })
                .map_err(|_| unavailable())?;
            // Stored paths are spelled like the root, not resolved.
            let (Some(folder), Some(file)) =
                (saved.parent().and_then(Path::file_name), saved.file_name())
            else {
                return Err(unavailable());
            };
            let path = root.join(folder).join(file).to_string_lossy().into_owned();
            copied.insert(from, path.clone());
            path
        };
        let url = crate::native_supervisor::acp_registry::to_local_file_url(Path::new(&path));
        copies.push(json!({
            "itemId": entry["itemId"],
            "index": entry["index"],
            "from": from,
            "path": path,
            "dataUrl": url,
        }));
    }
    Ok(Value::Array(copies))
}

/// Whether `path` names something below `root`, without touching the disk.
fn is_inside(root: &Path, path: &Path) -> bool {
    let fold = |component: Component<'_>| {
        let text = component.as_os_str().to_string_lossy().into_owned();
        if cfg!(windows) {
            text.to_lowercase()
        } else {
            text
        }
    };
    let mut rest = path.components();
    root.components()
        .all(|wanted| rest.next().is_some_and(|part| fold(part) == fold(wanted)))
        && rest.clone().next().is_some()
        && rest.all(|part| !matches!(part, Component::ParentDir))
}
