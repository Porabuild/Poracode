# Execd R5 implementation contract

This is the implementation contract for stream write-back continuity (slice
R5). It is subordinate to `execd-durable-recovery.md`, whose terminal
write-back dependency section this document operationalizes, and it extends
`execd-r4-protocol.md`: everything R4 specifies still applies unless this
document explicitly replaces it.

## Goal and non-goal

R5 makes stream generations survivable: a re-adopted execution continues the
same stream generation with byte-exact output continuity whenever the durable
evidence proves it, and falls back to explicit generation replacement (the R4
resync behavior) whenever it does not. Fabricated continuity remains forbidden
in both directions: neither missing nor duplicated bytes may ever be presented
as continuous output.

## Binding lead decisions for R5

1. **Versioned stream ledger in the host database.** A new ledger table
   records, per execution generation and stream generation: the contiguous
   committed raw-byte high-water mark and commit metadata. No decoder state is
   persisted anywhere (see decision 2): Every ledger update commits in the same SQLite transaction as
   the scrollback chunk append it describes, so the ledger can never claim
   durability the scrollback does not have, nor lose track of persisted
   output. Host schema migrates to v83 with pre-upgrade regression coverage.
2. **High-water commits only at complete UTF-8 sequence boundaries; no
   decoder state is persisted at all.** The committed high-water counts
   exactly the bytes whose decoding is fully represented in durable
   scrollback. A trailing incomplete UTF-8 sequence (0-3 bytes) stays below
   the high-water, so it is retransmitted on re-adoption and completed by a
   fresh decoder exactly as the original stream would have decoded it -
   UTF-8 decode state is fully determined by the pending bytes themselves,
   and retransmission carries them. This survives the death of whatever
   process holds the incremental decoder without any cross-process decoder
   state plumbing, at the cost of retransmitting at most three bytes that
   never produced output. UTF-16 surrogate joining likewise needs no state:
   emitted units, including lone halves, are already persisted in scrollback
   exactly as emitted, and later units join them at the string level. The
   byte-position-to-decode-boundary correspondence is stream-authority
   metadata carried with output into host persistence, so the ledger commit
   knows the exact byte offset its UTF-16 units decode through.
3. **Acknowledgements derive from durability commits, never from receipt.**
   After each ledger commit the host sends one `output-ack` control frame
   carrying the committed byte high-water per execution. The executor
   releases retained bytes only below an acknowledged high-water. A lost
   acknowledgement permits retransmission, never release: disconnect,
   expiry, silence, or a new stream generation is not an acknowledgement.
4. **Retention is continuous, with strict backpressure; nothing retires for
   buffer exhaustion.** The executor retains all unacknowledged output from
   the first byte, while connected as well as while orphaned. When a ring
   reaches capacity the executor suspends ConPTY reads; the child blocks on
   a full kernel buffer exactly as it would against a slow terminal. This is
   a deliberate refinement of the write-back dependency's retire-at-cap
   rule: that rule governs designs where exhaustion could otherwise fabricate
   continuity. With strict read suspension the exhausted state is a stable,
   honest blocked state - strictly safer than retiring live work - and
   overwrite-oldest is forbidden precisely because it would silently destroy
   the continuity R5 exists to prove. Orphaned blocked executions still
   retire at lease expiry through the normal path.
5. **Exact replay by construction, not deduplication.** The `readopt`
   request carries the host ledger high-water H. The executor replies
   `readopted` with its retained range `[F, T)`. Continuity is preserved if
   and only if `F <= H` and the generation identity matches; the executor
   then replays exactly `[H, T)` before live output, so no overlap or gap
   can exist at the seam. `F > H` means bytes the executor already released
   are missing from the host - the only producer of that state is a host
   database rollback behind acknowledged bytes - and forces generation
   replacement. The replay content is identical in both outcomes: `[H, T)`
   is always exactly the output the host does not durably have. The two
   outcomes differ only in generation continuity: preservation keeps the
   stream generation and renderers observe nothing at all, while
   replacement mints a fresh generation UUID and keeps every R4 resync
   behavior (scrollback as history, live-state reset, localized banner,
   typeahead discard).
6. **Decode-boundary positions come from a forward-scanning state machine,
   never backward window analysis or decoder introspection.** The
   supervisor-side stream authority tracks the cumulative byte position of
   every output frame and advances an incremental scan of positions where
   the decoder state is empty. Backward analysis from the tail bytes is
   unsound: interruption chains - a lead byte flushing a previously held
   sequence, as in a run of `c2` bytes - mean a hold-run start is not itself
   a clean boundary, and a pathological pure-lead stream has no interior
   clean boundary at all, so naive cutting there would silently lose
   replacement characters on replay. The forward scan reproduces the
   one-pass decode byte-exactly because it mirrors the decoder's own
   hold/flush decisions; empirical probing confirmed Node holds incomplete
   sequences purely by bit pattern, including out-of-range leads and
   constraint-violating prefixes. Correctness is proven by the continuity
   invariant itself - for
   every fixture byte sequence and every split point, decoding `[0, H)` and
   then `[H, end)` with fresh decoders must produce exactly the units of the
   one-pass decode - run against the existing invalid/overlong/surrogate/
   incomplete fixture corpus, not by matching Node internals. The computed
   byte position rides with output events through batching into host
   persistence as stream-authority metadata; the batched event carries the
   final chunk's position.
7. **Exited-while-orphaned executions keep their final output.** The
   executor completes exit-driven retirement internally but retains the
   final output range, exit code, and retirement proof under the same
   acknowledgement discipline. The barrier inventory reports them as
   final-record items; the host collects the bytes into the stream as
   ordinary output continuity, records exit and retirement in the journal,
   and acknowledges, after which the executor releases the record.
8. **Wire version bumps to service protocol v4 / helper 0.4.0.** The new
   frames (`output-ack`, extended `readopt`/`readopted`, final-record
   inventory classification and collection) are additive, but cross-version
   re-adoption remains forbidden, so the honest expression is a version
   bump with pre-upgrade regression tests pinning v3 shapes. A v3 survivor
   is never mated with a v4 host; its executions reconcile under R3 rules.
   A new capability `stream-writeback-v1` is advertised in addition, so
   future partial deployments fail closed rather than silently.

## Ledger schema sketch

One row per `(executionGenerationId, streamGenerationId)` pair:

- `committedHighWaterByte`: contiguous bytes whose decoding is durably
  represented in scrollback, starting from byte zero of the generation and
  always ending at a complete UTF-8 sequence boundary;
- `commitSeq`: monotonically increasing per row, for audit and rollback
  detection;
- execution identity columns mirroring the custody claim so journal
  reconciliation can join without ambiguity.

The ledger is written only inside the scrollback persistence transaction.
Rows are created lazily on the first commit of a generation and deleted when
the execution retires proven-complete or the generation is replaced after
the replacement generation's first commit.

## Re-adoption continuity decision matrix

At commit time the host knows its ledger high-water `H`; the executor's
`readopted` reply reports `[F, T)` and the disconnect byte `D`:

- `F <= H`, stream generation matches the ledger row, executor identity
  exact: **preserved** - replay `[H, T)` continues the generation;
  renderers see no boundary at all;
- `F > H` (host rollback behind acknowledged bytes), missing ledger row for
  a pre-upgrade execution, executor uncertainty, or any identity mismatch:
  **replaced** - fresh stream generation, full R4 resync semantics;
- executor restarted or custody lost: no re-adoption at all, R3 rules.

## What R5 does not do

- no continuity across executor death or machine reboot: kernel custody is
  gone, R3 reconciliation still owns those cases;
- no input replay or input durability: typeahead across a disconnect is
  still discarded at any boundary, preserved or replaced;
- no continuity for POSIX/WSL executions, uncontrolled shells, or structured
  runtimes;
- no renderer-owned durability: clients still re-render from host scrollback
  on reconnect, and preserved continuity is invisible to them by design;
- no public user configuration of retention budgets or continuity behavior.

## Acceptance additions

Fault-injection coverage beyond the R3/R4 matrix must prove:

- lost acknowledgement: executor never releases without one, re-adoption
  replay starts exactly at `H` with zero overlap and zero gap;
- host database rollback behind released bytes: detected as `F > H`,
  generation replaced, resync banner shown, no fabricated bytes;
- ring exhaustion while connected: reads suspend, no overwrite, no lost
  bytes, resume drains in order;
- orphan with full ring at re-adoption: continuity still provable because
  suspension prevented overwrite;
- exited-while-orphaned: final bytes and exit code collected byte-exactly,
  journal records retirement proof, executor releases only after
  acknowledgement;
- Unicode continuity fixtures: re-adoption seams placed at every offset of
  multi-byte UTF-8 sequences, split surrogate pairs, incomplete sequences at
  the disconnect byte, and invalid-byte replacement boundaries all decode
  byte-exactly as one continuous stream;
- pre-upgrade regression: v3 frame shapes remain exactly as pinned, and a
  v3 inventory/handshake is refused by a v4 host without control effects.
