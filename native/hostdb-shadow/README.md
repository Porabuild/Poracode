# poracode-hostdb-shadow

Read-only Rust projection of the Poracode host database's slice-1 write-back
truth: the full `thread_terminal_stream_ledger` row set plus the production
`readStreamHighWater(executionGenerationId)` value for every execution
generation.

This crate is a comparison harness, not a production reader. It never opens the
live host database, never migrates, never repairs, and never creates a file. It
accepts only an owner-exported snapshot directory and emits the canonical
projection defined below. The TypeScript oracle (a later slice) implements the
same specification byte-for-byte; the comparator byte-compares the two outputs.

The binding design is `.agents/docs/storage-plane-plan.md`. The canonical
format is a compatibility boundary: **any** change to the bytes described here
requires a new `shadowProjectionVersion`.

## Snapshot directory contract

The input directory contains exactly the two artifacts the exporter is
responsible for:

```text
<snapshot-dir>/
  manifest.json
  state.sqlite
```

- `state.sqlite` is a **DB-only** artifact produced by the owner process with
  SQLite's backup API while the host owner lease/fence is held. It is never a
  racing file copy and never part of a full-root operator backup.
- The exporter must checkpoint and remove `-wal`, `-shm`, and `-journal`
  sidecars before publishing the directory. A hot journal is never handed to
  the shadow.
- `manifest.json` records the snapshot metadata; it is parsed with exact v1
  shape validation.

The reader opens `state.sqlite` as
`SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_URI` on an `immutable=1` URI and sets
`PRAGMA query_only=ON`, `temp_store=MEMORY`, `cache_size=-4096`,
`mmap_size=0`. It re-checks sidecars and the database SHA-256 after the read;
a snapshot that changes is refused. Optional files are ignored, but the reader
itself never creates any.

**TypeScript reader note (measured):** `better-sqlite3` 13 does not expose
`SQLITE_OPEN_URI`/`immutable=1`, and a read-only open of a WAL-header database
(header write/read version `2`, produced by `database.backup()` from a WAL
source) creates `-wal`/`-shm` in the snapshot directory. A TypeScript oracle
must read a byte copy, or the exporter must publish a rollback-journal
(`header version 1`) copy. The comparator's before/after directory hash is the
backstop; do not treat a sidecar-creating oracle read as acceptable.

## Manifest v1 (`manifest.json`)

UTF-8 JSON, at most 64 KiB, no unknown fields. Exactly these keys:

| Key                   | Type           | Rule                                                                         |
| --------------------- | -------------- | ---------------------------------------------------------------------------- |
| `shadowFormatVersion` | integer        | exactly `1`                                                                  |
| `schemaVersion`       | integer        | positive; must equal `app_state.schema_version`                              |
| `databaseSha256`      | string         | exactly 64 **lowercase** hex characters                                      |
| `sourceKind`          | string         | `live`, `old-release`, or `crash`                                            |
| `createdAt`           | string         | non-empty, at most 256 bytes, no control characters                          |
| `ownerGeneration`     | string or null | optional; when a string: non-empty, at most 256 bytes, no control characters |
| `ownerPhase`          | string or null | same rule as `ownerGeneration`                                               |

`ownerGeneration` and `ownerPhase` may be omitted; they parse as `null`.
Unknown fields, other source kinds, uppercase hex, floats, and a format version
other than 1 are refused as `manifest-invalid`.

`databaseSha256` is the SHA-256 of the exact `state.sqlite` file bytes. The
reader hashes the file **before** opening it and again **after** the read.

## Accepted snapshots

The reader has no migration registry and never reads historical schemas.

- `schema_version` (from `app_state`, cross-checked with the manifest) in
  `1..=82`: the snapshot must contain no ledger table/index object. The
  projection is the explicit `ledger ABSENT` result.
- `schema_version >= 83`: the ledger table, primary-key autoindex, and
  `idx_stream_ledger_scope` index must match the exact schema-83 shape copied
  from `src/host/db/migrations.ts`. Future versions are accepted only while
  that exact shape survives; any drift is refused as `schema-invalid`.
- `schema_version == 0`, non-decimal or non-canonical stored text, a manifest
  mismatch, or a missing `schema_version` row is refused.

`app_state` must be structurally exactly `(key TEXT PRIMARY KEY, value TEXT
NOT NULL)`, with a TEXT `schema_version` value spelled as canonical decimal
digits (`0` or no leading zero, no sign).

The ledger shape check is exact, not version-based:

- `sqlite_master.sql` for the table, lowercased with all ASCII whitespace
  removed, must equal:

  ```text
  createtablethread_terminal_stream_ledger(execution_generation_idtextnotnull,stream_generation_idtextnotnull,scope_keytextnotnull,root_idtextnotnull,committed_high_water_byteintegernotnullcheck(committed_high_water_byte>=0),commit_seqintegernotnullcheck(commit_seq>0),committed_attextnotnull,primarykey(execution_generation_id,stream_generation_id))
  ```

- `sqlite_master.sql` for the scope index, normalized the same way, must equal:

  ```text
  createindexidx_stream_ledger_scopeonthread_terminal_stream_ledger(scope_key)
  ```

- `PRAGMA table_xinfo` yields exactly seven non-hidden columns, in order, with
  these declarations and no defaults: `execution_generation_id TEXT NOT NULL`
  (PK position 1), `stream_generation_id TEXT NOT NULL` (PK position 2),
  `scope_key TEXT NOT NULL`, `root_id TEXT NOT NULL`,
  `committed_high_water_byte INTEGER NOT NULL`, `commit_seq INTEGER NOT NULL`,
  `committed_at TEXT NOT NULL`.
- Exactly two indexes exist: the primary-key autoindex
  `sqlite_autoindex_thread_terminal_stream_ledger_1` (unique, origin `pk`,
  no stored SQL) and `idx_stream_ledger_scope` (non-unique, origin `c`,
  non-partial, columns exactly `scope_key`). No other ledger objects, no
  foreign keys, no triggers, no `WITHOUT ROWID`, no `STRICT`.

This catches the additive `repairSafeSchemaDrift` columns that can appear
without a schema-version bump.

## Raw header validation

Before SQLite opens the file, the first 100 bytes must satisfy:

- magic `SQLite format 3\0`;
- a valid page size (512..65536, power of two; `1` means 65536);
- read and write format versions equal and one of `1` or `2` (a cleanly
  checkpointed WAL-mode source keeps `2`; sidecars are still refused);
- SQLite schema format `4`;
- database text encoding `1` (UTF-8);
- `user_version == 0` and `application_id == 0` (Poracode never sets either);
- a positive header page count, with the file at least
  `page_count * page_size` bytes long.

`-wal`, `-shm`, or `-journal` presence is refused **before** the header read
and again after the projection. The reader never recovers a journal.

## Canonical projection, `shadowProjectionVersion = 1`

The output is a single UTF-8 byte stream:

- `LF` (`0x0A`) terminates every line, including the last; no `CR`, no BOM.
- Records are `TAB`-separated tokens. There is no trailing whitespace.
- Header lines are fixed and always present, in this order:

  ```text
  hostdb-shadow/v1
  shadowProjectionVersion<TAB>1
  schemaVersion<TAB><decimal schema version>
  ledger<TAB>PRESENT          (or)  ledger<TAB>ABSENT
  rows<TAB><decimal row count>
  latest<TAB><decimal latest count>
  ```

- When `ledger` is `ABSENT`, no record lines follow, and both counts are `0`.
- When `ledger` is `PRESENT`, exactly `rows` `row` records follow, sorted by
  the composite primary key `(execution_generation_id, stream_generation_id)`,
  then exactly `latest` `latest` records, sorted by `execution_generation_id`.
  The composite sort is **field by field, never a concatenation of the two
  fields**: compare `execution_generation_id` as raw stored text bytes in
  ascending unsigned-byte lexicographic order, and compare
  `stream_generation_id` the same way only when the first fields are
  byte-for-byte equal. The same raw-byte comparison is used for the `latest`
  sort. This is exactly SQLite's default `BINARY` collation for a UTF-8
  database. For example, `("a", "bc")` sorts before `("ab", "c")` because
  `"a"` is a strict prefix of `"ab"`; comparing the concatenation `"abc"`
  would not distinguish the rows. `row` and `latest` are distinct record
  kinds.

A full row record is one line:

```text
row<TAB>execution_generation_id=<value><TAB>stream_generation_id=<value><TAB>scope_key=<value><TAB>root_id=<value><TAB>committed_high_water_byte=<value><TAB>commit_seq=<value><TAB>committed_at=<value>
```

A latest record is one line:

```text
latest<TAB>execution_generation_id=<value><TAB>stream_generation_id=<value><TAB>committed_high_water_byte=<value>
```

`<value>` is one of:

- `TEXT:"..."` — lossless encoded text, defined below.
- `INT:<decimal>` — an exact signed 64-bit SQLite integer: optional `-`, no
  leading zeros (`0` for zero), no `+`.
- `BLOB:<hex>` — lowercase hexadecimal, two characters per byte; an empty
  blob is `BLOB:`. (Unused by slice 1; pinned for later projections.)
- `NULL` — SQL NULL. (Unused by slice 1: every projected column is NOT NULL,
  and a NULL in one is refused as `constraint-violation`.)

Every field name is the exact SQL column name. Field order is fixed and is
never inferred from a map. There is no rowid, page, file-size, WAL, path, or
environment data, and no clock-derived value beyond the stored
`committed_at` text, which is projected byte-for-byte.

### Text encoding (`TEXT`)

The payload, including the surrounding quotes, is a reversible encoding of the
raw stored TEXT bytes. The database text encoding is validated as UTF-8, but
TEXT bytes are not assumed to be valid UTF-8: SQLite can hold CESU-8-style
encodings of unpaired surrogates. The encoder works byte-by-byte:

1. Start with `"` and end with `"`.
2. ASCII `"` (`0x22`) becomes `\"` (backslash + quote).
3. ASCII `\` (`0x5C`) becomes `\\` (two backslashes).
4. Any other ASCII byte in `0x00..=0x1F` or `0x7F` becomes `\xNN` with
   **uppercase** hex (`\x00`, `\x0A`, `\x7F`).
5. Any other ASCII byte (`0x20..=0x7E`, except the two above) is literal.
6. At a non-ASCII byte, if a strictly valid UTF-8 scalar sequence begins there
   (rejecting overlongs, unpaired-surrogate encodings `ED A0..BF 80..BF`, and
   values above U+10FFFF), emit those original bytes unchanged and advance by
   the sequence length.
7. Otherwise emit `\xNN` (uppercase) for that **single** byte and advance by
   one. A UTF-8-encoded lone high surrogate `ED A0 80` therefore becomes
   `\xED\xA0\x80`; every byte of an invalid sequence is escaped separately.

Decoding is the exact inverse: `\\` → `0x5C`, `\"` → `0x22`, `\xNN` →
that byte, any other byte → itself. Because backslash is escaped, a literal
source sequence `\x41` is emitted as `\\x41` and cannot be confused with the
escape. Raw UTF-8 multi-byte sequences are preserved byte-for-byte; a serde or
`from_utf16_lossy` round-trip is never used.

### Latest-row selection

This is the slice-1 `readStreamHighWater(executionGenerationId)` projection.
Production reads every row for the execution with `ORDER BY rowid` and takes
the last element (`src/host/db/terminalStreamLedgerStore.ts:108-116`). The
shadow does the same: `SELECT ... ORDER BY rowid`, then keeps the last row seen
per execution generation. Rows are emitted sorted by primary key, so the
`latest` section is what proves the rowid choice. An execution generation with
no ledger row has no `latest` line; absence means "no continuity claimed".

### Value constraints

The reader refuses `constraint-violation` when a projected value is not the
declared SQLite storage class, is NULL, duplicates a primary key, or is outside:

- `committed_high_water_byte`: `0 ..= 9007199254740991` (JS safe integer);
- `commit_seq`: `1 ..= 9007199254740991`.

The SQL CHECK constraints normally enforce this; the read-side checks also
catch a snapshot produced with check constraints disabled or a database whose
stored values exceed JavaScript's exact-integer range.

## Example

An empty schema-83 ledger emits exactly:

```text
hostdb-shadow/v1
shadowProjectionVersion	1
schemaVersion	83
ledger	PRESENT
rows	0
latest	0
```

(with LF bytes after the final `0`). A pre-83 snapshot emits:

```text
hostdb-shadow/v1
shadowProjectionVersion	1
schemaVersion	82
ledger	ABSENT
rows	0
latest	0
```

A single-row populated projection (illustrative; text values use the escaping
above) is:

```text
hostdb-shadow/v1
shadowProjectionVersion	1
schemaVersion	83
ledger	PRESENT
rows	1
latest	1
row	execution_generation_id=TEXT:"exec-1"	stream_generation_id=TEXT:"gen-a"	scope_key=TEXT:"scope-\xED\xA0\x80"	root_id=TEXT:"root-1"	committed_high_water_byte=INT:42	commit_seq=INT:3	committed_at=TEXT:"2026-12-09T00:00:00.000Z"
latest	execution_generation_id=TEXT:"exec-1"	stream_generation_id=TEXT:"gen-a"	committed_high_water_byte=INT:42
```

## CLI

```text
poracode-hostdb-shadow <snapshot-dir>
poracode-hostdb-shadow --help
poracode-hostdb-shadow --version
```

Success writes the canonical bytes to stdout and exits 0. Refusals write
`error[<code>]: <detail>` to stderr and exit 1. Usage errors exit 2. The CLI
does not create files and does not accept flags that would change the output
format.

Stable refusal codes: `io`, `manifest-invalid`, `hash-mismatch`,
`sidecar-present`, `header-invalid`, `schema-invalid`, `constraint-violation`,
`snapshot-mutated`, `sqlite`.

## Library API

```rust,no_run
use std::path::Path;
use poracode_hostdb_shadow::project_snapshot;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let projection = project_snapshot(Path::new("/path/to/snapshot"))?;
    let canonical: Vec<u8> = projection.canonical_bytes();
    println!("{} canonical bytes", canonical.len());
    Ok(())
}
```

`Projection` exposes `schema_version` and `LedgerProjection::{Absent, Present}`
with raw-byte text fields and typed integers. `Manifest::read`,
`Manifest::parse`, `Manifest::verify_database_sha256`, and the `format`
encoders are public for comparator and oracle embedding. The crate never
creates or writes a file.

## Writer probe (`poracode-hostdb-writer-probe`)

The same crate builds a dev-only phase-5 rehearsal binary:

```text
poracode-hostdb-writer-probe --database <copy> --fence <copy-fence> \
  --schema-version 83 --registry-digest <64 hex>
poracode-hostdb-writer-probe --print-registry
poracode-hostdb-writer-probe --version
```

It acquires the copy-local data fence, validates the SQLite header before
opening SQLite, opens the copy with `immutable=1` read-only, checks
`app_state.schema_version`, the canonical registry text/digest (format 1),
required tables/columns and `quick_check`, and writes no database statement.
Success is JSON `{"status":"ok",...}` on stdout; refusals are typed JSON with
`status:"refused"` and a stable `code` (see `.agents/docs/versioning.md`).
`--print-registry` emits the exact canonical text and digest the TypeScript
registry must match. The probe refuses a database whose directory contains
`host-root.json` (`copy-required`), so an accidental live-root path fails
closed. The probe is never packaged and must only receive copies.

## Build and test

Windows host (the workspace root is `native/`):

```sh
cargo test -p poracode-hostdb-shadow
cargo clippy -p poracode-hostdb-shadow --all-targets -- -D warnings
cargo fmt -p poracode-hostdb-shadow --check
```

Integration tests create synthetic snapshots with `rusqlite` and cover the
populated, empty, pre-83, drifted-schema, corrupted-header, sidecar, manifest,
constraint, mutation, CLI, and exact-canonical-bytes cases. A separate
cross-language fixture in `tmp/oracle-fixture-gen.mjs` builds a snapshot with
the project's `better-sqlite3` using the real v83 DDL and UTF-16LE
lone-surrogate scrollback data; `tmp/oracle-fixture-check.mjs` independently
decodes and compares the Rust output.
