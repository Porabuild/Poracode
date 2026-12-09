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

`isolateConnectionFailures` parity ported with mutation-tested evidence,
https/sse upstreams, per-arch WSL binary selection (`76c1d873e`). Provider
adapters remain in TypeScript per the contract; qualified fallbacks retained.

### Phase 4 — storage shadowing: DONE as evidence infrastructure

Slice-1 (the continuity-critical terminal stream ledger, deliberately the
highest-value target): Rust reader crate (`8bcae4902`) + TypeScript
oracle/exporter/comparator (`74d308fce`) emitting byte-identical canonical
projections across the fixture corpus, including the crash-fixture proof that
an uncheckpointed WAL yields committed-only rows. Arch-independence of the
canonical format proven three-way (aarch64-musl / x64-darwin / TS oracle)
over five fixtures. Caveats recorded in the plane doc: no production caller
drives comparisons continuously; expansion beyond the ledger deferred.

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

**Phases 1-4 deliver their value independently of phase 5.** Custody,
continuity, containment, and parity evidence all stand with the TypeScript
host as sole writer. Phase 5's only payoff is enabling a Rust host — it buys
nothing operationally while the host remains TypeScript, and it carries the
largest correctness risk surface of the program (58 files touch `getSqlite()`;
the write path is transaction-coupled across the entire store).

**Therefore the endgame is sequenced so that everything before Gate 1 is
valuable regardless of the answer**, and everything after it is commissioned
only by an explicit decision that a Rust host exists or is funded.

## Part 3 — The remaining path

### Slice 5a — migration-engine replication spike (finite, ready to start)

A Rust migrator reproducing all 80 migrations plus base schema 1 (first moved
into the registry), proven byte-identical on the fixture corpus: the released
schema-42 artifact, the pre-83 chain, drifted-schema fixtures, empty and
populated profiles. "Byte-identical" means the canonical shadow projection of
the migrated database matches the TS-migrated twin exactly — the comparator
already exists. Timeboxed as a spike because its output is a feasibility
verdict either way; a divergence is a finding, not a failure. Cost estimate:
small — the inputs are closed and pinned, the harness exists.

### Slice 5b — write-surface measurement and parity-harness design (finite)

Measure the real write surface (statement inventory across the 58 files,
transaction coupling graph) and design the dual-run write-parity harness:
identical operation sequences against TS-owner and Rust-candidate, canonical
projection comparison of post-write state. The harness design extends the
shadow comparator; the measurement determines what replication would actually
cost. Output is the evidence Gate 1 needs.

### Gate 1 — the product decision (binding format)

With 5a and 5b evidence in hand, the owner answers: **is a Rust host
commissioned?** Three legitimate answers, all honorable:

1. **Yes** — fund slices 5c-5e below. Expected scale: the largest single
   program in the migration, comparable to phases 1-4 combined.
2. **No, the split is the architecture** — declare the migration complete:
   TypeScript host plus Rust executors as the permanent shape, the boundary
   documented as deliberate architecture rather than unfinished business.
   The rehearsal infrastructure remains as the fence any future reconsideration
   starts from. This is a complete, successful outcome of the program.
3. **Not yet** — park with the evidence fresh; the gate can be re-opened
   cheaply because 5a/5b artifacts are durable.

### Slices 5c-5e — conditional on Gate 1 answering yes

- **5c**: data-access replication in transaction-coupled slices, each
  dual-run byte-parity-proven before the next begins. No slice ships partial
  authority; they land as dead code behind the fence until the surface closes.
- **5d**: packaging/staging/signing/version-negotiation for the Rust host
  component across the target matrix (including the macOS qualification that
  becomes a gate here).
- **5e**: the quiesced handoff itself, executed by the rehearsal machinery
  plus the Part-2 backup/restore additions, crash-tested at every journal
  phase in both directions, on cloned production-shaped profiles before any
  real one. Rollback rehearsal mandatory: hand back to TS, prove exactly one
  owner again.

### Explicit non-goals for everything above

No engine shim (inventory candidate F) as planned work: it migrates the part
SQLite already implements correctly (the C engine), leaves the actual
divergence risk (SQL semantics) untouched, creates a mixed-authority state
the fence discipline exists to prevent, and its evidence value duplicates
what 5a proves better. Recorded as considered-and-rejected with reasoning so
it is not re-proposed. No partial-store transfers, ever — the inventory
rejected them as structurally unsafe and this plan ratifies that. No write
to any production profile before 5e's full evidence chain exists.

## Part 4 — What "done" means for the program

The migration is complete when either Gate-1 answer 2 is taken (the split
ratified) or slice 5e closes with the rollback rehearsal green. Until then
the program state is: **phases 0-4 delivered and qualified; phase 5 prepared
through rehearsal infrastructure, with two finite evidence slices (5a, 5b)
ready to execute on demand**; phase 6 (Rust UI) uncommissioned and out of
scope as the contract specifies.
