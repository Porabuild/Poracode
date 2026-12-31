# Wasm frame API fixes text measurement to OutlineText

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/web-metrics)`

Version `0.0.28` · Platforms wasm32 · Status API gap ([#2814](https://github.com/anomalyco/blood/issues/2814))

[`pkg/ui/web/surface.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/surface.blood#L526) · [`pkg/ui/step.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/step.blood#L1114)

## Root cause

`ui.Scene.step_with` accepts a `TextSystem`. Both public `ui.web.Surface` step methods construct `ui.OutlineText {}` and the frame finalizer is private. A caller with native font metrics has to specialize the event and projection path to use them.

## Minimal repro

Render the strings `iiii` and `WWWW` in equal-width fields with a metric provider that returns distinct advances. Supply that provider to the native step, then try the same signature on `Surface.step_with`. There is no text argument. Check line boxes, selection and pointer hit locations.

## Proposed fix

Expose a generic `step_with_text` with the same dispatch, disposal and header handling. Preserve the existing entry point as the OutlineText default. Extend the non-closure convenience method in the same way once the generic path is qualified.

[Proposed patch](002-web-metrics.patch)

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/surface.blood`](../../packages/app_web/surface.blood) — relayout enters the specialized frame path to retain device text metrics.
- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — frame_source specializes the pinned step with the shared metrics.

<!-- /sites -->

## Cleanup and verification

Remove the specialized step bodies from [the generator](../../scripts/hero_runtime.py) after the public projection also handles the required custom controls. Regenerate the frame. Run [frame reuse](../../tests/hero-frames.test.mjs), [terminal measurement](../../tests/terminal-measure.test.mjs) and [GPU rendering](../../tests/hero-gpu.mjs). Verify one layout and no wakeup for an unchanged frame.
