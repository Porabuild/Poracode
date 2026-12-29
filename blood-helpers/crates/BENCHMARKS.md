# Wave 3B release measurements

On an Apple M5 Pro with 18 logical cores and 48 GiB RAM running macOS 27.2 arm64,
Blood 0.0.25 had higher median throughput than Rust 1.101.0 on all eleven
processing workloads. The stripped benchmark image grew by 258,208 bytes
(40.2%). Median process launch took 2.998 ms in Blood and 3.057 ms in Rust.

Peak RSS varied by workload. Four-subscriber delivery used 5.56 MiB in Blood
and 6.31 MiB in Rust. Dispatcher lookup used 2.75 MiB and 2.44 MiB respectively.
These measurements cover the release drivers on this machine. Other worktrees
were active. The shipping host still uses Rust.

## Throughput and latency

Each timed row has 7 interleaved pairs. A pair runs one fresh Rust process and one fresh Blood process. The first implementation alternates. Columns show medians. Time per item is the total measured work divided by the item count.

| Workload               |   Items | Unit         |         Rust |        Blood | Rate change | ns per item, Rust / Blood |
| ---------------------- | ------: | ------------ | -----------: | -----------: | ----------: | ------------------------: |
| Encode frames          | 262,144 | MiB/s        |     29,060.6 |     59,509.6 |     +104.8% |               34.2 / 16.7 |
| Decode borrowed frames | 524,288 | MiB/s        |    153,577.9 |    203,384.9 |      +32.4% |                 6.5 / 4.9 |
| Reassemble frames      | 131,072 | MiB/s        |     25,640.5 |     37,327.2 |      +45.6% |               38.8 / 26.6 |
| Event buffer           | 100,000 | deliveries/s |  3,243,729.8 |  5,339,515.5 |      +64.6% |             308.3 / 187.3 |
| Dispatcher             | 100,000 | decisions/s  | 18,384,042.7 | 31,139,716.7 |      +69.4% |               54.4 / 32.1 |
| Four subscribers       | 400,000 | deliveries/s |  3,210,309.4 |  5,168,387.2 |      +61.0% |             311.5 / 193.5 |
| NDJSON                 | 100,000 | MiB/s        |        462.2 |        700.0 |      +51.5% |             414.9 / 273.9 |
| ACP                    | 100,000 | MiB/s        |        306.0 |        505.5 |      +65.2% |             737.6 / 446.5 |
| UTF-8 cursor           |   5,632 | MiB/s        |        686.7 |        705.3 |       +2.7% |         5,556.4 / 5,409.7 |
| ANSI and OSC           |   5,632 | MiB/s        |        452.7 |        755.1 |      +66.8% |         8,427.8 / 5,053.0 |
| Workflow               |  16,384 | stages/s     |    365,432.5 |  3,480,249.8 |     +852.4% |           2,736.5 / 287.3 |

## CPU, memory and elapsed time

Values in each cell are Rust / Blood. Work starts after loading the input bytes. Wall time includes process startup, reading the input and process exit. CPU time is user plus system time. The runner reads peak RSS per process through `wait4`.

| Workload               |      Work (ms) |      Wall (ms) |       CPU (ms) | Peak RSS (MiB) |
| ---------------------- | -------------: | -------------: | -------------: | -------------: |
| Encode frames          |    8.97 / 4.38 |   12.09 / 7.48 |   10.37 / 5.82 |    2.39 / 2.61 |
| Decode borrowed frames |    3.39 / 2.56 |    6.30 / 5.66 |    4.73 / 4.04 |    2.39 / 2.62 |
| Reassemble frames      |    5.08 / 3.49 |    8.16 / 6.74 |    6.50 / 5.08 |    2.39 / 2.62 |
| Event buffer           |  30.83 / 18.73 |  34.07 / 22.46 |  32.19 / 20.41 |    3.53 / 3.55 |
| Dispatcher             |    5.44 / 3.21 |    8.40 / 6.14 |    6.79 / 4.62 |    2.44 / 2.75 |
| Four subscribers       | 124.60 / 77.39 | 128.20 / 81.14 | 126.03 / 78.92 |    6.31 / 5.56 |
| NDJSON                 |  41.49 / 27.39 |  45.13 / 30.85 |  43.20 / 29.01 |    2.97 / 2.78 |
| ACP                    |  73.76 / 44.65 |  76.79 / 48.20 |  75.30 / 46.28 |    3.11 / 2.84 |
| UTF-8 cursor           |  31.29 / 30.47 |  34.99 / 34.15 |  32.85 / 32.29 |    2.58 / 2.86 |
| ANSI and OSC           |  47.47 / 28.46 |  51.16 / 31.96 |  49.13 / 30.07 |    2.67 / 2.92 |
| Workflow               |   44.83 / 4.71 |   48.09 / 8.05 |   46.15 / 6.24 |    2.91 / 2.67 |
| Process launch         |    3.06 / 3.00 |    3.06 / 3.00 |    1.46 / 1.44 |    2.02 / 2.27 |

## Startup and image size

Startup covers 21 pairs from spawn to the exit of a process writing the same eight-byte greeting. Both drivers are optimized command-line benchmarks. Image hashes and original sizes are in [the receipt](evidence/darwin-arm64.json).

| Implementation | Median (ms) | p95 (ms) | Release bytes | Stripped bytes |
| -------------- | ----------: | -------: | ------------: | -------------: |
| Rust           |       3.057 |    3.548 |       641,744 |        641,784 |
| Blood          |       2.998 |    3.553 |       899,976 |        899,992 |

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
