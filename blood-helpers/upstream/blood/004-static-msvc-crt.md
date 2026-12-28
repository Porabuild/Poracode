# The static MSVC runtime cannot be selected

- **Upstream:** `anomalyco/blood@v0.0.25`
- **Platforms:** Windows
- **State:** The 0.0.25 compiler still contains the DLL flags. Not retested without the override.
- **Tag:** `UPSTREAM(blood/static-msvc-crt)`

## Cause

Blood passes `-fms-runtime-lib=dll` and links `msvcrt`, `vcruntime` and `ucrt`. The helpers must run without the Visual C++ redistributable. `_DLL` also makes the C headers declare imports that a static runtime does not have (LNK4217). The override is not part of the C object cache key.

## Repro

On Windows, build any package with a C source and run `dumpbin /DEPENDENTS`. The image imports `vcruntime140.dll` or `api-ms-win-crt-*`.

## Proposed fix

Add a static CRT option to the Windows link settings that selects the flags and libraries and is part of the cache key.

## Workaround

- `scripts/windows_release.py`: `configure` rewrites the flags through `CCC_OVERRIDE_OPTIONS` and uses its own caches.
- The tagged C sources and headers have `#undef _DLL`.

## Removal

- [ ] Select the static runtime in the manifests. Delete the override, the separate caches and each `#undef _DLL`.
- [ ] The check in `finish` finds no dynamic runtime, and the link prints no LNK4217.
