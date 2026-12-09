#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use poracode_hostdb_shadow::{
    LedgerProjection, Manifest, ShadowError, ShadowErrorCode, SourceKind, database_path, lower_hex,
    project_snapshot,
};
use rusqlite::{Connection, params};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::TempDir;

const LEDGER_DDL: &str = "
CREATE TABLE IF NOT EXISTS thread_terminal_stream_ledger (
  execution_generation_id TEXT NOT NULL,
  stream_generation_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  root_id TEXT NOT NULL,
  committed_high_water_byte INTEGER NOT NULL CHECK(committed_high_water_byte >= 0),
  commit_seq INTEGER NOT NULL CHECK(commit_seq > 0),
  committed_at TEXT NOT NULL,
  PRIMARY KEY (execution_generation_id, stream_generation_id)
);
CREATE INDEX IF NOT EXISTS idx_stream_ledger_scope
  ON thread_terminal_stream_ledger (scope_key);
";

const CREATE_APP_STATE: &str =
    "CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);";

struct Fixture {
    dir: TempDir,
    wal: bool,
}

impl Fixture {
    fn new() -> Self {
        Self {
            dir: TempDir::new().unwrap(),
            wal: false,
        }
    }

    fn wal() -> Self {
        Self {
            dir: TempDir::new().unwrap(),
            wal: true,
        }
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }

    fn db(&self) -> PathBuf {
        database_path(self.path())
    }

    fn open(&self, schema_version: i64, with_ledger: bool) -> Connection {
        let connection = Connection::open(self.db()).unwrap();
        if self.wal {
            connection
                .pragma_update(None, "journal_mode", "WAL")
                .unwrap();
        }
        connection.execute_batch(CREATE_APP_STATE).unwrap();
        connection
            .execute(
                "INSERT INTO app_state (key, value) VALUES ('schema_version', ?1)",
                params![schema_version.to_string()],
            )
            .unwrap();
        if with_ledger {
            connection.execute_batch(LEDGER_DDL).unwrap();
        }
        connection
    }

    fn seal(&self, manifest_schema: i64) {
        remove_sidecars(&self.db());
        let hash = sha256(&self.db());
        let manifest = json!({
            "shadowFormatVersion": 1,
            "schemaVersion": manifest_schema,
            "databaseSha256": hash,
            "sourceKind": "live",
            "createdAt": "2026-12-09T00:00:00.000Z",
            "ownerGeneration": "owner-generation",
            "ownerPhase": "active",
        });
        fs::write(
            self.path().join("manifest.json"),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .unwrap();
    }
}

fn sha256(path: &Path) -> String {
    let bytes = fs::read(path).unwrap();
    lower_hex(&Sha256::digest(bytes))
}

fn remove_sidecars(db: &Path) {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut sidecar = db.as_os_str().to_owned();
        sidecar.push(suffix);
        let _ = fs::remove_file(PathBuf::from(sidecar));
    }
}

fn sidecar(db: &Path, suffix: &str) -> PathBuf {
    let mut value = db.as_os_str().to_owned();
    value.push(suffix);
    PathBuf::from(value)
}

#[allow(clippy::too_many_arguments)]
fn insert_row(
    connection: &Connection,
    execution: &str,
    stream: &str,
    scope: &str,
    root: &str,
    high_water: i64,
    commit_seq: i64,
    committed_at: &str,
) {
    connection
        .execute(
            "INSERT INTO thread_terminal_stream_ledger
             (execution_generation_id, stream_generation_id, scope_key, root_id,
              committed_high_water_byte, commit_seq, committed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                execution,
                stream,
                scope,
                root,
                high_water,
                commit_seq,
                committed_at
            ],
        )
        .unwrap();
}

fn assert_error(fixture: &Fixture, code: ShadowErrorCode) -> ShadowError {
    let error = project_snapshot(fixture.path()).unwrap_err();
    assert_eq!(error.code(), code, "unexpected error: {error}");
    error
}

fn canonical(fixture: &Fixture) -> Vec<u8> {
    project_snapshot(fixture.path()).unwrap().canonical_bytes()
}

fn text(bytes: &[u8]) -> &str {
    std::str::from_utf8(bytes).unwrap()
}

#[test]
fn populated_ledger_projects_exactly_in_primary_key_order_with_rowid_latest() {
    let fixture = Fixture::new();
    let connection = fixture.open(84, true);
    // Insertion order is deliberately not primary-key order. The last row for
    // exec-a is gen-a even though gen-a sorts before gen-z.
    insert_row(
        &connection,
        "00000000-0000-4000-8000-00000000000a",
        "gen-z",
        "scope-a",
        "root-1",
        0,
        1,
        "2026-12-09T00:00:01.000Z",
    );
    insert_row(
        &connection,
        "00000000-0000-4000-8000-00000000000a",
        "gen-a",
        "scope-a",
        "root-1",
        9_007_199_254_740_991,
        7,
        "2026-12-09T00:00:03.000Z",
    );
    insert_row(
        &connection,
        "00000000-0000-4000-8000-00000000000b",
        "gen-b1",
        "scope-b",
        "root-2",
        4096,
        2,
        "2026-12-09T00:00:02.000Z",
    );
    drop(connection);
    fixture.seal(84);

    let projection = project_snapshot(fixture.path()).unwrap();
    assert_eq!(projection.schema_version, 84);
    let LedgerProjection::Present { rows, latest } = &projection.ledger else {
        panic!("expected a present ledger");
    };
    assert_eq!(rows.len(), 3);
    assert_eq!(latest.len(), 2);
    assert_eq!(
        text(&rows[0].execution_generation_id),
        "00000000-0000-4000-8000-00000000000a"
    );
    assert_eq!(text(&rows[0].stream_generation_id), "gen-a");
    assert_eq!(text(&rows[1].stream_generation_id), "gen-z");
    assert_eq!(text(&rows[2].stream_generation_id), "gen-b1");
    assert_eq!(text(&latest[0].stream_generation_id), "gen-a");
    assert_eq!(latest[0].committed_high_water_byte, 9_007_199_254_740_991);
    assert_eq!(text(&latest[1].stream_generation_id), "gen-b1");

    let expected = "\
hostdb-shadow/v1
shadowProjectionVersion\t1
schemaVersion\t84
ledger\tPRESENT
rows\t3
latest\t2
row\texecution_generation_id=TEXT:\"00000000-0000-4000-8000-00000000000a\"\tstream_generation_id=TEXT:\"gen-a\"\tscope_key=TEXT:\"scope-a\"\troot_id=TEXT:\"root-1\"\tcommitted_high_water_byte=INT:9007199254740991\tcommit_seq=INT:7\tcommitted_at=TEXT:\"2026-12-09T00:00:03.000Z\"
row\texecution_generation_id=TEXT:\"00000000-0000-4000-8000-00000000000a\"\tstream_generation_id=TEXT:\"gen-z\"\tscope_key=TEXT:\"scope-a\"\troot_id=TEXT:\"root-1\"\tcommitted_high_water_byte=INT:0\tcommit_seq=INT:1\tcommitted_at=TEXT:\"2026-12-09T00:00:01.000Z\"
row\texecution_generation_id=TEXT:\"00000000-0000-4000-8000-00000000000b\"\tstream_generation_id=TEXT:\"gen-b1\"\tscope_key=TEXT:\"scope-b\"\troot_id=TEXT:\"root-2\"\tcommitted_high_water_byte=INT:4096\tcommit_seq=INT:2\tcommitted_at=TEXT:\"2026-12-09T00:00:02.000Z\"
latest\texecution_generation_id=TEXT:\"00000000-0000-4000-8000-00000000000a\"\tstream_generation_id=TEXT:\"gen-a\"\tcommitted_high_water_byte=INT:9007199254740991
latest\texecution_generation_id=TEXT:\"00000000-0000-4000-8000-00000000000b\"\tstream_generation_id=TEXT:\"gen-b1\"\tcommitted_high_water_byte=INT:4096
";
    assert_eq!(canonical(&fixture), expected.as_bytes());
    assert_eq!(canonical(&fixture), canonical(&fixture));
    assert_eq!(
        fs::read_dir(fixture.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .len(),
        2
    );
}

#[test]
fn composite_primary_key_order_is_field_by_field_not_concatenated() {
    let fixture = Fixture::new();
    let connection = fixture.open(84, true);
    // Inserted in reverse canonical order. The concatenated key bytes are
    // both "abc", so a concatenating implementation would tie (or fall back
    // to insertion order) instead of producing this field-by-field order.
    insert_row(&connection, "ab", "c", "scope-b", "root", 20, 2, "now");
    insert_row(&connection, "a", "bc", "scope-a", "root", 10, 1, "now");
    drop(connection);
    fixture.seal(84);

    let expected = "\
hostdb-shadow/v1
shadowProjectionVersion\t1
schemaVersion\t84
ledger\tPRESENT
rows\t2
latest\t2
row\texecution_generation_id=TEXT:\"a\"\tstream_generation_id=TEXT:\"bc\"\tscope_key=TEXT:\"scope-a\"\troot_id=TEXT:\"root\"\tcommitted_high_water_byte=INT:10\tcommit_seq=INT:1\tcommitted_at=TEXT:\"now\"
row\texecution_generation_id=TEXT:\"ab\"\tstream_generation_id=TEXT:\"c\"\tscope_key=TEXT:\"scope-b\"\troot_id=TEXT:\"root\"\tcommitted_high_water_byte=INT:20\tcommit_seq=INT:2\tcommitted_at=TEXT:\"now\"
latest\texecution_generation_id=TEXT:\"a\"\tstream_generation_id=TEXT:\"bc\"\tcommitted_high_water_byte=INT:10
latest\texecution_generation_id=TEXT:\"ab\"\tstream_generation_id=TEXT:\"c\"\tcommitted_high_water_byte=INT:20
";
    assert_eq!(canonical(&fixture), expected.as_bytes());
}

#[test]
fn text_encoding_is_lossless_for_quotes_controls_and_lone_surrogates() {
    let fixture = Fixture::new();
    let connection = fixture.open(84, true);
    connection
        .execute(
            "INSERT INTO thread_terminal_stream_ledger
             (execution_generation_id, stream_generation_id, scope_key, root_id,
              committed_high_water_byte, commit_seq, committed_at)
             VALUES (CAST(?1 AS TEXT), CAST(?2 AS TEXT), CAST(?3 AS TEXT), CAST(?4 AS TEXT), 0, 1, ?5)",
            params![
                b"exec-\xed\xa0\x80".as_slice(),
                b"gen-\"quote\"\\".as_slice(),
                b"scope-\t\n\x00".as_slice(),
                b"root-\xff".as_slice(),
                "date-\u{65e5}\u{672c}\u{8a9e}-\u{1f600}",
            ],
        )
        .unwrap();
    drop(connection);
    fixture.seal(84);

    let output = canonical(&fixture);
    let output = std::str::from_utf8(&output).unwrap();
    assert!(output.contains("execution_generation_id=TEXT:\"exec-\\xED\\xA0\\x80\""));
    assert!(output.contains("stream_generation_id=TEXT:\"gen-\\\"quote\\\"\\\\\""));
    assert!(output.contains("scope_key=TEXT:\"scope-\\x09\\x0A\\x00\""));
    assert!(output.contains("root_id=TEXT:\"root-\\xFF\""));
    assert!(output.contains("committed_at=TEXT:\"date-日本語-😀\""));
}

#[test]
fn empty_ledger_and_wal_header_are_accepted() {
    for fixture in [Fixture::new(), Fixture::wal()] {
        let connection = fixture.open(84, true);
        drop(connection);
        fixture.seal(84);
        assert_eq!(
            canonical(&fixture),
            b"hostdb-shadow/v1\nshadowProjectionVersion\t1\nschemaVersion\t84\nledger\tPRESENT\nrows\t0\nlatest\t0\n"
        );
        for suffix in ["-wal", "-shm", "-journal"] {
            assert!(
                !sidecar(&fixture.db(), suffix).exists(),
                "a read created {suffix} for a checkpointed WAL-header snapshot"
            );
        }
    }
}

#[test]
fn pre_83_snapshot_is_explicitly_absent() {
    let fixture = Fixture::new();
    let connection = fixture.open(82, false);
    drop(connection);
    fixture.seal(82);
    assert_eq!(
        canonical(&fixture),
        b"hostdb-shadow/v1\nshadowProjectionVersion\t1\nschemaVersion\t82\nledger\tABSENT\nrows\t0\nlatest\t0\n"
    );
}

#[test]
fn pre_83_snapshot_with_a_ledger_table_is_refused() {
    let fixture = Fixture::new();
    let connection = fixture.open(82, true);
    drop(connection);
    fixture.seal(82);
    assert_error(&fixture, ShadowErrorCode::SchemaInvalid);
}

#[test]
fn manifest_schema_mismatch_is_refused() {
    let fixture = Fixture::new();
    let connection = fixture.open(82, false);
    drop(connection);
    fixture.seal(84);
    assert_error(&fixture, ShadowErrorCode::SchemaInvalid);
}

#[test]
fn future_schema_with_the_exact_v83_shape_is_accepted() {
    let fixture = Fixture::new();
    let connection = fixture.open(84, true);
    insert_row(&connection, "exec", "gen", "scope", "root", 10, 1, "now");
    drop(connection);
    fixture.seal(84);
    assert_eq!(
        canonical(&fixture),
        b"hostdb-shadow/v1\nshadowProjectionVersion\t1\nschemaVersion\t84\nledger\tPRESENT\nrows\t1\nlatest\t1\nrow\texecution_generation_id=TEXT:\"exec\"\tstream_generation_id=TEXT:\"gen\"\tscope_key=TEXT:\"scope\"\troot_id=TEXT:\"root\"\tcommitted_high_water_byte=INT:10\tcommit_seq=INT:1\tcommitted_at=TEXT:\"now\"\nlatest\texecution_generation_id=TEXT:\"exec\"\tstream_generation_id=TEXT:\"gen\"\tcommitted_high_water_byte=INT:10\n"
    );
}

#[test]
fn drifted_ledger_shapes_are_refused() {
    let drifted_ddl = [
        // Extra column added without a schema bump (`repairSafeSchemaDrift` shape).
        "
        CREATE TABLE thread_terminal_stream_ledger (
          execution_generation_id TEXT NOT NULL,
          stream_generation_id TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          root_id TEXT NOT NULL,
          committed_high_water_byte INTEGER NOT NULL CHECK(committed_high_water_byte >= 0),
          commit_seq INTEGER NOT NULL CHECK(commit_seq > 0),
          committed_at TEXT NOT NULL,
          extra TEXT,
          PRIMARY KEY (execution_generation_id, stream_generation_id)
        );
        CREATE INDEX idx_stream_ledger_scope ON thread_terminal_stream_ledger (scope_key);
        ",
        // Extra CHECK constraint.
        "
        CREATE TABLE thread_terminal_stream_ledger (
          execution_generation_id TEXT NOT NULL,
          stream_generation_id TEXT NOT NULL,
          scope_key TEXT NOT NULL CHECK(length(scope_key) > 0),
          root_id TEXT NOT NULL,
          committed_high_water_byte INTEGER NOT NULL CHECK(committed_high_water_byte >= 0),
          commit_seq INTEGER NOT NULL CHECK(commit_seq > 0),
          committed_at TEXT NOT NULL,
          PRIMARY KEY (execution_generation_id, stream_generation_id)
        );
        CREATE INDEX idx_stream_ledger_scope ON thread_terminal_stream_ledger (scope_key);
        ",
        // Missing scope index.
        "
        CREATE TABLE thread_terminal_stream_ledger (
          execution_generation_id TEXT NOT NULL,
          stream_generation_id TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          root_id TEXT NOT NULL,
          committed_high_water_byte INTEGER NOT NULL CHECK(committed_high_water_byte >= 0),
          commit_seq INTEGER NOT NULL CHECK(commit_seq > 0),
          committed_at TEXT NOT NULL,
          PRIMARY KEY (execution_generation_id, stream_generation_id)
        );
        ",
        // Extra index.
        "
        CREATE TABLE thread_terminal_stream_ledger (
          execution_generation_id TEXT NOT NULL,
          stream_generation_id TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          root_id TEXT NOT NULL,
          committed_high_water_byte INTEGER NOT NULL CHECK(committed_high_water_byte >= 0),
          commit_seq INTEGER NOT NULL CHECK(commit_seq > 0),
          committed_at TEXT NOT NULL,
          PRIMARY KEY (execution_generation_id, stream_generation_id)
        );
        CREATE INDEX idx_stream_ledger_scope ON thread_terminal_stream_ledger (scope_key);
        CREATE INDEX extra_scope_index ON thread_terminal_stream_ledger (root_id);
        ",
        // Trigger.
        "
        CREATE TABLE thread_terminal_stream_ledger (
          execution_generation_id TEXT NOT NULL,
          stream_generation_id TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          root_id TEXT NOT NULL,
          committed_high_water_byte INTEGER NOT NULL CHECK(committed_high_water_byte >= 0),
          commit_seq INTEGER NOT NULL CHECK(commit_seq > 0),
          committed_at TEXT NOT NULL,
          PRIMARY KEY (execution_generation_id, stream_generation_id)
        );
        CREATE INDEX idx_stream_ledger_scope ON thread_terminal_stream_ledger (scope_key);
        CREATE TRIGGER ledger_trigger AFTER INSERT ON thread_terminal_stream_ledger BEGIN SELECT 1; END;
        ",
    ];

    for ddl in drifted_ddl {
        let fixture = Fixture::new();
        let connection = Connection::open(fixture.db()).unwrap();
        connection.execute_batch(CREATE_APP_STATE).unwrap();
        connection
            .execute(
                "INSERT INTO app_state (key, value) VALUES ('schema_version', '83')",
                [],
            )
            .unwrap();
        connection.execute_batch(ddl).unwrap();
        drop(connection);
        fixture.seal(84);
        assert_error(&fixture, ShadowErrorCode::SchemaInvalid);
    }
}

#[test]
fn app_state_drift_is_refused() {
    let fixture = Fixture::new();
    let connection = Connection::open(fixture.db()).unwrap();
    connection
        .execute_batch(
            "CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, extra TEXT);
             INSERT INTO app_state (key, value) VALUES ('schema_version', '82');",
        )
        .unwrap();
    drop(connection);
    fixture.seal(82);
    assert_error(&fixture, ShadowErrorCode::SchemaInvalid);
}

#[test]
fn raw_header_violations_are_refused() {
    struct Patch {
        offset: usize,
        bytes: &'static [u8],
    }
    let cases: &[Patch] = &[
        Patch {
            offset: 0,
            bytes: b"NOT-SQLITE",
        },
        Patch {
            offset: 16,
            bytes: &[0, 0],
        },
        Patch {
            offset: 18,
            bytes: &[9, 9],
        },
        Patch {
            offset: 44,
            bytes: &[0, 0, 0, 3],
        },
        Patch {
            offset: 56,
            bytes: &[0, 0, 0, 2],
        },
        Patch {
            offset: 60,
            bytes: &[0, 0, 0, 1],
        },
        Patch {
            offset: 68,
            bytes: &[0, 0, 0, 9],
        },
        Patch {
            offset: 28,
            bytes: &[0, 0, 0, 0],
        },
    ];
    for case in cases {
        let fixture = Fixture::new();
        let connection = fixture.open(84, true);
        drop(connection);
        let path = fixture.db();
        let mut bytes = fs::read(&path).unwrap();
        bytes[case.offset..case.offset + case.bytes.len()].copy_from_slice(case.bytes);
        fs::write(&path, bytes).unwrap();
        fixture.seal(84);
        assert_error(&fixture, ShadowErrorCode::HeaderInvalid);
    }

    let fixture = Fixture::new();
    fs::write(fixture.db(), b"short").unwrap();
    fixture.seal(84);
    assert_error(&fixture, ShadowErrorCode::HeaderInvalid);
}

#[test]
fn sidecars_are_refused_before_and_not_created_after() {
    for suffix in ["-wal", "-shm", "-journal"] {
        let fixture = Fixture::new();
        let connection = fixture.open(84, true);
        drop(connection);
        fixture.seal(84);
        fs::write(sidecar(&fixture.db(), suffix), b"hot").unwrap();
        assert_error(&fixture, ShadowErrorCode::SidecarPresent);
    }

    let fixture = Fixture::new();
    let connection = fixture.open(84, true);
    drop(connection);
    fixture.seal(84);
    project_snapshot(fixture.path()).unwrap();
    for suffix in ["-wal", "-shm", "-journal"] {
        assert!(!sidecar(&fixture.db(), suffix).exists());
    }
}

#[test]
fn manifest_is_validated_exactly() {
    let good = br#"{
      "shadowFormatVersion": 1,
      "schemaVersion": 83,
      "databaseSha256": "0000000000000000000000000000000000000000000000000000000000000000",
      "sourceKind": "live",
      "createdAt": "2026-12-09T00:00:00.000Z",
      "ownerGeneration": null,
      "ownerPhase": "active"
    }"#;
    let parsed = Manifest::parse(good).unwrap();
    assert_eq!(parsed.source_kind, SourceKind::Live);
    assert_eq!(parsed.owner_generation, None);
    assert_eq!(parsed.owner_phase.as_deref(), Some("active"));

    let invalid_manifests: &[&[u8]] = &[
        br#"{"shadowFormatVersion":2,"schemaVersion":83,"databaseSha256":"0000000000000000000000000000000000000000000000000000000000000000","sourceKind":"live","createdAt":"x"}"#,
        br#"{"shadowFormatVersion":1,"schemaVersion":83,"databaseSha256":"0000000000000000000000000000000000000000000000000000000000000000","sourceKind":"other","createdAt":"x"}"#,
        br#"{"shadowFormatVersion":1,"schemaVersion":83,"databaseSha256":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","sourceKind":"live","createdAt":"x"}"#,
        br#"{"shadowFormatVersion":1,"schemaVersion":83,"databaseSha256":"abc","sourceKind":"live","createdAt":"x"}"#,
        br#"{"shadowFormatVersion":1,"schemaVersion":0,"databaseSha256":"0000000000000000000000000000000000000000000000000000000000000000","sourceKind":"live","createdAt":"x"}"#,
        br#"{"shadowFormatVersion":1,"schemaVersion":83,"databaseSha256":"0000000000000000000000000000000000000000000000000000000000000000","sourceKind":"live","createdAt":""}"#,
        br#"{"shadowFormatVersion":1,"schemaVersion":83,"databaseSha256":"0000000000000000000000000000000000000000000000000000000000000000","sourceKind":"live","createdAt":"x","unknown":true}"#,
        br#"{"shadowFormatVersion":1.0,"schemaVersion":83,"databaseSha256":"0000000000000000000000000000000000000000000000000000000000000000","sourceKind":"live","createdAt":"x"}"#,
    ];
    for bytes in invalid_manifests {
        let error = Manifest::parse(bytes).unwrap_err();
        assert_eq!(error.code(), ShadowErrorCode::ManifestInvalid);
    }
}

#[test]
fn hash_mismatch_is_refused() {
    let fixture = Fixture::new();
    let connection = fixture.open(84, true);
    drop(connection);
    fixture.seal(84);
    let path = fixture.db();
    let mut bytes = fs::read(&path).unwrap();
    bytes.push(0);
    fs::write(&path, bytes).unwrap();
    assert_error(&fixture, ShadowErrorCode::HashMismatch);
}

#[test]
fn value_constraints_are_refused() {
    let fixture = Fixture::new();
    let connection = fixture.open(84, true);
    connection
        .execute_batch("PRAGMA ignore_check_constraints = ON;")
        .unwrap();
    insert_row(
        &connection,
        "exec",
        "gen-negative",
        "scope",
        "root",
        -1,
        1,
        "now",
    );
    drop(connection);
    fixture.seal(84);
    assert_error(&fixture, ShadowErrorCode::ConstraintViolation);

    let fixture = Fixture::new();
    let connection = fixture.open(84, true);
    connection
        .execute_batch("PRAGMA ignore_check_constraints = ON;")
        .unwrap();
    insert_row(
        &connection,
        "exec",
        "gen-zero",
        "scope",
        "root",
        0,
        0,
        "now",
    );
    drop(connection);
    fixture.seal(84);
    assert_error(&fixture, ShadowErrorCode::ConstraintViolation);

    let fixture = Fixture::new();
    let connection = fixture.open(84, true);
    insert_row(
        &connection,
        "exec",
        "gen-overflow",
        "scope",
        "root",
        9_007_199_254_740_992,
        1,
        "now",
    );
    drop(connection);
    fixture.seal(84);
    assert_error(&fixture, ShadowErrorCode::ConstraintViolation);

    let fixture = Fixture::new();
    let connection = fixture.open(84, true);
    connection
        .execute(
            "INSERT INTO thread_terminal_stream_ledger VALUES ('exec', 'gen-real', 'scope', 'root', 1.5, 1, 'now')",
            [],
        )
        .unwrap();
    drop(connection);
    fixture.seal(84);
    assert_error(&fixture, ShadowErrorCode::ConstraintViolation);
}

#[test]
fn cli_emits_exact_bytes_and_refuses_with_a_typed_code() {
    let fixture = Fixture::new();
    let connection = fixture.open(84, true);
    insert_row(&connection, "exec", "gen", "scope", "root", 5, 1, "now");
    drop(connection);
    fixture.seal(84);
    let output = Command::new(env!("CARGO_BIN_EXE_poracode-hostdb-shadow"))
        .arg(fixture.path())
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    assert_eq!(
        output.stdout,
        b"hostdb-shadow/v1\nshadowProjectionVersion\t1\nschemaVersion\t84\nledger\tPRESENT\nrows\t1\nlatest\t1\nrow\texecution_generation_id=TEXT:\"exec\"\tstream_generation_id=TEXT:\"gen\"\tscope_key=TEXT:\"scope\"\troot_id=TEXT:\"root\"\tcommitted_high_water_byte=INT:5\tcommit_seq=INT:1\tcommitted_at=TEXT:\"now\"\nlatest\texecution_generation_id=TEXT:\"exec\"\tstream_generation_id=TEXT:\"gen\"\tcommitted_high_water_byte=INT:5\n"
    );

    let refusal = TempDir::new().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_poracode-hostdb-shadow"))
        .arg(refusal.path())
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(
        String::from_utf8_lossy(&output.stderr).starts_with("error[io]:"),
        "stderr was {:?}",
        String::from_utf8_lossy(&output.stderr)
    );
}
