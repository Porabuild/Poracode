# Sweep a highlight across running text

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/text-shimmer)`

Version `0.0.30` · Platforms Desktop and Wasm · Status API gap ([#13196](https://github.com/anomalyco/blood/issues/13196))

## Root cause

[`ui.Style`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/view.blood) gives a text run one flat color. Drift applies to canvas strokes and leaves glyph runs unchanged, so a moving highlight would need a new view on every frame.

## Minimal repro

Draw a label with the muted ink and ask for a highlight that crosses it every 2.2 seconds without rebuilding the view. No style field or canvas command can do it.

## Proposed fix

Add an optional sweep to the text style: a second ink, a period and a band width. Evaluate it in the glyph shader from the frame clock. Reduced motion keeps the flat ink. A scene without a sweep must stay idle.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/call_view.blood`](../../packages/ui_app/call_view.blood) — call_line shows a running call with still ink until text can sweep a highlight.

<!-- /sites -->

## Cleanup and verification

Set the sweep on the prefix of a running call and on `Thinking`. Verify zero allocations and no layout on sweep frames, a still image with reduced motion and an idle scene after completion.
