# Control-plane writer inventory (evidence for the endgame plan)

> Historical record. Paths named below may no longer exist.

> Preserved sections 6-11 of the phase-5 inventory agent report; sections 1-5
> (writer surface map, ownership mechanics) were truncated by the agent harness.
> Decision-relevant content is complete. Original runbook: tmp/r4-continuity.md.

[…20229 earlier chars omitted — pass full_output=true for the complete output]
| No Rust writer version policy; no registry digest; no mixed-binary tests; no Rust migration engine; no downgrade/forward-only matrix for Rust. | FAIL |
| **Fence** | Lease, data fence, owner controller, execution custody, prepared admission, process shutdown all tested (`hostOwnerLease.test.ts`, `hostDataFence.test.ts`, `BackendHostCore.custody.test.ts`, `backendChildDataFence.process.test.ts`, `headlessDataFenceAdmission.process.test.ts`). | No cross-language handoff fence; no transition journal; no live quiesce; no proof of retirement for a second writer; desktop/headless custody asymmetry unresolved. | FAIL (TS building blocks PARTIAL) |
| **Migration** | 80 TS migrations, latest 83; append-only test pins every version+name (`migrations.test.ts:12-97`); 20 forward-only; 17 explicit rollback-compatible; 43 default; real released schema-42 fixture (`published182Upgrade.test.ts:26-40`). | No Rust migration engine; no base-DDL parity (schema 1 lives in `connection.ts:134-326`, not in `DATABASE_MIGRATIONS`); no registry digest; no full 80-migration fixture corpus; no SQLite-version parity. | FAIL |
| **Recovery** | TS crash recovery: WAL, drift repair, interrupted import recovery, orphan settle, durable-gap evidence; crash fixtures for durable gaps and ledger committed/uncommitted (`runtimeDurableGap.crash.test.ts`, `shadowCrashParity.test.ts`). | No crash-at-each-handoff-step tests; no journal recovery; no orphan Rust-writer recovery; no exactly-one-owner proof. | FAIL |
| **Rollback** | `createHostDataBackup` online consistent backup with receipt/hashes (`serverBackup.ts:119-294`); pre-forward-only backup before upgrade (`serverUpgrade.ts:478-492`); offline import `quick_check` (`hostImportDatabase.ts:126-148`); never auto-restore over newer writes (`serverUpgrade.ts:602-627`). | No `quick_check` on normal open or backup; no automatic restore; no post-handoff integrity check; no detection of a committed semantic Rust miswrite; no pre-handoff backup wired for desktop. | PARTIAL/FAIL |
| **Target** | Linux/Windows existing helpers have CI, staging, fallback; `hostdb-shadow` is only a dev CLI built by `cargo` on demand (`rustShadow.ts:39-85`); no `--hello`, no staging, no packaging, no CI. | All desktop/standalone targets, arm64/macOS/Linux musl, packaging/signing, version negotiation, fallback/refusal, process retirement. | FAIL |

**Additional missing gate not named:** write-output parity (dual-write/replay on cloned snapshots) and performance parity. Nothing exists.

## 6. Mixed-version hazard

### 6.1 Versioned boundaries the writer owns

| Boundary                                           | Evidence                                                                         | Mixed-version consequence                                                                           |
| -------------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `app_state.schema_version` (TEXT)                  | `migrations.ts:1590-1597`; `connection.ts:48-52`                                 | Sole stored schema version; future values must be refused before writes                             |
| SQLite header `user_version=0`, `application_id=0` | Shadow validator `snapshotValidation.ts:119-123`; no production writer sets them | A Rust writer must not start using `user_version`; it is part of the existing artifact contract     |
| Migration registry order/names/versions            | `migrations.ts:259-1501`; pinned by `migrations.test.ts:12-94`                   | Rust must mirror exactly; names are not stored in the DB, so drift is undetectable without a digest |
| Rollback class metadata                            | `migrations.ts:39-58, 1521-1564`; `serverUpgradeMigrationPolicy.ts`              | Forward-only migrations make older TS refuse; backup/rollback policy depends on it                  |
| Base schema (schema 1)                             | `connection.ts:134-326`                                                          | Not in `DATABASE_MIGRATIONS`; Rust must reproduce it before applying migration 2                    |
| `repairSafeSchemaDrift`                            | `migrations.ts:1624-1687`                                                        | Additive columns can appear at the same version; Rust must tolerate/repair identically              |
| `conversation_search_meta.generation`              | `conversationSearchSchema.ts:5-6, 98-125`                                        | Independent derived-index version; a Rust writer must rebuild it or search reads refuse             |
| History revision triggers                          | `historyCacheRevision.ts:6-49`                                                   | 30 triggers must fire identically or clients see stale/missing revisions                            |
| Payload origin format version                      | `runtimePayloadOrigins.ts`; `runtimePayloadOriginsSchema.ts`                     | Provider-format rows carry their own version; writer must preserve unknown/future origins           |
| Workspace grant revision/state machine             | `threadWorkspaceGrants.ts`; schema 55/56                                         | Guard triggers and CAS semantics must be reproduced                                                 |
| Owner lease/fence records                          | `hostOwnerLease.ts:9`; `hostDataFence.ts:6`                                      | Adjacent compatibility boundaries for the handoff itself                                            |

### 6.2 Scenario matrix

| Scenario                                             | Required behavior                                                                                                                                                                                           | Evidence today                                                                                                                                                         |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Rust N meets DB last written by TS N-1**           | Apply every pending migration in order with exact TS data rewrites and per-migration transaction; update `schema_version`; then drift repair/required asserts/search generation. Refusing strands upgrades. | No Rust engine. TS path is `migrations.ts:1611-1622`; no parity fixture for all 80.                                                                                    |
| **Rust N meets future TS N+1**                       | Refuse before any read-write open or write; preserve `schema_version`; do not run drift repair, DDL, or checkpoint. Read header/`app_state` read-only first.                                                | TS rule exists (`migrations.ts:1600-1609`); Rust only has a shadow reader that deliberately accepts a future schema with exact v83 shape (crate test). No writer rule. |
| **Rust N and TS N, same schema, different registry** | Undetectable today. Must compare a canonical registry digest (version/name/rollback + base DDL hash) before serving.                                                                                        | No digest, no checksum, names not stored.                                                                                                                              |
| **TS N-1 opens Rust N DB**                           | If Rust ran a forward-only migration, old TS refuses (schema > its latest). If only rollback-compatible, old TS may open; new row shapes still need read tests.                                             | `assertSupportedDatabaseSchemaVersion` exists; no Rust-written data tests.                                                                                             |
| **TS N+1 opens Rust N DB**                           | TS runs N→N+1 migrations; must produce the same result Rust would.                                                                                                                                          | No cross-language migration parity.                                                                                                                                    |
| **Crash mid-migration**                              | Resume at the first unapplied version; each migration is independently committed.                                                                                                                           | TS behavior exists; no Rust test.                                                                                                                                      |
| **Additive drift at same version**                   | Repair or refuse exactly like `repairSafeSchemaDrift`; never silently reinterpret.                                                                                                                          | TS behavior exists; no Rust equivalent.                                                                                                                                |
| **Search generation mismatch**                       | Rebuild the disposable projection or refuse search; never serve a stale generation.                                                                                                                         | TS behavior exists; Rust writer would need it.                                                                                                                         |
| **New migration without rollback classification**    | Refuse registry validation from version 48 onward.                                                                                                                                                          | TS enforces (`migrations.ts:1521-1542`); no Rust registry.                                                                                                             |

## 7. The minimal honest first step

### 7.1 Candidate assessment

| Candidate                                                                   | Blast radius                                                                                                                                                                       | Verdict                                                                                                                          |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **A. Rust write worker transport (TS still owns SQL/connection)**           | Runtime event pipeline only, but duplicates transaction/type/trigger/error semantics and leaves the main connection writing everything else. Two writers remain.                   | **Reject as phase 5.** Does not advance the complete-writer fence; high divergence risk; low value.                              |
| **B. Single narrow store (ledger, usage, app_state)**                       | Small per-table, but ledger/scrollback and usage/runtime-items are transaction-coupled; any other table creates a second writer and splits authority.                              | **Reject.** Structurally unsafe and forbidden by “individual writers around that fence.”                                         |
| **C. Nothing at all yet**                                                   | Zero risk, zero progress.                                                                                                                                                          | Honest fallback, but leaves no design evidence.                                                                                  |
| **D. Fenced no-write handoff rehearsal + protocol**                         | No user-state writes. Exercises quiesce, journal, fence, registry validation, mixed-version refusal, crash recovery, target loading on disposable copies and old-release fixtures. | **Recommended first step.**                                                                                                      |
| **E. Full writer + registry handoff**                                       | Entire profile, all tables/triggers, all clients, all targets.                                                                                                                     | **Not feasible now.** Requires a data-access rewrite, Rust migration engine, and all gates.                                      |
| **F. Rust SQLite engine shim under TS SQL/registry (in-process, sync FFI)** | Global SQL execution, but one connection/one authority; preserves transactions; can run the existing suite against both engines. Still not the phase-5 registry handoff.           | **Best partial if a real write deliverable is mandatory.** Requires better-sqlite3 API parity, packaging, and dual-engine tests. |

### 7.2 Recommended “attempt”

**Attempt = D, not E.** Ship:

1. A phase-5 design doc with the transition journal format, registry digest, mixed-version matrix, and exact quiesce sequence.
2. A reusable `quiesceWrites()` in TS that closes admission, stops all background services, retires canonical/supervisor producers, drains the runtime queue and control-op queue, flushes scrollback/usage, closes async writers and readers, checkpoints WAL, closes SQLite, and asserts empty queues/sidecars.
3. A durable `writer-handoff.json` v1 journal (model: `hostOperationJournal.ts`), with crash recovery tests for every phase.
4. A Rust `hostdb-writer-probe` (or an extended `hostdb-shadow`) that acquires the data fence, opens read-only/header-first, validates schema + registry digest + required objects + `quick_check`, writes nothing, closes, and returns a typed result. Run it on a copy of a real profile, the released schema-42 fixture, pre-83, drifted, and future schema fixtures.
5. Crash tests: kill at each transition step; prove exactly one owner or refusal; prove no second writer can open.
6. Explicit non-goals: no store SQL in Rust, no migration engine, no production profile write, no read promotion.

If the lead requires actual write execution, add **F** as a separate, explicitly labeled engine-transport spike: a better-sqlite3-compatible Rust binding behind a capability flag, with the existing 2,471-test suite run against both engines and a disposable-profile write canary. Do not call it a writer-authority handoff; the registry remains TS.

### 7.3 What “attempt” should not mean

- It should not transfer a single store or the write worker and call it phase 5.
- It should not run on a real user profile until the transition journal, backup, and exactly-one-owner recovery are proven.
- It should not apply a forward-only migration during a rehearsal on a profile that must remain usable by TS.

## 8. Rollback story if a Rust writer miswrites

**Detection today**

- SQLite constraints/FKs/CHECKs and guard triggers may refuse malformed writes: workspace-grant guards (`threadWorkspaceGrantsSchema55.ts`), search/history triggers, FK cascades.
- Write errors are classified and retried/contaminated by the runtime persistence controller (`runtimePersistenceClassification.ts`; `runtimePersistenceController.ts`), but this is not corruption detection.
- `quick_check` runs on offline import (`hostImportDatabase.ts:126-148`) and execution custody open (`executionCustody/schema.ts:522-537`). It does **not** run on normal `initDatabase`, on `createHostDataBackup`, or periodically.
- `integrity_check` appears only in a test (`published182Upgrade.test.ts:91`).
- The shadow comparator can detect read divergence, but it is an offline harness with no production caller; it cannot detect a committed semantic miswrite unless a snapshot is exported and compared.
- No row checksums, no write audit log, no production dual-write.

**Recovery today**

- Uncommitted transactions roll back through SQLite/WAL; `wal_checkpoint(TRUNCATE)` folds committed WAL on clean close (`connection.ts:479-489`).
- `createHostDataBackup` produces a consistent online backup with a receipt and hashes; restore is an operator action through staged import/activation, not automatic.
- `serverUpgrade` may roll back **code** only when pending migrations were rollback-compatible and schema is readable; after a forward-only migration or unknown schema it enters `recovery-required` and never auto-restores over newer writes (`serverUpgrade.ts:602-627`).
- If a Rust writer commits a semantically wrong value, detection is likely delayed until a read, a client bug report, or an offline shadow comparison. Recovery is a manual backup restore (losing later writes) or a targeted repair that does not exist today.

**Minimum additions before any real handoff:** pre-handoff consistent backup with `quick_check`; post-handoff `integrity_check` and projection comparison; a canary write/read; a durable write-audit or generation marker; a documented restore procedure that refuses when newer accepted writes exist.

## 9. Honest recommendation

Phase 5 is not a “switch the writer” task. It is a rewrite of the entire data-access layer (58 files touch `getSqlite()`), a complete Rust migration engine, a new cross-language custody protocol, and a full target/packaging program. The current evidence supports **none** of those at phase-5 strength.

The safest honest first step is a **fenced, no-write handoff rehearsal** that produces the protocol and refusal matrix the real handoff will need. That attempt is valuable even if it never writes: it de-risks the fence, recovery, mixed-version, and target gates without putting user state at risk.

If leadership needs a binary that actually writes through Rust, the only defensible option is the **engine-shim (F)** on a disposable profile, explicitly scoped as “SQL execution transport, TS registry/authority retained.” It is still not phase 5, and it should not be merged as one.

## 10. Open questions / decisions for the lead

1. **Scope of “complete writer”:** `state.sqlite` only, or also `execution-custody.sqlite`, the runtime spill DB, and lease/fence DBs? Storage plan defers execution custody to slice 2; phase 5 wording (“each host data root”) could include it.
2. **Architecture:** in-process Rust library, child process holding the fence, or a new owner process? The lease cannot transfer; this choice determines the entire fence/recovery design.
3. **Attempt definition:** is a no-write rehearsal acceptable, or is a real write transfer required? If real, which profile/data and is a permanent forward migration acceptable?
4. **Registry ownership:** does Rust own migration semantics, or may TS continue to supply migration SQL while Rust owns execution? The plan says transfer the registry; confirm.
5. **Registry digest contract:** who defines the canonical digest (shared crate vs TS), and where is it stored/checked?
6. **Backup/restore policy:** mandatory pre-handoff backup location, operator authorization, and behavior when newer writes exist.
7. **Desktop/headless custody parity:** should the handoff be backend-child-internal (Rust library) or a new child process? Desktop and standalone currently compose custody differently.

No ownership conflict was found for producing this report; the blocker is gate evidence, not access.

## 11. Key evidence index

- Phase definition: `.agents/docs/rust-migration.md:167-195, 256-289`
- Slice-1 scope/non-goals: `.agents/docs/storage-plane-plan.md:13-50, 90-116`
- Writer topology: `connection.ts:43-118, 328-399, 474-494`; `asyncWrites.ts:46-167, 273-301`; `asyncReads.ts:15-53, 303-310` (note: `databaseWriteWorker.ts` was subsequently removed)
- Boot mutations: `BackendHostCore.ts:247-322`
- Ownership: `hostOwnerLease.ts:94-218`; `hostDataFence.ts:27-131`; `HostOwnerController.ts:36-159`; `preparedDatabaseWriteAdmission.ts:25-74`
- Quiesce/drain: `runtimePersistenceController.ts:80-95, 1014-1090, 1133-1152`; `runtimePersistenceRuntime.ts:146-160`; `BackendHostCore.ts:1286-1353`
- Registry: `migrations.ts:259-1501, 1505, 1521-1622, 1658-1687, 1930-1947`; `migrations.test.ts:12-97`
- Shadow harness: `src/host/db/shadow/{canonicalFormat,comparator,exporter,oracle,manifest,rustShadow,snapshotValidation}.ts`; `shadowParity.test.ts`; `shadowCrashParity.test.ts`; `native/hostdb-shadow/tests/snapshot.rs`
- Backup/rollback: `serverBackup.ts:119-294`; `hostImportDatabase.ts:126-148`; `serverUpgrade.ts:99-114, 437-493, 602-627`; `serverUpgradeMigrationPolicy.ts:87-110`
- Versioning: `.agents/docs/versioning.md:152, 433-439`
- Native helper policy: `.agents/docs/native-helpers.md:43-49, 66-104`
