# Blood native helper handover

**With Blood 0.0.25, all 1,186 mapped obligations of the twelve helpers below passed in 18,054 paired comparisons on commit `8df08af4e09`.** The 4,592 comparisons and 273 macOS obligations of `poracode-cli` [are newer](#wave-2b-poracode-cli). Later changes [must be compared again](#blood-0025-upgrade). The [ledger](parity/ledger.json) includes all 858 discovered Rust tests. The counts apply to the measured contracts and platforms. The comparison found [four Rust bugs](#rust-bugs-found-by-the-comparison-and-fixed), which are fixed. The additional hardening cases explain intentional differences.

The Windows images are x86-64 PE32+. The available SwiftVM image is Windows 11 Pro on ARM64, which ran these executables under x64 emulation. Native x86-64 Windows hardware and an x86-64 Windows kernel were unavailable on this Apple Silicon host. The WSL pipe tests ran under WSL 1 in an isolated copy. The macOS host and Ubuntu VM ran native arm64 executables. The Intel macOS slices were exercised under Rosetta.

## Wave 3B supervisor crates

[`crates/`](crates/ARCHITECTURE.md) contains Blood ports of `poracode-supervisor` and its nine shared crates. **No shipping program uses them yet.** The Rust host stays in place until Wave 4 embeds this owner. The crates have their own workspace, lock, [receipt](crates/evidence/darwin-arm64.json) and [measurements](crates/BENCHMARKS.md). The ledger and digests in the rest of this document cover only the helpers.

**What to know before embedding it.**

- One owner drives each child. Call `Running.poll`, consume `output`, then poll again, and call `close` on every exit. An owner that waits for a single child can park in `Running.wait_ready`.
- The child receives descriptors 0, 1 and 2 only. On macOS and Linux a bare program name is resolved in the `PATH` and working directory of the admitted request, never in those of the host.
- On Windows pass an absolute program path. `CreateProcessW` looks up a bare name in the host's directories and `PATH`, while Rust tries the admitted `PATH` first.
- Where the system offers no exit descriptor, for example when a sandbox refuses `pidfd_open`, the wait set checks the child's status at least every 16 ms. If `waitid` is denied too, closing the owner falls back to `waitpid`, so the child is still killed and reaped.
- A large buffer is released after 500 ms without progress. Partial lines and unsent output are kept.
- Structured stderr is decoded one 8 KiB read at a time, as in Rust. A character split between two reads becomes U+FFFD in both.

**How to check it.** Run `node scripts/heavy-run-gate.mjs -- python3 -B blood-helpers/scripts/verify_supervisor_crates.py --smoke` from the repository root for a quick pass. [BENCHMARKS.md](crates/BENCHMARKS.md#reproduction) has the full command. The receipt is bound to the sources, so any change under `crates/` needs a new one. Local evidence is macOS arm64. The packaging workflow runs the Linux and Windows contracts.

## Blood 0.0.28 upgrade

The workspace moved from Blood 0.0.25 to 0.0.28. Remaining compiler and linker workarounds are in [upstream/INDEX.md](upstream/INDEX.md).

**Retired upstream workarounds.**

- **`B-002` (`tape-needs-vm`):** fuzz drivers moved from `fuzz/<helper>.blood` into `<helper>/fuzz_tests.blood` and run directly under both `blood test --guard` and `blood test --fuzz` without staging a separate workspace copy.
- **`B-006` (`gui-subsystem`):** GUI helpers declare `ld_flags: ["-Wl,/SUBSYSTEM:WINDOWS"]` in their Windows `Link` blocks (Blood 0.0.28 wires `/ENTRY:mainCRTStartup` automatically). `windows_release.py` and `_blood-helpers.yml` dropped `editbin.exe` patching while keeping the strict PE subsystem and `dumpbin.exe` static-CRT checks.
- **`B-010` (`recursive-closure-callback`):** retired after verifying the repro passes on 0.0.28.

**Dependency and CI changes.**

- **Pure-Blood Brotli (`pkg/brotli`):** `hostd/remote_http_bridge` now uses Blood 0.0.28's pure-Blood `pkg/brotli` (`caps: []`, zero FFI) with bounded compressed input and decompressed output instead of vendored `libbrotli`. Static `libbrotli` builds were removed from `scripts/build-blood-helpers.py` and the `_blood-helpers.yml` cache key across all four targets.
- **Static OpenSSL 3.5.10 retained (why `crypto.awslc` / `tls.awslc` were not adopted):** all four targets keep static OpenSSL 3.5.10 (and OS CommonCrypto/BCrypt/Schannel/libcurl for helpers) with zero `Unaudited` or `std.crypto` usage in production code due to five verified blockers on Blood 0.0.28:
  1. `crypto/` (`oscrypto`) already uses OS CommonCrypto/BCrypt on macOS/Windows and `tls/` (`transport`) uses `libcurl`.
  2. API gaps: `hostd/core/aead.c` needs 16-byte IV AES-GCM, HKDF-SHA256, and P-256 ECDH/ECDSA (not exposed by `crypto.Crypto`); `hostd/transport/tls_server.c` needs TLS 1.2 + 1.3, SHA-256 certificate fingerprint pinning/probing, PEM fingerprinting, OS root stores (`CertOpenSystemStoreW ROOT`, `/etc/ssl/cert.pem`, `NODE_EXTRA_CA_CERTS`), and fd I/O (`tls.awslc` is TLS 1.3-only, sans-I/O, without pinning or OS root integration).
  3. Upstream marks both `crypto.awslc` and `tls.awslc` as early pre-alpha and unaudited bindings.
  4. Windows CRT mismatch: upstream `awslc-5.19.0-1-windows-x64` static libraries are built with `MultiThreadedDLL` (`/MD`), incompatible with Poracode's static `/MT` CRT contract verified by `windows_release.py`.
  5. `linux-*-musl` fail-closed: Blood manifests have no target-conditional `deps:`, and `crypto.awslc`/`tls.awslc` fail closed when building for `linux-*-musl` because no musl archive is published.
- **Linux `--cli` musl staging fix:** `linux_release.prepare` now validates and stages only the C libraries required by the requested helpers (so `poracode-cli` validates OpenSSL 3 `libcrypto.a` without requiring `libsqlite3-sys` headers or Cargo registry sources), and `scripts/build-blood-helpers.py --cli` builds a dedicated `musl-cli` OpenSSL-only prefix when the full `musl` cache is absent.

**Blood 0.0.25 against 0.0.28.** Measured on Apple M5 Pro (`macOS 27.2` arm64) comparing `blood 0.0.25` (`b79c50bc7cc`) against `blood 0.0.28` (`#43475fb3`), `--release` (`poracode-cli` at `--opt s`). Stripped size fell across all 12 programs (`-3.2%`, `-1.01 MB` total), workspace `blood check` dropped `-24%` cold (`2,545 -> 1,943 ms`) and `-33%` warm (`18.6 -> 12.4 ms`), and interleaved A/B runtime benchmarks (9 alternating samples) stayed level within `±3%`.

| Program                    |  0.0.25 stripped |  0.0.28 stripped |    Size Δ |
| -------------------------- | ---------------: | ---------------: | --------: |
| `credstore`                |        503,112 B |        502,504 B |     -0.1% |
| `usage-scanner`            |      1,033,280 B |        999,600 B |     -3.3% |
| `relay-server`             |        700,744 B |        650,552 B |     -7.2% |
| `git-helper`               |      2,105,392 B |      2,004,080 B |     -4.8% |
| `mcp-relay`                |      1,051,912 B |      1,001,912 B |     -4.8% |
| `execd`                    |      2,996,056 B |      2,944,488 B |     -1.7% |
| `hook`                     |        768,504 B |        751,400 B |     -2.2% |
| `chrome-native-host`       |        534,296 B |        500,632 B |     -6.3% |
| `poracode-cli` (`--opt s`) |      1,770,832 B |      1,753,904 B |     -1.0% |
| `hostdb-writer`            |      5,939,312 B |      5,639,696 B |     -5.0% |
| `computer-use-helper`      |      1,314,288 B |      1,229,616 B |     -6.4% |
| `poracode-hostd`           |     13,232,136 B |     12,964,360 B |     -2.0% |
| **Total (12 programs)**    | **31,949,864 B** | **30,942,744 B** | **-3.2%** |

| Interleaved A/B runtime (n=9)    |  0.0.25 |  0.0.28 | Change |
| -------------------------------- | ------: | ------: | -----: |
| `credstore` vault ops/s          |   121.9 |   121.7 |  level |
| `execd` PTY MiB/s                |   117.5 |   115.8 |  level |
| `poracode-cli` commands/s        |   155.6 |   151.8 |  level |
| `usage-scanner` MiB/s            | 1,316.5 | 1,295.6 |  level |
| `hook` forward ms                |    4.58 |    4.65 |  level |
| `chrome-native-host` exchange ms |    6.94 |    7.00 |  level |
| `mcp-relay` HTTP probe ms        |   11.41 |   11.34 |  level |

- **macOS `0.0.28` verification:** `build.py --verify --seeds 30 --fuzz 50` passed (`check`, `lint` 0 findings, `--guard` 355/355, `--seeds 30` 58/58, in-place `--fuzz 50` 30/30); `verify_hostd.py` passed (32 packages / 345 guarded tests); `verify_supervisor_crates.py --smoke` passed (12 native drivers linked); `computer-use-helper` evidence regenerated (385/385 mutations, 2,399 paired cases, `check_parity --recorded` + 21/21 `test_evidence.py`); `--verify-cli` (4,559 comparisons across 90 cases), `--verify-hostdb`, `--verify-hostd`, and `--verify-staged` all passed.
- **`poracode-hostd` (7 samples under host load):** idle RSS `15.02 -> 14.94 MiB`, `env` `6,274 -> 6,256 req/s`, `ws` `31,490 -> 30,437 msg/s`, 8 MiB bridge `572 -> 504 MiB/s`, startup `27.1 -> 30.8 ms`.

## Blood 0.0.25 upgrade

The workspace moved from Blood 0.0.23 to 0.0.25. Remaining compiler and linker workarounds are in [upstream/INDEX.md](upstream/INDEX.md).

**What was measured.** The results, digests and [receipts](parity/evidence/) of these helpers are from Blood 0.0.25. On the measured commit `check_parity.py --recorded` passed for every system.

| System                              | Guarded tests | Properties, 150 seeds | Fuzz tests, 250 cases | Paired comparisons | Obligations |
| ----------------------------------- | ------------: | --------------------: | --------------------: | -----------------: | ----------: |
| macOS 27.2 arm64                    |            71 |                    18 |                    14 |              2,182 |         814 |
| Ubuntu 24.04.5 arm64                |            93 |                    20 |                    20 |             13,133 |       1,045 |
| Windows 11 Pro ARM64, x64 emulation |            79 |                    20 |                    16 |              2,739 |         935 |

- `scripts/hardening.py` passed on every system. `scripts/macos_universal.py`, `scripts/host_stack.py --stage` and the packaging path of `scripts/build-blood-helpers.py` passed on macOS. The staged host test was not repeated on Linux and Windows.
- The Linux and Windows runs used disposable SwiftVM clones, which were deleted. The WSL scenarios ran under WSL 1.
- On Windows the `pty.detached` case first failed twice in the Rust program. Windows ends a killed child shortly after its owner exits: in 12 of 257 runs the child was still there, for up to 3.1 ms. Blood had none in 257 runs. The case now waits for up to one second on Windows.
- `hardening.py` first failed on Windows while it deleted its build folder, because Blood 0.0.25 marks cached objects read-only. All checks had passed by then.

**What must be repeated.** Except for `poracode-cli`, these receipts describe commit `8df08af4e09`. The storage writer and #1920 changed shared scripts and sources afterwards, so `check_parity.py --recorded` and `test_check_parity.py` report the receipts as stale. They are recorded again once, after the pull requests that change the same files are merged. CI builds all four targets with 0.0.25 and compares their handshakes, linkage and image formats. `poracode-cli` and `hostdb-writer` also run their paired comparisons there, and `poracode-cli` its guarded tests. The other helpers do not.

**What changed in the sources.**

- `EPERM` is now `IoKind.NotPermitted`. It was `Denied`, and a `_` arm hid the change. `poracode-git-helper` lost the `EACCES` code of a refused program and reported "Invalid argument" for a folder that the macOS privacy settings protect. `poracode-wslexec` had the same gap. Both now return the texts of Rust. The `exec-refused` case covers four requests.
- On macOS, `poracode-git-helper` reported `EACCES` for a missing program when `PATH` contained a folder that it cannot search. Rust reports `ENOENT`. The `exec-closed-path` case covers it. Blood 0.0.23 had the same difference.
- The error texts of `poracode-wslexec` and `poracode-wslfs` were empty when the programs were built against glibc, because `strerror_r` differs there. The released programs use musl and were not affected.
- Windows builds select the static runtime through a compiler driver, because Blood 0.0.25 removes `CCC_OVERRIDE_OPTIONS`. See [the note](upstream/blood/004-static-msvc-crt.md).
- The ownership check refused a correct indexed store in `common/serde.blood`. See [the note](upstream/blood/001-view-escapes-indexed-store.md).

**Blood 0.0.23 against 0.0.25.** The programs of the previous commit and of this one ran in alternating order on an 18-core Apple M5 Pro while other work was running.

| Measurement                                     |        0.0.23 |        0.0.25 | Change |
| ----------------------------------------------- | ------------: | ------------: | -----: |
| Stripped size, eight programs                   |   9,808,441 B |   9,693,072 B |  -1.2% |
| Clean release builds, sum of medians, 3 samples |       12.95 s |       12.90 s |  level |
| Warm `blood check`, sum of medians, 3 samples   |      234.6 ms |      232.8 ms |  level |
| JSONL scan, 5 samples                           | 1,306.7 MiB/s | 1,434.5 MiB/s |  +9.8% |
| Vault operations, 5 samples                     |       127.9/s |       132.2/s |  level |
| Hook event, 5 samples                           |       4.10 ms |       4.12 ms |  level |
| HTTP MCP probe, 112 samples                     |      14.70 ms |      14.52 ms |  level |
| WebSocket frames, 121 samples                   |      15,919/s |      16,042/s |  level |
| PTY stream, 70 samples                          |   123.9 MiB/s |   124.3 MiB/s |  level |
| Git operations, 34 samples                      |       136.5/s |       136.6/s |  level |
| Chrome exchange, 30 samples                     |       7.52 ms |       7.33 ms |  level |

The size of a single program changed between 0% and -3.2%. "Level" means that the ranges of the samples overlap. The comparison with Rust [below](#macos-arm64-release-benchmarks) was not repeated and still describes Blood 0.0.23.

## Wave 2B: `poracode-cli`

[`poracode-cli/`](poracode-cli/) is the only `poracode` CLI. It replaces the [Rust CLI](../native/poracode-cli/) and the server CLI in Node on every channel: as `bin/poracode` in the standalone archives and the container, and as the command of the desktop app. It never starts Node. The Rust source stays as the reference that CI compares with, and no package contains it. The commands in Node are gone from `src/server`. What is left of `lib/server.cjs` starts the host for the SSH runtime and for services and upgraders of earlier releases, answers `pair --json` and `status --json`, adds the migrations to `doctor --json` and hands every other command to this program.

| Part                                                       | Modules                                                                                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Command line and text                                      | `args`, `usage`, `help`, `help_own`, `help_text`, `which_profile`, `json`, `paths`, `urls`, `idna`, `idna_data`, `versions`    |
| Reading a profile                                          | `status`, `owner_details`, `logs`, `backup`, `doctor`, `checks`, `settings`, `server_config`                                   |
| Starting other programs                                    | `resolve`, `desktop`, `backend`, `serve_options`, `delegate`, `children`                                                       |
| `up`                                                       | `up`, `reachability`, `certificate`                                                                                            |
| Upgrades and updates                                       | `prefix_lock`, `journal`, `release`, `archive`, `candidate`, `recovery`, `upgrade`, `owner`, `update`, `uninstall`             |
| Services                                                   | `service`, `service_commands`, `service_files`, `launchd_job`, `launchd`, `launchd_agent`, `systemd`, `scheduler`, `windows_*` |
| System boundary, returns the error numbers that Rust shows | `system`, `system.h`, `files_*.c`, `children_*.c`, `native_*.c`, `leftovers.c`, `session.c`, `wait_macos.c`                    |

**How it was compared.** [verify_poracode_cli.py](scripts/verify_poracode_cli.py) runs every command of both programs at the same paths and compares output, exit code, files, permissions and the arguments of each started program. A small fixture host answers for `poracode-hostd`. The systemd and launchd modules of both programs also run against a scripted service manager. Behavior that no command shows, such as a failure between two writes, is covered by pairs: the unmodified Rust unit test and the Blood test of the same scenario must both pass.

| System      | Contract suite, both arms | Comparisons | Where                                                                              |
| ----------- | ------------------------: | ----------: | ---------------------------------------------------------------------------------- |
| macOS arm64 |                        33 |       4,592 | Archived [receipt](parity/evidence/darwin/poracode-cli.json), with a release build |
| macOS arm64 |                        36 |       2,709 | CI                                                                                 |
| Linux x64   |                        36 |       2,705 | CI, against the musl build that ships                                              |
| Linux arm64 |                        36 |       2,705 | CI, against the musl build that ships                                              |
| Windows x64 |                        21 |       1,978 | CI. The other 15 tests of the suite are for POSIX                                  |

`python scripts/build-blood-helpers.py --verify-cli` builds the Rust reference and runs the suite and the comparison. The Blood workflow does this on all four targets for every pull request that changes these files.

### Commands for the running host

The Rust CLI never had these commands and handed them to the server CLI in Node. The Blood CLI has them itself: `sessions`, `projects`, `providers`, `auth`, `clients`, `pairings`, `plugins`, `mcp`, `run`, `-p`, `completion`, `configure`, `init-tls`, `tui`, `setup` and `service install|start|stop|restart`.

| Part                                       | Modules                                                                                                                                                                                                                                       |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Signed connection to the host              | `owner_link`, `exchange.c`                                                                                                                                                                                                                    |
| Options, forms of a reply, text, questions | `node_args`, `shapes`, `script_text`, `prompts`, `terminal.c`, `help`, `help_text`                                                                                                                                                            |
| Administration                             | `admin`, `admin_args`, `admin_output`, `definitions`, `profile_setup`, `provider_login`, `custom_agents`, `integration_accounts`, `plugin_catalog`, `projects`, `session_export`, `qr`, `configure`, `certificate`, `signing.c`, `completion` |
| Terminal UI, first start                   | `tui`, `tui_files`, `pairing_link`, `setup`                                                                                                                                                                                                   |
| Tasks                                      | `run`, `run_args`, `run_choices`, `run_questions`, `provider_runtimes`, `own_host`                                                                                                                                                            |

**How it was compared.** [verify_admin_cli.py](scripts/verify_admin_cli.py) runs a scripted host that checks every signature. It compares output, exit code, written files and the exact requests with the server CLI: 1,900 comparisons on macOS, with random command lines, questions at a terminal, interrupted logins and damaged replies. The answers of Node are recorded in [admin_cli.json](scripts/fixtures/admin_cli.json), so CI needs no Node bundle and the reference outlives the Node CLI. `--node <lib/server.cjs> --record` can record them again from a release that still had the commands. On Windows, cases with a terminal or with POSIX paths are left out.

[cli-host-qualification.mjs](../scripts/cli-host-qualification.mjs) runs 78 administration and task commands against the real host of the same archive, with a scripted agent, on every system of the server qualification.

Both CLIs also administered one real host. Tasks ran there against a small ACP agent: a new task, a resumed one, a stopped one, a permission question, a private host and one that `-p` started in the background. No test used a real provider account or a real OAuth login.

The real terminal UI of a published Nightly was downloaded by the CLI, checked, opened on that host and opened again with its saved session. `setup` started the host, asked for a login and ended it with Ctrl+C.

**Known differences from the server CLI.**

- `service install` also starts the service. The other actions work without `--prefix`, on the installation that the program belongs to.
- A service that the server CLI registered is not taken over. `doctor` says how to remove it.
- After a plain `poracode serve`, without `PORACODE_BASE_DIR`, the server CLI finds no host: the host calls its profile `default`. The Blood CLI goes by the data folder.
- Where the server CLI prints the raw report of its validator, the Blood CLI prints a sentence.
- `--env-file` with a missing file ends the server CLI with code 9, because the Node runtime takes the option for itself.
- `configure --effective` describes the start of this program and of its Rust host, which also read `remoteAccess` in the settings of the profile. The server CLI leaves those out. The output has format 2 and names the source `settings`. A comparison checks every value against the arguments that `serve` then gives to its host.
- A certificate of `init-tls` has no parameters after its signature algorithm, as RFC 5758 wants. Node adds an empty one. On Windows the key is restricted to its owner before it is written.
- There is no `activate` and no `migrate-install`. `activate` finished an offline import that no command prepares any more.
- `backup --to` needs a stopped server. The server CLI also copied from a running one.
- A key press edits a question only at its end. There are no arrow keys.

**On real machines.** [service-qualification.mjs](../scripts/service-qualification.mjs) runs the whole life of the background service with the launchd, systemd and Task Scheduler of CI. On Windows a new ordinary user does this, since administrators are refused. [server-n1-qualification.mjs](../scripts/server-n1-qualification.mjs) fills the newest published release with a project, a terminal, a goal and a receipt, upgrades it to the candidate and looks for all of it. `update` also replaced a running installation with a Nightly from GitHub.

**What was not tested.**

- On Windows, the comparison leaves out the cases that need a shell script as a helper: signals and exit codes of a child, the choice of the backend, the terminal UI and `up` with questions. `check_parity.py` lists the flags and commands without a comparison.
- No Mac with macOS 13 or 14 started the program, and GitHub no longer has any. The oldest one of CI is macOS 15. The program is stamped 13.0 and needs no function that is newer.
- No test used a real provider account.

**Domain names.** A relay host follows the rules of the `idna` crate, with tables that [idna_tables.py](scripts/idna_tables.py) takes from the Unicode crates in `native/Cargo.lock`. The comparison covers every character in six positions and more than 20,000 other names, and fails when a new crate version needs new tables. The tables add 82 KB.

**Known differences from the Rust CLI.**

- Without a choice, a Nightly uses `~/.poracode-nightly`, or the profile that its own service serves. The Rust CLI used the profile of Stable for `serve` and `up`, and the one of Nightly for `run`.
- `stop` waits until the host has ended. The Rust CLI says "stopped" about a second earlier, so a start right after it could fail.
- `serve` tells the host the version of the release. With the Rust CLI, clients saw the version of the host program, 0.2.0.
- `doctor` draws conclusions and ends with 1 for an error. `logs` and `doctor` hide what looks like a secret.
- `backup --to` copies the whole profile through the host, with the key of the credentials and the attachments. The copy of the Rust CLI, which `--out` still makes, has neither.
- Both programs end with code 101 for an argument that is not valid UTF-8. Blood names the reason in one line. A command that uses such a `HOME` or another path variable is refused as well, while Rust goes on with it.
- When nobody reads the messages any more, both programs end with code 101 and remove their work folder and their lock. Blood prints no panic message.
- On Windows a child gets only its three standard streams, never another inheritable handle.
- While it waits for a host, Blood also looks four times a second, for file systems without notifications.

**Benchmarks.** Medians of seven alternating samples on the machine [below](#macos-arm64-release-benchmarks), with Blood 0.0.25. The workload is a status, the last 500 lines of a log with 100,000 lines and a backup of 8 MiB with digests.

| Measurement                      |      Rust |     Blood | Change |
| -------------------------------- | --------: | --------: | -----: |
| Stripped size, bytes             | 1,892,264 | 1,399,064 |   -26% |
| Start with `--hello`, ms         |      5.67 |      3.38 |   -40% |
| Peak memory of `--hello`, MiB    |      6.19 |      2.53 |   -59% |
| Commands per second              |     122.6 |     162.3 |   +32% |
| CPU time of the workload, ms     |     188.9 |     135.2 |   -28% |
| Peak memory of the workload, MiB |      6.44 |      3.02 |   -53% |
| Clean release build, s           |      8.77 |      2.08 |   -76% |
| Repeated check, ms               |     148.1 |      48.0 |   -68% |

The raw samples are in [benchmarks.json](parity/benchmarks.json). They were taken before the [commands for the running host](#commands-for-the-running-host), which the Rust CLI does not have. The program is now built with `--opt s`. With all commands it has 1,770,832 bytes stripped, 6% less than Rust. `--opt z` saves another 176 KB, but printed long logs 40% slower. Four changes followed, each measured before and after on the same machine:

| Medians                                         |            Before |             After | Reason                                                                          |
| ----------------------------------------------- | ----------------: | ----------------: | ------------------------------------------------------------------------------- |
| `--version` on macOS (an empty C program: 4 ms) |            8.2 ms |            5.0 ms | Security and CoreFoundation are loaded by `init-tls` only                       |
| `logs --lines 20000`                            |            191 ms |             12 ms | Lines without a secret take one pass and no copies; many lines share a write    |
| `doctor` with nine helpers on macOS / Windows   |       46 / 145 ms |        19 / 35 ms | The helpers are asked at the same time                                          |
| `service restart` / `start` / `stop` on Windows | 4.6 / 3.3 / 1.6 s | 2.5 / 1.6 / 1.0 s | One PowerShell process answers all requests of a command, see `scheduler.blood` |

Commands that ask a running host take 5.5 ms. What is left of a Windows service command is mostly the start of PowerShell. The task script is still the one of Rust, word for word, because it holds the checks of ownership. The server CLI in Node took 150 ms and 94 MiB for `--version`. The universal macOS program is `dcbb00d86f1e9f3b4a9d5697bbf9f027e7d9b28f5d85eacfaeb8c487971b286d`.

## Verified ledger and paired comparisons

| Helper             | Protocol        | Helper version | Rust tests | Mapped | macOS |  Linux | Windows |
| ------------------ | --------------- | -------------- | ---------: | -----: | ----: | -----: | ------: |
| credstore          | 1               | 0.1.0          |         13 |     29 |   108 |    109 |     107 |
| usage-scanner      | 2, cache 3      | 0.1.0          |         36 |     66 |   679 |    679 |     677 |
| relay-server       | 3               | 0.1.0          |         67 |    115 |    36 |     36 |      36 |
| git-helper         | 6               | 0.8.7          |         95 |    154 |   206 |    205 |     204 |
| mcp-relay          | 2025-11-25      | 0.4.0          |        117 |    186 |   269 |    269 |     273 |
| execd              | 5, inventory 6  | 0.5.0          |        177 |    286 |   136 |    136 |     185 |
| hook               | 1               | 0.1.0          |         26 |     48 |   673 |    673 |     673 |
| chrome-native-host | 1               | 0.1.0          |         18 |     34 |    75 |     75 |      75 |
| wslfs              | 2               | 0.1.0          |         27 |     55 |     - |  2,905 |       - |
| wslexec            | 1, continuity 2 | 0.1.0          |        110 |    177 |     - |  8,046 |       - |
| service-launcher   | 2               | 1.0.0          |          0 |     12 |     - |      - |     225 |
| pty-job-owner      |                 | 1.0.0          |          0 |     24 |     - |      - |     284 |
| poracode-cli       | 1               | 0.1.0          |        172 |    289 | 4,592 |      - |       - |
| **Total**          |                 |                |        858 |  1,475 | 6,774 | 13,133 |   2,739 |

The Linux and Windows comparisons of `poracode-cli` run [in CI](#wave-2b-poracode-cli) and leave no receipt. The mapped column counts individual obligations, including each discovered Rust test. The platform columns count paired workloads. A workload can exercise several envelopes or error codes. The ledger requires the original binary tests by name and reports library-only cases through matching external scenarios. The credential operations are `seal`, `unseal`, `delete`, `status` and the restricted macOS `write_generic_password`.

`poracode-computer-use` is not part of these totals. It has its own [ledger](computer-use-helper/evidence/ledger.json), receipts and benchmarks, described in [its evidence summary](computer-use-helper/evidence/README.md). That ledger maps all 268 Rust tests, 7 flags and 20 actions of protocol 4 to 385 mutation checks. CI qualifies the macOS universal, Linux x64, Linux arm64 and Windows x64 images on every relevant change.

### Release SHA-256 digests

The hashes below identify the qualified release executables before application signing. The [run receipts](parity/evidence/) also identify the reference binaries, Rust host and source inputs. The macOS Intel slices were extracted from the universal files and compared with x86-64 Rust handshakes under Rosetta.

| Target          | Helper             | Blood SHA-256                                                      |
| --------------- | ------------------ | ------------------------------------------------------------------ |
| macOS arm64     | credstore          | `5444f0a9bae7c46be518d625fa36f41a64c111149db2f4c14b0ee05f5f3ff3f2` |
| Linux arm64     | credstore          | `b74ce18ae0a6f5a56738cb60ab6d9adff655d548ad3a1e185699574650d1c5a9` |
| Windows x64     | credstore          | `134e083cc6ab090bd4268b725314e9de3c888ca86f22d7ca02ae505577e6d523` |
| macOS x64       | credstore          | `a14827aadba1703fdd538b9beadd1966c48e36723736e3e0005d531b30d6d72b` |
| macOS universal | credstore          | `7094da6dabddba3787a717bb307c9194a8e1f889545938276b54aa27a5da030d` |
| macOS arm64     | usage-scanner      | `44784498144e99ac884d979dc481e8b117e5e2302204e2a15db3b15ac987cebe` |
| Linux arm64     | usage-scanner      | `767869610f1ccda705027eb822c7ca625a5cac1eaf1185fda0b6913137849de4` |
| Windows x64     | usage-scanner      | `09fd6c22be94de035d52cbafb54c945466c28774667b613917b4c37b9450bae9` |
| macOS x64       | usage-scanner      | `92bbdf7d891cc9a5d667e1fe9baa0cf30117478abeb22d8f12d33fd3846a766a` |
| macOS universal | usage-scanner      | `19dca391fa42d28c8b5b4863d16ef94d443aa64206862cf5d98fa334afdee44f` |
| macOS arm64     | relay-server       | `b2c84d59bf462b76aa323d1d0efcb47a31e7726ef509748de32b5cfbaaa9ade9` |
| Linux arm64     | relay-server       | `bd9ed4ce38030da005f3bc4006909fe5a14ff7c939274d5691da790bb6999513` |
| Windows x64     | relay-server       | `d38a741c3a8469121e1a8d11d3a9cd2be7fd183373313fafb2167181b6fb7356` |
| macOS x64       | relay-server       | `f66fa9957983ff210d00cad24b6b6a6638a8c9c85a311b15b57ae832eb546bed` |
| macOS universal | relay-server       | `ae5b9866fe87f4bd72fcc1f986b0b94f9f3a734d7b0308b858f4ec79588048f9` |
| macOS arm64     | git-helper         | `f2356884f64c9fe2990735a8c36c446f1ae74bd5b87daf3f2961ff96de12e11b` |
| Linux arm64     | git-helper         | `bfef4f0dadef500a127e02850099aabf796e968cfd483d38f5d510f69b65901d` |
| Windows x64     | git-helper         | `e8744b850972f2b289fc7341e5e89ba2358fcdf1ae0061ee9d3d1e2e2faa35b6` |
| macOS x64       | git-helper         | `d602cb7edb933f09c4ae6de888a8136b06ccea75b85dbcd72314cc4918aba8d6` |
| macOS universal | git-helper         | `3d31262db6ab5c9f146563143adfbd3b42a46de304514974e3bc35192fe56a5b` |
| macOS arm64     | mcp-relay          | `d15e45b2bbfd2924687cb3512294e0be587c016687a636fa3fe7f8229550a941` |
| Linux arm64     | mcp-relay          | `87812567d8a69a67c785d7ff1c496fc13ebf0bc495acfe1e71375887bf968dd3` |
| Windows x64     | mcp-relay          | `ed3be72017e4092d6ec44f7044bb3d1e1060ec65bec16b5603c836be426aabbe` |
| macOS x64       | mcp-relay          | `8126e2d081c7b2c3984eddca254621a75d622bc3ca220ac8671b5ca688589f5e` |
| macOS universal | mcp-relay          | `2d2184736559cff461fd2651519b9df6bc8cfee95305c8abbb2b598153260755` |
| macOS arm64     | execd              | `0ffeb9617215fd4aa6eabb83050b71e1a3b86919ed6c92de2d1e086cd3131cee` |
| Linux arm64     | execd              | `7c5020b50bc4c084d1d15aa6570c361239e2674c72a068d813a7054a5b3b143c` |
| Windows x64     | execd              | `d513e51850568ba00d82c9e1196fa839139b2b03bcd44e0f9c590cdac934fc2d` |
| macOS x64       | execd              | `efb8d5a53a15ed8ed1df3476bb23404ce010ff24905846ad62a86de6ace1bc06` |
| macOS universal | execd              | `025db9a281d6d5aa1eed2657bf9cb613b7e8249fa1b9bc77f1cfe6e68f4104ec` |
| macOS arm64     | hook               | `3366f81da1a1532bd1c2c8958563f4cdbd6dc1210ff34e621a243e7978d64322` |
| Linux arm64     | hook               | `dc5abdab22ad6b1ba61b1375d167a4b5d70e41d63c47c0fef60fdbf1860de1ef` |
| Windows x64     | hook               | `6c6d562ddf9726eba0b4b68007de6635dcf0c34c759fb7a3c42974bf9e150fa0` |
| macOS x64       | hook               | `26c9a152434f33fb6e0bebfb325985745bfca0f1409f3c2e90eca04330784dba` |
| macOS universal | hook               | `a6a49dc19750a9413337e675a2097c7f4f99e37c7dcf70cc0fda17fdd80df7a3` |
| macOS arm64     | chrome-native-host | `5901a9b353a28331c774f73da22877f7dcb43e4ba30ba2c29ce35be7f79f79dd` |
| Linux arm64     | chrome-native-host | `8956b3003e4d05f3d43b43cb502bce5ccf5355cc2021f1f495ec314b84a4604a` |
| Windows x64     | chrome-native-host | `d91fd97d3f9f9785dccf33b0d89d1181334418181dfca49753e47b563ad01f84` |
| macOS x64       | chrome-native-host | `362d4703efd90ba0bad0828cab89c6e826496fb60371ec15d7c8d1b92fa60ccf` |
| macOS universal | chrome-native-host | `199b63c77711edf3e468e7071ef7609caeaca5693056d3661f1268f5c2522539` |
| macOS arm64     | poracode-cli       | `7b12c1b4ccf58bdca68dccc868297b2bf7a1e668a78dadb8638286a7380e1080` |
| Linux arm64     | wslfs              | `1c20a1c7a9df44d6313ff977ed63292572c3f53f129ab33a98dec45b4b19a5d8` |
| Linux arm64     | wslexec            | `d45d669dcd889c80f8480ce67321098d1e75d11d415c77878a584aec3ae6605f` |
| Windows x64     | service-launcher   | `cc8b4857363f453f4c1aea56f4c6956137949d8f804b984cab3397402af4181d` |
| Windows x64     | pty-job-owner      | `71fad56975e8051dd755fcf97da68159200276b338be86c07ff72357c556fac9` |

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
- `poracode-computer-use` accepts at most 2,048 pending requests and 64 MiB of request data, and answers the rest with an error that carries the request ID. A screenshot over 4 MiB is written in blocks on its single reply line. A streamed reply that would exceed the 64 MiB line limit of the host returns `capture_failed` before any byte is written. Rust accepts an unlimited queue and sends the oversized line, after which the host ends the helper.

Run `python3 scripts/hardening.py` for the extra candidate-only checks. They do not generate paired success counts. The high descriptor and retained TLS ticket checks are separate assertions in the executor and MCP drivers. The Linux verification process inherited a soft descriptor limit of 131,072 for this run so that it could exercise the same high descriptor. No persistent limit or shell configuration was changed.

## Qualification results

These results cover the helper sources and test drivers in this commit. The receipts bind the source fingerprints to the executable hashes above. Staging records the checkout’s `gitSha` in each standard helper manifest and the executor’s source digest in its manifest. Application defaults and the shared wire contracts remain unchanged. The Rust helpers changed only for the four fixes above. The host, the desktop and the packaging scripts only learned to find and verify the six new programs.

| Platform                   | Executables                                           | Credential store                                                         | Crypto and HTTPS                            | Staged host workflow                                                                  |
| -------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------- | ------------------------------------------------------------------------------------- |
| macOS 27.2 arm64           | arm64 and universal                                   | Private macOS Keychain                                                   | CommonCrypto and system libcurl             | Passed with the packaged helpers and separately with the Intel executor under Rosetta |
| Ubuntu 24.04.5 arm64       | Nine static musl executables and a GNU/Linux executor | Private D-Bus and GNOME Keyring plus deterministic `secret-tool` fixture | OpenSSL 3 and static OpenSSL-backed libcurl | Passed with the build library path removed                                            |
| Windows 11 Pro ARM64 guest | Static MSVC x64 PE32+ under emulation                 | DPAPI                                                                    | BCrypt and static Schannel libcurl          | Passed with `execd-v1.exe`. Real WSL 1 stdin and retirement tests passed              |

- The first qualification ran Blood 0.0.23 on each system. Its results were [replaced by Blood 0.0.25](#blood-0025-upgrade). Each workspace passed `blood check` and `blood lint` with zero findings. The guarded tests numbered 70 on macOS, 91 on Linux and 78 on Windows, with 18, 20 and 20 seeded properties at 150 seeds each. The fuzz drivers of every applicable helper ran 250 cases per test. All release binaries built on every system.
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

Run from `blood-helpers/` with Python 3.11 or newer, Blood 0.0.25, a C compiler and the repository's Rust toolchain. The build uses no remote Blood packages. The lockfile has no external entries. Keep the compiler database and caches out of the checkout. The following commands create a separate reference target and never replace the normal Rust build.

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
    -p poracode-hook -p poracode-chrome-native-host -p poracode-cli \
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

Poracode ships ten static musl helpers. The executor uses the GNU/Linux target. The Rust references of `wslfs` and `wslexec` are built for the musl target as well, the way they are released: `cargo build --locked --release --target "$triple" -p poracode-wslfs -p poracode-wslexec`, copied next to the other references. Run the initial Cargo build above first for the GNU executables and SQLite. Use `--linux-musl-prefix` for the portable releases. The staging gate inspects the ELF headers, checks the architecture against the live handshake, and rejects an interpreter or dynamic segment in any portable helper.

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
  cargo build --locked --release --target "$triple" -p poracode-git-helper -p poracode-execd
  deps="$CARGO_TARGET_DIR/$triple/release/build"
  cp -R "$deps"/libgit2-sys/*/out/include/git2* "$M/include/"
  cp "$deps"/libgit2-sys/*/out/build/libgit2.a "$deps"/libz-sys/*/out/lib/libz.a "$M/lib/"
  cp "$deps"/libz-sys/*/out/include/z*.h "$M/include/"
  cp "$deps"/libsqlite3-sys/*/out/libsqlite3.a "$M/lib/"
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

Blood 0.0.25 normally passes DLL runtime arguments to Clang. The build driver selects the [static runtime](https://learn.microsoft.com/en-us/cpp/build/reference/md-mt-ld-use-run-time-library?view=msvc-170) through a [small compiler driver](scripts/windows_clang.c), which sets `CCC_OVERRIDE_OPTIONS` for exactly those flags. Blood 0.0.25 removes that variable when it is set outside the driver. The affected C adapters undefine `_DLL` before including the CRT headers. That aligns their import declarations with the static libraries and resolves linker warning LNK4217. The build uses a separate object cache, verifies x64 PE headers and inspects every final import table with `dumpbin /DEPENDENTS`. Build libgit2, zlib, SQLite and cURL with the same static runtime. An archive compiled for the DLL runtime can retain unresolved `dllimport` references.

A separate Ubuntu test distribution was imported as WSL 1 according to [Microsoft's WSL commands](https://learn.microsoft.com/en-us/windows/wsl/basic-commands) in a disposable copy of the QA VM. The WSL installer passed its Microsoft Authenticode signature and release SHA-256 checks. The Ubuntu base archive passed the signed Ubuntu checksum checks. The original QA guest's optional features were left unchanged.

## Storage writer (`hostdb-writer`)

`blood-helpers/hostdb-writer` is a second implementation of `native/hostdb-writer`: the 83 schema migrations, 225 storage operations over `--batch` and `--serve`, compaction, session export, thread transfer and the browser import. **Rust stays the default.** The host links the Rust writer as a library, and the desktop starts `resources/hostdb-writer` for a browser import. The Blood program ships under `resources/blood-helpers/hostdb-writer`, and nothing starts it.

**Both writers use the same data.** Each opens a database of any schema version that the other left behind, writes the same bytes, and refuses a newer version without touching the file. Only a transfer package differs: its gzip stream comes from another zlib, so packages are compared by their content and imported by both writers.

### Calling it from Blood

The program in `cli/` only reads arguments. A Blood host can call the modules in its own process:

| Entry                                                                  | Use                                                             |
| ---------------------------------------------------------------------- | --------------------------------------------------------------- |
| `hostdb.migrations.open_and_migrate(path)`                             | Open a database for the host and bring it to the current schema |
| `hostdb.migrations.validate_profile(conn)`                             | Refuse a schema that differs from the expected one              |
| `hostdb.ops.execute(conn, op, params)`                                 | Every operation, with the parameters and results of the wire    |
| `hostdb.writes.RuntimeEpoch`, `subscribe_activity`, `activity_changes` | State that `--serve` keeps between requests                     |
| `hostdb.custody.ManagedSession`                                        | The execution custody journal for the host                      |
| `hostdb.exports.export_session`, `hostdb.imports`                      | The file formats                                                |

`hostdb.Engine` bundles the services that these need. A connection belongs to one thread. Some entries wait for that host and have only tests today, so [blood-lint.json](blood-lint.json) allows `unwired_export`.

### Verification

`python3 scripts/verify_hostdb_writer.py [part ...]` starts both programs with the same input and compares replies, exit codes, stored rows and files. On macOS arm64 it made **153,201 comparisons in 1,633 cases** without a difference. CI runs it on all four targets (`scripts/build-blood-helpers.py --verify-hostdb`).

Windows runs less, because programs start slowly there. It upgrades from fewer versions and runs the custody cases in one server mode. It skips what the system lacks: arguments that are not text, a file size limit, links, pipes as files, folders without write permission, and closed standard streams.

- **Migrations:** databases of every version, empty and with four sets of data, in both directions. Also damaged version markers, a full disk, a busy database, and several writers that create one file at the same time.
- **Operations:** every case runs in both server modes. A full run fails unless 223 of the 225 operations are accepted at least once. `migrate` and `stage_thread_transfer` have checks of their own.
- **Library:** the guarded tests cover what no request can show, such as an interrupted migration.
- **Tables:** `nfkc_tables.py`, `hostdb_word_tables.py` and `hostdb_pricing.py` generate the Unicode, pattern and price data from the locked Rust crates and sources. `hostdb_letter_tables.py` checks that both toolchains agree on letters and numbers.

The comparison found 17 defects in the Rust writer, which are fixed there in #1920. Both writers have the correct behavior, and the comparison needs a Rust writer with these fixes.

### Speed and memory

Medians of nine interleaved runs of `scripts/hostdb_benchmark.py` on an Apple M5 Pro while other work was running. The Rust writer already has the same faster queries as this one. The program has 5,952,115 bytes, and the Rust one 9,061,072.

| Work                            | Rust ms | Blood ms | Blood / Rust | Rust MiB | Blood MiB |
| ------------------------------- | ------: | -------: | -----------: | -------: | --------: |
| handshake                       |    10.2 |      7.2 |         0.71 |        3 |         3 |
| new database, 83 migrations     |    35.3 |     33.9 |         0.96 |        8 |         7 |
| open a current database         |    10.6 |     10.3 |         0.97 |        6 |         6 |
| index 4,000 messages for search |   234.2 |    180.3 |         0.77 |       10 |        10 |
| 4,000 runtime events            |   144.9 |    115.0 |         0.79 |        9 |         8 |
| 3,000 settings                  |    87.5 |     90.7 |         1.04 |        7 |         7 |
| thread list, 2,000 threads      |    46.9 |     30.5 |         0.65 |       23 |        11 |
| transcript, 6,000 items         |    80.7 |     55.6 |         0.69 |       44 |        33 |
| transcript pages                |    39.1 |     24.7 |         0.63 |       10 |         9 |
| conversation search             |    54.2 |     53.9 |         1.00 |       10 |        10 |
| export a session                |    70.3 |     34.4 |         0.49 |        8 |         8 |

Search reads the index in the order of the results and ends at its limit. In a history of 60,000 messages a common word takes 1 ms, and before it took 200 ms, because SQLite sorted every match. Keep these rules for a repeated query:

- Write a limit and a flag into the SQL text. SQLite plans with their values, so it compiles a cached statement again whenever one of them is bound.
- Order search results by the row of `conversation_search_fts`, not by the id of the document.
- Ask once for all threads or items which ones have extra rows, and then read only these.

A JSON object compares up to 16 names one by one and has an ordered index above that. Its names come from tools and imported files. `Map` hashes without a seed, so 40,000 chosen names that collide took seconds.

### Known limits

- **A new migration needs both writers.** A schema change in `native/hostdb-writer` fails the Blood job until `blood-helpers/hostdb-writer/migrations` has it too.
- **A new or renamed Rust test needs a ledger row.** The comparison fails until `parity/ledger.json` names the cases that cover it, and a full run fails when one of these cases did not run. A changed operation is only noticed when a case sends a request that shows the difference, so add that case too.
- **New prices need a regeneration.** After a change of `usage_pricing.json`, run `python3 blood-helpers/scripts/hostdb_pricing.py`. The comparison fails until then. The other generators are checked the same way.
- An upgrade is refused with `malformed JSON` when the stored settings of a thread are damaged. Both writers do this. A trigger of the stored schema causes it, so the fix needs a new schema version.
- Other maps use `Map` with names from the database, such as thread and item ids. Chosen ids that collide can still make a request slow, but not wrong.
- An import holds the transcript in memory once, in both writers, because SQLite does.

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
| `poracode-cli`                | Not part of a set. Every package has it and starts it as `poracode`                                                                                      | `../cli/<target>/poracode-cli`                              |
| `poracode-wslexec`            | The active backend, for the file watch and the Git commands of a Windows host in a WSL distribution                                                      | `wsl-helpers/wslexec/<target>/poracode-wslexec`             |
| `poracode-wslfs`              | No caller in the Rust host yet                                                                                                                           | `wsl-helpers/wslfs/<target>/poracode-wslfs`                 |
| `poracode-service-launcher`   | A new installation of the Windows service. An installed service keeps the launcher recorded in its registration                                          | `service-launcher/<target>/service-launcher-v1.exe`         |
| `poracode-pty-job-owner`      | The desktop, before each assignment. A failure before the assignment returns to Rust                                                                     | `pty-job-owner/<target>/poracode-pty-job-owner.exe`         |

A set is used only as a whole. `poracode-cli` is separate: it comes with every package, also without a set. macOS needs 8 programs in 9 files, Linux 10, and Windows 10. A Windows package also carries the Linux images of `hook`, `wslfs` and `wslexec` for both WSL architectures. They are verified by digest, because Windows cannot run them. If any file is missing, damaged or silent, the host starts every Rust helper instead.

`poracode-computer-use` is outside this set. Nightly carries it at `blood-helpers/computer-use-helper/<target>/poracode-computer-use`, and the host always starts the Rust helper unless `PORACODE_COMPUTER_USE_HELPER_PATH=PATH` selects another program.

If the desktop falls back after Chrome registration, it registers the Rust program at once.

If a Blood `poracode-wslexec` does not greet the Windows host in a distribution, that distribution uses the Rust program until the host ends. The backend status keeps reporting Blood, because the programs of Windows itself are not affected, and the host log records the change.

`scripts/host_stack.py` is the runnable example. It launches a real Rust owner with the six programs that a host starts itself, a local relay, one-time pairing credentials, a disposable Git repository, synthetic usage logs and a local MCP child. It starts a shell through the terminal API, writes and resizes it, verifies output and scrollback, closes it and checks the durable retirement proof. It uses the client's remote protocol generation 17. The profile, HOME and `PORACODE_BASE_DIR` are temporary. Running it with `python3 scripts/host_stack.py` compares the complete Rust and Blood configurations. The production relay key should be generated independently of the test key and handled by the normal provisioning flow.

The host CLI's helper flags and supervisor discovery overrides are separate. Set both where shown to avoid a sibling Rust binary being discovered. A successful `--hello` alone does not demonstrate that a given process handled a request. The live checks also inspect the executor, Git worker and probe process paths, or verify the observable cache and relay behavior.

The Windows service upgrade refuses a release whose launcher bytes differ from the installed ones, for Rust and Blood alike, and asks to uninstall the service, upgrade and install the service again. The order matters: a reinstallation before the upgrade only installs the old launcher again. Each Nightly builds the Blood launcher again. Whenever its bytes change, a service that was installed with it needs a reinstallation. Windows programs ship unsigned.

On a Windows computer without a network connection, Defender can hold the first start of any new executable for about 24 seconds, inside the system call that starts it. The delay was the same for freshly copied Rust and Blood files. The probe deadline of three seconds starts after that call. In the offline guest, the first check of a new package took 89 seconds and then selected Rust with the reason `timeout`. Every later check took 0.1 seconds and selected Blood. The desktop stops waiting after 4.5 seconds and uses Rust for that launch. A standalone host waits.

## Staging a drop-in candidate

The checked-in Rust build scripts still own the default resources. Use the paths above for a runtime swap. To assemble candidates before application signing, first build and run the differential suite separately on each target. Keep the nine local arm64 images directly in `bin/`. Copy the matching Linux and Windows images into `bin/linux-arm64/` and `bin/win32-x64/`. Copy fresh per-platform JSON receipts into `tmp/evidence/<platform>/` only after successful runs. Do not mix receipts from different source trees.

For macOS, use the same deployment target and x86-64 SDK, compiler target and Rust standard library as the reference programs. Run from `blood-helpers/` after the arm64 build above.

```sh
(
  cd ../native
  export CARGO_TARGET_DIR="$scratch/portable-x64" CARGO_BUILD_BUILD_DIR="$scratch/portable-x64"
  export MACOSX_DEPLOYMENT_TARGET=15.0 LIBGIT2_NO_PKG_CONFIG=1
  node ../scripts/heavy-run-gate.mjs -- cargo build --locked --release \
    --target x86_64-apple-darwin -p poracode-credstore -p poracode-usage-scanner \
    -p poracode-relay -p poracode-git-helper -p poracode-mcp-relay -p poracode-execd \
    -p poracode-hook -p poracode-chrome-native-host -p poracode-cli
)
node ../scripts/heavy-run-gate.mjs -- python3 scripts/macos_universal.py \
  "$scratch/portable-x64/x86_64-apple-darwin/release"
stage="$(bun scripts/stage.mjs)"
node ../scripts/heavy-run-gate.mjs -- python3 scripts/host_stack.py --stage "$stage"
```

The staging command prints a fresh directory under `bin/`. It also accepts `darwin`, `linux` or `windows` to stage one platform. It checks the source-bound results and the executable hashes, builds the manifests from the same layout as the Nightly packages (`build/blood-helpers.cjs`) and applies the same final check (`checkBlood`). A macOS candidate has universal binaries for eight helpers, with separate `darwin-arm64` and `darwin-x64` executors. The Intel executor must match both hello versions.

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

The computer-use helper is qualified on its own. The commands are in [its evidence summary](computer-use-helper/evidence/README.md#reproduction-on-apple-silicon). This checks its archived receipts:

```sh
python3 parity/check_parity.py --recorded --platform darwin computer-use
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

- Blood 0.0.28 rejects symlinks in a loaded workspace. The build copies headers and archives, keeps compiler stores outside the checkout, and runs link fixtures outside the source tree. The generated Unicode data comes from the same locked Unicode 16 regex tables as the executor. The Git folding tables use Unicode 17. Both include their respective data licenses.
- On Blood 0.0.28, tape fuzz drivers live alongside their packages as `<helper>/fuzz_tests.blood` and run directly under both `blood test --guard` and `blood test --fuzz` without staging a separate workspace copy.
- With Blood 0.0.23, Intel macOS builds needed `--lto full` because of an LLVM relocation error. Blood 0.0.25 and 0.0.28 build all programs without it. The universal build checks the arm64 and Intel hello replies individually. macOS x86-64 runs under Rosetta on this machine.
- Blood emits console PE files by default. On Blood 0.0.28, GUI helpers (usage scanner, Git helper, executor, hook, service launcher, PTY job owner, and hostd Windows desktop role binaries) declare `ld_flags: ["-Wl,/SUBSYSTEM:WINDOWS"]` in their Windows `Link` blocks, which auto-wires `/ENTRY:mainCRTStartup` without `EDITBIN`. Packaging verifies each image matches the expected subsystem and has no dynamic MSVC CRT imports via `dumpbin`.
- On Ubuntu the default linker ignored Blood's packed-relative-relocations option. The isolated Clang wrapper used the `ld.lld` supplied in the temporary Rust toolchain. The executor needs GNU libc and system OpenSSL 3. The other nine helpers were built for musl with no dynamic loader. The TLS relay still uses the receiving host's trust anchors.
- The Windows fixture runner assigns the Rust test process to a private Windows job before resume. This prevents its own unrelated test `ping` children from holding a temporary directory after the test runner exits. No test retry or longer test deadline is used.

## Safety and rollback

Both executors consume the same custody schema and decline incompatible evidence. Stop the active owner cleanly before switching binaries. Keep the existing store and vault. For rollback, restore the previous matching helper binaries and manifests together. Never manually lower the SQLite user version or delete admission evidence. The differential suite opens a Rust-created store with Blood and a Blood-created store with Rust, covers a v4 migration, and checks that v5 cannot silently reopen v6.

During the initial Git investigation the reference checkpoint operation discovered the enclosing checkout from an empty fixture directory. It created the temporary `refs/x` reference at `4833a57f9030994d71b4d8c3897ddd421c551095`. I removed that exact reference conditionally on the matching object id, verified it was absent, and left the checkout's branch and index intact. The harness now places repository fixtures outside the checkout, refuses enclosing repositories and sets a Git discovery ceiling.
