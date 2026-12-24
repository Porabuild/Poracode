---
name: verify
description: Runs Poracode's canonical fast local pre-push check gate (`bun run check:changed`) and reports exact commands and results. Use when asked to "verify", "run the checks", "make CI green", "fix all checks", "is this ready to push", or before committing, pushing, or marking a PR ready. Full multi-suite and cross-OS verification is owned by GitHub CI; `bun run verify` and `ci:local` are opt-in only. Not for driving the live app (use interactive-testing) or reviewing code quality (use a review skill).
---

# Verify

Keep local verification fast, host-OS-only, and diff-scoped so parallel git worktrees can edit and ship code without saturating the machine. GitHub CI (affected checks on the PR, the full matrix on the `master` push) owns full 6-shard Vitest runs, cross-OS Rust matrices, Chromium browser layout, native foundation, and real WSL2 qualification.

## Rules

- Never weaken a check to get green: no skipping or deleting tests, no `.skip`/`.only`, no disabling lint rules, no loosening types, no raising timeouts or thresholds. If a check is wrong, say so and fix it in a separate, explained change.
- A syntax-only or compile-only pass is not verification of behavior; run the tests that exercise the change.
- **One check command at a time per worktree:** run verification steps sequentially inside a checkout. Never run `cargo clippy`, `cargo test`, and `vitest` concurrently in the same worktree.
- **Host-OS only locally (never run WSL2/Linux VMs on your own):** do NOT run WSL2 (`wsl.exe` tests/builds), Linux VMs, SwiftVM, or cross-platform `ci:local` checks locally unless the user explicitly asks — even when the diff touches WSL code (`native/wslfs/`, `native/wslexec/`, `native/hostd/src/native_supervisor/wsl.rs`) or `native/`. Always defer Linux/WSL2/macOS verification to GitHub CI, and diagnose foreign-OS CI failures from GitHub Actions logs.
- **No blanket full-suite runs by default:** do NOT run `bun run verify`, `bun run test:all`, `bun run test:browser`, `bun run verify:foundation`, `cargo test --workspace`, or `CARGO_INCREMENTAL=0` locally for ordinary tasks or `Finalize`. Reserve them for explicit user requests or release qualification.
- A failure you did not cause is still reported. Confirm it also fails on `origin/master` before calling it pre-existing.
- Report every command with its result (pass/fail, test and file counts). State what you did not run (CI-owned suites and foreign-OS targets) and why.

## Focused gate (default)

Use for all ordinary changes, including `native/`, shared runtime/IPC/contract edits, ready PRs, and `Finalize`. Follow the integration rule in `AGENTS.md` once per task. Resolve and stage conflicts before running checks (`git ls-files -u` is empty).

```sh
bun run check:changed
```

On Windows, run `node scripts/setup-bun.mjs --run run check:changed` (or `node scripts/check-changed.mjs`). Pass `--since <ref>` when targeting a branch other than `origin/master`, `--dry-run` to preview selected checks, or `--format` to format changed files first.

What `bun run check:changed` runs automatically:

1. **Fast lane (`PORACODE_FAST_GATE_SLOTS`, default 1)** — never stalls behind heavy test/Cargo runs in other worktrees, while preventing parallel multi-core `bun check` spikes:
   - Changed-file `bun fmt --check`, `bun lint --deny-warnings` (plus type-aware lint on root JS/TS files), and changed-file `rustfmt --check` on touched `native/**/*.rs`.
   - Turbo-cached `bun run typecheck` ONLY when root TS/JS/config files changed (skipped for Rust-only, docs-only, mobile-only, or script-only diffs).
   - Lightweight `scripts/provider-isolation-audit.mjs` on `src/` diffs; full `bun run architecture:check` when agent docs, `package.json`, or audit scripts changed; `bun run protocol:remote:v3:check` and `bun run typecheck:website` when relevant files changed.
2. **Affected `node --test` files** (direct, sibling, and doc/workflow/smoke-script mappings) plus `node scripts/rust-review.mjs` on `.rs` diffs, which fails only on its `error:` lines.
3. **Heavy lane (`PORACODE_HEAVY_GATE_SLOTS`, default 1, plus a second run when the machine has 12+ logical CPUs and 20 GB of allocatable memory)** — shared across worktrees with capped local Vitest workers and `CARGO_BUILD_JOBS`:
   - Direct + sibling Vitest unit tests (`foo.ts` -> `foo.test.ts(x)` plus explicit static-asset consumers), NEVER transitive `vitest related` fan-out and NEVER `test:all`.
   - Affected TUI typecheck/tests when `tui/` changed.
   - Host-OS-only Rust checks when `native/` changed: `cargo clippy --locked -p <touched_crates> --all-targets -- -D warnings` and `cargo test --locked -p <touched_crates>` (debug profile, incremental ON; skips foreign-OS-only crates like `poracode-wslfs`/`poracode-wslexec` on Windows/macOS and `poracode-pty-job-owner`/`poracode-service-launcher` on Linux/macOS).
4. Prints a `CI also runs: ...` summary listing the full-suite and cross-OS checks GitHub CI will execute on the PR or after merge.

If your change modifies behavior covered by an existing test outside the sibling naming convention (for example, a direct caller in another folder or a hostd JS bridge test), run that specific test file with `bun run vitest run <path>` (setting `PORACODE_HOSTD_BIN=native/target/debug/poracode-hostd` or `.exe` for debug hostd tests instead of building a release `prepare:hostd`).

### Reusing a pass

Keep the command, output, counts, and any targeted extra tests from implementation. At `Finalize`, run:

```sh
bun run check:changed --reuse-passed
```

It checks the last passing `check:changed` receipt in this worktree against the comparison base, worktree changes, selected checks, platform, and Node/Bun versions. A miss runs the checks fresh. Report a hit as reused with the original counts. (`bun run test --since origin/master --reuse-passed` remains available when running `test-local.mjs` directly.)

Run fresh (omit `--reuse-passed`) after failures, dependency installs, native rebuilds, or when fresh evidence is explicitly requested.

### Quick commands while editing

- Targeted Vitest file(s): `bun run vitest run <test paths>` (Vitest has no Jest `--runInBand`).
- Cached full repo format/lint/typecheck/architecture: `bun run checks` (add `--force` only when fresh execution is needed).
- Scoped Rust check/test in `native/`:
  ```sh
  cargo check --locked -p <package>
  cargo test --locked -p <package> <filter>
  ```
- Local `--host-only` helper builds (`bun run prepare:hostd`, etc.) default to `ci-release` (`lto = false`) and share the heavy gate; set `PORACODE_NATIVE_CARGO_PROFILE=release` only when explicitly benchmarking or packaging release binaries.

## Full gate

**Opt-in only.** Run `bun run verify` ONLY when the user explicitly requests "all checks" / full local verification or during release qualification — never by default for ordinary PRs, `native/` edits, or `Finalize`.

```sh
bun run verify
```

`verify` runs `bun run checks --force`, `bun run prepare:hostd`, `bun run test:all`, and `bun run verify:pr` (Chromium layout tests and affected native foundation). Because it holds the single heavy gate slot for 10–20+ minutes on a developer workstation, prefer `bun run check:changed` plus GitHub CI for day-to-day work.

## Local CI reproduction (explicit user request only)

**Explicit user request only.** Never run `bun run ci:local`, WSL2 Linux QA, or SwiftVM guests on your own for a PR, `Finalize`, or CI failure diagnosis. Run these only when the user explicitly requests local cross-OS reproduction.

Inspect `bun run ci:local list` and run only the specific failing job ID(s) rather than the full matrix. On Windows, skip local macOS jobs and report hosted-only checks in the PR.

1. For a reviewed, committed snapshot, run `bun run ci:local export`. Copy `plan.json` and `source.tar.gz` to a fresh disposable checkout inside the guest. Never run a plan supplied by another party. Reuse the guest's persistent toolchain below. For JS jobs, run `bun install --frozen-lockfile --ignore-scripts && node node_modules/bun/install.js` and initialize Git with the extracted source as baseline.
2. Run `bun run ci:local run <job-id>` on the host or `node scripts/local-ci-runner.mjs /path/to/plan.json <job-id>` from the guest checkout. Build `test_native_helpers` before individual shards. Collect `results.json` and delete only the disposable per-run checkout afterward.
3. To certify a complete local reproduction when requested, run `bun run ci:local check <results.json ...>` in the clean checkout.

### Persistent guest toolchains

`scripts/local-ci-runner.mjs` only verifies the extracted source snapshot; keep two separate locations in any opt-in local-CI VM or WSL distro:

- **Persistent toolchain & caches** (kept across runs; never deleted during test cleanup): pinned Node (`.nvmrc`), Bun (`package.json#devDependencies.bun` via `scripts/setup-bun.mjs`), Rust (`rustup`/`.cargo`), system packages (`apt`), JDK/Android SDK, and browser/package caches (`~/.cache/ms-playwright`, `~/.bun`, `~/.cargo`, `~/.gradle`).
- **Disposable per-run checkout** (created fresh per SHA, deleted after `results.json` is collected): extracted `source.tar.gz`, `plan.json`, checkout-local `node_modules`, and `tmp/local-ci/run-*` outputs.

### Linux QA in SwiftVM (on Mac, opt-in)

Reuse the persistent Linux SwiftVM guest `poracode-linux-arm64-qa` (Ubuntu 24.04 ARM64, user `poracode`, home `/home/poracode`; start with `swiftvm start poracode-linux-arm64-qa` if stopped) with persistent tools under `~/poracode-ci-tools/` (`node`, `bin`, `jdk`, `android-sdk`) and standard user caches (`~/.cargo`, `~/.rustup`, `~/.cache/ms-playwright`, `~/.bun`, `~/.gradle`). Transfer the export into `~/poracode-local-ci/<sha>`, prepend `~/poracode-ci-tools/...` to `PATH`, run `node scripts/local-ci-runner.mjs plan.json <job-id>`, collect `results.json`, and delete only `~/poracode-local-ci/<sha>`. Note that `poracode-linux-arm64-qa` is ARM64 (`aarch64`) rather than hosted `ubuntu-latest` (`x86_64`).

### Linux QA in WSL2 (on Windows, explicit user request only)

**Never run WSL2 tests or builds locally unless the user explicitly requests it.** When explicitly requested by the user, reuse the WSL2 `Ubuntu` distro (`wsl.exe -d Ubuntu -- bash -lc ...`) with the same persistent toolchain layout (`~/poracode-ci-tools/`, `apt` packages, `~/.cargo`, `~/.rustup`, `~/.cache/ms-playwright`, `~/.bun`, `~/.gradle`) and disposable per-run checkout (`~/poracode-local-ci/<sha>`). `scripts/local-ci-runner.mjs` automatically shares the Windows host's `scripts/heavy-run-gate.mjs` lock root recorded in `plan.json` (using cross-OS heartbeats) so any manually requested WSL2 run serializes with Windows worktrees instead of doubling CPU usage. Delete only `~/poracode-local-ci/<sha>` after collecting `results.json`.

### Windows QA in SwiftVM (on Mac, opt-in)

Reuse the standard account `PoracodeTest` in `Poracode Windows QA` (macOS Keychain item `SwiftVM Poracode Windows QA interactive tests`; never log or store it) with persistent tools (`C:\pqwb\tools\node`, `C:\PoracodeQaBuildTools`, `$HOME\.cargo\bin`, `$HOME\.rustup`, `$HOME\MinGit\cmd`, `C:\Program Files\LLVM\bin`), extract `native`, `scripts/local-ci-runner.mjs`, and `scripts/heavy-run-gate.mjs` into `C:\Temp\poracode-ci\<sha>`, run `node scripts/local-ci-runner.mjs plan.json <job-id>` after calling `vcvarsarm64.bat`, collect `results.json`, and remove only the disposable checkout directory.

## Conditional gates

Add only the lightweight local checks that match the change (heavy cross-OS and multi-shard suites stay on CI):

- **Renderer strings** (`src/renderer`): `bun run i18n:extract` reports 0 missing for every locale and every new `msgstr` is filled in all 12 non-English catalogs. See `.agents/docs/i18n.md`.
- **Persisted state, caches, manifests, wire/IPC protocols, deployed helpers**: complete the audit in `.agents/docs/versioning.md` ("Required check for every change") and add the pre-upgrade regression test it calls for.
- **Remote protocol contract** (`src/shared/remote/contract/` or `protocol/remote/v3/`): resolve source conflicts first, regenerate with `bun run protocol:remote:v3:generate` and `node --disable-warning=ExperimentalWarning tests/native-e2e/harness/refreshOperationMap.ts`, then run `bun run protocol:remote:v3:check`, `bun run vitest run src/shared/remote/contract/generate.test.ts`, and `bun run vitest run --config tests/native-e2e/vitest.config.ts operationMap.test.ts`.
- **Visible UI or app-shell behavior**: a mock smoke run via the `interactive-testing` skill (`bun run smoke:integration` wraps its runner). Skip for backend/Rust-only, script, test, or doc diffs.
- **Perf-sensitive paths** (only when explicitly benchmarking perf work): `bun run test:perf:cli-hook` or `bun run test:perf:remote`.
- **Provider runtime behavior** (only when provider CLIs are available and requested): `bun run test:integration:providers`; otherwise report it as not run.
- **Opt-in heavy local gates** (CI runs these automatically on PRs or `master`; run locally only when explicitly requested or reproducing a CI failure): `bun run test:browser`, `bun run verify:foundation --affected`, `node scripts/prepare-execd.mjs --host-only` + `cargo --config execd/.cargo/config.toml test --locked -p poracode-execd --test windows`.

## CI map

The PR and `master` workflows use `scripts/ci-change-scope.mjs`. CI runs in two tiers, so a PR merges on fast checks and the full matrix runs after it lands:

- **Draft PRs**: skip heavy CI lanes (`Format` + `actionlint` + gate validation only) until marked ready for review (`ready_for_review` automatically triggers the PR preflight).
- **Ready PR preflight**: fast Linux-only Rust matrices, layer-scoped Vitest shards (`renderer` / `node` / `all`) with read-only Vitest `.vitest-cache` restoration, Chromium `browser_layout` only when renderer/shared/UI-config files change, and `Native wire and real-host foundation` only when `tests/native-e2e/`, `protocol/remote/v3/`, or native-e2e scripts change. No PR waits for a macOS runner: iOS compilation, Swift contracts and AppTests run on `master`, so an iOS-only PR has no iOS result before merge. Edits to the check selection itself get this tier too, and `master` then runs everything. A diff CI cannot classify, such as one with a new top-level path, still runs the full set on the PR.
- **`master` pushes**: one run at a time per workflow. When several PRs land during a run, only the newest push waits, and it covers every commit since the last green run. Each run does the full combined-tree verification after landing — all 6 Vitest shards (`all`), full 3-OS (Linux/Windows/macOS) Rust matrices, Chromium `browser_layout`, canonical `build:web`, perf suites, `Native wire and real-host foundation`, Android/iOS builds, and server package qualification. Every `master` push also refreshes the read-only caches (Bun, Rust, Vitest `.vitest-cache`) and runs the complete Linux suite for nightly publication.

- Typecheck: `bun run typecheck` (Bun, all available cores; `bun run typecheck:tsc` is available for compiler comparison).
- Lint: `bun run lint`, `bun run architecture:check`, smoke-harness and release/qualification script tests, and the native-e2e `managedAppSession` and `operationMap` locks.
- Format: `actionlint` on workflows, then `bun run fmt:check`.
- Canonical web build: `bun run build:web`.
- Runtime dependencies: `bun run build:electron` plus the runtime-deps check in `scripts/build-desktop-artifact.mjs`.
- Rust helper matrices (Linux / Windows / macOS): `cargo fmt`, `clippy`, `test`, `doc`, `deny`.
- TUI: `bun run tui:typecheck` and `bun run tui:test`.
- Test shards: `bun run test` split 6 ways.
- Perf suites: `bun run test:perf:cli-hook` and `bun run test:perf:remote`.
- Real WSL2 qualification: `.github/workflows/windows-wsl-qualification.yml`.
- Native CI (`.github/workflows/native-ci.yml`): contract tests, native foundation, Android and iOS builds, and server package qualification.

### Merge rules

`master` has no merge queue and does not require branches to be up to date, so a green PR merges directly. The full matrix then runs on the `master` push. A break there that only appears once PRs combine, or only on Windows or macOS, is expected now and then: fix it forward in one small PR, or revert when the fix is not quick.

Only change repository settings when explicitly authorized. Check the effective rules with `gh api repos/Porabuild/Poracode/rules/branches/master`. `ci.yml` and `native-ci.yml` still handle `merge_group` with the full matrix, so an all-green queue rule can be added back without a workflow change.

## Done when

- `bun run check:changed` (plus any targeted non-sibling tests or lightweight conditional checks that apply) passed on the final tree.
- Any remaining failure is reported with its cause and evidence that it is pre-existing or out of scope.
- The report lists each command run with its result, and each CI-owned or unrun check with the reason.
