# Add a phased opacity envelope for retained strokes

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/stroke-envelope)`

Version `0.0.30` · Platforms Desktop and Wasm · Status API gap ([#13192](https://github.com/anomalyco/blood/issues/13192))

## Root cause

[`ui.canvas.drifted`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/canvas.blood#L644) uses one cosine wave for every stroke of a given period. It begins at full opacity and has no hold, phase or easing controls. Two checks animated with the same period brighten together. A local timestamp read only during `View.canvas` construction would freeze on paint-only frames.

## Minimal repro

Draw two checks with `Drift.Breathe { period_ns:2200000000, low:0.0 }`. Inspect the frame at 30% of the cycle. Both checks have the same opacity. For the staggered effect the first should be fully visible while the second is absent. A breathing terminal cursor also needs an initial low value.

## Proposed fix

[The patch](018-stroke-envelope.patch) adds an opt-in envelope to `Drift`. Use the existing motion easing library, an origin and normalized rise and fall intervals. Preserve other drift modes. Include [the guarded test](stroke-envelope.blood) as `pkg/ui/stroke_envelope_tests.blood`. Run `blood test --guard -k "envelope proposal"` against the patched sources. The test checks a shared origin, staggered layers, a repeat, invalid windows and premultiplied RGBA.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/indicator_clock.blood`](../../packages/ui_app/indicator_clock.blood) — advance_indicators samples phased ink on paint-only frames until Drift supports an envelope.

<!-- /sites -->

## Cleanup and verification

Replace the phase sampler and identity drift with `Envelope` on each animated stroke. Remove its calls from desktop, Quick Composer and the Web frame generator, regenerate the adapter and repeat the timing, repaint, reduced-motion and idle guards. Compare `kit-chrome/indicators` across Metal, WebGPU and Canvas 2D.
