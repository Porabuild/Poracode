# The static MSVC runtime cannot be selected

- **Upstream:** `anomalyco/blood@v0.0.30`
- **Platforms:** Windows
- **State:** Reproduced on 0.0.25, 0.0.28 and 0.0.30. On 0.0.30, an x64 MSVC cross-build on macOS still passes `-fms-runtime-lib=dll` and links `msvcrt`, `ucrt` and `vcruntime`.
- **Tracking:** [#2077](https://github.com/anomalyco/blood/issues/2077) (open duplicate; reproduced on `0.0.28`)
- **Tag:** `UPSTREAM(blood/static-msvc-crt)`

## Cause

Blood passes `-fms-runtime-lib=dll` and links `msvcrt`, `vcruntime` and `ucrt`. The helpers must run without the Visual C++ redistributable. `_DLL` also makes the C headers declare imports that a static runtime does not have (LNK4217). The flags are not part of the C object cache key.

Up to 0.0.23, `CCC_OVERRIDE_OPTIONS` in the environment could change the flags. 0.0.25 removes the variable before it starts Clang, so the helpers silently linked the dynamic runtime until `finish` refused them.

## Repro

On Windows, build any package with a C source and run `dumpbin /DEPENDENTS`. The image imports `vcruntime140.dll` or `api-ms-win-crt-*`.

## Proposed fix

Add a static CRT option to the Windows link settings that selects the flags and libraries and is part of the cache key.

## Workaround

- `scripts/windows_release.py`: `configure` builds a compiler driver, selects it with `BLOOD_CC` and uses its own caches.
- `scripts/windows_clang.c`: the driver sets `CCC_OVERRIDE_OPTIONS` and starts the real Clang.
- The tagged C sources and headers have `#undef _DLL`.

## Removal

- [ ] Select the static runtime in the manifests. Delete the driver, the separate caches and each `#undef _DLL`.
- [ ] The check in `finish` finds no dynamic runtime, and the link prints no LNK4217.
