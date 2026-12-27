# Blood native helper handover

The [ledger](parity/ledger.json) maps 722 CLI, wire, error, edge and Rust test obligations, including 500 discovered Rust tests. The three release suites recorded **3,700 paired comparisons**. The qualification applies to these contracts and platforms. See the safety differences below before substituting the executables.

The Windows images are x86-64 PE32+. The available SwiftVM image is Windows 11 Pro on ARM64, running these executables under x64 emulation. Native Windows x86-64 hardware and an x86-64 Windows kernel were unavailable on this Apple Silicon host. The WSL pipe tests ran under WSL 1 in an isolated copy. The macOS host and Ubuntu VM ran native arm64 executables.

## Verified ledger and paired comparisons

| Helper        | Protocol       | Helper version | Rust tests | Mapped | macOS | Linux | Windows |
| ------------- | -------------- | -------------- | ---------: | -----: | ----: | ----: | ------: |
| credstore     | 1              | 0.1.0          |         13 |     29 |   102 |   102 |     102 |
| usage-scanner | 2, cache 3     | 0.1.0          |         36 |     53 |   672 |   672 |     670 |
| relay-server  | 3              | 0.1.0          |         66 |    108 |    35 |    35 |      35 |
| git-helper    | 6              | 0.8.7          |         93 |    140 |    89 |    89 |      87 |
| mcp-relay     | 2025-11-25     | 0.4.0          |        117 |    163 |   189 |   189 |     193 |
| execd         | 5, inventory 6 | 0.5.0          |        175 |    229 |   130 |   131 |     178 |
| **Total**     |                |                |        500 |    722 | 1,217 | 1,218 |   1,265 |

The Rust tests are included in the mapped total. The platform columns count paired scenarios and repeated requests. Some groups exercise multiple commands or assertions in one workflow. The relay binary is named `poracode-relay`. The credential operations are `seal`, `unseal`, `delete`, `status` and the restricted macOS `write_generic_password`.

## Two upstream Rust bugs for separate fixes on master

### Relay removes a WebSocket channel before checking ownership

[The Rust `HostFrame::WsClose` branch](../native/relay-server/src/server.rs#L1478) calls `remove_visitor(&id)` before comparing `visitor.server_id` with the sender. A different registered host that knows the channel ID can remove the legitimate visitor's routing entry.

In a loopback test, the owning host delivered a message. The other host sent a close for the channel and waited for its ping acknowledgement. The owner sent a second message and waited for a second acknowledgement. When the visitor's ping was answered, the Rust relay had lost the second message. Blood delivered both.

Check the sender and remove the entry under the same lock in Rust. [Blood checks the owner first](relay-server/control.blood#L92). The `relay_boundaries` test in [hardening.py](scripts/hardening.py) exercises the two-host case.

### macOS executor leaves descriptor 65,536 open

The [Rust POSIX child launch path](../native/execd/src/posix_runtime.rs#L370) stops its fallback close loop below 65,536. An inheritable descriptor at that number reached the PTY child. The probe passed only an empty disposable file and checked its inode. The original Rust executable and the initial port both left it open.

[Blood now snapshots open descriptors before the fork](execd/child_posix.c#L46) and closes the full set before exec. The [regression test](scripts/executor_stress.py#L198) observed Rust open and Blood closed on macOS, and both closed on Linux. A Rust fix should cover sparse descriptors without relying on a fixed ceiling or the current soft limit.

Both fixes above are confined to the Blood implementations. This branch leaves the two Rust sources unchanged.

## Additional fail-closed behavior

The measured contract is the mapped, black-box test set. **Literal equivalence for every possible input is not claimed.** The following fail-closed choices matter when reviewing or deploying the change.

- The credential file publisher uses a durable exclusive temporary file and an atomic no-replace link. It refuses to open a linked final record. The reference checks existence before a rename, which can replace a competing writer on Unix. The safety checks run two writers against the same disposable record.
- Blood declines HTTP response fields containing CR, LF or NUL. The local safety test confirms an invalid response cannot preempt a subsequent valid one.
- The MCP filter stops repeated pagination cursors with JSON-RPC error `-32000`. It never follows an endless repeating cursor. TLS validation remains enabled, including Schannel's certificate revocation checks.
- The POSIX executor declines a live or non-socket endpoint. It only clears a refused, same-owner socket with unchanged device and inode. The safety test checks that a separate listener and a regular file retain their identities.

Run `python3 scripts/hardening.py` for the extra candidate-only checks. They do not generate paired success counts. The high descriptor check is part of the executor driver's separate assertions. The Linux verification process inherited a soft descriptor limit of 131,072 for this run so that it could exercise the same high descriptor. No persistent limit or shell configuration was changed.

## Qualification results

The executor, packaging and hardening checkpoint is `36155840b52`. The follow-up staging check enumerates the exact macOS slice set with `lipo -archs`. The implementation stays under `blood-helpers/` and leaves the application defaults in place.

| Platform                   | Executables                           | Credential store                                                         | Crypto and HTTPS                                    | Live host                                                                                            |
| -------------------------- | ------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| macOS 27.2 arm64           | arm64 and universal builds            | Private macOS Keychain                                                   | Security.framework, CommonCrypto and system libcurl | Passed with all six packaged helpers and separately with the Intel executor under Rosetta            |
| Ubuntu 24.04.5 arm64       | GNU/Linux arm64                       | Private D-Bus and GNOME Keyring plus deterministic `secret-tool` fixture | OpenSSL 3 and system libcurl                        | Passed from staged resource paths with the build library path removed                                |
| Windows 11 Pro ARM64 guest | Static MSVC x64 PE32+ under emulation | DPAPI                                                                    | BCrypt and static Schannel libcurl                  | Passed from staged resources, including `execd-v1.exe`. Real WSL 1 stdin and retirement tests passed |

- `python3 scripts/build.py --verify` passed on all three platforms using Blood 0.0.23. Each run checked all packages, reported zero lint findings, passed 44 guarded tests, 15 seeded tests at 150 seeds and 11 fuzz tests at 250 cases, then built six releases.
- `python3 scripts/differential_verify.py` passed on all three platforms. The original executor tests passed on each executable, with 9 on macOS, 10 on Linux and 57 on Windows. The driver also launches both complete helper stacks under real Rust owners with temporary profiles.
- `python3 parity/check_parity.py` passed 722 of 722 mappings. The platform-specific run of the checker also matched all seven handshake frames byte for byte on each OS. `python3 parity/test_check_parity.py` passed 11 tests, including negative checks on shortened corpora, source changes and missing WSL evidence. The 18 [recorded results](parity/evidence/) contain case counts and executable and source hashes.
- `python3 scripts/hardening.py` passed five checks on macOS and Linux and three on Windows. `python3 scripts/linux_keyring.py` passed in both directions. `python3 scripts/host_stack.py --stage "$stage"` passed with real packaged paths on each platform.
- From the repository root, `node scripts/heavy-run-gate.mjs -- bun run vitest run src/shared/contracts/execd.test.ts src/shared/remote/relayProtocol.test.ts src/shared/remote/relayBinaryFrame.test.ts --maxWorkers=3` passed 62 tests across three files. `bun run check:changed` passed, and the checkpoint hook typechecked 6,653 files.
- The separate Git whitespace check identified a final blank line after the last raw SQLite constant in `execd/layout.blood`. The file was kept byte-identical to the source used for the three executor runs.

All owner launches used a private `PORACODE_BASE_DIR`, HOME and disposable data. The harness stops the real owner through stdin EOF and checks that its worker processes have exited. The disposable `BH-ffb764f8-WSL` VM was stopped and deleted. Its package was absent from the machine directory and Trash after cleanup. The original `Poracode Windows QA` and `poracode-linux-arm64-qa` guests retained their original configurations. Both were left stopped after removing their private test trees.

## macOS arm64 release benchmarks

The tables show **Rust / Blood** medians on an 18-core Apple M5 Pro with 48 GiB of RAM, using rustc 1.101.0, Blood 0.0.23 and Python 3.15.3. Lower is better for time, memory and size. Higher is better for operations, frames and MiB per second. The benchmark alternates the order of the executables and uses seven measured samples of each workload and build per helper. Raw observations and the matching SHA-256 digests are in [benchmarks.json](parity/benchmarks.json).

Blood scanned the fixture logs at twice Rust's throughput and moved the PTY stream about 22% faster. It produced smaller stripped binaries for five helpers. The scanner was larger, and the relay and executor had higher startup RSS. Credential operations, Git commands and HTTP probe times were close in these samples. Build times include different dependency preparation costs, detailed below.

| Helper        |      Unstripped bytes |        Stripped bytes |    Hello ms | Hello peak MiB | Workload peak MiB |                          Workload |
| ------------- | --------------------: | --------------------: | ----------: | -------------: | ----------------: | --------------------------------: |
| credstore     |     681,840 / 572,538 |     493,480 / 485,562 | 5.26 / 5.03 |    6.06 / 6.09 |       6.12 / 6.16 |       134.65 / 131.27 vault ops/s |
| usage-scanner | 1,153,400 / 1,362,778 |   829,352 / 1,099,226 | 3.13 / 3.68 |    2.16 / 2.42 |     15.64 / 14.39 |     617.77 / 1,239.68 MiB/s JSONL |
| relay-server  |   1,097,904 / 813,066 |     781,320 / 683,674 | 3.60 / 6.06 |    2.20 / 6.14 |       2.55 / 6.41 | 15,784.00 / 16,409.42 WS frames/s |
| git-helper    | 3,260,704 / 2,576,666 | 2,502,664 / 2,156,074 | 6.26 / 6.84 |    6.77 / 6.41 |       9.89 / 9.47 |         138.86 / 137.41 Git ops/s |
| mcp-relay     | 4,833,552 / 1,369,402 | 3,608,232 / 1,101,658 | 6.80 / 6.54 |    6.45 / 6.27 |       7.80 / 8.72 |            12.40 / 12.81 ms/probe |
| execd         | 5,148,048 / 3,412,266 | 4,111,192 / 3,062,826 | 4.01 / 5.93 |    2.55 / 6.36 |     16.98 / 16.89 |          96.15 / 117.28 MiB/s PTY |

| Helper        | Hello CPU ms | Workload CPU ms | Incremental check ms |   Check CPU ms | Clean build s |   Build CPU s |
| ------------- | -----------: | --------------: | -------------------: | -------------: | ------------: | ------------: |
| credstore     |  2.61 / 2.72 |   74.40 / 79.50 |       132.54 / 24.87 | 117.36 / 21.21 |   2.75 / 1.88 |   7.41 / 5.27 |
| usage-scanner |  1.48 / 1.62 |   86.44 / 31.14 |       136.59 / 29.72 | 119.53 / 25.82 |   4.24 / 2.03 | 11.80 / 10.65 |
| relay-server  |  1.60 / 3.37 |     6.46 / 7.25 |       134.59 / 29.20 | 117.03 / 25.28 |   3.05 / 1.98 |   8.27 / 6.86 |
| git-helper    |  3.22 / 3.40 | 113.64 / 107.29 |       186.19 / 31.42 | 163.80 / 28.48 |  20.00 / 3.04 | 66.88 / 14.48 |
| mcp-relay     |  4.13 / 3.88 |     5.81 / 6.39 |       156.77 / 33.14 | 135.88 / 28.80 |  17.75 / 2.60 | 57.21 / 10.74 |
| execd         |  1.89 / 3.51 | 165.93 / 106.98 |       147.04 / 34.73 | 129.44 / 31.26 |  15.97 / 2.66 | 38.20 / 11.51 |

- Startup runs a new process with `--hello` and measures spawn through exit. No file-system cache is flushed. `wait4` records the child's CPU and peak RSS. Workloads run under a separate fresh Python collector per sample. The OS reports cumulative child CPU and the maximum child RSS for that workload, including waited-for descendants where the OS accounts for them. The reported peak is a per-process high-water mark. The driver's own CPU and RSS are excluded.
- Workloads include 24 vault create/read/delete operations, an uncached 50,000-record JSONL scan, 256 one-KiB binary WebSocket forwards on loopback, 30 status/search/diff requests over warm Git daemons, one local HTTP MCP probe through discovery and session deletion, and an 11 MiB PTY stream with a checked SHA-256 digest.
- Byte counts use the symbol-preserving release binaries and copies processed by the system `strip`. Rust uses the workspace ThinLTO release profile with stripping disabled for measurement. Blood uses `--release --symbols` for sizes and build measurements. Timed runtime workloads use the same release executables as differential testing.
- Clean builds start each sample with a fresh Cargo target and build directory or a fresh Blood database and compiler cache. Cargo's compiler wrapper is disabled. Local Cargo sources and toolchains are already present. The Blood build uses pre-staged static C libraries. Cargo compiles its bundled C dependencies during the clean build. These times describe the two build workflows and exclude provisioning or downloading tools. Incremental checks repeat an unchanged, warmed `cargo check --locked -p <crate>` or `blood check <package-directory>`.
- After changing the PTY writer, a separate 11-pair run measured 57.20 to 120.87 MiB/s for Blood, 117.12 to 101.82 ms of child CPU, and 16.83 to 16.81 MiB peak workload RSS. The same run measured 110.01 MiB/s for Rust. The reader writes complete frames on one worker with a reusable buffer. The control loop retains sole ownership of input, exit status, signals and shutdown.

## Building in this worktree

Run from `blood-helpers/` with Python 3.11 or newer, Blood 0.0.23, a C compiler and the repository's Rust toolchain. The build uses no remote Blood packages. The lockfile has no external entries. Keep the compiler database and caches out of the checkout. The following commands create a separate reference target and never replace the normal Rust build.

```sh
export PATH="$HOME/.blood/bin:$PATH"
scratch="$(mktemp -d)"
export BLOOD_DB="$scratch/db" BLOOD_CACHE_DIR="$scratch/cache"
export CARGO_TARGET_DIR="$scratch/rust" CARGO_BUILD_BUILD_DIR="$scratch/rust"
export CARGO_PROFILE_RELEASE_STRIP=none
export LIBGIT2_NO_PKG_CONFIG=1
if [ "$(uname -s)" = Darwin ]; then export MACOSX_DEPLOYMENT_TARGET=15.0; fi
(
  cd ../native
  node ../scripts/heavy-run-gate.mjs -- cargo build --locked --release \
    -p poracode-credstore -p poracode-usage-scanner -p poracode-relay \
    -p poracode-git-helper -p poracode-mcp-relay -p poracode-execd \
    -p poracode-hostd -p poracode-hostdb-writer
)
export RUST_BIN_DIR="$CARGO_TARGET_DIR/release"
node ../scripts/heavy-run-gate.mjs -- python3 scripts/build.py --verify
node ../scripts/heavy-run-gate.mjs -- python3 scripts/differential_verify.py
```

`scripts/build.py` stages the matching C headers and archives into ignored, link-free vendor directories. It can obtain libgit2 2.0 and SQLite 3.55.0 from the matching Cargo build, or from standalone `LIBGIT2_PREFIX` and `SQLITE_PREFIX` directories with `include/` and `lib/`. Windows also needs the static zlib archive. No Rust helper or Rust runtime is embedded in the resulting binaries. The Rust executable path is used by the independent verification scripts.

The build driver runs `blood check`, `blood lint`, `blood test --guard`, `blood test --guard --seeds 150`, a separate VM `blood test --fuzz 250` and `blood build --release` for each selected entry. A helper name after the script selects one binary. On a clean checkout run the build driver once before running standalone Blood commands so the C dependencies are staged.

### Windows x64 build

Use the x64 Visual Studio developer environment with LLVM Clang. Use a disposable build directory outside the source tree. Point `CURL_PREFIX` at the static Schannel install described below. Point `MCP_FIXTURE_PKI` at the disposable TLS fixture directory if OpenSSL is unavailable. Set `PORACODE_TEST_WSL_DISTRO` to the name of the test distribution. The build, test and staged checks run serially under the host's heavy-run gate.

```powershell
$qa = Join-Path $env:TEMP ("bh-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $qa | Out-Null
$env:BLOOD_DB = Join-Path $qa 'database'
$env:BLOOD_CACHE_DIR = Join-Path $qa 'cache'
$env:BLOOD_CC = (Get-Command clang.exe).Source
$env:CARGO_BUILD_JOBS = '2'
$env:CARGO_TARGET_DIR = Join-Path $qa 'rust'
$env:CARGO_BUILD_BUILD_DIR = $env:CARGO_TARGET_DIR
$env:CARGO_ENCODED_RUSTFLAGS = "-C$([char]31)target-feature=+crt-static"
$env:LIBGIT2_NO_PKG_CONFIG = '1'
$env:RUST_BIN_DIR = Join-Path $env:CARGO_TARGET_DIR 'x86_64-pc-windows-msvc/release'
$env:PYTHONUTF8 = '1'
Push-Location ../native
try {
    cargo build --locked --release --target x86_64-pc-windows-msvc `
        -p poracode-credstore -p poracode-usage-scanner -p poracode-relay `
        -p poracode-git-helper -p poracode-mcp-relay -p poracode-execd `
        -p poracode-hostd -p poracode-hostdb-writer
    if ($LASTEXITCODE) { throw 'Reference build failed' }
} finally { Pop-Location }
python scripts/build.py --verify
if ($LASTEXITCODE) { throw 'Build or Blood tests failed' }
python scripts/differential_verify.py
if ($LASTEXITCODE) { throw 'Differential tests failed' }
python parity/check_parity.py --platform windows
if ($LASTEXITCODE) { throw 'Incomplete evidence' }
python scripts/hardening.py
```

Blood 0.0.23 normally passes DLL runtime arguments to Clang. The build driver selects the [static runtime](https://learn.microsoft.com/en-us/cpp/build/reference/md-mt-ld-use-run-time-library?view=msvc-170) through Clang's process-local `CCC_OVERRIDE_OPTIONS` for exactly those flags. The affected C adapters undefine `_DLL` before including the CRT headers. That aligns their import declarations with the static libraries and resolves linker warning LNK4217. The build uses a separate object cache, verifies x64 PE headers and inspects every final import table with `dumpbin /DEPENDENTS`. Build libgit2, zlib, SQLite and cURL with the same static runtime. An archive compiled for the DLL runtime can retain unresolved `dllimport` references.

A separate Ubuntu test distribution was imported as WSL 1 according to [Microsoft's WSL commands](https://learn.microsoft.com/en-us/windows/wsl/basic-commands) in a disposable copy of the QA VM. The WSL installer passed its Microsoft Authenticode signature and release SHA-256 checks. The Ubuntu base archive passed the signed Ubuntu checksum checks. The original QA guest's optional features were left unchanged.

## Host paths

Run from `blood-helpers/` unless a command explicitly changes directory. The default development binaries are in `blood-helpers/bin/`. Windows filenames append `.exe`. Paths passed to a host should be absolute.

| Helper                   | Host selection                                                                                                                                           | Packaged location relative to resources                     |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `poracode-credstore`     | `--credstore PATH`                                                                                                                                       | `credstore/<target>/poracode-credstore`                     |
| `poracode-usage-scanner` | `PORACODE_USAGE_SCANNER_BIN=PATH`                                                                                                                        | `wsl-helpers/usage-scanner/<target>/poracode-usage-scanner` |
| `poracode-relay`         | Start separately with `--serve --host 127.0.0.1 --port 0`. Use the reported port in `--relay-addr` with `--relay-server-id` and `--relay-origin-secret`. | Standalone server                                           |
| `poracode-git-helper`    | `PORACODE_GIT_HELPER_BIN=PATH`                                                                                                                           | `wsl-helpers/git-helper/<target>/poracode-git-helper`       |
| `poracode-mcp-relay`     | `--mcp-relay PATH` and `PORACODE_MCP_RELAY_BIN=PATH`                                                                                                     | `wsl-helpers/mcp-relay/<target>/poracode-mcp-relay`         |
| `poracode-execd`         | `--execd PATH` and `PORACODE_EXECD_PATH=PATH` or `PORACODE_EXECD_BIN=PATH`                                                                               | `execd/<target>/execd-v1`                                   |

`scripts/host_stack.py` is the runnable example. It launches a real Rust owner with all six selected, a local relay, one-time pairing credentials, a disposable Git repository, synthetic usage logs and a local MCP child. It starts a shell through the terminal API, writes and resizes it, verifies output and scrollback, closes it and checks the durable retirement proof. It uses the client's remote protocol generation 17. The profile, HOME and `PORACODE_BASE_DIR` are temporary. Running it with `python3 scripts/host_stack.py` compares the complete Rust and Blood configurations. The production relay key should be generated independently of the test key and handled by the normal provisioning flow.

The host CLI's helper flags and supervisor discovery overrides are separate. Set both where shown to avoid a sibling Rust binary being discovered. A successful `--hello` alone does not demonstrate that a given process handled a request. The live checks also inspect the executor, Git worker and probe process paths, or verify the observable cache and relay behavior.

## Staging a drop-in candidate

The checked-in Rust build scripts still own the default resources. Use the paths above for a runtime swap. To assemble candidates before application signing, first build and run the differential suite separately on each target. Keep the six local arm64 images directly in `bin/`. Copy the matching Linux and Windows images into `bin/linux-arm64/` and `bin/win32-x64/`. Copy fresh per-platform JSON receipts into `tmp/evidence/<platform>/` only after successful runs. Do not mix receipts from different source trees.

For macOS, use the same deployment target and x86-64 SDK, compiler target and Rust standard library as the reference programs. Run from `blood-helpers/` after the arm64 build above.

```sh
(
  cd ../native
  export CARGO_TARGET_DIR="$scratch/portable-x64" CARGO_BUILD_BUILD_DIR="$scratch/portable-x64"
  export MACOSX_DEPLOYMENT_TARGET=15.0 LIBGIT2_NO_PKG_CONFIG=1
  node ../scripts/heavy-run-gate.mjs -- cargo build --locked --release \
    --target x86_64-apple-darwin -p poracode-credstore -p poracode-usage-scanner \
    -p poracode-relay -p poracode-git-helper -p poracode-mcp-relay -p poracode-execd
)
node ../scripts/heavy-run-gate.mjs -- python3 scripts/macos_universal.py \
  "$scratch/portable-x64/x86_64-apple-darwin/release"
stage="$(bun scripts/stage.mjs)"
node ../scripts/heavy-run-gate.mjs -- python3 scripts/host_stack.py --stage "$stage"
```

The staging command prints a private directory under `bin/`. It also accepts `darwin`, `linux` or `windows` to build one target. It checks the source-bound results and the executable hashes, invokes Poracode's existing manifest validators, checks Windows GUI subsystem headers and verifies the executor directory using `execdResource`. A macOS candidate has universal binaries for the four resource helpers and the standalone relay. The executor has separate `darwin-arm64` and `darwin-x64` entries. The standalone relay is a sibling of `resources/` and has its actual executable name `poracode-relay`.

For an isolated distribution, take the target's complete helper directories and associated manifests from `$stage/<target>/resources/` as replacements after normal resource preparation. Preserve all unrelated assets. Refresh the runtime resource inventory using the normal packaging step and sign the resulting files and application through the release process. Rerunning native preparation can overwrite the candidate with Rust binaries. Production signing, publication and changes to the application's default packaging are outside this workspace.

## Security and portability

- `crypto/platform.c` handles system entropy, SHA-256, HMAC-SHA256 and constant-time comparisons. The executor authenticates the exact challenge bytes, delimits each transcript field, and separates the server proof. SHA-1 is used only for the RFC 6455 handshake. The scanner's persistent memoization hash has no authorization role.
- macOS uses [CommonCrypto](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man3/CCHmac.3cc.html), Security.framework and the system TLS backend. Linux uses [OpenSSL 3](https://docs.openssl.org/3.0/man3/EVP_MAC/) and libcurl built against OpenSSL 3. Windows uses [BCrypt](https://learn.microsoft.com/en-us/windows/win32/api/bcrypt/nf-bcrypt-bcrypthash), DPAPI and Schannel. Blood's experimental cryptographic and TLS implementations are outside the security boundary.
- `tls/http.c` restricts outbound requests to HTTP and HTTPS and requires [peer verification](https://curl.se/libcurl/c/CURLOPT_SSL_VERIFYPEER.html) and [host verification](https://curl.se/libcurl/c/CURLOPT_SSL_VERIFYHOST.html). It disables redirects, netrc and ambient proxies. Legacy SSE endpoints must preserve the scheme and authority. The loopback tests use a private CA, mismatched and untrusted certificates, and a signed CRL. No trust store is modified. Schannel fails closed when it cannot establish revocation status, including for a private CA without a usable distribution point.
- The Windows build used the signed cURL 8.24.0 source archive, SHA-256 `fc2186817a3966cc99567da5d7284bcd5ed0538d654a634f666ebeeeebe4b174`, signer `27EDEAF22F3ABCEB50DB9A125CC908FDB71E12C2`. Build a static MSVC x64 library using the [cURL build instructions](https://curl.se/docs/install.html) with `BUILD_SHARED_LIBS=OFF`, `BUILD_STATIC_LIBS=ON`, `CURL_USE_SCHANNEL=ON`, `CURL_USE_OPENSSL=OFF`, `CURL_STATIC_CRT=ON` and optional compression, SSH, PSL and HTTP/2 libraries disabled. Set `CURL_PREFIX` to the install prefix containing `include/curl/curl.h` and `lib/libcurl.lib`.
- Generate temporary TLS fixtures on a host with OpenSSL using `python3 scripts/tls_fixture.py <new-directory>`. On a VM without the OpenSSL command, copy that disposable directory, including `crl.port`, and set the test runner's `MCP_FIXTURE_PKI`. Never use these keys outside the test. The tests generate and delete them automatically when OpenSSL is available.
- Credential tests exercise the real macOS Keychain in a new private domain, real Windows DPAPI, and both a deterministic Linux `secret-tool` fixture and a real isolated GNOME Keyring. The latter runs under a new D-Bus session with its own HOME and checks the daemon PID before writing. Run `python3 scripts/linux_keyring.py` on Linux with `secret-tool`, `gnome-keyring-daemon`, `dbus-run-session` and `gdbus`. No regular user credentials are accessed.
- The executor uses a private Unix socket or an owner-only Windows named pipe with client token and session checks. A process waits for durable admission. Lease and output checks include supersession, partial acknowledgements, paged inventory and stale receipt rejection. Stderr tails remain in memory. A failed or unprovable retirement cannot produce positive proof.

## How to verify

Run one command at a time. The differential harness uses real binaries from `RUST_BIN_DIR` and `bin/`. It refuses the same executable or matching hashes on both sides. A run writes per-helper receipts under `tmp/evidence/<platform>/`. The checker also compares repository source fingerprints, the discovered Rust test inventory, minimum comparison counts, exact hello identities and capabilities, registered cases, and local executable hashes.

```sh
python3 parity/check_parity.py --platform darwin
python3 parity/check_parity.py
python3 parity/check_parity.py --recorded
python3 parity/test_check_parity.py
python3 parity/check_benchmarks.py --table
```

With a fresh run, the default checker reads `tmp/evidence`. With only the committed receipts it reads `parity/evidence` and checks their source fingerprints. Recorded mode runs offline. Live mode also compares the exact handshake bytes, stderr and exit status of the local binaries. Every Windows executor result requires the opt-in WSL pipe scenarios. Set `PORACODE_TEST_WSL_DISTRO` to an isolated distribution containing `/usr/bin/head`. A missing scenario, truncated comparison corpus, wrong target, stale Rust or Blood source digest, incomplete CLI inventory or changed capability fails the gate.

Each Rust test maps to its observable behavior or, for implementation-only assertions, the closest externally observable scenario. The totals cover those mappings. They carry no guarantee about all possible inputs, schedules or traces. Tests that call a Rust library directly exercise that library even when the binary path points to Blood. The differential drivers cover the corresponding external behavior separately. The executor suite additionally compiles the original Rust binary tests unchanged with each binary selected through Cargo's compile-time executable variable, checks matching test names, and explicitly runs the opt-in reconnect stress and Windows WSL cases.

```sh
node ../scripts/heavy-run-gate.mjs -- python3 scripts/rust_contracts.py execd --arm both --extended
node ../scripts/heavy-run-gate.mjs -- python3 scripts/rust_contracts.py mcp-relay --arm both
node ../scripts/heavy-run-gate.mjs -- python3 scripts/rust_contracts.py git-helper --arm both
PORACODE_HEAVY_GATE_SLOTS=1 node ../scripts/heavy-run-gate.mjs -- python3 scripts/benchmark.py --runs 7 --builds
```

For the Rust executor's own POSIX tests, remove an inherited `PORACODE_EXECD_BINARY_FRAMING` from the test process. The original fixture reads NDJSON. The independent client also tests binary output through both the environment and CLI switches. The Linux write-failure fixture requires a short temporary directory because its generated Unix socket path is capped at 100 bytes. The harness allocates a short private path to keep it within the protocol limit.

## Reference checks

The reference was the assigned worktree starting at `85b6080da1f09d0c565e2bbf4cef0dced018870f`. The macOS reference binaries used an external Cargo target. Each guest used a private copy of the native tree. The build group included the six executables, `poracode-hostd` and `poracode-hostdb-writer`.

The following commands reproduce the crate-level macOS runs from `native/` with the isolated Cargo environment described below. Keep the final reference build grouped so Cargo resolves the same shared dependency features.

```sh
export RUST_TEST_THREADS=2
node ../scripts/heavy-run-gate.mjs -- cargo test --locked --release -p poracode-credstore -p poracode-usage-scanner
node ../scripts/heavy-run-gate.mjs -- cargo test --locked --release -p poracode-relay
node ../scripts/heavy-run-gate.mjs -- cargo test --locked --release -p poracode-git-helper
node ../scripts/heavy-run-gate.mjs -- cargo test --locked --release -p poracode-mcp-relay
node ../scripts/heavy-run-gate.mjs -- env -u PORACODE_EXECD_BINARY_FRAMING cargo test --locked --release -p poracode-execd
```

These macOS Cargo runs passed 13 credential, 36 scanner, 66 relay, 92 Git, 112 MCP and 70 executor tests. Cargo lists one opt-in executor reconnect test separately. The differential suite explicitly runs that 100-cycle test against both programs. An early POSIX Rust run inherited binary framing while the fixture was expecting newline-delimited JSON. Running the reference in its intended environment fixed the four timeouts. The independent suite still exercises both binary-framing switches.

During qualification the Windows reference completed an outstanding read after pause. The regression fixture now signals that the child has written, sends more than one kernel read of data and checks the exact byte ranges and remaining backlog. It accepts at most one outstanding Windows read and requires a separate active execution to make progress while the first is paused. Twelve consecutive targeted Windows pairs passed after the repair.

## Platform details

- Blood 0.0.23 rejects symlinks in a loaded workspace. The build copies headers and archives, keeps compiler stores outside the checkout, and runs link fixtures outside the source tree. The generated Unicode data comes from the same locked Unicode 16 regex tables as the executor. The Git folding tables use Unicode 17. Both include their respective data licenses.
- The guarded engine cannot run the tape used by the fuzzer in this release. The build driver tests the regular workspace under the guard, then copies the same sources and the tape drivers into a temporary workspace for the VM fuzz pass.
- The default Intel macOS code generation hit an LLVM symbol-subtraction relocation error. `--lto full` worked. The universal build checks the arm64 and Intel hello replies individually. macOS x86-64 runs under Rosetta on this machine.
- Blood emits console PE files by default. Windows packaging uses [Microsoft EDITBIN](https://learn.microsoft.com/en-us/cpp/build/reference/subsystem?view=msvc-170) to select the Windows subsystem for the usage scanner and executor before signing, leaving the inherited-process-pipe entry point intact. Both images must match the Rust subsystem.
- On Ubuntu the default linker ignored Blood's packed-relative-relocations option. The isolated Clang wrapper used the `ld.lld` supplied in the temporary Rust toolchain. The Linux ARM64 executables are GNU/Linux builds. Install the system OpenSSL 3 and libcurl runtime libraries on the receiving host. A static musl environment needs its own build and qualification.
- The Windows fixture runner assigns the Rust test process to a private Windows job before resume. This prevents its own unrelated test `ping` children from holding a temporary directory after the test runner exits. No test retry or longer test deadline is used.

## Safety and rollback

Both executors consume the same custody schema and decline incompatible evidence. Stop the active owner cleanly before switching binaries. Keep the existing store and vault. For rollback, restore the previous matching helper binaries and manifests together. Never manually lower the SQLite user version or delete admission evidence. The differential suite opens a Rust-created store with Blood and a Blood-created store with Rust, covers a v4 migration, and checks that v5 cannot silently reopen v6.

During the initial Git investigation the reference checkpoint operation discovered the enclosing checkout from an empty fixture directory. It created the temporary `refs/x` reference at `4833a57f9030994d71b4d8c3897ddd421c551095`. I removed that exact reference conditionally on the matching object id, verified it was absent, and left the checkout's branch and index intact. The harness now places repository fixtures outside the checkout, refuses enclosing repositories and sets a Git discovery ceiling.
