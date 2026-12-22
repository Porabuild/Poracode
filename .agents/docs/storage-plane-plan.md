# Storage shadowing plane plan

> Historical record. The shadow harness was deleted when Rust took over storage
> (see [versioning](versioning.md)), so the paths below may no longer exist.

Binding design for phase 4 of the Rust migration (`rust-migration.md` phase
4: "Compare Rust projections against owner-supplied consistent snapshots,
including old databases and crash/restart fixtures. TS remains the sole
production reader authority, writer, and migration registry; shadow
mismatches block promotion and cannot alter user state.").

The full evidence base is `tmp/storage-shadow-inventory.md` (ownership
mechanics, unsoundness flags, crate precedent). This document binds only
the decisions.

## What the phase produces

A **comparison harness**, not a production component. Four pieces:

1. **Owner-side exporter** (TypeScript, inside the host process, lease and
   fence held): `database.backup()` of `state.sqlite` into a private
   DB-only shadow directory — never the full-root `createHostDataBackup`
   output, never `secret-key.*`, never settings/attachments. Sidecar
   checkpoint/removal follows `hostImportDatabase.ts` precedent. A
   manifest carries: format version, `app_state.schema_version`,
   databaseSha256, source kind (`live`/`old-release`/`crash`), createdAt,
   owner generation/phase.
2. **TS oracle**: reads the same snapshot, validates supported version and
   exact required schema, emits the canonical projection.
3. **Rust shadow** (`native/hostdb-shadow/`, new small crate; rusqlite
   bundled, following the execd `store.rs` precedent): opens the snapshot
   `SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only`, validates header magic /
   schema / version exactly, refuses unknown, emits the same canonical
   bytes. Never migrates, never repairs, never creates files, never opens
   the live database for any purpose.
4. **Comparator**: byte-compares canonical projections and projection
   hashes; hashes the snapshot directory before/after and fails if any
   `-wal`/`-shm`/`-journal` appeared — a read that mutates is itself a
   failure. Mismatches are promotion-blocking reports, never repairs.

## Slice 1 scope (binding)

The terminal write-back projection: the full
`thread_terminal_stream_ledger` row set plus
`readStreamHighWater(executionGenerationId)`. Chosen because it is the
durable truth re-adoption depends on, is scalar-only with one composite
PK, and degrades honestly on pre-schema-83 snapshots (`ledgerAbsent`).

**Do not include** in slice 1: `execution-custody.sqlite` (second slice),
`conversation_search_fts` (derived/nondeterministic — excluded from early
slices entirely), any cross-database join (snapshots are not atomic
together; if ever needed, a coordinated quiesce barrier is a separate
design).

## Lead decisions on the inventory's open questions

1. **"Old database" coverage means post-TS-migration snapshots.** TS
   migrates a copy from a released/synthetic fixture, then both sides read
   the migrated snapshot. Rust does NOT carry historical schema read
   adapters — historical knowledge is the migration registry, whose
   transfer is the phase-5 question, not shadowing. Pre-schema-83 inputs
   assert `ledgerAbsent` on both sides.
2. **Ordering contract: mirror, do not migrate — for now.** Both readers
   implement the identical `ORDER BY rowid` query against the same
   snapshot, so slice-1 comparison is exact. The rowid-ordering ambiguity
   in the production contract is a pre-existing semantic weakness, not
   one shadowing creates; formalizing it (durable sequence column, schema
   bump, pre-upgrade test) is deferred to the coverage-expansion slices
   and recorded here as known debt so it cannot be forgotten.
3. **Shadow artifact is DB-only**, confirmed.
4. **Canonical projection format**: sorted by primary key; explicit column
   names/types; integers as decimal strings; text as raw UTF-8 bytes with
   lossless lone-surrogate handling (scrollback chunks are UTF-16LE with
   intentional lone surrogates — a serde round-trip or `from_utf16_lossy`
   is a guaranteed false mismatch); BLOBs as raw bytes; no host-clock
   reinterpretation. The format is versioned (`shadowProjectionVersion`
   starting at 1) because it is a compatibility boundary per the
   versioning rules — register it in `versioning.md`.
5. **Mismatch taxonomy** is exactly the inventory's list: snapshot
   metadata, row-set keys, values, constraints, projection equality,
   process-level refusal asymmetry, snapshot mutation. File size, page
   layout, WAL bytes, row order are explicitly NOT mismatches.

## Crash and restart fixtures (binding)

Add one new fixture in the existing pattern (marker + SIGKILL + fsynced
evidence): append scrollback with a `StreamCommitRef`, SIGKILL before
clean close/checkpoint, snapshot the WAL-bearing database. Both readers
must return the committed ledger row and must not return the uncommitted
transaction. This is the first crash fixture dedicated to `state.sqlite`
generic writes — the gap the inventory identified.

## Unsoundness rules the harness must obey (binding, from the inventory)

- The exporter runs inside the owner process; no racing file copies.
- Snapshots of the live DB only through the backup API; hot-journal
  states are refused exactly as `serverBackup` refuses them.
- Boot-scoped/clock-scoped rows are compared same-snapshot only; never
  replay write sequences across runs.
- The Rust shadow never calls the production opener (`initDatabase`
  migrates, deletes, rewrites — opening is mutating in practice).
- Exact-schema validation, because `repairSafeSchemaDrift` can add
  columns without a version bump and schema 42 diverged historically.

## Expansion order after slice 1 (not binding yet — re-evaluate with evidence)

1. `execution-custody.sqlite` claims/journal projection (13 tables but a
   precise existing exact-schema validator to mirror).
2. Core thread/project/runtime-item projections with JSON-as-raw-bytes.
3. The ordering-contract formalization for the ledger.
4. Only then consider what "shadow coverage sufficient for phase 5" means.

## Explicit non-goals

- No production runtime use of the Rust reader.
- No cross-database atomic snapshots.
- No FTS or derived-index comparison in early slices.
- No repair, migration, or write capability in the Rust shadow — ever;
  that is the phase-5 authority handoff, gated separately.

## Closure status (slice 1 landed)

Slice 1 is committed: the Rust reader crate (`8bcae4902`) and the
TypeScript oracle/exporter/comparator harness (`74d308fce`) emit
byte-identical canonical bytes across the fixture corpus, including the
crash-fixture proof that an uncheckpointed WAL yields committed-only rows.
The plane is closed as evidence-producing infrastructure with the
documented caveats: no production caller drives the exporter in slice 1
(the comparison runs on demand against owner-side snapshots), and expansion
beyond the terminal stream ledger is deferred — the ledger was selected as the
continuity-critical read path and the comparator now exists for any future
slice. Native `aarch64-unknown-linux-musl` compilation and three-way
byte-exactness (aarch64-musl / x64-darwin / TS oracle) were subsequently
verified on native ARM64 Linux hardware in SwiftVM. The reviewer pass on
the Rust crate landed one spec clarification (field-by-field composite
ordering); the TypeScript harness was self-reviewed against the spec for
shared-misreading risk after both free-tier review models proved
non-functional on the diff (escaping strictness verified line-by-line in
both languages).
