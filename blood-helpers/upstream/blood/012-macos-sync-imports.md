# The runtime imports functions that only macOS 14.4 has

- **Upstream:** `anomalyco/blood@v0.0.30`
- **Platforms:** macOS
- **State:** Reproduced on 0.0.25, 0.0.28 and 0.0.30: a minimal program still imports non-weak `os_sync` functions (intentional per PR [#3683](https://github.com/anomalyco/blood/pull/3683); by design).
- **Tracking:** [#10433](https://github.com/anomalyco/blood/issues/10433) (intentional per PR [#3683](https://github.com/anomalyco/blood/pull/3683); by design)
- **Tag:** `UPSTREAM(blood/macos-sync-imports)`

## Cause

Every program imports `os_sync_wait_on_address`, its form with a timeout and the two wake functions. The import is not weak. An older system refuses the program before `main` starts.

## Repro

`blood build a.main --release -o a && nm -u a | grep os_sync`: four names.

## Proposed fix

Import them weakly and fall back to `__ulock_wait` and `__ulock_wake`, as the Rust standard library does.

## Workaround

- `blood-helpers/poracode-cli/wait_macos.c`: defines the four functions on `__ulock_wait` and `__ulock_wake`. The linker prefers them.
- `blood-helpers/scripts/macos_release.py`: `finish` refuses a CLI that still imports a newer function.

## Removal

- [ ] `nm -u` of a fresh program lists no `os_sync` name, or lists it as weak.
- [ ] `poracode --version` starts on macOS 13.
