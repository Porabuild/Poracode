//! Phase-5 writer probe: validate a database COPY without ever writing to it.
//!
//! The probe acquires the real data-custody fence (on the copy's own fence
//! file), validates the SQLite header before opening SQLite, opens the database
//! with `immutable=1` read-only, compares the compiled registry digest, checks
//! schema version and required objects, runs `quick_check`, and reports a typed
//! result. It never executes a write statement against the database.

use rusqlite::{Connection, OpenFlags};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const PROBE_FORMAT_VERSION: i64 = 1;
pub const REGISTRY_FORMAT_VERSION: i64 = 1;
pub const LATEST_SCHEMA_VERSION: i64 = 84;
pub const BASE_SCHEMA_DDL_SHA256: &str =
    "978587803f0d615678ed5448c72585e7f74fa9d13e9f49f76e8ec1100fee0ffe";
/// Panic-free pinned digest. `registry_digest()` recomputes it from the table;
/// the unit test asserts they agree.
pub const PINNED_REGISTRY_DIGEST: &str =
    "81c37286e54fe75fd6b94d5221da0fb9bf559d753b8b06b91c7e7f654f2fa096";

const REGISTRY_MAGIC: &str = "poracode-database-registry/v1";
const SQLITE_HEADER_BYTES: usize = 100;
const FENCE_BUSY_TIMEOUT_MS: u64 = 250;
const FENCE_DATABASE_VERSION: i64 = 1;

/// Registry entries in `DATABASE_MIGRATIONS` order with resolved rollback class.
pub const REGISTRY_MIGRATIONS: &[(i64, &str, &str)] = &[
    (2, "threads.done", "rollback-compatible"),
    (3, "threads.group_id", "rollback-compatible"),
    (4, "threads.group_name", "rollback-compatible"),
    (5, "projects.search_settings", "rollback-compatible"),
    (6, "threads.starred", "rollback-compatible"),
    (7, "normalize model context suffixes", "rollback-compatible"),
    (8, "thread presentation", "rollback-compatible"),
    (9, "thread runtime items", "rollback-compatible"),
    (10, "thread runtime parent item", "rollback-compatible"),
    (11, "thread turn timestamps", "rollback-compatible"),
    (12, "thread completed turns", "rollback-compatible"),
    (13, "projects.disabled", "rollback-compatible"),
    (14, "threads.done_at", "rollback-compatible"),
    (15, "thread context usage", "rollback-compatible"),
    (16, "project notes", "rollback-compatible"),
    (19, "usage events", "rollback-compatible"),
    (20, "thread status source", "rollback-compatible"),
    (21, "scheduled tasks", "rollback-compatible"),
    (22, "scheduled task runs", "rollback-compatible"),
    (23, "scheduled task project", "rollback-compatible"),
    (24, "project MCP servers", "rollback-compatible"),
    (25, "remote command receipts", "rollback-compatible"),
    (26, "thread parent", "rollback-compatible"),
    (27, "token usage ledger", "rollback-compatible"),
    (28, "pull request watches", "rollback-compatible"),
    (29, "project workspace", "rollback-compatible"),
    (30, "repair empty thread models", "rollback-compatible"),
    (31, "project worktree location", "rollback-compatible"),
    (32, "pr watch blocked reason", "rollback-compatible"),
    (33, "project GitHub account", "rollback-compatible"),
    (34, "projects.icon", "rollback-compatible"),
    (35, "threads.archived_at", "rollback-compatible"),
    (36, "runtime item stream chunks", "rollback-compatible"),
    (37, "threads.workspace_id", "rollback-compatible"),
    (38, "runtime item parent index", "rollback-compatible"),
    (39, "adopt Antigravity ACP provider", "rollback-compatible"),
    (
        40,
        "normalize Antigravity ACP model variants",
        "rollback-compatible",
    ),
    (
        41,
        "repair Antigravity persisted model variants",
        "rollback-compatible",
    ),
    (42, "main-created thread ownership", "rollback-compatible"),
    (43, "terminal scrollback", "rollback-compatible"),
    (
        44,
        "repair divergent schema 32 and 33",
        "rollback-compatible",
    ),
    (
        45,
        "checkpoint revert operations journal",
        "rollback-compatible",
    ),
    (
        46,
        "checkpoint revert provider anchor",
        "rollback-compatible",
    ),
    (
        47,
        "remote command receipt principal and request digest",
        "forward-only",
    ),
    (48, "runtime durable canonical-gap evidence", "forward-only"),
    (49, "runtime history notice acknowledgement", "forward-only"),
    (
        50,
        "deduplicate project locations and repair divergent schema 42",
        "forward-only",
    ),
    (
        51,
        "fence unconfirmed relative checkpoint rollback",
        "forward-only",
    ),
    (52, "bounded terminal scrollback chunks", "forward-only"),
    (53, "runtime growing head blocks", "forward-only"),
    (54, "runtime payload origin custody", "forward-only"),
    (55, "thread workspace grant custody", "forward-only"),
    (56, "thread workspace owner fencing", "forward-only"),
    (57, "model selection intent writer boundary", "forward-only"),
    (58, "runtime latest goal index", "rollback-compatible"),
    (
        59,
        "schedule automation policies and run inbox",
        "forward-only",
    ),
    (
        60,
        "remove unconfirmed runtime history notices",
        "forward-only",
    ),
    (
        61,
        "settle reasoning in completed runtime turns",
        "rollback-compatible",
    ),
    (
        62,
        "retain token categories and cost provenance",
        "forward-only",
    ),
    (63, "index saved conversation text", "forward-only"),
    (
        64,
        "retain independent conversation fork lineage",
        "rollback-compatible",
    ),
    (65, "pin review watch source identity", "forward-only"),
    (66, "index manual catalog ordering", "rollback-compatible"),
    (
        67,
        "record per-thread token usage by crew member",
        "rollback-compatible",
    ),
    (
        68,
        "count streamed per-call usage growth",
        "rollback-compatible",
    ),
    (69, "project branch pins", "rollback-compatible"),
    (
        70,
        "remember turns cut off before they finished",
        "rollback-compatible",
    ),
    (71, "project plugin overrides", "rollback-compatible"),
    (72, "externalize inline runtime images", "forward-only"),
    (
        73,
        "durable thread history cache revisions",
        "rollback-compatible",
    ),
    (
        74,
        "retain thread failure explanations",
        "rollback-compatible",
    ),
    (
        75,
        "clear Antigravity prompt-consumption context snapshots",
        "rollback-compatible",
    ),
    (76, "poracode memory", "rollback-compatible"),
    (77, "memory cross-env sync", "rollback-compatible"),
    (78, "guarded project notes", "forward-only"),
    (79, "adopt OpenCode provider", "forward-only"),
    (
        80,
        "terminal scrollback column history",
        "rollback-compatible",
    ),
    (81, "unify Grok Build runtime selections", "forward-only"),
    (82, "cross-host thread read grants", "rollback-compatible"),
    (83, "terminal generation boundaries", "rollback-compatible"),
    (
        84,
        "terminal stream write-back ledger",
        "rollback-compatible",
    ),
];

const REQUIRED_TABLES: &[&str] = &[
    "projects",
    "threads",
    "app_state",
    "thread_runtime_items",
    "thread_terminal_scrollback",
    "thread_runtime_item_stream_chunks",
    "thread_runtime_item_stream_state",
    "thread_completed_turns",
    "thread_context_usage",
    "main_created_threads",
    "project_notes",
    "usage_events",
    "usage_token_ledger",
    "usage_token_samples",
    "scheduled_tasks",
    "scheduled_task_runs",
    "pr_watches",
    "remote_command_receipts",
    "conversation_search_meta",
    "conversation_search_documents",
    "conversation_search_pending",
    "conversation_search_fts",
    "thread_history_revisions",
    "thread_fork_contexts",
    "thread_token_usage",
    "memory_entries",
    "memory_candidates",
    "memory_capture_spool",
    "memory_thread_state",
    "memory_dream_runs",
    "memory_skill_suggestions",
    "memory_meta",
    "memory_tombstones",
    "thread_terminal_stream_ledger",
    "checkpoint_revert_operations",
    "runtime_persistence_epoch",
    "thread_runtime_gaps",
    "thread_runtime_epoch_touches",
    "thread_runtime_gap_notices",
    "runtime_inline_image_blobs",
    "thread_runtime_item_image_refs",
    "thread_runtime_item_payload_origins",
    "thread_runtime_item_stream_heads",
    "thread_runtime_item_stream_head_blocks",
    "thread_terminal_scrollback_chunks",
    "thread_workspace_grant_operations",
];

const REQUIRED_COLUMNS: &[(&str, &[&str])] = &[
    ("app_state", &["key", "value"]),
    ("projects", &["id", "name", "created_at"]),
    (
        "threads",
        &[
            "id",
            "project_id",
            "title",
            "agent_kind",
            "config",
            "status",
            "attention",
            "created_at",
            "updated_at",
        ],
    ),
    (
        "thread_runtime_items",
        &["thread_id", "item_id", "position", "type", "state"],
    ),
    (
        "thread_terminal_stream_ledger",
        &[
            "execution_generation_id",
            "stream_generation_id",
            "scope_key",
            "root_id",
            "committed_high_water_byte",
            "commit_seq",
            "committed_at",
        ],
    ),
    ("conversation_search_meta", &["id", "generation"]),
    (
        "thread_workspace_grant_operations",
        &[
            "thread_id",
            "operation_token",
            "expected_revision",
            "owner_json",
            "candidate_json",
            "state",
        ],
    ),
    (
        "memory_entries",
        &[
            "id",
            "scope",
            "repo_key",
            "summary",
            "confidence",
            "locked_by_user",
            "archived",
        ],
    ),
    ("runtime_persistence_epoch", &["id", "epoch", "armed"]),
    (
        "thread_runtime_gaps",
        &[
            "thread_id",
            "reason",
            "refused_events",
            "refused_bytes",
            "epoch",
            "created_at",
            "episode_id",
        ],
    ),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeCode {
    Io,
    FenceHeld,
    FenceInvalid,
    HeaderInvalid,
    SchemaInvalid,
    SchemaVersionMismatch,
    FutureSchema,
    RegistryDigestMismatch,
    RequiredObjectMissing,
    ConstraintViolation,
    QuickCheckFailed,
    SidecarPresent,
    CopyRequired,
}

impl ProbeCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Io => "io",
            Self::FenceHeld => "fence-held",
            Self::FenceInvalid => "fence-invalid",
            Self::HeaderInvalid => "header-invalid",
            Self::SchemaInvalid => "schema-invalid",
            Self::SchemaVersionMismatch => "schema-version-mismatch",
            Self::FutureSchema => "future-schema",
            Self::RegistryDigestMismatch => "registry-digest-mismatch",
            Self::RequiredObjectMissing => "required-object-missing",
            Self::ConstraintViolation => "constraint-violation",
            Self::QuickCheckFailed => "quick-check-failed",
            Self::SidecarPresent => "sidecar-present",
            Self::CopyRequired => "copy-required",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ProbeError {
    pub code: ProbeCode,
    pub detail: String,
}

impl ProbeError {
    fn new(code: ProbeCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }

    pub fn to_json(&self) -> String {
        json!({
            "status": "refused",
            "code": self.code.as_str(),
            "detail": self.detail,
        })
        .to_string()
    }
}

#[derive(Debug, Clone)]
pub struct ProbeOptions {
    pub database: PathBuf,
    pub fence: PathBuf,
    pub expected_schema_version: i64,
    pub expected_registry_digest: String,
}

#[derive(Debug, Clone)]
pub struct ProbeReport {
    pub schema_version: i64,
    pub registry_format_version: i64,
    pub registry_digest: String,
    pub required_objects: usize,
    pub quick_check: String,
}

impl ProbeReport {
    pub fn to_json(&self) -> String {
        json!({
            "status": "ok",
            "probeFormatVersion": PROBE_FORMAT_VERSION,
            "schemaVersion": self.schema_version,
            "registryFormatVersion": self.registry_format_version,
            "registryDigest": self.registry_digest,
            "requiredObjects": self.required_objects,
            "quickCheck": self.quick_check,
        })
        .to_string()
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

/// Canonical registry text, byte-for-byte matching `migrations.ts` format 1.
pub fn registry_text() -> String {
    let mut text = String::new();
    let _ = writeln!(text, "{REGISTRY_MAGIC}");
    let _ = writeln!(text, "formatVersion\t{REGISTRY_FORMAT_VERSION}");
    let _ = writeln!(text, "baseDdlSha256\t{BASE_SCHEMA_DDL_SHA256}");
    let _ = writeln!(text, "latestSchemaVersion\t{LATEST_SCHEMA_VERSION}");
    let _ = writeln!(text, "migrations\t{}", REGISTRY_MIGRATIONS.len());
    for (version, name, rollback) in REGISTRY_MIGRATIONS {
        let _ = writeln!(text, "migration\t{version}\t{name}\t{rollback}");
    }
    text
}

pub fn registry_digest() -> String {
    sha256_hex(registry_text().as_bytes())
}

fn header_error(detail: impl Into<String>) -> ProbeError {
    ProbeError::new(ProbeCode::HeaderInvalid, detail)
}

fn validate_header(path: &Path) -> Result<(), ProbeError> {
    let metadata = std::fs::metadata(path)
        .map_err(|error| ProbeError::new(ProbeCode::Io, format!("reading metadata: {error}")))?;
    if !metadata.is_file() {
        return Err(ProbeError::new(
            ProbeCode::Io,
            "database is not a regular file",
        ));
    }
    let file_length = metadata.len();
    let mut header = [0_u8; SQLITE_HEADER_BYTES];
    let mut file = File::open(path)
        .map_err(|error| ProbeError::new(ProbeCode::Io, format!("opening header: {error}")))?;
    file.read_exact(&mut header).map_err(|error| {
        if error.kind() == std::io::ErrorKind::UnexpectedEof {
            header_error("file is shorter than the 100-byte SQLite header")
        } else {
            ProbeError::new(ProbeCode::Io, format!("reading header: {error}"))
        }
    })?;
    if &header[0..16] != b"SQLite format 3\0" {
        return Err(header_error("bad SQLite magic"));
    }
    let raw_page_size = u16::from_be_bytes([header[16], header[17]]);
    let page_size = if raw_page_size == 1 {
        65_536_u32
    } else {
        u32::from(raw_page_size)
    };
    if !(512..=65_536).contains(&page_size) || !page_size.is_power_of_two() {
        return Err(header_error(format!("invalid page size {page_size}")));
    }
    let write_version = header[18];
    let read_version = header[19];
    if write_version != read_version || (write_version != 1 && write_version != 2) {
        return Err(header_error(format!(
            "unsupported journal format versions {write_version}/{read_version}"
        )));
    }
    let schema_format = u32::from_be_bytes([header[44], header[45], header[46], header[47]]);
    if schema_format != 4 {
        return Err(header_error(format!(
            "unsupported SQLite schema format {schema_format}"
        )));
    }
    let text_encoding = u32::from_be_bytes([header[56], header[57], header[58], header[59]]);
    if text_encoding != 1 {
        return Err(header_error(format!(
            "text encoding {text_encoding} is not UTF-8"
        )));
    }
    let user_version = u32::from_be_bytes([header[60], header[61], header[62], header[63]]);
    if user_version != 0 {
        return Err(header_error(format!(
            "user_version {user_version} is not 0"
        )));
    }
    let application_id = u32::from_be_bytes([header[68], header[69], header[70], header[71]]);
    if application_id != 0 {
        return Err(header_error(format!(
            "application_id {application_id:#x} is not 0"
        )));
    }
    let page_count = u32::from_be_bytes([header[28], header[29], header[30], header[31]]);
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

fn immutable_uri(path: &Path) -> Result<String, ProbeError> {
    let absolute = std::path::absolute(path)
        .map_err(|error| ProbeError::new(ProbeCode::Io, format!("resolving path: {error}")))?;
    let path = absolute
        .to_str()
        .ok_or_else(|| ProbeError::new(ProbeCode::Io, "database path is not UTF-8"))?;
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

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut value = path.as_os_str().to_owned();
    value.push(suffix);
    PathBuf::from(value)
}

fn assert_no_sidecars(path: &Path) -> Result<(), ProbeError> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let candidate = sidecar(path, suffix);
        if candidate.exists() {
            return Err(ProbeError::new(
                ProbeCode::SidecarPresent,
                format!("{} exists", candidate.display()),
            ));
        }
    }
    Ok(())
}

struct ProbeFence {
    _database: Connection,
}

impl ProbeFence {
    fn acquire(path: &Path) -> Result<Self, ProbeError> {
        let database = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|error| ProbeError::new(ProbeCode::FenceInvalid, error.to_string()))?;
        database
            .busy_timeout(Duration::from_millis(FENCE_BUSY_TIMEOUT_MS))
            .map_err(|error| ProbeError::new(ProbeCode::FenceInvalid, error.to_string()))?;
        if database.execute_batch("BEGIN EXCLUSIVE").is_err() {
            return Err(ProbeError::new(
                ProbeCode::FenceHeld,
                "the data fence is held by another owner",
            ));
        }
        if let Err(error) = database.pragma_update(None, "locking_mode", "EXCLUSIVE") {
            let _ = database.execute_batch("ROLLBACK");
            return Err(ProbeError::new(ProbeCode::FenceInvalid, error.to_string()));
        }
        let version: i64 = database
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .map_err(|error| ProbeError::new(ProbeCode::FenceInvalid, error.to_string()))?;
        if version != 0 && version != FENCE_DATABASE_VERSION {
            return Err(ProbeError::new(
                ProbeCode::FenceInvalid,
                "the data fence uses an unsupported format",
            ));
        }
        database
            .execute_batch(&format!(
                "CREATE TABLE IF NOT EXISTS fence_epoch (generation TEXT NOT NULL);\
                 PRAGMA user_version = {FENCE_DATABASE_VERSION};"
            ))
            .map_err(|error| ProbeError::new(ProbeCode::FenceInvalid, error.to_string()))?;
        database
            .execute_batch("COMMIT")
            .map_err(|error| ProbeError::new(ProbeCode::FenceInvalid, error.to_string()))?;
        Ok(Self {
            _database: database,
        })
    }
}

fn parse_schema_version(connection: &Connection) -> Result<i64, ProbeError> {
    let row: Option<(String, String)> = connection
        .query_row(
            "SELECT typeof(value), CAST(value AS TEXT) FROM app_state WHERE key = 'schema_version'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .ok();
    let Some((kind, value)) = row else {
        return Err(ProbeError::new(
            ProbeCode::SchemaInvalid,
            "app_state has no schema_version row",
        ));
    };
    if kind != "text" {
        return Err(ProbeError::new(
            ProbeCode::SchemaInvalid,
            "app_state.schema_version is not TEXT",
        ));
    }
    if value.is_empty()
        || value.len() > 19
        || (value.len() > 1 && value.starts_with('0'))
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(ProbeError::new(
            ProbeCode::SchemaInvalid,
            "app_state.schema_version is not a canonical decimal integer",
        ));
    }
    value.parse::<i64>().map_err(|_| {
        ProbeError::new(
            ProbeCode::SchemaInvalid,
            "app_state.schema_version is outside the signed 64-bit range",
        )
    })
}

fn validate_required_objects(connection: &Connection) -> Result<(), ProbeError> {
    let mut statement = connection
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map_err(|error| ProbeError::new(ProbeCode::SchemaInvalid, error.to_string()))?;
    let names: Vec<String> = statement
        .query_map([], |row| row.get(0))
        .map_err(|error| ProbeError::new(ProbeCode::SchemaInvalid, error.to_string()))?
        .collect::<Result<_, _>>()
        .map_err(|error| ProbeError::new(ProbeCode::SchemaInvalid, error.to_string()))?;
    for required in REQUIRED_TABLES {
        if !names.iter().any(|name| name == required) {
            return Err(ProbeError::new(
                ProbeCode::RequiredObjectMissing,
                format!("required table {required} is missing"),
            ));
        }
    }
    for (table, columns) in REQUIRED_COLUMNS {
        let mut info = connection
            .prepare(&format!("PRAGMA table_xinfo({table})"))
            .map_err(|error| ProbeError::new(ProbeCode::SchemaInvalid, error.to_string()))?;
        let actual: Vec<String> = info
            .query_map([], |row| row.get(1))
            .map_err(|error| ProbeError::new(ProbeCode::SchemaInvalid, error.to_string()))?
            .collect::<Result<_, _>>()
            .map_err(|error| ProbeError::new(ProbeCode::SchemaInvalid, error.to_string()))?;
        for column in *columns {
            if !actual.iter().any(|name| name == column) {
                return Err(ProbeError::new(
                    ProbeCode::RequiredObjectMissing,
                    format!("required column {table}.{column} is missing"),
                ));
            }
        }
    }
    Ok(())
}

fn is_inside_owned_host_root(path: &Path) -> bool {
    let resolved = std::fs::canonicalize(path)
        .or_else(|_| std::path::absolute(path))
        .unwrap_or_else(|_| path.to_path_buf());
    resolved
        .parent()
        .is_some_and(|parent| parent.join("host-root.json").exists())
}

pub fn run_probe(options: &ProbeOptions) -> Result<ProbeReport, ProbeError> {
    if options.expected_schema_version != LATEST_SCHEMA_VERSION {
        return Err(ProbeError::new(
            ProbeCode::SchemaVersionMismatch,
            format!(
                "probe expects schema {} but the caller requested {}",
                LATEST_SCHEMA_VERSION, options.expected_schema_version
            ),
        ));
    }
    let computed = registry_digest();
    if computed != PINNED_REGISTRY_DIGEST {
        return Err(ProbeError::new(
            ProbeCode::SchemaInvalid,
            "the compiled registry digest does not match its pinned constant",
        ));
    }
    if computed != options.expected_registry_digest {
        return Err(ProbeError::new(
            ProbeCode::RegistryDigestMismatch,
            format!(
                "probe registry digest {computed} does not match caller {}",
                options.expected_registry_digest
            ),
        ));
    }
    if is_inside_owned_host_root(&options.database) || is_inside_owned_host_root(&options.fence) {
        return Err(ProbeError::new(
            ProbeCode::CopyRequired,
            "the database or fence sits in an owned host root; pass a copy, never a live profile",
        ));
    }

    let _fence = ProbeFence::acquire(&options.fence)?;
    assert_no_sidecars(&options.database)?;
    validate_header(&options.database)?;

    let uri = immutable_uri(&options.database)?;
    let connection = Connection::open_with_flags(
        uri,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| ProbeError::new(ProbeCode::Io, error.to_string()))?;
    connection
        .pragma_update(None, "query_only", "ON")
        .map_err(|error| ProbeError::new(ProbeCode::SchemaInvalid, error.to_string()))?;
    connection
        .pragma_update(None, "temp_store", "MEMORY")
        .map_err(|error| ProbeError::new(ProbeCode::SchemaInvalid, error.to_string()))?;
    connection
        .pragma_update(None, "mmap_size", 0)
        .map_err(|error| ProbeError::new(ProbeCode::SchemaInvalid, error.to_string()))?;

    let schema_version = parse_schema_version(&connection)?;
    if schema_version > LATEST_SCHEMA_VERSION {
        return Err(ProbeError::new(
            ProbeCode::FutureSchema,
            format!(
                "database schema {schema_version} is newer than supported {LATEST_SCHEMA_VERSION}"
            ),
        ));
    }
    if schema_version != options.expected_schema_version {
        return Err(ProbeError::new(
            ProbeCode::SchemaVersionMismatch,
            format!(
                "database schema {schema_version} does not match expected {}",
                options.expected_schema_version
            ),
        ));
    }
    let quick_check: String = connection
        .query_row("PRAGMA quick_check", [], |row| row.get(0))
        .map_err(|error| ProbeError::new(ProbeCode::QuickCheckFailed, error.to_string()))?;
    if quick_check != "ok" {
        return Err(ProbeError::new(
            ProbeCode::QuickCheckFailed,
            format!("quick_check returned {quick_check}"),
        ));
    }
    validate_required_objects(&connection)?;
    let _ = connection.close();
    assert_no_sidecars(&options.database)?;

    Ok(ProbeReport {
        schema_version,
        registry_format_version: REGISTRY_FORMAT_VERSION,
        registry_digest: computed,
        required_objects: REQUIRED_TABLES.len() + REQUIRED_COLUMNS.len(),
        quick_check,
    })
}
