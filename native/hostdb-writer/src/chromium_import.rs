//! Read-only Chromium browser SQLite snapshot reader for desktop import.
//!
//! Opens a caller-snapshotted Chromium `Login Data` or `Cookies` database
//! strictly read-only (`SQLITE_OPEN_READ_ONLY`, `PRAGMA query_only = ON`,
//! `PRAGMA trusted_schema = OFF`), enforces bounded request, row, blob, and
//! output sizes, and emits JSON with base64-encoded encrypted blobs.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use serde_json::{Value, json};

const MAX_REQUEST_BYTES: usize = 64 * 1024;
const MAX_ROWS: usize = 100_000;
const MAX_TEXT_BYTES: usize = 16 * 1024 * 1024;
const MAX_BLOB_BYTES: usize = 16 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum ChromiumImportRequest {
    Logins { path: PathBuf },
    Cookies { path: PathBuf },
}

pub struct ChromiumImportError {
    pub code: &'static str,
    pub message: String,
}

impl ChromiumImportError {
    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            code: "bad-request",
            message: message.into(),
        }
    }

    fn read_failed(message: impl Into<String>) -> Self {
        Self {
            code: "chromium-import-failed",
            message: message.into(),
        }
    }
}

pub fn serve_stdio(
    stdin: &mut impl Read,
    stdout: &mut impl Write,
) -> Result<(), ChromiumImportError> {
    let mut raw = Vec::new();
    stdin
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|error| ChromiumImportError::bad_request(error.to_string()))?;
    if raw.len() > MAX_REQUEST_BYTES {
        return Err(ChromiumImportError::bad_request(
            "Chromium import request exceeds size limit.",
        ));
    }
    let request: ChromiumImportRequest = serde_json::from_slice(&raw)
        .map_err(|error| ChromiumImportError::bad_request(error.to_string()))?;
    let payload = execute_request(&request)?;
    let encoded = serde_json::to_vec(&payload)
        .map_err(|error| ChromiumImportError::read_failed(error.to_string()))?;
    if encoded.len() > MAX_OUTPUT_BYTES {
        return Err(ChromiumImportError::read_failed(
            "Chromium import response exceeds size limit.",
        ));
    }
    stdout
        .write_all(&encoded)
        .map_err(|error| ChromiumImportError::read_failed(error.to_string()))?;
    stdout
        .write_all(b"\n")
        .map_err(|error| ChromiumImportError::read_failed(error.to_string()))?;
    stdout
        .flush()
        .map_err(|error| ChromiumImportError::read_failed(error.to_string()))?;
    Ok(())
}

fn execute_request(request: &ChromiumImportRequest) -> Result<Value, ChromiumImportError> {
    match request {
        ChromiumImportRequest::Logins { path } => read_logins(path),
        ChromiumImportRequest::Cookies { path } => read_cookies(path),
    }
}

fn open_read_only(path: &Path) -> Result<Connection, ChromiumImportError> {
    if !path.is_absolute() {
        return Err(ChromiumImportError::bad_request(
            "Chromium database path must be absolute.",
        ));
    }
    let metadata = fs::symlink_metadata(path)
        .map_err(|_| ChromiumImportError::read_failed("Chromium database is unavailable."))?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(ChromiumImportError::bad_request(
            "Chromium database path must be a regular file.",
        ));
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| ChromiumImportError::read_failed("Unable to open Chromium database."))?;
    conn.busy_timeout(Duration::from_millis(750))
        .map_err(|_| ChromiumImportError::read_failed("Unable to configure Chromium database."))?;
    conn.execute_batch("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;")
        .map_err(|_| {
            ChromiumImportError::read_failed("Unable to lock Chromium database read-only.")
        })?;
    Ok(conn)
}

fn read_logins(path: &Path) -> Result<Value, ChromiumImportError> {
    let conn = open_read_only(path)?;
    let mut stmt = conn
        .prepare(
            "SELECT origin_url, action_url, signon_realm, username_value, password_value, \
             blacklisted_by_user FROM logins",
        )
        .map_err(|_| ChromiumImportError::read_failed("Unable to query Chromium logins."))?;
    let mut rows_iter = stmt
        .query([])
        .map_err(|_| ChromiumImportError::read_failed("Unable to read Chromium logins."))?;
    let mut rows = Vec::new();
    while let Some(row) = rows_iter
        .next()
        .map_err(|_| ChromiumImportError::read_failed("Unable to iterate Chromium logins."))?
    {
        if rows.len() >= MAX_ROWS {
            return Err(ChromiumImportError::read_failed(
                "Chromium logins exceed row limit.",
            ));
        }
        let origin_url = opt_text_value(row.get_ref(0).map_err(column_err)?)?;
        let action_url = opt_text_value(row.get_ref(1).map_err(column_err)?)?;
        let signon_realm = opt_text_value(row.get_ref(2).map_err(column_err)?)?;
        let username_value = opt_text_value(row.get_ref(3).map_err(column_err)?)?;
        let password_value_base64 = blob_base64(row.get_ref(4).map_err(column_err)?)?;
        let blacklisted_by_user = scalar_to_json(row.get_ref(5).map_err(column_err)?)?;
        rows.push(json!({
            "origin_url": origin_url,
            "action_url": action_url,
            "signon_realm": signon_realm,
            "username_value": username_value,
            "password_value_base64": password_value_base64,
            "blacklisted_by_user": blacklisted_by_user,
        }));
    }
    Ok(json!({ "rows": rows }))
}

fn read_cookie_database_version(conn: &Connection) -> i64 {
    let Ok(mut stmt) = conn.prepare("SELECT value FROM meta WHERE key = 'version' LIMIT 1") else {
        return 0;
    };
    let Ok(mut rows) = stmt.query([]) else {
        return 0;
    };
    let Ok(Some(row)) = rows.next() else {
        return 0;
    };
    let Ok(value) = row.get_ref(0) else {
        return 0;
    };
    match value {
        ValueRef::Integer(version) if version >= 0 => version,
        ValueRef::Real(version)
            if version.is_finite()
                && version >= 0.0
                && version.fract() == 0.0
                && version <= i64::MAX as f64 =>
        {
            version as i64
        }
        ValueRef::Text(bytes) => std::str::from_utf8(bytes)
            .ok()
            .and_then(|text| text.trim().parse::<i64>().ok())
            .filter(|version| *version >= 0)
            .unwrap_or(0),
        _ => 0,
    }
}

fn read_cookies(path: &Path) -> Result<Value, ChromiumImportError> {
    let conn = open_read_only(path)?;
    let database_version = read_cookie_database_version(&conn);
    let has_partition_key = database_version >= 15;
    let sql = if has_partition_key {
        "SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, \
         is_httponly, samesite, top_frame_site_key FROM cookies"
    } else {
        "SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, \
         is_httponly, samesite FROM cookies"
    };
    let mut stmt = conn
        .prepare(sql)
        .map_err(|_| ChromiumImportError::read_failed("Unable to query Chromium cookies."))?;
    let mut rows_iter = stmt
        .query([])
        .map_err(|_| ChromiumImportError::read_failed("Unable to read Chromium cookies."))?;
    let mut cookies = Vec::new();
    while let Some(row) = rows_iter
        .next()
        .map_err(|_| ChromiumImportError::read_failed("Unable to iterate Chromium cookies."))?
    {
        if cookies.len() >= MAX_ROWS {
            return Err(ChromiumImportError::read_failed(
                "Chromium cookies exceed row limit.",
            ));
        }
        let host_key = opt_text_value(row.get_ref(0).map_err(column_err)?)?;
        let name = opt_text_value(row.get_ref(1).map_err(column_err)?)?;
        let value = opt_text_value(row.get_ref(2).map_err(column_err)?)?;
        let encrypted_value_base64 = blob_base64(row.get_ref(3).map_err(column_err)?)?;
        let cookie_path = opt_text_value(row.get_ref(4).map_err(column_err)?)?;
        let expires_utc = scalar_to_json(row.get_ref(5).map_err(column_err)?)?;
        let is_secure = scalar_to_json(row.get_ref(6).map_err(column_err)?)?;
        let is_httponly = scalar_to_json(row.get_ref(7).map_err(column_err)?)?;
        let samesite = scalar_to_json(row.get_ref(8).map_err(column_err)?)?;
        let top_frame_site_key = if has_partition_key {
            opt_text_value(row.get_ref(9).map_err(column_err)?)?
        } else {
            Value::Null
        };
        cookies.push(json!({
            "host_key": host_key,
            "name": name,
            "value": value,
            "encrypted_value_base64": encrypted_value_base64,
            "path": cookie_path,
            "expires_utc": expires_utc,
            "is_secure": is_secure,
            "is_httponly": is_httponly,
            "samesite": samesite,
            "top_frame_site_key": top_frame_site_key,
        }));
    }
    Ok(json!({
        "databaseVersion": database_version,
        "cookies": cookies,
    }))
}

fn column_err(_error: rusqlite::Error) -> ChromiumImportError {
    ChromiumImportError::read_failed("Unable to decode Chromium database column.")
}

fn opt_text_value(value: ValueRef<'_>) -> Result<Value, ChromiumImportError> {
    match value {
        ValueRef::Text(bytes) => {
            if bytes.len() > MAX_TEXT_BYTES {
                return Err(ChromiumImportError::read_failed(
                    "Chromium database text value exceeds limit.",
                ));
            }
            Ok(Value::String(String::from_utf8_lossy(bytes).into_owned()))
        }
        _ => Ok(Value::Null),
    }
}

fn blob_base64(value: ValueRef<'_>) -> Result<String, ChromiumImportError> {
    match value {
        ValueRef::Blob(bytes) => {
            if bytes.len() > MAX_BLOB_BYTES {
                return Err(ChromiumImportError::read_failed(
                    "Chromium database blob value exceeds limit.",
                ));
            }
            Ok(STANDARD.encode(bytes))
        }
        _ => Ok(String::new()),
    }
}

fn scalar_to_json(value: ValueRef<'_>) -> Result<Value, ChromiumImportError> {
    match value {
        ValueRef::Null => Ok(Value::Null),
        ValueRef::Integer(number) => Ok(Value::Number(number.into())),
        ValueRef::Real(number) => {
            Ok(serde_json::Number::from_f64(number).map_or(Value::Null, Value::Number))
        }
        ValueRef::Text(bytes) => {
            if bytes.len() > MAX_TEXT_BYTES {
                return Err(ChromiumImportError::read_failed(
                    "Chromium database text value exceeds limit.",
                ));
            }
            Ok(Value::String(String::from_utf8_lossy(bytes).into_owned()))
        }
        ValueRef::Blob(_) => Ok(Value::Null),
    }
}

pub fn run_cli() -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut input = stdin.lock();
    let mut output = stdout.lock();
    if let Err(error) = serve_stdio(&mut input, &mut output) {
        return Err(io::Error::other(format!(
            "error[{}]: {}",
            error.code, error.message
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn run_stdio(request: &Value) -> Result<Value, ChromiumImportError> {
        let input = serde_json::to_vec(request)
            .map_err(|e| ChromiumImportError::bad_request(e.to_string()))?;
        let mut cursor = Cursor::new(input);
        let mut out = Vec::new();
        serve_stdio(&mut cursor, &mut out)?;
        serde_json::from_slice(&out).map_err(|e| ChromiumImportError::read_failed(e.to_string()))
    }

    #[test]
    fn reads_logins_and_base64_encodes_encrypted_password_blobs() -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let db_path = dir.path().join("Login Data");
        {
            let conn = Connection::open(&db_path).map_err(|e| e.to_string())?;
            conn.execute_batch(
                "CREATE TABLE logins (origin_url TEXT, action_url TEXT, signon_realm TEXT, \
                 username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER);",
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO logins VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params![
                    "https://example.test/login",
                    "",
                    "",
                    "alice",
                    b"v10secret-blob".as_slice(),
                    0_i64
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        let response =
            run_stdio(&json!({ "kind": "logins", "path": db_path })).map_err(|e| e.message)?;
        assert_eq!(
            response,
            json!({
                "rows": [{
                    "origin_url": "https://example.test/login",
                    "action_url": "",
                    "signon_realm": "",
                    "username_value": "alice",
                    "password_value_base64": STANDARD.encode(b"v10secret-blob"),
                    "blacklisted_by_user": 0,
                }]
            })
        );
        Ok(())
    }

    #[test]
    fn reads_cookies_with_and_without_partition_key_column() -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let legacy_path = dir.path().join("CookiesLegacy");
        {
            let conn = Connection::open(&legacy_path).map_err(|e| e.to_string())?;
            conn.execute_batch(
                "CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, \
                 encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, \
                 is_httponly INTEGER, samesite INTEGER);",
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO cookies VALUES ('.legacy.test', 'sid', 'plain', zeroblob(0), '/', 0, 1, 1, 1)",
                [],
            )
            .map_err(|e| e.to_string())?;
        }
        let legacy =
            run_stdio(&json!({ "kind": "cookies", "path": legacy_path })).map_err(|e| e.message)?;
        assert_eq!(legacy["databaseVersion"], 0);
        assert_eq!(legacy["cookies"][0]["name"], "sid");
        assert_eq!(legacy["cookies"][0]["top_frame_site_key"], Value::Null);

        let v24_path = dir.path().join("CookiesV24");
        {
            let conn = Connection::open(&v24_path).map_err(|e| e.to_string())?;
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT, value TEXT); \
                 INSERT INTO meta VALUES ('version', '24'); \
                 CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, \
                 encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, \
                 is_httponly INTEGER, samesite INTEGER, top_frame_site_key TEXT);",
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO cookies VALUES (?1, 'session', '', ?2, '/', 13500000000000000, 1, 1, 2, 'https://top.test')",
                rusqlite::params![".example.test", b"v20payload".as_slice()],
            )
            .map_err(|e| e.to_string())?;
        }
        let modern =
            run_stdio(&json!({ "kind": "cookies", "path": v24_path })).map_err(|e| e.message)?;
        assert_eq!(modern["databaseVersion"], 24);
        assert_eq!(
            modern["cookies"][0]["encrypted_value_base64"],
            STANDARD.encode(b"v20payload")
        );
        assert_eq!(
            modern["cookies"][0]["top_frame_site_key"],
            "https://top.test"
        );
        Ok(())
    }

    #[test]
    fn refuses_relative_and_missing_paths() -> std::io::Result<()> {
        let rel = run_stdio(&json!({ "kind": "logins", "path": "relative/Login Data" }));
        assert!(matches!(
            rel,
            Err(ChromiumImportError {
                code: "bad-request",
                ..
            })
        ));
        let missing_dir = tempfile::tempdir()?;
        let missing = run_stdio(&json!({
            "kind": "cookies",
            "path": missing_dir.path().join("poracode-chromium-db")
        }));
        assert!(matches!(
            missing,
            Err(ChromiumImportError {
                code: "chromium-import-failed",
                ..
            })
        ));
        Ok(())
    }
}
