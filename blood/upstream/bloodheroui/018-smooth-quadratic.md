# Compile smooth quadratic SVG path segments

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/smooth-quadratic)`

Version `0.2.0` · Platforms Desktop and Wasm · Status Confirmed bug

## Root cause

The [SVG compiler](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/scripts/sync_lucide.py#L71) accepts Q but omits T and t. The Flame and Waves paths in the current renderer exercise the missing operation. The control point for T reflects a preceding Q or T around its endpoint. A cubic control point must never carry into a quadratic reflection.

## Minimal repro

Evaluate `list(path_commands('M1 2 Q3 4 5 6 t4 4 T13 14'))`. Stock raises `KeyError: T`. The two reflected controls should be `(7,8)` and `(11,12)`. Repeat after a line or cubic and confirm the first smooth control equals its start point.

## Proposed fix

[018](018-smooth-quadratic.patch) tracks the last quadratic control separately, resolves relative and absolute endpoints, and resets the reflection at every other verb. The output format remains unchanged.

## Poracode workarounds

<!-- sites -->

- [`scripts/icons.py`](../../scripts/icons.py) — compile Flame and Waves with the reviewed T/t extension in a temporary directory.

<!-- /sites -->

## Cleanup and verification

Run the upstream compiler on the original assets and compare the generated table byte-for-byte, then apply 017. Remove the temporary build-time extension from `icons.py` after reviewing the upstream helper hash. Recheck the new cases in `blood/tests/icons_test.py` and regenerate all imported symbols.
