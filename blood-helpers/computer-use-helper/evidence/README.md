# Computer use, Wave 2C

Blood 0.0.25 builds `poracode-computer-use` 0.5.1. The wire is protocol 4 with a minimum client version of 1. The reference sends a bare hello without a `helper` property. The artifact manifest carries the program name. The existing Rust directory and host selection stay in place. Nightly additionally stages `resources/blood-helpers/computer-use-helper`.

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

On Apple M5 Pro, macOS 27.2 arm64, rustc 1.101.0 and Blood 0.0.25, the stripped binaries were 3,720,792 and 1,284,088 bytes respectively. Each cell below shows **Rust / Blood**.

| Operation               |         Median ms |            P95 ms |  CPU ms per run |      Peak MiB |          Output bytes |
| ----------------------- | ----------------: | ----------------: | --------------: | ------------: | --------------------: |
| Start and print version |   6.8128 / 6.9801 |   7.0529 / 7.2158 |     3.93 / 4.03 |   8.98 / 9.12 |                 6 / 6 |
| Start and print hello   | 25.5205 / 25.7938 | 26.1946 / 26.3728 |     7.33 / 7.06 | 11.62 / 11.03 |             534 / 534 |
| One stdio exchange      |   0.0105 / 0.0111 |   0.0142 / 0.0152 |     9.34 / 9.79 | 10.00 / 12.03 |               62 / 62 |
| 5,000 nodes             |   0.7285 / 0.4087 |   0.7484 / 0.4225 |   21.06 / 13.58 | 11.83 / 11.02 | 1,044,310 / 1,044,310 |
| 1080p PNG               |   8.7469 / 6.4912 |   8.9654 / 6.7181 | 198.98 / 150.17 | 29.50 / 29.17 |       22,797 / 22,529 |
| 1080p JPEG              |   8.5180 / 2.0480 |   8.9733 / 2.1711 |  195.84 / 52.58 | 29.61 / 28.31 |     124,622 / 135,934 |
| 4K PNG                  |  17.2268 / 9.6490 |  17.4106 / 9.7292 | 387.76 / 220.75 | 58.59 / 58.02 |       23,309 / 21,297 |
| 4K JPEG                 |  16.5425 / 5.0928 |  16.9058 / 6.0430 | 378.84 / 125.89 | 58.88 / 58.02 |     179,794 / 186,326 |

For startup the P95 column uses the nearest rank across seven process launches. For other rows it is the median of the seven within-process P95s. The bytes column measures serialized output, including image metadata and base64. Blood uses more memory in the sustained command test and the OS JPEG encoder emits larger files on this input.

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

[darwin.json](darwin.json) records 2,397 paired cases, the program hashes, the universal slice checks and the original Rust test names. [ledger.json](ledger.json) and [mutations.json](mutations.json) cover platform-specific policies through controlled faults. The hosted jobs also run the platform SDK builds, original smoke tests, encoded-frame comparisons, and an isolated background interaction check on each Linux architecture and Windows x64. These jobs upload separate per-target receipts. To verify a full hosted matrix, download the four computer-use artifacts from the same revision into one directory and pass that directory to `python3 blood-helpers/parity/check_parity.py --recorded computer-use --evidence DIR`. The two Linux receipts are checked independently.

Changes to the reference helper, its staging script or the client contract trigger the Blood matrix. Nightly runs the paired checks on the unsigned images and checks the recorded ledger before signing. Windows exercises a disabled control and verifies the drag button flags. Linux checks fractional wheel deltas, a non-executable launch target, AT-SPI failure reporting and v1 session compatibility with a synthetic peer and a private state directory.

On Windows the Rust reference prewarms Start-menu discovery. A detached child can retain inherited pipes beyond helper exit. A test-only Windows job scopes the reference and its children. The launcher passes the original streams through, waits for the reference to exit naturally, and closes the job to release any remaining children. A separate fixture checks both streams, a quoted argument and the exact nonzero exit code. The comparison hashes the actual Rust executable. Blood runs directly and must release its own pipes.

This change does not install a login plug-in, request a permission, use a signing identity, or enable Blood by default. A real signed lock/unlock cycle, physical dimming and live portal consent require separately controlled desktop qualification. Keep the existing locked-use resources directory in the host configuration when testing an explicit helper override.
