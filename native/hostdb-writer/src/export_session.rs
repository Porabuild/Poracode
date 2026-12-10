//! Read-only `--export-session` subcommand: streams one persisted thread's
//! session export JSON to stdout inside a single read-only SQLite snapshot
//! transaction, mirroring `src/server/sessionExportSnapshot.ts` byte-for-byte
//! (public header summary, `mapRuntimeItemRows` semantics including stream
//! heads/tails, inline-image rehydration and the codex file-change payload
//! projection, completed turns, context usage, and the terminal scrollback
//! record with UTF-16 code-unit lengths).
//!
//! Protocol: stdout carries only the export JSON document (single line,
//! trailing `\n`). Stderr carries one JSON object per line:
//! `{"kind":"ready"}` once the snapshot transaction is established (the
//! thread row has been read inside `BEGIN`), then either
//! `{"kind":"complete","bytes":N,"sha256":"..."}` after the document, or
//! `{"kind":"error","code":...,"message":...}` on failure (non-zero exit).

use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use rusqlite::{Connection, OpenFlags, params};
use sha2::{Digest, Sha256};

use crate::migrations::transforms::js_len;

pub const SESSION_EXPORT_FORMAT_VERSION: i64 = 1;

const HEAD_CHARS: i64 = 256_000;
const HEAD_BLOCK_CHARS: i64 = 8_192;
const MAX_SCROLLBACK_CHARS: usize = 200_000;
const MAX_COLUMN_CHANGES: usize = 2_049;
const MAX_GENERATION_BOUNDARIES: usize = 256;
const MAX_SAFE_INTEGER: i64 = (1i64 << 53) - 1;
const CODEX_FORMAT_OWNER_KEY: &str = "codex.file-change/v1";
const CODEX_MAX_STORED_JSON_UNITS: i64 = 512 * 1024;
const CODEX_MAX_INSPECTED_DIFF_UNITS: i64 = 256 * 1024;
const CODEX_MAX_CHANGES_PER_SOURCE: usize = 64;

#[derive(Debug, Clone)]
pub struct ExportError {
    pub code: String,
    pub message: String,
}

impl ExportError {
    fn failed(message: impl Into<String>) -> Self {
        Self {
            code: "export_failed".to_string(),
            message: message.into(),
        }
    }
    fn not_found() -> Self {
        Self {
            code: "not_found".to_string(),
            message: "Persisted session not found.".to_string(),
        }
    }
    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            code: "bad_request".to_string(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ExportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

pub type ExportResult<T> = Result<T, ExportError>;

fn failed<T>(message: impl Into<String>) -> ExportResult<T> {
    Err(ExportError::failed(message))
}

#[derive(Debug, Clone)]
pub struct ExportSummary {
    pub bytes: u64,
    pub sha256: String,
}

// ---------------------------------------------------------------------------
// JSON value tree over UTF-16 code units.
// JS strings may hold lone surrogate halves (stream heads split at surrogate
// pairs, scrollback chunks are UTF-16LE blobs) that neither Rust `String` nor
// `serde_json` can represent, so values are carried as `Vec<u16>` and emitted
// with `JSON.stringify` escaping (lone surrogates become `\udXXX`).
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
enum JNum {
    Int(i64),
    UInt(u64),
    Float(f64),
}

#[derive(Clone, Debug, PartialEq)]
enum JVal {
    Null,
    Bool(bool),
    Num(JNum),
    Str(Vec<u16>),
    Arr(Vec<JVal>),
    Obj(Vec<(Vec<u16>, JVal)>),
}

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn lossy(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

fn js_to_string_units(value: &JVal) -> Vec<u16> {
    match value {
        JVal::Null => units("null"),
        JVal::Bool(flag) => units(if *flag { "true" } else { "false" }),
        JVal::Num(_) | JVal::Str(_) => {
            if let JVal::Str(text) = value {
                text.clone()
            } else {
                let mut out = String::new();
                emit_jval(value, &mut out);
                units(&out)
            }
        }
        JVal::Arr(items) => {
            let mut out: Vec<u16> = Vec::new();
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',' as u16);
                }
                out.extend(js_to_string_units(item));
            }
            out
        }
        JVal::Obj(_) => units("[object Object]"),
    }
}

impl JVal {
    fn as_obj(&self) -> Option<&Vec<(Vec<u16>, JVal)>> {
        match self {
            JVal::Obj(map) => Some(map),
            _ => None,
        }
    }
    fn get(&self, key: &str) -> Option<&JVal> {
        let wanted = units(key);
        self.as_obj()?
            .iter()
            .find(|(k, _)| *k == wanted)
            .map(|(_, v)| v)
    }
    fn get_mut(&mut self, key: &str) -> Option<&mut JVal> {
        let wanted = units(key);
        match self {
            JVal::Obj(map) => map.iter_mut().find(|(k, _)| *k == wanted).map(|(_, v)| v),
            _ => None,
        }
    }
    fn has(&self, key: &str) -> bool {
        self.get(key).is_some()
    }
    fn is_true_key(&self, key: &str) -> bool {
        matches!(self.get(key), Some(JVal::Bool(true)))
    }
    fn str_key(&self, key: &str) -> Option<&Vec<u16>> {
        match self.get(key) {
            Some(JVal::Str(text)) => Some(text),
            _ => None,
        }
    }
    fn insert(&mut self, key: &str, value: JVal) {
        let wanted = units(key);
        if let JVal::Obj(map) = self {
            if let Some((_, slot)) = map.iter_mut().find(|(k, _)| *k == wanted) {
                *slot = value;
                return;
            }
            map.push((wanted, value));
        }
    }
}

fn safe_int(value: &JVal) -> Option<i64> {
    match value {
        JVal::Num(JNum::Int(n)) => Some(*n).filter(|n| n.abs() <= MAX_SAFE_INTEGER),
        JVal::Num(JNum::UInt(n)) => i64::try_from(*n).ok().filter(|v| *v <= MAX_SAFE_INTEGER),
        JVal::Num(JNum::Float(n)) => {
            if n.is_finite() && n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER as f64 {
                Some(*n as i64)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn emit_string_units(text: &[u16], out: &mut String) {
    out.push('"');
    let mut index = 0;
    while index < text.len() {
        let unit = text[index];
        match unit {
            0x22 => out.push_str("\\\""),
            0x5C => out.push_str("\\\\"),
            0x08 => out.push_str("\\b"),
            0x0C => out.push_str("\\f"),
            0x0A => out.push_str("\\n"),
            0x0D => out.push_str("\\r"),
            0x09 => out.push_str("\\t"),
            0x00..=0x1F => out.push_str(&format!("\\u{unit:04x}")),
            0xD800..=0xDBFF => {
                let next = text.get(index + 1).copied();
                if let Some(low @ 0xDC00..=0xDFFF) = next {
                    let scalar =
                        0x1_0000 + (((unit as u32) - 0xD800) << 10) + ((low as u32) - 0xDC00);
                    out.push(char::from_u32(scalar).unwrap_or('\u{FFFD}'));
                    index += 1;
                } else {
                    out.push_str(&format!("\\u{unit:04x}"));
                }
            }
            0xDC00..=0xDFFF => out.push_str(&format!("\\u{unit:04x}")),
            _ => out.push(char::from_u32(unit as u32).unwrap_or('\u{FFFD}')),
        }
        index += 1;
    }
    out.push('"');
}

fn emit_jval(value: &JVal, out: &mut String) {
    match value {
        JVal::Null => out.push_str("null"),
        JVal::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        JVal::Num(JNum::Int(n)) => out.push_str(&n.to_string()),
        JVal::Num(JNum::UInt(n)) => out.push_str(&n.to_string()),
        JVal::Num(JNum::Float(n)) => {
            if n.is_finite() {
                let mut buffer = ryu_js::Buffer::new();
                out.push_str(buffer.format(*n));
            } else {
                out.push_str("null");
            }
        }
        JVal::Str(text) => emit_string_units(text, out),
        JVal::Arr(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                emit_jval(item, out);
            }
            out.push(']');
        }
        JVal::Obj(map) => {
            out.push('{');
            for (index, (key, item)) in map.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                emit_string_units(key, out);
                out.push(':');
                emit_jval(item, out);
            }
            out.push('}');
        }
    }
}

fn jval_string(value: &JVal) -> String {
    let mut out = String::new();
    emit_jval(value, &mut out);
    out
}

struct JParser {
    units: Vec<u16>,
    pos: usize,
}

impl JParser {
    fn parse(text: &str) -> Result<JVal, String> {
        let mut parser = JParser {
            units: units(text),
            pos: 0,
        };
        parser.skip_ws();
        let value = parser.parse_value(0)?;
        parser.skip_ws();
        if parser.pos != parser.units.len() {
            return Err("trailing characters".to_string());
        }
        Ok(value)
    }

    fn peek(&self) -> Option<u16> {
        self.units.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(0x20 | 0x09 | 0x0A | 0x0D)) {
            self.pos += 1;
        }
    }

    fn parse_value(&mut self, depth: usize) -> Result<JVal, String> {
        if depth > 512 {
            return Err("nesting too deep".to_string());
        }
        match self.peek() {
            Some(0x7B) => self.parse_object(depth),
            Some(0x5B) => self.parse_array(depth),
            Some(0x22) => Ok(JVal::Str(self.parse_string()?)),
            Some(0x2D | 0x30..=0x39) => self.parse_number(),
            Some(_) => {
                if self.consume_word("true") {
                    Ok(JVal::Bool(true))
                } else if self.consume_word("false") {
                    Ok(JVal::Bool(false))
                } else if self.consume_word("null") {
                    Ok(JVal::Null)
                } else {
                    Err("unexpected token".to_string())
                }
            }
            None => Err("unexpected end".to_string()),
        }
    }

    fn consume_word(&mut self, word: &str) -> bool {
        let word_units = units(word);
        if self.units.len() - self.pos >= word_units.len()
            && self.units[self.pos..self.pos + word_units.len()] == word_units[..]
        {
            self.pos += word_units.len();
            true
        } else {
            false
        }
    }

    fn parse_object(&mut self, depth: usize) -> Result<JVal, String> {
        self.pos += 1;
        let mut map: Vec<(Vec<u16>, JVal)> = Vec::new();
        self.skip_ws();
        if self.peek() == Some(0x7D) {
            self.pos += 1;
            return Ok(JVal::Obj(map));
        }
        loop {
            self.skip_ws();
            if self.peek() != Some(0x22) {
                return Err("expected object key".to_string());
            }
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(0x3A) {
                return Err("expected ':'".to_string());
            }
            self.pos += 1;
            self.skip_ws();
            let value = self.parse_value(depth + 1)?;
            if let Some((_, slot)) = map.iter_mut().find(|(k, _)| *k == key) {
                *slot = value;
            } else {
                map.push((key, value));
            }
            self.skip_ws();
            match self.peek() {
                Some(0x2C) => self.pos += 1,
                Some(0x7D) => {
                    self.pos += 1;
                    return Ok(JVal::Obj(map));
                }
                _ => return Err("expected ',' or '}'".to_string()),
            }
        }
    }

    fn parse_array(&mut self, depth: usize) -> Result<JVal, String> {
        self.pos += 1;
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(0x5D) {
            self.pos += 1;
            return Ok(JVal::Arr(items));
        }
        loop {
            self.skip_ws();
            items.push(self.parse_value(depth + 1)?);
            self.skip_ws();
            match self.peek() {
                Some(0x2C) => self.pos += 1,
                Some(0x5D) => {
                    self.pos += 1;
                    return Ok(JVal::Arr(items));
                }
                _ => return Err("expected ',' or ']'".to_string()),
            }
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        let mut value: u32 = 0;
        for _ in 0..4 {
            let unit = self.peek().ok_or_else(|| "bad \\u escape".to_string())?;
            self.pos += 1;
            let digit = match unit {
                0x30..=0x39 => unit - 0x30,
                0x61..=0x66 => unit - 0x61 + 10,
                0x41..=0x46 => unit - 0x41 + 10,
                _ => return Err("bad hex digit".to_string()),
            };
            value = value * 16 + digit as u32;
        }
        Ok(value as u16)
    }

    fn parse_string(&mut self) -> Result<Vec<u16>, String> {
        self.pos += 1; // opening quote
        let mut out: Vec<u16> = Vec::new();
        loop {
            let unit = self
                .peek()
                .ok_or_else(|| "unterminated string".to_string())?;
            self.pos += 1;
            match unit {
                0x22 => return Ok(out),
                0x5C => {
                    let esc = self.peek().ok_or_else(|| "bad escape".to_string())?;
                    self.pos += 1;
                    match esc {
                        0x22 => out.push(0x22),
                        0x5C => out.push(0x5C),
                        0x2F => out.push(0x2F),
                        0x62 => out.push(0x08),
                        0x66 => out.push(0x0C),
                        0x6E => out.push(b'\n' as u16),
                        0x72 => out.push(b'\r' as u16),
                        0x74 => out.push(b'\t' as u16),
                        0x75 => out.push(self.parse_hex4()?),
                        _ => return Err("bad escape".to_string()),
                    }
                }
                0x00..=0x1F => return Err("control character in string".to_string()),
                _ => out.push(unit),
            }
        }
    }

    fn parse_number(&mut self) -> Result<JVal, String> {
        let start = self.pos;
        if self.peek() == Some(0x2D) {
            self.pos += 1;
        }
        match self.peek() {
            Some(0x30) => self.pos += 1,
            Some(0x31..=0x39) => {
                while matches!(self.peek(), Some(0x30..=0x39)) {
                    self.pos += 1;
                }
            }
            _ => return Err("bad number".to_string()),
        }
        let mut floating = false;
        if self.peek() == Some(0x2E) {
            floating = true;
            self.pos += 1;
            if !matches!(self.peek(), Some(0x30..=0x39)) {
                return Err("bad fraction".to_string());
            }
            while matches!(self.peek(), Some(0x30..=0x39)) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(0x65 | 0x45)) {
            floating = true;
            self.pos += 1;
            if matches!(self.peek(), Some(0x2B | 0x2D)) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(0x30..=0x39)) {
                return Err("bad exponent".to_string());
            }
            while matches!(self.peek(), Some(0x30..=0x39)) {
                self.pos += 1;
            }
        }
        let text: String = self.units[start..self.pos]
            .iter()
            .filter_map(|u| char::from_u32(*u as u32))
            .collect();
        if !floating {
            if let Ok(n) = text.parse::<i64>() {
                return Ok(JVal::Num(JNum::Int(n)));
            }
            if let Ok(n) = text.parse::<u64>() {
                return Ok(JVal::Num(JNum::UInt(n)));
            }
        }
        let n: f64 = text.parse().map_err(|_| "bad number".to_string())?;
        Ok(JVal::Num(JNum::Float(n)))
    }
}

fn parse_jval(text: &str) -> Option<JVal> {
    JParser::parse(text).ok()
}

// ---------------------------------------------------------------------------
// Snapshot export
// ---------------------------------------------------------------------------

struct CountingWriter<'a> {
    inner: &'a mut dyn Write,
    hasher: Sha256,
    bytes: u64,
}

impl Write for CountingWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let written = self.inner.write(buf)?;
        self.hasher.update(&buf[..written]);
        self.bytes += written as u64;
        Ok(written)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

impl Drop for CountingWriter<'_> {
    fn drop(&mut self) {
        let _ = self.inner.flush();
    }
}

fn sql_failed(error: rusqlite::Error) -> ExportError {
    ExportError::failed(error.to_string())
}

fn now_iso8601() -> String {
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = duration.as_secs() as i64;
    let millis = duration.subsec_millis();
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);
    // Civil-from-days algorithm (Howard Hinnant), UTC.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        tod / 3_600,
        (tod % 3_600) / 60,
        tod % 60
    )
}

struct ThreadSummaryRow {
    id: String,
    project_id: String,
    title: String,
    agent_kind: String,
    presentation_mode: Option<String>,
    status: String,
    archived: i64,
    done: i64,
    created_at: String,
    updated_at: String,
}

fn summary_value(row: &ThreadSummaryRow) -> ExportResult<JVal> {
    let len_ok = |text: &str, min: usize, max: usize| {
        let len = js_len(text);
        len >= min && len <= max
    };
    if !len_ok(&row.id, 1, 200)
        || !len_ok(&row.project_id, 1, 200)
        || js_len(&row.title) < 1
        || js_len(&row.agent_kind) < 1
        || js_len(&row.status) < 1
        || js_len(&row.created_at) < 1
        || js_len(&row.updated_at) < 1
    {
        return failed("Invalid persisted session summary.");
    }
    let text = |value: &str| JVal::Str(units(value));
    Ok(JVal::Obj(vec![
        (units("id"), text(&row.id)),
        (units("projectId"), text(&row.project_id)),
        (units("title"), text(&row.title)),
        (units("agentKind"), text(&row.agent_kind)),
        (
            units("presentationMode"),
            text(if row.presentation_mode.as_deref() == Some("gui") {
                "gui"
            } else {
                "terminal"
            }),
        ),
        (units("storedStatus"), text(&row.status)),
        (units("archived"), JVal::Bool(row.archived == 1)),
        (units("done"), JVal::Bool(row.done == 1)),
        (units("createdAt"), text(&row.created_at)),
        (units("updatedAt"), text(&row.updated_at)),
    ]))
}

/// Run the export. On success returns the byte count and sha256 of the
/// emitted document; the `complete`/`error` stderr line is written here.
pub fn export_session(
    database: &Path,
    thread_id: &str,
    runtime_notice: Option<&str>,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> Result<ExportSummary, ExportError> {
    match export_inner(database, thread_id, runtime_notice, stdout, stderr) {
        Ok(summary) => {
            let line = serde_json::json!({
                "kind": "complete",
                "bytes": summary.bytes,
                "sha256": summary.sha256,
            })
            .to_string();
            let _ = writeln!(stderr, "{line}");
            let _ = stderr.flush();
            Ok(summary)
        }
        Err(error) => {
            let line = serde_json::json!({
                "kind": "error",
                "code": error.code,
                "message": error.message,
            })
            .to_string();
            let _ = writeln!(stderr, "{line}");
            let _ = stderr.flush();
            Err(error)
        }
    }
}

fn export_inner(
    database: &Path,
    thread_id: &str,
    runtime_notice: Option<&str>,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> Result<ExportSummary, ExportError> {
    let notice: JVal = match runtime_notice {
        None => JVal::Null,
        Some(text) => parse_jval(text)
            .ok_or_else(|| ExportError::bad_request("Invalid --runtime-notice JSON."))?,
    };
    let conn = Connection::open_with_flags(
        database,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(sql_failed)?;
    conn.execute_batch("PRAGMA busy_timeout = 250; PRAGMA query_only = ON")
        .map_err(sql_failed)?;
    conn.execute_batch("BEGIN").map_err(sql_failed)?;
    let result = export_in_snapshot(&conn, thread_id, &notice, stdout, stderr);
    let _ = conn.execute_batch("ROLLBACK");
    result
}

fn export_in_snapshot(
    conn: &Connection,
    thread_id: &str,
    notice: &JVal,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> Result<ExportSummary, ExportError> {
    let thread = match conn.query_row(
        "SELECT id, project_id, title, agent_kind, presentation_mode, status, \
         archived, done, created_at, updated_at FROM threads WHERE id = ?",
        [thread_id],
        |row| {
            Ok(ThreadSummaryRow {
                id: row.get(0)?,
                project_id: row.get(1)?,
                title: row.get(2)?,
                agent_kind: row.get(3)?,
                presentation_mode: row.get(4)?,
                status: row.get(5)?,
                archived: row.get(6)?,
                done: row.get(7)?,
                created_at: row.get(8)?,
                updated_at: row.get(9)?,
            })
        },
    ) {
        Ok(thread) => Some(thread),
        // Only an empty result set means the thread is missing; schema
        // errors, lock failures, and decode errors are database errors,
        // never reclassified as not_found.
        Err(rusqlite::Error::QueryReturnedNoRows) => None,
        Err(error) => return Err(sql_failed(error)),
    };
    let Some(thread) = thread else {
        return Err(ExportError::not_found());
    };
    let session = summary_value(&thread)?;
    // The SELECT above establishes the snapshot before the host releases
    // its fence; signal readiness, then stream.
    writeln!(stderr, "{{\"kind\":\"ready\"}}").map_err(|e| ExportError::failed(e.to_string()))?;
    stderr
        .flush()
        .map_err(|e| ExportError::failed(e.to_string()))?;

    let mut buffered = std::io::BufWriter::new(stdout);
    let mut writer = CountingWriter {
        inner: &mut buffered,
        hasher: Sha256::new(),
        bytes: 0,
    };
    let emit = |writer: &mut CountingWriter, text: &str| -> ExportResult<()> {
        writer
            .write_all(text.as_bytes())
            .map_err(|e| ExportError::failed(e.to_string()))
    };

    let mut header = String::from("{\"kind\":\"poracode-session\",\"formatVersion\":");
    header.push_str(&SESSION_EXPORT_FORMAT_VERSION.to_string());
    header.push_str(",\"scope\":\"persisted-thread\",\"exportedAt\":");
    emit_string_units(&units(&now_iso8601()), &mut header);
    header.push_str(",\"session\":");
    emit_jval(&session, &mut header);
    header.push_str(",\"runtimeNotice\":");
    emit_jval(notice, &mut header);
    header.push_str(",\"runtimeItems\":[");
    emit(&mut writer, &header)?;

    let item_ids: Vec<String> = {
        let mut stmt = conn
            .prepare(
                "SELECT item_id FROM thread_runtime_items WHERE thread_id = ? ORDER BY position",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map([thread_id], |row| row.get::<_, String>(0))
            .map_err(sql_failed)?;
        let mut ids = Vec::new();
        for id in mapped {
            ids.push(id.map_err(sql_failed)?);
        }
        ids
    };
    let mut separator = "";
    for item_id in &item_ids {
        let Some(item) = runtime_item_value(conn, thread_id, item_id)? else {
            return failed("Snapshot item disappeared.");
        };
        emit(&mut writer, separator)?;
        emit(&mut writer, &jval_string(&item))?;
        separator = ",";
    }
    emit(&mut writer, "],\"completedTurns\":[")?;

    let turns: Vec<(String, String, Option<String>)> = {
        let mut stmt = conn
            .prepare(
                "SELECT started_at, ended_at, anchor_item_id FROM thread_completed_turns \
                 WHERE thread_id = ? ORDER BY idx",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map([thread_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(sql_failed)?;
        let mut rows = Vec::new();
        for row in mapped {
            rows.push(row.map_err(sql_failed)?);
        }
        rows
    };
    separator = "";
    for (started_at, ended_at, anchor_item_id) in &turns {
        let turn = JVal::Obj(vec![
            (units("startedAt"), JVal::Str(units(started_at))),
            (units("endedAt"), JVal::Str(units(ended_at))),
            (
                units("anchorItemId"),
                match anchor_item_id {
                    Some(id) => JVal::Str(units(id)),
                    None => JVal::Null,
                },
            ),
        ]);
        emit(&mut writer, separator)?;
        emit(&mut writer, &jval_string(&turn))?;
        separator = ",";
    }

    let context_usage = context_usage_value(conn, thread_id)?;
    emit(&mut writer, "],\"contextUsage\":")?;
    emit(&mut writer, &jval_string(&context_usage))?;
    let scrollback = scrollback_value(conn, thread_id)?;
    emit(&mut writer, ",\"terminalScrollback\":")?;
    emit(&mut writer, &jval_string(&scrollback))?;
    emit(&mut writer, "}\n")?;
    writer
        .flush()
        .map_err(|e| ExportError::failed(e.to_string()))?;
    let summary = ExportSummary {
        bytes: writer.bytes,
        sha256: format!("{:x}", writer.hasher.clone().finalize()),
    };
    drop(writer);
    buffered
        .flush()
        .map_err(|e| ExportError::failed(e.to_string()))?;
    Ok(summary)
}

fn context_usage_value(conn: &Connection, thread_id: &str) -> ExportResult<JVal> {
    let row: Option<String> = conn
        .query_row(
            "SELECT usage FROM thread_context_usage WHERE thread_id = ?",
            [thread_id],
            |row| row.get(0),
        )
        .ok();
    let Some(raw) = row else {
        return Ok(JVal::Null);
    };
    Ok(match parse_jval(&raw) {
        Some(value @ (JVal::Obj(_) | JVal::Arr(_))) => value,
        _ => JVal::Null,
    })
}

// --- runtime items ---------------------------------------------------------

struct ItemRow {
    item_type: String,
    state: String,
    payload: Option<String>,
    streams: Option<String>,
    parent_item_id: Option<String>,
}

fn runtime_item_value(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
) -> ExportResult<Option<JVal>> {
    let row: Option<ItemRow> = conn
        .query_row(
            "SELECT type, state, payload, streams, parent_item_id FROM thread_runtime_items \
             WHERE thread_id = ? AND item_id = ?",
            params![thread_id, item_id],
            |row| {
                Ok(ItemRow {
                    item_type: row.get(0)?,
                    state: row.get(1)?,
                    payload: row.get(2)?,
                    streams: row.get(3)?,
                    parent_item_id: row.get(4)?,
                })
            },
        )
        .ok();
    let Some(row) = row else {
        return Ok(None);
    };
    let (mut payload, effective_len) =
        prepare_payload(conn, thread_id, item_id, row.payload.as_deref())?;
    if let Some(value) = payload.take() {
        payload = Some(project_payload(
            conn,
            thread_id,
            item_id,
            &row.item_type,
            value,
            effective_len,
        )?);
    }
    let streams = assemble_streams(conn, thread_id, item_id, row.streams.as_deref())?;
    let state = if row.state == "completed" || row.state == "updated" {
        row.state.clone()
    } else {
        "started".to_string()
    };
    let mut map: Vec<(Vec<u16>, JVal)> = vec![
        (units("id"), JVal::Str(units(item_id))),
        (units("type"), JVal::Str(units(&row.item_type))),
        (units("state"), JVal::Str(units(&state))),
    ];
    if let Some(value) = payload {
        map.push((units("payload"), value));
    }
    map.push((units("streams"), JVal::Obj(streams)));
    if let Some(parent) = row.parent_item_id.as_ref().filter(|p| !p.is_empty()) {
        map.push((units("parentItemId"), JVal::Str(units(parent))));
    }
    Ok(Some(JVal::Obj(map)))
}

enum PathPart {
    Key(Vec<u16>),
    Index(i64),
}

fn parse_image_path(path_json: &str) -> Option<Vec<PathPart>> {
    let JVal::Arr(parts) = parse_jval(path_json)? else {
        return None;
    };
    let mut path = Vec::new();
    for part in &parts {
        match part {
            JVal::Str(key) => path.push(PathPart::Key(key.clone())),
            other => path.push(PathPart::Index(safe_int(other)?)),
        }
    }
    Some(path)
}

fn read_at_path<'a>(root: &'a JVal, path: &[PathPart]) -> Option<&'a JVal> {
    let mut current = root;
    for part in path {
        current = match (current, part) {
            (JVal::Obj(map), PathPart::Key(key)) => {
                map.iter().find(|(k, _)| k == key).map(|(_, v)| v)?
            }
            (JVal::Arr(items), PathPart::Index(index)) => {
                items.get(usize::try_from(*index).ok()?)?
            }
            _ => return None,
        };
    }
    Some(current)
}

fn set_at_path(root: &mut JVal, path: &[PathPart], value: JVal) -> bool {
    if path.is_empty() {
        *root = value;
        return true;
    }
    match (&mut *root, &path[0]) {
        (JVal::Obj(map), PathPart::Key(key)) => {
            let Some((_, slot)) = map.iter_mut().find(|(k, _)| k == key) else {
                return false;
            };
            if path.len() == 1 {
                *slot = value;
                true
            } else {
                set_at_path(slot, &path[1..], value)
            }
        }
        (JVal::Arr(items), PathPart::Index(index)) => {
            let Ok(position) = usize::try_from(*index) else {
                return false;
            };
            let Some(slot) = items.get_mut(position) else {
                return false;
            };
            if path.len() == 1 {
                *slot = value;
                true
            } else {
                set_at_path(slot, &path[1..], value)
            }
        }
        _ => false,
    }
}

fn is_valid_image_stub(value: &JVal, blob_hash: &str) -> bool {
    if value.as_obj().is_none() {
        return false;
    }
    if !matches!(
        value.get("$poracodeInlineImageBlob"),
        Some(JVal::Num(JNum::Int(1)))
    ) {
        return false;
    }
    let Some(hash) = value.str_key("hash") else {
        return false;
    };
    let hash_text = lossy(hash);
    if hash_text != blob_hash
        || hash_text.len() != 64
        || !hash_text
            .bytes()
            .all(|b| b.is_ascii_digit() || (0x61..=0x66).contains(&b))
    {
        return false;
    }
    let Some(mime) = value.str_key("mime") else {
        return false;
    };
    if mime.is_empty() {
        return false;
    }
    let Some(bytes) = value.get("bytes").and_then(safe_int) else {
        return false;
    };
    if bytes <= 0 {
        return false;
    }
    for dimension in ["width", "height"] {
        if let Some(v) = value.get(dimension)
            && !matches!(safe_int(v), Some(n) if n > 0)
        {
            return false;
        }
    }
    if let Some(v) = value.get("oriented")
        && !matches!(v, JVal::Num(JNum::Int(1)))
    {
        return false;
    }
    true
}

fn prepare_payload(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    payload_raw: Option<&str>,
) -> ExportResult<(Option<JVal>, i64)> {
    let Some(raw) = payload_raw else {
        return Ok((None, 0));
    };
    let base_len = js_len(raw) as i64;
    let parsed = parse_jval(raw);
    if !raw.contains("$poracodeInlineImageBlob") {
        return Ok((parsed, base_len));
    }
    let has_refs: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM thread_runtime_item_image_refs WHERE thread_id = ? LIMIT 1",
            [thread_id],
            |row| row.get(0),
        )
        .ok();
    if has_refs.is_none() {
        return Ok((parsed, base_len));
    }
    let refs: Vec<(String, String)> = {
        let mut stmt = conn
            .prepare(
                "SELECT path_json, blob_hash FROM thread_runtime_item_image_refs \
                 WHERE thread_id = ? AND item_id = ?",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![thread_id, item_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(sql_failed)?;
        let mut rows = Vec::new();
        for row in mapped {
            rows.push(row.map_err(sql_failed)?);
        }
        rows
    };
    if refs.is_empty() {
        return Ok((parsed, base_len));
    }
    let Some(mut payload) = parsed else {
        return Ok((None, base_len));
    };
    let mut length_delta: i64 = 0;
    for (path_json, blob_hash) in &refs {
        let Some(path) = parse_image_path(path_json) else {
            continue;
        };
        let Some(stub) = read_at_path(&payload, &path).cloned() else {
            continue;
        };
        if !is_valid_image_stub(&stub, blob_hash) {
            continue;
        }
        let blob: Option<(String, String, Vec<u8>)> = conn
            .query_row(
                "SELECT encoding, header, raw_bytes FROM runtime_inline_image_blobs \
                 WHERE blob_hash = ?",
                [blob_hash],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .ok();
        let Some((encoding, header, raw_bytes)) = blob else {
            continue;
        };
        let inline: Vec<u16> = match encoding.as_str() {
            "data_url" => units(&format!(
                "{header}{}",
                base64::engine::general_purpose::STANDARD.encode(&raw_bytes)
            )),
            "raw_base64" => units(&base64::engine::general_purpose::STANDARD.encode(&raw_bytes)),
            "raw_svg" => units(&String::from_utf8_lossy(&raw_bytes)),
            _ => continue,
        };
        let stub_len = js_len(&jval_string(&stub)) as i64;
        if set_at_path(&mut payload, &path, JVal::Str(inline.clone())) {
            length_delta += inline.len() as i64 - stub_len;
        }
    }
    Ok((Some(payload), (base_len + length_delta).max(0)))
}

// --- codex file-change payload projection ----------------------------------

fn projection_applies(conn: &Connection, thread_id: &str, item_id: &str) -> ExportResult<bool> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM thread_runtime_item_payload_origins o \
             JOIN thread_runtime_items i \
               ON i.thread_id = o.thread_id AND i.item_id = o.item_id \
             WHERE o.thread_id = ? AND o.item_id = ? \
               AND o.format_owner_key = ? AND o.origin_format_version = 1 \
               AND i.type IN ('file_change') \
               AND NOT EXISTS (SELECT 1 FROM thread_runtime_item_stream_state s \
                 WHERE s.thread_id = o.thread_id AND s.item_id = o.item_id \
                   AND s.elided_chars > 0) LIMIT 1",
            params![thread_id, item_id, CODEX_FORMAT_OWNER_KEY],
            |row| row.get(0),
        )
        .ok();
    Ok(found.is_some())
}

fn project_payload(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    item_type: &str,
    payload: JVal,
    effective_len: i64,
) -> ExportResult<JVal> {
    if item_type != "file_change" || effective_len > CODEX_MAX_STORED_JSON_UNITS {
        return Ok(payload);
    }
    if !projection_applies(conn, thread_id, item_id)? {
        return Ok(payload);
    }
    Ok(normalize_codex_payload(&payload, effective_len).unwrap_or(payload))
}

fn trimmed_units(text: &[u16]) -> String {
    lossy(text).trim().to_string()
}

fn complete_add_source(source: &JVal, work: &mut i64) -> Option<Vec<(Vec<u16>, Vec<u16>)>> {
    source.as_obj()?;
    if source.is_true_key("truncated")
        || source.is_true_key("elided")
        || source.is_true_key("omitted")
    {
        return None;
    }
    let JVal::Arr(changes) = source.get("changes")? else {
        return None;
    };
    if changes.is_empty() || changes.len() > CODEX_MAX_CHANGES_PER_SOURCE {
        return None;
    }
    let mut out = Vec::new();
    for change in changes {
        change.as_obj()?;
        let kind_type = change.get("kind").and_then(|kind| kind.str_key("type"))?;
        if lossy(kind_type) != "add" {
            return None;
        }
        let path = change.str_key("path")?;
        let diff = change.str_key("diff")?;
        if path.is_empty()
            || diff.is_empty()
            || change.is_true_key("truncated")
            || change.is_true_key("elided")
            || change.is_true_key("omitted")
        {
            return None;
        }
        *work += diff.len() as i64 + path.len() as i64;
        if *work > CODEX_MAX_INSPECTED_DIFF_UNITS || trimmed_units(path).is_empty() {
            return None;
        }
        out.push((path.clone(), diff.clone()));
    }
    Some(out)
}

fn count_added_lines(diff: &[u16]) -> i64 {
    if diff.is_empty() {
        return 0;
    }
    let mut count: i64 = if diff.last() == Some(&0x0A) { 0 } else { 1 };
    count += diff.iter().filter(|u| **u == 0x0A).count() as i64;
    count
}

fn normalize_codex_payload(payload: &JVal, effective_len: i64) -> Option<JVal> {
    if !(0..=CODEX_MAX_STORED_JSON_UNITS).contains(&effective_len) {
        return None;
    }
    payload.as_obj()?;
    if lossy(payload.str_key("changeKind")?) != "create" {
        return None;
    }
    let path = payload.str_key("path")?;
    let summary = payload.get("diffSummary")?;
    summary.as_obj()?;
    let added = summary.get("added").and_then(safe_int)?;
    let removed = summary.get("removed").and_then(safe_int)?;
    if added < 0
        || removed < 0
        || payload.is_true_key("truncated")
        || payload.is_true_key("elided")
        || payload.is_true_key("omitted")
    {
        return None;
    }
    let mut work: i64 = path.len() as i64;
    if work > CODEX_MAX_INSPECTED_DIFF_UNITS {
        return None;
    }
    let has_result = payload.has("result");
    let source = if has_result {
        payload.get("result")?
    } else {
        payload.get("args")?
    };
    let changes = complete_add_source(source, &mut work)?;
    if trimmed_units(&changes[0].0) != trimmed_units(path) {
        return None;
    }
    if has_result && payload.has("args") {
        let prior = complete_add_source(payload.get("args")?, &mut work)?;
        if prior.len() != changes.len()
            || prior
                .iter()
                .zip(changes.iter())
                .any(|(a, b)| a.0 != b.0 || a.1 != b.1)
        {
            return None;
        }
    }
    let computed_added: i64 = changes
        .iter()
        .map(|(_, diff)| count_added_lines(diff))
        .sum();
    if added == computed_added && removed == 0 {
        return None;
    }
    let mut next = payload.clone();
    if let Some(summary) = next.get_mut("diffSummary") {
        summary.insert("added", JVal::Num(JNum::Int(computed_added)));
        summary.insert("removed", JVal::Num(JNum::Int(0)));
    }
    Some(next)
}

// --- streams ---------------------------------------------------------------

fn without_trailing_partial_line(text: &[u16]) -> Vec<u16> {
    if text.is_empty() || text.last() == Some(&0x0A) {
        return text.to_vec();
    }
    match text.iter().rposition(|u| *u == 0x0A) {
        Some(index) => text[..=index].to_vec(),
        None => Vec::new(),
    }
}

fn without_leading_partial_line(text: &[u16]) -> Vec<u16> {
    match text.iter().position(|u| *u == 0x0A) {
        Some(index) => text[index + 1..].to_vec(),
        None => text.to_vec(),
    }
}

fn join_with_elision(head: &[u16], tail: &[u16], elided_chars: i64) -> Vec<u16> {
    if elided_chars <= 0 {
        let mut out = head.to_vec();
        out.extend(tail);
        return out;
    }
    let aligned_head = without_trailing_partial_line(head);
    let aligned_tail = without_leading_partial_line(tail);
    let mut out = aligned_head.clone();
    if !aligned_head.is_empty() && aligned_head.last() != Some(&0x0A) {
        out.push(b'\n' as u16);
    }
    out.extend(units(&format!(
        "[... poracode elided {elided_chars} characters of earlier output ...]\n"
    )));
    out.extend(aligned_tail);
    out
}

fn is_head_key_eligible(key: &[u16]) -> bool {
    // Mirrors `!(stream in Object.prototype)` for the ordinary names a stored
    // stream can carry.
    let text = lossy(key);
    !matches!(
        text.as_str(),
        "constructor"
            | "__proto__"
            | "toString"
            | "valueOf"
            | "hasOwnProperty"
            | "isPrototypeOf"
            | "propertyIsEnumerable"
            | "toLocaleString"
            | "__defineGetter__"
            | "__defineSetter__"
            | "__lookupGetter__"
            | "__lookupSetter__"
    )
}

struct HeadMeta {
    head_id: i64,
    stream_key: String,
    seed_chars: i64,
    head_chars: i64,
    next_seq: i64,
    open_seq: Option<i64>,
    open_chars: i64,
    head_wire_bytes: i64,
    head_json_units: i64,
    head_has_content: i64,
    head_last_unit: i64,
}

fn decode_stream_key(raw: &str) -> ExportResult<Vec<u16>> {
    let Some(JVal::Str(decoded)) = parse_jval(raw) else {
        return failed("Invalid runtime stream head key.");
    };
    let mut encoded = String::new();
    emit_string_units(&decoded, &mut encoded);
    if encoded != raw {
        return failed("Invalid runtime stream head key.");
    }
    Ok(decoded)
}

fn validate_head_meta(head: &HeadMeta) -> ExportResult<()> {
    let block_chars = head.head_chars - head.seed_chars;
    let partial = if HEAD_BLOCK_CHARS > 0 {
        block_chars.rem_euclid(HEAD_BLOCK_CHARS)
    } else {
        0
    };
    let expected_next = if block_chars <= 0 {
        0
    } else {
        (block_chars + HEAD_BLOCK_CHARS - 1) / HEAD_BLOCK_CHARS
    };
    let invalid = head.head_id < 1
        || head.seed_chars < 0
        || head.head_chars < head.seed_chars
        || head.head_chars > HEAD_CHARS + 1
        || head.next_seq < 0
        || head.next_seq != expected_next
        || head.open_chars < 0
        || head.open_chars >= HEAD_BLOCK_CHARS
        || head.head_wire_bytes < 0
        || head.head_wire_bytes > head.head_chars * 6
        || head.head_json_units < 0
        || head.head_json_units > head.head_chars * 6
        || !(head.head_has_content == 0 || head.head_has_content == 1)
        || (head.head_chars == 0
            && (head.head_last_unit != -1
                || head.head_wire_bytes != 0
                || head.head_json_units != 0))
        || (head.head_chars > 0 && !(0..=0xFFFF).contains(&head.head_last_unit))
        || (head.head_chars >= HEAD_CHARS && head.open_seq.is_some())
        || (head.head_chars < HEAD_CHARS
            && ((partial > 0 && head.open_chars != partial)
                || (partial == 0 && head.open_seq.is_some())))
        || match head.open_seq {
            None => head.open_chars != 0,
            Some(seq) => seq < 0 || seq != head.next_seq - 1 || head.open_chars == 0,
        };
    if invalid {
        return failed("Invalid runtime stream head metadata.");
    }
    decode_stream_key(&head.stream_key)?;
    Ok(())
}

type StreamTailSets = (Vec<(Vec<u16>, Vec<u16>)>, Vec<(Vec<u16>, i64)>);

fn tail_texts(conn: &Connection, thread_id: &str, item_id: &str) -> ExportResult<StreamTailSets> {
    let mut elided: Vec<(Vec<u16>, i64)> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT stream, elided_chars FROM thread_runtime_item_stream_state \
                 WHERE thread_id = ? AND item_id = ? AND elided_chars > 0 ORDER BY rowid",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![thread_id, item_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(sql_failed)?;
        for row in mapped {
            let (stream, chars) = row.map_err(sql_failed)?;
            elided.push((units(&stream), chars));
        }
    }
    let mut texts: Vec<(Vec<u16>, Vec<u16>)> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT stream, text FROM thread_runtime_item_stream_chunks \
                 WHERE thread_id = ? AND item_id = ? ORDER BY stream ASC, seq ASC",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![thread_id, item_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(sql_failed)?;
        for row in mapped {
            let (stream, text) = row.map_err(sql_failed)?;
            let key = units(&stream);
            if let Some((_, slot)) = texts.iter_mut().find(|(k, _)| *k == key) {
                slot.extend(units(&text));
            } else {
                texts.push((key, units(&text)));
            }
        }
    }
    Ok((texts, elided))
}

fn assemble_streams(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    seed_raw: Option<&str>,
) -> ExportResult<Vec<(Vec<u16>, JVal)>> {
    let heads: Vec<HeadMeta> = {
        let mut stmt = conn
            .prepare(
                "SELECT head_id, stream_key, seed_chars, head_chars, next_seq, open_seq, \
                 open_chars, head_wire_bytes, head_json_units, head_has_content, head_last_unit \
                 FROM thread_runtime_item_stream_heads \
                 WHERE thread_id = ? AND item_id = ? ORDER BY stream_order",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![thread_id, item_id], |row| {
                Ok(HeadMeta {
                    head_id: row.get(0)?,
                    stream_key: row.get(1)?,
                    seed_chars: row.get(2)?,
                    head_chars: row.get(3)?,
                    next_seq: row.get(4)?,
                    open_seq: row.get(5)?,
                    open_chars: row.get(6)?,
                    head_wire_bytes: row.get(7)?,
                    head_json_units: row.get(8)?,
                    head_has_content: row.get(9)?,
                    head_last_unit: row.get(10)?,
                })
            })
            .map_err(sql_failed)?;
        let mut rows = Vec::new();
        for row in mapped {
            rows.push(row.map_err(sql_failed)?);
        }
        rows
    };

    let seed: JVal = seed_raw
        .and_then(parse_jval)
        .unwrap_or(JVal::Obj(Vec::new()));

    // Effective head as ordered (stream, value) pairs.
    let mut head_pairs: Vec<(Vec<u16>, JVal)> = Vec::new();
    if heads.is_empty() {
        if let JVal::Obj(map) = seed {
            head_pairs = map;
        }
    } else {
        let JVal::Obj(seed_map) = &seed else {
            return failed("Invalid indexed runtime stream head seed.");
        };
        for (key, value) in seed_map {
            let JVal::Str(text) = value else {
                return failed("Invalid indexed runtime stream head seed.");
            };
            if !is_head_key_eligible(key) || text.len() as i64 > HEAD_CHARS + 1 {
                return failed("Invalid indexed runtime stream head seed.");
            }
            let mut encoded = String::new();
            emit_string_units(key, &mut encoded);
            if !heads.iter().any(|head| head.stream_key == encoded) {
                return failed("Incomplete runtime stream head seed index.");
            }
        }
        for head in &heads {
            validate_head_meta(head)?;
            let stream = decode_stream_key(&head.stream_key)?;
            let visible_seed: Vec<u16> = if head.seed_chars > 0 {
                let Some((_, JVal::Str(text))) = seed_map.iter().find(|(k, _)| *k == stream) else {
                    return failed("Invalid runtime stream head seed length.");
                };
                if text.len() as i64 != head.seed_chars {
                    return failed("Invalid runtime stream head seed length.");
                }
                text.clone()
            } else {
                Vec::new()
            };
            let mut parts: Vec<u16> = visible_seed;
            let mut chars: i64 = head.seed_chars;
            let mut next_seq: i64 = 0;
            let mut stmt = conn
                .prepare(
                    "SELECT seq, chars, data FROM thread_runtime_item_stream_head_blocks \
                     WHERE head_id = ? ORDER BY seq",
                )
                .map_err(sql_failed)?;
            let mapped = stmt
                .query_map([head.head_id], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, Vec<u8>>(2)?,
                    ))
                })
                .map_err(sql_failed)?;
            for block in mapped {
                let (seq, block_chars_field, data) = block.map_err(sql_failed)?;
                if seq != next_seq
                    || seq >= head.next_seq
                    || (seq < head.next_seq - 1 && block_chars_field != HEAD_BLOCK_CHARS)
                    || (head.open_seq == Some(seq) && block_chars_field != head.open_chars)
                    || !(1..=HEAD_BLOCK_CHARS).contains(&block_chars_field)
                    || data.len() as i64 != block_chars_field * 2
                {
                    return failed("Invalid runtime stream head block sequence.");
                }
                parts.extend(
                    data.as_chunks::<2>()
                        .0
                        .iter()
                        .map(|pair| u16::from_le_bytes([pair[0], pair[1]])),
                );
                chars += block_chars_field;
                next_seq += 1;
            }
            drop(stmt);
            if chars != head.head_chars || next_seq != head.next_seq {
                return failed("Invalid runtime stream head block length.");
            }
            let last_unit = parts.last().copied().map(i64::from).unwrap_or(-1);
            if last_unit != head.head_last_unit {
                return failed("Invalid runtime stream head last unit.");
            }
            head_pairs.push((stream, JVal::Str(parts)));
        }
    }

    let (texts, elided) = tail_texts(conn, thread_id, item_id)?;
    let mut order: Vec<Vec<u16>> = Vec::new();
    let push_key = |key: &Vec<u16>, order: &mut Vec<Vec<u16>>| {
        if !order.iter().any(|existing| existing == key) {
            order.push(key.clone());
        }
    };
    for (key, _) in &head_pairs {
        push_key(key, &mut order);
    }
    for (key, _) in &texts {
        push_key(key, &mut order);
    }
    for (key, _) in &elided {
        push_key(key, &mut order);
    }
    let mut out: Vec<(Vec<u16>, JVal)> = Vec::new();
    for key in order {
        let head_value = head_pairs
            .iter()
            .find(|(k, _)| *k == key)
            .map(|(_, v)| v.clone());
        let head_text = head_value
            .as_ref()
            .map(js_to_string_units)
            .unwrap_or_default();
        let tail_text = texts
            .iter()
            .find(|(k, _)| *k == key)
            .map(|(_, v)| v.clone())
            .unwrap_or_default();
        let elided_chars = elided
            .iter()
            .find(|(k, _)| *k == key)
            .map(|(_, v)| *v)
            .unwrap_or(0);
        out.push((
            key,
            JVal::Str(join_with_elision(&head_text, &tail_text, elided_chars)),
        ));
    }
    Ok(out)
}

// --- terminal scrollback ---------------------------------------------------

fn known_columns(value: i64) -> Option<i64> {
    if (20..=400).contains(&value) {
        Some(value)
    } else {
        None
    }
}

fn read_column_changes(blob: Option<&str>, output_length: i64) -> Vec<(i64, Option<i64>)> {
    let Some(raw) = blob else {
        return Vec::new();
    };
    let Some(parsed) = parse_jval(raw) else {
        return Vec::new();
    };
    if parsed.get("toCursor").and_then(safe_int) != Some(output_length) {
        return Vec::new();
    }
    let Some(JVal::Arr(changes)) = parsed.get("changes") else {
        return Vec::new();
    };
    if changes.len() > MAX_COLUMN_CHANGES {
        return Vec::new();
    }
    let mut result: Vec<(i64, Option<i64>)> = Vec::new();
    let mut previous: i64 = -1;
    for entry in changes {
        if entry.as_obj().is_none() {
            return Vec::new();
        }
        let Some(from_cursor) = entry.get("fromCursor").and_then(safe_int) else {
            return Vec::new();
        };
        if !(0..=output_length).contains(&from_cursor) || from_cursor < previous {
            return Vec::new();
        }
        let columns = match entry.get("columns") {
            Some(JVal::Null) => None,
            Some(other) => {
                let Some(n) = safe_int(other) else {
                    return Vec::new();
                };
                let Some(known) = known_columns(n) else {
                    return Vec::new();
                };
                Some(known)
            }
            None => return Vec::new(),
        };
        previous = from_cursor;
        result.push((from_cursor, columns));
    }
    result
}

fn validate_generation_boundary(value: &JVal) -> Option<JVal> {
    value.as_obj()?;
    let from_cursor = value.get("fromCursor").and_then(safe_int)?;
    if from_cursor < 0 {
        return None;
    }
    let generation = value.str_key("generation")?;
    if generation.is_empty() {
        return None;
    }
    let mut map = vec![
        (units("fromCursor"), JVal::Num(JNum::Int(from_cursor))),
        (units("generation"), JVal::Str(generation.clone())),
    ];
    if let Some(count_value) = value.get("count") {
        let count = safe_int(count_value)?;
        if !(1..=256).contains(&count) {
            return None;
        }
        map.push((units("count"), JVal::Num(JNum::Int(count))));
    }
    Some(JVal::Obj(map))
}

fn read_generation_boundaries(blob: Option<&str>) -> Vec<JVal> {
    let Some(raw) = blob else {
        return Vec::new();
    };
    let Some(JVal::Arr(items)) = parse_jval(raw) else {
        return Vec::new();
    };
    if items.len() > MAX_GENERATION_BOUNDARIES {
        return Vec::new();
    }
    let mut result: Vec<JVal> = Vec::new();
    for entry in &items {
        let Some(validated) = validate_generation_boundary(entry) else {
            return Vec::new();
        };
        let cursor = validated.get("fromCursor").and_then(safe_int).unwrap_or(0);
        let previous = result
            .last()
            .and_then(|last| last.get("fromCursor"))
            .and_then(safe_int)
            .unwrap_or(0);
        if cursor < previous {
            return Vec::new();
        }
        result.push(validated);
    }
    result
}

fn scrollback_value(conn: &Connection, thread_id: &str) -> ExportResult<JVal> {
    struct ScrollbackFields {
        transcript: String,
        output_length: i64,
        chunked: i64,
        column_changes: Option<String>,
        generation_boundaries: Option<String>,
    }
    let row: Option<ScrollbackFields> = conn
        .query_row(
            "SELECT transcript, output_length, chunked, column_changes, generation_boundaries \
             FROM thread_terminal_scrollback WHERE thread_id = ?",
            [thread_id],
            |row| {
                Ok(ScrollbackFields {
                    transcript: row.get(0)?,
                    output_length: row.get(1)?,
                    chunked: row.get(2)?,
                    column_changes: row.get(3)?,
                    generation_boundaries: row.get(4)?,
                })
            },
        )
        .ok();
    let Some(row) = row else {
        return Ok(JVal::Null);
    };
    let mut transcript_units: Vec<u16> = Vec::new();
    if row.chunked != 0 {
        let mut stmt = conn
            .prepare(
                "SELECT data FROM thread_terminal_scrollback_chunks \
                 WHERE thread_id = ? ORDER BY seq",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map([thread_id], |row| row.get::<_, Vec<u8>>(0))
            .map_err(sql_failed)?;
        for chunk in mapped {
            let data = chunk.map_err(sql_failed)?;
            transcript_units.extend(
                data.as_chunks::<2>()
                    .0
                    .iter()
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]])),
            );
        }
        if transcript_units.len() > MAX_SCROLLBACK_CHARS {
            let excess = transcript_units.len() - MAX_SCROLLBACK_CHARS;
            transcript_units.drain(..excess);
        }
    } else {
        transcript_units = units(&row.transcript);
    }
    let column_changes = read_column_changes(row.column_changes.as_deref(), row.output_length);
    let retained_from = row.output_length - transcript_units.len() as i64;
    let boundaries: Vec<JVal> = read_generation_boundaries(row.generation_boundaries.as_deref())
        .into_iter()
        .filter(|boundary| {
            boundary
                .get("fromCursor")
                .and_then(safe_int)
                .is_some_and(|cursor| cursor >= retained_from && cursor <= row.output_length)
        })
        .collect();

    let mut map: Vec<(Vec<u16>, JVal)> = vec![
        (units("transcript"), JVal::Str(transcript_units)),
        (
            units("outputLength"),
            JVal::Num(JNum::Int(row.output_length)),
        ),
    ];
    if !column_changes.is_empty() {
        let items: Vec<JVal> = column_changes
            .iter()
            .map(|(from_cursor, columns)| {
                JVal::Obj(vec![
                    (units("fromCursor"), JVal::Num(JNum::Int(*from_cursor))),
                    (
                        units("columns"),
                        match columns {
                            Some(n) => JVal::Num(JNum::Int(*n)),
                            None => JVal::Null,
                        },
                    ),
                ])
            })
            .collect();
        map.push((units("columnChanges"), JVal::Arr(items)));
    }
    if !boundaries.is_empty() {
        map.push((units("generationBoundaries"), JVal::Arr(boundaries)));
    }
    Ok(JVal::Obj(map))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;
    use crate::migrations::transforms::sha256_hex;
    use rusqlite::params;
    use std::path::PathBuf;

    fn utf16le_bytes(text_units: &[u16]) -> Vec<u8> {
        text_units.iter().flat_map(|u| u.to_le_bytes()).collect()
    }

    fn create_schema(conn: &Connection) {
        conn.execute_batch(
            "CREATE TABLE threads (
                id TEXT PRIMARY KEY, project_id TEXT, title TEXT, agent_kind TEXT,
                presentation_mode TEXT, status TEXT, archived INTEGER, done INTEGER,
                created_at TEXT, updated_at TEXT, config TEXT, session_ref TEXT,
                worktree_path TEXT);
             CREATE TABLE thread_runtime_items (
                thread_id TEXT, item_id TEXT, position INTEGER, type TEXT, state TEXT,
                payload TEXT, streams TEXT, parent_item_id TEXT,
                PRIMARY KEY (thread_id, item_id));
             CREATE TABLE thread_runtime_item_stream_heads (
                head_id INTEGER PRIMARY KEY, thread_id TEXT, item_id TEXT, stream_key TEXT,
                stream_order INTEGER, seed_chars INTEGER, head_chars INTEGER, next_seq INTEGER,
                open_seq INTEGER, open_chars INTEGER, head_wire_bytes INTEGER,
                head_json_units INTEGER, head_has_content INTEGER, head_last_unit INTEGER);
             CREATE TABLE thread_runtime_item_stream_head_blocks (
                head_id INTEGER, seq INTEGER, chars INTEGER, data BLOB);
             CREATE TABLE thread_runtime_item_stream_chunks (
                thread_id TEXT, item_id TEXT, stream TEXT, seq INTEGER, chars INTEGER, text TEXT);
             CREATE TABLE thread_runtime_item_stream_state (
                thread_id TEXT, item_id TEXT, stream TEXT, next_seq INTEGER,
                tail_chars INTEGER, elided_chars INTEGER);
             CREATE TABLE thread_runtime_item_image_refs (
                thread_id TEXT, item_id TEXT, path_json TEXT, blob_hash TEXT);
             CREATE TABLE runtime_inline_image_blobs (
                blob_hash TEXT PRIMARY KEY, encoding TEXT, header TEXT, mime TEXT,
                raw_bytes BLOB, inline_utf8_bytes INTEGER, width INTEGER, height INTEGER);
             CREATE TABLE thread_runtime_item_payload_origins (
                thread_id TEXT, item_id TEXT, format_owner_key TEXT, origin_format_version INTEGER);
             CREATE TABLE thread_completed_turns (
                thread_id TEXT, idx INTEGER, started_at TEXT, ended_at TEXT, anchor_item_id TEXT);
             CREATE TABLE thread_context_usage (thread_id TEXT PRIMARY KEY, usage TEXT);
             CREATE TABLE thread_terminal_scrollback (
                thread_id TEXT PRIMARY KEY, transcript TEXT, output_length INTEGER,
                chunked INTEGER, stored_chars INTEGER, next_seq INTEGER,
                column_changes TEXT, generation_boundaries TEXT);
             CREATE TABLE thread_terminal_scrollback_chunks (
                thread_id TEXT, seq INTEGER, chars INTEGER, data BLOB);",
        )
        .unwrap();
    }

    fn insert_thread(conn: &Connection, id: &str) {
        conn.execute(
            "INSERT INTO threads VALUES (?, 'project-1', 'Runtime persistence', 'codex', 'gui', \
             'idle', 1, 0, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', \
             'private-model', 'private-session', '/private/worktree')",
            [id],
        )
        .unwrap();
    }

    fn fixture_db() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        let conn = Connection::open(&path).unwrap();
        create_schema(&conn);
        insert_thread(&conn, "thread-1");
        (dir, path)
    }

    fn run(path: &Path, thread_id: &str) -> (Result<ExportSummary, ExportError>, Vec<u8>, Vec<u8>) {
        let mut out: Vec<u8> = Vec::new();
        let mut err: Vec<u8> = Vec::new();
        let result = export_session(path, thread_id, None, &mut out, &mut err);
        (result, out, err)
    }

    #[test]
    fn exports_public_summary_items_turns_usage_and_footer() {
        let (_dir, path) = fixture_db();
        let conn = Connection::open(&path).unwrap();
        conn.execute(
            "INSERT INTO thread_runtime_items VALUES ('thread-1', 'item-1', 0, 'agent_message', 'weird', \
             ?, ?, NULL)",
            params![
                r#"{"text":"hé 🦉"}"#,
                r#"{"assistant_text":"hi"}"#
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_runtime_items VALUES ('thread-1', 'item-2', 1, 'tool_call', 'completed', \
             NULL, '{}', 'item-1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_completed_turns VALUES ('thread-1', 0, '2026-01-01T00:00:00Z', \
             '2026-01-01T00:01:00Z', 'item-🧪')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_context_usage VALUES ('thread-1', ?)",
            [r#"{"usedTokens":17,"maxTokens":1000}"#],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_terminal_scrollback VALUES ('thread-1', 'term', 4, 0, 4, 0, NULL, NULL)",
            [],
        )
        .unwrap();
        drop(conn);

        let (result, out, err) = run(&path, "thread-1");
        let summary = result.unwrap();
        let text = String::from_utf8(out.clone()).unwrap();
        assert!(!text.contains("private-model"));
        assert!(!text.contains("private-session"));
        assert!(!text.contains("/private/worktree"));
        let value: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["kind"], "poracode-session");
        assert_eq!(value["formatVersion"], 1);
        assert_eq!(value["scope"], "persisted-thread");
        let session = value["session"].as_object().unwrap();
        let mut keys: Vec<&str> = session.keys().map(String::as_str).collect();
        keys.sort();
        assert_eq!(
            keys,
            [
                "agentKind",
                "archived",
                "createdAt",
                "done",
                "id",
                "presentationMode",
                "projectId",
                "storedStatus",
                "title",
                "updatedAt"
            ]
        );
        assert_eq!(session["presentationMode"], "gui");
        assert_eq!(session["archived"], true);
        assert_eq!(session["storedStatus"], "idle");
        assert!(value["exportedAt"].as_str().unwrap().ends_with('Z'));
        assert_eq!(value["runtimeNotice"], serde_json::Value::Null);
        let items = value["runtimeItems"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["state"], "started");
        assert_eq!(items[0]["payload"]["text"], "hé 🦉");
        assert_eq!(items[0]["streams"]["assistant_text"], "hi");
        assert!(items[0].get("parentItemId").is_none());
        assert!(items[1].get("payload").is_none());
        assert_eq!(items[1]["parentItemId"], "item-1");
        assert_eq!(value["completedTurns"][0]["anchorItemId"], "item-🧪");
        assert_eq!(value["contextUsage"]["usedTokens"], 17);
        assert_eq!(value["terminalScrollback"]["outputLength"], 4);

        let err_text = String::from_utf8(err).unwrap();
        let err_lines: Vec<&str> = err_text.lines().filter(|line| !line.is_empty()).collect();
        assert_eq!(err_lines[0], "{\"kind\":\"ready\"}");
        let footer: serde_json::Value = serde_json::from_str(err_lines.last().unwrap()).unwrap();
        assert_eq!(footer["kind"], "complete");
        assert_eq!(footer["bytes"], out.len() as u64);
        assert_eq!(footer["sha256"], sha256_hex(&out));
        assert_eq!(summary.bytes, out.len() as u64);
        assert_eq!(summary.sha256, sha256_hex(&out));
        assert!(text.ends_with("}\n"));
    }

    #[test]
    fn assembles_stream_tails_elision_images_and_codex_projection() {
        let (_dir, path) = fixture_db();
        let conn = Connection::open(&path).unwrap();
        let stub = r#"{"$poracodeInlineImageBlob":1,"hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","mime":"image/png","bytes":16}"#;
        conn.execute(
            "INSERT INTO runtime_inline_image_blobs VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'raw_base64', '', 'image/png', ?, 16, NULL, NULL)",
            [b"hello-image".to_vec()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_runtime_item_image_refs VALUES ('thread-1', 'img', '[\"image\"]', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_runtime_items VALUES ('thread-1', 'img', 0, 'image_view', 'completed', ?, ?, NULL)",
            params![
                format!(r#"{{"image":{stub}}}"#),
                r#"{"command_output":"head\npartial-head"}"#
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_chunks VALUES ('thread-1', 'img', 'command_output', 0, 24, ?)",
            ["partial-tail\ntail-end"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_state VALUES ('thread-1', 'img', 'command_output', 1, 24, 5)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_runtime_items VALUES ('thread-1', 'fc', 1, 'file_change', 'completed', ?, '{}', NULL)",
            [r#"{"changeKind":"create","path":"new.txt","diffSummary":{"added":99,"removed":3},"result":{"changes":[{"path":"new.txt","kind":{"type":"add"},"diff":"one\ntwo\n"}]}}"#],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_runtime_item_payload_origins VALUES ('thread-1', 'fc', 'codex.file-change/v1', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_context_usage VALUES ('thread-1', '42')",
            [],
        )
        .unwrap();
        drop(conn);

        let (result, out, _err) = run(&path, "thread-1");
        result.unwrap();
        let value: serde_json::Value = serde_json::from_slice(&out).unwrap();
        let items = value["runtimeItems"].as_array().unwrap();
        assert_eq!(items[0]["payload"]["image"], "aGVsbG8taW1hZ2U=");
        assert_eq!(
            items[0]["streams"]["command_output"],
            "head\n[... poracode elided 5 characters of earlier output ...]\ntail-end"
        );
        assert_eq!(items[1]["payload"]["diffSummary"]["added"], 2);
        assert_eq!(items[1]["payload"]["diffSummary"]["removed"], 0);
        assert_eq!(value["contextUsage"], serde_json::Value::Null);
        assert_eq!(value["terminalScrollback"], serde_json::Value::Null);
    }

    #[test]
    fn scrollback_chunked_utf16_length_and_lone_surrogate_escape() {
        let (_dir, path) = fixture_db();
        let conn = Connection::open(&path).unwrap();
        let all_units: Vec<u16> = {
            let mut v = units("a🧪b");
            v.push(0xD800);
            v
        };
        // Split across chunks including inside the emoji surrogate pair.
        conn.execute(
            "INSERT INTO thread_terminal_scrollback VALUES ('thread-1', '', 999, 1, 5, 2, ?, ?)",
            params![
                r#"{"toCursor":999,"changes":[{"fromCursor":10,"columns":80},{"fromCursor":20,"columns":null}]}"#,
                r#"[{"fromCursor":0,"generation":"g0"},{"fromCursor":500,"generation":"g1","count":2},{"fromCursor":999,"generation":"gen"}]"#
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_terminal_scrollback_chunks VALUES ('thread-1', 0, 2, ?)",
            [utf16le_bytes(&all_units[..2])],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_terminal_scrollback_chunks VALUES ('thread-1', 1, 3, ?)",
            [utf16le_bytes(&all_units[2..])],
        )
        .unwrap();
        drop(conn);

        let (result, out, _err) = run(&path, "thread-1");
        result.unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(
            text.contains("a🧪b"),
            "chunked transcript must round-trip: {text}"
        );
        assert!(
            text.contains(r"\ud800"),
            "lone surrogate must be escaped: {text}"
        );
        assert!(text.contains("\"outputLength\":999"));
        assert!(text.contains("\"fromCursor\":10,\"columns\":80"));
        assert!(text.contains("\"fromCursor\":20,\"columns\":null"));
        assert!(text.contains("\"fromCursor\":999,\"generation\":\"gen\""));
        assert!(!text.contains("\"generation\":\"g0\""));
        assert!(!text.contains("\"generation\":\"g1\""));
    }

    #[test]
    fn missing_thread_is_structured_not_found() {
        let (_dir, path) = fixture_db();
        let (result, out, err) = run(&path, "nope");
        let error = result.unwrap_err();
        assert_eq!(error.code, "not_found");
        assert!(out.is_empty());
        let err_text = String::from_utf8(err).unwrap();
        assert!(err_text.contains("\"kind\":\"error\""));
        assert!(err_text.contains("\"code\":\"not_found\""));
        assert!(!err_text.contains("ready"));
    }

    #[test]
    fn schema_less_database_is_an_error_not_not_found() {
        // An empty database file has no `threads` table: the SELECT fails
        // with a schema error, which must surface as a database error
        // carrying the SQLite message, never as not_found.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        let conn = Connection::open(&path).unwrap();
        drop(conn);
        let (result, out, err) = run(&path, "thread-1");
        let error = result.unwrap_err();
        assert_ne!(error.code, "not_found");
        assert_eq!(error.code, "export_failed");
        assert!(
            error.message.contains("threads"),
            "message: {}",
            error.message
        );
        assert!(out.is_empty());
        let err_text = String::from_utf8(err).unwrap();
        assert!(err_text.contains("\"code\":\"export_failed\""));
        assert!(!err_text.contains("ready"));
    }

    #[test]
    fn empty_diff_add_change_keeps_stored_diff_summary() {
        // Mirrors persistedRuntimePayload.ts: a complete add source never
        // has an empty diff, so normalization declines and the caller
        // keeps the stored payload (and its {added:1,removed:0} summary).
        let payload = parse_jval(
            r#"{"changeKind":"create","path":"a.txt","diffSummary":{"added":1,"removed":0},"result":{"changes":[{"path":"a.txt","kind":{"type":"add"},"diff":""}]}}"#,
        )
        .unwrap();
        assert!(normalize_codex_payload(&payload, 10).is_none());

        // Positive control: a non-empty diff still rewrites the summary.
        let payload = parse_jval(
            r#"{"changeKind":"create","path":"a.txt","diffSummary":{"added":0,"removed":5},"result":{"changes":[{"path":"a.txt","kind":{"type":"add"},"diff":"line\n"}]}}"#,
        )
        .unwrap();
        let normalized = normalize_codex_payload(&payload, 10).unwrap();
        let summary = normalized.get("diffSummary").unwrap();
        assert_eq!(summary.get("added"), Some(&JVal::Num(JNum::Int(1))));
        assert_eq!(summary.get("removed"), Some(&JVal::Num(JNum::Int(0))));
    }

    #[test]
    fn runtime_notice_is_echoed_verbatim() {
        let (_dir, path) = fixture_db();
        let mut out: Vec<u8> = Vec::new();
        let mut err: Vec<u8> = Vec::new();
        let notice = r#"{"kind":"history-incomplete","source":"exact","reason":"canonical-loss","refusedEvents":3,"refusedBytes":10,"acknowledgedCount":1,"firstAcknowledgedAt":5,"lastAcknowledgedAt":9}"#;
        export_session(&path, "thread-1", Some(notice), &mut out, &mut err).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(value["runtimeNotice"]["refusedEvents"], 3);
        assert_eq!(value["runtimeNotice"]["kind"], "history-incomplete");
    }
}
