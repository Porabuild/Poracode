//! Stage a transfer from a private WAL snapshot. Only the descriptor crosses
//! the host pipe. Gzip compression never holds the writer connection.
use std::collections::HashSet;
use std::fs::OpenOptions;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

use flate2::{Compression, write::GzEncoder};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};

use super::{
    RUNTIME_ITEM_COLUMNS, materialize_runtime_items, op_read_completed_turns, read_runtime_item_row,
};
use crate::writer::{OpResult, failed, req_str, sql_failed};

fn io_error(e: std::io::Error) -> crate::writer::OpError {
    failed(e.to_string())
}

pub(crate) struct Export {
    reader: Connection,
    thread_id: String,
    path: PathBuf,
}

impl Export {
    /// A file in the active profile's transfer staging tree is the only
    /// permitted destination. Never replace an existing export.
    pub(crate) fn pin(database: &Path, params: &Value) -> OpResult<Self> {
        let thread_id = req_str(params, "threadId")?;
        let path = PathBuf::from(req_str(params, "itemsGzipPath")?);
        let base = database
            .parent()
            .ok_or_else(|| failed("Missing database parent"))?
            .canonicalize()
            .map_err(io_error)?;
        let dir = path
            .parent()
            .ok_or_else(|| failed("Missing staging directory"))?
            .canonicalize()
            .map_err(io_error)?;
        let relative = dir
            .strip_prefix(base.join("cache").join("thread-transfers"))
            .map_err(|_| failed("Invalid transfer root"))?;
        if relative.components().count() != 3
            || relative.iter().nth(1) != Some(std::ffi::OsStr::new("exports"))
            || path.file_name() != Some(std::ffi::OsStr::new("items.json.gz"))
        {
            return Err(failed("Invalid transfer staging path"));
        }
        let reader = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(sql_failed)?;
        reader.execute_batch("PRAGMA query_only=ON; PRAGMA busy_timeout=250; PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA temp_store=FILE; BEGIN;").map_err(sql_failed)?;
        // BEGIN is deferred. Perform a real read before reporting readiness.
        reader
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?)",
                [&thread_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(sql_failed)?;
        Ok(Self {
            reader,
            thread_id,
            path: dir.join("items.json.gz"),
        })
    }

    pub(crate) fn stage(self) -> OpResult<Value> {
        let mut open = OpenOptions::new();
        open.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open.mode(0o600);
        }
        let file = open.open(&self.path).map_err(io_error)?;
        let result = write_items(&self.reader, &self.thread_id, BufWriter::new(file));
        if result.is_err() || matches!(&result, Ok(Value::Null)) {
            let _ = std::fs::remove_file(&self.path);
        }
        result
    }
}

fn attachment_path(block: &Value) -> Option<&str> {
    let path = block["path"].as_str().filter(|s| !s.is_empty())?;
    match block["kind"].as_str()? {
        "file" => {}
        "image" if block["mimeType"].is_string() && block["dataUrl"].is_string() => {}
        _ => return None,
    }
    if ["mimeType", "name"]
        .iter()
        .any(|field| block.get(*field).is_some_and(|v| !v.is_string()))
        || block
            .get("source")
            .is_some_and(|v| !matches!(v.as_str(), Some("mention" | "attachment")))
    {
        return None;
    }
    Some(path)
}

fn write_items(reader: &Connection, id: &str, output: impl Write) -> OpResult<Value> {
    let mut turns = op_read_completed_turns(reader, &json!({"threadId":id}))?;
    let mut excluded = HashSet::new();
    let mut kept = HashSet::new();
    let mut attachments = indexmap::IndexSet::new();
    let mut anchor = None;
    let mut gzip = GzEncoder::new(output, Compression::default());
    gzip.write_all(b"[").map_err(io_error)?;
    let mut stmt=reader.prepare(&format!("SELECT {RUNTIME_ITEM_COLUMNS} FROM thread_runtime_items WHERE thread_id=? ORDER BY position,item_id")).map_err(sql_failed)?;
    let rows = stmt
        .query_map([id], read_runtime_item_row)
        .map_err(sql_failed)?;
    for row in rows {
        let row = row.map_err(sql_failed)?;
        if matches!(row.item_type.as_str(), "goal" | "pending_request")
            || row
                .parent_item_id
                .as_ref()
                .is_some_and(|p| excluded.contains(p))
        {
            excluded.insert(row.item_id);
            continue;
        }
        let mut mapped =
            materialize_runtime_items(reader, id, std::slice::from_ref(&row), true, true, true)?;
        let item = &mut mapped[0];
        if item["payload"]["status"] == "running" {
            excluded.insert(row.item_id);
            continue;
        }
        if matches!(row.item_type.as_str(), "user_message" | "assistant_message")
            && let Some(blocks) = item["payload"]["content"].as_array()
        {
            for path in blocks.iter().filter_map(attachment_path) {
                attachments.insert(path.to_owned());
            }
        }
        if item.get("parentItemId").is_none() {
            anchor = Some(row.item_id.clone());
        }
        if !kept.is_empty() {
            gzip.write_all(b",").map_err(io_error)?;
        }
        kept.insert(row.item_id);
        item["state"] = json!("completed");
        serde_json::to_writer(&mut gzip, &*item).map_err(|e| failed(e.to_string()))?;
    }
    gzip.write_all(b"]").map_err(io_error)?;
    gzip.finish().map_err(io_error)?.flush().map_err(io_error)?;
    let Some(through) = anchor else {
        return Ok(Value::Null);
    };
    if let Some(turns) = turns.as_array_mut() {
        turns.retain(|t| t["anchorItemId"].as_str().is_none_or(|a| kept.contains(a)));
    }
    Ok(
        json!({"throughItemId":through,"itemCount":kept.len(),"turns":turns,"attachmentCandidatePaths":attachments.into_iter().collect::<Vec<_>>()}),
    )
}
