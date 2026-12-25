# Execd R2 implementation contract

This is the implementation contract for the first R2 vertical slice. It is
subordinate to `execd-durable-recovery.md`; where this slice intentionally
defers a requirement, the deferral is explicit rather than silent.

## Scope and deliberate topology

R2 introduces one root-scoped `poracode-execd` service per supervisor boot.
The service multiplexes every controlled native Windows terminal execution for
that root. It is launched by the supervisor and communicates over the child's
inherited stdin/stdout. That anonymous-pipe pair is private to the supervisor
and executor. Every frame carries a random 48-hex-digit service nonce, strict
protocol version 2, root identity, and strict execution identity; a foreign or
mismatched peer is refused.

A reconnectable named-pipe service that outlives the supervisor is **not** part
of this slice. R2 attempts to retire all executions on control-plane loss, so
live reconnection is not yet safe or required; unproven outcomes stay unresolved.
Orphan evidence survives in the executor-local store and is reconciled by the
replacement service. This
satisfies the current recovery goal without enabling re-adoption. Named-pipe
reconnection and stronger peer-process proof remain R4 enabling work.

## Identities

- `rootId`: stable execution-custody root UUID.
- `rootEpoch`: unsigned safe integer from the host custody journal.
- `authorityInstanceId`: UUID of the host authority that committed the epoch.
- `serviceNonce`: random 48 lowercase hex digits for this supervisor/service
  channel.
- `executorInstanceId`: random UUID per executor service boot.
- `executorStoreId`: stable UUID identifying the executor-local store.
- `operationId`: host controlled-operation UUID.
- `executionGenerationId`: stable execution-generation UUID. For the initial
  controlled launch it is the same UUID as `operationId`, avoiding a second
  identity mapping across the existing private control contract.
- `leaseId`: fresh UUID per execution admission. Re-adoption is not enabled in
  R2, so no lease is renewed or rotated yet.
- `streamGenerationId`: fixed literal `1` in this slice. Output remains
  best-effort and TypeScript remains the sole decoder/stream authority.
- `operationSeq`: positive integer assigned by the host custody journal before
  dispatch. It is monotonic across the custody root, is never reused after a
  committed dispatch record, and travels with the start request. This is the
  admission witness: the executor durably records the highest admitted or
  refused sequence before accepting an effect or returning refusal evidence and reports it with inventory. The
  witness helps detect rollback but cannot by itself prove non-admission.
  High-water epoch alone is not evidence of inventory completeness.

## Executor-local store

The executor service owns a versioned SQLite store outside the backup-managed
host data root. Desktop/standalone production roots use the sibling
`<namespace>.host-executor-v1`; tests may select an explicit directory. The
store is local evidence, not migratable user state.

Required durability:

1. opening validates schema, root ID, integrity, and high-water consistency;
2. epoch acceptance and the high-water update commit before acknowledgement;
   the highest admitted or refused operation sequence commits before the corresponding
   process creation or exact refusal reply and is reported with every inventory;
3. an execution row committing `starting` exists before any process creation;
4. PID, creation-time identity, job name, and launch dimensions commit before
   the `started` frame;
5. exit/retirement transitions and their proof commit before the corresponding
   frame;
6. missing, corrupt, downgraded, root-mismatched, or detectably rolled-back
   state fails closed.

The store never contains commands, arguments, environment values, prompts, or
terminal output. Inventory contains only scoped lifecycle identity and proof.

Minimum records:

- service state: schema version, root ID, highest accepted root epoch, latest
  authority instance, executor instances, boot/time evidence, and saturation;
- executions: execution generation, operation ID, scope key, lease ID, state,
  claim epoch, PID, creation ticks, job object name, exit code, retirement
  proof, timestamps, and bounded sanitized error details.

## Protocol v2

Protocol v1 is closed. v2 frames are strict bounded NDJSON. All frames carry
`v`, `serviceNonce`, `rootId`, and `type`. Authority-changing frames carry
`rootEpoch` and `authorityInstanceId`. Execution frames carry `operationId`,
`executionGenerationId`, `leaseId`, and stream/execution generation identity.
Unknown versions, duplicate keys, stale epochs, stale leases, mismatched root
or nonce, malformed UUIDs, excess size, and unexpected state are protocol
errors and fail closed.

Initial service-to-supervisor frame:

- `service-ready`: helper/protocol/platform/architecture, executor instance and
  store IDs, PID, boot ID, highest accepted epoch, admission witness, and
  capabilities. Capabilities include `windows-conpty-v2`,
  `executor-inventory-v2`, `epoch-barrier-v1`, and `named-job-custody-v1`.

Supervisor-to-executor service requests:

- `epoch-offer`: close admission, reject queued old-epoch effects, reconcile
  durable prior executions enough to classify them, then reply
  `epoch-barrier` with highest accepted epoch and bounded inventory.
- `epoch-open`: durably record exact root epoch and authority before replying
  `epoch-opened`. The offered and opened values must match. Re-accepting the
  same epoch with the same authority instance is idempotent, which is required
  when a supervisor restarts while its host authority remains alive or an
  acknowledgement is lost. The same or a lower epoch with a different authority
  instance is stale and is rejected; a higher epoch replaces the open epoch
  only after its durable commit.
- `inventory`: reply with a bounded inventory snapshot.
- `start`: create one execution after durable `starting` commit. It carries
  scope key, operation/execution/lease identity, command, args, cwd,
  environment, cols, rows, root epoch, and authority instance.
- `input`, `resize`, `pause`, `resume`, `clear`, `close`: scoped to one live
  execution. Input sequence rules and byte bounds remain per execution.
- `shutdown`: stop input/admission, retire every execution, drain bounded
  workers, and reply only after each outcome is classified. EOF has the same
  retirement semantics even when no reply can be sent.

Service-to-supervisor execution frames:

- `started`: PID, creation ticks when known, dimensions, zero output cursor;
- `output`: contiguous raw-byte ranges as in v1;
- `exited`: exit code;
- `retired`: only after captured member handles signal, job accounting proves
  all members are accounted for and the job is empty, and executor-owned pipes
  and workers have joined;
- `error`: bounded sanitized lifecycle error.

## Epoch barrier and orphan reconciliation

The service starts with admission closed. `epoch-offer` establishes the
barrier before inventory is trusted. An epoch lower than the persisted
high-water is stale. The same epoch may be re-offered only with the same
authority instance; the same or lower epoch with a different authority is
stale. If the host must overtake a higher executor high-water, it commits a
higher epoch and offers again.

While the barrier is closed, prior non-retired execution records are
classified before admission opens. Each record retains its Windows boot
identity, session ID, and logon time. Missing or malformed session evidence
leaves the record unresolved:

- different boot identities prove a prior boot. Neither a process nor a job
  can survive a reboot, so retirement may be proved without opening or
  terminating objects in the current boot;
- the same boot with a different session ID or logon time remains unresolved.
  A different local namespace or logon is not proof of retirement, and its
  job is not opened or terminated.

For the same boot and exact session:

- named job absent: unresolved even if the recorded root has exited and its
  PID and creation-time identity were committed;
- named job present: first reject contradictory identity. Job creation must
  fail closed if the fresh generation-bound name already exists. During
  reconciliation, a live recorded root process must both match PID plus
  creation-time identity and test as a member of that job. When the recorded
  root has exited, the cryptographically random generation-bound object name
  plus the executor's original create-time exclusivity is sufficient evidence
  for ordinary accidental reuse; malicious same-user replacement is outside
  this threat model. Any contradictory membership/process evidence makes the
  record unresolved. Only then terminate it and wait a bounded time for every
  captured member handle to signal and job accounting to prove all members were
  captured and the job is empty; otherwise record unresolved;
- a durable `starting` row without PID/creation identity may mean either a
  crash before process creation or a crash after creation but before the
  started-identity commit. It is not automatically no-effect. If its named job
  is absent, the row remains unresolved; if the job is present, apply the same
  generation-name ownership rule and bounded termination before deciding.
  Missing identity inside a present job is not by itself contradictory;
- missing creation-time identity when the recorded root process appears live,
  duplicate identities, root mismatch, unexpected live service ownership, or
  inability to prove kernel state: unresolved;
- foreign processes are never signalled. PID reuse is detected through PID
  plus creation-time identity, never PID alone.

Windows job objects are named with a local name containing the execution
generation. Windows can remove the name after the last job handle closes even
while assigned processes are still terminating. Consequently, `OpenJobObjectW`
returning `ERROR_FILE_NOT_FOUND` is not retirement proof, and an exited root
cannot prove that its descendants have finished. This R2 limitation fails
closed: a same-boot missing-job record remains unresolved on repeated recovery,
leaving its affected scope blocked until retirement can be proved, such as by
establishing a different boot.

### Why a missing job cannot be recovered in R2

This is an evidence boundary, not a retry or timeout problem:

- `CreateJobObjectW` with the current null security attributes creates a
  non-inheritable handle. The job name is in the session-local namespace, and
  the name is not an immutable object identity: after its last handle closes,
  Windows removes the name of a temporary object even if other kernel
  references keep the object alive. A later create can therefore make a
  different job with the same name. The executor rejects an existing name at
  creation, but cannot reopen the old object after its name disappears.
  [Microsoft: CreateJobObjectW](https://learn.microsoft.com/en-us/windows/win32/api/jobapi2/nf-jobapi2-createjobobjectw),
  [object lifetime](https://learn.microsoft.com/en-us/windows-hardware/drivers/kernel/life-cycle-of-an-object).
- The executor sets `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` before process
  creation and passes the job in `PROC_THREAD_ATTRIBUTE_JOB_LIST`. That limit
  triggers only on the **last** job-handle close; another open or duplicated
  handle delays it. It requests termination of associated processes, not proof
  that every process has reached the signaled state. `TerminateJobObject` acts
  as if `TerminateProcess` were called on each member; the latter is
  asynchronous and its documented completion check is a process-handle wait.
  The published contracts do not make a missing name a completion barrier.
  [Microsoft: job objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects),
  [TerminateJobObject](https://learn.microsoft.com/en-us/windows/win32/api/jobapi2/nf-jobapi2-terminatejobobject),
  [TerminateProcess](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-terminateprocess).
- A `starting` row is committed before process creation and the PID and
  creation time are committed only after creation. The same row and absent job
  name are therefore consistent both with a crash before creation and with a
  crash after creation but before the identity commit, while job members have
  not all been proved signaled. Similarly, a matching exited root says nothing
  about an unrecorded descendant. The R2 row, admission witness, session and
  accessible job APIs do not distinguish these histories. Enumerating PIDs or
  waiting on the root cannot reconstruct the missing generation-bound member
  handles; a PID or parent PID alone can be reused or belong to an unrelated
  process.
- Even a retained job handle is not sufficient for the existing proof if a
  member exited or disappeared from the job PID list before its process handle
  was captured. R2 compares the number of captured handles with the job's
  lifetime `TotalProcesses` and waits on every handle. A member whose own handle
  has signaled is counted and its handle closed, so a session that ran thousands
  of commands keeps the same proof without holding thousands of handles.
  `ActiveProcesses == 0`,
  an empty PID list, and job completion-port notifications are not documented
  equivalents of those waits; ordinary job notifications are not guaranteed
  to be delivered. A [reported Windows 11 reproduction](https://learn.microsoft.com/en-us/answers/a/13004479)
  observed zero accounting and an empty list while a retained member handle
  was still unsignaled. [Microsoft: job accounting](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_basic_accounting_information),
  [completion-port notifications](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_associate_completion_port).

This reasoning applies to processes actually associated with the job. Windows
does not put every externally brokered process in its caller's job; for
example, `Win32_Process.Create` is an explicit exception to ordinary child
inheritance. A job proof cannot establish the state of such external effects.

### Minimum additional custody for future executions

To recover after an executor crash without changing the retirement standard,
the smallest candidate is one root-scoped custody process that survives the
executor and retains the exact job and member handles, together with a
mechanism that **provably captures every member**, including short-lived members
and in-flight creations. The keeper must own or fence process creation, bind
the job and operation/sequence/generation/lease/scope to the durable admission
before any process effect, and retain an authenticated exact-executor process
handle. On control loss it must fence admission, actively terminate the job
(its own handle prevents kill-on-close), account for all members, wait for the
complete captured set and the old executor, and durably commit the exact
retirement proof before acknowledging it. Recovery may consume that proof only
after the existing epoch, identity, store and inventory checks. Missing
handles, an in-flight creation without a proven fence, proof-write failure,
or an unjoined resource remain unresolved.

This design adds a liveness and trust assumption: the keeper and its evidence
mechanism survive until proof is durable. A keeper alone does **not** solve
complete member capture: the current PID list and best-effort notifications can
miss a short-lived member, so the existing accounting check must still fail
closed. A documented, equivalent kernel completion barrier or a separately
validated complete-capture mechanism is required for unconditional recovery of
ordinary process trees. If the executor and keeper both die before the proof is
durable, their handles can still vanish and the original ambiguity returns;
arbitrary simultaneous crashes therefore need stronger OS-held evidence or a
stronger availability assumption. A timeout is not such evidence.

Two possible building blocks do not by themselves establish that missing
evidence. A debugger started with `DEBUG_PROCESS` receives creation handles,
but its documented descendant coverage excludes processes that start a new
debugging chain; it also changes application debugging behavior. Permanent
object names require `SeCreatePermanentPrivilege` and do not supply the missing
member-handle waits. Either approach needs its own security, compatibility and
completeness proof before use.
[Microsoft: debugging descendants](https://learn.microsoft.com/en-us/windows/win32/debug/process-functions-for-debugging),
[permanent-object privilege](https://learn.microsoft.com/en-us/windows/win32/secauthz/privilege-constants).

This is a design requirement, not an implemented protocol. It cannot recover
already missing R2 jobs retroactively. A future implementation must version and
migrate its store and protocol deliberately, preserve legacy unresolved rows,
and test crashes around admission, handoff, launch, termination and proof
commit, including keeper loss and transient members.

## Host reconciliation

The host custody journal remains authoritative for user-visible scope state.
Executor inventory is evidence, not authority. The host persists the newest
authenticated executor store/instance witness it has accepted. A lower witness,
changed store identity, or contradiction with previously observed state fails
closed; first initialization is distinct from an existing store that has gone
missing.

Authenticated inventory must cover every sequence through its admission
witness with an executor row, a proven rejection, or a known legacy
non-executor launch. Missing sequences and contradictions with prior inventory
are rejected. This detects rollback followed by later admission and other
visible contradictions. An uncovered executor-bound dispatch also blocks later
executor admission.

After authenticated inventory arrives from the exact current supervisor child:

- a claimed dispatch absent from inventory remains unresolved unless positive
  exact-owner evidence establishes an outcome. A durable, exact matching
  `not-admitted` row or a fenced cancellation recorded via
  `recordExecutorNotAdmitted` proves no effect. A supervisor cancellation
  before the start frame was sent is reported separately as `not-attempted`;
  it does not advance the executor witness or claim an executor row.
  After a crash, a self-consistent rolled-back store is indistinguishable from
  non-admission, so absence and a witness never prove no executor effect;
- a claimed execution with a matching executor row and complete durable
  retirement proof is retired and its scope released. The identity must match
  the operation, sequence, generation, lease, scope, job, and any recorded
  process identity. Proof requires executor confirmation, an empty kernel job,
  joined resources, and fenced launch effects. Complete retirement proof from
  the exact owner can also release a claim directly;
- a present unresolved, mismatched, duplicate, or unproven record keeps the
  scope blocked;
- executor-owned but unclaimed records are never attached to user state. A
  fully proven retired record with valid, non-conflicting identity does not
  quarantine its scope and clears any quarantine for that record. Running,
  unresolved, mismatched, conflicting, or unproven records quarantine it. An
  unclaimed non-admission row neither attaches to user state nor releases or
  quarantines the scope merely by existing;
- legacy non-executor controlled launches are excluded from executor inventory
  classification. Their host operation sequences still participate in coverage,
  and an executor row using such a sequence is a contradiction;
- unknown foreign processes are ignored except for collision evidence.

Each positive refusal is committed as a `not-admitted` inventory row before its
authenticated reply. An exact re-offer receives the same reply after restart;
overlapping identities fail closed. Refusals share the bounded inventory, and a
durable saturation flag prevents every later unknown start from creating a job
or process, including after restart. A saturated store returns a generic launch
failure for an unrecorded identity, since it cannot prove exact non-admission;
existing executions continue. Durable live or contradictory evidence fails closed.

Natural process exit and supervisor/executor death remain non-proof. R2 does
not re-adopt live executions.

## Deferred beyond this slice

- reconnectable named-pipe transport and peer-process cryptographic proof;
- surviving executor service and live re-adoption;
- lease renewal/rotation and grace deadlines;
- stream ledger, durable output acknowledgement, and preserved continuity;
- CLI/GUI controlled executions outside explicit terminal presentation;
- atomic cross-database backup of host state and executor-local state. The
  executor-local store is intentionally outside the migratable host root.
