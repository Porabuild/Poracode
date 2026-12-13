---
name: verify
description: Runs Poracode's canonical pre-push check gate and reports exact commands and results. Use when asked to "verify", "run the checks", "make CI green", "fix all checks", "is this ready to push", or before committing, pushing, or marking a PR ready (focused gate by default; full gate for broad diffs). Not for driving the live app (use interactive-testing) or reviewing code quality (use a review skill).
---

# Verify

The single gate to pass before pushing. Prove the change works with real checks, then report exactly what ran.

## Rules

- Never weaken a check to get green: no skipping or deleting tests, no `.skip`/`.only`, no disabling lint rules, no loosening types, no raising timeouts or thresholds. If a check is wrong, say so and fix it in a separate, explained change.
- A syntax-only or compile-only pass is not verification of behavior; run the tests that exercise the change.
- A failure you did not cause is still reported. Confirm it also fails on `origin/master` before calling it pre-existing.
- Report every command with its result (pass/fail, test and file counts). State what you did not run and why.

## Focused gate (default)

Use for in-progress work and focused fixes.

1. Lint and format the touched files:
   ```sh
   bun run cross-env npm_lifecycle_event=lint bun lint --deny-warnings <files>
   bun run cross-env npm_lifecycle_event=lint bun lint --type-aware --deny-warnings -c .oxlintrc.type-aware.json <files>
   bun run cross-env npm_lifecycle_event=fmt bun fmt --check <files>
   ```
   The pinned Bun preview uses `npm_lifecycle_event` to select the built-in command instead of a same-named package script.
2. Run the nearby tests: the touched files' `*.test.ts(x)` plus tests for direct callers.
   ```sh
   bun run vitest run <test paths or dirs>
   ```
   Use `bun run vitest run`; Jest-only flags such as `--runInBand` do not exist here. `bun run test` runs the same selection automatically for local changes (staged and unstaged diffs are unioned, and tests exercise worktree bytes; `--since <ref>` compares against a merge base); ordinary Vitest options are forwarded, while explicit paths, selection flags, help/last-failed/tags, shards, and CI run the full runner. For a whole branch, such as in `finalize`, run `bun run test --since origin/master`. Its first line says which selection it chose; `Running the full unit suite` means the planner could not narrow the diff.
3. `bun run typecheck --force`.

## Full gate

Run it when asked to fix all checks, before marking a broad PR ready, when finalize escalates, or when the change crosses shared runtime, IPC, build or test config, or native/Rust code:

```sh
bun run verify
```

`verify` runs fresh format, lint, and type checks, then the full unit suite via `bun run test:all` and `bun run verify:pr` (Chromium layout tests and the affected native foundation gate). When finalize escalates to the full gate, it also requires the local CI procedure below. A remote run cannot substitute for a local test.

## Local CI before push

Required when the full gate applies, including when finalize escalates; a focused diff relies on PR CI for the remaining OSes and shards.

Run `bun run ci:local list` from the assigned checkout with a current `origin/master`. Review the workflow commands before running them. The planner reads the PR workflows and uses their actual commands, environments and shard numbers. It follows the selected Rust matrices and always includes the production audit. Release-only device journeys and load tests are separate.

**Windows hosts** skip local macOS jobs, including Swift contracts and macOS matrix entries. Run `list`, `export` and `check` from Windows, even when using WSL for Linux jobs. Do not ask for a Mac runner or block a push on missing local macOS results. Report the skipped jobs in the PR and require their hosted checks to pass before merge.

1. Run `bun run verify`, fix failures and commit the reviewed changes locally. Run `bun run ci:local export`. Copy the resulting source archive and plan together to a fresh disposable checkout directory inside each guest. Never run a plan supplied by another party. Reuse the guest's persistent toolchain (documented below) instead of reinstalling Node, Rust, JDK, Android SDK, Playwright Chromium, or system packages on every run; install or upgrade a tool in the persistent toolchain location only when it is missing or no longer matches the workflow pin. Inside the disposable checkout, run `bun install --frozen-lockfile --ignore-scripts && node node_modules/bun/install.js` (for JS jobs) and initialize Git with the extracted source as the baseline for Git-dependent tests. The Windows Rust jobs only need the `native` directory, Node, the runner, and Rust/MSVC. Hosted provisioning, caches, and artifact transfers are external prerequisites.
2. Run `bun run ci:local run` on the host if it has planned jobs and `node scripts/local-ci-runner.mjs /path/to/plan.json` from each guest checkout. Optional trailing job IDs select individual jobs. Build `test_native_helpers` before running individual shards. Keep logs and collect each printed directory’s `results.json`. Delete only the disposable per-run checkout afterward—never the persistent toolchain or caches. A focused, dirty or partial run alone cannot certify a push.
3. Run `bun run ci:local check <results.json ...>` in the clean checkout with successful reports covering every job in the local plan. Resolve every failure before pushing. Report runner architecture and toolchain differences. Collect fresh reports after any commit.

### Persistent guest toolchains

`scripts/local-ci-runner.mjs` only verifies the extracted source snapshot; it does not require reinstalling runtimes or SDKs per run. Keep two separate locations in every local-CI VM or WSL distro:

- **Persistent toolchain & caches** (kept across runs; never deleted during test cleanup): pinned Node (`.nvmrc`), Bun (`package.json#devDependencies.bun` via `scripts/setup-bun.mjs`), Rust (`rustup`/`.cargo`), system packages (`apt`), JDK/Android SDK, and browser/package caches (`~/.cache/ms-playwright`, `~/.bun`, `~/.cargo`, `~/.gradle`). When a workflow pin changes, update the tool in place in the persistent location.
- **Disposable per-run checkout** (created fresh per SHA, deleted after `results.json` is collected): extracted `source.tar.gz`, `plan.json`, checkout-local `node_modules`, and `tmp/local-ci/run-*` outputs. Never place reusable toolchains inside a disposable run directory.

### Linux QA in SwiftVM (on Mac)

On the development Mac, reuse the persistent Linux SwiftVM guest `poracode-linux-arm64-qa` (Ubuntu 24.04 ARM64, user `poracode`, home `/home/poracode`; start with `swiftvm start poracode-linux-arm64-qa` if stopped).

Keep persistent CI tools under `~/poracode-ci-tools/` and standard user caches so they do not depend on the VM's default `PATH` (for example `/usr/local/bin/node` may be a different version) and survive checkout cleanup:

- `~/poracode-ci-tools/node` — Node matching `.nvmrc` (`bin/node`, `bin/npm`)
- `~/poracode-ci-tools/bin` — pinned user-space CLIs (e.g., `bun` installed via `scripts/setup-bun.mjs`, cached `actionlint` if used)
- `~/poracode-ci-tools/jdk` — Temurin JDK matching `.github/workflows/native-ci.yml` (`JAVA_HOME`)
- `~/poracode-ci-tools/android-sdk` — Android SDK matching `.github/workflows/native-ci.yml` (`ANDROID_HOME`)
- System `apt` packages (persistent): `musl-tools` and any workflow-required build libraries
- Standard user caches (persistent): `~/.cargo/bin`, `~/.rustup` (add the pinned Rust toolchain with `rustup` only if missing), `~/.cache/ms-playwright` (run `playwright install --with-deps chromium` only when the pinned Chromium revision is missing), `~/.bun`, `~/.gradle`

Transfer the export with `swiftvm cp` into a fresh disposable checkout such as `~/poracode-local-ci/<sha>`. Prepend the persistent toolchain via `swiftvm exec poracode-linux-arm64-qa -- bash -lc`, then copy `results.json` back and delete only `~/poracode-local-ci/<sha>`:

```bash
export PATH="$HOME/poracode-ci-tools/node/bin:$HOME/poracode-ci-tools/bin:$HOME/.cargo/bin:$PATH"
if [ -d "$HOME/poracode-ci-tools/jdk" ]; then export JAVA_HOME="$HOME/poracode-ci-tools/jdk" PATH="$HOME/poracode-ci-tools/jdk/bin:$PATH"; fi
if [ -d "$HOME/poracode-ci-tools/android-sdk" ]; then export ANDROID_HOME="$HOME/poracode-ci-tools/android-sdk" PATH="$HOME/poracode-ci-tools/android-sdk/cmdline-tools/latest/bin:$HOME/poracode-ci-tools/android-sdk/platform-tools:$PATH"; fi
cd "$HOME/poracode-local-ci/<sha>"
node scripts/local-ci-runner.mjs plan.json
```

Note in the verification report that `poracode-linux-arm64-qa` ran on Linux ARM64 (`aarch64`) rather than hosted `ubuntu-latest` (`x86_64`).

### Linux QA in WSL2 (on Windows)

On a Windows host, reuse the WSL2 `Ubuntu` distro (`wsl.exe -d Ubuntu -- bash -lc ...`) with the exact same persistent toolchain layout (`~/poracode-ci-tools/`, `apt` packages, `~/.cargo`, `~/.rustup`, `~/.cache/ms-playwright`, `~/.bun`, `~/.gradle`), `PATH`/`JAVA_HOME`/`ANDROID_HOME` exports, and disposable per-run checkout (`~/poracode-local-ci/<sha>`) as `Linux QA in SwiftVM (on Mac)` above. Always prepend `~/poracode-ci-tools/...` because the default WSL2 `PATH` may expose a different `node` or `java` version. Delete only `~/poracode-local-ci/<sha>` after collecting `results.json`.

### Windows QA in SwiftVM (on Mac)

On the development Mac, use the dedicated standard account `PoracodeTest` in `Poracode Windows QA`. The desktop tests must run in the interactive session. The service account cannot exercise them. Use `swiftvm control "Poracode Windows QA" look` to check the screen. If signed out, select **PoracodeTest** and verify that its password field is focused. Use the macOS Keychain item named `SwiftVM Poracode Windows QA interactive tests` for that account only. Never log the value, store it in this repository, or enter it on another account.

Reuse the VM's persistent toolchain paths (upgrade in place only when a workflow pin changes; place any additional persistent Windows tools under `C:\pqwb\tools\`):

- `C:\pqwb\tools\node` — pinned Node (`.nvmrc`)
- `C:\PoracodeQaBuildTools` — Visual Studio Build Tools (`VC\Auxiliary\Build\vcvarsarm64.bat`)
- `$HOME\.cargo\bin` and `$HOME\.rustup` — Rust toolchain and Cargo cache
- `$HOME\MinGit\cmd` — Git
- `C:\Program Files\LLVM\bin` — LLVM/Clang

Use `swiftvm cp --user PoracodeTest` to transfer the reviewed export to a fresh disposable guest directory (e.g., `C:\Temp\poracode-ci\<sha>`). Extract `native` and `scripts/local-ci-runner.mjs` from the source archive and place `plan.json` beside them. Run the following as one argument to `swiftvm exec "Poracode Windows QA" --user PoracodeTest --timeout 7200 -- powershell.exe -NoProfile -NonInteractive -Command`, substituting the actual directory, and remove only that disposable checkout directory after collecting `results.json`:

```powershell
$env:Path = "$HOME\.cargo\bin;$HOME\MinGit\cmd;C:\Program Files\LLVM\bin;C:\pqwb\tools\node;$env:Path"
Set-Location C:\Temp\poracode-ci\<sha>
cmd.exe /d /c "call C:\PoracodeQaBuildTools\VC\Auxiliary\Build\vcvarsarm64.bat && node scripts/local-ci-runner.mjs plan.json"
exit $LASTEXITCODE
```

Other worktrees may be verifying on the same machine. The full suite (`bun run test:all`) and executed Turbo tasks queue behind `scripts/heavy-run-gate.mjs` (2 concurrent heavy runs per repository); a "waiting for a free slot" message is expected, not a hang. Do not bypass the gate or launch the full suite another way to jump the queue.

## Conditional gates

Add these when the change touches the matching area:

- **Windows terminal recovery and nightly server builds**: the normal unit run skips the real Windows executor cases. In an isolated Windows checkout with the full source and frozen dependencies, run `node scripts/prepare-execd.mjs --host-only` using the same architecture as Node (x64 for the release). In PowerShell set `$env:PORACODE_EXECD_TEST_EXECUTABLE = (Resolve-Path resources/execd/win32-x64/execd-v1.exe).Path` and run `node scripts/setup-bun.mjs --run run vitest run --configLoader runner src/supervisor/pty/execdWindowsPty.test.ts`. Confirm the “real Windows” tests ran. The Rust-only VM export above cannot exercise this gate.
- **Native foundation** (included in `verify`; run it on its own when a focused diff touches native or shared contract code): `bun run verify:foundation --affected` uses CI’s native shared classification against `origin/master` including local edits. Omit `--affected` to force the PR job. It builds the production server and checks non-skipped smoke, observable effects and concurrency evidence. Report skipped and platform-only jobs separately.
- **Renderer strings** (`src/renderer`): `bun run i18n:extract` reports 0 missing for every locale and every new `msgstr` is filled in all 12 non-English catalogs. See `.agents/docs/i18n.md`.
- **Persisted state, caches, manifests, wire/IPC protocols, deployed helpers**: complete the audit in `.agents/docs/versioning.md` ("Required check for every change") and add the pre-upgrade regression test it calls for.
- **Remote protocol contract** (`src/shared/remote/contract/`, `protocol/remote/v3/`): `bun run protocol:remote:v3:check`, then `bun run vitest run --config tests/native-e2e/vitest.config.ts operationMap.test.ts` (the operation-map hash lock).
- **Module boundaries or new cross-layer imports**: `bun run architecture:check`.
- **Website** (`website/`): `bun run typecheck:website`.
- **Perf-sensitive paths** (CLI hook chain, remote protocol): `bun run test:perf:cli-hook` or `bun run test:perf:remote`.
- **Provider runtime behavior**: `bun run test:integration:providers` when the provider CLIs are available; otherwise say it was not run.
- **Visible UI or app-shell behavior**: a mock smoke run via the `interactive-testing` skill (`bun run smoke:integration` wraps its runner).
- **Smoke harness scripts** (`.agents/skills/interactive-testing/scripts/`): `node --test .agents/skills/interactive-testing/scripts/*.test.mjs`.
- **TUI** (`tui/`): `bun run tui:typecheck` and `bun run tui:test`.

## CI map

`.github/workflows/ci.yml` runs these on every PR; docs-only changes (`docs/`, `*.md`) skip everything except Format.

- Typecheck: `bun run typecheck` (Bun, all available cores; `bun run typecheck:tsc` is available for compiler comparison).
- Lint: `bun run lint`, `bun run architecture:check`, smoke-harness and release/qualification script tests, and the native-e2e `managedAppSession` and `operationMap` locks.
- Format: `actionlint` on workflows, then `bun run fmt:check`.
- Canonical web build: `bun run build:web`.
- Runtime dependencies: `bun run build:electron` plus the runtime-deps check in `scripts/build-desktop-artifact.mjs`.
- Rust helper: `cargo fmt`, `clippy`, `test`, `doc`, `deny`.
- TUI: `bun run tui:typecheck` and `bun run tui:test`.
- Test shards: `bun run test` split 6 ways.
- Perf suites: `bun run test:perf:cli-hook` and `bun run test:perf:remote`.

`.github/workflows/native-ci.yml` runs `bun run protocol:remote:v3:check`, the remote-v3 contract tests, and the Android and iOS builds when shared or native code changes.

## Done when

- The focused gate (or the full gate, when required) and every applicable conditional gate passed.
- Any remaining failure is reported with its cause and evidence that it is pre-existing or out of scope.
- The report lists each command run with its result, and each relevant check not run with the reason.
