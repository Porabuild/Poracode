# Blood native helper handover

**825/825 mapped obligations passed in 4,325 paired comparisons.** The [ledger](parity/ledger.json) includes all 500 discovered Rust tests. The counts apply to the measured contracts and platforms. [Two Rust bugs](#two-upstream-rust-bugs-for-separate-fixes-on-master) and the additional hardening cases explain intentional differences.

The Windows images are x86-64 PE32+. The available SwiftVM image is Windows 11 Pro on ARM64, which ran these executables under x64 emulation. Native x86-64 Windows hardware and an x86-64 Windows kernel were unavailable on this Apple Silicon host. The WSL pipe tests ran under WSL 1 in an isolated copy. The macOS host and Ubuntu VM ran native arm64 executables. The Intel macOS slices were exercised under Rosetta.

## Verified ledger and paired comparisons

| Helper        | Protocol       | Helper version | Rust tests | Mapped | macOS | Linux | Windows |
| ------------- | -------------- | -------------- | ---------: | -----: | ----: | ----: | ------: |
| credstore     | 1              | 0.1.0          |         13 |     29 |   108 |   109 |     107 |
| usage-scanner | 2, cache 3     | 0.1.0          |         36 |     66 |   679 |   679 |     677 |
| relay-server  | 3              | 0.1.0          |         66 |    113 |    35 |    35 |      35 |
| git-helper    | 6              | 0.8.7          |         93 |    147 |   200 |   200 |     196 |
| mcp-relay     | 2025-11-25     | 0.4.0          |        117 |    186 |   269 |   269 |     273 |
| execd         | 5, inventory 6 | 0.5.0          |        175 |    284 |   134 |   135 |     185 |
| **Total**     |                |                |        500 |    825 | 1,425 | 1,427 |   1,473 |

The mapped column counts individual obligations, including each discovered Rust test. The platform columns count paired workloads. A workload can exercise several envelopes or error codes. The ledger requires the original binary tests by name and reports library-only cases through matching external scenarios. The credential operations are `seal`, `unseal`, `delete`, `status` and the restricted macOS `write_generic_password`.

### Release SHA-256 digests

The hashes below identify the qualified release executables before application signing. The [run receipts](parity/evidence/) also identify the reference binaries, Rust host and source inputs. The macOS Intel slices were extracted from the universal files and compared with x86-64 Rust handshakes under Rosetta.

| Target          | Helper        | Blood SHA-256                                                      |
| --------------- | ------------- | ------------------------------------------------------------------ |
| macOS arm64     | credstore     | `56f36faf18e75b3c4f4be06734566a3122270a70ac9c65c1323ab8c904fe6bb1` |
| Linux arm64     | credstore     | `ba91bef6f6530fa3bc20027db93432312bbe8b020818f5357b6e1ab90703018a` |
| Windows x64     | credstore     | `9a6c1d0867ae20cb457594a918a6b006a0a0783762f05c1235ba9c814bf4478d` |
| macOS x64       | credstore     | `f6b454ce1bac909dcd3611a7b92ff8f6a382c4c295b1496aac95017932151261` |
| macOS universal | credstore     | `0cd8f79de2227e3731279cb78161d02f6cb627b05ee29c6558eb303a2f2a8a3e` |
| macOS arm64     | usage-scanner | `b529ba0162cde82c48bff77d367979d67a5341088555ebdf2d4c9a7bbc5131c4` |
| Linux arm64     | usage-scanner | `c26c13df71536f1ca46b561faa8791ce641fc5dd9fe186dbd712f7e127f76094` |
| Windows x64     | usage-scanner | `01143c071f35453924e765d2e07c8506449699d9cd2d1e69844a63d24c790a84` |
| macOS x64       | usage-scanner | `f2dad1f295a8ef55ef6ef041a81ce783e9563aabce206cdb49b6f1a5b7534fe6` |
| macOS universal | usage-scanner | `b2abd59d9a60c992b7f9b75285b7d46b4cbb167af4a772c965d070d5768b4b13` |
| macOS arm64     | relay-server  | `e689b0e01a5c12724fdc2c30eba230747e02cc37e749d6a57354f83b310ae871` |
| Linux arm64     | relay-server  | `30fb31460cc0c4c20101de47bffba9eba4db3ac0d9b831b430f77434e18ad641` |
| Windows x64     | relay-server  | `53aafc25fdc75afcdf7cce10b24d5328d5b3ba292008e5e93828604510bf87e8` |
| macOS x64       | relay-server  | `d5a837afe087a4e5d880b753c5c1e7a3dd447e91e4d4465cb061a3c128423b3e` |
| macOS universal | relay-server  | `28fc396e76246834b05dfa2b955b6e25511931599076086051fd639fc5cc0943` |
| macOS arm64     | git-helper    | `0868622155d702f00fce8812a03124f2ffc9b7fbf2d740fc8bc365c473a80f04` |
| Linux arm64     | git-helper    | `4c467c18dce9ff8601bd2a1dbc5e64d9bb8393104ad2da13a9bb31df6041b1c4` |
| Windows x64     | git-helper    | `19b475725abe61ac7960c764ba29af11ab459391f245a8d384e67a1d7970f7e7` |
| macOS x64       | git-helper    | `ce1eb1fce458c74a561dd2c9c0b56cfe84c9d643c29217b4738867105f8bda9a` |
| macOS universal | git-helper    | `f0a7da6c4900e16c23d10763e0a43fc479480e07c10f6fc7c117741b719a6bea` |
| macOS arm64     | mcp-relay     | `8e3e618027aea9dc027c3eafeb82099de369ce995fcff8b2a0aff7d2a7b330d0` |
| Linux arm64     | mcp-relay     | `c64243f85c6c1b200f21a322513c492228fead5f7992c7eb6c1b214c5ab123f7` |
| Windows x64     | mcp-relay     | `f66f3063a98a15aa320c985c4abef84f47b3d05e8c724a0120b45d2dd36229a9` |
| macOS x64       | mcp-relay     | `76d01e2a11e614e51ee86877eeb8f469b6f66f4d11dfe61d213cd5b780cbec46` |
| macOS universal | mcp-relay     | `588348845b08f3dcb2beb12a12f7f054a88eb9ffd8a27e15274f81edd09664f8` |
| macOS arm64     | execd         | `e002a59a7f5ec38e3e6067de75ac2da398739ac1f8509de302d0f27817319265` |
| Linux arm64     | execd         | `c8205ae08b126544d18d1d516dbad1664ff8d0d21ea95fb1e55a7b31cc0a95b2` |
| Windows x64     | execd         | `0290a259c350b338adfec4807a17a0914690e8df4a85288efca4a28304edcaa7` |
| macOS x64       | execd         | `e3d604161548c8cca394153b7aa39f9f78d6dccd23d63e9a7967bb09274f7b4c` |
| macOS universal | execd         | `8f97d000c4b06e447f424d2535e7975c56c0bc56ca229eefe29d3d13d712375e` |

## Two upstream Rust bugs for separate fixes on master

### Relay removes a WebSocket channel before checking ownership

[The Rust `HostFrame::WsClose` branch](../native/relay-server/src/server.rs#L1478) calls `remove_visitor(&id)` before comparing `visitor.server_id` with the sender. A different registered host that knows the channel ID can remove the legitimate visitor's routing entry.

In a loopback test, the owning host delivered a message. The other host sent a close for the channel and waited for its ping acknowledgement. The owner sent a second message and waited for a second acknowledgement. When the visitor's ping was answered, the Rust relay had lost the second message. Blood delivered both.

Check the sender and remove the entry under the same lock in Rust. [Blood checks the owner first](relay-server/control.blood#L96). The `relay_boundaries` test in [hardening.py](scripts/hardening.py) exercises the two-host case.

### macOS executor leaves descriptor 65,536 open

The [Rust POSIX child launch path](../native/execd/src/posix_runtime.rs#L376) stops its fallback close loop below 65,536. An inheritable descriptor at that number reached the PTY child. The probe passed only an empty disposable file and checked its inode. The original Rust executable and the initial port both left it open.

[Blood now snapshots open descriptors before the fork](execd/child_posix.c#L55) and closes the full set before exec. The [regression test](scripts/executor_stress.py#L198) observed Rust open and Blood closed on macOS, and both closed on Linux. A Rust fix should cover sparse descriptors without relying on a fixed ceiling or the current soft limit.

The reviewed Rust and Blood executables reproduced both outcomes on macOS. Both corrections are confined to the Blood implementations. This branch leaves the two Rust sources unchanged.

## Additional fail-closed behavior

The measured contract is the mapped, black-box test set. **Literal equivalence for every possible input is not claimed.** The following fail-closed choices matter when reviewing or deploying the change.

- The credential file publisher uses a durable exclusive temporary file and an atomic no-replace link. It refuses to open a linked final record. The reference checks existence before a rename, which can replace a competing writer on Unix. The safety checks run two writers against the same disposable record. A stale PID-based temporary file returns `unavailable`. Only a failed publication link to an existing final record returns `collision`. Blood removes only its own temporary file. The [Rust cleanup path](../native/credstore/src/lib.rs#L294) also attempts to remove a pre-existing temporary on creation failure.
- Blood declines HTTP response fields containing CR, LF or NUL. The local safety test confirms an invalid response cannot preempt a subsequent valid one.
- The MCP filter stops repeated pagination cursors with JSON-RPC error `-32000`. It never follows an endless repeating cursor. TLS validation remains enabled, including Schannel's certificate revocation checks.
- The [Rust HTTP relay](../native/mcp-relay/src/relay.rs#L696) can resume TLS across separate POSTs. In the [session test](scripts/mcp_recovery.py#L88), the loopback server selects a wrong-name leaf after initialization. Replacing the whole TLS context forces a new handshake and both implementations reject it. On all three systems, retaining the ticket keys let the Rust relay resume the original authenticated session without seeing the new leaf. Blood requires a new certificate check and sends no further MCP request. This last assertion is separate from the paired totals. TLS diagnostics vary by backend. The tests compare the protocol error code or process exit, the absence of leaked credentials and the actual requests received.
- The POSIX executor declines a live or non-socket endpoint. It only clears a refused, same-owner socket with unchanged device and inode. The safety test checks that a separate listener and a regular file retain their identities.

Run `python3 scripts/hardening.py` for the extra candidate-only checks. They do not generate paired success counts. The high descriptor and retained TLS ticket checks are separate assertions in the executor and MCP drivers. The Linux verification process inherited a soft descriptor limit of 131,072 for this run so that it could exercise the same high descriptor. No persistent limit or shell configuration was changed.

## Qualification results

These results cover the helper sources and test drivers in this commit. The receipts bind the source fingerprints to the executable hashes above. Staging records the checkout’s `gitSha` in each standard helper manifest and the executor’s source digest in its manifest. All changes stay in `blood-helpers/`. Application defaults, Rust source and the shared wire contracts remain unchanged.

| Platform                   | Executables                                           | Credential store                                                         | Crypto and HTTPS                            | Staged host workflow                                                                      |
| -------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------- | ----------------------------------------------------------------------------------------- |
| macOS 27.2 arm64           | arm64 and universal                                   | Private macOS Keychain                                                   | CommonCrypto and system libcurl             | Passed with all six packaged helpers and separately with the Intel executor under Rosetta |
| Ubuntu 24.04.5 arm64       | Five static musl executables and a GNU/Linux executor | Private D-Bus and GNOME Keyring plus deterministic `secret-tool` fixture | OpenSSL 3 and static OpenSSL-backed libcurl | Passed with the build library path removed                                                |
| Windows 11 Pro ARM64 guest | Static MSVC x64 PE32+ under emulation                 | DPAPI                                                                    | BCrypt and static Schannel libcurl          | Passed with `execd-v1.exe`. Real WSL 1 stdin and retirement tests passed                  |

- The build driver ran Blood 0.0.23 on each system. Each workspace passed `blood check`, `blood lint` with zero findings, 52 guarded tests, 16 seeded properties at 150 seeds each, and 11 fuzz tests at 250 cases each. All six release binaries built on every system.
- The [parity checker](parity/check_parity.py) verified **825 of 825** obligations across all applicable platforms. The per-system totals were 725 on macOS, 725 on Linux and 809 on Windows. The 18 [receipts](parity/evidence/) identify matching release files, the Rust owner, input fingerprints and every paired case. Live checks compared all seven hello frames byte for byte, including the executor's inventory handshake.
- `python3 scripts/differential_verify.py` selected real release binaries. During iteration, the named-helper form reran each affected group, including the executor's full six-helper workflow whenever a sibling changed. New receipts supersede the earlier results. The checker binds all six executable hashes to the run that started them together.
- The selected original Rust executable tests ran unchanged against each implementation. The macOS, Linux and Windows counts respectively were 4/3/3 for credentials, 1/1/1 for scanning, 25/25/25 for Git, 54/54/54 for MCP and 9/10/57 for the executor. The relay's Rust loopback tests call its library directly. Its paired driver instead uses the release programs and dedicated release builds for the short-deadline fixtures.
- `python3 scripts/hardening.py` passed five checks on macOS, six on Linux and six on Windows. Schannel accepted the valid loopback certificate and rejected a second certificate on the same issuer’s signed revocation list. No HTTP request reached the revoked endpoint. The Windows test harness builds a separate fault-injected image to stall a single job. It verifies a second terminal can renew its lease and exchange input, pending bytes remain collectible, and an unconfirmed worker prevents clean shutdown. The kernel probes also exercise interrupted Linux process queries, a cancelled named-pipe accept and delayed or unavailable Windows job evidence.
- `python3 scripts/host_stack.py --stage "$stage"` passed on every system. The Linux and Windows guests verified the SHA-256 of every staged executable against their own receipts. `python3 parity/test_check_parity.py` passed 16 tests. `python3 parity/test_packaging.py` passed five tests on each system.
- `node scripts/rust-review.mjs` reported no new resource signals. From `native/`, `cargo test --locked --manifest-path quality/Cargo.toml` passed five tests, covering allocation, ordering and frame properties. `cargo bench --locked --manifest-path quality/Cargo.toml --bench framing` measured 64.485 ns for a 4 KiB Rust round trip and 714.23 ns for 64 KiB. These are in-process reference measurements, separate from the release workload table.
- From the repository root, `node scripts/heavy-run-gate.mjs -- bun run vitest run src/shared/contracts/execd.test.ts src/shared/remote/relayProtocol.test.ts src/shared/remote/relayBinaryFrame.test.ts --maxWorkers=3` passed all 62 tests. `bun run check:changed` passed its selected formatting and lint checks.

### Regression coverage added during review

- The [guarded credential test](credstore/validation_tests.blood) distinguishes a recycled PID from an occupied destination and checks file contents and cleanup. The [paired test](scripts/verify_credstore.py#L177) reserves both implementations’ PID-specific filenames before sending a seal request to either process.
- A directory link could leave the repository and lead back inside. The Git helper now walks one component per pinned handle, rejects an escape at the first hop and treats links as leaves during search. Additional tests cover retargeted roots, positional protocol versions, duplicate environment keys, missing versus empty ignore files and Windows 8.3 path aliases in watches and subtree checkpoints.
- The scanner distinguishes malformed values on selected paths from ignored content. Duplicate typed cache fields force a rescan. The request decoder fills the validated fields directly and preserves byte offsets.
- Relay stream responses keep the route's original deadline. Progress on the control socket refreshes its write deadline. Windows tests post both receive buffers before the oversized send to prevent Winsock discarding bytes on reset. The macOS test checks both the exact initial response header on a burst and the complete split response.
- MCP client tests cover TLS trust, keep-alive, session resumption and certificate changes in probe, relay, filter and schema modes. They exercise fragmented final headers after a 103 response, the probe's own TLS deadline, aggregate SSE limits, repeated endpoint negotiation and recovery from a transient discovery error.
- Executor regressions cover fragmented bootstrap, orphan retirement with an active successor, split multibyte output, replay ordering, durable final dispositions and job ownership. On Windows, both replay and ordinary output leave eight slots available for control traffic. The original deferred launch and close test caught a regression in the first revision. It passed unchanged in isolation and in the full suite after the reserve was restored.

### Teardown

All owner launches used a private `PORACODE_BASE_DIR`, HOME and disposable data. The harness stops the real owner through stdin EOF and checks that its worker processes have exited. After the staged runs there were no guest helper processes under the test roots. The `BloodFixture` WSL 1 distribution was stopped. The final clones `BH-ffb764f8-final-linux` and `BH-ffb764f8-final-windows` were stopped and deleted after matching their recorded directory identities. Those packages and the earlier `BH-ffb764f8-review-windows`, `BH-ffb764f8-review-ubuntu` and `BH-ffb764f8-WSL` packages were verified absent from SwiftVM's machine directory and Trash. The original `Poracode Windows QA` and `poracode-linux-arm64-qa` remained intact and stopped.

## macOS arm64 release benchmarks

The tables show **Rust / Blood** medians on an 18-core Apple M5 Pro with 48 GiB of RAM, using rustc 1.101.0, Blood 0.0.23 and Python 3.15.3. Lower is better for time, memory and size. Higher is better for operations, frames and MiB per second. The benchmark alternates the order of the executables and uses seven measured samples of each workload and build per helper. Raw observations and the matching SHA-256 digests are in [benchmarks.json](parity/benchmarks.json).

Compared with Rust, JSONL throughput rose 104.5% and PTY throughput rose 4.7%. WebSocket forwarding rose 3.1%, Git throughput rose 0.6% and vault throughput fell 6.0%. HTTP MCP probe latency rose 15.2%. Five of the six stripped Blood executables were smaller than their Rust counterparts. The stripped scanner’s size rose 34.6%.

| Helper        |      Unstripped bytes |        Stripped bytes |    Hello ms | Hello peak MiB | Workload peak MiB |                          Workload |
| ------------- | --------------------: | --------------------: | ----------: | -------------: | ----------------: | --------------------------------: |
| credstore     |     681,328 / 574,938 |     492,984 / 485,626 | 5.21 / 5.33 |    6.03 / 6.09 |       6.06 / 6.20 |       129.71 / 121.90 vault ops/s |
| usage-scanner | 1,152,840 / 1,383,914 |   828,808 / 1,115,818 | 3.62 / 3.70 |    2.16 / 2.42 |     15.50 / 14.86 |     604.43 / 1,236.13 MiB/s JSONL |
| relay-server  |   1,097,264 / 831,674 |     780,696 / 700,186 | 3.14 / 3.40 |    2.17 / 2.20 |       2.53 / 2.58 | 16,022.07 / 16,523.77 WS frames/s |
| git-helper    | 3,259,024 / 2,615,466 | 2,500,952 / 2,189,194 | 6.23 / 6.05 |    6.73 / 6.41 |       9.86 / 9.58 |         137.18 / 138.02 Git ops/s |
| mcp-relay     | 4,826,528 / 1,387,578 | 3,601,192 / 1,118,202 | 6.17 / 6.14 |    6.38 / 6.31 |       7.50 / 8.66 |            11.03 / 12.71 ms/probe |
| execd         | 5,145,216 / 3,414,474 | 4,108,392 / 3,062,810 | 4.69 / 4.41 |    2.34 / 2.56 |     16.89 / 16.86 |         109.01 / 114.18 MiB/s PTY |

| Helper        | Hello CPU ms | Workload CPU ms | Incremental check ms |   Check CPU ms | Clean build s |   Build CPU s |
| ------------- | -----------: | --------------: | -------------------: | -------------: | ------------: | ------------: |
| credstore     |  2.75 / 2.95 |   78.84 / 86.72 |       140.35 / 25.87 | 124.12 / 22.14 |   2.90 / 2.03 |   7.89 / 5.63 |
| usage-scanner |  1.54 / 1.62 |   87.11 / 33.12 |       143.11 / 29.38 | 123.81 / 25.73 |   4.51 / 2.15 | 12.60 / 11.18 |
| relay-server  |  1.63 / 1.54 |     6.26 / 5.66 |       140.01 / 28.95 | 123.89 / 25.24 |   3.11 / 1.98 |   8.30 / 6.98 |
| git-helper    |  3.38 / 3.20 | 116.51 / 107.49 |       171.87 / 33.05 | 151.45 / 29.35 |  18.04 / 2.60 | 60.97 / 14.06 |
| mcp-relay     |  3.49 / 3.46 |     4.73 / 5.72 |       157.81 / 32.39 | 138.12 / 28.40 |  18.31 / 2.53 | 59.23 / 10.64 |
| execd         |  1.89 / 1.89 | 150.79 / 105.17 |       152.46 / 38.00 | 135.27 / 33.48 |  16.32 / 2.77 | 38.82 / 11.79 |

- Startup runs a new process with `--hello` and measures spawn through exit. No file-system cache is flushed. `wait4` records the child's CPU and peak RSS. Workloads run under a separate fresh Python collector per sample. The OS reports cumulative child CPU and the maximum child RSS for that workload, including waited-for descendants where the OS accounts for them. The reported peak is a per-process high-water mark. The driver's own CPU and RSS are excluded.
- Workloads include 24 vault create/read/delete operations, an uncached 50,000-record JSONL scan, 256 one-KiB binary WebSocket forwards on loopback, 30 status/search/diff requests over warm Git daemons, one local HTTP MCP probe through discovery and session deletion, and an 11 MiB PTY stream with a checked SHA-256 digest.
- Byte counts use the symbol-preserving release binaries and copies processed by the system `strip`. Rust uses the workspace ThinLTO release profile with stripping disabled for measurement. Blood uses `--release --symbols` for sizes and build measurements. Timed runtime workloads use the same release executables as differential testing.
- Clean builds start each sample with a fresh Cargo target and build directory or a fresh Blood database and compiler cache. Cargo's compiler wrapper is disabled. Local Cargo sources and toolchains are already present. The Blood build uses pre-staged static C libraries. Cargo compiles its bundled C dependencies during the clean build. These times describe the two build workflows and exclude provisioning or downloading tools. Incremental checks repeat an unchanged, warmed `cargo check --locked -p <crate>` or `blood check <package-directory>`.
- All 84 clean builds ran sequentially. The archive includes the SHA-256 of both the symbol-bearing and stripped size samples, as well as the separate release digests used for timing. The checker recomputes each median from seven observations and verifies the release digests against the corresponding macOS receipts.

### macOS startup and connection experiments

A separate startup comparison interleaved 31 fresh launches each of Rust, the saved pre-change Blood release and the qualified Blood release. Entries show median **wall ms / CPU ms / peak RSS MiB**. Both `--hello` frames matched their reference byte for byte. `otool -arch all -L` showed only `libSystem.B.dylib` for both architectures of both helpers. `nm -u` confirmed the `CCRandomGenerateBytes` import.

| Helper       |                  Rust | Blood with Security.framework | Blood with CommonCrypto |
| ------------ | --------------------: | ----------------------------: | ----------------------: |
| relay-server | 2.379 / 1.381 / 2.172 |         4.674 / 2.849 / 6.094 |   2.384 / 1.344 / 2.203 |
| execd        | 3.281 / 1.638 / 2.344 |         5.788 / 3.151 / 6.438 |   3.273 / 1.651 / 2.562 |

A separate MCP experiment rotated three executables through 15 probes per server configuration. The disposable build omitted `CURLOPT_FORBID_REUSE` and `CURLOPT_FRESH_CONNECT`. All other TLS checks remained active. Times are median ms per full probe. The right column counts TCP connections per probe in the same order.

| Loopback server           |   Rust |  Blood | Disposable build with pooling | Connections |
| ------------------------- | -----: | -----: | ----------------------------: | ----------: |
| HTTP, server closes       |  9.655 | 11.345 |                        11.404 |   5 / 5 / 5 |
| HTTP, keep-alive offered  |  9.997 | 11.881 |                        12.270 |   5 / 5 / 1 |
| HTTPS, keep-alive offered | 33.456 | 16.512 |                        12.557 |   5 / 5 / 1 |

The benchmark server closes each HTTP response, so pooling cannot reduce its connection count. With keep-alive, pooling diverges from Rust and skips certificate checks between requests on a reused connection. The release preserves fresh connections and handshakes. The [TLS regression](scripts/mcp_recovery.py#L56) also covers certificate changes when a server offers session resumption.

A separate macOS probe held the first HTTPS handshake for 303 seconds with a 320-second server timeout. The saved Blood build timed out at 300.011 seconds before sending any HTTP request. Rust and the qualified Blood release completed all five exchanges in 303.034 and 303.022 seconds respectively. The C adapter also accepted a null CA path in a direct call with no network transfer.

## Building in this worktree

Run from `blood-helpers/` with Python 3.11 or newer, Blood 0.0.23, a C compiler and the repository's Rust toolchain. The build uses no remote Blood packages. The lockfile has no external entries. Keep the compiler database and caches out of the checkout. The following commands create a separate reference target and never replace the normal Rust build.

```sh
export PATH="$HOME/.blood/bin:$PATH"
scratch="$(mktemp -d)"
export BLOOD_DB="$scratch/db" BLOOD_CACHE_DIR="$scratch/cache" BLOOD_PKG_CACHE="$scratch/packages"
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
if [ "$(uname -s)" = Darwin ]; then
  node ../scripts/heavy-run-gate.mjs -- python3 scripts/build.py --verify
  node ../scripts/heavy-run-gate.mjs -- python3 scripts/differential_verify.py
fi
# Linux continues with the musl prefix below.
```

`scripts/build.py` stages the matching C headers and archives into ignored, link-free vendor directories. It can obtain libgit2 2.0 and SQLite 3.55.0 from the matching Cargo build, or from standalone `LIBGIT2_PREFIX` and `SQLITE_PREFIX` directories with `include/` and `lib/`. Windows also needs the static zlib archive. No Rust helper or Rust runtime is embedded in the resulting binaries. The Rust executable path is used by the independent verification scripts.

The C input selectors reject conflicting archives. They read the libsqlite3-sys and libgit2-sys versions from `native/Cargo.lock`, check the SQLite source ID against the actual library and refresh managed header snapshots when their contents change.

The build driver runs `blood check`, `blood lint`, `blood test --guard`, `blood test --guard --seeds 150`, a separate VM `blood test --fuzz 250` and `blood build --release` for each selected entry. A helper name after the script selects one binary. On a clean checkout run the build driver once before running standalone Blood commands so the C dependencies are staged.

### Linux static helpers and GNU executor

Poracode ships five static musl helpers. The executor uses the GNU/Linux target. Run the initial Cargo build above first for the GNU executables and SQLite. Use `--linux-musl-prefix` for the portable releases. The staging gate inspects the ELF headers, checks the architecture against the live handshake, and rejects an interpreter or dynamic segment in any portable helper.

The Ubuntu arm64 run used `musl-gcc`, the installed kernel headers, a temporary Rust 1.101.0 toolchain with the matching musl target and a private copy of Clang 18. The compiler wrapper selected that toolchain's `ld.lld`. If the native compiler wrapper injects GNU library directories, set `BLOOD_MUSL_CC` to a separate Clang driver with no such overrides. The Blood build passes the musl prefix explicitly for header scans, compilation and linking.

The following commands assume a fresh scratch directory, the corresponding Rust musl target, patched OpenSSL sources extracted from the signed Ubuntu security source package `3.0.13-0ubuntu3.18` in `$scratch/src/openssl`, and the verified cURL archive described below in `$scratch/src/curl.tar.xz`. Use the host heavy-run gate for this block, including guest execution. The guest has a dedicated build prefix. No system libraries, CA bundles or shell configuration are modified.

```sh
export M="$scratch/musl"
cpu="$(uname -m)"
case "$cpu" in
  aarch64) ssl_target=linux-aarch64 ;;
  x86_64) ssl_target=linux-x86_64 ;;
  *) exit 1 ;;
esac
triple="$cpu-unknown-linux-musl"
mkdir -p "$M/include" "$M/lib" "$scratch/kernel"
cp -R /usr/include/linux /usr/include/asm-generic "/usr/include/$cpu-linux-gnu/asm" "$scratch/kernel/"
(
  set -e
  unset CPATH LIBRARY_PATH
  export CC=musl-gcc CFLAGS="-O2 -fPIC" C_INCLUDE_PATH="$scratch/kernel"
  cd "$scratch/src/openssl"
  ./Configure "$ssl_target" --prefix="$M" --openssldir=/etc/ssl --libdir=lib \
    no-shared no-tests no-module no-dso no-engine -fPIC -O2
  make -j3 build_libs
  make -j2 install_dev
  cd ..
  echo "fc2186817a3966cc99567da5d7284bcd5ed0538d654a634f666ebeeeebe4b174  curl.tar.xz" | sha256sum -c -
  tar -xf curl.tar.xz
  cd curl-8.24.0
  export PKG_CONFIG_LIBDIR="$M/lib/pkgconfig" CPPFLAGS="-I$M/include" LDFLAGS="-L$M/lib -static"
  ./configure --prefix="$M" --libdir="$M/lib" --disable-shared --enable-static \
    --disable-ldap --disable-ldaps --without-libpsl --without-libssh2 --without-libidn2 \
    --without-zstd --without-zlib --without-brotli --without-nghttp2 --without-nghttp3 \
    --without-ngtcp2 --without-quiche --without-librtmp --disable-manual --disable-docs \
    --with-openssl="$M" --with-ca-fallback --with-ca-bundle=/etc/ssl/certs/ca-certificates.crt \
    --with-ca-path=/etc/ssl/certs
  make -C lib -j3
  make -C lib install
  make -C include install
)
(
  set -e
  cd ../native
  export CARGO_TARGET_DIR="$scratch/musl-git" CARGO_BUILD_BUILD_DIR="$scratch/musl-git"
  export LIBGIT2_NO_PKG_CONFIG=1 LIBZ_SYS_STATIC=1 CARGO_BUILD_JOBS=3
  export "CC_${cpu}_unknown_linux_musl=musl-gcc"
  export "CFLAGS_${cpu}_unknown_linux_musl=-I$scratch/kernel -O2 -fPIC"
  upper="$(printf %s "$cpu" | tr '[:lower:]' '[:upper:]')"
  export "CARGO_TARGET_${upper}_UNKNOWN_LINUX_MUSL_LINKER=musl-gcc"
  cargo build --locked --release --target "$triple" -p poracode-git-helper
  deps="$CARGO_TARGET_DIR/$triple/release/build"
  cp -R "$deps"/libgit2-sys/*/out/include/git2* "$M/include/"
  cp "$deps"/libgit2-sys/*/out/build/libgit2.a "$deps"/libz-sys/*/out/lib/libz.a "$M/lib/"
  cp "$deps"/libz-sys/*/out/include/z*.h "$M/include/"
)
ulimit -Sn 131072
python3 scripts/build.py --verify --linux-musl-prefix "$M"
python3 scripts/differential_verify.py
python3 parity/check_parity.py --platform linux
python3 scripts/hardening.py
```

The GNOME Keyring test requires `dbus-run-session`, `gdbus`, `gnome-keyring-daemon` and `secret-tool`. The QA run extracted their Ubuntu packages into a private prefix, compiled its GSettings schemas and set `BH_KEYRING_TOOLS` to that prefix. An already provisioned guest can use the tools on its PATH. The test allocates a fresh session bus, verifies the Secret Service owner and destroys the synthetic keyring.

### Windows x64 build

Use the x64 Visual Studio developer environment with LLVM Clang. Use a disposable build directory outside the source tree. Point `CURL_PREFIX` at the static Schannel install described below. Point `MCP_FIXTURE_PKI` at the disposable TLS fixture directory if OpenSSL is unavailable. Set `PORACODE_TEST_WSL_DISTRO` to the name of the test distribution. The build, test and staged checks run serially under the host's heavy-run gate.

```powershell
$qa = Join-Path $env:TEMP ("bh-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $qa | Out-Null
$env:BLOOD_DB = Join-Path $qa 'database'
$env:BLOOD_CACHE_DIR = Join-Path $qa 'cache'
$env:BLOOD_PKG_CACHE = Join-Path $qa 'packages'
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
| `poracode-relay`         | Start separately with `--serve --host 127.0.0.1 --port 0`. Use the reported port in `--relay-addr` with `--relay-server-id` and `--relay-origin-secret`. | `relay/<target>/poracode-relay`                             |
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

The staging command prints a fresh directory under `bin/`. It also accepts `darwin`, `linux` or `windows` to stage one platform. It checks the source-bound results and the executable hashes, invokes Poracode's existing manifest validators, checks Windows GUI subsystem headers and verifies the executor directory using `execdResource`. A macOS candidate has universal binaries for five resource helpers, with separate `darwin-arm64` and `darwin-x64` executors. The Intel executor must match both hello versions.

Each target contains `resources/relay/manifest.json` and a standalone relay beside `resources/`. The staged host test starts the resource copy and checks that its digest matches the standalone copy.

| Directory under the stage | Relay executable relative to that directory       |
| ------------------------- | ------------------------------------------------- |
| `darwin-arm64/`           | `resources/relay/darwin-universal/poracode-relay` |
| `linux-arm64/`            | `resources/relay/linux-arm64/poracode-relay`      |
| `win32-x64/`              | `resources/relay/win32-x64/poracode-relay.exe`    |

Staging selects the Linux directory from the verified ELF architecture. The live Ubuntu run covered arm64. Linux x64 has parser and selection tests only.

For an isolated distribution, take the target's complete helper directories and associated manifests from `$stage/<target>/resources/` as replacements after normal resource preparation. Preserve all unrelated assets. Refresh the runtime resource inventory using the normal packaging step and sign the resulting files and application through the release process. Rerunning native preparation can overwrite the candidate with Rust binaries. Production signing, publication and changes to the application's default packaging are outside this workspace.

## Security and portability

- `crypto/platform.c` handles system entropy, SHA-256, HMAC-SHA256 and constant-time comparisons. The executor authenticates the exact challenge bytes, delimits each transcript field, and separates the server proof. SHA-1 is used only for the RFC 6455 handshake. The scanner's persistent memoization hash has no authorization role.
- macOS uses [CommonCrypto](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man3/CCHmac.3cc.html) and the system TLS backend. [CCRandomGenerateBytes](https://raw.githubusercontent.com/apple-oss-distributions/CommonCrypto/main/lib/CommonRandom.c) supplies system randomness through libSystem. Keychain access still uses Security.framework. Linux uses [OpenSSL 3](https://docs.openssl.org/3.0/man3/EVP_MAC/) and libcurl built against OpenSSL 3. Windows uses [BCrypt](https://learn.microsoft.com/en-us/windows/win32/api/bcrypt/nf-bcrypt-bcrypthash), DPAPI and Schannel. Blood's experimental cryptographic and TLS implementations are outside the security boundary.
- `tls/http.c` restricts outbound requests to HTTP and HTTPS and requires [peer verification](https://curl.se/libcurl/c/CURLOPT_SSL_VERIFYPEER.html) and [host verification](https://curl.se/libcurl/c/CURLOPT_SSL_VERIFYHOST.html). It sets `CURLOPT_CAINFO` only for a non-null, nonempty roots path. It disables redirects, netrc and ambient proxies. Legacy SSE endpoints must preserve the scheme and authority. Long-lived SSE sessions reconnect after a transient failure and require a fresh endpoint. Finite HTTP requests apply their budget to both the transfer and the connection, including POSTs beyond [curl’s default 300 seconds](https://curl.se/libcurl/c/CURLOPT_CONNECTTIMEOUT_MS.html). Persistent SSE readers keep their 10-second connection limit. The loopback tests use a private CA, mismatched and untrusted certificates, and a signed CRL. No trust store is modified. Schannel fails closed when it cannot establish revocation status, including for a private CA without a usable distribution point.
- The [Rust MCP agent](../native/mcp-relay/src/framing.rs#L613) sets `max_idle_connections(0)` even within a probe. Blood keeps [fresh connections](https://curl.se/libcurl/c/CURLOPT_FRESH_CONNECT.html), [closes them after each exchange](https://curl.se/libcurl/c/CURLOPT_FORBID_REUSE.html) and disables [TLS session caching](https://curl.se/libcurl/c/CURLOPT_SSL_SESSIONID_CACHE.html). In the Linux reproduction, four new TCP connections resumed a TLS 1.3 session and skipped the replacement certificate. The [paired probe regression](scripts/mcp_recovery.py#L56) requires five separate exchanges without resumption for a successful probe. When the certificate changes to a wrong-host leaf, only `initialize` may reach the handler.
- The Windows build used the signed cURL 8.24.0 source archive, SHA-256 `fc2186817a3966cc99567da5d7284bcd5ed0538d654a634f666ebeeeebe4b174`, signer `27EDEAF22F3ABCEB50DB9A125CC908FDB71E12C2`. Build a static MSVC x64 library using the [cURL build instructions](https://curl.se/docs/install.html) with `BUILD_SHARED_LIBS=OFF`, `BUILD_STATIC_LIBS=ON`, `CURL_USE_SCHANNEL=ON`, `CURL_USE_OPENSSL=OFF`, `CURL_STATIC_CRT=ON`, `CURL_DISABLE_LDAP=ON`, `CURL_DISABLE_LDAPS=ON` and `USE_LIBIDN2=OFF`. Use `CMAKE_C_COMPILER=cl.exe` from the x64 developer prompt. The Windows preparation check rejects a missing Schannel backend, conflicting header and library versions, or unresolved LDAP imports. Disable optional compression, SSH, PSL and HTTP/2 libraries. Set `CURL_PREFIX` to the install prefix containing `include/curl/curl.h` and `lib/libcurl.lib`.
- Generate temporary TLS fixtures on a host with OpenSSL using `python3 scripts/tls_fixture.py <new-directory>`. On a VM without the OpenSSL command, copy that disposable directory, including `crl.port`, and set the test runner's `MCP_FIXTURE_PKI`. Never use these keys outside the test. The tests generate and delete them automatically when OpenSSL is available.
- Credential tests exercise the real macOS Keychain in a new private domain, real Windows DPAPI, and both a deterministic Linux `secret-tool` fixture and a real isolated GNOME Keyring. The latter runs under a new D-Bus session with its own HOME and checks the daemon PID before writing. Run `python3 scripts/linux_keyring.py` on Linux with `secret-tool`, `gnome-keyring-daemon`, `dbus-run-session` and `gdbus`. No regular user credentials are accessed.
- The executor uses a private Unix socket or an owner-only Windows named pipe with client token and session checks. A process waits for durable admission. Lease and output checks include supersession, partial acknowledgements, paged inventory and stale receipt rejection. Stderr tails remain in memory. A failed or unprovable retirement cannot produce positive proof.

## How to verify

Run one command at a time. Finish at the repository root with `bun run check:changed`. The differential harness uses real binaries from `RUST_BIN_DIR` and `bin/`. It refuses the same executable or matching hashes on both sides. A run writes per-helper receipts under `tmp/evidence/<platform>/`. The checker also compares repository source fingerprints, the discovered Rust test inventory, minimum comparison counts, exact hello identities and capabilities, registered cases, and local executable hashes.

```sh
python3 parity/check_parity.py --platform darwin
python3 parity/check_parity.py
python3 parity/check_parity.py --recorded
python3 parity/test_check_parity.py
python3 parity/test_packaging.py
python3 parity/check_benchmarks.py --table
```

With a fresh run, the default checker reads `tmp/evidence`. With only the archived receipts it reads `parity/evidence` and checks their source fingerprints. Recorded mode runs offline. Live mode also compares the exact handshake bytes, stderr and exit status of the local binaries. Every Windows executor result requires the opt-in WSL pipe scenarios. Set `PORACODE_TEST_WSL_DISTRO` to an isolated distribution containing `/usr/bin/head`. A missing scenario, truncated comparison corpus, wrong target, stale Rust or Blood source digest, incomplete CLI inventory or changed capability fails the gate.

Each Rust test maps to an externally observable behavior. The [original test selector](scripts/original_cases.py) distinguishes cases that actually launch an executable from cases that call only a Rust library. The driver compiles the original Rust binary tests unchanged with each binary selected through Cargo's compile-time executable variable. It requires the same test names on both arms and explicitly runs the opt-in executor reconnect stress and Windows WSL tests. The other Rust tests have corresponding black-box scenarios. The checker verifies each direct binary case by name.

```sh
node ../scripts/heavy-run-gate.mjs -- python3 scripts/rust_contracts.py execd --arm both --extended
node ../scripts/heavy-run-gate.mjs -- python3 scripts/rust_contracts.py mcp-relay --arm both
node ../scripts/heavy-run-gate.mjs -- python3 scripts/rust_contracts.py git-helper --arm both
PORACODE_HEAVY_GATE_SLOTS=1 node ../scripts/heavy-run-gate.mjs -- python3 scripts/benchmark.py --runs 7 --builds
python3 parity/check_benchmarks.py --archive
```

For the Rust executor's own POSIX tests, remove an inherited `PORACODE_EXECD_BINARY_FRAMING` from the test process. The original fixture reads NDJSON. The independent client also tests binary output through both the environment and CLI switches. The Linux write-failure fixture requires a short temporary directory because its generated Unix socket path is capped at 100 bytes. The harness allocates a short private path to keep it within the protocol limit.

## Reference checks

The reference used the unchanged native tree at `85b6080da1f09d0c565e2bbf4cef0dced018870f`. The macOS reference binaries used an external Cargo target. Each guest used a private copy of the native tree. The build group included the six executables, `poracode-hostd` and `poracode-hostdb-writer`.

The following commands reproduce the initial crate-level macOS runs from `native/` with the isolated Cargo environment above. Keep the final reference build grouped so Cargo resolves the same shared dependency features.

```sh
export RUST_TEST_THREADS=2
node ../scripts/heavy-run-gate.mjs -- cargo test --locked --release -p poracode-credstore -p poracode-usage-scanner
node ../scripts/heavy-run-gate.mjs -- cargo test --locked --release -p poracode-relay
node ../scripts/heavy-run-gate.mjs -- cargo test --locked --release -p poracode-git-helper
node ../scripts/heavy-run-gate.mjs -- cargo test --locked --release -p poracode-mcp-relay
node ../scripts/heavy-run-gate.mjs -- env -u PORACODE_EXECD_BINARY_FRAMING cargo test --locked --release -p poracode-execd
```

The original checkpoint's macOS Cargo runs passed 13 credential, 36 scanner, 66 relay, 92 Git, 112 MCP and 70 executor tests. Cargo lists one opt-in executor reconnect test separately. The differential suite explicitly runs that 100-cycle test against both programs. An early POSIX Rust run inherited binary framing while the fixture was expecting newline-delimited JSON. Running the reference in its intended environment fixed the four timeouts. The independent suite still exercises both binary-framing switches.

During qualification the Windows reference completed an outstanding read after pause. The regression fixture now signals that the child has written, sends more than one kernel read of data and checks the exact byte ranges and remaining backlog. It accepts at most one outstanding Windows read and requires a separate active execution to make progress while the first is paused. Twelve consecutive targeted Windows pairs passed after the repair.

## Platform details

- Blood 0.0.23 rejects symlinks in a loaded workspace. The build copies headers and archives, keeps compiler stores outside the checkout, and runs link fixtures outside the source tree. The generated Unicode data comes from the same locked Unicode 16 regex tables as the executor. The Git folding tables use Unicode 17. Both include their respective data licenses.
- The guarded engine cannot run the tape used by the fuzzer in this release. The build driver tests the regular workspace under the guard, then copies the same sources and the tape drivers into a temporary workspace for the VM fuzz pass.
- The default Intel macOS code generation hit an LLVM symbol-subtraction relocation error. `--lto full` worked. The universal build checks the arm64 and Intel hello replies individually. macOS x86-64 runs under Rosetta on this machine.
- Blood emits console PE files by default. Windows packaging uses [Microsoft EDITBIN](https://learn.microsoft.com/en-us/cpp/build/reference/subsystem?view=msvc-170) to select the Windows subsystem for the usage scanner and executor before signing, leaving the inherited-process-pipe entry point intact. Both images must match the Rust subsystem.
- On Ubuntu the default linker ignored Blood's packed-relative-relocations option. The isolated Clang wrapper used the `ld.lld` supplied in the temporary Rust toolchain. The executor needs GNU libc and system OpenSSL 3. The other five helpers were built for musl with no dynamic loader. The TLS relay still uses the receiving host's trust anchors.
- The Windows fixture runner assigns the Rust test process to a private Windows job before resume. This prevents its own unrelated test `ping` children from holding a temporary directory after the test runner exits. No test retry or longer test deadline is used.

## Safety and rollback

Both executors consume the same custody schema and decline incompatible evidence. Stop the active owner cleanly before switching binaries. Keep the existing store and vault. For rollback, restore the previous matching helper binaries and manifests together. Never manually lower the SQLite user version or delete admission evidence. The differential suite opens a Rust-created store with Blood and a Blood-created store with Rust, covers a v4 migration, and checks that v5 cannot silently reopen v6.

During the initial Git investigation the reference checkpoint operation discovered the enclosing checkout from an empty fixture directory. It created the temporary `refs/x` reference at `4833a57f9030994d71b4d8c3897ddd421c551095`. I removed that exact reference conditionally on the matching object id, verified it was absent, and left the checkout's branch and index intact. The harness now places repository fixtures outside the checkout, refuses enclosing repositories and sets a Git discovery ceiling.
