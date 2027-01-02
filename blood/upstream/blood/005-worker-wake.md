# Portable worker wakeup requires a local extern service

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/worker-wake)`

Version `0.0.30` · Platforms macOS, Windows, Linux · Status API gap ([#13182](https://github.com/anomalyco/blood/issues/13182), pkg/objc: [#417](https://github.com/anomalyco/blood/issues/417))

[`pkg/ui/inbox/darwin/package.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/inbox/darwin/package.blood) · [`pkg/objc/class_builder.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/objc/class_builder.blood#L196) · [`pkg/objc/README.md`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/objc/README.md#L91) · [`pkg/ui/desktop/win/desktop_win.c`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/desktop/win/desktop_win.c)

## Root cause

The Darwin inbox brings in Objective-C class construction helpers that require `std.Unsafe`. The pinned Objective-C README records the external check failure. This does not supply a portable wakeup on the other two operating systems. The older Windows inline-assembly refusal needs a separate retest on 0.0.25.

## Minimal repro

In a fresh external package, add only the inbox dependency and its permitted capabilities. Run `blood load .` and `blood check` on macOS, including otherwise unused helpers. On each desktop target, send an item from a pool task while the UI waits indefinitely.

## Proposed fix

Provide a portable shareable event poster in `pkg/ui`. Give it only a live wake handle, coalesce wakeups and revoke the handle before teardown. Keep window operations on the main thread. Split dispatch-only Objective-C bindings from class building without granting applications unsafe capabilities.

## Poracode workarounds

<!-- sites -->

- [`packages/shell_desktop/package.blood`](../../packages/shell_desktop/package.blood) — shell_desktop allows the wake symbol needed by Wake.post.
- [`packages/shell_desktop/worker_relay.blood`](../../packages/shell_desktop/worker_relay.blood) — Wake.post bridges pool tasks to the native main loop.

<!-- /sites -->

## Cleanup and verification

Replace the local extern and the FFI allowlist entry together. Keep the bounded channels, end-of-life joins and host ownership rules. Run [managed startup](../../tests/managed.py) with `--window`, [transport tests](../../tests/transport.test.mjs) and the disposable [VM harness](../../scripts/qa_vm.py) on both guests. Check idle waits, full queues and late wakes.
