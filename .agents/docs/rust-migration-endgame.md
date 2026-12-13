# Rust migration endgame — the finalized plan

This document is the definitive close-out of the migration program started in
[rust-migration.md](rust-migration.md). It records what the program actually
delivered (with evidence pointers), binds the decisions the control-plane
inventory left open where binding them is a design act, and defines the exact
remaining path — including the one decision that belongs to the product owner
rather than to engineering. Where this document and the original phase text
diverge, this document is authoritative about _status and sequencing_; the
master contract remains authoritative about _invariants_.

## Part 1 — Status ledger: what the migration delivered

Evidence chain on branch `poracode/bold-willow-f69c3b1a` through `bab29a243`;
narrative detail in `tmp/r4-continuity.md` (runbook) and the per-plane docs.

### Phase 0 — substrate, contracts, inventories: DONE

Versioning inventory and audit discipline, shared-crate policy, fencing and
path-containment designs. `poracode-paths` shared crate with cross-platform
containment proofs (windows/linux implementations plus mutation tests).

### Phase 1 — execd prototype: DONE, exceeded prototype scope

Windows executor service with authenticated custody (`a9332616f` lineage),
strict R3 correctness closure, R4 controlled re-adoption across supervisor
restarts (`b7fdfbb87`), R5 byte-exact durable output/cursor/spool continuity
(`57c1f5cdf`), custody journal with crash recovery. Runtime-qualified on
Windows x64 (throughout) and **Windows ARM64** (SwiftVM guest: 61/61 Rust
tests x2, release binary hash-verified, integration green, run as SYSTEM).
The ARM64 qualification caught a real output-backpressure input-starvation
defect (`2b6158bba`) — exactly the class of bug the qualification-first
ordering exists to catch before authority transfer.

### Phase 2 — workspace and WSL: DONE, exceeded

W1 filesystem containment routing; W2 distro-local process custody with a
detached-daemon/launcher split proven escape-proof against HUP-immune
double-forked fd-redirected payloads; W3 continuity (byte-exact 8.4MB replay
verified independently through full `wsl.exe` tree death) plus W3b
host-restart recovery with lease-budget-proven reconciliation (`f7560a539`).
Linux aarch64 runtime-qualified on native ARM64 hardware (SwiftVM Ubuntu
guest): 35/35 wslexec, 9,000,000 bytes byte-exact continuity replay, escape
matrix pass in both shutdown and force-close paths.

### Phase 3 — MCP coverage: DONE with documented caveats

`isolateConnectionFailures` parity ported with mutation-tested evidence and
per-arch WSL binary selection (`76c1d873e`). MCP relay modes have no JavaScript
fallback in production: a missing or incompatible `poracode-mcp-relay` fails
that MCP operation closed without preventing app launch (matching
[native-helpers.md](native-helpers.md)). Provider runtime migration is now
governed by [performance-plan.md](performance-plan.md).

### Phase 4 — storage shadowing: DONE as evidence infrastructure

Slice-1 (the continuity-critical terminal stream ledger, deliberately the
highest-value target): Rust reader crate (`8bcae4902`) + TypeScript
oracle/exporter/comparator (`74d308fce`) emitting byte-identical canonical
projections across the fixture corpus, including the crash-fixture proof that
an uncheckpointed WAL yields committed-only rows. Arch-independence of the
canonical format proven three-way (aarch64-musl / x64-darwin / TS oracle)
over five fixtures. Caveats recorded in the plane doc: no production caller
drives comparisons continuously; expansion beyond the ledger deferred.

### Credential and client-local state migration (Phase 1 requirement): LANDED (desktop auto-cutover)

`rust-migration.md` requires migrating Electron-sealed credential custody into
OS-native custody while a signed Electron build is still available, rather than
deferring it to a hypothetical Rust client. `.agents/docs/credential-migration.md`
binds the threat model and design; `credstore`, `credentialMigration`, and
desktop auto-cutover landed in #1593/#1594. Remaining close-out items: existing
headless installs and native-only backup/import.

### Target qualification ledger (cross-cutting gate)

Every shipping Rust artifact is now runtime-qualified on every target it
ships for: execd on Windows x64 + arm64; wslexec/wslfs on Linux x64 + arm64.
hostdb-shadow is dev-only unpackaged by design. macOS qualification becomes
a gate only when a host-side Rust component targets macOS hosts (phase 5
territory). Full `bun run verify` green on macOS: 42,197 passed / 149
skipped — earlier Windows-host failures confirmed environmental.

## Part 2 — Binding decisions on the inventory's open questions

The control-plane inventory ([inventory-control-plane-writer.md](inventory-control-plane-writer.md),
section 10) left seven questions to the lead. Five are design acts and are bound
here; two are product-owner decisions and are bound to explicit gates.

### Q1 — Scope of "complete writer": BOUND

The writer authority that phase 5 concerns is **`state.sqlite` alone** for the
first handoff. `execution-custody.sqlite` is already a separately versioned,
separately fenced artifact with its own recovery contract — folding it into
the same transfer multiplies the blast radius for no correctness benefit, and
it may follow as an independent later transfer under the same journal
machinery. Spill/lease/fence databases are implementation details of their
owning services, not shared authority, and are out of scope entirely.

### Q2 — Architecture: BOUND to the child-process shape, conditionally

If the handoff is commissioned, the Rust writer is a **child process holding
the data fence**, not an in-process library. Rationale: the entire custody,
continuity, and fencing architecture proven across phases 1-2 is built on
process ownership with independent lifetimes; an in-process library inherits
the host's crash surface, which is precisely what the migration's executor
work moved away from. The lease cannot transfer, so the child acquires the
data fence under the quiesced protocol — the rehearsal's journal machinery is
already shaped for exactly this. Desktop/headless parity (Q7) is thereby
answered uniformly: both compositions spawn the child the same way, as they
do for execd today. If Gate 1 instead selects a Rust-host endgame where the
host itself is Rust, this decision collapses into the host process design of
that program and is revisited there.

### Q4 — Registry ownership: BOUND

Rust must own migration _semantics_ — the master contract's phrase "transfer
the complete writer and migration registry" admits no lesser reading, and a
registry supplied-at-runtime by TS would make the TS host a permanent
co-authority, violating the single-writer fence the transfer exists to
establish. The migration engine replication spike (slice 5a) is therefore not
optional scaffolding but the keystone feasibility question. The registry
digest (`d50ec4ab3`) is the canonical input contract; the base-DDL hash is
part of it, and slice 5a begins by moving base schema 1 into the registry
proper so the digest covers the entire schema lineage.

### Q5 — Digest contract: BOUND

Already answered by implementation: canonical text `registry/v1` defined in
`src/host/db/migrations.ts` and mirrored in `native/hostdb-shadow`, pinned
cross-language byte-for-byte by tests on both sides, registered in
versioning.md. Any future writer must reproduce it exactly before opening a
database; the probe enforces this today.

### Q6 — Backup/restore policy: BOUND

Before any real handoff (never a rehearsal): a mandatory consistent online
backup with receipt and `quick_check` evidence, taken inside the quiesced
window after the WAL checkpoint; post-handoff `integrity_check` plus a shadow
projection comparison plus a canary write/read before the transition journal
may enter `completed`. Restore is an operator action and **refuses when newer
accepted writes exist** — the journal's generation marker is the evidence for
"newer". These are additions to the rehearsal machinery, not new inventions.

### Q3 + the architecture of the endgame — the product-owner gate

Whether a real write transfer is ever commissioned is not an engineering
decision. The honest analysis:

**Phases 1-4 delivered their value independently of phase 5.** Custody,
continuity, containment, and parity evidence all stood before the Phase 5
authority handoff. After #1593/#1594/#1596, Rust `hostdb-writer` runs
migrations and two runtime-event `--serve` operations, `git-helper`
(`--exec-v1`/`--watch-v3`) is live, and `hostd` is packaged but not yet
launched. Every other write still uses the in-process better-sqlite3 handle;
`writerHandoffExecutor.ts` has no production importer, and phase 3 of
[performance-plan.md](performance-plan.md) owns the remaining storage
handoff.

## Part 3 — The remaining path

### Slice 5a — migration-engine replication spike: BASELINE & CLASSIFICATION DONE

Base schema 1 has been extracted out of `src/host/db/connection.ts` into
`src/host/db/baseSchema.ts` (`BASE_SCHEMA_DDL`), keeping `BASE_SCHEMA_DDL_SHA256`
(`978587803f0d615678ed5448c72585e7f74fa9d13e9f49f76e8ec1100fee0ffe`) and
`computeDatabaseRegistryDigest()`
(`88754d9ede1aa6ae08b8deb7b4656782e7103cc2f209b521e3a022b063c26c8d`) byte-for-byte
identical with `poracode-hostdb-writer-probe`. All 80 migrations in
`DATABASE_MIGRATIONS` (versions 2..83) are classified in
[migration-engine-spike.md](migration-engine-spike.md): **70** pure SQL DDL/DML
migrations (87.5%) and **10** TypeScript data-transform / JSON-rewrite
migrations (v7, v39, v49, v50, v52, v59, v72, v75, v79, v81), with **20**
marked `forward-only`. Reproducing those 80 migrations in Rust and running
`runDualWriteParity` + `compareShadowSnapshot` across the fixture corpus
(schema-42 released artifact, pre-83 chain, drifted fixtures) is the entry step
for slices 5c-5e.

### Slice 5b — write-surface measurement and parity-harness design: DONE

Measured static inventory recorded in
[inventory-write-surface.md](inventory-write-surface.md): out of **56**
production files referencing `getSqlite()`, **25** are authoritative SQLite
writer modules (24 in `src/host/db/`, 1 in `src/host/profile/usageLedger.ts`)
grouped into 6 domain clusters, and **31** are read-only callers. The dual-run
write-parity harness is implemented and unit-tested in
`src/host/db/shadow/writeParityHarness.ts` (comparing cloned twin databases
across schema version, table sets, canonical row sets, seed immutability, and
sidecar cleanliness).

### Gate 1 — long-term Rust support direction: DECIDED & PARTIALLY DELIVERED (#1593/#1594/#1596)

With Slice 5a's classification and Slice 5b's measurement + harness in hand,
the selected long-term Rust architecture is the **child-process Rust writer
owning `state.sqlite` + migration semantics** (Q2 + Q4, no engine shim, no
partial-table authority split). Rust `hostdb-writer` runs migrations and two
runtime-event `--serve` operations, and `git-helper`
(`--exec-v1`/`--watch-v3`) is live. `hostd` is packaged but not launched, and
every other write still uses the in-process better-sqlite3 handle.
`writerHandoffExecutor.ts` has no production importer; phase 3 of
[performance-plan.md](performance-plan.md) owns the remaining storage handoff.

### Slices 5c-5e — infrastructure landed (#1593/#1594/#1596)

- **5c–5e**: Rust `hostdb-writer` migration engine, two runtime-event `--serve`
  operations behind the single-writer fence, packaged (not launched) `hostd`,
  and `git-helper` (`--exec-v1`/`--watch-v3`) landed in #1593/#1594/#1596.
  Every other SQLite write still uses the in-process better-sqlite3 handle, and
  `writerHandoffExecutor.ts` has no production importer. Phase 3 of
  [performance-plan.md](performance-plan.md) owns the remaining storage handoff.
- **Credential custody migration** ([credential-migration.md](credential-migration.md)):
  `credstore` + `credentialMigration` + desktop auto-cutover landed in #1593/#1594;
  remaining close-out items are existing headless installs and native-only
  backup/import.

### Phase 6 — Rust UI (GPUI): EXPLICITLY EXCLUDED FROM THIS PR

Phase 6 (Rust UI / GPUI) is **not part of this PR at all** (explicit product
decision). Renderer UI remains TypeScript/React across Electron, web/PWA, and
mobile clients; any future Phase 6 work is a separate, separately commissioned
program.

### Explicit non-goals for everything above

No engine shim (inventory candidate F) as planned work: it migrates the part
SQLite already implements correctly (the C engine), leaves the actual
divergence risk (SQL semantics) untouched, creates a mixed-authority state
the fence discipline exists to prevent, and its evidence value duplicates
what 5a proves better. Recorded as considered-and-rejected with reasoning so
it is not re-proposed. No partial-store transfers, ever — the inventory
rejected them as structurally unsafe and this plan ratifies that. No write
to any production profile before 5e's full evidence chain exists.

## Part 4 — What "done" means for this PR and the program

- **For this PR (`poracode/bold-willow-f69c3b1a`):** Phases 0-4 delivered and
  qualified; Phase 5 rehearsal infrastructure (`quiesceWrites()`,
  `writer-handoff.json` v1, registry digest, `poracode-hostdb-writer-probe`),
  Slice 5a baseline (`baseSchema.ts` + `migration-engine-spike.md`), and Slice
  5b (`inventory-write-surface.md` + `writeParityHarness.ts`) are complete and
  verified. **Phase 6 (Rust UI) is excluded from this PR.**
- **For the overall program:** Rust `hostdb-writer` (migrations and two
  runtime-event `--serve` operations; every other write still on the
  better-sqlite3 handle), `git-helper` (`--exec-v1`/`--watch-v3`), and
  `credstore`/`credentialMigration` desktop auto-cutover are live
  (#1593/#1594/#1596). `hostd` is packaged but not launched, and
  `writerHandoffExecutor.ts` has no production importer; phase 3 of
  [performance-plan.md](performance-plan.md) owns the remaining storage
  handoff. Remaining credential close-out items are existing headless installs
  and native-only backup/import.
