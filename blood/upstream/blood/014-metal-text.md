# Static Geist looks thinner on Metal

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/metal-text)`

Version `0.0.28` · Platforms macOS Metal · Status Observed ([#3504](https://github.com/anomalyco/blood/issues/3504))

## Root cause

The [native glyph atlas](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/mac/metal_mac.m#L2929) disables Core Graphics font smoothing for monochrome masks. This is a plausible contributor to lighter stems than Chromium at the same Geist 400 and 500 weights.

## Minimal repro

Run `python3 blood/scripts/visual_parity.py --scene kit-buttons kit-surfaces` on Retina. Compare Secondary and Delete in the Electron/Metal crops with desktop PWA/WebGPU at 2×.

## Proposed fix

Evaluate system smoothing and glyph-mask coverage in the Metal text backend at these weights and scales.

## Poracode workarounds

<!-- sites -->

- [`scripts/desktop_fonts.py`](../../scripts/desktop_fonts.py) — Keep the authored weights while the Metal atlas renders slightly thinner stems.

<!-- /sites -->

## Cleanup and verification

No synthetic weights or offsets. Recheck the same captures after an engine update and retire the observation when the difference disappears.
