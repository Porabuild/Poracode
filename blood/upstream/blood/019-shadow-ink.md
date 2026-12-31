# Let a rounded surface cast a colored contact shadow and an ambient shadow

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/shadow-ink)`

Version `0.0.28` · Platforms WebGPU, Canvas 2D and native UI · Status API gap ([#5379](https://github.com/anomalyco/blood/issues/5379))

## Root cause

[The style fields](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/slab/slab.blood#L404) specify a single shadow's displacement, blur and alpha. There is no independent color channel or second layer. The compact floating button has two CSS shadows. In light mode their nonzero blue channels make a black shadow with the same opacity slightly too dark.

## Minimal repro

Place a 44-point circular button on a light neutral background. Give it a 1-point downward offset, 3-point blur and 7% opacity. Add a 6-point downward offset, 18-point blur and 11% opacity to the same button. Both shadows use sRGB 15, 23, 42. A single `ui.Style` can neither express both profiles nor reproduce the channel ratios. The reference uses the actual `MobileCircleButton` in `kit-chrome/main`.

## Proposed fix

Allow a fixed maximum of two optional typed shadows per style. Each has an ink, offset and blur in logical pixels. Preserve the existing alpha-only form as a single black layer. Emit both layers back-to-front before the fill, multiply coverage into premultiplied RGBA once and apply the same clip and display scale in each renderer. Preserve the existing one-quad layout when unused. Include new fields in the style key, serialization and change detection. Check the versioned quad ABI on each backend before updating it.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/browser/app.css`](../../packages/app_web/browser/app.css) — Cast the original shadow stack behind the Blood-owned circle.
- [`packages/ui_app/panels.blood`](../../packages/ui_app/panels.blood) — Expose the glass owner to the browser compositor without inventing a second button.
- [`packages/ui_app/panels.blood`](../../packages/ui_app/panels.blood) — floating_shadow projects two measured CSS layers onto the alpha-only quad API.

<!-- /sites -->

## Cleanup and verification

Replace the neutral-alpha projection and remove the browser circle attribute, generated shadow properties and semantic box shadow with authored colors and both measured layers on the floating control itself. Run `node blood/scripts/extract-theme-tokens.mjs --check` and `python3 blood/scripts/visual_parity.py --scene kit-chrome --variant main --surface mobile-pwa --guard-kit`. Check the contact band and the long falloff against Chromium in light and dark on WebGPU and Canvas 2D, including disabled, hover and down states.
