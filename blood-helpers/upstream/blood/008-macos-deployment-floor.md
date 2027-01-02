# The macOS deployment target is fixed

- **Upstream:** `anomalyco/blood@v0.0.30`
- **Platforms:** macOS
- **State:** Reproduced on 0.0.25. On `0.0.30` with `--release`, `MACOSX_DEPLOYMENT_TARGET=14.4` is honored, `13.0` is still raised to `15.0` and the default is `15.0`.
- **Tracking:** [#10433](https://github.com/anomalyco/blood/issues/10433) (open duplicate; `MACOSX_DEPLOYMENT_TARGET=14.4` works in `--release` and default `--dev` on `0.0.28`)
- **Tag:** `UPSTREAM(blood/macos-deployment-floor)`

## Cause

Blood writes `LC_BUILD_VERSION minos 15.0` and ignores a lower `MACOSX_DEPLOYMENT_TARGET`. The host must not start these programs on an older system.

## Repro

`MACOSX_DEPLOYMENT_TARGET=13.0 blood build a.main --release -o a && otool -l a | grep minos`: `15.0`.

## Proposed fix

Honor a lower deployment target, or document 15.0 as the minimum.

## Workaround

- `native/crates/poracode-hello/src/backend.rs`: `supported` requires Darwin 24.
- `blood-helpers/poracode-cli/native_posix.c`: `pc_cli_supported` has the same requirement.
- `blood-helpers/scripts/macos_release.py`: `finish` writes 13.0 into the CLI, which is the only one for every supported system. The other helpers keep 15.0 and have a Rust fallback.
- `scripts/build-blood-helpers.py`: `build` and `verify_cli` set the same target for Rust and C.

## Removal

- [ ] Read `minos` of a fresh build at every upgrade and change the gate when it moves.
- [ ] `cargo test -p poracode-hello` passes.
