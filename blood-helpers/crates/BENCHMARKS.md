# Wave 3B release measurements

On an Apple M5 Pro with 18 logical cores and 48 GiB RAM running macOS 27.2 arm64,
Blood 0.0.25 had higher median throughput than Rust 1.101.0 on all 11
processing workloads.
The stripped Blood benchmark was 258,208 bytes
larger (40.2%).
Median process launch took 2.941 ms in Blood and 2.983 ms in Rust.

A live framed transport delivers a sparse notification in 0.047 ms, against
10.0 ms before it waited for readiness instead of polling. Rust takes 0.047 ms.
After a burst of 4 MiB messages it holds 8.2 MiB, against 18.1 MiB before and
37.4 MiB in Rust.

Four-subscriber delivery used 5.61 MiB in Blood and 6.38 MiB in Rust at peak.
Dispatcher lookup used 2.73 MiB and 2.47 MiB respectively.
These measurements cover the release drivers on this machine. Other worktrees
were active. The shipping host still uses Rust.

## Throughput and latency

Each timed row has 7 interleaved pairs. A pair runs one fresh Rust process and one fresh Blood process. The first implementation alternates. Columns show medians. Time per item is the total measured work divided by the item count.

| Workload               |   Items | Unit         |         Rust |        Blood | Rate change | ns per item, Rust / Blood |
| :--------------------- | ------: | :----------- | -----------: | -----------: | ----------: | ------------------------: |
| Encode frames          | 262,144 | MiB/s        |     25,891.3 |     53,891.3 |     +108.1% |               38.4 / 18.4 |
| Decode borrowed frames | 524,288 | MiB/s        |    139,896.9 |    189,427.7 |      +35.4% |                 7.1 / 5.2 |
| Reassemble frames      | 131,072 | MiB/s        |     23,900.1 |     34,405.9 |      +44.0% |               41.6 / 28.9 |
| Event buffer           | 100,000 | deliveries/s |  2,785,799.8 |  4,120,468.8 |      +47.9% |             359.0 / 242.7 |
| Dispatcher             | 100,000 | decisions/s  | 16,916,180.3 | 30,000,372.0 |      +77.3% |               59.1 / 33.3 |
| Four subscribers       | 400,000 | deliveries/s |  2,548,859.1 |  3,832,887.7 |      +50.4% |             392.3 / 260.9 |
| NDJSON                 | 100,000 | MiB/s        |        455.5 |        703.4 |      +54.4% |             420.9 / 272.6 |
| ACP                    | 100,000 | MiB/s        |        290.8 |        496.0 |      +70.6% |             776.3 / 455.2 |
| UTF-8 cursor           |   5,632 | MiB/s        |        648.7 |        696.3 |       +7.3% |         5,881.8 / 5,479.6 |
| ANSI and OSC           |   5,632 | MiB/s        |        469.9 |        704.7 |      +50.0% |         8,120.2 / 5,414.5 |
| Workflow               |  16,384 | stages/s     |    376,264.9 |  3,654,525.1 |     +871.3% |           2,657.7 / 273.6 |

## CPU, memory and elapsed time

Values in each cell are Rust / Blood. Work starts after loading the input bytes. Wall time includes process startup, reading the input and process exit. CPU time is user plus system time. The runner reads peak RSS per process through `wait4`.

| Workload               |       Work (ms) |       Wall (ms) |        CPU (ms) | Peak RSS (MiB) |
| :--------------------- | --------------: | --------------: | --------------: | -------------: |
| Encode frames          |    10.07 / 4.84 |    14.48 / 9.24 |    11.49 / 6.55 |    2.39 / 2.59 |
| Decode borrowed frames |     3.73 / 2.75 |     7.74 / 6.84 |     5.54 / 4.59 |    2.39 / 2.61 |
| Reassemble frames      |     5.45 / 3.79 |     9.07 / 7.62 |     7.18 / 5.50 |    2.39 / 2.61 |
| Event buffer           |   35.90 / 24.27 |   40.03 / 28.52 |   36.50 / 25.74 |    3.59 / 3.56 |
| Dispatcher             |     5.91 / 3.33 |    10.09 / 7.53 |     7.69 / 5.23 |    2.47 / 2.73 |
| Four subscribers       | 156.93 / 104.36 | 161.12 / 109.52 | 153.59 / 103.56 |    6.38 / 5.61 |
| NDJSON                 |   42.09 / 27.26 |   45.72 / 31.31 |   43.77 / 28.89 |    2.97 / 2.78 |
| ACP                    |   77.63 / 45.52 |   81.73 / 49.96 |   77.21 / 46.24 |    3.05 / 2.83 |
| UTF-8 cursor           |   33.13 / 30.86 |   37.89 / 35.15 |   33.96 / 31.98 |    2.58 / 2.86 |
| ANSI and OSC           |   45.73 / 30.49 |   49.93 / 34.94 |   47.23 / 32.07 |    2.67 / 2.95 |
| Workflow               |    43.54 / 4.48 |    47.63 / 8.75 |    44.91 / 6.21 |    2.91 / 2.61 |
| Process launch         |     2.98 / 2.94 |     2.98 / 2.94 |     1.56 / 1.64 |    2.02 / 2.23 |

## Startup and image size

Startup covers 21 pairs from spawn to the exit of a process writing the same eight-byte greeting. Both drivers are optimized command-line benchmarks. Image hashes and original sizes are in [the receipt](evidence/darwin-arm64.json).

| Implementation | Median (ms) | p95 (ms) | Release bytes | Stripped bytes |
| :------------- | ----------: | -------: | ------------: | -------------: |
| Rust           |       2.983 |    3.683 |       641,744 |        641,784 |
| Blood          |       2.941 |    7.152 |       899,992 |        899,992 |

The p95 value uses the nearest rank. Both release profiles already remove symbols. A second strip pass can change Mach-O alignment and code-signature size.

## Live transport

[transport.py](bench/transport.py) starts each driver with a synthetic ACP child and times notifications from the child's write to the host's read. It sends 50 sparse notifications, a stream of 240 and a burst of six 4 MiB messages with a small one after each. CPU, RSS and wakeups belong to the driver alone. Columns show the summary over 3 rounds. "Blood before" is the transport of commit `8c543ddac24`, which polled with a back-off of up to 16 ms.

| One framed ACP transport         |  Rust | Blood before | Blood |
| :------------------------------- | ----: | -----------: | ----: |
| Sparse notification, median (ms) | 0.047 |       10.003 | 0.047 |
| Sparse notification, p95 (ms)    | 0.093 |       18.016 | 0.072 |
| Steady stream, median (ms)       | 0.018 |        1.742 | 0.020 |
| Steady stream, p95 (ms)          | 0.044 |        7.598 | 0.052 |
| 4 MiB message, median (ms)       |  3.58 |        21.37 |  2.43 |
| 4 MiB message, p95 (ms)          |  5.78 |        26.79 |  3.73 |
| CPU for all notifications (ms)   |  6.60 |         9.98 |  7.83 |
| CPU for the burst (ms)           | 17.70 |        19.78 |  7.12 |
| RSS before the burst (MiB)       |  7.06 |         2.84 |  2.81 |
| RSS 1.4 s after the burst (MiB)  | 37.42 |        18.14 |  8.22 |
| Idle wakeups per second          |  34.8 |         56.5 |   0.0 |

Sub-millisecond rows depend on what else the machine runs. Four complete runs on the same day measured a sparse median between 0.047 and 0.100 ms for Blood, and between 0.047 and 0.058 ms for Rust.

A large line grows inside the line reader with room for the frame header in front, so forwarding it needs no second copy. Buffers above 256 KiB return to the allocator after 500 ms without progress. macOS can keep those pages resident, so the RSS after the burst includes them.

## Delivery paths

[delivery.py](bench/delivery.py) compares two Blood code paths in one image over 13 pairs with equal checksums. "Owned" copies or builds a value for each recipient. "Optimized" shares one immutable batch between subscribers, reuses the ANSI output, or relays a validated notification without building a value tree. Rust has no equivalent interface, so the main table uses the owned path for the ANSI and four-subscriber rows.

| Path                           | Unit         |     Owned |  Optimized | Ratio | Peak RSS (MiB) |
| :----------------------------- | :----------- | --------: | ---------: | ----: | -------------: |
| Four subscribers, shared batch | deliveries/s | 4,726,640 | 14,667,820 | 3.10x |    5.66 / 3.69 |
| ANSI, reused buffers           | MiB/s        |       669 |        743 | 1.11x |    3.02 / 2.97 |
| Relay, 128 B lines             | MiB/s        |       393 |        823 | 2.09x |    2.80 / 2.73 |
| Relay, 256 B lines             | MiB/s        |       773 |      1,575 | 2.04x |    2.80 / 2.75 |
| Relay, 1 KiB lines             | MiB/s        |     2,579 |      4,859 | 1.88x |    2.91 / 2.84 |
| Relay, 512 KiB lines           | MiB/s        |    11,920 |     14,649 | 1.23x |  14.48 / 12.09 |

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
