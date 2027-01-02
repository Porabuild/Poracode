# Accept wrapper scripts whose `--version` reports Clang under `--lto thin`

[anomalyco/blood](https://github.com/anomalyco/blood) · `UPSTREAM(blood/thinlto-cc-basename)`

Version `0.0.30` · Platforms macOS, Linux · Status Confirmed bug

## Root cause

When `--lto thin` is passed to `blood build`, the emitter validates that `BLOOD_CC`'s basename matches `clang`, `clang-*`, or `*-clang` before invoking it, even when the wrapper already executes Clang and reports Clang from `--version`. Because Poracode's client build wrapper is named `blood/scripts/blood-cc` and repositories forbid symlinks inside `blood/`, ThinLTO builds fail unless wrapped under a `*-clang` basename in a temporary directory.

## Minimal repro

Run from `blood/` with an external `BLOOD_DB`:

```sh
BLOOD_CC="$PWD/scripts/blood-cc" blood build kodaqr --release --opt z --lto thin --emit cdylib --target wasm32-unknown-unknown -o /tmp/kodaqr.wasm
```

Blood rejects the build with `[lower] rejected emit: LTO requires a compiler driver with a Clang basename`.

## Proposed fix

Inspect the probed compiler driver output (`--version`) rather than requiring a hardcoded `*-clang` filename when checking Clang compatibility for `--lto thin` / `--lto full`.

## Poracode workarounds

<!-- sites -->

- [`scripts/build.py`](../../scripts/build.py) — wrap blood-cc under a *-clang basename so --lto thin accepts it.

<!-- /sites -->

## Cleanup and verification

Remove the temporary `poracode-clang` wrapper in `blood/scripts/build.py` and pass `BLOOD_CC=blood/scripts/blood-cc` directly once Blood accepts Clang-backed wrappers by `--version`. Verify with `python3 blood/scripts/build.py web` and `python3 blood/upstream/check.py`.
