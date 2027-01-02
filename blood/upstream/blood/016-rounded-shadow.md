# Avoid dark corners on wide soft shadows

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/rounded-shadow)`

Version `0.0.30` · Platforms Metal and WebGPU reproduced, shared WGSL, HLSL and GLSL sources · Status Proposed ([#8699](https://github.com/anomalyco/blood/issues/8699), [comment](https://github.com/anomalyco/blood/issues/8699#issuecomment-8235240467))

## Root cause

[`shadow_rounded_box`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/mac/shaders.metal.inc#L133) integrates both ends of each axis on a sharp box. Its rounded branch approximates a single infinite edge from the nearest distance. The approximation breaks down when the shadow standard deviation is large relative to the radius or the panel height. The WGSL version also supplies the browser shader.

## Minimal repro

Place a 256×60, radius 8 card over a neutral light surface. Use a black shadow with blur 60, vertical offset 20 and CSS alpha 0.20. Repeat with radius zero. On the light Retina hover card at 2×, one point below the card and ten points inside the right edge, the rounded Metal shadow produced red 217 against Chromium's 227. At the horizontal center the values were 211 and 214. See `kit-overlays/hover/electron/light/1280x800/metal` and the [numerical repro](rounded-shadow.py).

## Proposed fix

[016](016-rounded-shadow.patch) blends continuously from the local corner formula to the separable Gaussian integral as the standard deviation rises from one to two corner radii. Tiny blurs retain the existing kernel. For the sample geometry the omitted corner area bounds the error of the rectangular integral to less than one percentage point of coverage. The patch changes four shader sources. Regenerate platform shader binaries and headers with the upstream toolchain before distributing it.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/panels.blood`](../../packages/ui_app/panels.blood) — detach the wide kernel on nonblocking floating layers.

<!-- /sites -->

## Cleanup and verification

The patch applied to all four sources. The Metal runtime compiled 16 shader entry points and Chromium reported no WGSL compilation messages. HLSL and GLSL still require their platform toolchains. Run `python3 blood/upstream/blood/rounded-shadow.py` and the upstream shader checks. Compare small and large cards, asymmetric corners, animated blur and backdrop clipping on every GPU backend. Remove the separate caster once the original rounded shape passes `python3 blood/scripts/visual_parity.py --scene kit-overlays --variant menu hover` in both schemes. Keep the dialog's input barrier and the outside click target independent of painting.
