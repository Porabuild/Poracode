---
name: rust-development
description: Required for Poracode Rust changes, reviews, TypeScript migrations, native process and protocol boundaries, performance, packaging and verification. Use for crashes, hangs, memory or CPU regressions and platform-specific failures in native code.
---

# Rust development

## Use current stable Rust

- Read `native/rust-toolchain.toml` for the exact compiler and `native/Cargo.toml` for the edition and minimum supported Rust version. From `native/`, check `rustc -Vv` and `cargo -V`. A global stable alias can lag the workspace. The current baseline is Rust 1.100.1, Edition 2024, with a Rust 1.100 minimum.
- When reviewing the baseline or upgrading, compare the pin with [Rust releases](https://doc.rust-lang.org/stable/releases.html) and `rustup check`. Review the intervening language, library, Clippy, compatibility and platform changes. Keep the toolchain, minimum version, CI, packaging, cache keys and this baseline aligned. Qualify changes on all supported systems. Keep nightly confined to isolated tools such as Miri and fuzzing.
- Prefer stable features that remove a concrete failure mode or simplify the touched code. Examples include Rust 2024 let chains, fallible integer conversions, scoped threads, owned handles, and Rust 1.100's `DropGuard` for rollback and `ChildExt::main_thread_handle` for safe Windows job assignment before resume. Check cancellation, drop order and lock lifetimes. Measure allocation and speed changes before claiming a benefit.

## Establish the contract

1. Read the owner, callers, tests and [native helper procedure](../../docs/native-helpers.md). Trace the desktop and standalone host paths through the supervisor, executor, sidecar and remote clients that apply. Identify the owner of persisted state, processes, workers and cleanup.
2. For a port, recover the original TypeScript behavior from Git. Record the observable inputs, outputs, errors, timeouts, byte limits, event order, cancellation and restart behavior. Run the same fixtures through both implementations where available. Keep regression fixtures for differences, including malformed and empty results. Document intentional differences in the change report.
3. Reproduce the failure first. Preserve a minimal failing case. For optimizations, capture a baseline with the same build profile, hardware, workload and duration. Read [versioning](../../docs/versioning.md) for wire, storage or artifact changes. Test an existing pre-upgrade artifact and both sides of any intentional version change.

## Implement and review

- Prefer typed messages, explicit states, owned data and fallible boundary parsing. Keep provider quirks in their adapters. Use the existing framed protocol, binary runner and packaged resource resolver when applicable. Reject oversized lengths before allocating. Never silently turn a failed probe into a successful empty result.
- Give every queue, cache and replay buffer a byte limit and a count or lifetime limit. Define what overload does. Keep capacity for close, cancellation and lease renewal. Serialize sequence assignment with admission, commit only accepted batches, and release reservations on error, cancellation and disconnect.
- Identify who cancels and joins each task, reaps every child and closes pipes on every exit. Drain stdout and stderr concurrently with independent caps and a shared deadline. Test a descendant holding a pipe, a hung reader, output overflow, owner loss and shutdown under load. Use OS process groups or jobs for owned trees.
- Keep locks away from waits, callbacks, blocking I/O and await points. Bound blocking work. Prefer readiness, notifications and deadlines over polling. Check idle wakeups and repeated full scans. Explain any unsafe boundary, handle ownership and cleanup invariant and test the failing path.
- Process bulk data cheaply. For logs, transcripts and other files read line by line: reject lines that cannot match with a `memchr::memmem` search before parsing, read only the needed fields with `poracode_json_fields::JsonFields` instead of a full `serde_json::Value`, size the reader with `BufReader::with_capacity` (64 to 256 KiB), parse in place from `fill_buf`, and let workers take the largest remaining file from a shared queue. `native/usage-scanner` is the reference: these steps cut a 1 GB scan from 704 to 143 ms. `memchr` selects AVX2 at runtime with a fallback, so keep global `target-cpu` flags out of builds. They changed nothing measurable and would crash older CPUs. Small config files, request bodies and RPC messages can stay `Value`.
- Watch project folders in the host and the WSL helper through `poracode_watch::TreeWatcher` instead of notify's recursive mode. It leaves ignored folders such as `node_modules` without kernel watches on Linux and drops their events before the queue elsewhere. Pass every root to `set_roots`, call `follow` for each event, and register the roots again after a rescan or a full queue.
- Compress with the workspace `flate2` (zlib-rs) at level 2 or higher. Its level 1 output is up to 30% larger.
- Use native paths and argument arrays. Exercise Windows Unicode and spaced paths, shims and WSL cwd, Unix signals and permissions, case-sensitive filesystems and macOS `Contents/Resources` where relevant. Check packaged assets for the target OS and architecture. Never depend on developer cwd or PATH for shipped helpers.
- Run `node scripts/rust-review.mjs` at the repository root. Inspect each new resource warning and the surrounding lifetime. Warnings are advisory. A default-sized `BufReader` over a file fails the review, in CI too, unless `// perf-ok: <why>` on or directly above the line records the reason. The scan is line-based, so review bulk paths it cannot see. Include relevant bounds, owners, teardown and regression evidence in review.

## Keep the edit loop short

Use the pinned toolchain from `native/` and reuse the checkout's own `native/target` ([build isolation](../../docs/native-helpers.md)); never share a Cargo build directory between worktrees. Run one Cargo command at a time per worktree and avoid parallel builds contending for the same target. Never run `cargo test --workspace`, `CARGO_INCREMENTAL=0`, or local WSL2/Linux VM Cargo loops unless the user explicitly asks. Start with the affected package and test filter (replace angle-bracket arguments with real names):

```sh
cargo check --locked -p <package>
cargo test --locked -p <package> <filter>
cargo fmt --all -- --check
cargo clippy --locked -p <package> --all-targets --all-features -- -D warnings
```

For repeated independent tests, use `cargo nextest run --locked -p <package>` when already installed. Keep regular Cargo coverage for doctests, shared-process behavior and the CI invocation. Build the matching executor before host integration tests. Run a failing test without retries, then repeat the affected suite after repair.

## Verify the relevant risks

- Test no client, two clients, disconnect and reattach, simultaneous input, slow consumers and repeated retirement where applicable. Use barriers, bounded pipes or controlled time to force races. Assert the sequence, resource release and absence of surviving owned work.
- From `native/`, run `cargo build --locked -p poracode-hostd -p poracode-execd` and `node ../scripts/rust-idle-qualify.mjs <absolute-hostd-path>` for idle host changes. Use `--soak` for five minutes. This samples hostd alone. The weekly/manual [Rust quality workflow](../../../.github/workflows/rust-quality.yml) also runs the 100-cycle executor tests across Windows, Linux and macOS.
- For framing or ordering changes, run `cargo test --locked --manifest-path quality/Cargo.toml` for property, allocation and Loom model tests. Update the model with the production invariant and exercise the real transport too. Compare `cargo bench --locked --manifest-path quality/Cargo.toml --bench framing` on the same machine. Use the workflow's pinned nightly for fuzzing and Miri. Use API compatibility checks for published libraries when applicable.
- For end-to-end resource work, use a clean frozen arm and `node scripts/v2-perf-qualify.mjs sustained --arm <dir>` from the repository root. Run `soak` for overnight PTY qualification. Compare the full process tree, native backend and provider workload separately. Inspect CPU deltas, idle I/O, settled memory growth, latency and shutdown. Treat missing evidence as incomplete. Record the platform, build, duration, observed values and limits. Distinguish sampled growth from a demonstrated leak.
- Run `bun run check:changed` (the [verify skill's focused gate](../verify/SKILL.md#focused-gate-default)) as the default final local check for native changes. It runs host-OS `cargo fmt`, `cargo clippy`, `cargo test` for touched crates, and `scripts/rust-review.mjs` while keeping `CARGO_BUILD_JOBS` capped and serializing through `scripts/heavy-run-gate.mjs`. Leave cross-OS Rust matrices (Linux/WSL2/macOS), `cargo doc`, `cargo deny`, and full 6-shard JS/foundation suites to GitHub CI; reserve the opt-in [full verification gate](../verify/SKILL.md#full-gate) and long stress/qualification runs for explicit user requests or release qualification. Report any CI-deferred target or packaged launch explicitly. Preserve small evidence under `tmp/` and remove disposable runs.
