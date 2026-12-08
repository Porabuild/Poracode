# Execd R4 implementation contract

This is the implementation contract for controlled Windows re-adoption (slice
R4). It is subordinate to `execd-durable-recovery.md`, whose binding R4 lead
decisions this document operationalizes. Where R4 intentionally defers a
requirement to R5, the deferral is explicit rather than silent.

## Topology change

R2 launched the executor as a child talking over inherited stdio and retired
every execution when that channel closed. R4 makes the executor a
reconnectable root-scoped service:

- stdio is used once at spawn for **provisioning only** and is then closed;
- all control traffic moves to a per-instance named pipe
  `\\.\pipe\poracode-execd-<rootId>-<executorInstanceId>`;
- the executor survives supervisor loss and keeps orphaned executions
  recoverable until their lease deadlines;
- executor death itself remains unrecoverable: kernel custody is gone, so its
  executions reconcile under the existing R3 rules. Re-adoption requires the
  same executor instance, verified by instance ID, store ID, PID, and creation
  time.

## Provisioning

1. The host generates a 32-byte control key per executor instance and stores
   it in the owner-private custody database (schema v5).
2. The supervisor spawns the executor and writes exactly one provisioning
   frame to its stdin: root ID, executor instance ID, pipe endpoint name,
   control key, protocol version 3, store mode. No secret ever appears on the
   command line or in the environment.
3. The executor reads the provisioning frame, validates it, creates the pipe
   server, writes one `service-ready` line to stdout, and closes stdin. stdout
   remains a bootstrap liveness signal only; it carries no control traffic.
4. An executor that cannot provision or bind exactly the endpoint it was
   given exits nonzero. Endpoint substitution is a hard error, never a
   fallback.

## Named pipe custody

- The pipe DACL allows the owning user only. The server verifies each client
  with `GetNamedPipeClientProcessId` plus user-SID and session-ID evidence;
  mismatches fail closed.
- The endpoint name is unpredictable because the executor instance ID is a
  fresh UUID, and the name is bound into the authentication transcript, so
  pre-created squatting pipes cannot complete the handshake.
- Same-user kernel-level attackers remain outside the threat model, as in R2.

## Connection handshake and incarnation fencing

Every control connection, including the first, runs the same protocol:

1. Client connects and sends `connect`: root ID, executor instance ID,
   protocol version 3, client nonce (24 random bytes), root epoch, authority
   instance ID, controller incarnation, and an HMAC-SHA256 over the canonical
   transcript of those fields plus the endpoint name and server nonce once
   known. The server answers with its own nonce and matching HMAC, proving
   key possession both ways.
2. The host custody journal mints controller incarnations: a persisted
   monotonically increasing integer per executor instance, incremented for
   every new control connection. The executor accepts only the highest
   incarnation it has seen within the current epoch and immediately fences
   lower ones; a fenced connection cannot authorize any effect. Executor-local
   anti-rollback evidence records the highest accepted incarnation per epoch.
3. Authentication failure, epoch mismatch, or a lower incarnation fails
   closed and is audited as a sanitized event.

Wire order and canonicalization are fixed precisely so neither side can be
confused about what was signed:

1. The server speaks first: one `server-challenge` line containing the
   executor instance ID, executor store ID, protocol version, server nonce
   (24 random bytes, hex), and boot evidence. This frame is unsigned; it is
   protected by the client verifying every value against the transcript HMAC
   in step 3.
2. The client answers with one `connect` line containing the fields above
   plus `clientProof`. The transcript binds the exact received wire bytes of
   the `server-challenge` line (without its trailing newline) - never
   re-serialized JSON, so no cross-language canonicalization can diverge.
   The transcript is `execd-v3` NUL, then the exact challenge bytes NUL,
   then each of these terminated by a single NUL byte: endpoint name, root
   ID, root epoch as decimal ASCII, authority instance ID, incarnation as
   decimal ASCII, client nonce hex. The challenge bytes already carry the
   executor instance ID, store ID, protocol version, server nonce, and all
   boot evidence, so every server claim is authenticated byte-exactly.
   Connect-frame scalars are restricted alphabets (UUID, hex, decimal
   ASCII), so their encoding is unambiguous. No JSON is ever signed.
3. `clientProof` is HMAC-SHA256(key, transcript). The server verifies it,
   then answers `connect-accept` carrying `serverProof` = HMAC-SHA256(key,
   transcript with a single `0x01` byte appended). A rejection is one
   `connect-reject` line with a sanitized reason; after sending it the
   server closes the connection.
4. All later frames on the connection are plain newline-delimited JSON as in
   v2, carrying root identity, strict execution identity, and the negotiated
   incarnation implicit in the connection itself — per-frame HMACs are
   unnecessary because the pipe is owner-private and the handshake already
   bound both peers; the fencing concern is cross-connection, not in-flight
   tampering by the operating system.
5. Nonces are single-use per connection; a server or client nonce observed
   twice within one executor lifetime is a hard error.

## Epoch barrier per connection

The v2 offer/barrier/open phases apply to every v3 connection:

1. `connect` doubles as the epoch offer. The executor establishes the barrier
   against prior-epoch and lower-incarnation work: queued effects not yet
   started are rejected, in-flight effects are classified ambiguous, and no
   new effects are authorized while the barrier is open.
2. The executor replies `barrier` with its authenticated inventory: store
   identity, high-water epoch, operation-sequence witness, and per-execution
   items including orphaned executions with their lease deadlines expressed
   as remaining milliseconds.
3. The host reconciles inventory exactly as in R3 and answers `open` only
   when reconciliation admits control. The executor durably records epoch and
   incarnation acceptance before `opened`; only then do control effects flow.
4. A connection that drops before `opened` changes nothing durable and never
   reopens a prior epoch.

## Leases

- Nominal validity 30 seconds, renewed every 5 seconds per execution while
  the connection is healthy. Renewal extends the monotonic deadline from the
  renewal time; deadlines are never persisted across executor restart.
- Every control effect carries the current lease ID. Renewal does not rotate
  the lease; re-adoption always rotates it.
- When the control connection drops, the executor snapshots each execution's
  output byte offset (the disconnect byte), fences input and effects, and
  keeps executions recoverable until their individual deadlines.
- At lease expiry the executor retires the execution through the normal
  job-tree retirement path and records retirement proof. Expiry never
  silently fabricates proof; timeout is a retirement decision, not evidence.

## Orphan output retention

- Per execution a 4 MiB ring, 64 MiB aggregate per root, retains only output
  emitted after the disconnect byte. Bytes emitted before the drop are not
  retained: they may already have reached the client, and byte-exact
  deduplication is impossible without R5 acknowledgements.
- The ring uses overwrite-oldest semantics. The executor never applies
  backpressure to the child for post-disconnect output and never retires an
  execution for buffer exhaustion. This deviates deliberately from the
  write-back dependency section, which governs preserved generations only;
  R4 never preserves generations.
- The ring is contiguous at all times; overflow only moves its start forward.
- Because R4 retention is advisory rather than continuity-critical, the
  aggregate budget is claimed dynamically instead of at admission: when an
  execution becomes orphaned it claims up to 4 MiB from the remaining
  aggregate budget, first orphaned first served, and releases the claim on
  re-adoption or retirement. Executions that find the budget exhausted are
  still re-adoptable; they simply have no recoverable output. Admission is
  never limited by retention budget in R4, and executor memory stays strictly
  bounded either way.

## Re-adoption

`re-adopt` is a journaled host operation with its own operation ID and
sequence. Requirements (all of them, rechecked at commit):

- root ID, execution generation, executor instance, store ID, and immutable
  OS process identity match the durable claim;
- the claim is in `reconciling` state and the executor reports the execution
  orphaned rather than retired;
- the recoverable lease is unexpired at commit time;
- the epoch barrier closed and the new incarnation was durably accepted;
- the fresh lease ID and the incarnation fence are in the request.

The executor atomically rotates the lease, unfences output, and replies
`readopted` with: retained ring start/end byte cursors, the disconnect byte,
the highest accepted input sequence, and current dimensions. It then streams
the retained ring as ordinary ordered output frames before live output; the
host treats the whole post-readoption byte sequence as the new stream
generation's initial content. Because the ring only holds post-disconnect
bytes, replay never duplicates anything the client may have seen.

## Stream generation reset

Every re-adoption starts a new stream generation (random UUID; the v2 literal
`1` is gone from v3 frames). The host publishes an explicit resynchronization
event; renderers keep scrollback as history, reset live screen state, insert
the resync banner, and then render the replayed ring followed by live output.
Clients never see fabricated continuity, and pending typeahead from before
the reset is discarded rather than replayed.

Input resumes at `highestInputSeq + 1` from the readopted reply. The executor
rejects input with a stale lease, stale sequence, or fenced incarnation.

R4 changes the consequences of stale-scope frames. In R2 a wrong lease is a
fatal protocol error that retires every execution in the service; with lease
rotation, frames carrying a just-rotated lease are a legitimate race, so that
behavior would turn every re-adoption into a service-wide kill. In v3, a frame
with a stale lease, stale incarnation, or replayed sequence is rejected or
silently discarded per frame with no process effect and no impact on other
executions. Service-fatal handling remains only for authentication and
handshake failures, where the peer itself is unproven.

## Resync boundary contract correction

The first integration embedded an English warning and erase-screen control
bytes directly in the terminal byte stream, and reused the ordinary transport
recovery event. That is wrong on three counts: host-injected user-facing text
cannot be localized, native terminal parsers treat the erase sequence as
deleting rendered history, and clients cannot distinguish an R4 generation
boundary from ordinary transport recovery. The binding correction:

1. The host never injects banner text or erase/reset control bytes into
   terminal output. Output frames carry only bytes the process actually
   produced.
2. The generation boundary is typed, not in-band: every output event and
   every replay snapshot carries the stream generation ID, and a generation
   change is itself a boundary signal for ordering and replay. Because a
   silent execution produces no frames, the host additionally emits one
   explicit re-adoption boundary event carrying the new generation ID at
   re-adoption time; this event is distinct from ordinary transport
   recovery and is what clients use for the UX reset. The host stream
   contract version is audited and bumped per versioning.md with
   pre-upgrade regression tests.
3. On detecting a generation change, every client: preserves scrollback as
   history, resets only live screen state, inserts its own locally composed
   localized boundary banner outside the byte stream, discards pending
   typeahead, then renders the replayed ring of the new generation followed
   by live output. Snapshots opening mid-generation render identically.
4. Native input fields are cleared on generation change; queued writes stay
   fenced to their original generation as already implemented on Android.

## What R4 does not do

- no preserved stream generations, no durable byte-range acknowledgements,
  no decoder-state persistence — all R5;
- no re-adoption after executor death, machine reboot, or lease expiry;
- no re-adoption of executions whose root process exits while orphaned: the
  executor's normal exit-driven retirement proceeds independently of control
  recovery, their final output is lost as in R3, and retention of final output
  across control loss is R5 stream-ledger work;
- no re-adoption for POSIX/WSL, uncontrolled shells, or structured runtimes;
- no migration of R2 stdio executor instances: a v3 executor is always
  provisioned fresh, and pre-upgrade orphans reconcile under R3 rules;
- no cross-version re-adoption: a surviving executor whose helper or protocol
  version differs from the connecting host is never reconnected; its
  executions reconcile under R3 rules and re-adoption requires an exact
  version match.
