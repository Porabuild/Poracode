# Wave 3B release measurements

On an Apple M5 Pro with 18 logical cores and 48 GiB RAM running macOS 27.2 arm64,
Blood 0.0.25 had higher median throughput than Rust 1.101.0 on all 11
processing workloads.
The stripped Blood benchmark was 258,208 bytes
larger (40.2%).
Median process launch took 2.176 ms in Blood and 2.184 ms in Rust.

A live framed transport delivers a sparse notification in 0.048 ms, against
10.3 ms before it waited for readiness instead of polling. Rust takes 0.058 ms.
After a burst of 4 MiB messages it holds 8.2 MiB, against 18.2 MiB before and
37.4 MiB in Rust.

Four-subscriber delivery used 5.59 MiB in Blood and 6.31 MiB in Rust at peak.
Dispatcher lookup used 2.73 MiB and 2.44 MiB respectively.
These measurements cover the release drivers on this machine. Other worktrees
were active. The shipping host still uses Rust.

## Throughput and latency

Each timed row has 7 interleaved pairs. A pair runs one fresh Rust process and one fresh Blood process. The first implementation alternates. Columns show medians. Time per item is the total measured work divided by the item count.

| Workload               |   Items | Unit         |         Rust |        Blood | Rate change | ns per item, Rust / Blood |
| :--------------------- | ------: | :----------- | -----------: | -----------: | ----------: | ------------------------: |
| Encode frames          | 262,144 | MiB/s        |     29,129.5 |     58,767.2 |     +101.7% |               34.1 / 16.9 |
| Decode borrowed frames | 524,288 | MiB/s        |    148,312.4 |    205,580.8 |      +38.6% |                 6.7 / 4.8 |
| Reassemble frames      | 131,072 | MiB/s        |     25,550.4 |     37,192.3 |      +45.6% |               38.9 / 26.7 |
| Event buffer           | 100,000 | deliveries/s |  3,380,934.1 |  5,370,533.2 |      +58.8% |             295.8 / 186.2 |
| Dispatcher             | 100,000 | decisions/s  | 19,406,796.3 | 33,193,180.7 |      +71.0% |               51.5 / 30.1 |
| Four subscribers       | 400,000 | deliveries/s |  3,189,028.7 |  5,049,190.2 |      +58.3% |             313.6 / 198.1 |
| NDJSON                 | 100,000 | MiB/s        |        470.3 |        708.2 |      +50.6% |             407.7 / 270.7 |
| ACP                    | 100,000 | MiB/s        |        304.1 |        524.8 |      +72.6% |             742.4 / 430.1 |
| UTF-8 cursor           |   5,632 | MiB/s        |        676.2 |        702.4 |       +3.9% |         5,642.6 / 5,432.0 |
| ANSI and OSC           |   5,632 | MiB/s        |        450.1 |        712.3 |      +58.2% |         8,476.9 / 5,357.1 |
| Workflow               |  16,384 | stages/s     |    371,960.7 |  3,865,784.8 |     +939.3% |           2,688.5 / 258.7 |

## CPU, memory and elapsed time

Values in each cell are Rust / Blood. Work starts after loading the input bytes. Wall time includes process startup, reading the input and process exit. CPU time is user plus system time. The runner reads peak RSS per process through `wait4`.

| Workload               |      Work (ms) |      Wall (ms) |       CPU (ms) | Peak RSS (MiB) |
| :--------------------- | -------------: | -------------: | -------------: | -------------: |
| Encode frames          |    8.95 / 4.43 |   11.59 / 7.14 |   10.41 / 5.91 |    2.39 / 2.59 |
| Decode borrowed frames |    3.51 / 2.54 |    6.14 / 5.11 |    4.90 / 4.01 |    2.39 / 2.59 |
| Reassemble frames      |    5.10 / 3.50 |    7.49 / 6.03 |    6.45 / 4.97 |    2.39 / 2.61 |
| Event buffer           |  29.58 / 18.62 |  32.55 / 22.15 |  31.19 / 20.05 |    3.53 / 3.55 |
| Dispatcher             |    5.15 / 3.01 |    8.05 / 6.12 |    6.43 / 4.49 |    2.44 / 2.73 |
| Four subscribers       | 125.43 / 79.22 | 128.43 / 82.45 | 126.89 / 80.48 |    6.31 / 5.59 |
| NDJSON                 |  40.77 / 27.07 |  44.29 / 31.28 |  42.32 / 28.85 |    2.97 / 2.78 |
| ACP                    |  74.24 / 43.01 |  78.35 / 47.23 |  75.76 / 44.68 |    3.05 / 2.83 |
| UTF-8 cursor           |  31.78 / 30.59 |  35.61 / 34.31 |  33.26 / 31.99 |    2.58 / 2.86 |
| ANSI and OSC           |  47.74 / 30.17 |  51.52 / 33.96 |  49.15 / 31.57 |    2.67 / 2.95 |
| Workflow               |   44.05 / 4.24 |   47.67 / 8.00 |   45.41 / 5.75 |    2.91 / 2.62 |
| Process launch         |    2.18 / 2.18 |    2.18 / 2.18 |    1.26 / 1.26 |    2.02 / 2.23 |

## Startup and image size

Startup covers 21 pairs from spawn to the exit of a process writing the same eight-byte greeting. Both drivers are optimized command-line benchmarks. Image hashes and original sizes are in [the receipt](evidence/darwin-arm64.json).

| Implementation | Median (ms) | p95 (ms) | Release bytes | Stripped bytes |
| :------------- | ----------: | -------: | ------------: | -------------: |
| Rust           |       2.184 |    2.678 |       641,744 |        641,784 |
| Blood          |       2.176 |    2.447 |       899,992 |        899,992 |

The p95 value uses the nearest rank. Both release profiles already remove symbols. A second strip pass can change Mach-O alignment and code-signature size.

## Live transport

[transport.py](bench/transport.py) starts each driver with a synthetic ACP child and times notifications from the child's write to the host's read. It sends 50 sparse notifications, a stream of 240 and a burst of six 4 MiB messages with a small one after each. CPU, RSS and wakeups belong to the driver alone. Columns show the summary over 3 rounds. "Blood before" is the transport of commit `8c543ddac24`, which polled with a back-off of up to 16 ms.

| One framed ACP transport         |  Rust | Blood before | Blood |
| :------------------------------- | ----: | -----------: | ----: |
| Sparse notification, median (ms) | 0.058 |       10.262 | 0.048 |
| Sparse notification, p95 (ms)    | 0.101 |       18.007 | 0.086 |
| Steady stream, median (ms)       | 0.035 |        1.793 | 0.023 |
| Steady stream, p95 (ms)          | 0.054 |        7.969 | 0.046 |
| 4 MiB message, median (ms)       |  3.56 |        16.19 |  2.45 |
| 4 MiB message, p95 (ms)          |  4.49 |        26.07 |  3.81 |
| CPU for all notifications (ms)   |  7.66 |        12.56 |  6.67 |
| CPU for the burst (ms)           | 17.40 |        22.67 |  6.93 |
| RSS before the burst (MiB)       |  7.08 |         2.84 |  2.81 |
| RSS 1.4 s after the burst (MiB)  | 37.39 |        18.17 |  8.22 |
| Idle wakeups per second          |  37.0 |         56.5 |   0.0 |

Sub-millisecond rows depend on what else the machine runs. Three complete runs on the same day measured a sparse median between 0.048 and 0.100 ms for Blood, and between 0.049 and 0.058 ms for Rust.

A large line grows inside the line reader with room for the frame header in front, so forwarding it needs no second copy. Buffers above 256 KiB return to the allocator after 500 ms without progress. macOS can keep those pages resident, so the RSS after the burst includes them.

## Delivery paths

[delivery.py](bench/delivery.py) compares two Blood code paths in one image over 13 pairs with equal checksums. "Owned" copies or builds a value for each recipient. "Optimized" shares one immutable batch between subscribers, reuses the ANSI output, or relays a validated notification without building a value tree. Rust has no equivalent interface, so the main table uses the owned path for the ANSI and four-subscriber rows.

| Path                           | Unit         |     Owned |  Optimized | Ratio | Peak RSS (MiB) |
| :----------------------------- | :----------- | --------: | ---------: | ----: | -------------: |
| Four subscribers, shared batch | deliveries/s | 4,982,127 | 15,279,422 | 3.07x |    5.66 / 3.70 |
| ANSI, reused buffers           | MiB/s        |       660 |        722 | 1.09x |    3.02 / 2.97 |
| Relay, 128 B lines             | MiB/s        |       388 |        817 | 2.11x |    2.78 / 2.73 |
| Relay, 256 B lines             | MiB/s        |       765 |      1,559 | 2.04x |    2.81 / 2.75 |
| Relay, 1 KiB lines             | MiB/s        |     2,537 |      4,759 | 1.88x |    2.91 / 2.84 |
| Relay, 512 KiB lines           | MiB/s        |    11,686 |     14,290 | 1.22x |  14.50 / 12.09 |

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

Use Apple silicon with Rosetta, the pinned Blood and Rust toolchains and LLVM 23. The C object pass takes a scratch header tree with Zig 0.15.2 libc headers at `ziglang/lib/libc/include`, curl 8.24.0 at `curl-8.24.0/include` and Homebrew OpenSSL 3. Set `PRIOR` to a `transport_driver.main` release build of commit `8c543ddac24`, or drop the option to compare Rust and Blood only. Set `RESOURCES` to a disposable staged resources directory and `HEADERS` to the scratch SDK root. Run these commands from the repository root.

```sh
node scripts/heavy-run-gate.mjs -- python3 -B blood-helpers/scripts/verify_supervisor_crates.py \
  --resources "$RESOURCES" --mutate --cross --c-headers "$HEADERS" \
  --bench --prior-transport "$PRIOR" --runs 7 --report tmp/wave-3b.json
python3 -B blood-helpers/parity/check_parity.py --supervisor-crates tmp/wave-3b.json
```
