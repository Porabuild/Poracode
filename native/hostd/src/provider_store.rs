//! Fixed, read-only provider queries. Requests and replies stay on private pipes.
//! The process lifetime bounds time spent inside third-party SQLite databases.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, Read},
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Query {
    CursorCheckpoint { path: PathBuf, agent_id: String },
    DevinSessions { path: PathBuf, cwd: String },
    OpenCodeAccount { path: PathBuf },
}

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn open(path: &Path) -> Result<Connection> {
    if !path.is_file() {
        return Err("missing store".into());
    }
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(Duration::from_millis(750))?;
    db.execute_batch("PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;")?;
    Ok(db)
}

fn table(db: &Connection, name: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [name],
        |row| row.get(0),
    )
}

fn read(query: Query) -> Result<Value> {
    match query {
        Query::CursorCheckpoint { path, agent_id } => {
            let index = open(&path.join("index.db"))?;
            let id: String = index.query_row(
"SELECT json_extract(latest_checkpoint_ref_json,'$.blobId') FROM agents WHERE agent_id=?1",
[&agent_id],|row|row.get(0),
)?;
            let folder = format!("agent-{}", crate::auth::sha256_hex(&agent_id));
            let db = open(&path.join("agents").join(folder).join("store.db"))?;
            let data: Vec<u8> = db.query_row(
                "SELECT data FROM blobs WHERE id=?1 AND length(data)<=?2",
                rusqlite::params![id, 48 * 1024 * 1024],
                |row| row.get(0),
            )?;
            Ok(Value::String(STANDARD.encode(data)))
        }
        Query::DevinSessions { path, cwd } => {
            let db = open(&path)?;
            let mut stmt = db.prepare(
                "SELECT id FROM sessions WHERE working_directory=?1 AND typeof(id)='text'",
            )?;
            let rows = stmt.query_map([cwd], |row| row.get::<_, String>(0))?;
            Ok(json!(rows.collect::<rusqlite::Result<Vec<_>>>()?))
        }
        Query::OpenCodeAccount { path } => {
            let db = open(&path)?;
            // Only a missing table permits consulting the old JSON profile.
            if !table(&db, "credential")? {
                return Ok(Value::Null);
            }
            let mut stmt = db.prepare(
                "SELECT integration_id,json_extract(value,'$.key') FROM credential
               WHERE integration_id IN ('opencode-go','opencode') AND active=1
               AND json_valid(value) AND json_extract(value,'$.type')='key'
               AND json_type(value,'$.key')='text'
               ORDER BY CASE integration_id WHEN 'opencode-go' THEN 0 ELSE 1 END",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let key: String = row.get(1)?;
                if !key.trim().is_empty() {
                    let plan = if row.get::<_, String>(0)? == "opencode-go" {
                        "Go"
                    } else {
                        "Zen"
                    };
                    return Ok(json!({"credential":{"apiKey":key.trim(),"plan":plan}}));
                }
            }
            Ok(json!({}))
        }
    }
}

/// Serve exactly one typed request. Never echo database contents in errors.
pub fn serve() -> Result<()> {
    let query = serde_json::from_reader(io::stdin().lock().take(256 * 1024))?;
    serde_json::to_writer(io::stdout().lock(), &read(query)?)?;
    Ok(())
}
