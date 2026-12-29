# Wave 3B release measurements

On an Apple M5 Pro with 18 logical cores and 48 GiB RAM running macOS 27.2 arm64,
Blood 0.0.25 had higher median throughput than Rust 1.101.0 on all 11
processing workloads. The stripped Blood benchmark was 258,160 bytes
larger (40.2%).
Median process launch took 2.649 ms in Blood and 2.583 ms in Rust.

Four-subscriber delivery used 5.58 MiB in Blood and 6.30 MiB in Rust at peak.
Dispatcher lookup used 2.73 MiB and 2.44 MiB respectively.
These measurements cover the release drivers on this machine. Other worktrees
were active. The shipping host still uses Rust.

## Throughput and latency

Each timed row has 7 interleaved pairs. A pair runs one fresh Rust process and one fresh Blood process. The first implementation alternates. Columns show medians. Time per item is the total measured work divided by the item count.

| Workload               |   Items | Unit         |         Rust |        Blood | Rate change | ns per item, Rust / Blood |
| ---------------------- | ------: | ------------ | -----------: | -----------: | ----------: | ------------------------: |
| Encode frames          | 262,144 | MiB/s        |     29,342.5 |     59,433.3 |     +102.6% |               33.9 / 16.7 |
| Decode borrowed frames | 524,288 | MiB/s        |    146,454.5 |    204,940.8 |      +39.9% |                 6.8 / 4.9 |
| Reassemble frames      | 131,072 | MiB/s        |     26,051.0 |     37,531.1 |      +44.1% |               38.2 / 26.5 |
| Event buffer           | 100,000 | deliveries/s |  3,395,609.8 |  5,450,185.3 |      +60.5% |             294.5 / 183.5 |
| Dispatcher             | 100,000 | decisions/s  | 19,070,169.1 | 32,633,529.1 |      +71.1% |               52.4 / 30.6 |
| Four subscribers       | 400,000 | deliveries/s |  2,993,199.8 |  4,876,762.7 |      +62.9% |             334.1 / 205.1 |
| NDJSON                 | 100,000 | MiB/s        |        452.4 |        698.8 |      +54.5% |             423.8 / 274.4 |
| ACP                    | 100,000 | MiB/s        |        301.1 |        512.1 |      +70.1% |             749.8 / 440.8 |
| UTF-8 cursor           |   5,632 | MiB/s        |        676.0 |        700.3 |       +3.6% |         5,644.4 / 5,448.3 |
| ANSI and OSC           |   5,632 | MiB/s        |        468.0 |        772.8 |      +65.1% |         8,153.6 / 4,937.4 |
| Workflow               |  16,384 | stages/s     |    383,483.6 |  3,832,252.9 |     +899.3% |           2,607.7 / 260.9 |

## CPU, memory and elapsed time

Values in each cell are Rust / Blood. Work starts after loading the input bytes. Wall time includes process startup, reading the input and process exit. CPU time is user plus system time. The runner reads peak RSS per process through `wait4`.

| Workload               |      Work (ms) |      Wall (ms) |       CPU (ms) | Peak RSS (MiB) |
| ---------------------- | -------------: | -------------: | -------------: | -------------: |
| Encode frames          |    8.88 / 4.39 |   12.21 / 7.88 |   10.36 / 5.99 |    2.39 / 2.59 |
| Decode borrowed frames |    3.56 / 2.54 |    7.29 / 5.93 |    5.20 / 4.12 |    2.39 / 2.61 |
| Reassemble frames      |    5.00 / 3.47 |    8.34 / 6.86 |    6.60 / 5.11 |    2.39 / 2.61 |
| Event buffer           |  29.45 / 18.35 |  33.32 / 22.17 |  31.34 / 20.11 |    3.55 / 3.56 |
| Dispatcher             |    5.24 / 3.06 |    8.65 / 6.36 |    6.84 / 4.63 |    2.44 / 2.73 |
| Four subscribers       | 133.64 / 82.02 | 137.96 / 85.70 | 135.19 / 83.53 |    6.30 / 5.58 |
| NDJSON                 |  42.38 / 27.44 |  45.54 / 31.45 |  43.22 / 29.30 |    3.05 / 2.78 |
| ACP                    |  74.98 / 44.08 |  79.33 / 48.25 |  75.36 / 45.07 |    3.14 / 2.83 |
| UTF-8 cursor           |  31.79 / 30.68 |  36.51 / 35.07 |  33.52 / 31.99 |    2.59 / 2.86 |
| ANSI and OSC           |  45.92 / 27.81 |  50.77 / 31.93 |  47.37 / 29.62 |    2.70 / 2.94 |
| Workflow               |   42.72 / 4.28 |   47.13 / 8.44 |   44.44 / 6.16 |    2.84 / 2.61 |
| Process launch         |    2.58 / 2.65 |    2.58 / 2.65 |    1.47 / 1.51 |    2.03 / 2.25 |

## Startup and image size

Startup covers 21 pairs from spawn to the exit of a process writing the same eight-byte greeting. Both drivers are optimized command-line benchmarks. Image hashes and original sizes are in [the receipt](evidence/darwin-arm64.json).

| Implementation | Median (ms) | p95 (ms) | Release bytes | Stripped bytes |
| -------------- | ----------: | -------: | ------------: | -------------: |
| Rust           |       2.583 |    3.218 |       641,792 |        641,832 |
| Blood          |       2.649 |    3.264 |       899,976 |        899,992 |

The p95 value uses the nearest rank. Both release profiles already remove symbols. A second strip pass can change Mach-O alignment and code-signature size.

## Dispatcher API comparison

A separate [nine-pair Blood trial](evidence/dispatcher.json) compared the original owned lookup with a single registration table and borrowed routes. Only the dispatcher and its benchmark call site differed between the timed builds. Each arm checked identical output counts and checksums. The owned launch API remains available.

| 100,000 inputs   |      Throughput before / after | CPU ms before / after | Peak RSS KiB before / after |
| ---------------- | -----------------------------: | --------------------: | --------------------------: |
| Lookup           |  15.34 M / 26.08 M decisions/s |           8.05 / 5.76 |               2,816 / 2,832 |
| Four subscribers | 3.666 M / 3.632 M deliveries/s |       106.91 / 108.19 |               5,744 / 5,744 |

Median lookup throughput increased 70.0%. Median four-way fan-out decreased 0.9%, with overlapping wall-time ranges. The guarded allocation test checks 100,000 successful and missing route lookups against the heap counter.

## What each pair exercises

- Frame payloads alternate between JSON and binary PTY data with byte cursors. Each has 1,024 data bytes. The decoder borrows contiguous data, and the fragmented pass feeds 521-byte pieces. Rates use logical wire bytes. A borrowed decode samples the frame and leaves most payload bytes untouched.
- The event workload enqueues 100,000 deltas for 64 thread ids, draining every 1,000. Dispatch resolves 100,000 provider and instance pairs. Rust returns an owned plan. Blood borrows the same fields for the routing decision. Fan-out routes those events into four independent subscriber buffers and drains all 400,000 deliveries.
- NDJSON and ACP each process 100,000 messages with UTF-8, mixed LF and CRLF, and varying text length. The ACP input also contains banners, requests, notifications and replies. The terminal workloads process 4,093-byte chunks. The ANSI pass ends chunks on a code point boundary.
- The workflow validates, constructs and completes a 128-stage graph 128 times, with at most eight active stages.
- Rust uses the workspace release profile with size optimization, thin LTO and 16 codegen units. Blood uses the default release profile. Setup after the input read is timed. The checks compare byte counts, item counts and checksums from both arms. A second warm-up changes the content and must change the checksum without changing the workload size.

## Reproduction

Use Apple silicon with Rosetta, the pinned Blood and Rust toolchains and LLVM 23. The C object pass takes a scratch header tree with Zig 0.15.2 libc headers at `ziglang/lib/libc/include`, curl 8.24.0 at `curl-8.24.0/include` and Homebrew OpenSSL 3. Set `RESOURCES` to a disposable staged resources directory and `HEADERS` to the scratch SDK root. Run these commands from the repository root.

```sh
node scripts/heavy-run-gate.mjs -- python3 -B blood-helpers/scripts/verify_supervisor_crates.py \
  --resources "$RESOURCES" --mutate --cross --c-headers "$HEADERS" \
  --bench --runs 7 --report tmp/wave-3b.json
python3 -B blood-helpers/parity/check_parity.py --supervisor-crates tmp/wave-3b.json
```
