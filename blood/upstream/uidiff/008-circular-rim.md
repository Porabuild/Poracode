# Round button rims get confused with the fill when the shadow changes

[Porabuild/uidiff](https://github.com/Porabuild/uidiff/tree/dd06c0fdba94f2529889f454a2ba2f91ae4ce4aa) · `UPSTREAM(uidiff/circular-rim)`

Version `1.0.4` · Platforms Chromium Canvas 2D and CLI on macOS · Status Verified proposal

## Root cause

[`sample_control_colors`](https://github.com/Porabuild/uidiff/blob/dd06c0fdba94f2529889f454a2ba2f91ae4ce4aa/src/inspect.blood#L571) samples the bounding box perimeter with a fixed corner exclusion. On a circle almost all of the perimeter lies outside the button. The exterior shadow can dominate both the winning color and [the ring background estimate](https://github.com/Porabuild/uidiff/blob/dd06c0fdba94f2529889f454a2ba2f91ae4ce4aa/src/diff.blood#L1182). A color with less than 45% coverage gets discarded and the fill is reported as the border.

## Minimal repro

Use a light 390 × 844 viewport at 3×. Render a 44 × 44 round Search button at CSS (11.1875, 788) with a 1px solid translucent border, light fill and two soft shadows. Compare against the same circle at (11.2, 788) with a neutral shadow approximation. Run `uidiff tokens reference.png blood.png --ref-tree reference.json --after-tree blood.json --scale 3 --out audit --fail-on color`. The original `kit-chrome/main` light pair reported `#e9eaec` → `#fafafb` and ΔE 4.86 on Search. The measured candidate rim at all four axes was `#e9e9ea`. The largest reference difference at any axis was one channel step. The reported candidate color belongs to the inner surface.

## Proposed fix

Sample short strips normal to the visible contour. Use either an optional declared radius or the inward transition at each axis to infer a rounded outline. Test at half a CSS pixel and at the first device pixel inside. Compare the candidate border to both the local fill and the adjacent exterior. Report a genuinely missing border separately from an inconclusive edge. Include paired cases for identical glass rings with different shadows and a removed ring with unchanged shadow at 1×, 2× and 3×.

[The local proposal](008-circular-rim.patch) measures eight radial normals on square controls. It requires a coherent stroke on three axes, two diagonals and at least six samples overall, with a matching interior on each. It leaves the straight-edge path intact. On the pinned checkout, the synthetic test failed without the change. With the proposal, `blood test --guard -k tokens` passed 8/8 including removed and recolored borders. The original 3× pair then reported eight controls and zero color findings. The installed CLI remains unchanged.

## Poracode workarounds

<!-- sites -->

- [`tests/kit/circle-ink.mjs`](../../tests/kit/circle-ink.mjs) — Inspect each axis of a round button independently of its exterior shadow.

<!-- /sites -->

## Cleanup and verification

Run the two cases through the candidate CLI and verify the four axis samples in the compact light and dark chrome receipts. Remove the additional axis checks once upstream catches the missing ring and leaves the identical rim unflagged. Keep the unmodified token gate throughout.
