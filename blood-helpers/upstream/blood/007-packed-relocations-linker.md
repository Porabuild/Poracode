# The default linker ignores packed relocations

- **Upstream:** `anomalyco/blood@v0.0.30`
- **Platforms:** Linux (glibc)
- **State:** Seen with 0.0.23 on Ubuntu 24.04 and reproduced on 0.0.28. Not retested on 0.0.30, which needs Linux.
- **Tracking:** [#13189](https://github.com/anomalyco/blood/issues/13189) (filed under `SDSLeon`, reproduced on `0.0.28`). Labelled `needs-retest` upstream.
- **Tag:** `UPSTREAM(blood/packed-relocations-linker)`

## Cause

Blood asks for packed relative relocations. The default linker of Ubuntu ignored the option.

## Repro

On Ubuntu 24.04, build `execd.main` with plain `clang` and with `clang -fuse-ld=lld`, then compare `readelf -d` for `RELR`.

## Proposed fix

Detect the linker and pass its own spelling, or report an error when it does not support the option.

## Workaround

- `scripts/build-blood-helpers.py`: `build` wraps Clang with `-fuse-ld=lld`.

## Removal

- [ ] Build the executor without the wrapper on Linux x64 and arm64.
- [ ] `readelf -d` shows `RELR`, and both handshakes match.
