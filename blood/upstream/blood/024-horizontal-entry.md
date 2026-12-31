# Add a horizontal offset to entry motion

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/horizontal-entry)`

Version `0.0.28` · Platforms Desktop and Wasm · Status API gap ([#13194](https://github.com/anomalyco/blood/issues/13194), sibling: [#8751](https://github.com/anomalyco/blood/issues/8751))

## Root cause

[`ui.Style`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/view.blood) can fade a node in and out and choose its curve. It has no entry or exit offset, so a side panel cannot travel along x while it fades.

## Minimal repro

Mount a 420-point panel with `fade_enter:true, fade_exit:true` and a curve. Its rectangle has the same x on every frame. The CSS reference moves from `translateX(16px)` to zero in the same time.

## Proposed fix

Add optional entry and exit offsets to `ui.Style`, applied as a paint transform by the compositor. Layout, hit testing and accessibility keep the settled rectangle. Reduced motion skips the offset.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/login_terminal.blood`](../../packages/ui_app/login_terminal.blood) — entry motion has no horizontal offset, so the panel fades in place.

<!-- /sites -->

## Cleanup and verification

Set the offset on the sign-in terminal panel. Capture the first, middle and settled frames on Metal, WebGPU and Canvas 2D, then repeat with reduced motion.
