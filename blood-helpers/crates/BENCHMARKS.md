# Wave 3B release measurements

On an Apple M5 Pro with 18 logical cores and 48 GiB RAM running macOS 27.2 arm64,
Blood 0.0.25 had higher median throughput than Rust 1.101.0 on all eleven
processing workloads. The stripped benchmark image grew by 258,208 bytes
(40.2%). Median process launch took 2.596 ms in Blood and 2.575 ms in Rust.

Peak RSS varied by workload. Four-subscriber delivery used 5.58 MiB in Blood
and 6.30 MiB in Rust. Dispatcher lookup used 2.75 MiB and 2.47 MiB respectively.
These measurements cover the release drivers on this machine. Other worktrees
were active. The shipping host still uses Rust.

## Throughput and latency

Each timed row has 7 interleaved pairs. A pair runs one fresh Rust process and one fresh Blood process. The first implementation alternates. Columns show medians. Time per item is the total measured work divided by the item count.

| Workload               |   Items | Unit         |         Rust |        Blood | Rate change | ns per item, Rust / Blood |
| ---------------------- | ------: | ------------ | -----------: | -----------: | ----------: | ------------------------: |
| Encode frames          | 262,144 | MiB/s        |     29,385.9 |     59,047.3 |     +100.9% |               33.8 / 16.8 |
| Decode borrowed frames | 524,288 | MiB/s        |    153,414.1 |    206,732.4 |      +34.8% |                 6.5 / 4.8 |
| Reassemble frames      | 131,072 | MiB/s        |     25,749.4 |     37,451.5 |      +45.4% |               38.6 / 26.5 |
| Event buffer           | 100,000 | deliveries/s |  3,353,299.4 |  5,431,216.0 |      +62.0% |             298.2 / 184.1 |
| Dispatcher             | 100,000 | decisions/s  | 18,577,288.1 | 32,308,872.8 |      +73.9% |               53.8 / 31.0 |
| Four subscribers       | 400,000 | deliveries/s |  3,173,093.2 |  5,081,914.1 |      +60.2% |             315.1 / 196.8 |
| NDJSON                 | 100,000 | MiB/s        |        452.3 |        671.2 |      +48.4% |             423.9 / 285.7 |
| ACP                    | 100,000 | MiB/s        |        313.6 |        508.5 |      +62.1% |             719.8 / 444.0 |
| UTF-8 cursor           |   5,632 | MiB/s        |        683.3 |        705.4 |       +3.2% |         5,584.2 / 5,409.4 |
| ANSI and OSC           |   5,632 | MiB/s        |        457.0 |        748.4 |      +63.8% |         8,349.5 / 5,098.2 |
| Workflow               |  16,384 | stages/s     |    369,723.7 |  3,594,821.6 |     +872.3% |           2,704.7 / 278.2 |

## CPU, memory and elapsed time

Values in each cell are Rust / Blood. Work starts after loading the input bytes. Wall time includes process startup, reading the input and process exit. CPU time is user plus system time. The runner reads peak RSS per process through `wait4`.

| Workload               |      Work (ms) |      Wall (ms) |       CPU (ms) | Peak RSS (MiB) |
| ---------------------- | -------------: | -------------: | -------------: | -------------: |
| Encode frames          |    8.87 / 4.41 |   12.00 / 7.38 |   10.61 / 6.05 |    2.39 / 2.61 |
| Decode borrowed frames |    3.40 / 2.52 |    6.08 / 5.17 |    4.90 / 4.01 |    2.39 / 2.62 |
| Reassemble frames      |    5.06 / 3.48 |    7.91 / 6.44 |    6.62 / 5.13 |    2.39 / 2.62 |
| Event buffer           |  29.82 / 18.41 |  33.33 / 22.56 |  31.32 / 20.08 |    3.53 / 3.55 |
| Dispatcher             |    5.38 / 3.10 |    8.39 / 6.23 |    6.71 / 4.57 |    2.47 / 2.75 |
| Four subscribers       | 126.06 / 78.71 | 129.74 / 82.84 | 127.37 / 80.40 |    6.30 / 5.58 |
| NDJSON                 |  42.39 / 28.57 |  46.04 / 32.16 |  44.03 / 30.19 |    2.97 / 2.78 |
| ACP                    |  71.98 / 44.40 |  75.99 / 47.95 |  73.12 / 45.98 |    3.05 / 2.84 |
| UTF-8 cursor           |  31.45 / 30.47 |  34.75 / 33.96 |  32.88 / 32.09 |    2.58 / 2.86 |
| ANSI and OSC           |  47.02 / 28.71 |  50.73 / 32.31 |  48.52 / 30.38 |    2.67 / 2.92 |
| Workflow               |   44.31 / 4.56 |   47.62 / 7.86 |   45.69 / 6.14 |    2.89 / 2.67 |
| Process launch         |    2.58 / 2.60 |    2.58 / 2.60 |    1.41 / 1.45 |    2.02 / 2.27 |

## Startup and image size

Startup covers 21 pairs from spawn to the exit of a process writing the same eight-byte greeting. Both drivers are optimized command-line benchmarks. Image hashes and original sizes are in [the receipt](evidence/darwin-arm64.json).

| Implementation | Median (ms) | p95 (ms) | Release bytes | Stripped bytes |
| -------------- | ----------: | -------: | ------------: | -------------: |
| Rust           |       2.575 |    3.211 |       641,744 |        641,784 |
| Blood          |       2.596 |    3.117 |       899,976 |        899,992 |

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
