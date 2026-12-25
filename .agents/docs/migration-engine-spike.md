# Migration Engine Replication Specification (Slice 5a)

> Historical record. Paths named below may no longer exist.

Measured classification of the `state.sqlite` schema lineage to bound the Rust migration-engine port required before any Phase 5 writer transfer.

## Base schema (schema 1)

- Extracted from `src/host/db/connection.ts` into `src/host/db/baseSchema.ts` (`BASE_SCHEMA_DDL`).
- Both `connection.ts` and `migrations.test.ts` now consume `BASE_SCHEMA_DDL` directly instead of scraping `connection.ts` source text.
- `BASE_SCHEMA_DDL_SHA256` remains `978587803f0d615678ed5448c72585e7f74fa9d13e9f49f76e8ec1100fee0ffe` and `computeDatabaseRegistryDigest()` remains `88754d9ede1aa6ae08b8deb7b4656782e7103cc2f209b521e3a022b063c26c8d` — zero compatibility drift with `poracode-hostdb-writer-probe`.

## Classification of `DATABASE_MIGRATIONS` (80 migrations, versions 2..83)

| Category                                                      |  Count | Share | Porting complexity                                                  |
| ------------------------------------------------------------- | -----: | ----: | ------------------------------------------------------------------- |
| Pure SQL DDL / DML (including `addColumnIfMissing`)           | **70** | 87.5% | Mechanical: direct SQL execution in `rusqlite` inside a transaction |
| TypeScript data transforms / JSON rewrites / external helpers | **10** | 12.5% | Must match TS semantics byte-for-byte on fixture corpus             |
| `forward-only` rollback class                                 | **20** | 25.0% | Requires pre-upgrade backup before running in Rust writer           |

### The 10 non-SQL migrations requiring exact Rust behavioral parity

| Version | Name                                                         | Rollback class        | Non-SQL work to replicate in Rust                                                              |
| ------: | ------------------------------------------------------------ | --------------------- | ---------------------------------------------------------------------------------------------- |
|       7 | normalize model context suffixes                             | `rollback-compatible` | Regex/JSON rewrite of `model` + `contextSize` across config JSON columns (`foldContextSuffix`) |
|      39 | adopt Antigravity ACP provider                               | `rollback-compatible` | JSON config normalization via `normalizePersistedAntigravityModelSelection`                    |
|      49 | runtime history notice acknowledgement                       | `forward-only`        | Reads rows + rewrites runtime item streams (`writeLegacyMigrationItemStreams`)                 |
|      50 | deduplicate project locations and repair divergent schema 42 | `forward-only`        | Calls `repairDuplicateProjects` + repairs divergent released schema-42 databases               |
|      52 | bounded terminal scrollback chunks                           | `forward-only`        | Calls `migrateTerminalScrollbackChunks` (chunk splitting + bounds)                             |
|      59 | schedule automation policies and run inbox                   | `forward-only`        | Calls `migrateScheduleAutomation` (policy JSON normalization)                                  |
|      72 | externalize inline runtime images                            | `forward-only`        | Calls `backfillRuntimeInlineImages` (base64 decode, SHA-256 content-addressed blob extraction) |
|      75 | clear Antigravity prompt-consumption context snapshots       | `rollback-compatible` | Calls `clearAntigravityPromptConsumptionContextUsage` (provider-filtered JSON sanitization)    |
|      79 | adopt OpenCode provider                                      | `forward-only`        | Provider-kind & config JSON rewrite (`LEGACY_OPENCODE2_KIND` -> `OPENCODE_PROVIDER_KIND`)      |
|      81 | unify Grok Build runtime selections                          | `forward-only`        | Calls `migrateGrokSdkRuntimeSelections` (runtime selection JSON rewrite)                       |

## Verification gate for the Rust migration engine

Before the Rust child-process writer may execute migrations against any live profile:

1. Reproduce `BASE_SCHEMA_DDL` + all 80 migrations in Rust with the exact same `computeDatabaseRegistryDigest()` value.
2. Run `runDualWriteParity` (`src/host/db/shadow/writeParityHarness.ts`) across the fixture corpus (fresh DB, schema-42 released artifact, pre-50 duplicate projects, pre-72 inline images, pre-83) comparing TypeScript-migrated twins against Rust-migrated twins with zero logical mismatches and zero sidecar residue.
3. Run `compareShadowSnapshot` on every migrated twin to prove byte-identical canonical shadow projections.
