# Rust cutover checkpoint, 2026-12-14

## Start here

Branch `poracode/native-host-default`, base `b04cce2543ce8ba667e3fbc4ff25468151826ba1`. User requested an immediate handoff with limited usage remaining. This is a WIP checkpoint. No PR or merge yet. Preserve this commit before further work. Fetch origin/master and inspect divergence without resetting. Read AGENTS.md, .agents/docs/performance-plan.md and rust-migration-endgame.md. Older status tables predate this work. Verify behavior at live call sites.

The original linked worktree and local branch disappeared during integration. No known backup. A replacement branch was reconstructed on the original base from recorded source edits. Exact equivalence to lost uncommitted work is unverified. There were failed intermediate patch applications and some missing imports, mocks and duplicate edits were repaired. Check remaining integration carefully. Temporary logs in tmp/review-dec12 on the recovery Mac are ignored and optional. Never publish recovery data, logs, local profiles or credentials. No need to replay recovery. Earlier CLI-adjacent edits were preserved. Leave CLI and OpenCode fork untouched going forward.

## Goal and constraints

Finish production Rust migration with native paths as defaults, no old backend fallback. Preserve existing user profiles, schema, credentials and functionality. UI and documented vendor SDK exceptions stay JS. No destructive resets, blanket cleanup or real-user migrations. User explicitly requested parallel independent agents with one coordinator for tests. Cap Vitest/Jest at --maxWorkers=3, Playwright --workers=2 and Cargo jobs at 4 or fewer. Clean up launched processes. Run targeted checks while fixing, then full verification once and rerun only failed or affected checks.

## Progress and evidence

- Rust 1.100.1 and edition 2024 on base. Managed host profile, writer, native read operations, credential handling, HTTP/WS ingress, route and auth decisions, local listener broker, loopback forwarder, device preview HTTP, media playback, mDNS and plugin digest work are present. JS still orchestrates services. Audit actual remaining ownership before claiming completion.
- User approved switching authenticated control and credential adoption after Rust limits passed. Before loss, checked 8/2 connection limits, 4096 byte headers and timeout, owner lifecycle and 91 tests. Preserve authentication, generation, replay and owner checks. New denied Host/Origin ticket consumption fix needs its targeted tests.
- Managed supervisor relay, execution helpers, structured provider transport, ACP cancellation, Codex bounds, SSH/WSL helper wiring, usage and Git helpers are present. Native supervisor launch still has JS orchestration. The registry and custody work needs tracing through real production callers. No evidence yet of a fully retired Node supervisor.
- Recovered hostd, hostdb-writer and git-helper debug builds succeeded. Seven native media/loopback tests passed. Scoped Rust Clippy passed before subsequent edits. Strict rust-closure-audit reported zero findings but does not prove full migration. Last tsc found one stale snapshots import, removed since. Recheck after latest edits. Eight native upload/image tests and 20 preview/Agent Vision/ACP tests passed. Codex and environment cancellation rerun removed the 23 unhandled errors. Latest SupervisorClient + shutdown run had 215 passed, 1 failed. No final full verification on recovered branch. Windows handle identity changes need Windows compilation.

## First unresolved failure

`src/host/remote/server/portForwardProxy.shutdown.test.ts:65` expects upstreamSocket.closed true after cancellation and awaiting the proxy operation. Response closes but remote TCP peer close is still pending. See loopbackProxy.ts, nativeLoopbackPool.ts, native/hostd/src/managed_listener/loopback/{mod,http}.rs. Last change added pool.cancel and abort/join of stream task in broker. Connection::drop only aborts the separately spawned Hyper driver. Ensure cancellation really closes upstream transport and owner is retained until shutdown. Distinguish local driver completion from a separate peer event loop observing FIN. Preserve strong assertions, use explicit completion evidence, avoid arbitrary sleeps. Check HTTP, SSE, upload, transforms, WS and pooled reuse.

## Reproduction from repository root

Use pinned Bun and Node per package.json. Install dependencies and generate Codex protocol if absent. Recovery checkout used bun install --ignore-scripts, node scripts/ensure-native-deps.mjs --electron-native and bun run codex-protocol:gen. Husky generated hooks were absent in this worktree. Restore standard hooks for subsequent work. Use a short temporary directory for Unix sockets.

```sh
export CARGO_BUILD_JOBS=3 CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
(cd native && cargo build --locked -p poracode-hostd -p poracode-hostdb-writer -p poracode-git-helper)
export PORACODE_HOSTD_BIN="$PWD/native/target/debug/poracode-hostd"
export PORACODE_HOSTDB_WRITER_BIN="$PWD/native/target/debug/poracode-hostdb-writer"
export PORACODE_GIT_HELPER_BIN="$PWD/native/target/debug/poracode-git-helper"
bun run vitest run --maxWorkers=3 src/host/remote/server/portForwardProxy.shutdown.test.ts src/host/remote/RemoteAccessServer.desktopInternal.test.ts
(cd native && cargo test --locked -p poracode-hostd --lib -- managed_listener::loopback rejected_primary_target_does_not_consume_websocket_ticket managed_supervisor::admission)
GOMAXPROCS=3 node_modules/.bin/tsc --noEmit -p tsconfig.json --pretty false
```

## Remaining work in priority order

1. Finish native host and backend ownership. Review recovery gaps, duplicate paths and test-only dependency leaks. Check certFingerprintProbe.ts (TLS migration interrupted) and catalogReads.ts consumers, excluding CLI. Audit media containment, revocation, control listener limits and WebSocket origin and bearer policy. Validate on isolated copies of pre-upgrade profiles and fresh profiles.
2. Trace SupervisorClient.launch, nativeSupervisor, managed_supervisor relay, ThreadSessionManager, SpawnPipeline, ExecdExecutorService, admission/session registry, generation fencing, reattachment, drains and shutdown. Preserve stale launch cleanup and remove remaining forced termination warnings at their cause. Test async production launch as well as sync fixtures. Don't duplicate authoritative state.
3. Close ACP and open provider lifecycle/protocol gaps, preserve intentional SDK exceptions, run fake agents plus authorized live validation. Check SSH and WSL remote package layout, Windows handle/ACL behavior, Unix cleanup and helper availability. Remove obsolete Node implementations, dependencies and flags only when production consumers are replaced. Update architecture and performance docs.
4. Final integration using .agents/skills/verify and interactive-testing. Prepare release helpers including hostdb-writer, hostd, credstore, git, usage-scanner and wslexec per scripts. Unset debug overrides. Run format, lint, type checks, architecture, strict closure audit, native tests/Clippy, capped full unit/browser checks, packaging, desktop smoke, standalone and cross-platform local CI once. Manual QA should exercise upgrade, pairing, ticket replay/revocation, compressed fragmented WS, media, provider session restart, shutdown and reopen. Xcode 27.2 is preferred by user. User approved temporary source and plan copies to poracode-linux-arm64-qa and Poracode Windows QA with cleanup. Windows permission covers only Public profile NotifyOnListen=False, firewall stays on, no UAC or Defender changes. Fix Linux failures. Open a green PR against master only after verification. Do not merge without new instruction.

