# Include tracking in retained text layout identity

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/atlas-tracking)`

Version `0.2.0` · Platforms WebGPU · Status API gap

## Root cause

[`unchanged`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/gallery/browser/atlas.js#L58) does not compare letter spacing. Once a client reads [indexed run features](../blood/017-web-tracking.md), two frames with the same text and rectangle can still require different glyph positions.

## Minimal repro

Run `node blood/upstream/bloodheroui/atlas-tracking.mjs PATH_TO_BLOODHEROUI`. The [repro](atlas-tracking.mjs) changes only the tracking of a retained text run. The old layout incorrectly reports a cache hit on the first change.

## Proposed fix

[016](016-atlas-tracking.patch) adds the parsed value to the atlas key. The regular paint callback reads it from the same run for all three rendering paths.

## Poracode workarounds

<!-- sites -->

- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — invalidate the retained atlas for a spacing-only change.

<!-- /sites -->

## Cleanup and verification

Verify the repro on the pinned sources with the patch. A tracking-only change must repaint once and a second identical frame must remain cached. Retire the local cache invalidation when the upstream browser adapter accepts the new field and rerun `kit-overlays` and `kit-chrome`.
