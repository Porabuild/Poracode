# Wave 3B runtime libraries

The owner of a host data root holds custody and embeds the supervisor. Desktop
and standalone hosts both use this boundary. Clients can disconnect, inspect a
snapshot and reconnect without becoming writers. Wave 3B leaves the shipping
Rust host, PTY executor and Node SDK sidecar in place. The Blood libraries are
the in-process interface for the Wave 4 owner. Each module below owns a
single part of that interface. The verifier rejects a Blood source file
above 600 lines.

## Foundations

The table uses filenames without their `.blood` suffix. The package name is
the directory name with hyphens changed to underscores unless shown.

| Package         | File boundaries                                                                                                                                                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `custody`       | `identity` gives each fence, execution, executor and grant a different fixed-width type.                                                                                                                                                                                    |
| `json-fields`   | `selectors` compiles the path trie. `skip` checks ignored subtrees. `stream` and `tokens` project paged records without holding skipped bodies.                                                                                                                             |
| `framing`       | `codec` owns the five-byte header and JSON and PTY byte layouts. `decoder` lends payload views and compacts consumed prefixes.                                                                                                                                              |
| `hello`         | `launch` snapshots private inputs. `catalog`, `manifest` and `validation` check installed images. `probe`, `inventory` and `selection` handle startup and fallback. File digests use `oscrypto`. The shared child and stream libraries run probes and normalize identities. |
| `hook-contract` | `intent`, `envelope` and `validate` own version negotiation, state changes and routing.                                                                                                                                                                                     |
| `paths`         | `components` validates names, `resolve` walks links, `handles` separates portable paths from native directory listings, and `mutations` implements fenced filesystem operations. `native` binds POSIX and NT primitives.                                                    |
| `watch`         | `filter` and `folders` select coverage. `watcher` binds `darwin`, `linux` or `windows` and `notifications`. Poll events, follow changes and re-register after loss. Both path and watch policy use the common wire noise filters.                                           |
| `terminal`      | `cursor` preserves split UTF-8 input and UTF-16 offsets. `ansi` and `osc` parse control sequences. `rules` and `rule_scan` reuse the executor's matching tables. `linux_session` owns session retirement checks.                                                            |
| `forge-http`    | `request`, `proxy` and `roots` define policy. `exchange` uses the approved system curl backend and bounds compressed and decoded bytes. `response`, `stdio` and `main` encode replies and the Linux CLI.                                                                    |

## Embedded supervisor

| Directory under `supervisor/`              | Ownership                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `streams`                                  | `lines` and `utf8` handle bounded reads. A split line can be wrapped in its outgoing envelope without another copy. `notifications` decides which validated messages can be forwarded unchanged. `rpc`, `fields`, `normalize` and `exchange` construct and move envelopes. `waiters` routes out-of-band replies. `backlog` charges bytes and count for retained notifications.                                                                             |
| `core` (package `supervisor`)              | `admission` alone mints an execution spec. `session_registry` checks generations. `event_buffer`, `event_limits` and `event_size` enforce per-thread and global limits before transferring ownership. `fanout` shares one immutable batch between independently bounded subscriber queues. `hook_coordinator` applies the hook contract. `acp_manifest` and `dispatcher` validate launch plans.                                                            |
| `skills`, `tool-filter`                    | `scanner` and `frontmatter` inspect bounded skill files through `paths`. `policy` evaluates MCP tool access.                                                                                                                                                                                                                                                                                                                                               |
| `subagents`, `workflow`                    | `registry`, `runs` and `transcript` retain child state. `validation`, `graph` and `execution` validate scopes, select ready stages and propagate failures.                                                                                                                                                                                                                                                                                                 |
| `sidecar`                                  | `lifecycle` owns idle and drain transitions. `requests`, `request_writer`, `events`, `fields`, `tags` and `usage` own protocol v6.                                                                                                                                                                                                                                                                                                                         |
| `child` (package `provider_child`)         | `child` owns one process group or Windows job until retirement. `pipes` supports partial writes. `environment` merges validated keys in sorted order before launch. `native` binds the platform code and `ready` waits for the pipes, the host and the exit event together. `launch_posix.c` starts the admitted executable without unrelated descriptors. `windows` and `job.c` preserve full exit status and keep blocked children off the service loop. |
| `acp`, `acp-process`                       | `rpc`, `envelopes`, `legacy` and `transport` handle wire compatibility. `client`, `requests`, `responses`, `inbound`, `updates` and `handler` own the session. Typed content, MCP, launch, capability and diagnostic files stay independent. The optional process package supplies `owner` and `pump`.                                                                                                                                                     |
| `transport` (package `provider_transport`) | `adapter` defines the typed protocol hooks and launch policy. `host`, `envelopes` and `session` handle versioned frames and backpressure. `launch`, `process`, `pump`, `lifecycle` and `errors` manage a single child. `wait` selects the events worth waking for. `storage` releases oversized idle buffers. `stdio` and `output` drive the independent framed endpoint. The ACP terminal uses this transport in raw mode.                                |
| `providers/registry`, `providers/router`   | The registry supplies lane profiles. The router binds a mode to an adapter and forwards typed operations. Wire parsing stays in the corresponding package.                                                                                                                                                                                                                                                                                                 |

The owner provides `watch.Live` at its entry point together with
`watch.Inotify`, `paths.Native` and the filesystem. The registration layer
keeps directory coverage testable without replacing the platform reader.

The dispatcher stores one immutable registration per provider.
`ProviderRuntimeDispatcher.route` lends the lane, manifest and instance id
for a single decision without allocating. `resolve` returns the owned
plan used when launching or keeping a snapshot.

The host drives `Running.poll` without blocking, consumes `output` before the
next turn and calls `close` on every exit. The owner assigns unique RPC ids
for the life of each process. Each transport tracks its own replies.
Cancellation and expiry suppress unstarted requests. A partially written
line must finish before the next one. A receipt releases the write ID even
when the adapter handled an expired request locally. Once the queue is
empty, the child can receive EOF while the host still holds output.

An idle framed endpoint has no polling timer. It sleeps until input, output,
child exit or a deadline. A host with many transports keeps calling
`Running.poll` and can use `Running.wait_ready` and `next_deadline` when one
child is all it waits for. Buffers above 256 KiB are released after 500 ms
without progress. Partial lines, incomplete frames and unsent output are
never released.

On macOS and Linux the transport launcher (`StreamChild`) resolves a bare
program name in the provider's own `PATH` and working directory, never the
owner's. Windows leaves the lookup to `CreateProcessW`, which uses the owner's. Only descriptors 0, 1 and
2 reach the child. A wrapper script without an interpreter line runs through
`/bin/sh`, as `execvp` would do.

The direct ACP owner receives only the admitted environment. The framed
service uses an isolated environment for one-shot commands and ACP terminals.

## Provider boundaries

| Adapter               | Files responsible for protocol behavior                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `antigravity`, `grok` | Launch configuration and ACP compatibility, plus `antigravity/version` for the installed binary check.                                                                                                                         |
| `claude_stream`       | `assistant`, `frames`, `permissions`, `client` and `exchange` parse stream JSON and resolve controls.                                                                                                                          |
| `codex`               | `channels` owns pending input and cancellation. `envelope`, `notifications`, `params` and `transport` define the wire. `client`, `responses`, `inbound`, `turn`, `history`, `handler` and `errors` drive requests and retries. |
| `devin`               | `frames`, `requests`, `responses` and `updates` parse the session. `buffer`, `client` and `errors` handle retained notifications and completion.                                                                               |
| `muse`                | `rpc` and `transport` correlate MSP commands. `envelope`, `commands`, `events`, `item` and `models` normalize payloads. `client`, `session`, `turn`, `replies`, `completion` and `errors` drive the conversation.              |
| `opencode`            | `socket`, `client`, `response`, `lines`, `chunks` and `sse` own HTTP streaming. `sessions`, `prompts`, `catalog`, `replies` and `rollback` implement requests.                                                                 |
| `pi`                  | `rpc` and `transport` correlate wrapped commands. `client`, `commands`, `events`, `run` and `errors` drive the JSONL client.                                                                                                   |

## Bounded behavior

- Keep application-level RPC ids unique until the connection closes. A
  late reply cannot be distinguished from a new call with the same id.
  Out-of-band ids and retained replies share 16,384 slots and one maximum
  line of storage. A failed registration stops dispatch. A recipient can
  consume an explicit size error and release its reservation. At ACP EOF,
  pending waiters retire and delivered replies remain charged until taken.
  Cancelled extensions consume one of the 1,024 extension slots until a
  late reply or connection close releases it.
- Deferred provider messages use a byte limit of 64 MiB plus 64 KiB in
  addition to the message count. Input that exhausts this budget fails
  explicitly, including during control calls. Rust permits larger aggregate
  queues. The transport stops reading child output under host backpressure
  while continuing to process deadlines and shutdown. A final relay with
  no write progress for three seconds retires with an output failure.
  After a nonterminal leader exits, a silent inherited pipe has three
  seconds to close while the host is reading. For a timed command, the
  later of exit or the command deadline also starts a three-second limit
  on active output. Terminals can keep their inherited streams.
- History traversal bounds cursor count and retained bytes. Codex accepts
  1,024 cursors. OpenCode accepts 16,384 cursors and at most 16 MiB of
  cursor text. Its HTTP client requires loopback and rejects line breaks in
  authorization fields.
- Muse defaults to Rust's numeric-only matching for retired requests.
  `with_abandoned_reply_ids` also supports canonical decimal strings. The
  caller may explicitly reset the handshake with `reset_after_timeout` when
  reinitializing after an expired handshake. Each turn retains at most
  4,096 distinct steer and echo ids within one line budget. The 256 most
  recent sent commands share a separate line budget and evict oldest first.

## Embedding

`verification/workspace.py` exports `stage_runtime(work, owner)`. Pass an
empty directory outside the checkout and the package directory of the
in-process owner. The returned workspace contains only that owner, the 30
runtime packages and four shared helper packages. The smoke check stages
`contracts/owner` as a consumer and runs it against that exact layout.
`provider_child` has no supervisor dependencies. Both `hello` and the
supervisor import its platform process primitives.

The deployable helper workspace and lock stay separate. Its copy step
includes only top-level helper members and its existing receipts cover
those inputs. The nested manifest supplies the complete qualification
workspace after staging. No host needs a differential executable.

## Build and verification

Use `node scripts/heavy-run-gate.mjs -- python3 blood-helpers/scripts/verify_supervisor_crates.py`
from the repository root. Add `--group base` for a focused run, `--mutate`
to require named assertion failures, `--resources PATH` for staged helpers,
`--cross` for macOS universal and foreign object generation, and `--bench`
for paired release measurements. `--inventory` only checks discovery.
`--smoke` links host binaries, exercises the isolated consumer and runs
live platform contracts. Linux compares both forge executables and
observes replacement worktrees through inotify. Windows waits for child
and descendant exit with process handles. A full receipt also needs `--c-headers` and
`--report`. See [the benchmark record](BENCHMARKS.md) for reproduction.

The test inventory includes 504 synchronous Rust test attributes and one
Tokio test. Nine are build-resource contracts. Every runtime mapping needs
a passing named guard, a failing assertion with the assigned production
mutation and a clean run after restoration. Portable cases stay distinct
from native Windows and Linux execution.

The [macOS receipt](evidence/darwin-arm64.json) covers 479 native Rust tests,
758 guarded Blood tests, 40 properties with 150 seeds each, 32 fuzz tests
with 250 inputs each and 9,519 paired comparisons. All 432 runtime
mutations and seven resource mutations were detected. Of 496 runtime
contracts, 472 ran on their native platform and 23 exercised portable
counterparts. The Windows probe and two loader cases require Windows.
The packaging workflow runs the OS-specific tests and their mutations on
the corresponding runners.

Blood 0.0.25 requires members under one root. `verification/workspace.py`
stages link-free copies of the packages with `common`, `crypto`, `tls` and
`process`. The executor regex sources are compiled in the terminal namespace.
The Windows job adapter uses the executor's existing argument and environment
encoder. The only fetched package is the capability-free
Brotli decoder pinned in `package.lock`. The compiler, cache and Cargo
artifacts live outside the source tree.

Runtime packages never depend on `probe`, `contracts`, `fuzz` or `bench`.
The reference drivers compile the original Rust libraries by path. The
Windows resource cases exercise build metadata separately. No wire version,
deployed artifact or persisted schema changes in Wave 3B.
