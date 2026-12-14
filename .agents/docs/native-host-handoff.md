# Rust cutover checkpoint, 2026-12-14

## Start here

Branch `poracode/native-host-default`, merged with `origin/master`
(`d0d38d390374c22e5a093edb7fd298e370300241`) at merge commit
`4356dc00aa7d38c550861225f4a7cd2e0598ccbb`.
Read `AGENTS.md`, [performance-plan.md](performance-plan.md),
[architecture.md](architecture.md), [native-helpers.md](native-helpers.md),
[versioning.md](versioning.md), and [rust-migration-endgame.md](rust-migration-endgame.md).

The original linked worktree disappeared during earlier integration; this branch
was reconstructed from recorded source edits, hardened across macOS, Linux
ARM64, and Windows ARM64 QA (`425b4acd422` through `5ac7779eaba`), and merged
with `origin/master` (`d0d38d39037`, including `#1642` merge-queue PR watch
handling and `#1649` WebSocket `terminal-input` streaming) in `4356dc00aa7`.
Temporary logs in `tmp/review-dec12` and `tmp/desktop-smoke` are ignored and
optional. Never publish local profiles or credentials. Leave CLI
(`native/poracode-cli`, `packages/poracode-cli`, `src/server/` CLI commands) and
the OpenCode fork (`@opencode/*`) untouched unless explicitly directed.

## Goal and remaining boundaries

Production Rust paths are enabled by default with retired Node fallbacks and
`PORACODE_RUST_MIGRATE` rollout flags removed. Existing user profiles, schema
(`84`), credentials, and functionality are preserved without destructive resets
or automatic real-user profile migrations.

- **Rust `hostd` and storage cutover:** `poracode-hostd` (`--own-desktop-v2`,
  `--own-headless-v1`, `--managed-stdio-v2`, `--tls-probe-stdio`,
  `--shell-listeners-v1`, `--serve`) owns profile/data-fence custody, SQLite
  migrations, all 31 async read routes (`src/host/db/asyncReads.ts`, including
  `catalogReads.ts`), all 6 write clusters, `host.*`
  auth/route/listener/mDNS/TLS/push/audit/settings/supervisor/media/PR-watch ops,
  `#1623` parallel chunked upload v2 (`native/hostd/src/managed_upload.rs`),
  `#1642` `queueEnabled` PR watch signal evaluation (`native/hostd/src/managed_pr_watch.rs`),
  and `#1649` `terminal-input` scope/size validation (`native/hostd/src/managed_listener/ws.rs`)
  alongside pre-ticket Origin + Host policy enforcement.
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
- **Intentional JS/TS exceptions and remaining shells (`performance-plan.md#stays-javascript-on-purpose`):**
  Renderer UI, preload, Electron main UI shell, Cursor SDK worker, on-demand
  Claude sidecar, vendor-loaded static JS plugins (`commandCodeMcpMod`,
  `piMcpExtension`, DeepSeek policy plugin, OpenCode plugins), `expo-device-hub`,
  Chrome extension, `npx poracode` shim, TUI, build/test scripts, and website
  remain JavaScript/TypeScript on purpose. Remaining runtime `better-sqlite3`
  callers are limited to `src/host/db/nativeBinding.ts` (ownership/shadow
  oracle/exporter paths) and `src/server/{serverBackup,serverDoctorIo,serverUpgradeSchema}.ts`;
  `node scripts/rust-closure-audit.mjs --strict` reports `0` findings.

## Verification status

### Post-merge macOS (`4356dc00aa7`, 2026-12-14)

- `cargo fmt --manifest-path native/Cargo.toml --check`: exit 0.
- `cargo clippy --manifest-path native/Cargo.toml --locked --all-targets --all-features -p poracode-hostd -- -D warnings`: exit 0.
- `cargo test --manifest-path native/Cargo.toml --locked -p poracode-hostd`:
  - `src/lib.rs`: `365 passed; 0 failed` (includes `behind_with_queue_enabled_omits_blocker_and_allows_auto_merge` and `validates_terminal_input_scope_and_length`)
  - `src/main.rs`: `3 passed; 0 failed`
  - `tests/hostd.rs`: `38 passed; 0 failed`
- `cargo build --manifest-path native/Cargo.toml --locked -p poracode-hostd` + `bun run prepare:server-native`: exit 0.
- `bun run checks --force`: exit 0 (`fmt:check` 9,043 files, `lint` 8,665 / 8,551 files, `typecheck` 9,895 files).
- `bun run architecture:check`: exit 0 (`9399 files, 54555 edges, 0 findings`, 20 architecture unit tests + 3 provider-isolation tests passed).
- `bun run closure:audit && node scripts/rust-closure-audit.mjs --strict`: exit 0 (`0` findings, 11 closure-audit tests passed).
- Targeted Vitest regression (`--maxWorkers=3`, staged `hostd`, `unset PORACODE_*_BIN`):
  `9 passed (9 files)`, `346 passed | 2 skipped (348)` (`git.test.ts` skips 2 Windows-specific cases on macOS):
  - `src/host/prWatch/PrWatchService.test.ts` (108 passed)
  - `src/host/remote/server/wsTerminalInput.test.ts` (6 passed)
  - `src/host/remote/RemoteAccessServer.desktopInternal.test.ts` (21 passed)
  - `src/host/remote/server/portForwardProxy.shutdown.test.ts` (4 passed)
  - `src/supervisor/git.test.ts` (115 passed, 2 skipped)
  - `src/shared/remote/contract/native/generate.test.ts` (15 passed)
  - `src/shared/remote/terminalFeed.test.ts` (46 passed)
  - `src/supervisor/forges/github.metadata.test.ts` (28 passed)
  - `src/host/remote/managedAuth.test.ts` (3 passed)

### Pre-merge macOS (`5ac7779eaba` / `e732ead7c50` / `bf77945f4f4`)

- `5ac7779eaba`: `poracode-hostdb-writer` (`207 passed`), `poracode-usage-scanner` (`4 passed` lib + `20 passed` `tests/scanner.rs`), targeted Chromium import / attachment reclaim / slice5c Vitest (`5 files, 95 passed`).
- `e732ead7c50`: `bun run verify:foundation --affected` (`99 passed | 3 skipped` files, `2020 passed | 6 skipped` tests).
- `bf77945f4f4`: Mock Electron desktop smoke (`0` console/runtime errors, report archived in `tmp/desktop-smoke/`), standalone `node dist/main/server.cjs serve` fresh + v1.8.2 schema42 migration + WS `perMessageDeflate` + clean SIGTERM, `dist:mac:arm` signed app/DMG + server tarball verification.

### Pre-merge Linux ARM64 VM (`poracode-linux-arm64-qa`, `5ac7779eaba` / `bf77945f4f4`)

- `5ac7779eaba`: `poracode-hostd` (`363 passed`), `poracode-hostdb-writer` (`207 passed`), `poracode-usage-scanner` (`4 passed` lib + `20 passed` `tests/scanner.rs`).
- `bf77945f4f4`: Full Linux crate workspace `cargo fmt --check`, `cargo clippy --locked --offline --all-targets --all-features -- -D warnings`, `cargo test`, plus `dbus-run-session -- xvfb-run --auto-servernum cargo test -p poracode-computer-use` (`119 passed; 0 failed; 1 ignored` + `7/7` `protocol_roundtrip` + `1/1` `x11_xvfb`). Disposable VM files cleaned (`27G` free).

### Pre-merge Windows ARM64 VM (`Poracode Windows QA`, `5ac7779eaba` / `bf77945f4f4`)

- `5ac7779eaba`: `poracode-hostd` (`342 passed` lib + `3 passed` bin + `34 passed` `tests/hostd.rs`), `poracode-hostdb-writer` (`207 passed`), `poracode-usage-scanner` (`4 passed` lib + `18 passed` integration), foundational + launcher/job-owner (`2+8+1+2+12+31`), `poracode-execd` (`62+1+45`), `cargo fmt --check`, `clippy --all-targets --all-features -- -D warnings`, `RUSTDOCFLAGS=-D warnings cargo doc` -> `WIN_QA_ALL_OK` (`failures: []`).
- `bf77945f4f4`: `poracode-mcp-relay` (`52 passed`), `poracode-git-helper`, `poracode-computer-use` lib (`109 passed; 0 failed; 1 ignored` + `7/7` `protocol_roundtrip`). Interactive UI click tests (`tests/win32_window.rs`, 2 tests) failed with `SecureDesktop` refusal because the VM test user is at a password-locked desktop. Disposable VM files cleaned (`8.58 GB` free on `C:`).
