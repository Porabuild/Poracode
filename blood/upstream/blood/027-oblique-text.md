# Slant text that has no italic face

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/oblique-text)`

Version `0.0.28` · Platforms Desktop and Wasm · Status API gap ([#13197](https://github.com/anomalyco/blood/issues/13197), related: [#2076](https://github.com/anomalyco/blood/issues/2076))

## Root cause

[`ui.Font`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/slab/slab.blood#L861) selects a face, size and weight. It has no slant. Browsers synthesize an oblique for a family without an italic, such as Geist.

## Minimal repro

Draw `Thought` with the regular face next to the same word in Chromium with `font-style: italic`. The Blood glyphs are upright.

## Proposed fix

Add an oblique flag to `ui.Font`. Use an italic face when the family has one and otherwise shear the outlines by 14 degrees before rasterization. Include the flag in atlas and advance cache keys.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/editor_surface.blood`](../../packages/ui_app/editor_surface.blood) — Use the slanted face only for the replaceable tab, including while inactive.
- [`packages/ui_app/note_view.blood`](../../packages/ui_app/note_view.blood) — note_marker stays upright until fonts can be slanted.
- [`packages/ui_app/thought_row.blood`](../../packages/ui_app/thought_row.blood) — thought_row stays upright until fonts can be slanted.
- [`scripts/desktop_fonts.py`](../../scripts/desktop_fonts.py) — Stage an oblique Geist Medium for replaceable editor tabs.

<!-- /sites -->

## Cleanup and verification

Set the flag on thought titles, their previews and Markdown emphasis. Compare advances and overhang with the reference at 1x and 2x.
