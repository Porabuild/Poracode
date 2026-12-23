# Durable execution lease and recovery milestone

This document designs the milestone that follows the current narrow `execd`
prototype. It is not implemented by the prototype and must not be read as
permission to preserve live user processes yet.

## Starting point and hard boundary

The current prototype is a single-lease process owned through inherited stdio.
Its control-plane disconnect behavior is deterministic retirement. That is safe
for an experiment, but it cannot provide re-adoption: when the supervisor dies,
the executor is expected to die too, and when the executor dies its kill-on-close
job is expected to retire the child tree.

Durable re-adoption therefore requires a topology change, not just new fields in
the v1 protocol:

- a root-scoped executor service outlives the supervisor/control-plane process;
- control-plane restart never implies child-process retirement;
- executor restart still implies loss of live-handle custody unless the kernel
  proves otherwise, so executor death is recovery by reconciliation and usually
  retirement, not transparent re-adoption;
- TypeScript remains the durable host writer and terminal stream authority in
  this milestone.

The first implementation must remain limited to controlled native Windows
terminal executions. POSIX, WSL, shells outside controlled execution, structured
runtimes, MCP, GUI execution, and multi-platform re-adoption are out of scope.

## Non-negotiable invariants

1. The host has exactly one root owner and exactly one data writer at a time.
2. Durable intent is committed before any non-idempotent process effect.
3. Every side effect is authorized by the current root epoch, execution
   generation, lease, executor instance, and operation scope.
4. A lease is unforgeable authorization, while executor/OS identity is evidence
   of custody. Neither a secret nor a PID alone is sufficient.
5. Lost responses are ambiguous. They are reconciled, never retried blindly.
6. Input already sent to a process is never replayed.
7. Output continuity is proven by ordered byte ranges and stream generation;
   convenience or matching text is not proof.
8. Unknown or unverifiable process state blocks replacement for its scope.
9. Only resources proven to be Poracode-owned may be terminated.
10. Executor death, supervisor death, machine reboot, and database rollback are
    different recovery cases; none may be collapsed into “process not found.”

## Identities

Use distinct identities with these meanings:

| Identity                | Form                                                       | Owner                                                | Lifetime                                                   |
| ----------------------- | ---------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------- |
| `rootId`                | UUID created once for the data root                        | host writer                                          | survives owner restarts                                    |
| `rootEpoch`             | monotonically increasing unsigned integer                  | host writer, with executor high-water reconciliation | increments on each authority takeover                      |
| `authorityInstanceId`   | UUID                                                       | one host authority incarnation                       | owner/writer custody lifetime                              |
| `executionGenerationId` | UUID                                                       | one admitted execution resource set                  | preserved by re-adoption; replaced only by a new execution |
| `leaseId`               | UUID                                                       | one currently valid grant                            | rotates on initial grant and re-adoption                   |
| `streamGenerationId`    | UUID or null                                               | one continuous terminal cursor space                 | preserved only with proven continuity                      |
| `operationId`           | UUID                                                       | one non-idempotent intended effect                   | immutable once admitted                                    |
| `executorInstanceId`    | UUID                                                       | one executor service incarnation                     | until executor process/service restart                     |
| OS process identity     | pid plus creation-time ticks or stronger platform identity | executor kernel evidence                             | process lifetime                                           |

Existing host owner and data-fence generations remain custody proofs, but they
are UUID generations rather than monotonic execution fencing epochs. Do not use
them as `rootEpoch`.

## Durable host records

Add a small execution-custody SQLite database in the host data root, opened only
after root-owner and data-writer custody are acquired. It is separate from the
main application database so its rare records can use `synchronous=FULL` without
charging every chat/history write for executor crash semantics. It still remains
under the same single-writer authority. Its schema is versioned forward-only.

Minimum tables:

### `execution_authority`

One row:

- `root_id` UUID;
- `root_epoch` unsigned integer;
- `authority_instance_id` UUID;
- `owner_generation` UUID;
- `writer_generation` UUID;
- `created_at`, `updated_at`.

Authority takeover performs one durable transaction that increments
`root_epoch` and records the new authority instance and custody generations.
Skipped epochs are valid; reuse is not.

### `executor_instances`

One row per executor service incarnation:

- `executor_instance_id` UUID;
- `root_id`;
- artifact helper/protocol versions and capability set;
- authenticated channel identity/classification;
- `highest_accepted_epoch` observed from the executor;
- state: `candidate`, `fenced`, `active`, `lost`, `retired`, or `unresolved`;
- retention and grace bounds;
- created/updated timestamps.

### `execution_claims`

One row per execution generation:

- `execution_generation_id` UUID primary key;
- `root_id`;
- scope kind and stable scope key (`controlled-windows-terminal`, initially a
  thread-terminal scope);
- immutable launch request digest and schema version;
- current lease ID or null;
- current executor instance or null;
- OS process identity when known;
- state (below);
- desired state (`run` or `retire`);
- stream generation ID when terminal continuity exists;
- output byte high-water observations;
- created/updated timestamps.

The immutable launch request digest covers command, arguments, cwd, relevant
environment identity policy, dimensions, scope, and admission capability. Raw
secret-bearing environment values are never stored.

### `execution_operations`

One row per non-idempotent operation:

- `operation_id` UUID primary key;
- execution generation and scope;
- operation kind (`launch`, `cancel`, `retire`, `re-adopt` initially);
- immutable request digest;
- state: `prepared`, `dispatched`, `acknowledged`, `ambiguous`, `completed`,
  `failed`, or `rejected`;
- bounded sanitized outcome;
- created/updated timestamps.

Reusing an operation ID with a different digest is a hard protocol error. A
lost dispatch response moves to `ambiguous` during recovery until reconciled.

Terminal input and ordinary output are too frequent for per-message durable
journals. They are protected by ordering, fencing, and no-replay rules instead.
Only lifecycle effects are journaled.

## Executor-local durable record

The executor service keeps its own small protected record in its service state
location. It is not authoritative for user intent; it is anti-rollback fencing
evidence. It stores:

- executor instance ID and boot identity;
- root ID and channel authentication fingerprint;
- highest accepted root epoch;
- accepted lease IDs currently or previously fenced, bounded and pruned;
- retirement proof summaries for recently retired execution generations;
- service schema version.

Writes that accept a new epoch or record retirement proof must be atomic and
durable before acknowledgement. Monotonic lease deadlines are never persisted
across executor or machine reboot. After reboot, executor live-handle claims are
invalid until kernel inventory is rebuilt.

If a restored host presents an epoch lower than or equal to the executor's
highest accepted epoch, the executor rejects takeover. If the epoch is higher
but durable claims are missing or inconsistent, affected scopes reconcile as
unresolved rather than silently reusing state. The host also seeds its next
epoch above the maximum authenticated executor high-water observed during
takeover.

## Authentication and channel authorization

The executor control channel is owner-private, versioned, and mutually
authenticated.

Required properties:

1. The local transport is restricted to the same principal using platform ACLs
   or equivalent filesystem/socket permissions.
2. The transport supplies peer evidence where available: Windows named-pipe
   client process identity/session/user evidence; Unix peer credentials on POSIX
   in the later port.
3. The host root has a control authentication key protected with owner-private
   custody. The executor receives only the corresponding verification material
   or a scoped shared secret through a protected provisioning step.
4. Each connection uses a fresh challenge/response bound to root ID, executor
   instance, protocol version, epoch offer, and channel endpoints.
5. Operation authorization additionally requires the exact current epoch,
   lease ID, execution generation, executor instance, and operation scope.
6. Lease renewal, re-adoption, reconciliation, retirement, and process effects
   are separate operation scopes; one grant does not imply another.
7. Authentication failures are audited as sanitized events and fail closed.

A long-lived static token by itself is not enough. Process identity, channel
custody, fresh proof, epoch fencing, and operation scope must agree.

## Lease timing and retention bounds

Initial experimental bounds, subject to measurement:

- nominal lease validity: 30 seconds;
- renewal interval: 5 seconds while the control plane is healthy;
- re-adoption grace after lost authority: at most 30 seconds, capped by the
  remaining recoverable lease validity;
- retained output per execution: at most 4 MiB;
- reserved aggregate executor output budget: 64 MiB per root;
- reconciliation and epoch handshakes: bounded at 5 seconds;
- retirement waits remain bounded and never convert timeout into proof.

The budget is reserved before admission. If reservation fails, the execution is
not admitted. Grace ends at the earlier of the loss-of-authority time plus its
bound and the existing lease's monotonic recoverable deadline. It does not extend
that deadline. Re-adoption and lease rotation must finish before expiry; after
expiry, stop control effects and retire/reconcile rather than re-adopt. Expiry
does not mean the process is already dead.

## Execution state machine

```text
prepared
  -> dispatching       launch operation sent after durable claim
  -> running           executor acknowledged start/custody
  -> exit_observed     root process exit observed; output drain continues
  -> retiring          cancellation, expiry, shutdown, or recovery decision
  -> retired           kernel-empty proof plus process/pipe/resource joins

prepared/dispatching/running/exit_observed/retiring
  -> reconciling       authority or executor outcome is uncertain
  -> unresolved        ownership or retirement cannot be proven; blocks scope
```

Rules:

1. `prepared` is committed before dispatch.
2. A launch that never reaches the executor may complete as cancelled only when
   no process effect is possible.
3. Once dispatch may have occurred, outcome is ambiguous until executor
   inventory or kernel evidence proves no process effect or confirms retirement.
4. `exit_observed` is not retired: descendants, pipes, jobs, and output drain
   still need proof.
5. `retired` requires executor confirmation plus the control plane's observed
   channel/process closure where applicable.
6. `unresolved` is terminal for automatic recovery. It remains visible, blocks
   replacement for the same scope, and requires explicit reconciliation once
   identity is established.
7. Re-adoption is a transition from `reconciling` back to `running` only after
   all requirements below are satisfied.

## Authority takeover and epoch handshake

Recovery uses this ordered protocol:

1. Acquire the host root owner lease and data-writer fence. If either is held,
   wait or refuse according to the existing custody rules; do not increment
   past a live unfenced writer.
2. Open the execution-custody database and reconcile its schema version.
3. Increment and durably commit `root_epoch` with the new authority instance.
4. Authenticate executor services and send an epoch offer containing the new
   epoch and authority instance. The executor establishes a barrier against
   prior-epoch work: stop accepting it, reject queued effects not yet started,
   and drain or classify in-flight effects as ambiguous. Recheck authorization
   at dispatch so an earlier queued request cannot pass the barrier. No new
   effects are authorized while the offer is pending. A lost offer connection
   must leave the barrier closed or retire/reconcile; it must not reopen the old
   epoch. Executor restart must invalidate old leases or preserve the barrier.
5. After the barrier, compare durable claims, operations, executor inventory,
   in-flight outcomes, and OS identity; classify any ambiguous prior effects.
6. Seed the next usable epoch above the executor's highest accepted epoch when
   necessary; if that requires another increment, commit it before continuing.
7. Instruct the executor to accept the new epoch. The executor atomically and
   durably records it before acknowledgement.
8. Reconcile ambiguous prior effects, rotating leases for re-adopted executions
   or issuing scoped retirement/repair operations as appropriate. Treat the
   previous controller as fenced for an affected scope only after the barrier,
   durable acceptance, and reconciliation of its prior effects.
9. Only then open admission for new or replacement executions in that scope.

A crash after step 3 can skip epochs. The host commit alone does not fence an
executor: before it receives an offer, it may still accept or execute previously
queued old-epoch work. The next authority repeats recovery with a higher epoch,
establishes the executor barrier, and reconciles all prior effects before treating
the old controller as fenced or allowing replacement. A crash after the offer
but before acknowledgement likewise requires the barrier and reconciliation;
a crash after acknowledgement but before host bookkeeping is reconciled through
the ambiguous-operation rules.

## Re-adoption requirements

An execution may be re-adopted only when all are true:

- root ID and execution generation match durable intent;
- executor instance and resource identity match the claim;
- OS process identity is stronger than PID alone and matches;
- the recoverable lease remains unexpired throughout authenticated
  reconciliation, within the grace bound capped by its deadline;
- the former controller is fenced by owner/writer custody plus the new epoch;
- the executor durably accepted the new epoch before control resumes;
- a fresh lease scoped to the execution is issued before the old recoverable
  deadline expires.

The execution generation remains unchanged. The lease ID always rotates.

The terminal stream generation is preserved only when output retention has no
gap from the last proven byte high-water and TypeScript decoder state,
dimensions/width relevance, and client replay state can be reconstructed or
safely continued. Otherwise the execution may still be re-adopted with a new
stream generation and explicit snapshot/resynchronization; clients must never
see fabricated continuity.

## Orphan reconciliation

Classify every inventory item and durable claim exactly once:

- **matched recoverable:** re-adopt as above.
- **matched unrecoverable:** issue scoped retirement and wait for proof.
- **claimed but absent:** inspect executor retirement proof and kernel evidence;
  mark retired only with proof, otherwise unresolved.
- **executor-owned but unclaimed:** quarantine. If root and immutable resource
  identity prove Poracode ownership but the database rolled back, either retire
  through the executor after explicit recovery policy or keep the scope blocked;
  never silently attach it to user-facing state.
- **duplicate or inconsistent identities:** unresolved.
- **unknown foreign processes:** never signal or inspect beyond the minimum
  platform-safe identity evidence; they are outside Poracode custody.

Retirement proof means the owning job/tree is empty and executor-owned process,
pipe, and output resources are joined. A closed control channel, absent PID,
timeout, or executor exit is not proof. If the executor died and its
kill-on-close jobs should have retired children, the replacement still validates
kernel state before marking claims retired.

On Windows that validation has two parts, both within the recorded boot and logon
session. The execution's named job no longer exists, and the recorded root process
(PID and creation time) has ended. Each launch sets kill-on-close before its process
joins the job, so losing the last handle ends every member. A descendant runs no more
code by then, but Windows may still be tearing it down. A live root
keeps the claim unresolved, and so does a launch whose root was never recorded. A job
that still opens is terminated and must prove itself empty, as before. POSIX has no such object, so there a claim from
a dead executor stays unresolved until the computer restarts.

## Reset and shutdown integration

Current desktop and standalone reset paths assume supervisor exit means work is
inactive. That assumption must become recovery-aware before re-adoption is
enabled:

- graceful supervisor shutdown still prefers deterministic retirement;
- host reset that preserves the executor must mark affected executions
  `reconciling`, not inactive/retired;
- replacement admission waits for reconciliation;
- CLI run completion for a custody-controlled execution must not report
  confirmed retirement from supervisor exit alone. Runs outside execution
  custody (structured provider runtimes, uncontrolled shells) have no
  retirement proof by construction; their completion reporting is unchanged
  and never implies custody semantics;
- machine reboot invalidates live-handle and lease-deadline claims, but durable
  claims still require reconciliation before replacement.

## Terminal write-back dependency

Preserving a terminal stream generation requires the host to prove
raw-byte-to-UTF-16 continuity. The current scrollback rows do not persist
generation identity. Before enabling preserved stream generations, add a
versioned stream ledger that records execution generation, stream generation,
ordered raw-byte ranges, decoder state or a safe resume boundary, and committed
host high-water marks atomically with scrollback writes. If any part is absent,
re-adoption can still start a new stream generation with explicit
snapshot/resynchronization when its other requirements hold.

Release retained output bytes only after the host durably commits and
acknowledges their contiguous byte range together with decoder state or a safe
decoder boundary for that range. A lost acknowledgement permits retransmission,
not release; disconnect, expiry, or a new stream generation is not an
acknowledgement. Apply backpressure within the retention budget and
retire/reconcile if unacknowledged bytes exhaust it.

## Implementation slices

### Slice R1 — durable claims and epoch journal, no live preservation

- add the execution-custody database and schema;
- add epoch takeover and launch/retire operation journals;
- keep prototype disconnect retirement unchanged;
- add crash-fault injection around every commit/dispatch boundary;
- prove no duplicate launch after lost responses.

### Slice R2 — executor service topology and authenticated inventory

- introduce the root-scoped executor service and private channel;
- implement mutual authentication, epoch offer/acceptance, inventory, and
  executor high-water persistence;
- still retire all executions during control-plane shutdown;
- prove stale epochs, stale leases, foreign channel peers, and executor rollback
  are rejected.

### Slice R3 — orphan reconciliation

- implement claim/inventory classification, blocking unresolved state, and
  proven-owned retirement;
- make desktop, standalone, and CLI reset paths recovery-aware;
- prove supervisor kill, executor kill, machine-reboot simulation, database
  rollback, duplicate identity, and foreign-process cases.

### Slice R4 — controlled Windows re-adoption

- enable re-adoption only for controlled native Windows terminal executions;
- retain bounded output and renew leases;
- rotate leases and preserve or replace stream generations according to proof;
- validate multi-client reconnect behavior and no input replay.

Binding lead decisions for R4:

1. **Transport and key provisioning.** The executor listens on a per-instance
   named pipe `\\.\pipe\poracode-execd-<rootId>-<executorInstanceId>` whose DACL
   is restricted to the owning user; the server additionally verifies client
   process user and session evidence. The 32-byte control key is generated per
   executor instance by the host, provisioned once over the inherited anonymous
   bootstrap pipe at spawn (never the command line or environment), and stored
   only in the owner-private host custody database. Each connection performs a
   mutual HMAC-SHA256 challenge/response over a transcript binding the root ID,
   executor instance, protocol version, epoch offer, controller incarnation,
   both random nonces, and the endpoint name.
2. **No preserved stream generations in R4.** Byte-exact deduplication is
   impossible without the durable stream ledger and acknowledgements, so every
   re-adoption starts a new stream generation. Durable byte-range commits,
   decoder-state persistence, and generation preservation are entirely R5.
   Because generations are never preserved in R4, the retire-at-cap rule from
   the write-back dependency section does not apply to R4 retention; retained
   bytes are advisory recovery context only.
3. **Replacement semantics.** On re-adoption the renderer keeps existing
   scrollback as history, resets the live screen state, and inserts a visible
   resynchronization banner. The executor snapshots its output byte offset when
   the control channel drops and retains only post-drop output in a bounded
   ring (4 MiB per execution, 64 MiB aggregate per root) with overwrite-oldest
   semantics; it never applies backpressure to the child for output emitted
   while disconnected and never retires an execution for buffer exhaustion.
   Post-drop bytes are guaranteed never to have reached the client, so the
   ring is replayed after the banner without duplication; in-flight loss at the
   drop is honestly covered by the banner rather than fabricated over.
4. **Controller incarnation fencing.** The host custody journal mints a
   persisted, monotonically increasing controller incarnation per executor
   instance. Every control connection authenticates with its (epoch,
   incarnation) pair; the executor accepts only the highest incarnation within
   the current epoch and immediately fences lower ones. Supervisor-only
   restarts therefore reconnect under the same epoch with a fresh incarnation
   and do not inflate root epochs; host takeover epoch fencing is unchanged.

### Slice R5 — stream write-back continuity

- add the durable stream ledger and atomic high-water commits;
- prove Unicode/split-surrogate/incomplete UTF-8 continuity or generation
  replacement;
- only then advertise preserved terminal continuity.

## Acceptance matrix

The milestone is not complete until fault-injection tests cover:

- crash before claim, after claim before dispatch, after dispatch before ACK,
  after ACK before host bookkeeping, during retirement, and after retirement
  before acknowledgement;
- crash after host epoch commit before the executor offer, including queued and
  already in-flight old-epoch effects, and loss or restart during the barrier;
- supervisor restart, executor restart, both together, and simulated machine
  reboot;
- stale epoch, stale lease, replayed operation, mismatched digest, foreign peer,
  executor high-water rollback, and host database rollback;
- PID reuse and mismatched creation-time identity;
- unknown executor-owned resources and foreign lookalike processes;
- grace capped by lease expiry, renewal loss, output-buffer exhaustion, output
  gaps, generation replacement, and lost durable range/decoder acknowledgements;
- desktop and standalone compositions, including CLI run reporting;
- no automatic replacement while a scope is unresolved.

Strict-R3 acceptance evidence levels, decided after the coverage audit:

1. Host-side crash boundaries (the six claim/dispatch/ACK/retirement points)
   are covered by real-process durable fault injection that kills the journal
   owner against real SQLite, with executor effects simulated. That is the
   honest level for these points: at a host crash boundary the executor effect
   is inherently uncertain, which is exactly why ambiguous/reconciling states
   exist. End-to-end real-executor variants cover the key integration paths
   (supervisor kill, combined kill, host and executor rollback).
2. Fencing proofs include native real-executor tests for strictly-lower epoch
   rejection, wrong-lease control frames, and creation-time-mismatched live
   foreign processes.
3. Foreign-pipe-peer authentication and executor-survives-supervisor recovery
   are untestable in the R2 stdio topology by construction; they are R4
   entrance criteria under the named-pipe transport, not R3 gaps.
4. Desktop/standalone composition tests prove publication logic over the real
   journal with persistence unit-tested in layers below; CLI reporting
   coverage applies to custody-controlled executions per the narrowed reset
   wording above.

## Explicit non-goals for this milestone

- moving SQLite authority or migrations into Rust;
- provider-specific terminal parsing in Rust;
- re-adopting POSIX/WSL executions;
- transparent recovery after executor death when kernel custody is gone;
- replaying input or fabricating terminal continuity;
- public user configuration for recovery behavior.
