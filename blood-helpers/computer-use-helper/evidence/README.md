# Computer use, Wave 2C

Blood 0.0.30 builds `poracode-computer-use` 0.5.1. The wire is protocol 4 with a minimum client version of 1. The reference sends a bare hello without a `helper` property. The artifact manifest carries the program name. The existing Rust directory and host selection stay in place. Nightly additionally stages `resources/blood-helpers/computer-use-helper`.

## Boundaries

- Blood owns request validation, admission, cancellation, dispatch, window matching, semantic actions, accessibility normalization, caching, response encoding and the guard state machine. Only the native adapters call the desktop APIs. Ordinary commands retain their order within each lane. A turn end revokes guard requests that are still queued or in progress. The helper treats a switched-away console as locked. After three native timeouts it exits with status 3, even if a guard call is stuck and the parent has stopped reading stdout.
- Blood limits the combined input and passive queues to 2,048 pending requests and 64 MiB of action and input bytes. This is an intentional difference from Rust at overload. Excess requests return their ID, protocol 4 code `internal` and a queue-full message before any work runs. A rejected ID can be reused. Cancellation and shutdown bypass admission. One compact `locked_use_end` request has a reserved slot ahead of queued passive work when full.
- The reader drains lines larger than 64 MiB and returns `invalid_input`. It recovers a complete top-level ID from the first 256 bytes when possible and otherwise reports a null ID. The host limits incoming MCP bodies to 1 MiB. The response queue holds at most 16 entries with a 64 MiB payload budget. A single larger response can occupy that budget alone.
- A screenshot whose encoded image exceeds 4 MiB is written in 1 MiB base64 blocks. The reply stays one NDJSON line with the same bytes, and only the writer touches stdout, so a cancel or another reply cannot split it. Smaller images keep the single-buffer path. A streamed reply that would exceed the 64 MiB line limit of the host fails with `capture_failed` before its first byte. This is an intentional difference from Rust, which sends the line and has the host tear the helper down.
- Two capture leases retain up to 40 MiB each. Platform images are borrowed or drawn into the lease. A separate resize buffer is allocated when needed. Mac uses Accelerate and ImageIO. Linux and Windows use a separable SIMD resize with rolling rows and the platform encoder. The Windows DIB is cleared on reuse.
- Trees stop at 20,000 nodes, depth 128 and a 32 MiB per-tree estimate. The cache retains up to six snapshots per window, eight windows and 128 MiB of estimated node data. Native handles have separate reference counts. Discovery is breadth first. A linear pass assigns public indices in preorder. Roles are normalized once while reading the native nodes.
- The mock replaces the native link in an external workspace. Its marker is checked before any simulated input or lock operation. The release has no test mode. macOS verification reads permission flags and window metadata without saving titles or pixels. The guard, relock, brightness, and cancellation tests use disposable state, mocked APIs, pipes and synthetic images. No account or real lock screen is used. Hosted Xvfb and Win32 tests interact only with windows created by the test.
- The v1 locked-use pause file and Wayland restore token retain their existing formats. An unknown or corrupt record is preserved. An incompatible pause file blocks approval until a compatible record and a manual unlock permit recovery. The portal only reuses valid v1 strings. The helper keeps foreground delivery disabled while a guarded session is winding down.

## Reproduction on Apple Silicon

Use the pinned Rust toolchain, Blood 0.0.30 on PATH, Xcode and Rosetta. Run from the repository root. The staging command builds both Rust references outside the checkout. The caller chooses where to put the output. The example uses a temporary directory for the release images and evidence.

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

On Apple M5 Pro, macOS 27.2 arm64, rustc 1.101.0 and Blood 0.0.30, the stripped binaries were 3,721,192 and 1,133,368 bytes respectively. Rust times are also higher than in the 0.0.25 run, so compare the two values within a row. Each cell below shows **Rust / Blood**.

| Operation               |         Median ms |            P95 ms |  CPU ms per run |      Peak MiB |          Output bytes |
| ----------------------- | ----------------: | ----------------: | --------------: | ------------: | --------------------: |
| Start and print version |   8.4888 / 8.3575 |   9.4084 / 9.0244 |     5.29 / 5.21 |   9.06 / 8.92 |                 6 / 6 |
| Start and print hello   | 32.7120 / 32.2439 | 35.6897 / 34.0449 |     9.85 / 9.37 | 11.75 / 10.95 |             534 / 534 |
| One stdio exchange      |   0.0114 / 0.0121 |   0.0357 / 0.0328 |   12.05 / 12.87 | 10.06 / 12.00 |               62 / 62 |
| 5,000 nodes             |   0.7903 / 0.3901 |   0.8472 / 0.4387 |   22.71 / 14.23 | 12.83 / 11.98 | 1,044,310 / 1,044,310 |
| 1080p PNG               |  10.1571 / 7.1817 |  11.3340 / 8.2774 | 221.62 / 163.94 | 29.77 / 30.70 |       22,797 / 22,529 |
| 1080p JPEG              |   9.3606 / 2.3521 |  11.7695 / 2.5063 |  213.94 / 59.55 | 30.38 / 28.89 |     124,622 / 135,934 |
| 4K PNG                  | 18.4471 / 10.5449 | 21.6692 / 12.3281 | 416.20 / 238.54 | 59.03 / 59.42 |       23,309 / 21,297 |
| 4K JPEG                 |  18.2174 / 5.8310 |  22.8296 / 6.6672 | 414.26 / 135.85 | 59.92 / 58.06 |     179,794 / 186,326 |

For startup the P95 column uses the nearest rank across seven process launches. For other rows it is the median of the seven within-process P95s. The bytes column measures serialized output, including image metadata and base64. Blood uses more memory in the sustained command test, slightly more in both PNG rows, and the OS JPEG encoder emits larger files on this input.

The overload and large screenshot measurements below were taken with Blood 0.0.25 and have not been repeated.

### Overload check

With a simulated slow input call, a client sent 384 requests with 256 KiB of padding each. Across three paired runs of the Blood mock, median peak RSS fell from 130.3 MiB to 91.2 MiB. The bounded queue accepted 255 requests and explicitly rejected 129. The test client resubmitted only the rejected IDs after the queue drained. All 384 completed. Including the retries, median wall time went from 2.724 s to 2.752 s and CPU time from 63.1 ms to 72.4 ms. The helper never retries a request on the caller's behalf.

### Large screenshots

`python3 tests/mock_host.py DIR` builds the inert Blood mock in `DIR`. `python3 tests/stream_bench.py DIR/mock OUTPUT` then compares it with a second build whose only change is a threshold high enough to disable streaming. Both send synthetic noise frames through the real stdio host. Seven alternating trials timed four frames each after one warmup, on a machine that was also running other work. Every reply had identical bytes on both sides. Each cell shows **buffered / streamed** medians.

| Screenshot      | Reply MiB |      Peak MiB |     Median ms | CPU ms per frame |
| --------------- | --------: | ------------: | ------------: | ---------------: |
| 4K PNG          |     31.07 | 248.0 / 185.8 | 459.4 / 465.8 |    462.7 / 455.2 |
| 4K JPEG         |     10.28 |  104.9 / 84.4 |   75.2 / 76.0 |      74.0 / 73.5 |
| 1080p PNG       |      7.92 |   76.0 / 54.0 |   90.1 / 89.1 |      89.1 / 88.6 |
| 4K to 1280 JPEG |      0.70 |   59.8 / 59.8 |   18.4 / 18.5 |      19.8 / 20.0 |

Streaming saves memory, not time. Median times stayed within 1.5% and CPU time within 2% of the buffered build. The 1280-pixel JPEG is below the threshold and uses the single-buffer path in both builds.

## Scope of the evidence

[darwin.json](darwin.json) records 2,399 paired cases, the program hashes, the universal slice checks and the original Rust test names. [ledger.json](ledger.json) and [mutations.json](mutations.json) cover platform-specific policies through controlled faults. The hosted jobs also run the platform SDK builds, original smoke tests, encoded-frame comparisons, and an isolated background interaction check on each Linux architecture and Windows x64. These jobs upload separate per-target receipts. To verify a full hosted matrix, download the four computer-use artifacts from the same revision into one directory and pass that directory to `python3 blood-helpers/parity/check_parity.py --recorded computer-use --evidence DIR`. The two Linux receipts are checked independently.

Changes to the reference helper, its staging script or the client contract trigger the Blood matrix. Nightly runs the paired checks on the unsigned images and checks the recorded ledger before signing. Windows exercises a disabled control and verifies the drag button flags. Linux checks fractional wheel deltas, a non-executable launch target, AT-SPI failure reporting and v1 session compatibility with a synthetic peer and a private state directory.

On Windows the Rust reference prewarms Start-menu discovery. A detached child can retain inherited pipes beyond helper exit. A test-only Windows job scopes the reference and its children. The launcher passes the original streams through, waits for the reference to exit naturally, and closes the job to release any remaining children. A separate fixture checks both streams, a quoted argument and the exact nonzero exit code. The comparison hashes the actual Rust executable. Blood runs directly and must release its own pipes.

This change does not install a login plug-in, request a permission, use a signing identity, or enable Blood by default. A real signed lock/unlock cycle, physical dimming and live portal consent require separately controlled desktop qualification. Keep the existing locked-use resources directory in the host configuration when testing an explicit helper override.
