# Honor indexed text tracking in the browser

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/web-tracking)`

Version `0.0.28` · Platforms WebGPU and Canvas 2D · Status Confirmed gap ([#13178](https://github.com/anomalyco/blood/issues/13178))

## Root cause

[`Font.run_style`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/slab/slab.blood#L879) packs the signed spacing and tabular digits flag into indexed text runs. [`readRuns`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/js/render.js#L1327) keeps only the low byte of that word. The browser loses the authored tracking for sheet headings and uppercase section labels.

## Minimal repro

Run `node blood/upstream/blood/web-tracking.mjs PATH_TO_BLOOD/pkg/ui/web/js`. The unmodified decoder returns no spacing for a 15pt face with −0.01em tracking. See [the fixture](web-tracking.mjs) for both signs, a tabular face, non-unit scale and a legacy run.

The same run has no exposed OpenType numeric feature. A 10px medium Geist “1” advances 4.06px by default, while the actual renderer’s tabular “1” advances 6.12px. A right-aligned signed diff count therefore shifts by about two CSS pixels.

## Proposed fix

[017](017-web-tracking.patch) decodes both ranges of the magnitude, applies the sign and font scale and sets Canvas letter spacing within the saved run state. Keep the existing band flags and pitch distinct. Retained atlases need the [companion key change](../bloodheroui/016-atlas-tracking.md).

Carry the decoded tabular flag to the font resolver and text atlas key. Use a matching face with `tnum` enabled for both measurement and paint. The host can register a face alias for Canvas 2D and the atlas. An ordinary custom face must retain its own widths.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/browser/text.js`](../../packages/app_web/browser/text.js) — measure, wrap and draw with the same signed CSS tracking inside paintRun's saved context.
- [`packages/app_web/browser/themes.js`](../../packages/app_web/browser/themes.js) — tabularStack uses the same feature for browser measurements, atlas and Canvas.
- [`packages/ui_app/glyph_table.blood`](../../packages/ui_app/glyph_table.blood) — install_tabular receives the actual digit advances for the current host fonts.
- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — the indexed text run carries spacing in the feature word above its band.

<!-- /sites -->

## Cleanup and verification

Rerun the repro and the settings and sheet fixtures with both browser renderers. Remove the local run decoder and painting override once Blood supplies them. The original styles and glyph-table measurement still need the generated tracking value.
