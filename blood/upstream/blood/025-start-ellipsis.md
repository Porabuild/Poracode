# Shorten single-line text from its start

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/start-ellipsis)`

Version `0.0.30` · Platforms Desktop and Wasm · Status API gap ([#13195](https://github.com/anomalyco/blood/issues/13195), related: [#8549](https://github.com/anomalyco/blood/issues/8549))

## Root cause

[`View.text_box`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/view.blood) shortens an overflowing line at the end. File paths need the opposite: the last folders stay visible and the ellipsis comes first.

## Minimal repro

Draw `src/renderer/components/thread` in an 80-point text box. The visible part is the beginning. The CSS reference shows the end of the path after an ellipsis.

## Proposed fix

Add an ellipsis position to `ui.Style` with `End` as the default and `Start` as an option. Cut on grapheme boundaries in the shaper so the measured and painted text agree.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/call_view.blood`](../../packages/ui_app/call_view.blood) — path_tail measures cells until text boxes can shorten from the start.

<!-- /sites -->

## Cleanup and verification

Remove `path_tail` and pass the whole path. Check wide characters, combining marks, a path that fits exactly and a one-cell box, then compare the call rows with the reference.
