# Rust cutover checkpoint, 2026-12-14

## Start here

Branch `poracode/native-host-default`, base `b04cce2543ce8ba667e3fbc4ff25468151826ba1`,
checkpoint commit `ff0ca4055b4`, and `origin/master` merge commit `500d6137d70`.
Read `AGENTS.md`, [performance-plan.md](performance-plan.md),
[architecture.md](architecture.md), [native-helpers.md](native-helpers.md),
[versioning.md](versioning.md), and [rust-migration-endgame.md](rust-migration-endgame.md).

The original linked worktree disappeared during earlier integration; this branch
was reconstructed from recorded source edits, hardened through `ff0ca4055b4`,
merged cleanly with `origin/master` in `500d6137d70`, and synchronized in docs.
Temporary logs in `tmp/review-dec12` are ignored and optional. Never publish
recovery data, logs, local profiles, or credentials. Leave CLI (`packages/poracode-cli`)
and the OpenCode fork untouched unless explicitly directed.

## Goal and constraints

Finish production Rust migration with native paths as defaults and no old
backend fallback. Preserve existing user profiles, schema (`84`), credentials,
and functionality. UI and documented vendor SDK exceptions stay JS. No
destructive resets or real-user profile migrations. Cap Vitest/Jest at
`--maxWorkers=3`, Playwright `--workers=2`, and `CARGO_BUILD_JOBS<=4`. Clean up
launched processes.

## Progress and current ownership (`ff0ca4055b4` + `500d6137d70`)

- **Rust `hostd` and storage cutover:** `poracode-hostd` (`--own-desktop-v2`,
  `--own-headless-v1`, `--managed-stdio-v2`, `--tls-probe-stdio`,
  `--shell-listeners-v1`, `--serve`) owns profile/data-fence custody, SQLite
  migrations, all 31 async read routes (`src/host/db/asyncReads.ts`, including
  `catalogReads.ts`), all 6 write clusters, `host.*` auth/route/listener/mDNS/TLS/push/audit/settings/supervisor/media
  ops, `#1623` parallel chunked upload v2 (`native/hostd/src/managed_upload.rs`:
  `MAX_PARALLEL_CHUNKS = 4`, single `Arc<File>` handle, positional I/O,
  idempotent duplicates, `429 attachment_upload_busy`), and pre-ticket
  Origin + Host policy enforcement before consuming one-use `/ws` tickets
  (`native/hostd/src/managed_routes.rs`, `src/host/remote/server/wsConnections.ts`).
- **Post-merge `#1635` & Chromium import:** `project-icon-cache:v1` uses
  `poracode-hostdb-writer` `app_state` RPCs (`src/host/projectIcons/projectIconCache.ts`)
  and native hydration (`native/hostdb-writer/src/reader.rs`), leaving zero
  `getSqlite()` calls in production `BackendDesktopServices.ts`,
  `headlessRemoteComposition.ts`, `catalogReads.ts`, and `projectsThreads.ts`.
  `src/main/browser/ChromiumImportService.ts` uses `poracode-hostdb-writer --chromium-import-stdio`.
- **Retired shims and flags:** `databaseReadWorker.cjs`, `databaseReadWorkerPath`,
  `bridge.mjs`, `intentMap.ts`, `execdPipeCustody.ts`, `nativeProcessRunner.ts`,
  `completedTurnPages.ts`, `historyReads.ts`, `legacyReadCharge.ts`,
  `runtimeInlineImageReads.ts`, and all retired `PORACODE_*` rollout flags are
  removed from production code. Only `PORACODE_EXECD_BINARY_FRAMING=1` remains
  intentionally active (`src/supervisor/pty/execdExecutorService.ts:225`).
- **Packaging & CI workflows:** `scripts/build-desktop-artifact.mjs` (`wslStagingWorker.cjs`
  in `asarUnpack`, dual-arch Windows helper checks including `poracode-forge-http`
  for `linux-{x64,arm64}`), `scripts/verify-server-tarball-contents.mjs` (enforcing
  `mcp-relay` and `git-helper` across targets), `scripts/rust-closure-audit.mjs`,
  and `.github/workflows/{_build,_server-artifact,ci}.yml` are updated.
- **Remaining JS orchestration & deps:** `backendHost.cjs` (`BackendHostCore.ts`,
  `RemoteAccessServer.ts`, `SettingsAuthority.ts`, `NativeSupervisor`) and
  `supervisor.cjs` (`ThreadSessionManager`, `ExecdExecutorService`,
  `McpAppsService`, `McpOAuthRelay`) still run in Node/Electron-as-Node.
  Remaining runtime `better-sqlite3` production callers: `src/host/db/nativeBinding.ts`
  (`connection.ts`, `ownership/{hostDataFence,hostImportDatabase,hostOwnerLease}.ts`,
  shadow oracle/exporter) and `src/server/{serverBackup,serverDoctorIo,serverUpgradeSchema}.ts`.
  Remaining runtime `proper-lockfile` production callers: `scripts/dev-runtime-watch.mjs`,
  `src/host/diagnostics/sentryEventLedger.ts`, `src/supervisor/agents/acpRegistry.ts`,
  `src/supervisor/agents/kimi/usageCredentials.ts`, and `src/supervisor/agents/opencode/credentialJournal.ts`.

## Verification status

- **Recorded through `ff0ca4055b4` + `500d6137d70`:** `ff0ca4055b4` landed
  hardening and packaging fixes and `500d6137d70` merged `origin/master`.
  Targeted packaging/workflow tests (`build-desktop-artifact.test.mjs`,
  `verify-server-tarball-contents.test.mjs`, `server-gate-workflows.test.mjs`,
  `workflow-hygiene.test.mjs`) passed on earlier workstream slices prior to
  `500d6137d70` and this doc pass.
- **Pending (Steps 6–7):** Full pre-push verification (`bun run verify`, native
  `cargo test` / Clippy, `protocol:remote:v3:check`, `mcp-apps:native:check`),
  release helper builds across platforms, desktop smoke / interactive testing,
  standalone server qualification, and cross-platform manual/VM QA (`poracode-linux-arm64-qa`
  and Windows QA) have NOT yet run on the merged doc-synced state.

## Reproduction from repository root

```sh
export CARGO_BUILD_JOBS=3 CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
(cd native && cargo build --locked -p poracode-hostd -p poracode-hostdb-writer -p poracode-git-helper)
export PORACODE_HOSTD_BIN="$PWD/native/target/debug/poracode-hostd"
export PORACODE_HOSTDB_WRITER_BIN="$PWD/native/target/debug/poracode-hostdb-writer"
export PORACODE_GIT_HELPER_BIN="$PWD/native/target/debug/poracode-git-helper"
bun run vitest run --maxWorkers=3 src/host/remote/server/portForwardProxy.shutdown.test.ts src/host/remote/RemoteAccessServer.desktopInternal.test.ts
(cd native && cargo test --locked -p poracode-hostd --lib -- managed_listener::loopback rejected_primary_target_does_not_consume_websocket_ticket managed_supervisor::admission)
```

## Remaining work in priority order

1. Run Step 6 verification gate (`bun run verify`, strict `closure:audit`,
   `architecture:check`, native tests/Clippy with `CARGO_BUILD_JOBS<=4`) on
   the merged tree and resolve any regressions surfaced.
2. Run Step 7 cross-platform packaging (`prepare:*` release helpers including
   `hostdb-writer`, `hostd`, `credstore`, `git-helper`, `usage-scanner`, `wslexec`,
   `wslfs`, `forge-http`, `execd`), desktop smoke, standalone server qualification,
   and manual/VM QA (upgrade, pairing, ticket replay/revocation, compressed
   fragmented WS, upload v2, media, provider session restart, shutdown/reopen).
3. Update this checkpoint with final Step 6–7 evidence before opening/updating
   the PR against `master` (do not merge without explicit instruction).
