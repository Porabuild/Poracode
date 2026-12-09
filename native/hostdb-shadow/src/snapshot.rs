//! Snapshot validation and the slice-1 ledger read.
//!
//! The shadow never opens the live database, never migrates, never repairs,
//! and never creates a file. It accepts only an owner-exported snapshot
//! directory: `manifest.json` plus a checked, sidecar-free `state.sqlite`.

use crate::error::{ShadowError, ShadowErrorCode};
use crate::format::{LatestRow, LedgerProjection, LedgerRow, Projection};
use crate::manifest::{Manifest, database_path, sha256_file};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags, params};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

const LEDGER_TABLE: &str = "thread_terminal_stream_ledger";
const LEDGER_SCOPE_INDEX: &str = "idx_stream_ledger_scope";
const LEDGER_AUTOINDEX: &str = "sqlite_autoindex_thread_terminal_stream_ledger_1";
const MIN_SCHEMA_WITH_LEDGER: i64 = 84;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const SQLITE_HEADER_BYTES: usize = 100;

/// Stored `sqlite_master.sql` for the v83 ledger table, lowercased and with
/// every ASCII whitespace removed. The migration text is the authority.
const LEDGER_TABLE_SQL_NORMALIZED: &str = "createtablethread_terminal_stream_ledger(execution_generation_idtextnotnull,stream_generation_idtextnotnull,scope_keytextnotnull,root_idtextnotnull,committed_high_water_byteintegernotnullcheck(committed_high_water_byte>=0),commit_seqintegernotnullcheck(commit_seq>0),committed_attextnotnull,primarykey(execution_generation_id,stream_generation_id))";

/// Stored `sqlite_master.sql` for the v83 scope index, normalized the same way.
const LEDGER_SCOPE_INDEX_SQL_NORMALIZED: &str =
    "createindexidx_stream_ledger_scopeonthread_terminal_stream_ledger(scope_key)";

const SIDECAR_SUFFIXES: [&str; 3] = ["-wal", "-shm", "-journal"];

/// Project `<snapshot-dir>/state.sqlite` after validating the manifest, the
/// sidecar contract, the raw SQLite header, the text encoding, `app_state`,
/// and the exact schema-83 ledger shape.
///
/// On success the database is re-hashed and the sidecars re-checked; a read
/// that changed the snapshot is refused with `SnapshotMutated`.
pub fn project_snapshot(snapshot_dir: &Path) -> Result<Projection, ShadowError> {
    let directory = fs::metadata(snapshot_dir)
        .map_err(|error| ShadowError::io("reading snapshot directory", snapshot_dir, &error))?;
    if !directory.is_dir() {
        return Err(ShadowError::new(
            ShadowErrorCode::Io,
            format!("{} is not a directory", snapshot_dir.display()),
        ));
    }

    let manifest = Manifest::read(snapshot_dir)?;
    let db_path = database_path(snapshot_dir);
    let db_metadata = fs::metadata(&db_path)
        .map_err(|error| ShadowError::io("reading snapshot database", &db_path, &error))?;
    if !db_metadata.is_file() {
        return Err(ShadowError::new(
            ShadowErrorCode::Io,
            format!("{} is not a regular file", db_path.display()),
        ));
    }

    refuse_sidecars(&db_path, ShadowErrorCode::SidecarPresent)?;
    validate_header(&db_path, db_metadata.len())?;
    manifest.verify_database_sha256(snapshot_dir)?;

    let projection = read_projection(&db_path, &manifest)?;

    // The connection is closed here. A read that left a sidecar or changed the
    // database bytes is itself a comparison failure.
    refuse_sidecars(&db_path, ShadowErrorCode::SnapshotMutated)?;
    let after = sha256_file(&db_path)?;
    if after != manifest.database_sha256 {
        return Err(ShadowError::new(
            ShadowErrorCode::SnapshotMutated,
            format!(
                "{} sha256 changed from {} to {after} during the read",
                db_path.display(),
                manifest.database_sha256
            ),
        ));
    }
    Ok(projection)
}

fn read_projection(db_path: &Path, manifest: &Manifest) -> Result<Projection, ShadowError> {
    let uri = immutable_uri(db_path)?;
    let connection = Connection::open_with_flags(
        uri,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
    )?;
    connection.execute_batch(
        "PRAGMA query_only=ON;
         PRAGMA temp_store=MEMORY;
         PRAGMA cache_size=-4096;
         PRAGMA mmap_size=0;",
    )?;
    let query_only: i64 = connection.pragma_query_value(None, "query_only", |row| row.get(0))?;
    if query_only != 1 {
        return Err(schema_error("could not enforce PRAGMA query_only=ON"));
    }

    let schema_version = read_app_state_schema_version(&connection, manifest)?;
    let ledger = if schema_version >= MIN_SCHEMA_WITH_LEDGER {
        read_ledger(&connection)?
    } else {
        validate_ledger_absent(&connection)?;
        LedgerProjection::Absent
    };
    Ok(Projection {
        schema_version,
        ledger,
    })
}

fn read_app_state_schema_version(
    connection: &Connection,
    manifest: &Manifest,
) -> Result<i64, ShadowError> {
    let app_state_tables: i64 = connection.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'app_state'",
        [],
        |row| row.get(0),
    )?;
    if app_state_tables != 1 {
        return Err(schema_error("app_state is not exactly one ordinary table"));
    }
    let columns = table_xinfo(connection, "app_state")?;
    if columns.len() != 2
        || columns[0].name != "key"
        || columns[0].column_type != "TEXT"
        || columns[0].pk != 1
        || columns[0].hidden != 0
        || columns[0].default_value.is_some()
        || columns[1].name != "value"
        || columns[1].column_type != "TEXT"
        || columns[1].notnull != 1
        || columns[1].pk != 0
        || columns[1].hidden != 0
        || columns[1].default_value.is_some()
    {
        return Err(schema_error(
            "app_state is not the exact (key TEXT PRIMARY KEY, value TEXT NOT NULL) shape",
        ));
    }

    let value = connection.query_row(
        "SELECT value FROM app_state WHERE key = 'schema_version'",
        [],
        |row| match row.get_ref(0)? {
            ValueRef::Text(bytes) => Ok(Some(bytes.to_vec())),
            _ => Ok(None),
        },
    )?;
    let Some(bytes) = value else {
        return Err(schema_error(
            "app_state has no TEXT schema_version row (or it is NULL)",
        ));
    };
    let Some(stored) = parse_canonical_decimal(&bytes) else {
        return Err(schema_error(format!(
            "app_state.schema_version is not a canonical decimal integer: {:?}",
            String::from_utf8_lossy(&bytes)
        )));
    };
    if stored != manifest.schema_version {
        return Err(schema_error(format!(
            "app_state.schema_version {stored} does not match manifest schemaVersion {}",
            manifest.schema_version
        )));
    }
    if stored == 0 {
        return Err(schema_error(
            "schema_version 0 is not an exported host snapshot",
        ));
    }
    Ok(stored)
}

fn validate_ledger_absent(connection: &Connection) -> Result<(), ShadowError> {
    let objects: Vec<String> = {
        let mut statement = connection.prepare(
            "SELECT type || ':' || name FROM sqlite_master
             WHERE name IN (?1, ?2) OR tbl_name = ?3",
        )?;
        let mapped = statement.query_map(
            params![LEDGER_TABLE, LEDGER_SCOPE_INDEX, LEDGER_TABLE],
            |row| row.get::<_, String>(0),
        )?;
        mapped.collect::<Result<Vec<_>, _>>()?
    };
    if !objects.is_empty() {
        return Err(schema_error(format!(
            "schema below {MIN_SCHEMA_WITH_LEDGER} unexpectedly contains ledger objects: {}",
            objects.join(", ")
        )));
    }
    Ok(())
}

fn read_ledger(connection: &Connection) -> Result<LedgerProjection, ShadowError> {
    validate_ledger_shape(connection)?;

    let mut statement = connection.prepare(
        "SELECT rowid, execution_generation_id, stream_generation_id, scope_key,
                root_id, committed_high_water_byte, commit_seq, committed_at
         FROM thread_terminal_stream_ledger
         ORDER BY rowid",
    )?;
    let mut query = statement.query([])?;
    let mut rows = Vec::new();
    let mut latest: HashMap<Vec<u8>, (i64, LatestRow)> = HashMap::new();
    let mut keys = HashSet::new();
    while let Some(row) = query.next()? {
        let rowid = row.get::<_, i64>(0)?;
        if rowid <= 0 {
            return Err(constraint_error(format!(
                "ledger rowid {rowid} is not positive"
            )));
        }
        let execution_generation_id = text_value(row.get_ref(1)?, "execution_generation_id")?;
        let stream_generation_id = text_value(row.get_ref(2)?, "stream_generation_id")?;
        let scope_key = text_value(row.get_ref(3)?, "scope_key")?;
        let root_id = text_value(row.get_ref(4)?, "root_id")?;
        let committed_high_water_byte =
            integer_value(row.get_ref(5)?, "committed_high_water_byte")?;
        let commit_seq = integer_value(row.get_ref(6)?, "commit_seq")?;
        let committed_at = text_value(row.get_ref(7)?, "committed_at")?;

        if !(0..=MAX_SAFE_INTEGER).contains(&committed_high_water_byte) {
            return Err(constraint_error(format!(
                "committed_high_water_byte {committed_high_water_byte} is outside 0..={MAX_SAFE_INTEGER}"
            )));
        }
        if !(1..=MAX_SAFE_INTEGER).contains(&commit_seq) {
            return Err(constraint_error(format!(
                "commit_seq {commit_seq} is outside 1..={MAX_SAFE_INTEGER}"
            )));
        }
        if !keys.insert((
            execution_generation_id.clone(),
            stream_generation_id.clone(),
        )) {
            return Err(constraint_error(format!(
                "duplicate primary key in ledger for execution {:?}",
                String::from_utf8_lossy(&execution_generation_id)
            )));
        }

        // Query order is rowid ascending, so the final write for an execution
        // is exactly the last element of the production `ORDER BY rowid` read.
        latest.insert(
            execution_generation_id.clone(),
            (
                rowid,
                LatestRow {
                    execution_generation_id: execution_generation_id.clone(),
                    stream_generation_id: stream_generation_id.clone(),
                    committed_high_water_byte,
                },
            ),
        );
        rows.push(LedgerRow {
            execution_generation_id,
            stream_generation_id,
            scope_key,
            root_id,
            committed_high_water_byte,
            commit_seq,
            committed_at,
        });
    }

    rows.sort_by(|left, right| {
        (&left.execution_generation_id, &left.stream_generation_id)
            .cmp(&(&right.execution_generation_id, &right.stream_generation_id))
    });
    let mut latest_rows: Vec<LatestRow> = latest
        .into_values()
        .map(|(_, latest_row)| latest_row)
        .collect();
    latest_rows.sort_by(|left, right| {
        left.execution_generation_id
            .cmp(&right.execution_generation_id)
    });
    Ok(LedgerProjection::Present {
        rows,
        latest: latest_rows,
    })
}

#[derive(Debug)]
struct SchemaObject {
    object_type: String,
    name: String,
    table_name: String,
    sql: Option<String>,
}

#[derive(Debug)]
struct TableColumn {
    name: String,
    column_type: String,
    notnull: i64,
    default_value: Option<String>,
    pk: i64,
    hidden: i64,
}

fn validate_ledger_shape(connection: &Connection) -> Result<(), ShadowError> {
    let objects = {
        let mut statement = connection.prepare(
            "SELECT type, name, tbl_name, sql FROM sqlite_master
             WHERE name IN (?1, ?2) OR tbl_name = ?3
             ORDER BY type, name",
        )?;
        let mapped = statement.query_map(
            params![LEDGER_TABLE, LEDGER_SCOPE_INDEX, LEDGER_TABLE],
            |row| {
                Ok(SchemaObject {
                    object_type: row.get(0)?,
                    name: row.get(1)?,
                    table_name: row.get(2)?,
                    sql: row.get(3)?,
                })
            },
        )?;
        mapped.collect::<Result<Vec<_>, _>>()?
    };
    let mut table: Option<&SchemaObject> = None;
    let mut scope_index: Option<&SchemaObject> = None;
    let mut autoindex: Option<&SchemaObject> = None;
    for object in &objects {
        match (
            object.object_type.as_str(),
            object.name.as_str(),
            object.table_name.as_str(),
        ) {
            ("table", LEDGER_TABLE, LEDGER_TABLE) if table.is_none() => table = Some(object),
            ("index", LEDGER_SCOPE_INDEX, LEDGER_TABLE) if scope_index.is_none() => {
                scope_index = Some(object);
            }
            ("index", LEDGER_AUTOINDEX, LEDGER_TABLE) if autoindex.is_none() => {
                autoindex = Some(object);
            }
            _ => {
                return Err(schema_error(format!(
                    "unexpected ledger schema object {}:{} on {}",
                    object.object_type, object.name, object.table_name
                )));
            }
        }
    }
    let table = table.ok_or_else(|| schema_error("ledger table is missing"))?;
    let scope_index = scope_index.ok_or_else(|| schema_error("scope index is missing"))?;
    let autoindex =
        autoindex.ok_or_else(|| schema_error("ledger primary-key autoindex is missing"))?;
    if autoindex.sql.is_some() {
        return Err(schema_error(
            "ledger primary-key autoindex unexpectedly has stored SQL",
        ));
    }
    let table_sql = table
        .sql
        .as_deref()
        .ok_or_else(|| schema_error("ledger table has no stored SQL"))?;
    if normalize_sql(table_sql) != LEDGER_TABLE_SQL_NORMALIZED {
        return Err(schema_error(format!(
            "ledger table SQL differs from the v83 contract: {table_sql:?}"
        )));
    }
    let index_sql = scope_index
        .sql
        .as_deref()
        .ok_or_else(|| schema_error("scope index has no stored SQL"))?;
    if normalize_sql(index_sql) != LEDGER_SCOPE_INDEX_SQL_NORMALIZED {
        return Err(schema_error(format!(
            "scope index SQL differs from the v83 contract: {index_sql:?}"
        )));
    }

    let columns = table_xinfo(connection, LEDGER_TABLE)?;
    let expected = [
        ("execution_generation_id", "TEXT", 1_i64, 1_i64),
        ("stream_generation_id", "TEXT", 1, 2),
        ("scope_key", "TEXT", 1, 0),
        ("root_id", "TEXT", 1, 0),
        ("committed_high_water_byte", "INTEGER", 1, 0),
        ("commit_seq", "INTEGER", 1, 0),
        ("committed_at", "TEXT", 1, 0),
    ];
    if columns.len() != expected.len() {
        return Err(schema_error(format!(
            "ledger has {} columns; the v83 contract has {}",
            columns.len(),
            expected.len()
        )));
    }
    for (column, (name, column_type, notnull, pk)) in columns.iter().zip(expected) {
        if column.name != name
            || column.column_type != column_type
            || column.notnull != notnull
            || column.pk != pk
            || column.hidden != 0
            || column.default_value.is_some()
        {
            return Err(schema_error(format!(
                "ledger column {name} is not the exact v83 declaration"
            )));
        }
    }

    let indexes = {
        let mut statement = connection.prepare(&format!("PRAGMA index_list({LEDGER_TABLE})"))?;
        let mapped = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })?;
        mapped.collect::<Result<Vec<_>, _>>()?
    };
    if indexes.len() != 2
        || !indexes.iter().any(|(name, unique, origin, partial)| {
            name == LEDGER_SCOPE_INDEX && *unique == 0 && origin == "c" && *partial == 0
        })
        || !indexes.iter().any(|(name, unique, origin, partial)| {
            name == LEDGER_AUTOINDEX && *unique == 1 && origin == "pk" && *partial == 0
        })
    {
        return Err(schema_error(format!(
            "ledger indexes differ from the v83 contract: {indexes:?}"
        )));
    }

    let scope_columns = {
        let mut statement =
            connection.prepare(&format!("PRAGMA index_info({LEDGER_SCOPE_INDEX})"))?;
        let mapped = statement.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(2)?))
        })?;
        mapped.collect::<Result<Vec<_>, _>>()?
    };
    if scope_columns != vec![(0, Some("scope_key".to_owned()))] {
        return Err(schema_error(format!(
            "scope index columns differ from the v83 contract: {scope_columns:?}"
        )));
    }

    let foreign_keys: i64 = connection.query_row(
        &format!("SELECT COUNT(*) FROM pragma_foreign_key_list('{LEDGER_TABLE}')"),
        [],
        |row| row.get(0),
    )?;
    if foreign_keys != 0 {
        return Err(schema_error(
            "ledger has foreign keys; the v83 contract has none",
        ));
    }
    let triggers: i64 = connection.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?1",
        [LEDGER_TABLE],
        |row| row.get(0),
    )?;
    if triggers != 0 {
        return Err(schema_error(
            "ledger has triggers; the v83 contract has none",
        ));
    }
    Ok(())
}

fn table_xinfo(connection: &Connection, table: &str) -> Result<Vec<TableColumn>, ShadowError> {
    let mut statement = connection.prepare(&format!("PRAGMA table_xinfo({table})"))?;
    let mapped = statement.query_map([], |row| {
        Ok(TableColumn {
            name: row.get(1)?,
            column_type: row.get(2)?,
            notnull: row.get(3)?,
            default_value: row.get(4)?,
            pk: row.get(5)?,
            hidden: row.get(6)?,
        })
    })?;
    Ok(mapped.collect::<Result<Vec<_>, _>>()?)
}

fn text_value(value: ValueRef<'_>, column: &str) -> Result<Vec<u8>, ShadowError> {
    match value {
        ValueRef::Text(bytes) => Ok(bytes.to_vec()),
        ValueRef::Null => Err(constraint_error(format!("{column} is NULL"))),
        other => Err(constraint_error(format!(
            "{column} has SQLite storage class {} instead of TEXT",
            storage_class(other)
        ))),
    }
}

fn integer_value(value: ValueRef<'_>, column: &str) -> Result<i64, ShadowError> {
    match value {
        ValueRef::Integer(value) => Ok(value),
        ValueRef::Null => Err(constraint_error(format!("{column} is NULL"))),
        other => Err(constraint_error(format!(
            "{column} has SQLite storage class {} instead of INTEGER",
            storage_class(other)
        ))),
    }
}

fn storage_class(value: ValueRef<'_>) -> &'static str {
    match value {
        ValueRef::Null => "NULL",
        ValueRef::Integer(_) => "INTEGER",
        ValueRef::Real(_) => "REAL",
        ValueRef::Text(_) => "TEXT",
        ValueRef::Blob(_) => "BLOB",
    }
}

fn parse_canonical_decimal(bytes: &[u8]) -> Option<i64> {
    if bytes.is_empty() || bytes.len() > 19 {
        return None;
    }
    if bytes.len() > 1 && bytes[0] == b'0' {
        return None;
    }
    if !bytes.iter().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    std::str::from_utf8(bytes).ok()?.parse().ok()
}

fn normalize_sql(sql: &str) -> String {
    sql.chars()
        .filter(|character| !character.is_ascii_whitespace())
        .map(|character| character.to_ascii_lowercase())
        .collect()
}

fn validate_header(path: &Path, file_length: u64) -> Result<(), ShadowError> {
    let mut bytes = [0_u8; SQLITE_HEADER_BYTES];
    let mut file = File::open(path)
        .map_err(|error| ShadowError::io("opening database header", path, &error))?;
    file.read_exact(&mut bytes).map_err(|error| {
        if error.kind() == std::io::ErrorKind::UnexpectedEof {
            header_error("file is shorter than the 100-byte SQLite header")
        } else {
            ShadowError::io("reading database header", path, &error)
        }
    })?;
    if &bytes[..16] != b"SQLite format 3\0" {
        return Err(header_error("bad SQLite magic"));
    }
    let page_size = match u16::from_be_bytes([bytes[16], bytes[17]]) {
        1 => 65_536_u32,
        value => u32::from(value),
    };
    if !(512..=65_536).contains(&page_size) || !page_size.is_power_of_two() {
        return Err(header_error(format!("invalid page size {page_size}")));
    }
    let write_version = bytes[18];
    let read_version = bytes[19];
    if write_version != read_version || !matches!(write_version, 1 | 2) {
        return Err(header_error(format!(
            "unsupported journal format versions {write_version}/{read_version}"
        )));
    }
    let schema_format = u32::from_be_bytes([bytes[44], bytes[45], bytes[46], bytes[47]]);
    if schema_format != 4 {
        return Err(header_error(format!(
            "unsupported SQLite schema format {schema_format}"
        )));
    }
    let text_encoding = u32::from_be_bytes([bytes[56], bytes[57], bytes[58], bytes[59]]);
    if text_encoding != 1 {
        return Err(header_error(format!(
            "text encoding {text_encoding} is not UTF-8"
        )));
    }
    let user_version = u32::from_be_bytes([bytes[60], bytes[61], bytes[62], bytes[63]]);
    if user_version != 0 {
        return Err(header_error(format!(
            "user_version {user_version} is not 0"
        )));
    }
    let application_id = u32::from_be_bytes([bytes[68], bytes[69], bytes[70], bytes[71]]);
    if application_id != 0 {
        return Err(header_error(format!(
            "application_id {application_id:#010x} is not 0"
        )));
    }
    let page_count = u32::from_be_bytes([bytes[28], bytes[29], bytes[30], bytes[31]]);
    if page_count == 0 {
        return Err(header_error("database header declares zero pages"));
    }
    let declared_length = u64::from(page_count) * u64::from(page_size);
    if file_length < declared_length {
        return Err(header_error(format!(
            "file is {file_length} bytes but the header declares {declared_length}"
        )));
    }
    Ok(())
}

fn refuse_sidecars(db_path: &Path, code: ShadowErrorCode) -> Result<(), ShadowError> {
    for suffix in SIDECAR_SUFFIXES {
        let sidecar = with_suffix(db_path, suffix);
        match fs::symlink_metadata(&sidecar) {
            Ok(_metadata) => {
                return Err(ShadowError::new(
                    code,
                    format!(
                        "{} exists; the exporter must checkpoint and remove sidecars",
                        sidecar.display()
                    ),
                ));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(ShadowError::io("checking sidecar", &sidecar, &error));
            }
        }
    }
    Ok(())
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut value = path.as_os_str().to_owned();
    value.push(suffix);
    PathBuf::from(value)
}

fn immutable_uri(path: &Path) -> Result<String, ShadowError> {
    let absolute = std::path::absolute(path)
        .map_err(|error| ShadowError::io("resolving snapshot database path", path, &error))?;
    let path = absolute.to_str().ok_or_else(|| {
        ShadowError::new(
            ShadowErrorCode::Io,
            format!("{} is not valid UTF-8 for a SQLite URI", absolute.display()),
        )
    })?;
    #[cfg(windows)]
    let path = path.replace('\\', "/");
    #[cfg(windows)]
    let path = if let Some(unc) = path.strip_prefix("//?/UNC/") {
        format!("//{unc}")
    } else {
        path.strip_prefix("//?/").unwrap_or(&path).to_owned()
    };
    let path = path
        .replace('%', "%25")
        .replace('?', "%3f")
        .replace('#', "%23");
    let path = if path.starts_with('/') {
        path
    } else {
        format!("/{path}")
    };
    Ok(format!("file://{path}?immutable=1"))
}

fn header_error(message: impl Into<String>) -> ShadowError {
    ShadowError::new(ShadowErrorCode::HeaderInvalid, message)
}

fn schema_error(message: impl Into<String>) -> ShadowError {
    ShadowError::new(ShadowErrorCode::SchemaInvalid, message)
}

fn constraint_error(message: impl Into<String>) -> ShadowError {
    ShadowError::new(ShadowErrorCode::ConstraintViolation, message)
}
