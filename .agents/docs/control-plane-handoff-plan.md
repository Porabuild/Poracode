# Control-plane writer handoff plan

Binding design for phase 5 of the Rust migration (`rust-migration.md`:
"Only after parity, mixed-version, fence, migration, recovery, rollback,
and target gates pass, transfer the complete writer and migration
registry under the quiesced single-owner protocol... Do not promote
reads or individual writers around that fence."). The evidence base is
`tmp/control-plane-inventory.md`; this document binds the decisions.

## The honest verdict the inventory establishes

Every phase-5 gate currently fails: no Rust migration engine exists, the
base DDL (schema 1) is not even in the migration registry, no registry
digest exists so two same-version binaries with different registries are
undetectable, no cross-language handoff fence exists, and no target
packaging exists for a Rust host component. A real writer handoff is not
implementable now, and pretending otherwise would produce exactly the
kind of unverifiable authority split the master plan forbids.

The goal language is deliberately "attempt". The attempt that produces
real evidence without ever risking user state is the **fenced no-write
handoff rehearsal** (inventory candidate D). Everything below binds that
rehearsal. An actual writer transfer is out of scope for this phase as
it stands; the rehearsal output is the evidence base a future handoff
proposal would need.

## Binding decisions

### 1. The rehearsal has four deliverables

1. **`quiesceWrites()`** (TypeScript, reusable): closes admission, stops
   background services, drains the runtime queue and control-op queue,
   flushes scrollback/usage persistence, closes async writers and
   readers, checkpoints the WAL, closes SQLite, and asserts empty queues
   and absent sidecars. This is real infrastructure any future handoff
   needs regardless of its shape — and it is testable today against
   disposable profiles.
2. **`writer-handoff.json` v1 transition journal** (modelled on
   `hostOperationJournal.ts`): a durable record of handoff phases
   (prepared, quiesced, validated, completed/aborted) so a crash
   mid-handoff is recoverable and auditable. Crash tests kill at every
   phase boundary and prove exactly-one-owner-or-refusal.
3. **A registry digest**: canonical digest over the migration registry
   (version, name, rollback class per migration, plus a hash of the
   base-DDL text). The inventory found that registry drift between two
   same-version binaries is undetectable today; the digest is small,
   additive, and useful to the TypeScript product itself regardless of
   any Rust future — an honestly independent improvement.
4. **A Rust `hostdb-writer-probe`** (extending hostdb-shadow or a sibling
   binary): acquires the data fence on a COPY of a real profile, opens
   header-first read-only, validates schema version + registry digest +
   required objects + `quick_check`, writes nothing, closes, reports a
   typed result. Runs against: a copy of a real profile, the released
   schema-42 fixture, pre-83, drifted-schema, and future-schema fixtures.

### 2. Explicit non-goals (binding)

- No store SQL in Rust.
- No Rust migration engine.
- No writes to any production or real-profile database — the probe
  operates on copies only, and the rehearsal never hands a live writer
  fence to Rust.
- No read promotion.
- No `user_version`/`application_id` usage changes — the existing
  artifact contract (`user_version=0`) is part of what a future writer
  must preserve, and the probe validates rather than redefines it.

### 3. What evidence the rehearsal produces toward the gates

| Gate          | Evidence added                                                                                                             |
| ------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Fence         | quiesce + transition journal crash matrix, exactly-one-owner proof                                                         |
| Migration     | registry digest pins the registry the future engine must mirror; base-DDL hash makes the schema-1 gap visible and measured |
| Mixed-version | probe validates/refuses across schema-42, pre-83, drifted, future fixtures — the refusal matrix exercised for real         |
| Recovery      | crash-at-each-phase tests                                                                                                  |
| Parity        | none — deferred; requires a real write path, out of scope                                                                  |
| Rollback      | probe quick_check surfaces corruption-detection baseline                                                                   |
| Target        | probe is dev-only; packaging explicitly deferred                                                                           |

### 4. The decision framework for a real handoff (documentation only)

A future writer-handoff proposal must demonstrate, before any user-state
write: a Rust migration engine reproducing all 80 migrations byte-for-byte
on the fixture corpus (including the schema-42 released artifact), the
registry digest enforced at every open, write-output parity on dual-run
cloned snapshots, the complete target matrix packaged, and the quiesced
transition proven crash-safe in both directions. This section exists so
the attempt's output is measured against the full fence rather than
mistaken for it.

### 5. Versioning obligations

- `writer-handoff.json` v1 registered in versioning.md.
- The registry digest format versioned (it is a compatibility boundary:
  any future writer must reproduce it exactly).
- The probe's validation contract registered beside hostdb-shadow.
