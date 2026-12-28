# Atlas and Canvas fallback do not preserve grapheme wrapping

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/paragraph-layout)`

Version `0.2.0` · Platforms Wasm WebGPU and Canvas 2D · Status API gap

[`gallery/browser/atlas.js`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/gallery/browser/atlas.js#L11) · [`scripts/build_wasm.py`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/scripts/build_wasm.py#L1627)

## Root cause

`paintLines` uses a whitespace heuristic and passes the available width to `fillText`. A long word, CJK string or error label may be squeezed into one line. The pinned control and editor path also needs the same line pitch for measuring and painting.

## Minimal repro

Constrain `one\ntwo`, `東京東京東京` and a long unbroken family emoji sequence to a 48px box. Compare the visual line count and last cluster in the atlas and Canvas fallbacks. Also test a cap-trimmed label with a tall hit target.

## Proposed fix

Supply shaped line breaks, baseline and overflow policy from the frame, or expose a shared paragraph painter. Use grapheme boundaries for elision, honor explicit newlines and cap trimming, and keep measured advances independent of the destination width.

## Patch exercise

The [patch](003-paragraph-layout.patch) uses the declared line height and whole graphemes for both horizontal and scaled painters. In [the atlas repro](atlas-repro.mjs), call `paintLines` at a 24px midpoint with a 20px line height, a 48px box and a forced newline. Verify baselines at 14 and 34. A three-cluster box with seven family emoji must show two lines, with the final emoji replaced by an ellipsis. Use `node blood/upstream/bloodheroui/atlas-repro.mjs <patched-checkout>` with patches 003 and 004 applied together.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/browser/text.js`](../../packages/app_web/browser/text.js) — paintLine and paintParagraph segment words and graphemes and elide overflow.
- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — render replaces the atlas and fallback paragraph painters together.
- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — render snaps centered control baselines to the CSS line box before device scaling.

<!-- /sites -->

## Cleanup and verification

Drop `paintParagraph` and the two call replacements when both backends match. Run [renderer tests](../../tests/hero-runtime.test.mjs) and [GPU rendering](../../tests/hero-gpu.mjs). Review the camera error, code line and thread title at DPR 2 and 3.
