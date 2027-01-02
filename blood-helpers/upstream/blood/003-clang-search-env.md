# The search environment of Clang is removed

- **Upstream:** `anomalyco/blood@v0.0.30`
- **Platforms:** Linux (musl)
- **State:** Seen with 0.0.23. `0.0.28` passes `LIBRARY_PATH` through. On `0.0.30`, a macOS proxy build still hides `C_INCLUDE_PATH` and `CPATH` from Clang. Not retested on Linux musl.
- **Tracking:** [#10651](https://github.com/anomalyco/blood/issues/10651) (open duplicate; `LIBRARY_PATH` now passes through in `0.0.28`, `CPATH`/search-env still tracked)
- **Tag:** `UPSTREAM(blood/clang-search-env)`

## Cause

Blood clears `C_INCLUDE_PATH`, `LIBRARY_PATH` and similar variables, so a static C prefix outside the workspace cannot be passed to the compiler and its dependency scan.

## Repro

On Linux, build a package whose C source includes a header that exists only in `$PREFIX/include`, with `C_INCLUDE_PATH=$PREFIX/include`. The header is not found.

## Proposed fix

Accept a declared external C prefix for a target and add its contents to the cache key.

## Workaround

- `scripts/linux_release.py`: `prepare` writes a compiler wrapper that adds the absolute include and library folders.

## Removal

- [ ] Build all portable helpers on Linux x64 and arm64 without the wrapper.
- [ ] `linux_release.linkage` reports static images, and both handshakes match.
