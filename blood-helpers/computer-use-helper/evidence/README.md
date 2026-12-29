# Computer use, Wave 2C

Blood 0.0.25 builds `poracode-computer-use` 0.5.1. The wire is protocol 4 with a minimum client version of 1. The reference sends a bare hello without a `helper` property. The artifact manifest carries the program name. The existing Rust directory and host selection stay in place. Nightly additionally stages `resources/blood-helpers/computer-use-helper`.

## Boundaries

- Blood owns request validation, admission, cancellation, dispatch, window matching, semantic actions, accessibility normalization, caching, response encoding and the guard state machine. Only the native adapters call the desktop APIs. The two lanes preserve command order within each lane. A turn end revokes guard requests that are still queued or in progress. The helper treats a switched-away console as locked. After three native timeouts it exits with status 3, even if a guard call is stuck and the parent has stopped reading stdout.
- Request admission follows the Rust stdio contract. A stalled lane can accumulate pending requests, so memory scales with the backlog. The host limits incoming MCP bodies to 1 MiB. The helper keeps accepting cancellation and shutdown while input is queued. The response queue holds at most 16 entries with a 64 MiB payload budget. A single larger response can occupy that budget alone.
- Two capture leases retain up to 40 MiB each. Platform images are borrowed or drawn into the lease. A separate resize buffer is allocated when needed. Mac uses Accelerate and ImageIO. Linux and Windows use a separable SIMD resize with rolling rows and the platform encoder. The Windows DIB is cleared on reuse.
- Trees stop at 20,000 nodes, depth 128 and a 32 MiB per-tree estimate. The cache retains up to six snapshots per window, eight windows and 128 MiB of estimated node data. Native handles have separate reference counts. Discovery is breadth first. A linear pass assigns public indices in preorder. Roles are normalized once while reading the native nodes.
- The mock replaces the native link in an external workspace. Its marker is checked before any simulated input or lock operation. The release has no test mode. macOS verification reads permission flags and window metadata without saving titles or pixels. The guard, relock, brightness, and cancellation tests use disposable state, mocked APIs, pipes and synthetic images. No account or real lock screen is used. Hosted Xvfb and Win32 tests interact only with windows created by the test.
- The v1 locked-use pause file and Wayland restore token retain their existing formats. An unknown or corrupt record is preserved. An incompatible pause file blocks approval until a compatible record and a manual unlock permit recovery. The portal only reuses valid v1 strings. The helper keeps foreground delivery disabled while a guarded session is winding down.

## Reproduction on Apple Silicon

Use the pinned Rust toolchain, Blood 0.0.25 on PATH, Xcode and Rosetta. Run from the repository root. The staging command builds both Rust references outside the checkout. The caller chooses where to put the output. The example uses a temporary directory for the release images and evidence.

```sh
work=$(mktemp -d)
export BLOOD_DB="$work/db" BLOOD_CACHE_DIR="$work/cache" BLOOD_PKG_CACHE="$work/packages"
mkdir -p tmp
export PORACODE_BASE_DIR="$(mktemp -d "$PWD/tmp/cu-profile.XXXXXX")"
export CARGO_PROFILE_RELEASE_STRIP=none
helper=blood-helpers/computer-use-helper
node scripts/heavy-run-gate.mjs -- python3 "$helper/stage.py" --verify \
  --output "$work/bin" --receipt "$work/darwin.json" --benchmarks "$work/benchmarks.json"
node scripts/heavy-run-gate.mjs -- python3 "$helper/tests/mutations.py" "$work/mutations.json"
cp "$helper/evidence/ledger.json" "$work/"
python3 "$helper/tests/parity.py" --directory "$work" --platform darwin
python3 blood-helpers/parity/check_parity.py --recorded --platform darwin computer-use
python3 "$helper/tests/test_evidence.py"
```

Remove the two temporary directories when finished. The recorded gate rediscovers fully qualified Rust test names, flags and actions. Each ledger entry references a mutation that ran against the named test. The runner must see a passing baseline and an assertion failure after changing the production expression. A compiler failure, refused test or runtime trap is insufficient. Each receipt records the exact obligations tested and identifies the original, mutant and test sources by hash. Swapping two mappings invalidates the receipts. Use `--resume` with the same mutation output to repeat changed cases.

## Measurement

The benchmarks alternate Rust and Blood order, discard the first sample, and keep seven measured runs. Startup includes process exit. The stdio workload times 500 cancel request/reply exchanges after ten warmups with the process kept open. Separate release drivers exercise the production encoders and element writers on identical data. Each run times 21 operations after warmup. The input is a 1920 × 1080 or 3840 × 2160 BGRA gradient resized to 1280 × 720, or a tree of 5,000 nodes with multilingual and escaped strings. The comparisons require identical tree data and native-size PNG pixels. They decode both images with the same Rust decoder and require at least 36 dB PSNR for resized PNG and 30 dB for JPEG. Encoded byte streams can differ.

The table reports medians of per-run medians. CPU time is user plus system for a whole process. Peak RSS is measured with `wait4`. Size is measured on copies of the arm64 images after `strip -x`. Raw observations and hashes are in [benchmarks.json](benchmarks.json).

On Apple M5 Pro, macOS 27.2 arm64, rustc 1.101.0 and Blood 0.0.25, the stripped binaries were 3,720,792 and 1,267,528 bytes respectively. Each cell below shows **Rust / Blood**.

| Operation               |         Median ms |            P95 ms |  CPU ms per run |      Peak MiB |          Output bytes |
| ----------------------- | ----------------: | ----------------: | --------------: | ------------: | --------------------: |
| Start and print version |   8.3462 / 8.9469 |   9.7415 / 9.8210 |     4.96 / 5.33 |   8.98 / 9.11 |                 6 / 6 |
| Start and print hello   | 30.9430 / 30.8919 | 33.4179 / 32.2345 |     9.39 / 8.85 | 11.62 / 11.12 |             534 / 534 |
| One stdio exchange      |   0.0105 / 0.0112 |   0.0143 / 0.0159 |   10.76 / 11.73 | 10.02 / 12.08 |               62 / 62 |
| 5,000 nodes             |   0.7157 / 0.4034 |   0.7296 / 0.4256 |   21.79 / 14.48 | 11.84 / 11.02 | 1,044,310 / 1,044,310 |
| 1080p PNG               |   8.8171 / 6.5943 |   9.2743 / 6.9150 | 202.13 / 154.19 | 29.53 / 29.17 |       22,797 / 22,529 |
| 1080p JPEG              |   8.8563 / 2.1162 |   9.8774 / 2.4460 |  206.16 / 55.97 | 30.22 / 28.38 |     124,622 / 135,934 |
| 4K PNG                  |  16.7333 / 9.5808 |  17.2868 / 9.8447 | 383.17 / 221.16 | 58.64 / 58.03 |       23,309 / 21,297 |
| 4K JPEG                 |  16.5316 / 5.1482 |  16.8485 / 5.4768 | 378.08 / 123.08 | 58.80 / 57.33 |     179,794 / 186,326 |

For startup the P95 column uses the nearest rank across seven process launches. For other rows it is the median of the seven within-process P95s. The bytes column measures serialized output, including image metadata and base64. Blood uses more memory in the sustained command test and the OS JPEG encoder emits larger files on this input.

## Scope of the evidence

[darwin.json](darwin.json) records 2,400 paired cases, the program hashes, the universal slice checks and the original Rust test names. [ledger.json](ledger.json) and [mutations.json](mutations.json) cover platform-specific policies through controlled faults. The hosted jobs also run the platform SDK builds, original smoke tests, encoded-frame comparisons, and an isolated background interaction check on each Linux architecture and Windows x64. These jobs upload separate per-target receipts. To verify a full hosted matrix, download the four computer-use artifacts from the same revision into one directory and pass that directory to `python3 blood-helpers/parity/check_parity.py --recorded computer-use --evidence DIR`. The two Linux receipts are checked independently.

Changes to the reference helper, its staging script or the client contract trigger the Blood matrix. Nightly runs the paired checks on the unsigned images and checks the recorded ledger before signing. Windows exercises a disabled control and verifies the drag button flags. Linux checks fractional wheel deltas, a non-executable launch target, AT-SPI failure reporting and v1 session compatibility with a synthetic peer and a private state directory.

On Windows the Rust reference prewarms Start-menu discovery. A detached child can retain inherited pipes beyond helper exit. A test-only Windows job scopes the reference and its children. The launcher passes the original streams through, waits for the reference to exit naturally, and closes the job to release any remaining children. A separate fixture checks both streams, a quoted argument and the exact nonzero exit code. The comparison hashes the actual Rust executable. Blood runs directly and must release its own pipes.

This change does not install a login plug-in, request a permission, use a signing identity, or enable Blood by default. A real signed lock/unlock cycle, physical dimming and live portal consent require separately controlled desktop qualification. Keep the existing locked-use resources directory in the host configuration when testing an explicit helper override.
