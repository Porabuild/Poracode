# Preserve translucent panel colors on a split WebGPU overlay

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/web-frost-alpha)`

Version `0.2.0` · Platforms WebGPU with a separate transparent overlay · Status Reproduced

## Root cause

[`gpu_text` in the Wasm builder](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/scripts/build_wasm.py#L1233) draws both planes through an sRGB texture view. The [quad shader](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/linux/shaders.wgsl.inc#L378) emits premultiplied linear channels. That works over an opaque page. On a transparent overlay the browser expects premultiplied **display** channels. Encoding `linear × opacity` can exceed the channel's opacity and clip light colors to white. A black scrim hides this error.

## Minimal repro

Draw a light rounded panel with `frost:1.0`, translucent overlay fill and no border above a page with a dark label. Render the overlay to a separate premultiplied WebGPU canvas and compare a clear corner inside the tint with Canvas 2D. In the 1280×800 light desktop PWA Home tooltip at 2×, physical pixel (111,70) was `#ffffff` in WebGPU and `#fafbfc` in both Chromium and Canvas 2D. The source pair is in `tmp/blood/full22/kit-chrome/main/desktop-pwa/light/1280x800/webgpu/states/{ref,blood}/rail-home/hint.png`.

## Proposed fix

Apply the [adapter proposal](022-web-frost-alpha.patch) after [local frost](021-local-frost.md). Pass the actual plane choice to the GPU through a private browser uniform. For a frosted overlay rectangle, convert the straight tint to sRGB, multiply by opacity and coverage, then decode once before the target encodes. When a detached drop-shadow caster draws behind a translucent rounded frosted overlay on the split overlay plane, punch out the destination inside the rounded rectangle first (WebGPU `vibrancy_fs` with `zero / one-minus-src-alpha`, Canvas 2D `destination-out`) so interior shadow alpha cannot bleed into the translucent tint and darken it (matching CSS `box-shadow`). This keeps the original draw order, texture count, frame ABI and single uniform upload. Native, unsplit, full-screen and ordinary opaque fills remain unchanged.

## Poracode workarounds

<!-- sites -->

- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — premultiply the panel tint in display space on a separate browser plane.

<!-- /sites -->

## Cleanup and verification

After adoption remove the local shader and plane adapters and copy the upstream web shader in both builders. Run `python3 blood/upstream/exercise_hero.py`, `python3 blood/scripts/build.py all`, `python3 blood/tests/hero_runtime_test.py` and `python3 blood/scripts/visual_parity.py --scene kit-chrome --variant main --guard-kit`. Inspect the delayed Home, Search and Settings backgrounds on both web backends in both themes. Reopen a dialog after dismissal to catch stale plane flags.
