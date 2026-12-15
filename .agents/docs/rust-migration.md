# Rust migration architecture contract

This document defines the target boundaries and gates for a multi-year,
incremental migration. It is not a description of a currently implemented
Rust execution service. Phase 0 is substrate, security, and documentation;
the first `execd` prototype is a later phase. Each phase requires its own
implementation plan and compatibility audit before it ships.

The current compositions are described in [architecture.md](architecture.md).
Concrete starting points include [BackendHostCore](../../src/backend/BackendHostCore.ts),
the [host owner lease](../../src/backend/ownership/hostOwnerLease.ts), the
[data-custody fence](../../src/backend/ownership/hostDataFence.ts), the
[provider registry](../../src/supervisor/agents/registry.ts), and the
[managed PTY runtime](../../src/supervisor/pty/managedPty.ts).

## Ownership and scope

- **Control plane:** one host authority per data root admits and authorizes
  commands, owns durable intent, grants and revokes execution leases, routes
  events, reconciles processes, and owns database writes and migrations. Both
  Electron desktop and the standalone Node server compose this authority;
  a remote client never becomes an owner. Separate paired hosts stay separate.
- **Execution/data plane:** a supervised Rust executor may own OS process,
  PTY, pipe, stream, and other delegated resource handles. It performs only
  operations authorized by the control plane; it does not become a second host
  authority or independently interpret provider payloads. It is an execution
  component of the supervisor runtime: only the supervisor admits agent
  spawns and delegates the OS operation, never a renderer or client. Scope and
  ownership must be enforced at the service performing the effect.
- Provider runtimes are migrating out of Node under
  [performance-plan.md](performance-plan.md): open-protocol and ACP providers
  move to declarative manifests and Rust runtimes inside `hostd`, while
  JavaScript-SDK-bound providers (the Cursor SDK worker, and Claude pending its
  Phase 6 spike) run in an on-demand Node sidecar. The executor exposes
  provider-neutral OS primitives, not provider-name branches. Presentation
  continues to choose a real PTY for terminal threads and a structured runtime
  for GUI threads.
- React, web, and PWA clients remain TypeScript; native iOS and Android remain
  independent clients of the remote contract. (Current state: Rust
  `hostdb-writer` handles migrations and two runtime-event `--serve` operations
  while other writes still use `better-sqlite3`; `hostd` is packaged but not
  yet launched in production; `git-helper` `--exec-v1`/`--watch-v3` is live.
  Phases 3–5 of [performance-plan.md](performance-plan.md) complete the cutover.)
  A Rust GPUI UI client is out of scope of the current refactor.

## Execution leases and recovery

The following is a required design for a future executor, not an assertion
about existing helpers. Keep these identities distinct:

| Identity                    | Meaning                                                                                                     | Changes when                                                  |
| --------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Host root and fencing epoch | Durable authority for one host data root; epochs increase monotonically                                     | A new authority incarnation takes over that root              |
| Execution generation        | One launch of a thread or shell, including its resource set                                                 | A new process instance is admitted; never on client reconnect |
| Lease ID                    | An unforgeable grant scoped to root, epoch, execution generation, executor instance, and allowed operations | A lease is granted or re-adopted                              |
| Terminal stream generation  | One continuous cursor space for terminal output                                                             | The terminal is replaced or continuity cannot be proven       |

An epoch is a fencing token, not a timeout or PID. Before admitting work, the
authority must acquire the root lease and writer custody, commit its new epoch
durably, and authenticate the executor on a private, versioned channel. The
executor must durably establish the highest accepted epoch before acknowledging
takeover and check the current epoch, lease, generation, and operation scope at
each side-effect boundary, including queued work. Old or malformed messages
fail closed. A new root owner cannot increment its way past a still-live
unfenced database writer: it waits for the existing custody fence or proves
the previous writer has retired. See
[hostDataFence.ts](../../src/backend/ownership/hostDataFence.ts).

A token alone cannot revoke a raw PTY or file handle already held elsewhere.
For a delegated resource, only the fenced executor may perform the effect;
otherwise kernel retirement and handle/pipe joins must prove the old holder
cannot act before a replacement starts. A timeout, PID absence, closed IPC,
or a successor's local belief is not that proof. Preserve the existing
Windows job retirement guarantees in
[ptyJobOwner.ts](../../src/shared/contracts/ptyJobOwner.ts).
Provider processes can themselves write to files without consulting the
executor; fencing their controller does not revoke those writes. Keep the
existing process only after proof of re-adoption, or prove its whole resource
tree retired before launching a replacement for the same scope.

The executor uses a bounded monotonic lease deadline while it is running.
Renewal requires the current authenticated authority and matching lease; it
cannot revive a superseded grant. On lost authority, reject old control actions
while permitting authenticated reconciliation, and retain execution and
bounded output only for the defined re-adoption grace period. On expiry, stop
the owned process tree and join its resources; if retirement cannot be proved,
report an unresolved orphan and block replacement.
Never persist a monotonic deadline as valid across an executor or host reboot.
The implementation must publish the grace and buffer bounds per capability.

On authority restart, acquire root and writer custody first, then reconcile
durable intent with authenticated executor inventory before accepting a new
launch for an affected scope. Re-adoption requires a matching root, execution
generation and resource identity, OS process identity stronger than PID alone,
an unexpired recoverable lease, and proof the former controller is fenced.
The executor accepts the new epoch and lease before control resumes. A
re-adopted execution keeps its execution generation; it keeps its terminal
generation only if stream continuity is proven. Quarantine unknown, duplicated,
expired, or unverifiable execution claims. Retire only processes proven to be
Poracode-owned; otherwise keep a visible blocking orphan until identity and
retirement are established. Never signal unrelated processes, silently adopt,
or restart into uncertainty. A dead executor or machine reboot invalidates
live-handle claims; executor death alone does not prove its children retired.

Launches and other non-idempotent operations need a durable claim before the
side effect, a stable operation ID bound to its immutable request and scope,
and a recorded outcome or an explicit ambiguous result. Reuse of an ID with a
different request is refused. Reconcile an unknown outcome before retrying;
never infer that a lost response means no side effect. Normal shutdown stops
admission, retires or explicitly transfers each producer, joins owned children
and pipes, drains ordered output and writes, closes the database, and only then
releases custody. Crash recovery and upgrades use the same fences, not a
separate shortcut.

## Terminal stream and write-back

Current behavior: the supervisor owns the live PTY stream and retained
snapshot; the host batches derived scrollback into SQLite. Persisted fallback
has a null generation and is snapshot/replace-only. See
[terminalScrollbackPersistence.ts](../../src/host/remote/server/terminalScrollbackPersistence.ts)
and [terminalCursorSync.ts](../../src/host/remote/server/terminalCursorSync.ts).

Migration is per execution, with exactly one reader and stream authority at a
time:

1. In the first executor prototype, `execd` owns the PTY and the ordered raw
   byte stream; the TypeScript supervisor remains the stream authority for
   decoding, terminal generations, snapshots, replay, and client events. The
   host remains the only scrollback writer. `execd` retains ordered data for
   reattachment; the supervisor does not also read the PTY.
2. Only after parity and recovery gates pass may an explicitly negotiated
   execution move decoding, cursor assignment, snapshot, and replay authority
   into `execd`. The host still writes persisted scrollback. A handoff freezes
   the old producer at a known committed barrier, fences it, transfers decoder
   state and retained ranges, and resumes from that barrier under one owner.
   If continuity or decoder state is unknown, start a new stream generation
   and replace/resynchronize clients instead of splicing ranges.

The protocol must distinguish raw-byte positions from terminal cursors and
identify each batch by execution generation, stream generation, and ordered
range. The authoritative stream owner retains unacknowledged data, subject to
explicit bounds. The host serializes write-back, validates the expected range
and generation, and commits data and the durable high-water mark atomically;
only then may it acknowledge that range and release the producer's retention.
Retries are idempotent and conflicting duplicates or gaps force reconciliation,
never blind append. This requires an explicitly versioned persistence/protocol
change; today's scrollback row is not a durable generation ledger.
The mapping from raw byte ranges to committed UTF-16 ranges must include any
incremental decoder state: raw bytes whose only remaining representation is
uncommitted decoder state cannot be acknowledged and discarded.

Live fan-out may precede persistence and is therefore provisional. Replay
must cover uncommitted ranges in order before new ranges are committed. If a
bounded buffer overflows, a source dies, or a commit fails, apply bounded
backpressure where safe, otherwise report the gap and resynchronize from an
authoritative retained snapshot when available. If it is unavailable, report
the unrecoverable gap and replace from a safe baseline; never claim an
undurable range was committed or fabricate continuity.
Input, resize, exit, reset, and output must be ordered against the same
execution identity; an uncertain non-idempotent input result is not replayed
blindly. Slow or disconnected clients cannot own or stall the producer.

Terminal cursor offsets are JavaScript UTF-16 code units, not UTF-8 bytes,
Unicode scalar values, or display cells. Ranges, slicing, retention, resume,
and column metadata must preserve exact code units, including split surrogate
pairs and lone surrogates, across Rust/TypeScript and persisted data. Decode
PTY bytes incrementally with behavior compatible with the existing stream;
do not use a Rust `String` as a lossless representation of arbitrary UTF-16.
The detailed encoding, invalid-boundary, transport, and fixture requirements
are in the companion [terminal cursor encoding spec](terminal-cursor-encoding.md).

## Database authority and migration registry

There is one fenced writer authority and one authoritative migration registry
for each host data root. The authority may use worker processes or connections,
but they act under its custody, ordering, and shutdown barrier; a helper must
not open the database as an independent writer or run competing migrations.
The TypeScript registry in [migrations.ts](../../src/host/db/migrations.ts)
remains the source of truth; a staged Rust `hostdb-writer` runs `--migrate`
only when its `--hello` registry digest matches. `--serve` handles two
runtime-event operations, while every other write still uses the in-process
better-sqlite3 handle under the single-owner fence.
`writerHandoffExecutor.ts` has no production importer yet; phase 3 of
[performance-plan.md](performance-plan.md) owns the remaining storage
authority handoff. One owner decides schema version, transaction boundaries,
rollback class, and all store-format migrations.

Production reads cannot migrate independently of write fencing: a Rust reader
that opens SQLite directly can observe a different transaction, WAL state,
schema generation, or in-memory admission state from the active writer, and
can outlive the fence during a handoff. A different language does not grant
authority. Shadow reads are allowed only from an owner-provided, consistent,
versioned snapshot under the active fence; their results never serve clients
or cause effects. A production read may move only as part of a coordinated
owner-mediated contract that binds it to the same committed generation and
write fence. No independent Rust migration ledger or write path is permitted.

For authority handoff, quiesce admission, drain producers and writes, commit a
checkpoint, close every old writer and reader, and prove custody retirement.
Atomically record the versioned ownership transition under exclusive custody;
the new authority opens and validates the same registry before serving either
reads or writes. A crash at every transition step must recover to exactly one
owner or refuse service. Version and test old/new binaries, persisted files,
remote clients, and downgrade behavior per [versioning.md](versioning.md).
An incompatible forward migration requires a consistent backup and explicit
rollback policy; never restore over newer accepted writes.

## Shared path containment

Use one shared, audited handle-relative containment service/crate for all new
Rust migration operations that act on paths under an authorized root. TS
callers use that same boundary rather than a second path-prefix validator.
First acquire and retain a trusted root directory handle and its authority;
accept only relative components, reject traversal, absolute/device paths,
and platform-specific aliases such as Windows alternate streams. Resolve and
operate relative to the handle without reopening a validated pathname. Reject
symlinks, magic links, and Windows reparse points by default, including the
final component; any separately authorized link policy needs an equivalent
proof of containment, not a string canonicalization check.

The OS backend must protect against concurrent renames and link replacement
through the actual operation. For example, Linux may use `openat2` with
`RESOLVE_BENEATH` and no-symlink/no-magic-link resolution; Windows must use
root-relative handles with reparse checks and rename/delete exclusion or an
equivalent proven mechanism. If an OS or filesystem cannot establish the
required guarantee for an operation, refuse it rather than silently fall back
to `realpath` plus a prefix comparison. Test rename races, link swaps, case
and separator aliases, and final-component creation on every supported OS.
Each WSL distro or remote host resolves paths inside its own namespace; never
treat a translated Windows path as proof of Linux containment. This boundary
protects Poracode's own file operations; it is not a sandbox for arbitrary
provider child processes.

## Cargo and target policy

New migration crates belong in one `native/` Cargo workspace, with one
committed workspace lockfile, pinned toolchain, shared lint/security policy,
and shared crates for neutral protocols, identity/fencing, terminal encoding,
and path containment. Keep provider-specific behavior out of these crates.
Existing helpers originated with separate manifests, locks, and toolchains;
move them only after auditing target features, patches, profiles, licenses,
artifact versions, and packaging. Do not bulk-rewrite working helpers solely
to satisfy the policy. Small independently built native artifacts need an
explicit reviewed exception. Follow
[native-helpers.md](native-helpers.md) for staging and CI.

| Target                                        | Required migration policy                                                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| macOS x64 and arm64                           | Qualify both architectures; package a universal binary where the existing layout requires it.                                                                      |
| Windows x64 and arm64                         | Qualify both native targets and process/job retirement; use the matching architecture.                                                                             |
| Linux x64 and arm64                           | Qualify both static musl targets for each distributed host layout.                                                                                                 |
| WSL x64 and arm64                             | Select the Linux binary for the distro architecture and qualify each distro path separately from Windows.                                                          |
| Other OS/architecture or unavailable artifact | Use an explicitly qualified existing TypeScript implementation with equivalent security and correct ownership, or return an explicit unsupported-capability error. |

This is the migration support target, not a claim that every artifact ships
today: current standalone archives bundle Linux x64 helpers, and arm64 WSL,
macOS SSH, and some MCP modes already use fallbacks; see
[native-helpers.md](native-helpers.md). Negotiate helper version, platform,
capability, and retirement semantics before selecting a path. Missing or
incompatible binaries may use only a tested fallback; do not silently weaken
containment, restart guarantees, or authorization. If no equivalent fallback
exists, fail that operation explicitly without starting a second owner. A
fallback may retain documented legacy restart behavior when it explicitly
advertises that re-adoption is unavailable; it must not claim the new
capability or weaken the security boundary.

## Phases and exit gates

0. **Substrate, security, documentation.** Specify the contracts above and the
   terminal encoding spec; inventory persisted formats, process ownership,
   client-local state, credentials, and targets. Establish shared crate and
   compatibility-test policy, path-security and fencing designs, and failure
   fixtures. This phase introduces no executor, runtime handoff, storage
   authority transfer, or Rust UI.
1. **`execd` prototype.** Behind an explicit capability, delegate a narrow
   local PTY/process to the executor while TS keeps control, stream authority,
   and persistence. Prove fencing, bounded disconnect, re-adoption, orphan
   retirement, output ordering, and fallback on both desktop and standalone.
   Begin credential and client-local state migration while Electron is still
   available; do not defer it to a hypothetical Rust client.
2. **Workspace and WSL.** Apply the shared containment boundary and approved
   workspace scopes to supported operations, including distro-local process
   identity and path handling. Prove isolation, race resistance, reconnect,
   and equivalent behavior or explicit refusal on each target.
3. **MCP coverage.** Expand provider-neutral executor/relay capabilities only
   where protocol, transport, authorization, error, and lifecycle parity are
   demonstrated. Provider runtime migration is now governed by
   [performance-plan.md](performance-plan.md); unsupported MCP modes and
   targets fail closed where no qualified fallback exists.
4. **Storage shadowing.** Compare Rust projections against owner-supplied
   consistent snapshots, including old databases and crash/restart fixtures.
   During shadowing, TS remained the sole production reader authority, writer,
   and migration registry; shadow mismatches blocked promotion and could not alter
   user state.
5. **Authority handoff, late.** Only after parity, mixed-version, fence,
   migration, recovery, rollback, and target gates pass, transfer the complete
   writer and migration registry under the quiesced single-owner protocol.
   Keep both desktop and standalone compositions and all client contracts
   working. Do not promote reads or individual writers around that fence.
   (Current state after #1593/#1594/#1596: Rust `hostdb-writer` runs migrations
   and two runtime-event `--serve` operations; every other write still uses the
   in-process better-sqlite3 handle, `writerHandoffExecutor.ts` has no production
   importer, and `hostd` is packaged but not launched. `git-helper`
   `--exec-v1`/`--watch-v3` is live.)
6. **Possible Rust UI, much later.** A GPUI client requires a separate proposal
   and client-coverage decision after the preceding work; it is not part of
   the near-term roadmap or a prerequisite for the other phases.

Credential and client-local migration starts with an inventory of ownership,
encryption, access, and retention for Electron, browser/PWA, iOS, and Android.
While Electron exists, implement versioned, authenticated adoption/export for
the state each client can actually access, preserving per-client scope and
OS-backed keys. Reuse existing explicit credential adoption, including
[nativeSecretKey.ts](../../src/backend/ownership/nativeSecretKey.ts); do not
silently replace missing keys, downgrade security, or move client preferences
into host authority. Test locked/denied stores, interrupted migration,
rollback, and old-client coexistence without logging secret material.

Each implementation phase must ship focused cross-language fixtures and tests
for old/new versions, non-BMP and split-surrogate output, reconnect and
multi-client behavior, crash at each handoff, stale commands, duplicate
launches, orphaned children, backpressure, and target-specific fallback as
applicable. A phase exits only with measured parity, explicit unsupported
cases, documented rollback, and no second writer or unfenced resource owner.

Program status, the binding endgame sequencing for phase 5, and the decisions
the control-plane inventory left open are finalized in
[rust-migration-endgame.md](rust-migration-endgame.md); that document is
authoritative for status and sequencing, this contract for invariants.
