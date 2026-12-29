# Wave 3B release measurements

On an Apple M5 Pro with 18 logical cores and 48 GiB RAM running macOS 27.2 arm64,
Blood 0.0.25 had higher median throughput than Rust 1.101.0 on all 11
processing workloads.
The stripped Blood benchmark was 258,208 bytes
larger (40.2%).
Median process launch took 2.199 ms in Blood and 2.248 ms in Rust.

A live framed transport delivers a sparse notification in 0.100 ms, against
9.1 ms before it waited for readiness instead of polling. Rust takes 0.054 ms.
After a burst of 4 MiB messages it holds 8.2 MiB, against 18.1 MiB before and
39.4 MiB in Rust.

Four-subscriber delivery used 5.55 MiB in Blood and 6.31 MiB in Rust at peak.
Dispatcher lookup used 2.72 MiB and 2.44 MiB respectively.
These measurements cover the release drivers on this machine. Other worktrees
were active. The shipping host still uses Rust.

## Throughput and latency

Each timed row has 7 interleaved pairs. A pair runs one fresh Rust process and one fresh Blood process. The first implementation alternates. Columns show medians. Time per item is the total measured work divided by the item count.

| Workload               |   Items | Unit         |         Rust |        Blood | Rate change | ns per item, Rust / Blood |
| :--------------------- | ------: | :----------- | -----------: | -----------: | ----------: | ------------------------: |
| Encode frames          | 262,144 | MiB/s        |     30,391.1 |     61,044.0 |     +100.9% |               32.7 / 16.3 |
| Decode borrowed frames | 524,288 | MiB/s        |    158,178.2 |    209,853.6 |      +32.7% |                 6.3 / 4.7 |
| Reassemble frames      | 131,072 | MiB/s        |     26,341.5 |     38,251.7 |      +45.2% |               37.7 / 26.0 |
| Event buffer           | 100,000 | deliveries/s |  3,450,839.2 |  5,637,666.9 |      +63.4% |             289.8 / 177.4 |
| Dispatcher             | 100,000 | decisions/s  | 19,374,212.9 | 33,155,575.2 |      +71.1% |               51.6 / 30.2 |
| Four subscribers       | 400,000 | deliveries/s |  3,307,169.9 |  5,275,945.7 |      +59.5% |             302.4 / 189.5 |
| NDJSON                 | 100,000 | MiB/s        |        476.5 |        731.2 |      +53.5% |             402.4 / 262.2 |
| ACP                    | 100,000 | MiB/s        |        322.8 |        540.1 |      +67.3% |             699.3 / 418.0 |
| UTF-8 cursor           |   5,632 | MiB/s        |        735.1 |        764.7 |       +4.0% |         5,190.5 / 4,989.8 |
| ANSI and OSC           |   5,632 | MiB/s        |        485.4 |        752.7 |      +55.1% |         7,860.3 / 5,069.5 |
| Workflow               |  16,384 | stages/s     |    386,196.9 |  3,834,907.1 |     +893.0% |           2,589.4 / 260.8 |

## CPU, memory and elapsed time

Values in each cell are Rust / Blood. Work starts after loading the input bytes. Wall time includes process startup, reading the input and process exit. CPU time is user plus system time. The runner reads peak RSS per process through `wait4`.

| Workload               |      Work (ms) |      Wall (ms) |       CPU (ms) | Peak RSS (MiB) |
| :--------------------- | -------------: | -------------: | -------------: | -------------: |
| Encode frames          |    8.58 / 4.27 |   10.86 / 6.62 |   10.04 / 5.62 |    2.39 / 2.59 |
| Decode borrowed frames |    3.30 / 2.48 |    5.56 / 4.66 |    4.58 / 3.74 |    2.39 / 2.61 |
| Reassemble frames      |    4.95 / 3.41 |    7.26 / 5.83 |    6.22 / 4.81 |    2.39 / 2.61 |
| Event buffer           |  28.98 / 17.74 |  31.55 / 20.66 |  30.36 / 19.24 |    3.53 / 3.52 |
| Dispatcher             |    5.16 / 3.02 |    8.10 / 6.06 |    6.47 / 4.42 |    2.44 / 2.72 |
| Four subscribers       | 120.95 / 75.82 | 124.79 / 79.59 | 122.43 / 77.44 |    6.31 / 5.55 |
| NDJSON                 |  40.24 / 26.22 |  43.43 / 30.13 |  41.76 / 27.75 |    2.97 / 2.78 |
| ACP                    |  69.93 / 41.80 |  72.98 / 45.63 |  71.39 / 43.14 |    3.05 / 2.83 |
| UTF-8 cursor           |  29.23 / 28.10 |  32.77 / 31.73 |  30.45 / 29.33 |    2.58 / 2.86 |
| ANSI and OSC           |  44.27 / 28.55 |  47.37 / 32.17 |  45.60 / 30.05 |    2.66 / 2.95 |
| Workflow               |   42.42 / 4.27 |   45.42 / 7.81 |   43.81 / 5.57 |    2.91 / 2.62 |
| Process launch         |    2.25 / 2.20 |    2.25 / 2.20 |    1.27 / 1.28 |    2.02 / 2.23 |

## Startup and image size

Startup covers 21 pairs from spawn to the exit of a process writing the same eight-byte greeting. Both drivers are optimized command-line benchmarks. Image hashes and original sizes are in [the receipt](evidence/darwin-arm64.json).

| Implementation | Median (ms) | p95 (ms) | Release bytes | Stripped bytes |
| :------------- | ----------: | -------: | ------------: | -------------: |
| Rust           |       2.248 |    2.573 |       641,744 |        641,784 |
| Blood          |       2.199 |    2.575 |       899,992 |        899,992 |

The p95 value uses the nearest rank. Both release profiles already remove symbols. A second strip pass can change Mach-O alignment and code-signature size.

## Live transport

[transport.py](bench/transport.py) starts each driver with a synthetic ACP child and times notifications from the child's write to the host's read. It sends 50 sparse notifications, a stream of 240 and a burst of six 4 MiB messages with a small one after each. CPU, RSS and wakeups belong to the driver alone. Columns show the summary over 3 rounds. "Blood before" is the transport of commit `8c543ddac24`, which polled with a back-off of up to 16 ms.

| One framed ACP transport         |  Rust | Blood before | Blood |
| :------------------------------- | ----: | -----------: | ----: |
| Sparse notification, median (ms) | 0.054 |        9.114 | 0.100 |
| Sparse notification, p95 (ms)    | 0.136 |       17.980 | 0.134 |
| Steady stream, median (ms)       | 0.018 |        1.685 | 0.022 |
| Steady stream, p95 (ms)          | 0.053 |        7.045 | 0.047 |
| 4 MiB message, median (ms)       |  5.69 |        21.46 |  2.68 |
| 4 MiB message, p95 (ms)          |  7.47 |        27.06 |  6.63 |
| CPU for all notifications (ms)   |  7.46 |        11.55 |  9.45 |
| CPU for the burst (ms)           | 29.05 |        21.86 |  8.80 |
| RSS before the burst (MiB)       |  7.06 |         2.84 |  2.81 |
| RSS 1.4 s after the burst (MiB)  | 39.38 |        18.14 |  8.22 |
| Idle wakeups per second          |  37.7 |         55.0 |   0.0 |

Sub-millisecond rows depend on what else the machine runs. Two complete runs on the same day measured a sparse median of 0.049 and 0.100 ms for the same Blood transport, and 0.049 and 0.054 ms for Rust.

A large line grows inside the line reader with room for the frame header in front, so forwarding it needs no second copy. Buffers above 256 KiB return to the allocator after 500 ms without progress. macOS can keep those pages resident, so the RSS after the burst includes them.

## Delivery paths

[delivery.py](bench/delivery.py) compares two Blood code paths in one image over 13 pairs with equal checksums. "Owned" copies or builds a value for each recipient. "Optimized" shares one immutable batch between subscribers, reuses the ANSI output, or relays a validated notification without building a value tree. Rust has no equivalent interface, so the main table uses the owned path for the ANSI and four-subscriber rows.

| Path                           | Unit         |     Owned |  Optimized | Ratio | Peak RSS (MiB) |
| :----------------------------- | :----------- | --------: | ---------: | ----: | -------------: |
| Four subscribers, shared batch | deliveries/s | 5,206,881 | 16,095,770 | 3.09x |    5.66 / 3.69 |
| ANSI, reused buffers           | MiB/s        |       699 |        779 | 1.11x |    3.00 / 2.97 |
| Relay, 128 B lines             | MiB/s        |       408 |        859 | 2.11x |    2.80 / 2.75 |
| Relay, 256 B lines             | MiB/s        |       806 |      1,646 | 2.04x |    2.81 / 2.77 |
| Relay, 1 KiB lines             | MiB/s        |     2,704 |      5,091 | 1.88x |    2.91 / 2.86 |
| Relay, 512 KiB lines           | MiB/s        |    12,924 |     15,793 | 1.22x |  14.50 / 12.09 |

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
