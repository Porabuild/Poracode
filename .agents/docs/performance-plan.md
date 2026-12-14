# Performance and Rust migration plan

Proposed 2026-12-10. Follows
[rust-migration-endgame.md](rust-migration-endgame.md). Phase 0 of this plan
amends [rust-migration.md](rust-migration.md),
[native-helpers.md](native-helpers.md), and `AGENTS.md`.

## Scope

- **In scope:** everything that runs in Node or Electron today except the user
  interface. That covers the backend host, the supervisor, provider runtimes,
  the standalone server and CLI, the relay, the SSH and WSL runtimes, every
  JavaScript side process, and the parts of the Electron main process that do
  not need Electron APIs. It also covers TypeScript fixes in the renderer and
  the main process, because that code stays.
- **Out of scope:** replacing the Electron UI with a GPUI client, the native iOS
  and Android clients, and the TUI.
- **Rule change:** `AGENTS.md` and `rust-migration.md` say provider adapters and
  stateful host and supervisor services stay TypeScript. This plan reverses
  that. Phase 0 updates both documents before any port starts.

## Summary

- **Nothing in the backend host needs Node.** It imports no JavaScript-only
  library, and none of its 405 procedures depends on one. All of it can move to
  Rust.
- **The supervisor core can move too.** The limits are in the provider layer.
  One integration is tied to a JavaScript SDK whose protocol is not visible (the
  Cursor SDK worker). Claude's SDK wraps a CLI protocol that Rust could speak.
  Every other provider uses an open protocol, and 13 of them share one ACP
  runtime that has an official Rust SDK.
- **About 39% of the Electron main process code can leave it.** The rest needs
  Electron APIs.
- **End state:** Electron runs only the UI. One Rust host process replaces the
  backend host, the supervisor, and the database read workers. Node starts only
  on demand, for the integrations listed under
  [Stays JavaScript on purpose](#stays-javascript-on-purpose).
- **Measured on current `master`:** a fresh app idles at 568 MB, and reaches
  1,420 MB after 30 minutes of sustained load. The backend host, the supervisor,
  and a database read worker account for 201 MB at idle and 359 MB under load.
- **The renderer is still the largest memory consumer, and its fixes are
  TypeScript.** Three retention defects are confirmed in the code, two of them
  also by benchmark.
- **Every phase ships alone and deletes what it replaces.** The rules below
  make that checkable.

## Program rules

### Nothing is left half-done

1. **The move-out tables are the ledger.** Every component in
   [What can leave Node and Electron](#what-can-leave-node-and-electron) has a
   final home and a phase. A phase is complete only when each of its rows has
   reached that home.
2. **Delete on land.** The change that makes a Rust implementation the default
   also deletes the TypeScript implementation, its fallback switch, and the
   tests that no longer apply. No opt-out environment variable survives the
   phase that introduced it. The existing ones (`PORACODE_RUST_MIGRATE`,
   `PORACODE_CONTROLLED_POSIX_EXECD`, `PORACODE_CONTROLLED_WINDOWS_EXECD`) are
   removed in Phases 3 and 4.
3. **No shipped target without its binaries.** A target ships only when every
   Rust artifact is qualified on it. After a phase closes there is no TypeScript
   fallback to select.
4. **Documents change with the code:** [versioning.md](versioning.md), the
   helper table in `native-helpers.md`, the host procedure inventory, and this
   plan.
5. **Each phase ends with a closure audit:** no crate without a dependent, no
   packaged binary that nothing launches, no rollout flag still referenced, no
   TypeScript module reachable only from tests, and no status claim in the docs
   that the code contradicts. Phase 0 adds a script for these checks.
6. **Stop rule.** An item whose problem does not reproduce in a benchmark is
   struck from the plan with a note. It is not implemented.

### Every item is proven, benchmarked, and manually tested

Each change carries, in its pull request:

1. **Reproduction.** A benchmark or scripted scenario that shows the problem on
   the commit before the change. It is committed as a perf test.
2. **Comparison.** The same benchmark after the change: before and after,
   median with minimum and maximum over at least five runs, with machine and
   commit. A Rust port also reports the TypeScript implementation against the
   Rust one on the same input, as `native-helpers.md` requires.
3. **Budget.** A threshold in the perf lane so the gain cannot regress
   unnoticed.
4. **Parity.** For a port, the existing TypeScript test scenarios run against
   the Rust binary, with shared fixtures.
5. **Manual test.** A managed session of the real app
   ([interactive-testing](../skills/interactive-testing/SKILL.md)), the
   standalone server with the web client, a paired remote client when the remote
   contract is touched, and a real provider run
   ([provider-chat-smoke](../skills/provider-chat-smoke/SKILL.md)) when provider
   behavior is touched. The smoke report and screenshots are cited.
6. **Compatibility.** The `versioning.md` audit, a pre-upgrade regression test,
   and the published N−1 upgrade check.

## Baseline on current master

Measured on 2026-12-10 at commit `f09ea220ae`, which equals `origin/master`, on
an Apple M5 Pro with 18 cores and 48 GiB running macOS 27.2. The app ran in
managed sessions, which use a development renderer build and compile the Rust
helpers unoptimized (H6, H8). `hostdb-writer` was not staged, so these sessions
used the TypeScript write path. Figures are `phys_footprint` in MB.

| Process                        | Real mode, 60 s | Real mode, 300 s | Real mode, peak | Mock, 300 s | After the full smoke suite | 60 s later |
| ------------------------------ | --------------- | ---------------- | --------------- | ----------- | -------------------------- | ---------- |
| Electron main                  | 69              | 67               | 104             | 67          | 85                         | 78         |
| Renderer, main window          | 135             | 137              | 248             | 137         | 357                        | 226        |
| Other renderers                | 0               | 0                | —               | 0           | 274 (three)                | 116 (one)  |
| GPU                            | 124             | 145              | 450             | 297         | 865                        | 297        |
| Network, audio, video services | 14              | 14               | 17              | 12          | 38                         | 36         |
| Backend host                   | 60              | 60               | 95              | 55          | 73                         | 74         |
| Supervisor                     | 88              | 88               | 166             | 82          | 102                        | 102        |
| Database read workers          | 72 (two)        | 53 (one)         | 54              | 53          | 95 (two)                   | 0          |
| `computer-use` (Rust)          | 4               | 4                | 4               | 3           | 3                          | 3          |
| **Total**                      | **566**         | **568**          |                 | **706**     | **1,892**                  | **932**    |

- **The Node processes cost 201 MB at idle:** backend host 60, supervisor 88,
  and a read worker 53. That is what the Rust host replaces. The idle `hostd`
  benchmark processes found on this machine sit at about 1 MB resident.
- **Read workers are processes, not threads.** Two exist at boot, none after a
  quiet minute, and a new one appears on the next read.
- **Boot in real mode:** the supervisor started at least 83 child processes in
  the first two minutes, 35 of them `node command-code`. Provider discovery
  took 20 s. A transient `opencode serve` reached 205 MB.
- **Paint:** first paint at 268 ms and first contentful paint at 408 ms after
  the renderer started.
- **Nothing climbs at idle.** Every long-lived process was flat within 2 MB
  from 120 s to 300 s. After the smoke suite the main-window renderer stayed
  89 MB above idle.
- **The full mock smoke suite exited 1:** MCP server checking was unavailable,
  the editor media check was unqualified, and one provider skill check failed.

### Under sustained load

The sustained qualification cell (`v2perf:qualify sustained`: eight terminal
producers, a structured GUI stream, and four clients for 30 minutes) passed on
this commit once the missing helpers were staged (H8). Input latency was 32 ms
at p95, all eight producers ran to the end, and the renderer was not lost. The
crash recorded in [BACKLOG.md](../../docs/BACKLOG.md) did not reproduce.

| Process                               | 1 min     | 5 min     | 10 min    | 20 min    | 30 min    | Peak |
| ------------------------------------- | --------- | --------- | --------- | --------- | --------- | ---- |
| Electron main                         | 72        | 73        | 74        | 76        | 78        | 118  |
| Renderer, main window                 | 320       | 329       | 391       | 440       | 478       | 573  |
| GPU                                   | 430       | 407       | 408       | 406       | 406       | 651  |
| Network service                       | 14        | 14        | 14        | 14        | 14        | 19   |
| Backend host                          | 82        | 103       | 132       | 135       | 137       | 144  |
| Supervisor                            | 91        | 105       | 119       | 145       | 144       | 170  |
| Database read worker                  | 75        | 76        | 77        | 79        | 78        | 110  |
| `execd --pty`, nine processes         | 16        | 16        | 16        | 16        | 16        | 16   |
| `git-helper` (two) and `computer-use` | 10        | 10        | 10        | 10        | 10        | —    |
| Workload shells                       | 55        | 55        | 56        | 58        | 59        | —    |
| **Total**                             | **1,165** | **1,187** | **1,295** | **1,378** | **1,420** |      |

- **The renderer grows about 2 MB per minute** under this load. Its V8 heap
  went from 224 MB to 386 MB with large collection swings, while its other
  allocations stayed flat.
- **The Node processes reach 359 MB:** backend host 137, supervisor 144, and a
  read worker 78. The two hosts level off after 10 to 15 minutes.
- **Rust is cheap here.** Nine `execd` processes total 16 MB, and the two
  `git-helper` processes about 3 MB each.
- **The cell does not exercise R1, R2, or R3.** No stream passes its cap, no
  background thread grows, and no sub-agent runs. Phase 0 adds those scenarios.
- **The cell did not measure the shipped write path,** because of the `VITEST`
  gate in H8.

Evidence is in `tmp/perf-baseline/20261210T220922Z-sustained2/`.

For reference, the installed production build from 2 December measured 1.65 GB
after 7.5 days of use: renderer 716 MB (peak 2,165), GPU 246 (peak 1,128), main
227, backend host 167 (peak 547), supervisor 166 (peak 430). Its renderer held
521 MB of V8 heap. In `footprint` output for Electron processes,
`App-Specific Tag 16` is the V8 heap and `App-Specific Tag 14` is Chromium's
PartitionAlloc.

Evidence is in `tmp/perf-baseline/20261210T212757Z/`; start with
`summary.json`.

## Benchmarks

Each benchmark imports the production module and runs on Node 26.15 (V8), in a
fresh process per repetition, at the commit above. Values are medians of at
least three repetitions. The scripts and per-repetition results are in
`tmp/perf-bench/`; `RESULTS.md` there has ranges and exact commands. Phase 0
moves them into tracked perf tests.

| ID  | What                            | Input                                                    | Before                                                                                        | Candidate fix                                                                                                                                                |
| --- | ------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R1  | Append to a stream past its cap | 8,000 deltas of 256 units on a 4.3M-unit stream          | 0.39 ms and 4.26M units allocated per delta. 0.54 ms for non-Latin-1 text                     | A 25% tail slack was slower, 0.43 ms: slicing the tail still copies the text. Skipping the slice took 0.0002 ms, but the copy then happens at the first read |
| R2  | Inactive-thread budget          | Six threads grown by 20 MB each through the real reducer | Estimate 19,428 bytes before and after. 121.9 MB retained. No thread evicted                  | A fresh measurement evicts three threads                                                                                                                     |
| R4  | Syntax highlight                | 100 KiB and 1 MiB of TypeScript                          | 201 ms and 1,937 ms, synchronous. 475 ms for the first highlight                              | —                                                                                                                                                            |
| R6  | Size estimate at admission      | One 256 KiB delta event                                  | 185 µs                                                                                        | A length bound takes 0.03 µs but over-counts ASCII about six times, so it needs calibration                                                                  |
| S1  | Claude cost scan                | This machine's logs: 526 files, 2.0 GiB                  | 159 ms, a 121 ms event-loop block, and 297 MiB of growth. 67 MB read. Result marked truncated | —                                                                                                                                                            |
| S3  | Git response framing            | One 20 MiB line in 64 KiB chunks                         | 450 ms and 531 MiB peak heap                                                                  | Chunk list: 19.5 ms and 41 MiB                                                                                                                               |
| B2  | Transfer import                 | 50 MiB of JSON, 9,677 items                              | Peak resident memory 6.8 times the JSON size. Heap 2.3 times                                  | —                                                                                                                                                            |
| B6  | Thread status change            | 1,000 and 10,000 threads                                 | 2.8 ms and 23.5 ms per change                                                                 | Single-row query: 0.03 ms and 0.15 ms                                                                                                                        |
| P1  | One hook event, end to end      | `PostToolUse` with a 2 KB payload                        | 76 ms through the shell wrapper and Node. 81 ms with Electron-as-Node                         | Floor for a native binary: 3.8 ms for a Rust helper, 2.3 ms for a bare spawn                                                                                 |
| P2  | Pre-launch checkpoint           | This repository, 13,300 tracked files                    | 1,695 ms in 8 processes. `add -A` alone is 1,329 ms                                           | Temporary index seeded from the real index: 552 ms against 2,463 ms in the same conditions, identical tree                                                   |
| M1  | Dock icon                       | An isolated Electron app                                 | 64 MB with the icon set, 26 MB without                                                        | 32 MB after clearing the icon                                                                                                                                |

Three results changed the plan:

- **R1's obvious fix does not work.** Cutting less often still copies the text
  on every delta. The fix has to stop reading the full text.
- **The existing hook perf test misses the cost.** `test:perf:cli-hook` passes
  at 1.2 ms per event because it excludes the forwarder process, where almost
  all of the 76 ms is spent.
- **The checkpoint has a cheap fix.** Most of its time is re-hashing files that
  have not changed.

## Findings

Evidence labels: **M** measured, **V** verified in the code by two independent
reads, **I** inventory estimate from one read.

### Renderer

Paths are under `src/renderer/` unless they start with `src/`.

| ID  | Problem                                                                                                                                                                                                                                                                                                 | Where                                                                                                                                  | Fix                                                                                                                 | Ev. |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --- |
| R1  | A stream past its cap is rebuilt in full on every delta. The cap is 256,000 head plus 4,000,000 tail UTF-16 units. Each later delta costs 0.39 ms and allocates a new string of about 4.26M units, twice the bytes for non-Latin-1 text. Below the cap an append costs under 0.001 ms.                  | `state/slices/runtimeStreamRetention.ts:86-98`                                                                                         | Keep the tail as chunks and give readers a bounded view. A tail slack alone was benchmarked and is slower           | M   |
| R2  | The memory budget for inactive threads reads stale sizes. The estimator caches by object identity and the reducer mutates each thread's item map in place, so the 16 MB per-thread and 64 MB total caps never see growth. In the benchmark six threads grew by 122 MB and the estimate stayed at 19 KB. | `state/inactiveRuntimeRetention.ts:13-21`, `state/browserMetadataCacheProjection.ts:34`, `state/slices/runtimeEventReducer.ts:190-203` | Keep a running byte total per thread in the reducer                                                                 | M   |
| R3  | While a sub-agent or workflow call is running, every item from the earliest live one to the end is kept and the 6 MB tail limit stops applying. A thread with a reader has no item cap either. Sub-agent rows stay live after the thread ends, and trimming waits for the next batch.                   | `state/runtimeWindowRetention.ts:168-169,270-304`, `state/chatRuntimePersister.ts:949-951`                                             | Keep live rows, their ancestors, and the bounded tail. Drop completed rows in between                               | V   |
| R4  | Syntax highlighting runs synchronously on the main thread with no size cap: 201 ms for 100 KiB and 1.9 s for 1 MiB. The cache key contains the full text and is rebuilt on every render.                                                                                                                | `components/thread/ChatPane/parts/items/CodeBlock.tsx:58-65`, `shikiClient.ts`                                                         | Size cap with a plain-text fallback, then a worker                                                                  | M   |
| R5  | An expanded running command strips ANSI codes from, and joins, its whole output (up to about 4.26M units) on every stream batch. Tool groups pass the full text to a viewport with no windowing.                                                                                                        | `CommandExecution.tsx:51-58`, `CommandOutputViewport.tsx:13`, `ToolCallGroup.tsx:794-811` (same directory as R4)                       | Render a bounded tail, strip incrementally                                                                          | V   |
| R6  | Per-event overhead. Each queued event is serialized once only to measure it, 185 µs for a 256 KiB delta. The window trim serializes every item payload again every 5 s or 400 items, for every thread in the batch. Each assistant delta scans the whole thread list.                                   | `state/runtimeEventQueue.ts:316`, `state/runtimeWindowRetention.ts:56,241`, `state/slices/runtimeEventReducer.ts:407`                  | Estimate without serializing, calibrated so admission does not change. Cache sizes per item. Add an id-to-index map | M   |
| R7  | Up to 8 hidden terminals stay mounted with 5,000 lines of scrollback each and keep parsing output. Each terminal thread also keeps a 500,000-unit transcript until the thread is removed, not when it is done or archived.                                                                              | `state/slices/paneCacheSlice.ts:27`, `components/terminal/XTermSurface.tsx:619`, `state/threadOutputStore.ts:36`                       | Pause writes while hidden, release on done and archive                                                              | V   |
| R8  | A streaming message re-runs whole-message string passes and block lexing up to 60 times per second. Only the changed block is re-rendered. This applies to rich messages under 65,536 characters.                                                                                                       | `components/thread/ChatPane/parts/items/ItemMarkdown.tsx:73-76`, `ItemMarkdownInner.tsx:236-250`                                       | Reveal at 15 to 20 Hz                                                                                               | V   |
| R9  | The diff cache keeps full old and new file text for 32 files. It is bounded by count, not bytes, and is never cleared when the review closes. Local sessions only.                                                                                                                                      | `views/GitReviewOverlay/parts/GitStackedDiff.tsx:58-81`                                                                                | Bound by bytes, drop source text once the diff is built, clear on close                                             | V   |
| R10 | The renderer starts through four serial awaits, then a dynamic import and draft recovery, before the first render.                                                                                                                                                                                      | `bootstrap.ts:91-155`, `main.tsx:212-218`                                                                                              | Import in parallel, recover drafts after first paint                                                                | V   |
| R11 | Blur layers over the transcript. Only the thread tool rail is always present; the rest are conditional.                                                                                                                                                                                                 | `styles.css:4224-4234`, `ThreadToolRail.tsx:51`                                                                                        | Measure first. Change only if a trace shows cost                                                                    | V   |

### Supervisor

Paths are under `src/supervisor/` unless they start with `packages/`.

| ID  | Problem                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Where                                                                                                                                      | Fix                                                       | Ev. |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- | --- |
| S1  | The Claude cost scan re-reads up to 64 MiB of logs into memory and parses them synchronously on each usage refresh (5 minutes by default). On this machine one scan blocks the event loop for 121 ms and grows the process by 297 MiB. It reads 67 MB of 2.0 GiB, so the estimate covers 3% of the 30 days. Its one-slot cache is keyed on every file's mtime, so an active Claude session always invalidates it. It runs only when `showEstimatedCost` is on, which is off by default. | `runtime/usageCostScanner.ts:19,84-118`, `packages/agents-usage/src/cost.ts:51-70`                                                         | Rust streaming scanner with a per-file offset cache       | M   |
| S2  | Output of an agent terminal thread is copied about 8 times and scanned twice more per chunk. `execd` sends JSON lines with base64 data. The supervisor decodes, checks for duplicate keys, re-encodes to compare, batches, and serializes again as JSON for IPC. This is the default path on macOS and Linux.                                                                                                                                                                           | `pty/execdExecutorService.ts:818`, `src/shared/contracts/execd.ts:531-547`, `pty/execdWindowsPty.ts:429-431`, `supervisorIpcSender.ts:456` | Binary frames from `execd` (Phase 4)                      | V   |
| S3  | Git helper responses are framed with `buffer += chunk` followed by a search of the whole buffer. One 20 MiB line takes 450 ms and 531 MiB of heap; a chunk list takes 19.5 ms and 41 MiB. The cap is 50 MiB.                                                                                                                                                                                                                                                                            | `git/gitExecWorkerClient.ts:423-445`, `git/gitNativeHelperClient.ts:169-174`                                                               | Keep a chunk list and search only the new chunk           | M   |
| S4  | Every provider adapter loads at supervisor start: 19 static factory imports. `sharp` and the MCP SDK modules load eagerly too.                                                                                                                                                                                                                                                                                                                                                          | `agents/registry.ts`, `plugins/pluginArtwork.ts:6`, `supervisorRuntime.ts:136-146`                                                         | Provider boundary (Phase 6). Lazy `sharp` and MCP SDK now | V   |
| S5  | Sub-agent transcripts grow without a cap, and 256 settled runs per parent are kept until the parent closes. ACP terminal output is unbounded when the agent sets no limit.                                                                                                                                                                                                                                                                                                              | `crossagentMcp/SubagentTranscript.ts:65`, `crossagentMcp/SubagentRunManager.ts:55`, `agents/acp/sessionTerminal.ts:23`                     | Keep a tail after settle, add a default cap               | V   |
| S6  | Each structured runtime event is serialized three extra times in the supervisor to estimate its size, and twice more in the host write queue.                                                                                                                                                                                                                                                                                                                                           | `runtime/runtimeEventBuffer.ts:177,497,512`, `src/host/db/runtimeWriteQueue.ts:299`                                                        | Carry the size from the producer                          | V   |
| S7  | Structured runtime processes are spawned by Node directly and are outside `execd` custody.                                                                                                                                                                                                                                                                                                                                                                                              | `agents/acp/sharedProcess.ts`, `agents/base/processRuntime.ts`                                                                             | `execd` pipe custody (Phase 6)                            | V   |
| S8  | 188 `execGit` call sites each start a `git` process, through the helper's exec mode or directly.                                                                                                                                                                                                                                                                                                                                                                                        | `git/exec.ts:323`, `native/git-helper/src/exec_server.rs:400`                                                                              | libgit2 operations for the hot paths                      | V   |

### Backend host

Paths are under `src/host/` unless they start with `src/`.

| ID  | Problem                                                                                                                                                                                                                                                                                                                                                                  | Where                                                                                                                                                                              | Fix                                                                 | Ev. |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | --- |
| B1  | The storage plane is half-migrated. Rust `--serve` handles two runtime-event operations. Every other write uses the in-process better-sqlite3 handle, from the 25 writer modules in `inventory-write-surface.md`. Reads use that handle plus up to two forked Node processes. `writerHandoffExecutor.ts` has no production importer.                                     | `db/asyncWrites.ts:124,152`, `db/connection.ts:210-217`, `db/asyncReads.ts:15-19`                                                                                                  | Phase 3                                                             | M   |
| B2  | Thread transfer import holds the transcript several times: gunzip up to 256 MB, then a string, then `JSON.parse`, then a zod copy. Peak memory is 6.8 times the JSON size.                                                                                                                                                                                               | `threads/transfer/threadTransferService.ts:232-238`                                                                                                                                | Streaming import in Rust (Phase 2)                                  | M   |
| B3  | Whole transcripts are loaded into the host heap for handoff and MCP thread context, and trimmed to a budget only afterwards. Legacy bulk reads allow 64 MiB each, two at a time. Results cross IPC as object graphs.                                                                                                                                                     | `remote/server/threadHandoffContext.ts:101`, `app-controls/mcp/tools/threadContext.ts:112`, `db/asyncReads.ts:135`                                                                 | Apply the budget in the reader and return bytes (Phase 3)           | V   |
| B4  | The memory capture pass runs every 20 s. The first pass after enabling drains every old thread synchronously, and each pass scans all threads. It runs only when Memory is enabled, which is off by default.                                                                                                                                                             | `src/backend/BackendDurableServices.ts:767,783`, `memory/runtime.ts:456-472`                                                                                                       | Cap rows and bytes per pass                                         | V   |
| B5  | Fetched pull request review bundles are never released. A diff can be 50 MB, and nothing removes pull requests from the snapshot.                                                                                                                                                                                                                                        | `gitState/GitStateService.ts:703-760,1517`                                                                                                                                         | Release when the last interest ends                                 | V   |
| B6  | Every thread status change decodes the whole `threads` table to find one sort order: 23.5 ms per change at 10,000 threads, against 0.15 ms for a single-row query.                                                                                                                                                                                                       | `remote/server/threadStatePersistence.ts:116`                                                                                                                                      | Query the one row                                                   | M   |
| B7  | Buffers. The write queue allows 64 MiB counted as UTF-8 but held as objects. Two replay buffers keep each event as an object and as JSON, and re-sum every entry on each push. Each terminal chunk is encoded once per watching client. Scrollback recounts its pending string per append and rewrites a tail blob in a synchronous transaction per thread every 250 ms. | `db/runtimeWriteQueue.ts:130-135`, `remote/remoteAccessServerEvents.ts:361-366,719`, `remote/server/terminalScrollbackPersistence.ts:221`, `db/terminalScrollbackStore.ts:199-299` | Single representation now. The rest moves in Phases 4 and 5         | V   |
| B8  | An unexpected error on a host route returns a generic HTTP 500 and is logged nowhere. The sustained cell's refused shells left no trace in any log.                                                                                                                                                                                                                      | `remote/server/httpResponses.ts:243-249`                                                                                                                                           | Log the route and error on the host; the Rust host must do the same | V   |

### Electron main

| ID  | Problem                                                                                                                                                                                                                                               | Where                                                                             | Fix                                                                                             | Ev. |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | --- |
| M1  | The Dock icon refresh pins a 32 MB image buffer per call. Clearing the icon releases it.                                                                                                                                                              | `src/main/macDockIcon.ts:16-17`                                                   | Clear the override once the Dock has refreshed, or call it only on first launch after an update | M   |
| M2  | The tray reloads all projects and all threads into the main process on every thread write, including status events that change nothing. Nothing coalesces these, and refreshes can overlap. The menu uses two project fields and eight thread fields. | `src/main/desktopAppBackendHost.ts:278-283`, `src/host/db/projectsThreads.ts:331` | One bounded, debounced query for what the menu shows                                            | V   |
| M3  | The main process loads better-sqlite3, `electron-updater`, and the browser panel with its MCP tool modules at startup. The lease and fence need better-sqlite3 at boot.                                                                               | `src/main/main.ts:5,20-21,121-128`, `src/main/desktopAppReady.ts:19`              | Lazy updater and browser modules now. The lease and fence move in Phase 5                       | V   |

### Process spawns and startup

| ID  | Problem                                                                                                                                                                                                                                                                                                                       | Where                                                                                                             | Fix                                                                                                                                  | Ev. |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --- |
| P1  | Every hook event starts a Node process through a shell wrapper: 76 ms end to end, against a floor of about 4 ms for a native binary. On Windows the chain is `cmd`, `where`, PowerShell, then Node (not measured). Claude's default set has 12 events, including one after every tool call. Seven providers ship a forwarder. | `src/supervisor/agents/plugin/installerBase.ts:460-492`, `src/supervisor/agents/claude/plugin/install.ts:326-339` | Rust forwarder (Phase 2)                                                                                                             | M   |
| P2  | A file checkpoint is awaited before every thread launch. On this repository it takes 1.7 s in 8 `git` processes, because the temporary index starts without the real index's stat cache and `add -A` re-hashes every file.                                                                                                    | `src/supervisor/git/checkpointService.ts:259-270`, `src/renderer/actions/threadLaunchActions.ts:310`              | Seed the temporary index from the real index now: about 4 times faster with an identical tree. One `git-helper` operation in Phase 2 | M   |
| P3  | The main window waits for the backend process to initialize and for 8 state reads. The backend runs `hostdb-writer --hello` and `--migrate` with `spawnSync` on every boot, with no stamp to skip them. Two credential store processes run in series before that.                                                             | `src/main/desktopAppReady.ts:164`, `src/host/db/connection.ts:187-188`, `src/main/desktopAppShell.ts:405`         | Show the window from cached bounds, skip migrate on a matching stamp, one credential call                                            | V   |
| P4  | The supervisor serves cached provider status at once, then runs a full detection in the background on every start: a login shell plus about three probes per installed provider. In the real-mode baseline it started at least 83 child processes in two minutes, and discovery took 20 s.                                    | `src/supervisor/runtime/agentStatusService.ts:417-420,859,1030`                                                   | Skip probes when binary mtime and version are unchanged                                                                              | M   |
| P5  | Three MCP resolvers run in series before launch although they are independent. The later authorization, apps, and filter steps depend on each other and stay serial.                                                                                                                                                          | `src/supervisor/runtime/threadSession/spawnPipelineMcp.ts:340-373`                                                | Run the three resolvers together and keep the fence between them                                                                     | V   |

### Rust helpers and packaging

| ID  | Problem                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Where                                                                                                                                                            | Fix                                                                                                           | Ev. |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | --- |
| H1  | `git-helper` peaked at 200 MB in the live session and kept 176 MB of freed allocator regions mapped. It buffers up to 50 MB of `git` output, copies it to a string, then to a vector of strings, in up to 4 workers. It runs as three processes.                                                                                                                                                                                                                                                                                                   | `native/git-helper/src/git_exec.rs:14,179`, `search.rs:16-20`, `main.rs:24`                                                                                      | Stream the parse, sweep expired slots, return memory after bursts, merge the processes                        | M   |
| H2  | Built but not used. `hostd` is packaged and never launched. It implements 23 routes, 17 of the 136 in the inventory. Most `hostdb-writer` write operations have no production caller. Four stub crates (`framing`, `hello`, `custody`, `terminal`) have no dependents.                                                                                                                                                                                                                                                                             | `native/hostd/src/http.rs:910-920,1103-1193`, `scripts/build-desktop-artifact.mjs:442`                                                                           | Phases 3 to 5 use them or delete them                                                                         | V   |
| H3  | The standalone tarball stages only computer-use, mcp-relay, and git-helper, so servers run TypeScript migrations and synchronous writes.                                                                                                                                                                                                                                                                                                                                                                                                           | `.github/workflows/_server-artifact.yml:178-180`                                                                                                                 | Stage every helper (Phase 3)                                                                                  | V   |
| H4  | `rust-migration-endgame.md` says the writer handoff is live and that some MCP upstreams fall back to JavaScript. Neither matches the code.                                                                                                                                                                                                                                                                                                                                                                                                         | [rust-migration-endgame.md](rust-migration-endgame.md)                                                                                                           | Correct in Phase 0                                                                                            | V   |
| H5  | The desktop package ships the renderer twice: 68 MB of a 249 MB archive.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `scripts/prepare-desktop-cli.mjs:26`                                                                                                                             | One copy (Phase 7)                                                                                            | M   |
| H6  | The managed test session runs a development renderer build. There is no production performance lane.                                                                                                                                                                                                                                                                                                                                                                                                                                               | `.agents/skills/interactive-testing/references/launcher.md:25-26`                                                                                                | Production mode in Phase 0                                                                                    | V   |
| H7  | Node is installed or required where the app runs remotely. The standalone archive bundles Node 26. The SSH runtime uploads JavaScript and runs `npm install` on the remote. The original WSL bridge required Node 22. Static Linux helpers now serve WSL filesystem, command, watch and hook requests.                                                                                                                                                                                                                                             | `scripts/build-standalone-archive.mjs`, `src/shared/sshRemoteScripts.ts:105`, `native/wslexec/src/bridge.rs`                                                     | Static Rust binaries (Phase 7)                                                                                | V   |
| H8  | Test launches do not exercise what ships. The managed session copies `execd`, `credstore`, `hostdb-writer`, and `hostd` from the checkout only when they are already staged, and builds none of them. In a fresh worktree it had no `execd`, so no terminal could start and the sustained cell failed at setup; it passed once the helpers were staged by hand. The cell also starts the app with `VITEST` set, which skips the Rust writer. The full mock smoke suite exits 1 on current `master` in a fresh worktree, with three failing checks. | `.agents/skills/interactive-testing/scripts/smoke-runtime-build.mjs:75-104`, `src/supervisor/pty/execdPtySpawn.ts:332-336`, `src/backend/BackendHostCore.ts:295` | Build and stage every helper in the session, drop the `VITEST` inheritance, and get the suite green (Phase 0) | M   |

## What can leave Node and Electron

Line counts exclude tests and are inventory estimates. Sizes: S is a day or two,
M about a week, L two to four weeks, XL more than a month.

### Backend host: all of it

No part of `src/host` or `src/backend` needs Node. The only third-party
libraries are zod (schemas, re-expressed in serde), better-sqlite3, `ws`,
`sharp`, and `proper-lockfile`, each with a Rust equivalent. Model calls for
memory go through the supervisor.

The 405 procedures split into 244 that route to the supervisor, 35 database
reads and writes, 40 with host-owned state, and 86 that are Electron or
client-local and stay in the main process. None is bound to JavaScript.

| Area                                                                                 | Lines  | Kind       | Final home                       | Phase | Size |
| ------------------------------------------------------------------------------------ | ------ | ---------- | -------------------------------- | ----- | ---- |
| `host/db` runtime persistence: controller, write queue, items                        | 13,400 | Stateful   | `hostd`                          | 3, 5  | XL   |
| `host/db` other: tables, reads, schedules, memory store, migrations                  | 17,000 | Projection | `hostd`                          | 3     | L    |
| `host/db/shadow`                                                                     | 2,400  | Tooling    | Deleted                          | 3     | S    |
| `host/remote/server`: routes, replay, interest sets, history, image cards            | 24,800 | Stateful   | `hostd`                          | 5     | XL   |
| `host/remote` root: auth, pairing, mDNS, TLS, gateways                               | 11,000 | Stateful   | `hostd`                          | 5     | L    |
| `host/remote/push`, `environments`, `portForward`                                    | 5,500  | Stateful   | `hostd`                          | 5     | L    |
| `host/app-controls`: MCP ingress and tools                                           | 10,700 | Routing    | `hostd`                          | 5     | L    |
| `host/computer-use`, `host/browser`                                                  | 11,100 | Routing    | `hostd`                          | 5     | L    |
| `host/environments`, `ssh`, `devices`                                                | 11,000 | Stateful   | `hostd`                          | 5     | L    |
| `host/supervisor`: the supervisor bridge                                             | 3,200  | Bridge     | `hostd`, then deleted in Phase 6 | 5     | L    |
| `host/profile`, `gitState`, `prWatch`, `threads`, `schedules`, `memory`, attachments | 18,100 | Mixed      | `hostd`                          | 5     | L    |
| `backend` root: composition, durable services, admission                             | 6,400  | Stateful   | `hostd`                          | 5     | XL   |
| `backend/ownership`, `executionCustody`, `settings`, `quiesce`                       | 16,000 | Stateful   | `hostd`, `credstore`, `execd`    | 5     | L    |

### Supervisor core

| Area                                                                     | Lines  | Final home                       | Phase | Size |
| ------------------------------------------------------------------------ | ------ | -------------------------------- | ----- | ---- |
| Thread and session lifecycle: `threadSessionManager`, `threadSession/**` | 12,200 | `hostd` supervisor crate         | 6     | XL   |
| Output pipeline and PTY clients                                          | 3,300  | `execd`                          | 4     | L    |
| Runtime event buffer, router, spool, sub-agent registry                  | 1,300  | `hostd`                          | 6     | M    |
| Hook ingress and coordinator                                             | 1,000  | `hostd`                          | 6     | S    |
| Agent status and registry services                                       | 2,300  | `hostd`                          | 6     | M    |
| Usage service and credentials, plus `packages/agents-usage` (10,300)     | 14,500 | `hostd`, `credstore`             | 6     | L    |
| Composition root and IPC                                                 | 3,500  | Deleted when merged into `hostd` | 6     | L    |
| Git, GitHub, forges                                                      | 18,100 | `git-helper`, `hostd`            | 6     | L    |
| Project tree, file index, search, watcher clients                        | 3,300  | `git-helper`                     | 6     | M    |
| WSL clients and staging                                                  | 8,300  | `wslexec`, `wslfs`, `hostd`      | 7     | L    |
| MCP discovery, OAuth, probes, tool filter, apps                          | 5,100  | `mcp-relay`, `hostd`             | 6     | L    |
| Cross-agent runs and workflows                                           | 8,900  | `hostd`                          | 6     | L    |
| Skills and plugins                                                       | 5,400  | `hostd`                          | 6     | M    |
| LSP, speech client, one-shot generators, session import, diagnostics     | 6,700  | `hostd`                          | 6     | M    |
| Shared provider code: `agents/base`, registry, plugin installer          | 10,500 | `hostd`                          | 6     | M    |
| Shared ACP runtime: `agents/acp`                                         | 19,100 | Rust ACP client                  | 6     | XL   |

### Providers

| Class                   | Providers                                                                                                         | Lines  | Final home                            | Phase | Size |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------- | ----- | ---- |
| 1: shared ACP plus data | qwen, qoder, factory, fx, copilot, deepseek, commandcode, gemini, kimi, acp-generic, registry agents              | 16,500 | Manifests and the Rust ACP client     | 6     | L    |
| 2: open protocols       | codex (JSON-RPC app-server), opencode (HTTP and SSE), muse (MSP), pi (JSONL RPC), devin, antigravity, grok on ACP | 54,600 | Rust runtimes, one provider at a time | 6     | XL   |
| 3: JavaScript SDK       | claude (Agent SDK, 11,900), the Cursor SDK worker used by grok (9,100)                                            | 21,000 | On-demand Node sidecar                | 6     | M    |

Of the provider code, about 48,000 lines are structured runtimes and event
mapping, 7,600 detection, 6,200 usage and catalogs, 5,000 session-file parsers,
and 4,800 hook plugins.

### Electron main

Live traffic already bypasses the main process: the renderer talks to the host
over loopback HTTP and WebSocket. The main process relays only control calls.

| Area                                                                                                                                                            | Lines  | Final home                                      | Phase | Size |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------------------- | ----- | ---- |
| Browser logic: MCP ingress and tools, credential, history and bookmark stores, Chromium import                                                                  | 2,200  | `hostd`. Main keeps a page-operations interface | 7     | L    |
| Backend fork client, attach bootstrap, state store                                                                                                              | 1,660  | A small client of `hostd`                       | 5     | M    |
| Remote HTTP engine: pinned-TLS fetch in a utility process                                                                                                       | 1,140  | `hostd`                                         | 7     | M    |
| SSH environment worker and captured runtime                                                                                                                     | 1,360  | `hostd`                                         | 7     | M    |
| Windows job-object helper spawn                                                                                                                                 | 740    | `hostd` launcher                                | 7     | S    |
| CLI registration, keybindings, project directory and icons                                                                                                      | 780    | `hostd` procedures                              | 7     | S    |
| Thumbnails and attachment writes, usage-login probes                                                                                                            | 580    | `hostd`                                         | 7     | S    |
| Host-service composition and pass-through handlers                                                                                                              | 450    | Deleted with the TypeScript host                | 5     | S    |
| Windows, lifecycle, tray, notifications, shortcuts, dialogs, updater, protocols, `safeStorage` codec, webview page layer, computer-use overlay, crash reporting | 13,900 | Stays                                           | —     | —    |

### Server, CLI, and side processes

| Item                                                             | Lines  | Final home                                   | Phase | Size |
| ---------------------------------------------------------------- | ------ | -------------------------------------------- | ----- | ---- |
| Hook forwarders: 7 providers and a shared runtime                | 830    | `poracode-hook`                              | 2     | M    |
| Database read workers                                            | —      | Deleted                                      | 3     | —    |
| Headless composition and host-side admin operations              | 4,000  | Deleted with the TypeScript host             | 5     | —    |
| Relay host client                                                | 1,400  | `hostd`                                      | 5     | M    |
| CLI entry, parsing, run, status, logs, setup, admin commands     | 10,000 | One Rust `poracode` binary                   | 7     | L    |
| Owner lifecycle, TUI launcher, session export shell              | 1,400  | The same binary                              | 7     | S    |
| Service install, upgrade, doctor, backup, self-update, uninstall | 12,400 | The same binary                              | 7     | XL   |
| Relay server                                                     | 1,400  | Rust relay. Needs TLS and a WebSocket client | 7     | M    |
| WSL staging worker and in-distro bridge                          | 2,700  | `wslfs`, `wslexec`                           | 7     | L    |
| Chrome native-messaging host                                     | 430    | Rust                                         | 7     | S    |
| SSH remote runtime                                               | —      | Static Rust binary upload                    | 7     | L    |
| Desktop CLI runtime copy                                         | —      | Deleted                                      | 7     | S    |

### Stays JavaScript on purpose

This list is closed. Anything not on it is Rust when the plan ends.

- **The renderer, the preload script, and the Electron main shell.** They are
  the UI.
- **The Cursor SDK worker.** It runs the vendor's agent loop in JavaScript. It
  is already a separate process and starts only for such a thread.
- **The Claude runtime**, in the on-demand sidecar, unless the Phase 6 spike
  ports it.
- **Code that a vendor's own JavaScript runtime loads:** `commandCodeMcpMod`,
  `piMcpExtension`, the DeepSeek policy plugin, and OpenCode plugins. They ship
  as static files and never run in a Poracode process.
- **Device Hub.** It is the third-party `expo-device-hub` package and starts on
  demand.
- **The Chrome extension, the `npx poracode` shim, and the TUI.**
- **Build scripts, tests, and the website.**

## Decisions

These are bound here so that no phase starts with an open question.

1. **One Rust host process.** `poracode-hostd` becomes the host authority and
   absorbs the supervisor core as a separate crate. That crate is the only
   caller of `execd`'s spawn API, which keeps "only the supervisor runtime
   spawns agent processes" as a crate boundary. `execd` keeps process custody,
   so sessions survive a host restart. This removes the host-to-supervisor
   bridge, whose client alone is 2,958 lines.
2. **Strangler, not big bang.** Until the flip, `hostd` runs as a child of the
   TypeScript host and serves the surfaces delegated to it, as
   `hostdb-writer --serve` does today. The TypeScript host stays the single
   owner. Ownership changes once, in one fenced transfer, with the backup and
   integrity steps from the endgame document.
3. **Explicit transports first.** Both Node `fork` channels (main to host, host
   to supervisor) are replaced by a versioned framed protocol while both ends
   are still TypeScript. Rust then implements a protocol that is already
   proven.
4. **Provider boundary.** Classes 1 and 2 become declarative manifests plus
   Rust runtimes. Class 3 runs in an on-demand Node sidecar, which also hosts
   providers that are not yet ported. There is no embedded JavaScript engine:
   provider code uses Node's file, process, and native-module APIs, and a crash
   would take the host down.
5. **Status detection is data.** The hooks called per terminal chunk
   (`detectTerminalStatus`, the OSC handlers, `detectAutoResponse`) become
   regex and state tables evaluated in Rust. Nothing crosses a process boundary
   per chunk.
6. **The database writer runs inside `hostd`** after the flip. The endgame
   document's child-process decision anticipated this case.
7. **`git-helper` stays a separate process** for crash and memory isolation.
   Its three processes merge into one that exits when idle.
8. **Image cards may differ byte for byte** from the libvips output. Tests
   compare with a tolerance.
9. **Claude stays on the sidecar by default.** A Phase 6 spike speaks the CLI's
   stream-json control protocol from Rust. It replaces the sidecar only if it
   passes the provider smoke suite and the sidecar's measured footprint
   justifies owning the protocol. Either result is recorded and final.

## End state

| Process                                                                                     | Runtime  | Notes                                                 |
| ------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------------- |
| Electron main                                                                               | Electron | UI shell only                                         |
| Renderer                                                                                    | Electron | React                                                 |
| `poracode-hostd`                                                                            | Rust     | Host authority and supervisor core. One per data root |
| `poracode-execd`                                                                            | Rust     | Process, PTY, and pipe custody                        |
| `git-helper`, `mcp-relay`, `computer-use`, `credstore`, `poracode-hook`, `wslexec`, `wslfs` | Rust     | On demand                                             |
| Provider sidecar                                                                            | Node     | Only while a class 3 thread is live                   |

The standalone server is the same `poracode` binary with the web client assets.
It bundles no Node runtime. A remote machine or WSL distro receives a static
binary and needs no Node.

## Phases

### Phase 0: rules, ledger, and measurement (M)

1. Amend `AGENTS.md`, `rust-migration.md`, and `native-helpers.md` for the new
   scope. Correct the status claims in `rust-migration-endgame.md` (H4).
2. Move the benchmarks from `tmp/perf-bench/` into tracked perf tests with
   budgets, and add the missing ones: terminal output copies (S2), event
   serialization count (S6), transcript read peak (B3), scrollback flush (B7),
   boot trace (P3), and detection process count (P4).
3. Add a production renderer mode to the managed launcher (H6), memory budgets
   to `v2perf:qualify`, and timers for cold start and thread start.
4. Add a development-only memory report: per-process footprint, a renderer heap
   snapshot, and heap snapshots of the Node processes.
5. Build and stage every Rust helper in development and managed launches,
   optimized for performance runs. Start the app under the sustained cell
   without `VITEST`. Get the full mock smoke suite green in a fresh worktree
   (H8).
6. Add three scenarios to the sustained cell so it exercises R1, R2, and R3: a
   command stream past its cap, a background thread that keeps growing, and a
   long-running sub-agent.
7. Add the closure audit script.

Exit: the baseline tables reproduce from one command on a production build, and
the audit script runs in CI.

### Phase 1: TypeScript fixes (S each)

Only fixes to code that survives, or fixes too small to defer.

1. **Renderer retention:** R1, R2, R3. Then rerun the extended sustained cell.
2. **Renderer hot paths:** R4, R5, R6, R7, R8, R9, R10. R11 only if measured.
3. **Main process:** M1, M2, and the lazy imports in M3.
4. **Startup and launch:** P3, P4, P5, and the index seeding in P2.
5. **Backend host:** B4, B5, B6, B8, and the replay buffer in B7.
6. **Supervisor:** S3, S5, S6, and lazy `sharp` and MCP SDK loading.

Not fixed in TypeScript, because the code is replaced: B2, B3, S1, S2, S4, the
rest of B7, and P1.

Exit: under the extended sustained cell the renderer's V8 heap is flat over the
last 20 minutes, or its remaining growth has a named owner and a bound. It
grows 2 MB per minute today. Each fix has a budget.

### Phase 2: small Rust helpers (M each)

1. **`poracode-hook` (P1).** A provider-neutral forwarder: event name from
   `argv`, bounded stdin, a POST to the hook ingress with the existing timeout
   and retry, and a static stdout response where a provider needs one. The
   provider mapping (`intentFor`, `buildExtra`, `pickSessionId`) moves into
   declarative data in each provider folder. The installer writes the binary
   path as the hook command.
2. **Log scanner (S1).** A streaming JSONL aggregator with a per-file cache of
   path, mtime, size, and offset. It removes the 64 MiB cap. The provider
   supplies the field specification. It is the first slice of the usage port.
3. **Git checkpoint operation (P2)** in `git-helper`: one request instead of 8
   processes, reusing the real index's stat cache. It must keep the guarantee
   that the checkpoint is taken before the agent edits.
4. **Transfer import (B2)** next to the existing export.
5. **`git-helper` memory and process merge (H1).** Target a peak under 60 MB.

Exit: the seven `forward.mjs` files, the shell and PowerShell wrappers,
`usageCostScanner.ts`, and the TypeScript checkpoint and import paths are
deleted.

### Phase 3: storage plane (L)

1. Route the remaining write clusters through the Rust writer, one cluster at a
   time behind `writeParityHarness.ts`. Delete each TypeScript writer as its
   cluster lands.
2. Serve reads from Rust and return serialized bytes, with budgets applied in
   the reader (B3). Delete the Node read workers.
3. Stage `hostdb-writer` and `credstore` in the standalone tarball and add the
   linux-arm64 helpers (H3).

Exit: `src/host/db` holds no SQL, the read worker bundle is gone,
`PORACODE_RUST_MIGRATE` is gone, and `hostdb-shadow` is deleted. better-sqlite3
remains only for the lease and fence until Phase 5.

### Phase 4: terminal data plane (L)

This is step 2 of "Terminal stream and write-back" in `rust-migration.md`, with
its gates.

1. Length-prefixed binary frames between `execd` and its client. The `framing`
   crate gets its first dependent.
2. OSC extraction, ANSI stripping, and the status tables from decision 5 in
   `execd`.
3. Cursor and retention authority in `execd`, following
   [terminal-cursor-encoding.md](terminal-cursor-encoding.md). The supervisor
   stops keeping a transcript. Scrollback persistence becomes a writer
   operation fed by `execd`.
4. Windows custody on by default.

Exit: one copy of terminal output outside the renderer, both
`PORACODE_CONTROLLED_*` variables gone, and the `terminal` crate in use.

### Phase 5: the host (XL)

1. **Transports (decision 3).** Replace both `fork` channels with the framed
   protocol in TypeScript.
2. **Read surface.** `hostd` serves the 35 database procedures and the read
   routes, in shadow against TypeScript first.
3. **Supervisor bridge.** `hostd` speaks the framed supervisor protocol,
   including flow control and custody. It then serves the 244 routing
   procedures and the thread routes.
4. **Stateful services,** in order of coupling: auth, pairing, and push;
   settings; schedules, PR watch, and memory; environments, SSH, ports, and
   devices; the MCP ingresses; then runtime persistence, events, replay, and
   interest sets.
5. **Flip.** The main process and `poracode serve` start `hostd` as the owner.
   The lease and fence move with it.

Exit: `src/host`, `src/backend`, and the headless composition are deleted,
`backendHost.cjs` is no longer built, and better-sqlite3 is removed from
`package.json`.

### Phase 6: the supervisor and providers (XL)

1. **Provider boundary in TypeScript.** Split the Node supervisor into a core
   and a provider host along the adapter contract, first in one process, then
   in two. Status detectors become data (decision 5).
2. **Supervisor core in `hostd`.** Thread and session lifecycle, event buffers,
   hook ingress, detection, usage, skills, plugins, git, forges, MCP, and
   cross-agent runs. The Node provider host becomes a child of `hostd`.
3. **Structured processes under `execd`** (S7).
4. **ACP client and class 1 providers.** Use the official Rust SDK,
   `agent-client-protocol`, after vetting it under the dependency rules. The
   existing black-box fake agents test it unchanged.
5. **Class 2 providers,** one at a time, each with generated protocol types.
6. **Class 3.** The sidecar keeps the Cursor SDK worker. The Claude spike runs
   (decision 9).

Exit: `supervisor.cjs` is no longer built, no Node process runs at idle, and
`src/supervisor` holds only what the sidecar needs.

### Phase 7: edges (XL)

1. The main process: every row marked Phase 7 in its table.
2. One Rust `poracode` binary for the CLI, the owner lifecycle, and the service
   and upgrade commands.
3. The relay server.
4. The SSH remote runtime and the WSL bridge as static binaries (H7).
5. The Chrome native-messaging host.
6. Packaging: no bundled Node in the standalone archive, and one copy of the
   renderer in the desktop package (H5).

Exit: `src/server` is deleted, and no shipped artifact contains a Node runtime
other than Electron's.

### Phase 8: closure (M)

1. Run the closure audit across the repository.
2. Repeat every baseline and benchmark in this document and publish the
   comparison.
3. Check that the list under
   [Stays JavaScript on purpose](#stays-javascript-on-purpose) matches what
   ships.
4. Update `AGENTS.md`, `architecture.md`, and the provider checklist.

### Manual test matrix

| Phase | Desktop | Standalone and web | Paired remote and mobile      | Real provider              | Windows and WSL | SSH remote |
| ----- | ------- | ------------------ | ----------------------------- | -------------------------- | --------------- | ---------- |
| 1     | Yes     | Yes                | Mobile web for renderer fixes | No                         | No              | No         |
| 2     | Yes     | Yes                | No                            | Yes, every hooked provider | Yes             | No         |
| 3     | Yes     | Yes                | Yes                           | No                         | Yes             | Yes        |
| 4     | Yes     | Yes                | Yes                           | Terminal threads           | Yes             | Yes        |
| 5     | Yes     | Yes                | Yes, iOS and Android          | Yes                        | Yes             | Yes        |
| 6     | Yes     | Yes                | Yes                           | Yes, every provider        | Yes             | Yes        |
| 7     | Yes     | Yes                | Yes                           | Yes                        | Yes             | Yes        |

### File splits

Split only files that survive. Files that Phases 5 and 6 delete are not split.

| File                                                                      | Lines            | First extraction                                    |
| ------------------------------------------------------------------------- | ---------------- | --------------------------------------------------- |
| `src/shared/settings.ts`                                                  | 2,459            | The `migrate*` functions to `settingsMigrations.ts` |
| `src/renderer/state/sharedSettingsStore.ts`                               | 1,650            | Persistence and bridge functions                    |
| `src/renderer/components/thread/ThreadDraftView.tsx` and its two siblings | 5,325            | Hooks and sections into `parts/`                    |
| `src/renderer/components/composer/MentionInput.tsx`                       | 1,628            | Search and paste helpers                            |
| `src/renderer/components/terminal/XTermSurface.tsx`                       | 1,613            | Hydration, find, and resize hooks (with R7)         |
| `src/renderer/state/slices/threadSlice.ts`                                | 1,558            | Sub-slices (with R6)                                |
| `src/renderer/state/gitRefresh.ts`                                        | 1,438            | The PR prefetch cache                               |
| `src/renderer/views/SettingsOverlay/parts`                                | 7 files over 800 | By settings section                                 |

`src/supervisor/runtime/threadSession/spawnPipeline.ts` is the one exception:
Phase 6 step 1 needs its MCP resolvers and launch steps separated to draw the
provider boundary.

## Execution status

Ledger for branch `poracode/bright-yak-aa38674b`: 23 commits from
`f09ea220ae` to `d217298827`. Hashes:
`d86a37bbc1`, `d8c2736294`, `0c3a3fc646`, `553ce444fe`, `5dd4f19bd1`,
`b4b690cc44`, `781daa4a45`, `3a234e75c9`, `85e7e54562`, `58add98a38`,
`2fefe03e2a`, `7377b4dea9`, `ec5673852d`, `b031dfc73b`, `650ced50ba`,
`017d46a539`, `1b9a174686`, `880139e376`, `f0c3e112da`, `a994080635`,
`3b3a96f9e5`, `832db085c5`, `d217298827`.

The ledger below reflects the post-recovery cutover and `origin/master` merge
(`ff0ca4055b4` and `500d6137d70`). `poracode-hostd` owns the managed data root,
migrations, async DB reads/writes, and `host.*` operations while JS still
orchestrates the host/supervisor processes (`backendHost.cjs`, `supervisor.cjs`).
The last column tracks what remains before retiring those TypeScript services.

| Phase | Landed on this branch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Remaining before the Phase 8 deletion                                                                                                                                                                                                                                                                                   |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | Rules and scope docs; 16 tracked perf tests with budgets; production renderer mode; R1/R2/R3 retention drivers; fresh-worktree helper staging and 10/10 deterministic mock gates; `dev-memory-report`; closure audit in CI.                                                                                                                                                                                                                                                                                                                                                                                               | None for Phase 0. The perf lane is the measurement gate used below.                                                                                                                                                                                                                                                     |
| 1     | R1 chunked tail; R2 running byte ledger; R3 live-row drop; R4–R10 hot paths; M1–M3, P2–P5, B4–B8, and S3–S6 fixes; 18 UI monolith splits.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | R11 only if a trace shows cost. S6 misses its one-estimate budget by 0.04% in the full-scale lane.                                                                                                                                                                                                                      |
| 2     | `poracode-hook`; `poracode-usage-scanner` (`USAGE_SCANNER_PROTOCOL_VERSION = 2`, no JS scan fallback); libgit2 checkpoint RPC (`GIT_HELPER_PROTOCOL_VERSION = 6` / `0.8.0`); streaming transfer import; `git-helper` memory and idle-exit work.                                                                                                                                                                                                                                                                                                                                                                           | Seven provider hooks require Rust. WSL delivery still needs live qualification.                                                                                                                                                                                                                                         |
| 3     | 31/31 DB read routes (`asyncReads.ts`, `catalogReads.ts`) + all write clusters + `--chromium-import-stdio` (`ChromiumImportService.ts`) + `#1635` `project-icon-cache:v1` (`app_state` RPCs & `reader.rs`) in Rust; zero `getSqlite()` in production `BackendDesktopServices.ts`, `headlessRemoteComposition.ts`, `catalogReads.ts`, `projectsThreads.ts`; `databaseReadWorker.cjs`, `databaseReadWorkerPath`, `completedTurnPages.ts`, `historyReads.ts`, `legacyReadCharge.ts`, `runtimeInlineImageReads.ts`, and `PORACODE_RUST_MIGRATE` retired.                                                                      | `hostdb-shadow` cleanup and retiring remaining `better-sqlite3` runtime callers (`src/host/db/nativeBinding.ts` used by `connection.ts`, `ownership/{hostDataFence,hostImportDatabase,hostOwnerLease}.ts`, shadow oracle/exporter; and `src/server/{serverBackup,serverDoctorIo,serverUpgradeSchema}.ts`).              |
| 4     | `poracode-framing` binary PTY frames (`PORACODE_EXECD_BINARY_FRAMING=1` active in `ExecdExecutorService`); `poracode-terminal` UTF-16/OSC/ANSI/status tables in `execd`; pipe custody; 16 KiB PTY recovery cap; `execdPipeCustody.ts`, `nativeProcessRunner.ts`, `intentMap.ts`, and `PORACODE_CONTROLLED_*` gone.                                                                                                                                                                                                                                                                                                        | `ExecdExecutorService` / `ThreadSessionManager` orchestration remains in `supervisor.cjs`; older NDJSON reader remains fallback for older `execd` peers.                                                                                                                                                                |
| 5     | `poracode-hostd` (`--own-desktop-v2`, `--own-headless-v1`, `--managed-stdio-v2`, `--tls-probe-stdio`, `--shell-listeners-v1`, `--serve`) owns profile admission/custody, DB reads/writes, `host.*` routes (`host.{auth,route,listener,mdns,tls,push,settings,supervisor,upload,imagePreview,imageVariant,localImage,childMedia,audit,prWatch,tailscale}`), `#1623` parallel chunked upload v2 (`managed_upload.rs`: `MAX_PARALLEL_CHUNKS = 4`, single `Arc<File>`, positional I/O, idempotent duplicates, `429 attachment_upload_busy`), and pre-ticket Origin/Host admission (`managed_routes.rs` & `wsConnections.ts`). | JS orchestration remains in `backendHost.cjs` (`BackendHostCore.ts`, `RemoteAccessServer.ts`, `SettingsAuthority.ts`, `NativeSupervisor`) and the 5 `proper-lockfile` callers (`scripts/dev-runtime-watch.mjs`, `sentryEventLedger.ts`, `acpRegistry.ts`, `kimi/usageCredentials.ts`, `opencode/credentialJournal.ts`). |
| 6     | `poracode-supervisor` crate: ACP client, hook coordinator, event buffer, subagents, session registry, tool filter, skills scanner, workflow DAG; dispatcher resolving 10 Class 1 manifests, 7 Class 2 lanes, and 2 Class 3 sidecar providers; sidecar entry; `hostd` registry/routes.                                                                                                                                                                                                                                                                                                                                     | `supervisor.cjs` (`ThreadSessionManager`, `ExecdExecutorService`, `McpAppsService` & `McpOAuthRelay` via `NativeHttpListener`) is still production; structured processes are not under `execd` custody by default.                                                                                                      |
| 7     | `poracode-cli`; `poracode-relay`; `poracode-chrome-native-host`; `poracode-forge-http` (`linux-{x64,arm64}` WSL helper + shared `hostd` crate); `poracode-wslfs` (v2) & `poracode-wslexec` retiring `bridge.mjs`; dual-arch Windows helper packaging & `wslStagingWorker.cjs` `asarUnpack`; `verify-server-tarball-contents.mjs` enforcing multi-target helpers; H5 renderer de-duplication.                                                                                                                                                                                                                              | Full Node CLI and SSH/WSL worker orchestration (`wslStagingWorker.cjs`, `sshEnvironmentWorker.cjs`, `sshRuntimeBundle.cjs`) remain until standalone parity closes.                                                                                                                                                      |
| 8     | Managed daemon, native `credstore`/`hostdb-writer`/`hostd`/`usage-scanner`/`mcp-relay`/`execd` defaults, and post-merge doc sync (`500d6137d70`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Full-gate verification (Step 6) and cross-platform packaging/manual/VM QA (Step 7) pending before retiring `backendHost.cjs`, `supervisor.cjs`, and `better-sqlite3`.                                                                                                                                                   |

### Measured before/after

Measured on 2026-12-11 on the same Apple M5 Pro / macOS 27.2, with a sequential
full-scale run: `PORACODE_PERF_SCALE=full PORACODE_PERF_REPS=5 bunx vitest run
--configLoader runner --config vitest.perf.config.ts src/perf/
--no-file-parallelism`. Values are medians of five runs. "Before" is a
same-run legacy path where the test rebuilds one; otherwise it is the
2026-12-10 baseline in [Benchmarks](#benchmarks). 14 of 16 files passed.

| ID  | Workload                          | Before                                  | After                                     | Change                                    |
| --- | --------------------------------- | --------------------------------------- | ----------------------------------------- | ----------------------------------------- |
| R1  | 2,000 × 256-unit deltas past cap  | 0.276 ms/delta Latin-1; 0.824 two-byte  | 0.000955 ms; 0.00297 ms                   | 289×; 277×                                |
| R2  | 6 threads, 121.9 MB retained      | 19.4 KB estimate; 0 evicted             | 121.9 MB estimate; 3 evicted              | Estimate tracks retained bytes (1.00007×) |
| R4  | 100 KiB and 1 MiB TypeScript      | 201 ms; 1,937 ms synchronous            | 0.017 ms; 0.009 ms plain fallback         | >12,000× at 100 KiB                       |
| R6  | 256 KiB content delta             | 185 µs                                  | 2.37 µs                                   | 78×; 64 B is 0.373 → 0.429 µs             |
| B2  | 50 MiB JSON, 9,677 items          | 99.1 ms; 6.87× peak RSS                 | 178.9 ms; 0.090× helper peak RSS          | 76× less RSS; 1.81× slower wall           |
| B3  | 60 × 128 KiB, 600k-char budget    | 8.69 ms; 16.8 MB heap                   | 2.12 ms; 4.31 MB heap; 4 items returned   | 4.1× faster; 3.9× less heap               |
| B6  | 10,000 threads, one status change | 26.63 ms/call                           | 0.161 ms/call                             | 165×                                      |
| B7  | 4 KiB chunks                      | 0.038 ms append; 0.30 ms blocking flush | 0.128 ms append; 0.0068 ms flush          | Flush 44× faster; append 3.4× slower      |
| S1  | 64 files, 58 MB JSONL             | 328 ms cold                             | 268 ms cold; 94 ms warm incremental       | 1.22× cold; 3.5× warm; +2.05 MiB heap     |
| S2  | 80 × 64 KiB PTY frames            | 270 µs parse; 277 µs delivery           | 1.01 µs decode; 5.83 µs delivery          | 267×; 48×                                 |
| S3  | 20 MiB line, 64 KiB chunks        | 510 ms                                  | 21.7 ms                                   | 23×                                       |
| S6  | 1,000 × 4 KiB events              | 5 size serializations/event             | 1.0004 queue + 0.2 buffer estimates/event | Target ≤1 missed by 0.04%                 |
| P1  | 30 × `PostToolUse`, 2 KiB         | 76.6 ms sh → node                       | 3.25 ms Rust hook                         | 24×                                       |
| P2  | 200-file repository checkpoint    | 104.9 ms in 8 processes                 | 43.0 ms one helper request                | 2.4×; seeded path is 80.7 ms              |

Two full-scale checks failed and are not hidden by the table:

- **S6:** the queue estimator ran 1.0004 times per event, not ≤1. The excess is
  two calls across 5,000 events; the buffer is 0.2/event.
- **B7:** the Rust async scrollback append took 399–472 ms for 1,200 chunks
  (200 ms budget); dispatch itself was 0.02 ms. The synchronous path above
  passes.

B2 is slower in wall time because the helper process starts per import; its win
is memory. B7's per-chunk append is slower; its win is removing the blocking
flush. R4's "after" is the size cap plus plain-text fallback, not a faster
highlighter.

### Closure audit

`bun run closure:audit` reports:

```text
findings: 0 (0 allowlisted, 0 blocking)
Closure audit passed.
11/11 audit tests passed
```

`node scripts/rust-closure-audit.mjs --strict` reports the same
`0 allowlisted, 0 blocking`. The audit covers crates without dependents,
packaged binaries without launchers, retired rollout flags, test-only migration
modules, and doc status drift. Passing it proves there is no unlisted gap; it
does not prove the legacy owners are deleted.

### Cutover gate before Phase 8

1. **Ownership flip (landed in `hostd`, remaining JS orchestration to retire).**
   `poracode-hostd` (`--own-desktop-v2`, `--own-headless-v1`, `--managed-stdio-v2`,
   `--serve`) owns the profile/data fence, migrations, async DB reads/writes,
   upload v2 (`managed_upload.rs`), and `host.*` auth/route/listener decisions;
   complete cutover still needs end-to-end restart/reconnect/two-client
   qualification and retirement of the JS `backendHost.cjs` orchestration
   (`BackendHostCore.ts`, `RemoteAccessServer.ts`, `SettingsAuthority.ts`).
2. **Delete the remaining legacy JS modules.** Retire `src/host`,
   `src/backend`, `src/supervisor`, `src/server`, the `backendHost.cjs` and
   `supervisor.cjs` builds, `better-sqlite3` (`nativeBinding.ts` /
   `connection.ts` / `ownership/*` / shadow / `server{Backup,DoctorIo,UpgradeSchema}`),
   and `proper-lockfile` (`dev-runtime-watch.mjs`, `sentryEventLedger.ts`,
   `acpRegistry.ts`, `kimi/usageCredentials.ts`, `opencode/credentialJournal.ts`).
   (`databaseReadWorker.cjs`, `databaseReadWorkerPath`, `bridge.mjs`,
   `intentMap.ts`, `execdPipeCustody.ts`, `nativeProcessRunner.ts`, and the 4
   dead DB read modules are already deleted.)
3. **Close the fallbacks.** Qualify native hook delivery on the remaining
   remote targets and finish one-copy retention.
4. **Retire the Node supervisor.** Move structured processes to `execd`
   custody by default (`ExecdExecutorService` already runs with
   `PORACODE_EXECD_BINARY_FRAMING=1`) and keep the Node sidecar only for Class 3
   threads.
5. **Close the edges.** Remove Node CLI, WSL, and SSH fallbacks and
   ship no Node runtime in the standalone archive; keep one renderer copy.
6. **Qualify, then delete (pending Step 6–7).** Run the full local verification
   gate (`bun run verify`), cross-platform CI/packaging, and manual/VM QA across
   macOS, Windows x64/arm64, Linux x64/arm64, WSL, and SSH; only then run
   Phase 8's baseline rerun and delete the remaining legacy JS owners.

## Risks

- **Vendor churn.** Provider CLIs change monthly. TypeScript absorbs that today
  through regenerated types. Each Rust runtime needs the same generation step
  before it replaces anything.
- **The ownership flip.** It is the only step that can lose user data. It runs
  once, with a backup, an integrity check, and a refusal to restore over newer
  writes.
- **Test conversion.** About 470 test files under the provider folder call
  TypeScript functions directly. They become transcript-level tests against
  fixtures, which is work each port must budget.
- **Windows.** Named pipes, job objects, and the hook wrapper chain differ.
  Every phase qualifies there before it closes.
- **Two authorities.** The strangler in decision 2 exists to prevent it. A
  delegated surface never opens the database as an independent writer.
