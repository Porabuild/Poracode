# Blur only the rounded overlay on WebGPU and Canvas

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/local-frost)`

Version `0.2.0` · Platforms WebGPU and Canvas 2D · Status API gap

## Root cause

[`frostOpacity`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/gallery/browser/frost.js#L6) recognizes only unrounded full-screen quads. This protects the page from an accidental global blur. The adapter has no local material path for a rounded tooltip marked with `ui.Style.frost`. Overlapping text stays sharp behind the translucent overlay.

## Minimal repro

Draw a bright label over a dark background, then a 32pt high rounded overlay over half the label. Give the panel `overlay:true`, `frost:1.0`, a translucent fill and no border. Compare the two halves. Only the covered half should soften. Repeat after moving the panel and removing it.

In the desktop PWA kit, move onto New thread for 400 ms. The background type is visible through the top of the panel. In the 2× dark WebGPU pair from `tmp/blood/chrome-20.log`, the covered white strokes had mean red 32.05 in Wasm and 23.56 in Chromium.

## Proposed fix

Apply [the patch](021-local-frost.patch) after [002](002-canvas-scrim.patch). The existing validated quad pass reports local material bounds. A pointer-transparent layer between the base and overlay canvases applies a CSS backdrop filter only to those rectangles. Layers belong to their overlay, follow animation opacity, and release on close or renderer disposal. Expose `--blood-local-frost` for the application’s CSS filter. Preserve the existing full-viewport material.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/browser/local-frost.js`](../../packages/app_web/browser/local-frost.js) — keep each local blur between the base and overlay canvases.
- [`packages/ui_app/panels.blood`](../../packages/ui_app/panels.blood) — request an actual bounded material behind the translucent hint.
- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — carry rounded overlay materials through the ordinary quad validation pass.

<!-- /sites -->

## Cleanup and verification

After upgrading the adapter, remove the extra scan fields, local plane helper and CSS selector. Supply the generated popover filter to the released adapter and keep the material request on the shared tooltip. Run `python3 blood/upstream/exercise_hero.py`, `node --test --test-concurrency=1 blood/tests/kit/local-frost.test.mjs` and `python3 blood/scripts/visual_parity.py --scene kit-chrome --variant main --guard-kit`. Recheck pointer and Tab order, underlying text, backdrop bounds and dismissal on WebGPU and Canvas.
