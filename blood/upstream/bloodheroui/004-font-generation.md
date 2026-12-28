# Family changes can reuse stale atlas ink

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/font-generation)`

Version `0.2.0` · Platforms Wasm WebGPU and Canvas 2D · Status Confirmed gap

[`gallery/browser/atlas.js`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/gallery/browser/atlas.js) · [`scripts/build_wasm.py`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/scripts/build_wasm.py#L1349)

## Root cause

The atlas reuses glyph cells keyed by face slots. A user can change the CSS family while keeping the same face numbers, text and rectangles. The browser host also starts with fixed CSS face definitions.

## Minimal repro

Paint the same short text twice at the same rectangle and face id, switching its family between two installed fonts with different glyph shapes. Keep scale and color constant. Inspect the glyph cells in the second frame.

## Proposed fix

Make the font resolver and its generation explicit inputs to both painters. Invalidate retained glyphs and measurements once per family or font-readiness change, including the terminal slot. Preserve idle reuse.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/browser/themes.js`](../../packages/app_web/browser/themes.js) — faceStack resolves dynamic CSS families for the pinned face ids.
- [`packages/ui_app/appearance_theme.blood`](../../packages/ui_app/appearance_theme.blood) — bind_families remaps default faces on declared text to the configured slots.
- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — render compares UI, code and terminal families before preparing the atlas.

<!-- /sites -->

## Cleanup and verification

Remove the faceStack substitutions and manual `text.plan.invalidate` checks once the host accepts an explicit resolver and generation. Run [font-access](../../tests/font-access.test.mjs), [terminal measurement](../../tests/terminal-measure.test.mjs) and [the GPU test](../../tests/hero-gpu.mjs).
