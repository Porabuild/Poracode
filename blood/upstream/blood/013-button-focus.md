# Focus-visible and pointer press share the same paint slot

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/button-focus)`

Version `0.0.30` · Platforms Native GPU and Wasm · Status API gap ([#13191](https://github.com/anomalyco/blood/issues/13191))

## Root cause

[`pick_state_color`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/gpu/encode.blood#L27) treats `PRESS | FOCUS` as one state. The focus-visible filter removes mouse focus after release, but moving focus with Tab still picks the pressed background. This differs from a button with an inset keyboard ring and a momentary pressed fill.

## Minimal repro

Create a button with an opaque background, a distinct `pressed_bg` and `focus_for` pointing to its own id. Send Tab with no pointer event, then send a separate pointer down. Sample the center of the button away from its text. On the dark primary case at 1280×800 the keyboard state repainted over 35,000 pixels at 2× and used the same fill as pointer down. The renderer's focus ring repainted about 2,300 pixels.

## Proposed fix

Expose an opt-in focus treatment in `ui.Style`. Keep the current pressed-paint fallback as the default. Allow an inset outline or separate `focus_bg`, `focus_border` and `focus_color`. Prefer physical press over visible keyboard focus and omit both on disabled buttons. Track all fields in style interning and retained paint invalidation. Exercise the same input sequence on native, WebGPU and Canvas 2D and keep a focus change allocation-free.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/surface.blood`](../../packages/app_web/surface.blood) — navigation and app buttons paint keyboard focus rings via pressed_border without focus_anchor.
- [`packages/ui_app/button_controls.blood`](../../packages/ui_app/button_controls.blood) — app_button distinguishes keyboard focus from a held pointer in the shared pressed paint slot.
- [`packages/ui_app/controls.blood`](../../packages/ui_app/controls.blood) — navigation controls keep their rest fill under an inset keyboard ring while the pointer uses the pressed fill.

<!-- /sites -->

## Cleanup and verification

Remove the keyboard-only border substitution in the shared button adapter when the independent keyboard state ships. Keep real pointer press/release and cancellation. Run the isolated button kit in both themes and verify the hover, down, Tab and click-after images including the inside perimeter.
