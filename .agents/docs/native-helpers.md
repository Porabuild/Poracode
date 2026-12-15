# Native (Rust) helpers

Read this before writing a new standalone process or optimizing a module's
memory, CPU, startup, or latency. `AGENTS.md` states the rule; this doc holds
the decision guide and the procedure.

For the longer-term ownership and migration contract, see
[Rust migration](rust-migration.md). This guide remains the procedure for
individual helpers.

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

| Crate                        | Binary                        | Role                                                                                             | Staged at                                       | Without a binary                                                                                             |
| ---------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `native/computer-use-helper` | `poracode-computer-use`       | `computer_use` backends ([computer-use.md](computer-use.md))                                     | `resources/computer-use-helper/<target>/`       | legacy foreground driver (Windows, macOS)                                                                    |
| `native/mcp-relay`           | `poracode-mcp-relay`          | MCP HTTP/HTTPS/SSE relay, stdio cwd launcher, and tool-filter/schema proxy                       | `resources/wsl-helpers/mcp-relay/<target>/`     | MCP relay action fails closed; the app still launches                                                        |
| `native/chrome-native-host`  | `poracode-chrome-native-host` | Chrome native-messaging host returning live bridge tokens to the pinned extension ID             | `resources/chrome-native-host/<target>/`        | generated Node native host script and launcher                                                               |
| `native/git-helper`          | `poracode-git-helper`         | local Git status/search/listing, command execution (`--exec-v1`), and scoped filesystem watching | `resources/wsl-helpers/git-helper/<target>/`    | status/search/listing/exec use TypeScript fallbacks; local filesystem watching is unavailable (fails closed) |
| `native/poracode-hook`       | `poracode-hook`               | provider-neutral hook envelope forwarder: stdin JSONL to HTTP intent                             | `resources/wsl-helpers/hook/<target>/`          | provider hooks use the Node `forward.mjs` runtime                                                            |
| `native/usage-scanner`       | `poracode-usage-scanner`      | provider-neutral streaming JSONL usage and cost scanner (`--scan`)                               | `resources/wsl-helpers/usage-scanner/<target>/` | estimated cost falls back to the TypeScript scanner                                                          |
| `native/hostdb-writer`       | `poracode-hostdb-writer`      | SQLite migration engine and live runtime-event writer (`--migrate`, `--serve`)                   | `resources/hostdb-writer/<target>/`             | TypeScript migrations and synchronous writes remain the fallback                                             |
| `native/hostd`               | `poracode-hostd`              | experimental standalone host daemon: auth/HTTP/WebSocket/static web plus embedded hostdb reads   | `resources/hostd/<target>/`                     | TypeScript host remains the control plane                                                                    |
| `native/relay-server`        | `poracode-relay`              | self-hostable relay: host control socket plus visitor HTTP/WebSocket tunneling                   | `resources/relay/<target>/`                     | Node relay (`src/server/relay/cli.ts`) remains available                                                     |
| `native/poracode-cli`        | `poracode-cli`                | standalone `poracode` CLI entrypoint: command parsing and server lifecycle                       | `resources/cli/<target>/`                       | Node CLI (`packages/poracode-cli`) remains the entrypoint                                                    |

Targets are `darwin-universal` (lipo of x86_64 and aarch64), `win32-x64`,
`win32-arm64`, `linux-x64`, and `linux-arm64` (static musl). The Linux x64 MCP
relay is also packaged into Windows desktop builds for x64 WSL distros and
Linux SSH runtime archives. Standalone server tarballs currently bundle the
`linux-x64` helpers. MCP relay modes have no JavaScript fallback: a missing or
incompatible relay fails that MCP operation closed without preventing app
launch. Git operations in WSL continue through the existing bridge.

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
6. **Runtime.** Resolve the staged binary for the host target, and define the
   no-binary behavior explicitly. A missing binary must never fail application
   launch. Prefer a qualified fallback for core behavior; where no fallback can
   preserve the same correctness or custody contract, fail only that feature
   closed and document the refusal in the helper table and versioning inventory.
7. **Versioning.** Add the helper to the deployed-helper inventory in
   [versioning.md](versioning.md).
8. **Tests.** Write Rust unit tests and integration tests that run the built
   binary. When a TypeScript implementation exists, run its test scenarios
   against the binary too, so the two stay in parity.
