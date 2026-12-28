# Blood native helper handover

**1,184/1,184 mapped obligations passed in 18,051 paired comparisons.** The [ledger](parity/ledger.json) includes all 686 discovered Rust tests. The counts apply to the measured contracts and platforms. The comparison found [four Rust bugs](#rust-bugs-found-by-the-comparison-and-fixed), which are fixed. The additional hardening cases explain intentional differences.

The Windows images are x86-64 PE32+. The available SwiftVM image is Windows 11 Pro on ARM64, which ran these executables under x64 emulation. Native x86-64 Windows hardware and an x86-64 Windows kernel were unavailable on this Apple Silicon host. The WSL pipe tests ran under WSL 1 in an isolated copy. The macOS host and Ubuntu VM ran native arm64 executables. The Intel macOS slices were exercised under Rosetta.

## Verified ledger and paired comparisons

| Helper             | Protocol        | Helper version | Rust tests | Mapped | macOS |  Linux | Windows |
| ------------------ | --------------- | -------------- | ---------: | -----: | ----: | -----: | ------: |
| credstore          | 1               | 0.1.0          |         13 |     29 |   108 |    109 |     107 |
| usage-scanner      | 2, cache 3      | 0.1.0          |         36 |     66 |   679 |    679 |     677 |
| relay-server       | 3               | 0.1.0          |         67 |    115 |    36 |     36 |      36 |
| git-helper         | 6               | 0.8.7          |         95 |    152 |   204 |    204 |     204 |
| mcp-relay          | 2025-11-25      | 0.4.0          |        117 |    186 |   269 |    269 |     273 |
| execd              | 5, inventory 6  | 0.5.0          |        177 |    286 |   136 |    136 |     185 |
| hook               | 1               | 0.1.0          |         26 |     48 |   673 |    673 |     673 |
| chrome-native-host | 1               | 0.1.0          |         18 |     34 |    75 |     75 |      75 |
| wslfs              | 2               | 0.1.0          |         27 |     55 |     - |  2,905 |       - |
| wslexec            | 1, continuity 2 | 0.1.0          |        110 |    177 |     - |  8,046 |       - |
| service-launcher   | 2               | 1.0.0          |          0 |     12 |     - |      - |     225 |
| pty-job-owner      |                 | 1.0.0          |          0 |     24 |     - |      - |     284 |
| **Total**          |                 |                |        686 |  1,184 | 2,180 | 13,132 |   2,739 |

The mapped column counts individual obligations, including each discovered Rust test. The platform columns count paired workloads. A workload can exercise several envelopes or error codes. The ledger requires the original binary tests by name and reports library-only cases through matching external scenarios. The credential operations are `seal`, `unseal`, `delete`, `status` and the restricted macOS `write_generic_password`.

### Release SHA-256 digests

The hashes below identify the qualified release executables before application signing. The [run receipts](parity/evidence/) also identify the reference binaries, Rust host and source inputs. The macOS Intel slices were extracted from the universal files and compared with x86-64 Rust handshakes under Rosetta.

| Target          | Helper             | Blood SHA-256                                                      |
| --------------- | ------------------ | ------------------------------------------------------------------ |
| macOS arm64     | credstore          | `56f36faf18e75b3c4f4be06734566a3122270a70ac9c65c1323ab8c904fe6bb1` |
| Linux arm64     | credstore          | `65f8168b1c84acdf29f151c3169e535192b3a02b5a176394b175d38aba7866dc` |
| Windows x64     | credstore          | `9a6c1d0867ae20cb457594a918a6b006a0a0783762f05c1235ba9c814bf4478d` |
| macOS x64       | credstore          | `f6b454ce1bac909dcd3611a7b92ff8f6a382c4c295b1496aac95017932151261` |
| macOS universal | credstore          | `0cd8f79de2227e3731279cb78161d02f6cb627b05ee29c6558eb303a2f2a8a3e` |
| macOS arm64     | usage-scanner      | `3cbae12ee831288b97e4731b4e27d74dd2e517e5dcf77ed14917285728252965` |
| Linux arm64     | usage-scanner      | `fdc734c66a0c8d89dbb994daa39b53cad216750ef854aa19edf1606020ccc5a4` |
| Windows x64     | usage-scanner      | `559386c9062418d11ec2e018caeb25ccd27edae500ea733ad33a8631fb36635b` |
| macOS x64       | usage-scanner      | `3479f69e0277251d59cbb63eaef6fa6595cfe81d85d4982883c06c08b48e906e` |
| macOS universal | usage-scanner      | `3fe3cd376c4d43d44d3cea115fdade1264ceaa5364cc10517f66820329960f87` |
| macOS arm64     | relay-server       | `cb610a0248554623faed675ef0a80fbf3ce922671509e759555fe904510685fc` |
| Linux arm64     | relay-server       | `fd283cbfd362b12da56f1e22ee5239def1544f4bc6880905e75be1be256752f0` |
| Windows x64     | relay-server       | `47074373ae7b46e0d964414e88aa333880486cdb10c33c88b753406dde9cc359` |
| macOS x64       | relay-server       | `d21e9c6b2ef8d930991ca4bd567a850698facb3bf9c2760cec559181b5074c1d` |
| macOS universal | relay-server       | `7a7ad47a1f076e8e783adf03a8cb18b4f2b51b95d8aedbfed53d35bde4a5a874` |
| macOS arm64     | git-helper         | `19e3f7f86c97615b2257cc98eeee06c870df953a8694df02a781594877f16032` |
| Linux arm64     | git-helper         | `7d212e1f2906efdaf28abc742259a98d4ecfd69dccd081eec087d2505b9ef403` |
| Windows x64     | git-helper         | `3b1967a1e358a38cf97917e78a85ec20daae9f57515f248f494b4831ff0233b5` |
| macOS x64       | git-helper         | `eaf64697b0f99cb1585fc1b7ff654419e48d64c317819cd2938a3a6796c48dc8` |
| macOS universal | git-helper         | `0f94012162208172446c7d04f4cb22e54f2e11d950c8e619a1b7643bb90ed59f` |
| macOS arm64     | mcp-relay          | `c957d6c7dff082bbcd7d936f63a842898a8ca4eca001bf500876ca2d2fe9fd06` |
| Linux arm64     | mcp-relay          | `95a978e90185ecd40e780bca75d93fa59aa2a7e58d1c93a465320948f6f9933e` |
| Windows x64     | mcp-relay          | `adce4c666a6338c9306e9034ea0c4ebbe0f15efcef6fcf452f90498023e312ad` |
| macOS x64       | mcp-relay          | `3366a037e7bdb54ee33deb0df724470182a18e30077082d9f6032f783ddadc90` |
| macOS universal | mcp-relay          | `d03a51f695fec446ee5ba34ce107d2345b43dd492cf077d9544ea21d8e9d733b` |
| macOS arm64     | execd              | `e52e62f88a8c3e1e5ad6e2857c18573a7b76843df102cc6698f9c8777e53f552` |
| Linux arm64     | execd              | `4a017977ad7ae0876568e654c49deba002bbe2fe97ecdc18dede784ffbeb4a3a` |
| Windows x64     | execd              | `cbe380142a8346b1bbf892d13af54c0b6bb9d51c54853f1eeefd2c9e924d5376` |
| macOS x64       | execd              | `675fa3b6c69bc7b649fbfe49eef103a72dc8347b4d8ac1d427749d69b57ed1d6` |
| macOS universal | execd              | `9f8046d266caaf15c8ba884a7e5023c44aeaa120e0446d7165b5c6b8c68c9bc0` |
| macOS arm64     | hook               | `7137af51555c089dc59edc716914c382d0422f95303714da4c6f072fd0c865c5` |
| Linux arm64     | hook               | `2343f5a41bb43f8564b00b720aa961b4e73656e729a19903c7d39f879e60716d` |
| Windows x64     | hook               | `af547870084c58699362328ad433f48835c2baacd94558c2f88d77e0333904d9` |
| macOS x64       | hook               | `782d7c33cc38958065d5ae675e4e32e592646ca0bd6132a0247c9fee9b013ed5` |
| macOS universal | hook               | `f3116642ccf6fc54d3a66cf5f9a098f581df9ea89fa1e7e5769cdaed21ac5bbe` |
| macOS arm64     | chrome-native-host | `aa2dcc9bdbb54eabc5d47ff0b65a16a7f62376c0d3bcf706df7f8a69b373f7db` |
| Linux arm64     | chrome-native-host | `f3b7b5f6f1344dbc52220e7162cf767944833efd527c028d5157f8af8f1eb58b` |
| Windows x64     | chrome-native-host | `a892669b32e8ce0940430715853703c36436bbd735d08f51dcfc7f5a2706e762` |
| macOS x64       | chrome-native-host | `53438760b889db55303e319bb58b026d6348017a634f37089ab91824571d8c5c` |
| macOS universal | chrome-native-host | `e235d13ca8d0096fc1e9d98675a80236ef2c77524780edd2ce1cc3d0e4da158e` |
| Linux arm64     | wslfs              | `b629262ff60679ac46490150814152b06c1e1b85b1b33799ff173c63f4ff89b8` |
| Linux arm64     | wslexec            | `a5fbd356fdf71d5947992a1692351bb835c6dd4cc474da45bf9eab42d9557469` |
| Windows x64     | service-launcher   | `ad7478dceaf468b4f32d37a715da9e51e0c0ec95930d85db91684d930a8778e7` |
| Windows x64     | pty-job-owner      | `f10b806f20e0f7ab1a19b6f1661e9d4e906949d3c5286ba0682ea23cb13c1e11` |

## Rust bugs found by the comparison and fixed

The relay's foreign channel close and the macOS executor's descriptor 65,536, reported with the first six helpers, were fixed by #1906. The four bugs below were fixed in Rust together with the ports. Each has a Rust regression test that failed before the fix, and all are ordinary paired comparisons now.

- **`poracode-wslfs` could remove the whole project.** A name with a NUL byte resolved to the project root, so a recursive `rm` of `"x\u0000"` deleted the project. [Component validation](../native/crates/poracode-paths/src/lib.rs) refuses such a name with `EINVAL`, and joining components no longer has a substitute path. The `hidden-names` case compares ten operations with four names each.
- **`poracode-wslexec` could kill a command that was just starting.** A scan for orphans took its list of commands before it read the process table. A leader that started in between looked like an orphan of older commands and was killed when they retired. Both protocol versions now read the table first. The registry is locked from the fork until the registration, so every leader in the table is known. In 200 rounds the old code killed 7 commands in version 1 and 6 in version 2. The new code killed none in 3,200.
- **`poracode-wslexec` killed every program in command mode on WSL 1.** `waitid` leaves its record untouched there while the program still runs, and the service read an uninitialized one. The record is now cleared first. In a WSL 1 distribution the old build answered `SIGKILL` for every program, and the fixed build matches Blood byte for byte. The Windows host runs every short Git command of a WSL project in this mode, so Git failed in WSL 1 projects before the fix.
- **`poracode-git-helper` search omitted deep folders on Windows.** Its own `git ls-files` ran without `core.longpaths`, and Git skips folders beyond `MAX_PATH` without an error. The `deep-search` case covers both kinds of search.

## Additional fail-closed behavior

The measured contract is the mapped, black-box test set. **Literal equivalence for every possible input is not claimed.** The following fail-closed choices matter when reviewing or deploying the change.

- The credential file publisher uses a durable exclusive temporary file and an atomic no-replace link. It refuses to open a linked final record. The reference checks existence before a rename, which can replace a competing writer on Unix. The safety checks run two writers against the same disposable record. A stale PID-based temporary file returns `unavailable`. Only a failed publication link to an existing final record returns `collision`. Blood removes only its own temporary file. The [Rust cleanup path](../native/credstore/src/lib.rs#L294) also attempts to remove a pre-existing temporary on creation failure.
- Blood declines HTTP response fields containing CR, LF or NUL. The local safety test confirms an invalid response cannot preempt a subsequent valid one.
- The MCP filter stops repeated pagination cursors with JSON-RPC error `-32000`. It never follows an endless repeating cursor. TLS validation remains enabled, including Schannel's certificate revocation checks.
- The [Rust HTTP relay](../native/mcp-relay/src/relay.rs#L696) can resume TLS across separate POSTs. In the [session test](scripts/mcp_recovery.py#L88), the loopback server selects a wrong-name leaf after initialization. Replacing the whole TLS context forces a new handshake and both implementations reject it. On all three systems, retaining the ticket keys let the Rust relay resume the original authenticated session without seeing the new leaf. Blood requires a new certificate check and sends no further MCP request. This last assertion is separate from the paired totals. TLS diagnostics vary by backend. The tests compare the protocol error code or process exit, the absence of leaked credentials and the actual requests received.
- The POSIX executor declines a live or non-socket endpoint. It only clears a refused, same-owner socket with unchanged device and inode. The safety test checks that a separate listener and a regular file retain their identities.

- On WSL 1, which has no `openat2`, `poracode-wslfs` cannot confine `read`. Rust answers the first such request of a process with `EIO` and later ones with `EINVAL`. Blood always answers `EINVAL`.
- `poracode-service-launcher` passes only its three standard streams to the service. The Rust launcher lets every inheritable handle of the task scheduler through.
- The debug form of unusual characters in some `poracode-wslexec` error texts covers the common unprintable ranges, not all of Unicode. Codes and statuses are the same.

Run `python3 scripts/hardening.py` for the extra candidate-only checks. They do not generate paired success counts. The high descriptor and retained TLS ticket checks are separate assertions in the executor and MCP drivers. The Linux verification process inherited a soft descriptor limit of 131,072 for this run so that it could exercise the same high descriptor. No persistent limit or shell configuration was changed.

## Qualification results

These results cover the helper sources and test drivers in this commit. The receipts bind the source fingerprints to the executable hashes above. Staging records the checkout’s `gitSha` in each standard helper manifest and the executor’s source digest in its manifest. Application defaults and the shared wire contracts remain unchanged. The Rust helpers changed only for the four fixes above. The host, the desktop and the packaging scripts only learned to find and verify the six new programs.

| Platform                   | Executables                                           | Credential store                                                         | Crypto and HTTPS                            | Staged host workflow                                                                  |
| -------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------- | ------------------------------------------------------------------------------------- |
| macOS 27.2 arm64           | arm64 and universal                                   | Private macOS Keychain                                                   | CommonCrypto and system libcurl             | Passed with the packaged helpers and separately with the Intel executor under Rosetta |
| Ubuntu 24.04.5 arm64       | Nine static musl executables and a GNU/Linux executor | Private D-Bus and GNOME Keyring plus deterministic `secret-tool` fixture | OpenSSL 3 and static OpenSSL-backed libcurl | Passed with the build library path removed                                            |
| Windows 11 Pro ARM64 guest | Static MSVC x64 PE32+ under emulation                 | DPAPI                                                                    | BCrypt and static Schannel libcurl          | Passed with `execd-v1.exe`. Real WSL 1 stdin and retirement tests passed              |

- The build driver ran Blood 0.0.23 on each system. Each workspace passed `blood check` and `blood lint` with zero findings. The guarded tests numbered 70 on macOS, 91 on Linux and 78 on Windows, with 18, 20 and 20 seeded properties at 150 seeds each. The fuzz drivers of every applicable helper ran 250 cases per test. All release binaries built on every system.
- The [parity checker](parity/check_parity.py) verified **1,184 of 1,184** obligations across all applicable platforms. The per-system totals were 812 on macOS, 1,044 on Linux and 935 on Windows. The 28 [receipts](parity/evidence/) identify matching release files, the Rust owner, input fingerprints and every paired case. Live checks compared every hello frame or version line byte for byte, including the executor's inventory handshake.
- `python3 scripts/differential_verify.py` selected real release binaries. The checker binds the executable hashes of the six programs that a host starts itself to the run that started them together.
- The original Rust executable tests ran unchanged against each implementation. The macOS, Linux and Windows counts are the `upstream.` cases in the receipts. The relay's Rust loopback tests call its library directly. Its paired driver instead uses the release programs and dedicated release builds for the short-deadline fixtures. The service launcher and the job owner have no Rust tests of their own. Their obligations come from their command lines, replies and environment rules.
- Under Rosetta, the Intel slices of `hook` and `chrome-native-host` passed 669 and 66 comparisons with Intel Rust builds. `otool -L` shows only `libSystem.B.dylib` for both architectures of both programs.
- In a WSL 1 distribution, fixed request scripts compared the Linux arm64 images of `hook`, `wslfs` and `wslexec` with Rust. The only difference is the `read` error code described above.
- `poracode-hostd --helper-plan-v1` accepted the staged packages of macOS and Windows. A missing or changed file of each new program, and a program that never answers, selected Rust for the whole set.
- `python3 scripts/hardening.py` passed five checks on macOS, six on Linux and six on Windows. Schannel accepted the valid loopback certificate and rejected a second certificate on the same issuer’s signed revocation list. No HTTP request reached the revoked endpoint. The Windows test harness builds a separate fault-injected image to stall a single job. It verifies a second terminal can renew its lease and exchange input, pending bytes remain collectible, and an unconfirmed worker prevents clean shutdown. The kernel probes also exercise interrupted Linux process queries, a cancelled named-pipe accept and delayed or unavailable Windows job evidence.
- `python3 scripts/host_stack.py --stage "$stage"` passed on every system. The Linux and Windows guests verified the SHA-256 of every staged executable against their own receipts. `python3 parity/test_check_parity.py` passed 18 tests. `python3 parity/test_packaging.py` passed five tests on each system.
  - From the repository root, `bun run check:changed` passed format, lint, typecheck, the provider audit, `rust-review`, Clippy, 107 Vitest tests, the packaging and workflow tests, and 3,953 Rust tests of the host, the CLI, `git-helper`, `poracode-hello` and `poracode-paths`. In the Linux guest, Clippy and all tests of `wslexec`, `wslfs`, `git-helper` and `poracode-paths` passed. In the Windows guest, Clippy and the 112 CLI library tests passed, including the choice of the service launcher. The browser extension completed its handshake through both Chrome hosts.

### Regression coverage added during review

- The [guarded credential test](credstore/validation_tests.blood) distinguishes a recycled PID from an occupied destination and checks file contents and cleanup. The [paired test](scripts/verify_credstore.py#L177) reserves both implementations’ PID-specific filenames before sending a seal request to either process.
- A directory link could leave the repository and lead back inside. The Git helper now walks one component per pinned handle, rejects an escape at the first hop and treats links as leaves during search. Additional tests cover retargeted roots, positional protocol versions, duplicate environment keys, missing versus empty ignore files and Windows 8.3 path aliases in watches and subtree checkpoints.
- The scanner distinguishes malformed values on selected paths from ignored content. Duplicate typed cache fields force a rescan. The request decoder fills the validated fields directly and preserves byte offsets.
- Relay stream responses keep the route's original deadline. Progress on the control socket refreshes its write deadline. Windows tests post both receive buffers before the oversized send to prevent Winsock discarding bytes on reset. The macOS test checks both the exact initial response header on a burst and the complete split response.
- MCP client tests cover TLS trust, keep-alive, session resumption and certificate changes in probe, relay, filter and schema modes. They exercise fragmented final headers after a 103 response, the probe's own TLS deadline, aggregate SSE limits, repeated endpoint negotiation and recovery from a transient discovery error.
- Executor regressions cover fragmented bootstrap, orphan retirement with an active successor, split multibyte output, replay ordering, durable final dispositions and job ownership. On Windows, both replay and ordinary output leave eight slots available for control traffic. The original deferred launch and close test caught a regression in the first revision. It passed unchanged in isolation and in the full suite after the reserve was restored.

- Coverage for the six leaf helpers: signals reach parents before children, so a shell cannot report the kill of its own job. Events and log lines that share one file keep one position. Git on Windows finds the home folder through `HOMEDRIVE` and `HOMEPATH`, uses long paths in search, and starts its children without a console window. The storm test exchanges a folder with a link throughout 3,000 requests. Watch and custody scripts create their folders and children before the step that is compared, so load on the machine cannot change the result.
- `poracode-wslexec` command mode sends the replies of pipelined requests that need no process at once. A command that outlives its kill delays only its own reply, and at the end of the input every command is told to stop before any is waited for. The `commands.pipelined` and `commands.unkillable` cases failed on the earlier Blood build. The second one needs `sudo` without a password in the Linux guest, because only a process of another user survives the kill.
- `poracode-hook` still delivers its event and reply when debug output goes to a closed pipe, and it keeps the digits of long numbers. Both cases failed on the earlier Blood build. A payload with 64,000 fields now takes 0.02 seconds instead of 7.3.
- The evidence inputs of a helper follow the dependencies that `package.blood` declares. The job owner's receipt did not cover the shared `process` package before.

### Teardown

All owner launches used a private `PORACODE_BASE_DIR`, HOME and disposable data. The harness stops the real owner through stdin EOF and checks that its worker processes have exited. After the staged runs there were no guest helper processes under the test roots. The `BloodFixture` WSL 1 distribution was stopped. The clones `BH2A-7e64-linux` and `BH2A-7e64-windows` were stopped, deleted and removed from the Trash. The original `Poracode Windows QA` and `poracode-linux-arm64-qa` were never started and are the only machines left.

## macOS arm64 release benchmarks

The tables show **Rust / Blood** medians on an 18-core Apple M5 Pro with 48 GiB of RAM, using rustc 1.101.0, Blood 0.0.23 and Python 3.15.3. Lower is better for time, memory and size. Higher is better for operations, frames and MiB per second. The benchmark alternates the order of the executables and uses seven measured samples of each workload and build per helper. Raw observations and the matching SHA-256 digests are in [benchmarks.json](parity/benchmarks.json).

Compared with Rust, JSONL throughput rose 154.0%, Git throughput 14.6% and PTY throughput 3.9%. Vault throughput was level. WebSocket forwarding fell 2.4% and HTTP MCP probe latency rose 15.0%. Stripped, five of the eight macOS executables were smaller than their Rust counterparts. The scanner was 34.6% larger, `hook` 37.5% and `chrome-native-host` 3.7%.

| Helper             |      Unstripped bytes |        Stripped bytes |     Hello ms | Hello peak MiB | Workload peak MiB |                          Workload |
| ------------------ | --------------------: | --------------------: | -----------: | -------------: | ----------------: | --------------------------------: |
| credstore          |     681,648 / 574,938 |     492,984 / 485,626 |  6.33 / 6.32 |    6.05 / 6.11 |       6.11 / 6.22 |       112.11 / 112.32 vault ops/s |
| usage-scanner      | 1,153,240 / 1,384,522 |   828,808 / 1,115,818 |  3.94 / 3.95 |    2.16 / 2.48 |     15.58 / 15.48 |     399.24 / 1,013.90 MiB/s JSONL |
| relay-server       |   1,097,760 / 830,154 |     780,696 / 700,170 |  4.61 / 3.98 |    2.19 / 2.23 |       2.55 / 2.58 | 17,185.53 / 16,770.39 WS frames/s |
| git-helper         | 3,259,504 / 2,615,130 | 2,500,968 / 2,189,194 | 10.01 / 8.59 |    6.78 / 6.42 |       9.88 / 9.62 |         104.99 / 120.32 Git ops/s |
| mcp-relay          | 4,826,928 / 1,370,570 | 3,601,192 / 1,101,658 |  7.76 / 8.06 |    6.39 / 6.27 |       7.73 / 8.69 |            14.78 / 16.99 ms/probe |
| execd              | 5,147,008 / 3,414,442 | 4,108,696 / 3,062,810 |  4.70 / 4.17 |    2.36 / 2.56 |     16.88 / 16.89 |         117.43 / 122.05 MiB/s PTY |
| hook               |     801,008 / 956,954 |     570,504 / 784,330 |  3.25 / 3.16 |    2.16 / 2.38 |       2.30 / 2.80 |              4.63 / 5.33 ms/event |
| chrome-native-host |     705,944 / 612,538 |     498,504 / 516,874 |  3.29 / 3.10 |    2.16 / 2.19 |       2.45 / 2.64 |           7.67 / 7.70 ms/exchange |

| Helper             | Hello CPU ms | Workload CPU ms | Incremental check ms |   Check CPU ms | Clean build s |   Build CPU s |
| ------------------ | -----------: | --------------: | -------------------: | -------------: | ------------: | ------------: |
| credstore          |  3.14 / 3.25 |   94.98 / 96.28 |       155.20 / 30.11 | 134.99 / 25.68 |   3.36 / 2.33 |   9.32 / 6.13 |
| usage-scanner      |  2.01 / 2.22 |  132.16 / 39.52 |       149.59 / 33.70 | 134.40 / 28.71 |   5.69 / 2.54 | 15.35 / 11.93 |
| relay-server       |  1.89 / 1.77 |     7.56 / 6.66 |       147.37 / 33.62 | 127.47 / 29.03 |   3.81 / 2.36 |   9.85 / 7.57 |
| git-helper         |  5.33 / 4.76 | 164.62 / 158.24 |       239.87 / 39.91 | 185.68 / 34.27 |  24.09 / 3.84 | 79.24 / 15.85 |
| mcp-relay          |  4.46 / 4.23 |     6.41 / 7.55 |       181.42 / 40.09 | 155.98 / 34.46 |  23.01 / 3.35 | 72.35 / 11.77 |
| execd              |  1.76 / 1.81 | 144.43 / 100.41 |       147.83 / 37.04 | 131.17 / 32.76 |  17.58 / 2.86 | 43.27 / 12.11 |
| hook               |  1.68 / 1.82 |  91.80 / 112.20 |       145.84 / 29.09 | 126.70 / 25.52 |   4.36 / 2.06 |  10.70 / 8.18 |
| chrome-native-host |  1.72 / 1.81 | 188.01 / 192.14 |       140.21 / 27.83 | 125.37 / 23.68 |   4.08 / 2.13 |  10.06 / 6.26 |

`credstore` and `execd` are the same binaries as before the review, so their results were kept. Everything else was measured again on a machine with other work running, so compare the two sides of a row and not the rows of different runs.

The archived `hook` samples show Blood 15% behind per event. A second check started Rust, the earlier Blood build and this one in random order, 3,077 times each: the medians were 4.64, 4.80 and 4.66 ms. The difference in the table is noise.

`wslfs` and `wslexec` run only on Linux and were measured in the arm64 guest with nine samples and no builds. Peak memory is missing there, because Linux counts the memory of the measuring process until the new program starts. Rust checks every 10 ms whether a program has ended and Blood waits for the event. That explains the difference for `wslexec`.

| Helper (Linux) |        Stripped bytes |    Hello ms | Hello CPU ms | Workload CPU ms |                   Workload |
| -------------- | --------------------: | ----------: | -----------: | --------------: | -------------------------: |
| wslfs          |     642,992 / 901,568 | 0.25 / 0.31 |  0.19 / 0.23 | 368.87 / 370.93 | 136.97 / 135.78 file ops/s |
| wslexec        | 2,171,864 / 1,307,056 | 0.35 / 0.46 |  0.21 / 0.39 | 500.02 / 151.04 |  43.64 / 740.64 programs/s |

- Startup runs a new process with `--hello` and measures spawn through exit. No file-system cache is flushed. `wait4` records the child's CPU and peak RSS. Workloads run under a separate fresh Python collector per sample. The OS reports cumulative child CPU and the maximum child RSS for that workload, including waited-for descendants where the OS accounts for them. The reported peak is a per-process high-water mark. The driver's own CPU and RSS are excluded.
- Workloads include 24 vault create/read/delete operations, an uncached 50,000-record JSONL scan, 256 one-KiB binary WebSocket forwards on loopback, 30 status/search/diff requests over warm Git daemons, one local HTTP MCP probe through discovery and session deletion, an 11 MiB PTY stream with a checked SHA-256 digest, 40 hook events forwarded to a loopback host, and 40 Chrome requests of 64 KiB answered from 40 bridge entries. On Linux, 600 file operations with 64 KiB of data and 150 programs with 64 KiB of input.
- Byte counts use the symbol-preserving release binaries and copies processed by the system `strip`. Rust uses the workspace ThinLTO release profile with stripping disabled for measurement. Blood uses `--release --symbols` for sizes and build measurements. Timed runtime workloads use the same release executables as differential testing.
- Clean builds start each sample with a fresh Cargo target and build directory or a fresh Blood database and compiler cache. Cargo's compiler wrapper is disabled. Local Cargo sources and toolchains are already present. The Blood build uses pre-staged static C libraries. Cargo compiles its bundled C dependencies during the clean build. These times describe the two build workflows and exclude provisioning or downloading tools. Incremental checks repeat an unchanged, warmed `cargo check --locked -p <crate>` or `blood check <package-directory>`.
- All 112 clean builds ran sequentially. The archive includes the SHA-256 of both the symbol-bearing and stripped size samples, as well as the separate release digests used for timing. The checker recomputes each median from seven observations and verifies the release digests against the corresponding macOS receipts.

### macOS startup and connection experiments

Agents wait for every hook event, so its latency was measured again with 400 interleaved launches and 320 forwarded events per program. Entries are median ms, with the 90th percentile in brackets. Startup was 5% faster than Rust. Forwarding and Chrome exchanges are level within the noise: their order changed between runs.

| Program            | Measurement        |        Rust |       Blood |
| ------------------ | ------------------ | ----------: | ----------: |
| hook               | `--hello`          | 2.98 (3.68) | 2.82 (3.44) |
| hook               | Forwarded event    | 4.39 (4.83) | 4.40 (5.35) |
| chrome-native-host | `--hello`          | 2.60 (3.24) | 2.51 (3.02) |
| chrome-native-host | Request and answer | 7.51 (8.12) | 7.84 (8.45) |

The Linux arm64 images of `hook` took 0.11 ms against 0.20 ms to start and 0.27 ms against 0.33 ms to forward an event.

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
    -p poracode-hook -p poracode-chrome-native-host \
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

Poracode ships nine static musl helpers. The executor uses the GNU/Linux target. The Rust references of `wslfs` and `wslexec` are built for the musl target as well, the way they are released: `cargo build --locked --release --target "$triple" -p poracode-wslfs -p poracode-wslexec`, copied next to the other references. Run the initial Cargo build above first for the GNU executables and SQLite. Use `--linux-musl-prefix` for the portable releases. The staging gate inspects the ELF headers, checks the architecture against the live handshake, and rejects an interpreter or dynamic segment in any portable helper.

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
        -p poracode-hook -p poracode-chrome-native-host `
        -p poracode-service-launcher -p poracode-pty-job-owner `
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

| Helper                        | Host selection                                                                                                                                           | Packaged location relative to resources                     |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `poracode-credstore`          | `--credstore PATH`                                                                                                                                       | `credstore/<target>/poracode-credstore`                     |
| `poracode-usage-scanner`      | `PORACODE_USAGE_SCANNER_BIN=PATH`                                                                                                                        | `wsl-helpers/usage-scanner/<target>/poracode-usage-scanner` |
| `poracode-relay`              | Start separately with `--serve --host 127.0.0.1 --port 0`. Use the reported port in `--relay-addr` with `--relay-server-id` and `--relay-origin-secret`. | `relay/<target>/poracode-relay`                             |
| `poracode-git-helper`         | `PORACODE_GIT_HELPER_BIN=PATH`                                                                                                                           | `wsl-helpers/git-helper/<target>/poracode-git-helper`       |
| `poracode-mcp-relay`          | `--mcp-relay PATH` and `PORACODE_MCP_RELAY_BIN=PATH`                                                                                                     | `wsl-helpers/mcp-relay/<target>/poracode-mcp-relay`         |
| `poracode-execd`              | `--execd PATH` and `PORACODE_EXECD_PATH=PATH` or `PORACODE_EXECD_BIN=PATH`                                                                               | `execd/<target>/execd-v1`                                   |
| `poracode-hook`               | The active backend, for each launch and for the copies that user hook files run                                                                          | `wsl-helpers/hook/<target>/poracode-hook`                   |
| `poracode-chrome-native-host` | The desktop registers the active program with Chromium browsers at startup. `PORACODE_CHROME_NATIVE_HOST_BIN=PATH` for a Rust host                       | `chrome-native-host/<target>/poracode-chrome-native-host`   |
| `poracode-wslexec`            | The active backend, for the file watch and the Git commands of a Windows host in a WSL distribution                                                      | `wsl-helpers/wslexec/<target>/poracode-wslexec`             |
| `poracode-wslfs`              | No caller in the Rust host yet                                                                                                                           | `wsl-helpers/wslfs/<target>/poracode-wslfs`                 |
| `poracode-service-launcher`   | A new installation of the Windows service. An installed service keeps the launcher recorded in its registration                                          | `service-launcher/<target>/service-launcher-v1.exe`         |
| `poracode-pty-job-owner`      | The desktop, before each assignment. A failure before the assignment returns to Rust                                                                     | `pty-job-owner/<target>/poracode-pty-job-owner.exe`         |

A set is used only as a whole. macOS needs 8 programs in 9 files, Linux 10, and Windows 10. A Windows package also carries the Linux images of `hook`, `wslfs` and `wslexec` for both WSL architectures. They are verified by digest, because Windows cannot run them. If any file is missing, damaged or silent, the host starts every Rust helper instead.

If the desktop falls back after Chrome registration, it registers the Rust program at once.

If a Blood `poracode-wslexec` does not greet the Windows host in a distribution, that distribution uses the Rust program until the host ends. The backend status keeps reporting Blood, because the programs of Windows itself are not affected, and the host log records the change.

`scripts/host_stack.py` is the runnable example. It launches a real Rust owner with the six programs that a host starts itself, a local relay, one-time pairing credentials, a disposable Git repository, synthetic usage logs and a local MCP child. It starts a shell through the terminal API, writes and resizes it, verifies output and scrollback, closes it and checks the durable retirement proof. It uses the client's remote protocol generation 17. The profile, HOME and `PORACODE_BASE_DIR` are temporary. Running it with `python3 scripts/host_stack.py` compares the complete Rust and Blood configurations. The production relay key should be generated independently of the test key and handled by the normal provisioning flow.

The host CLI's helper flags and supervisor discovery overrides are separate. Set both where shown to avoid a sibling Rust binary being discovered. A successful `--hello` alone does not demonstrate that a given process handled a request. The live checks also inspect the executor, Git worker and probe process paths, or verify the observable cache and relay behavior.

The Windows service upgrade refuses a release whose launcher bytes differ from the installed ones, for Rust and Blood alike, and asks to uninstall the service, upgrade and install the service again. The order matters: a reinstallation before the upgrade only installs the old launcher again. Each Nightly signs the Blood launcher again, so its bytes always change. A service that was installed with the Blood launcher therefore needs a reinstallation at every update.

On a Windows computer without a network connection, Defender can hold the first start of any new executable for about 24 seconds, inside the system call that starts it. The delay was the same for freshly copied Rust and Blood files. The probe deadline of three seconds starts after that call. In the offline guest, the first check of a new package took 89 seconds and then selected Rust with the reason `timeout`. Every later check took 0.1 seconds and selected Blood. The desktop stops waiting after 4.5 seconds and uses Rust for that launch. A standalone host waits.

## Staging a drop-in candidate

The checked-in Rust build scripts still own the default resources. Use the paths above for a runtime swap. To assemble candidates before application signing, first build and run the differential suite separately on each target. Keep the eight local arm64 images directly in `bin/`. Copy the matching Linux and Windows images into `bin/linux-arm64/` and `bin/win32-x64/`. Copy fresh per-platform JSON receipts into `tmp/evidence/<platform>/` only after successful runs. Do not mix receipts from different source trees.

For macOS, use the same deployment target and x86-64 SDK, compiler target and Rust standard library as the reference programs. Run from `blood-helpers/` after the arm64 build above.

```sh
(
  cd ../native
  export CARGO_TARGET_DIR="$scratch/portable-x64" CARGO_BUILD_BUILD_DIR="$scratch/portable-x64"
  export MACOSX_DEPLOYMENT_TARGET=15.0 LIBGIT2_NO_PKG_CONFIG=1
  node ../scripts/heavy-run-gate.mjs -- cargo build --locked --release \
    --target x86_64-apple-darwin -p poracode-credstore -p poracode-usage-scanner \
    -p poracode-relay -p poracode-git-helper -p poracode-mcp-relay -p poracode-execd \
    -p poracode-hook -p poracode-chrome-native-host
)
node ../scripts/heavy-run-gate.mjs -- python3 scripts/macos_universal.py \
  "$scratch/portable-x64/x86_64-apple-darwin/release"
stage="$(bun scripts/stage.mjs)"
node ../scripts/heavy-run-gate.mjs -- python3 scripts/host_stack.py --stage "$stage"
```

The staging command prints a fresh directory under `bin/`. It also accepts `darwin`, `linux` or `windows` to stage one platform. It checks the source-bound results and the executable hashes, builds the manifests from the same layout as the Nightly packages (`build/blood-helpers.cjs`) and applies the same final check (`checkBlood`). A macOS candidate has universal binaries for seven helpers, with separate `darwin-arm64` and `darwin-x64` executors. The Intel executor must match both hello versions.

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

The reference used the native tree of this commit, based on `e4b31b8d58d` with the four fixes above. The macOS reference binaries used an external Cargo target. Each guest used a private copy of the native tree. The build group included every applicable helper, `poracode-hostd` and `poracode-hostdb-writer`.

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
- Blood emits console PE files by default. Windows packaging uses [Microsoft EDITBIN](https://learn.microsoft.com/en-us/cpp/build/reference/subsystem?view=msvc-170) to select the Windows subsystem of every program whose Rust image has it (usage scanner, Git helper, executor, hook, service launcher and PTY job owner) before signing, leaving the inherited-process-pipe entry point intact. Each image must match the Rust subsystem.
- On Ubuntu the default linker ignored Blood's packed-relative-relocations option. The isolated Clang wrapper used the `ld.lld` supplied in the temporary Rust toolchain. The executor needs GNU libc and system OpenSSL 3. The other nine helpers were built for musl with no dynamic loader. The TLS relay still uses the receiving host's trust anchors.
- The Windows fixture runner assigns the Rust test process to a private Windows job before resume. This prevents its own unrelated test `ping` children from holding a temporary directory after the test runner exits. No test retry or longer test deadline is used.

## Safety and rollback

Both executors consume the same custody schema and decline incompatible evidence. Stop the active owner cleanly before switching binaries. Keep the existing store and vault. For rollback, restore the previous matching helper binaries and manifests together. Never manually lower the SQLite user version or delete admission evidence. The differential suite opens a Rust-created store with Blood and a Blood-created store with Rust, covers a v4 migration, and checks that v5 cannot silently reopen v6.

During the initial Git investigation the reference checkpoint operation discovered the enclosing checkout from an empty fixture directory. It created the temporary `refs/x` reference at `4833a57f9030994d71b4d8c3897ddd421c551095`. I removed that exact reference conditionally on the matching object id, verified it was absent, and left the checkout's branch and index intact. The harness now places repository fixtures outside the checkout, refuses enclosing repositories and sets a Git discovery ceiling.
