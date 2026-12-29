# Composite a translucent icon once

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/icon-opacity)`

Version `0.2.0` · Platforms Desktop and Wasm · Status Confirmed bug

## Root cause

[emit_path_rotated](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/display/icon.blood#L32) emits each line, curve and arc as a separate round-capped stroke. Per-segment source-over repeats the alpha at every overlap. Two half-transparent strokes produce 75% coverage at their intersection. The canvas has no isolated group operation, as shown in [the engine report](../blood/015-canvas-groups.md).

## Minimal repro

Draw Plus and Sparkles in `rgba(255,255,255,0.5)` on a uniform dark row. Compare a solid arm with the crossing. Repeat on a transparent surface and composite the completed coverage over a gradient. Use the paired icon strip with SVG group opacity as the reference. The Add folder sample is opaque, so its independent fractional raster rounding is outside this repro.

## Proposed fix

[015](015-icon-opacity.patch) builds on [014](014-icon-strokes.patch). The fast path resolves authored ink once on a known opaque surface. An explicit ground handles button slots whose background is painted by a sibling. For nonuniform imagery, pre-render the composed mask with `raster_icon` at the target device extent, upload it once, pass the matching `IconTile`, and evict with the owning texture cache. Test the name, rotation, tint and stroke width before reusing a tile. The pure paint context still needs the [engine extension](../blood/015-canvas-groups.md) on an unknown backdrop without a prepared tile.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/button_controls.blood`](../../packages/ui_app/button_controls.blood) — grouped_ink composites the authored icon tint once on the current solid surface.

<!-- /sites -->

## Cleanup and verification

Run [the combined repro](icon-repro.blood) as in 014. Verify that the 2× and 3× raster crosses match the arm alpha and that opaque rows emit solid vector ink. Replace `grouped_ink` and the local backdrop inference with the public API when it can cover both solid and transparent hosts. Check the icon and button fixtures on all backends.
