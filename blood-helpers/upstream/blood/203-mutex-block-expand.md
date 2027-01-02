# A fallible mutex callback cannot share its enclosing state

- **Upstream:** `anomalyco/blood@v0.0.30`
- **Platforms:** macOS arm64
- **State:** Reproduced on 0.0.25, 0.0.28 and 0.0.30.
- **Tracking:** [#13175](https://github.com/anomalyco/blood/issues/13175) (filed under `SDSLeon`, reproduced on `0.0.28`). Labelled `needs-retest` upstream.
- **Tag:** `UPSTREAM(blood/mutex-block-expand)`

Blood 0.0.25 through 0.0.30 reject [the repro](203-mutex-block-expand.blood) on macOS arm64 with `block_expand`. A fallible clock operation takes a host with two different mutexes. The caller holds the first one while the operation briefly updates the second. The simpler callback with no captured host passes.

## Reproduction

In a temporary directory, copy the repro to `main.blood` and use this `package.blood`. Keep the database and caches outside that directory.

```blood
Package { name: "expand", toolchain: "0.0.30", entry: "expand.main", caps: [.Clock] }
```

Run `blood check`. The diagnostic points at `host.operation.with`.

## Workaround and removal

`UPSTREAM(blood/mutex-block-expand)` marks the one-permit semaphore used to serialize guard operations. Sampling the clock and checking cancellation outside state callbacks also keeps the critical sections short. On the next compiler upgrade rerun the repro. Once accepted, recheck cancellation, concurrent end, teardown and takeover with the mock driver before removing the tags, note and index row.
