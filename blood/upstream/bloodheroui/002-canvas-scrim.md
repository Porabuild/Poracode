# Translucent scrims dim tinted windows differently on Canvas

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/canvas-scrim)`

Version `0.2.0` · Platforms Wasm Canvas 2D · Status Confirmed gap

[`scripts/build_wasm.py`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/scripts/build_wasm.py#L1507)

## Root cause

The gallery overlay code compensates for linear-to-display conversion only if all three premultiplied components are exactly zero. A black CSS wash that the GPU has already resolved against a tinted opaque background can have nonzero components. A second canvas then composites it in display sRGB.

## Minimal repro

Paint a tinted opaque page, a 50% black full-screen scrim and an opaque foreground panel. Render the same frame through WebGPU and Canvas 2D. Compare the corner pixel to the CSS blend. Repeat with a colored translucent badge that must retain its tint.

## Proposed fix

Pass a typed backdrop role and the intended display-space opacity through the render ABI. Until then, limit the correction to a viewport-sized wash, recover attenuation over the opaque window and verify all three channels within half-float tolerance. Leave arbitrary translucent fills unchanged.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/browser/backdrop.js`](../../packages/app_web/browser/backdrop.js) — blackBackdrop recovers display-space opacity from the linear wash.
- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — render replaces the exact-black branch for the Canvas backdrop.

<!-- /sites -->

## Cleanup and verification

Remove the replacement around the zero-RGB test and the helper. Require [backdrop tests](../../tests/backdrop.test.mjs) and [GPU rendering](../../tests/hero-gpu.mjs) to agree in light and dark across a drawer and a modal.
