# PNG capture retains Metal premultiplication

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/metal-png)`

Version `0.2.0` · Platforms macOS Metal · Status Confirmed seam

[`packages/headless/pixels.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/headless/pixels.blood#L18)

## Root cause

`hero.capture.read_pixels` calls `swizzle` to convert BGRA to RGBA. The pinned Metal readback is display-encoded after linear multiplication by alpha. Swapping channels alone leaves premultiplication in an image saved as straight alpha. Opaque samples do not reveal the defect.

## Minimal repro

Render a translucent colored quad over clear pixels. Capture it through `hero.capture` and compare a texel with the native PNG path in [metal_mac.m](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/mac/metal_mac.m#L7086). Verify the same value again after composition over white.

## Proposed fix

Expose the source encoding as a typed property. Decode sRGB to linear, divide by alpha, clamp and re-encode for this readback path only. Define fully transparent and opaque behavior. Test byte parity with the native float32 implementation.

## Poracode workarounds

<!-- sites -->

- [`tests/metal-capture.mjs`](../../tests/metal-capture.mjs) — encodeMetalCapture converts the Metal readback to a straight-alpha PNG.
- [`tests/quick-capture.mjs`](../../tests/quick-capture.mjs) — Quick Composer normalizes a translucent capture before inspecting it.
- [`tests/visual.mjs`](../../tests/visual.mjs) — nativeCapture normalizes Metal files before comparing them to Chromium.

<!-- /sites -->

## Cleanup and verification

Remove the extra correction on Darwin after comparing raw and normalized output in [metal-capture.test.mjs](../../tests/metal-capture.test.mjs). Recheck Quick Composer and translucent sidebars. Prevent double conversion on other backends.
