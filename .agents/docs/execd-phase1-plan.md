# Phase 1 prototype: `poracode-execd` controlled Windows terminals

This is the implementation plan for the first narrow execution-plane slice. It is a prototype substrate, not authorization to admit ordinary user workloads by default.

## Scope

In scope:

- local Windows x64/arm64 controlled terminal-presentation PTYs only;
- one experimental executor process per PTY execution, replacing the per-terminal Node broker plus separate job-owner pair on the selected path;
- spawn, bounded input, resize, pause/resume, ordered raw output, natural exit, close/kill, process-tree retirement, and disconnect-triggered retirement;
- admission-time backend selection with legacy fallback before the executor is spawned;
- TypeScript remains the terminal stream authority: incremental decoding, UTF-16 cursors, transcript retention, provider taps, replay, and persistence stay unchanged.

Out of scope for this prototype:

- durable execution leases across supervisor restart;
- re-adoption of live processes by a replacement control plane;
- multiple concurrent executions in one daemon;
- POSIX PTYs, WSL, shells that are not controlled executions, structured runtimes, MCP, and GUI execution;
- moving provider-specific parsing or durable host writes into Rust;
- default enablement or public user configuration.

A supervisor disconnect therefore means deterministic retirement in this prototype. It does not satisfy the final migration contract's re-adoption gate; that remains a later phase-1 milestone.

## Identity and lease model

Every execution is identified before the first process effect by four values minted in the supervisor:

- `controlEpoch`: a UUID identifying one supervisor process lifetime;
- `leaseId`: a UUID identifying this execution lease;
- `executionGeneration`: positive integer, initially `1` for this prototype;
- `streamGeneration`: positive integer, initially `1` for this prototype.

The supervisor also mints a 48-hex-character channel nonce and passes the nonce, lease ID, and control epoch as executor arguments: `poracode-execd --serve <nonce> <leaseId> <controlEpoch>`. Execution and stream generations are fixed at `1` in v1. The nonce is a private pipe-binding check, not a durable authorization grant.

Because this prototype has no restart re-adoption, generations are never incremented after admission. Fencing is therefore simple: exactly one control epoch may issue effects, and stdin EOF invalidates the lease. Durable epochs, renewal, re-adoption, and orphan reconciliation are required before user-session authority migration and are intentionally absent here.

## Executor process states

The executor has exactly one lease state machine:

```text
binding
  -> bound          authenticated ready frame sent; no process effect yet
  -> starting       valid start accepted; ConPTY/job/child creation underway
  -> running        child identity and initial dimensions published
  -> exited         child exit observed; final output drain in progress
  -> retiring       close, EOF, protocol failure, or exit drain complete
  -> retired        job-empty and pipe/process joins complete; process exits
```

Terminal failure is represented by a terminal `error` frame followed by `retiring`; there is no recovery inside the executor. `orphaned` is not an executable state in this prototype because no external reconciler exists. If retirement cannot be confirmed, the executor must not send `retired`, and the TypeScript adapter must keep the execution unconfirmed.

State rules:

1. `start` is valid only in `bound` and exactly once.
2. Input, resize, pause, resume, clear, and flow-control are valid only in `running` (clear is accepted as a no-op for compatibility).
3. `close` is valid in every post-bind state and is idempotent.
4. Natural exit does not retire the execution until the output reader reaches EOF and all captured output frames have been written.
5. stdin EOF or stdout failure retires the lease without accepting further input.
6. Protocol violations are fatal: sanitize and send one `error` frame when possible, retire, and exit nonzero.
7. The executor exits zero only after sending `retired`; otherwise it exits nonzero or is terminated by the kill-on-close job/parent pipe closure.

## Wire protocol v1

Transport is UTF-8 newline-delimited JSON over stdin/stdout. Each frame is bounded before allocation at 1 MiB; output payloads are base64 and normally no larger than 64 KiB encoded. stderr is reserved for sanitized diagnostics and is never terminal output.

Common frame fields:

```json
{
  "v": 1,
  "nonce": "48 lowercase hex characters",
  "leaseId": "uuid",
  "controlEpoch": "uuid",
  "executionGeneration": 1,
  "streamGeneration": 1,
  "type": "..."
}
```

The executor rejects missing, additional-version, mismatched-generation, malformed, oversized, or out-of-order frames.

Requests:

- `start`: command, args, cwd, environment, initial cols/rows. The environment is the already-sanitized supervisor launch environment. Paths and command semantics remain the caller's responsibility for this prototype.
- `input`: monotonically increasing `inputSeq` starting at 1 and base64 raw bytes. No retry after an ambiguous write; EOF/failure retires instead.
- `resize`: positive dimensions supported by ConPTY, currently 1..32767.
- `pause` / `resume`: stop or restart draining output. Already-captured bytes may still be emitted in order.
- `clear`: accepted as a no-op because the legacy node-pty path exposes no meaningful ConPTY clear operation.
- `close`: idempotent retirement request.

Replies:

- `ready`: executor version, protocol version, platform/arch, executor pid, boot UUID, and supported capability `windows-conpty-v1`.
- `started`: child pid, child creation-time ticks when available, actual cols/rows, and output byte cursor `0`.
- `output`: monotonically contiguous byte range `fromByte`/`toByte` plus base64 data. `toByte - fromByte` equals decoded byte length.
- `exited`: child exit code when observed. This frame is emitted only after final output frames.
- `retired`: confirmation that the job is empty and executor-owned process/pipe joins completed.
- `error`: stable code (`protocol`, `unsupported`, `launch`, `control`, `transport`, `retirement`) and a bounded sanitized detail string containing no argv, environment, or terminal bytes.

There are no input acknowledgements in v1; ordering is the pipe order and failure is fatal. This is sufficient because TypeScript never replays uncertain input in the prototype.

## Windows custody requirements

The executor must:

1. create one kernel Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` before ConPTY or child creation;
2. create the ConPTY and child using the Windows pseudo-console process-attribute path;
3. create the child suspended where the API permits, assign it to the job before resuming it, and close unused handles;
4. treat PID alone as insufficient identity; publish creation-time ticks or the strongest available process identity;
5. terminate job members on close/EOF/failure;
6. acknowledge retirement only after the job reports no active processes and executor-owned threads/pipes have joined or reached EOF;
7. never report retirement from supervisor process exit alone.

The prototype does not attempt to adopt foreign processes or reconcile pre-existing orphans.

## TypeScript adapter and admission boundary

Add an `ExecdWindowsPty` implementing `IPty` and `ManagedPtyCustody` with the same externally visible semantics as `WindowsPty`:

- construction is synchronous and cancellation-safe before child effects;
- `ready` resolves only after `started`;
- writes are bounded and startup input is queued;
- output bytes are decoded incrementally as UTF-8 in TypeScript before reaching existing stream authority;
- final output precedes the exit event;
- `exitConfirmed` is true only after executor retirement confirmation;
- close is idempotent and preserves unconfirmed custody on failure.

Admission is default-off and private:

```text
PORACODE_CONTROLLED_WINDOWS_EXECD=1
PORACODE_CONTROLLED_WINDOWS_EXECD_PATH=<explicit executable for development/tests>
```

Selection is sampled once when a new controlled native Windows PTY is admitted. With the opt-in unset, the factory uses the existing broker/job-owner path. With it set, an existing explicit development/test path takes precedence; otherwise the factory validates the staged host target. If staged validation fails, it validates and uses the legacy path before spawning the executor. Once executor startup begins, handshake or startup failure does not retry through the legacy path. Reconnects never change the backend of a live execution.

The executor is staged in Windows desktop and server artifacts, but this remains a default-off prototype, not production admission. Preparation validates the build host's exact `--hello` response with a five-second timeout. The other architecture can be cross-compiled, but only its custody, size, digest and native GUI PE structure are checked on that host; x64 cannot natively qualify arm64. Manifest version fields declare the expected contract and do not claim a per-target native handshake. Packaging checks every selected target's staged structure without requiring unavailable cross-target hardware. The runtime validates the selected executor's bounded version/capability/identity `ready` response before sending `start`; native behavior testing on each target, signatures/provenance, durable recovery and production admission policy remain separate work.

## Acceptance tests

Rust tests, Windows-only where required:

- protocol framing rejects oversized/malformed/mismatched nonce and generation frames;
- hello output exactly matches the version contract;
- state machine rejects duplicate start, pre-start input, and post-close input;
- real ConPTY can launch a bounded command, receive input, emit contiguous ordered output bytes, resize, and exit;
- close during startup and close while running retire the job tree;
- stdin EOF terminates a child tree and emits no false `retired` before job-empty confirmation.

TypeScript tests:

- adapter startup, cancellation, startup input replay, bounded input, resize reconciliation, output decoding across chunk boundaries, output-before-exit ordering, and idempotent close;
- protocol violation or executor exit marks the PTY failed without false retirement;
- factory selects legacy broker by default, selects an opted-in validated staged executor or explicit development path, and never falls back after executor startup;
- controlled WSL and non-Windows behavior remain unchanged;
- existing WindowsPty startup resize/flow-control race is either fixed in the shared contract or explicitly mirrored in the adapter tests.

Focused gates:

- `cargo test -p poracode-execd --locked` and clippy for the crate;
- focused Vitest coverage for the adapter/factory plus existing Windows PTY regression tests;
- touched-file lint/format and `bun run typecheck --force` before handoff.

## Prototype exit criteria

This milestone is complete when a default-off controlled Windows terminal can run through executor-owned ConPTY custody in a real Windows test, ordered raw bytes reach the unchanged TypeScript pipeline, retirement is confirmed through the kernel job, and failure never claims retirement without evidence. Staged packaging does not itself prove native behavior on both architectures. The executor remains experimental until durable leases, authenticated re-adoption, orphan reconciliation, provenance, and production admission policy exist.

## Binding review corrections for the first implementation slice

These corrections override earlier wording where they conflict:

1. **Atomic job membership is required.** The child must be created directly in the job with `PROC_THREAD_ATTRIBUTE_JOB_LIST` in the same `CreateProcessW` attribute list as `PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE`. Do not rely on create-suspended-then-assign; fail closed if the job-list attribute cannot be used. Executor, job, pipe, and protocol handles must not be inheritable except for handles intentionally passed to the pseudoconsole setup.
2. **Shutdown must not wait forever.** On close, stdin EOF, or fatal failure, initiate job termination and pseudoconsole closure while independently draining already captured output. The control input loop must remain observable during blocked output. Retirement is sent only when the job is empty and owned threads/pipes have finished. Add paused-exit, surviving-grandchild, and full-pipe/deadline tests where feasible.
3. **Retirement has two confirmations.** Before a start request reaches the executor, cancellation completes after executor process/stdio closure. After start is sent or may have been sent, the adapter requires both a valid `retired` frame and actual executor process/stdio closure before `closed`, `exitConfirmed`, or the public exit event. An executor that sends `retired` but remains running is unconfirmed.
4. **Environment sanitization is inherited.** The adapter must apply the same trusted launch sanitization as `WindowsPty`, including removal of the device workspace signing key. The executor child environment is only the sanitized launch environment; the executor process itself receives the existing trusted bootstrap environment pattern.
5. **Natural-exit races are harmless, not protocol errors.** Input/resize/pause/resume/clear frames already in flight when the root exits may be ignored during drain/retirement. The TypeScript adapter fences new effects after observing `exited`; it does not silently accept them. Natural ordering is `started -> output* -> exited`; cancellation/error paths may omit frames as documented by their tests.
6. **Admission qualification is explicit.** For a staged executor, preflight validates the declared inventory, file custody, size, digest and selected Windows GUI PE architecture. The trusted explicit development override checks path existence/file type. Once the executor process is spawned, version/capability mismatch or a missing bounded ready handshake fails that selected backend without legacy fallback. Legacy fallback must still validate all legacy artifacts. The ready handshake is bounded at five seconds.
7. **Large writes are split atomically at acceptance.** Plaintext input chunks are at most 64 KiB before base64 encoding. A write larger than one frame is split only after the adapter verifies that the complete write fits aggregate byte/chunk limits; otherwise no prefix is accepted. Aggregate input limits remain 4 MiB bytes and 4096 chunks.
8. **Flow control stays in TypeScript for this prototype.** There is no executor `flow-control` request. The adapter performs the same string XON/XOFF interception before UTF-8 conversion and reconciles pending dimensions/pause state after `started`; Buffer input bypasses that string-only check as in the current adapter.
9. **Creation-time ticks are decimal strings.** Do not truncate FILETIME precision through a JavaScript number.
10. **The milestone includes one real end-to-end Windows test** from factory/adaptor through the Rust executor and ConPTY, proving decoded output ordering and retirement. Mock-only TypeScript tests do not satisfy the prototype exit criterion.
