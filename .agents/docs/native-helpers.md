# Native (Rust) helpers

Read this before writing a new standalone process or optimizing a module's
memory, CPU, startup, or latency. `AGENTS.md` states the rule; this doc holds
the decision guide and the procedure.

The history of the migration contract is in
[Rust migration](rust-migration.md). This guide remains the procedure for
individual helpers.

## Terminal bridge shutdown

Desktop and standalone terminal panels use `poracode-execd --pty`. A
`kill` frame with no signal retires the session, as does losing the
owner's input stream. On POSIX the bridge sends a hangup, allows 400 ms
for shell cleanup and escalates if the group leader remains. It reserves
the PID until the last group signal, then reaps the leader and drains
output. An explicit signal such as `SIGINT` only forwards that signal.
The supervisor waits for the exit frame. A closed pipe alone cannot
confirm exit. Windows retains native Job Object termination.

After `bun run prepare:execd`, exercise both POSIX paths with
`bun run vitest run --configLoader runner --config vitest.perf.config.ts src/perf/terminalRetirement.perf.test.ts`.

## When to write Rust

- **New code is Rust by default** when it is a standalone executable (helper,
  relay, sidecar, per-session or per-server worker, CLI) or a self-contained
  CPU- or memory-bound module (parsing, indexing, diffing, compression, media).
- **Performance work always weighs a Rust rewrite.** List it next to fixes in
  the module's current language, measure the baseline and the candidate on the
  same workload, and put the numbers in the PR. Rust usually wins when:
  - many instances run at once (one per thread, server, or project): every Node
    or Electron-as-Node process costs about 14–20 MB of private memory before
    doing any work, while a Rust helper costs 1–3 MB;
  - startup time matters, or the work is CPU-bound;
  - the module already runs as its own process, so a native boundary adds
    nothing new.
- **JavaScript/TypeScript stays** only for the closed list in
  [performance-plan.md](performance-plan.md#stays-javascript-on-purpose): the
  renderer UI, preload, and Electron main UI shell; the Cursor SDK worker and
  on-demand Claude sidecar (Decision 9); vendor-loaded JS plugins; Device Hub;
  the Chrome extension, `npx` shim, and TUI; and build, test, and website code.
  The backend host, supervisor core, open-protocol and ACP providers, server/CLI,
  relay, SSH/WSL runtimes, and helpers run in Rust under `native/`.

Measuring: on macOS, `footprint -p <pid>` reports `phys_footprint` (what the
process costs) and `ps -o rss= -p <pid>` the resident size; on Linux, read
`Private_*` and `Pss` from `/proc/<pid>/smaps_rollup`. Sample right after the
workload and again after an idle minute, because V8 heaps shrink late.

## Existing helpers

- `native/computer-use-helper` (`poracode-computer-use`, `resources/computer-use-helper/<target>/`): `computer_use` backends ([computer-use.md](computer-use.md)); without a binary, Computer Use is unavailable.
- `native/locked-computer-use` (`PoracodeLockedUse.bundle`, `locked-computer-use-installer`, `resources/locked-computer-use/`): macOS SecurityAgent authorization plug-in and root installer for Locked Computer Use; without a binary, the macOS plug-in is unavailable.
- `native/execd` (`execd-v1` / `execd-v1.exe`, `resources/execd/<target>/`): managed process and PTY executor (`--pty`, `--serve`, `PORACODE_EXECD_BINARY_FRAMING=1` binary frames with NDJSON fallback); without a binary, terminal and controlled process custody fail closed.
- `native/pty-job-owner` (`pty-job-owner-v1.exe`, `resources/pty-job-owner/win32-<arch>/`): Windows kernel Job Object owner for terminal PTYs (`--pty-job-v1`); required on Windows desktop and standalone builds.
- `native/server-service-launcher` (`service-launcher-v1.exe`, `resources/service-launcher/win32-<arch>/`): Windows standalone server service launcher (`--run-v1`); without a binary, Windows standalone service mode is unavailable.
- `native/credstore` (`poracode-credstore`, `resources/credstore/<target>/`): OS-native credential custody (macOS Keychain, Windows DPAPI, Linux Secret Service); without a binary, credential migration and native secret storage fail closed.
- `native/mcp-relay` (`poracode-mcp-relay`, `resources/wsl-helpers/mcp-relay/<target>/`): MCP HTTP/HTTPS/SSE relay, stdio cwd launcher, probe (`--probe`), and tool-filter/schema proxy; without a binary, MCP relay action fails closed while the app still launches.
- `native/chrome-native-host` (`poracode-chrome-native-host`, `resources/chrome-native-host/<target>/`): Chrome native-messaging host returning live bridge tokens to the pinned extension ID; without a binary, registration fails without writing a launcher.
- `native/git-helper` (`poracode-git-helper`, `resources/wsl-helpers/git-helper/<target>/`): local Git status/search/listing/checkpoint (`--serve-v3`, protocol `6` / `0.8.0`), command execution (`--exec-v1`), and scoped watcher (`--watch-v3`); without a binary, status/search/listing/exec fail closed or use host subprocess fallback and local watcher fails closed.
- `native/poracode-hook` (`poracode-hook`, `resources/wsl-helpers/hook/<target>/`): provider-neutral hook envelope forwarder (stdin JSONL to HTTP intent); required for command-based provider hooks.
- `native/usage-scanner` (`poracode-usage-scanner`, `resources/wsl-helpers/usage-scanner/<target>/`): provider-neutral streaming JSONL usage and cost scanner (`--scan`, `USAGE_SCANNER_PROTOCOL_VERSION = 2`); without a binary, cost estimate throws/is unavailable (no JS scan fallback), though provider API usage remains available.
- `native/wslfs` (`poracode-wslfs`, `resources/wsl-helpers/wslfs/linux-<arch>/`): WSL distro filesystem service (`--serve-v2`, `WSLFS_PROTOCOL_VERSION = 2`); without a binary, the distro is pinned unsupported and filesystem verbs fall back to `poracode-wslexec`.
- `native/wslexec` (`poracode-wslexec`, `resources/wsl-helpers/wslexec/linux-<arch>/`): WSL command execution custody and bridge (`--serve-v1`, `--serve-v2`); without a binary, the distro is pinned unsupported and controlled WSL terminal execution refuses cleanly. The Rust host starts it for file watching (`--watch-v1`) and for short Git commands (`--commands-v1`, one connection per distro, closed after a minute without use); without a binary, Git starts `wsl.exe` per command. Gap: the host has no client for the other `wslexec` bridge operations or for `wslfs`.
- `native/crates/poracode-forge-http` (`poracode-forge-http`, `resources/wsl-helpers/forge-http/linux-<arch>/`): bounded no-redirect HTTPS transport for WSL forge calls (`--forge-http-stdio`) and shared TLS/HTTP crate linked by `poracode-hostd`; without a binary, WSL forge HTTP requests fail closed.
- `native/hostdb-writer` (`poracode-hostdb-writer`, `resources/hostdb-writer/<target>/`): SQLite migration engine, live runtime-event writer, Chromium import (`--chromium-import-stdio`), session export, and transfer import; embedded in `poracode-hostd` for managed host DB, while Chromium import, native transfer, and export require the helper.
- `native/hostd` (`poracode-hostd`, `resources/hostd/<target>/`): sole host/supervisor daemon (`--own-desktop-v2`, `--own-headless-v1`, `--desktop-ipc`, `--managed-stdio-v2`, `--tls-probe-stdio`, `--shell-listeners-v1`, `--remote-http-bridge-v1`, `--wsl-staging-v1`, `--ssh-environment-v1`, `--serve`) embedding `poracode-supervisor` and `poracode-hostdb-writer`; without a binary, desktop and server startup fail.
- `native/relay-server` (`poracode-relay`, `resources/relay/<target>/`): self-hostable relay for host control socket plus visitor HTTP/WebSocket tunneling (`relay.cjs` retired); without a binary, relay startup fails.
- `blood-helpers/poracode-cli` (`poracode-cli`, `resources/cli/<target>/`): the only `poracode` CLI, written in Blood. `scripts/prepare-cli.mjs` builds it or takes it from the signed archives of a release. Standalone archives carry it as `bin/poracode`, and desktop packages as `cli/<target>/poracode-cli`. `native/poracode-cli` is the Rust reference that CI compares it with. No package contains it.

Targets are `darwin-universal` (lipo of x86_64 and aarch64), `win32-x64`,
`win32-arm64`, `linux-x64`, and `linux-arm64` (static musl; `execd` uses glibc
`*-unknown-linux-gnu` builds). Windows desktop builds stage both `linux-x64`
and `linux-arm64` binaries for WSL helpers (`wslfs`, `wslexec`, `mcp-relay`,
`hook`, and `forge-http`), and Linux SSH runtime archives exclude `darwin-*`
WSL helper directories while keeping Linux helpers. Standalone server tarballs
(`STANDALONE_RUNTIME_FORMAT_VERSION = 2` in `scripts/server-release-install.mjs`,
verified by `scripts/verify-server-tarball-contents.mjs`) bundle zero Node
runtime and stage per-target binaries across `darwin-*` (`darwin-universal`),
`win32-{x64,arm64}`, `linux-{x64,arm64}`, and `linuxmusl-{x64,arm64}` (reusing
`linux-<arch>`), covering `execd`, `credstore`, `hostd`, `hostdb-writer`,
`usage-scanner`, `hook`, `mcp-relay`, `git-helper`, `chrome-native-host`, and
`poracode-cli` (plus `service-launcher` and `pty-job-owner` on Windows). MCP
relay and usage scanner modes have no JavaScript fallback: a missing or
incompatible binary fails that operation closed without preventing app launch.

The crates share `native/Cargo.toml`, `native/Cargo.lock`, the pinned Rust
toolchain, and the default `native/target` build directory. Git history retains
the old per-helper lockfiles; workspace builds use the shared lockfile. The
release profile uses unwinding for computer-use's per-job panic recovery, so
the Git and MCP helpers unwind too. Computer-use shares the workspace's full
LTO setting.

`native/.cargo/config.toml` applies to every Cargo command run from `native/` or
below it. Its `build-dir` keeps intermediates and incremental state in the
checkout's own `native/target`, even with a machine-wide `CARGO_TARGET_DIR`.
Never point two checkouts at one build directory: Cargo identifies workspace
crates by relative path and file time, so it can link the other checkout's code.
The first gated build in a new worktree copies compiled third-party crates from
a sibling checkout (`scripts/lib/native-build-seed.mjs`), never workspace crates.
Periodic gated runs also prune superseded workspace crate build hashes and
incremental sessions older than 2 days while preserving the latest build wave
and all CoW-shared registry crates (`PORACODE_NATIVE_PRUNE=0` disables pruning).
Final binaries still follow `CARGO_TARGET_DIR`; leave it unset when several
worktrees build at once. The same file holds the 7-day dependency cooldown.

On Windows, `check:changed` gives each `cargo test` run a private temporary
folder and deletes it afterwards (`scripts/lib/test-temp.mjs`). Set
`PORACODE_TEST_TEMP_DIR` to choose its parent, outside any Git checkout. In test
fixtures, declare the `TempDir` after everything that keeps a file open in it:
struct fields drop in order, and Windows cannot delete a folder with open files.

Local `dev` and `ci-release` helper builds are incremental and skip the
per-helper clean.
Set `PORACODE_NATIVE_SKIP_CLEAN=0` to force one, for example after restoring
sources with old file times. Dev builds carry line tables only; set
`CARGO_PROFILE_DEV_DEBUG=full` to inspect variables in a debugger.

Run a helper's Cargo commands from its crate directory, or pass its
`.cargo/config.toml` to Cargo explicitly, to retain the MSVC static-CRT flags.
The shared preparation driver fingerprints the helper's crate, the local crates
it links, the workspace settings and its prepare scripts, and records the staged
binary under the Cargo target directory; a missing or changed fingerprint
rebuilds the helper. A crate that compiles in a file from outside `native/` must
list it in the driver (see `hostdScriptInputs`).

Local builds are shared. A helper that another worktree or smoke session already
built from the same fingerprint, toolchain, profile and compiler settings is
copied from `<git common dir>/poracode-native-artifacts` instead of compiled
(`scripts/lib/native-artifact-cache.mjs`). The driver compares Cargo's dependency
file with the fingerprint and does not share a build that read an unlisted file.
Builds from a target directory that several source trees write to, such as a
shared `CARGO_TARGET_DIR` or a smoke session's, are never shared either.
The cache keeps at most 2 GB, drops entries unused for 14 days, and is never used
by CI, the `release` profile or `--force`. Set `PORACODE_NATIVE_ARTIFACT_CACHE=0`
to turn it off, or to an absolute path to move it.

`bun run dev` prepares the helpers in one process (`scripts/prepare-dev-helpers.mjs`)
while the runtime bundles build, and starts Electron when both are done. Add a
helper that the app needs at startup to its `DEV_HELPERS` list. Local `--host-only` helper builds serialize
through `scripts/heavy-run-gate.mjs` with capped `CARGO_BUILD_JOBS`, default
to `[profile.ci-release]` (`lto = false`, `strip = true`) for fast turnaround,
and on macOS compile only the host architecture instead of cross-compiling both
slices and running `lipo` (set `PORACODE_MAC_HOST_ARCH_ONLY=0` for a local
universal build). CI and desktop/server packaging (`bun run dist`) retain
ThinLTO `[profile.release]` and universal macOS binaries, and explicit
`PORACODE_NATIVE_CARGO_PROFILE=release` retains ThinLTO `[profile.release]`. Packaging cache keys include workspace
sources and root configuration, and each helper lane runs the crate-specific
Cargo checks plus the TypeScript parity tests that need its freshly built binary.

## Adding a helper

1. **Crate.** Create `native/<name>/` as a member of the workspace, with
   `.cargo/config.toml` (static CRT on MSVC), `deny.toml`, and a `README.md`.
   Reuse the workspace toolchain, formatting configuration, and lockfile. No
   `unwrap`, `expect`, or `panic!` outside tests. Prefer `std` and small,
   established crates, since every dependency ships in every install; new crate
   versions must be at least 7 days old, and `cargo deny check` must pass. A
   binary that runs on Windows gets a `build.rs` that calls
   `poracode_winres::embed("Poracode <Name>")` (build-dependency on
   `native/crates/poracode-winres`), so process lists show the Poracode icon
   and that name.
2. **Contract.** Add a `--hello` flag that prints the helper version and the
   protocol or config version it speaks, and fail closed on unknown versions. A
   helper that replaces a TypeScript implementation ports its behavior exactly;
   any improvement is deliberate and tested.
3. **Staging.** Add `scripts/prepare-<name>.mjs` as a spec for the shared
   driver `scripts/lib/native-helper-prepare.mjs` (arg parsing, host/target
   selection, freshness, cargo/rustup checks, Windows/Linux and macOS lipo
   staging, `--hello` handshake, manifest, `--check`, `--require`,
   `--host-only`): the script only declares its crate, binary name, staging
   dir, version constant, hello validation, manifest schema, and messages.
   Include the native workspace inputs and `scripts/lib/native-helper-prepare.mjs`
   in every artifact-cache `hashFiles` key that names the prepare script.
4. **Shipping.** Stage into a directory that every layout already ships
   (desktop extraResources and the server tarball, which SSH machines download);
   `resources/wsl-helpers/` covers MCP launch helpers. Wire the prepare step
   into `package.json` (`prepare:desktop-package-assets`),
   `scripts/dev-launch.mjs`, `.github/workflows/_build.yml`, and
   `.github/workflows/_server-artifact.yml`, with an artifact cache keyed on the
   crate sources.
5. **CI.** Add a job to `.github/workflows/ci.yml` that runs `cargo fmt
   --check`, `clippy -D warnings`, `test`, `doc`, and `cargo deny` on Linux,
   Windows, and macOS, and add it to `ci_gate`. Packaging workflows run only for
   nightly and release builds, so run the prepare script locally before pushing.
6. **Runtime.** Require native helpers at build time. A missing or incompatible
   host daemon must stop startup before database work begins. For independent
   features, report unavailability and avoid retrying through an older driver.
   `poracode-hostd`'s `ExecdClient` enables binary PTY framing via
   `PORACODE_EXECD_BINARY_FRAMING=1` (`native/execd/src/protocol.rs` keeps
   NDJSON fallback only for older peers); retired rollout flags
   (`PORACODE_RUST_MIGRATE`, `PORACODE_CONTROLLED_*`, etc.) are prohibited and
   enforced by `scripts/rust-closure-audit.mjs`. Document each behavior in the
   helper table and versioning inventory.
7. **Versioning.** Add the helper to the deployed-helper inventory in
   [versioning.md](versioning.md).
8. **Tests.** Write Rust unit tests and integration tests that run the built
   binary. When a TypeScript implementation exists, run its test scenarios
   against the binary too, so the two stay in parity.
