# Static Geist looks thinner on Metal

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/metal-text)`

Version `0.0.30` · Platforms macOS Metal · Status Observed ([#3504](https://github.com/anomalyco/blood/issues/3504))

## Root cause

The [native glyph atlas](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/mac/metal_mac.m#L2929) disables Core Graphics font smoothing for monochrome masks. This leaves lighter stems than Chromium at the same Geist and Menlo weights. On a 2× grayscale Core Graphics bitmap the same 13 pt Menlo sample covered 831 equivalent pixels with smoothing disabled and 1,106 with system smoothing allowed.

## Minimal repro

Run `python3 blood/scripts/visual_parity.py --scene kit-buttons kit-surfaces` on Retina. Compare Secondary and Delete in the Electron/Metal crops with desktop PWA/WebGPU at 2×.

## Proposed fix

Evaluate system smoothing and glyph-mask coverage in the Metal text backend at these weights and scales.

## Poracode workarounds

<!-- sites -->

- [`packages/shell_desktop/metal_text.c`](../../packages/shell_desktop/metal_text.c) — Allow system smoothing on the grayscale atlas without changing glyph advances.
- [`scripts/blood-cc`](../../scripts/blood-cc) — Restore system smoothing on the pinned Metal atlas, leaving the package cache untouched.

<!-- /sites -->

## Cleanup and verification

Remove the compile flag and its local Core Graphics adapter once the Metal backend respects the system smoothing setting. Compare the same kit captures and the editor in both themes. Keep the authored font weights, advances and caret geometry.
