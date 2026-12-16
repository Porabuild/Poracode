# Native (Rust) helpers

Read this before writing a new standalone process or optimizing a module's
memory, CPU, startup, or latency. `AGENTS.md` states the rule; this doc holds
the decision guide and the procedure.

For the longer-term ownership and migration contract, see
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
  renderer UI, preload, and Electron main UI shell; the Cursor SDK worker (and
  the Claude sidecar unless its Phase 6 spike ports it); vendor-loaded JS
  plugins; Device Hub; the Chrome extension, `npx` shim, and TUI; and build,
  test, and website code. Everything else — backend host, supervisor core,
  open-protocol and ACP providers, server/CLI, relay, SSH/WSL runtimes, and
  helpers — moves to Rust under `native/`.

Measuring: on macOS, `footprint -p <pid>` reports `phys_footprint` (what the
process costs) and `ps -o rss= -p <pid>` the resident size; on Linux, read
`Private_*` and `Pss` from `/proc/<pid>/smaps_rollup`. Sample right after the
workload and again after an idle minute, because V8 heaps shrink late.

## Existing helpers

| Crate                               | Binary                                                      | Role                                                                                                                                                                 | Staged at                                        | Without a binary                                                                                              |
| ----------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `native/computer-use-helper`        | `poracode-computer-use`                                     | `computer_use` backends ([computer-use.md](computer-use.md))                                                                                                         | `resources/computer-use-helper/<target>/`        | Computer Use is unavailable                                                                                   |
| `native/locked-computer-use`        | `PoracodeLockedUse.bundle`, `locked-computer-use-installer` | macOS SecurityAgent authorization plug-in and root installer for Locked Computer Use                                                                                 | `resources/locked-computer-use/`                 | Locked Computer Use macOS plug-in is unavailable                                                              |
| `native/execd`                      | `execd-v1` / `execd-v1.exe`                                 | Managed process and PTY executor (`--pty`, `--serve`, `PORACODE_EXECD_BINARY_FRAMING=1` binary frames with NDJSON fallback)                                          | `resources/execd/<target>/`                      | Terminal and controlled process custody fail closed                                                           |
| `native/pty-job-owner`              | `pty-job-owner-v1.exe`                                      | Windows kernel Job Object owner for terminal PTYs (`--pty-job-v1`)                                                                                                   | `resources/pty-job-owner/win32-<arch>/`          | Required on Windows desktop and standalone builds                                                             |
| `native/server-service-launcher`    | `service-launcher-v1.exe`                                   | Windows standalone server service launcher (`--run-v1`)                                                                                                              | `resources/service-launcher/win32-<arch>/`       | Windows standalone service mode is unavailable                                                                |
| `native/credstore`                  | `poracode-credstore`                                        | OS-native credential custody (macOS Keychain, Windows DPAPI, Linux Secret Service)                                                                                   | `resources/credstore/<target>/`                  | Credential migration and native secret storage fail closed                                                    |
| `native/mcp-relay`                  | `poracode-mcp-relay`                                        | MCP HTTP/HTTPS/SSE relay, stdio cwd launcher, probe (`--probe`), and tool-filter/schema proxy                                                                        | `resources/wsl-helpers/mcp-relay/<target>/`      | MCP relay action fails closed; the app still launches                                                         |
| `native/chrome-native-host`         | `poracode-chrome-native-host`                               | Chrome native-messaging host returning live bridge tokens to the pinned extension ID                                                                                 | `resources/chrome-native-host/<target>/`         | registration fails without writing a launcher                                                                 |
| `native/git-helper`                 | `poracode-git-helper`                                       | local Git status/search/listing/checkpoint (`--serve-v3`, protocol `6` / `0.8.0`), command execution (`--exec-v1`), and scoped watcher (`--watch-v3`)                | `resources/wsl-helpers/git-helper/<target>/`     | status/search/listing/exec use TypeScript fallbacks; local filesystem watching is unavailable (fails closed)  |
| `native/poracode-hook`              | `poracode-hook`                                             | provider-neutral hook envelope forwarder: stdin JSONL to HTTP intent                                                                                                 | `resources/wsl-helpers/hook/<target>/`           | required for command-based provider hooks                                                                     |
| `native/usage-scanner`              | `poracode-usage-scanner`                                    | provider-neutral streaming JSONL usage and cost scanner (`--scan`, `USAGE_SCANNER_PROTOCOL_VERSION = 2`)                                                             | `resources/wsl-helpers/usage-scanner/<target>/`  | cost estimate throws / unavailable (no JS scan fallback); provider API usage still available                  |
| `native/wslfs`                      | `poracode-wslfs`                                            | WSL distro filesystem service (`--serve-v2`, `WSLFS_PROTOCOL_VERSION = 2`)                                                                                           | `resources/wsl-helpers/wslfs/linux-<arch>/`      | Distro pinned unsupported; filesystem verbs fall back to the `poracode-wslexec` bridge                        |
| `native/wslexec`                    | `poracode-wslexec`                                          | WSL command execution custody and bridge (`--serve-v1`, `--serve-v2`, replacing retired `bridge.mjs`)                                                                | `resources/wsl-helpers/wslexec/linux-<arch>/`    | Distro pinned unsupported; controlled WSL terminal execution refuses cleanly                                  |
| `native/crates/poracode-forge-http` | `poracode-forge-http`                                       | bounded no-redirect HTTPS transport for WSL forge calls (`--forge-http-stdio`) and shared TLS/HTTP crate linked by `poracode-hostd`                                  | `resources/wsl-helpers/forge-http/linux-<arch>/` | WSL forge HTTP requests fail closed                                                                           |
| `native/hostdb-writer`              | `poracode-hostdb-writer`                                    | SQLite migration engine, live runtime-event writer, Chromium import (`--chromium-import-stdio`), session export, and transfer import (`--migrate`, `--serve`)        | `resources/hostdb-writer/<target>/`              | embedded in `poracode-hostd` for managed host DB; Chromium import, native transfer, and export require helper |
| `native/hostd`                      | `poracode-hostd`                                            | managed profile owner (`--own-desktop-v2`, `--own-headless-v1`), `--managed-stdio-v2` DB/host ops, `--tls-probe-stdio`, `--shell-listeners-v1`, standalone `--serve` | `resources/hostd/<target>/`                      | desktop and server startup fail                                                                               |
| `native/relay-server`               | `poracode-relay`                                            | self-hostable relay: host control socket plus visitor HTTP/WebSocket tunneling                                                                                       | `resources/relay/<target>/`                      | relay startup fails                                                                                           |
| `native/poracode-cli`               | `poracode-cli`                                              | standalone `poracode` CLI entrypoint: command parsing and server lifecycle                                                                                           | `resources/cli/<target>/`                        | Node CLI (`packages/poracode-cli`) remains the entrypoint                                                     |

Targets are `darwin-universal` (lipo of x86_64 and aarch64), `win32-x64`,
`win32-arm64`, `linux-x64`, and `linux-arm64` (static musl; `execd` uses glibc
`*-unknown-linux-gnu` builds). Windows desktop builds stage both `linux-x64`
and `linux-arm64` binaries for WSL helpers (`wslfs`, `wslexec`, `mcp-relay`,
`hook`, and `forge-http`), and Linux SSH runtime archives exclude `darwin-*`
WSL helper directories while keeping Linux helpers. Standalone server tarballs
(`scripts/verify-server-tarball-contents.mjs`) stage and verify per-target
binaries across `darwin-*` (`darwin-universal`), `win32-{x64,arm64}`,
`linux-{x64,arm64}`, and `linuxmusl-{x64,arm64}` (reusing `linux-<arch>`),
covering `execd`, `credstore`, `hostd`, `hostdb-writer`, `usage-scanner`,
`hook`, `mcp-relay`, `git-helper`, and `chrome-native-host` (plus
`service-launcher` and `pty-job-owner` on Windows). MCP relay and usage scanner
modes have no JavaScript fallback: a missing or incompatible binary fails that
operation closed without preventing app launch. WSL filesystem and command
bridges run natively via `poracode-wslfs` and `poracode-wslexec` (`bridge.mjs`
is deleted), while WSL Git commands continue through the WSL bridge transport.

The crates share `native/Cargo.toml`, `native/Cargo.lock`, the pinned Rust
toolchain, and the default `native/target` build directory. Git history retains
the old per-helper lockfiles; workspace builds use the shared lockfile. The
release profile uses unwinding for computer-use's per-job panic recovery, so
the Git and MCP helpers unwind too. Computer-use shares the workspace's full
LTO setting.

Run a helper's Cargo commands from its crate directory, or pass its
`.cargo/config.toml` to Cargo explicitly, to retain the MSVC static-CRT flags.
The shared preparation driver fingerprints the native workspace, prepare
scripts, and staged binary under the Cargo target directory; a missing or changed
fingerprint rebuilds the helper. Packaging cache keys include workspace sources
and root configuration, and each helper lane runs the crate-specific Cargo checks plus
the TypeScript parity tests that need its freshly built binary.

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
   (desktop extraResources, server tarball, SSH runtime bundles);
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
   `ExecdExecutorService` enables binary PTY framing via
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
