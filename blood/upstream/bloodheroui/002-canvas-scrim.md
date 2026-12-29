# Translucent scrims dim tinted windows differently on Canvas

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/canvas-scrim)`

Version `0.2.0` · Platforms Wasm Canvas 2D and WebGPU · Status Reproduced

[`scripts/build_wasm.py`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/scripts/build_wasm.py#L1507)

## Root cause

The panel calls `for_blend` before the browser chooses an output plane. A separate overlay canvas composites over the document in display sRGB. Reversing the GPU transform from its final RGB values loses precision because `ui.Color.over_srgb` rounds to whole bytes. The exact-black branch misses tinted grounds entirely. In the dark drawer probe the ground was [11,11,17] and the rounded output [5,5,8]. Inferring the wash from the brightest channel gave 135/255 opacity instead of 128/255.

Tooltips may cross both a blank panel and high-contrast ink. Flattening their color over the panel loses the text behind the glass. The browser can retain the original display-space alpha. The native adapter fits one linear-light wash to the two CSS reference colors while waiting for a display-space blend option.

## Minimal repro

Paint a tinted opaque page, a 50% black full-screen scrim and an opaque foreground panel. Render the same frame through WebGPU and Canvas 2D. Compare the corner pixel to the CSS blend. Repeat with a colored translucent badge that must retain its tint.

## Proposed fix

Allow the panel to retain its authored display-space opacity when a browser renderer owns an overlay plane. Split dialogs onto that plane even without an underlying editor. Paint the supplied RGBA unchanged on Canvas. Keep the existing linear compositing path for native single-target rendering.

An elevated menu can also reach the single linear WebGPU buffer without a modal or an underlying editor. A light hover card then yields red 229 one point below its lower edge, compared with Chromium’s 214. Track nonzero rectangle shadows during the validated quad scan and request the same display-space overlay plane for those frames. The original effect remains on the base plane when there is no shadow.

## Patch exercise

The [patch](002-canvas-scrim.patch) adds `Panel.display_scrim`. Set it for the renderer that owns the browser overlay, set `frame.displayScrim = frame.modal` on the corresponding browser frame and let the browser composite the supplied alpha. Keep both options off on single-target native frames. In a split viewport, set the ground to [11,11,17] and a black wash to 128/255. The isolated overlay must contain [0,0,0,128]. Open a dialog without an editor underneath it on [236,236,239]. Check the backdrop near [118,118,119] rather than a linear-light [173,173,175].

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/dialog_controls.blood`](../../packages/ui_app/dialog_controls.blood) — tooltip_paint preserves a translucent overlay over text as well as over uniform panels.
- [`packages/ui_app/panels.blood`](../../packages/ui_app/panels.blood) — browser_backdrop preserves CSS opacity until the overlay target is selected.
- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — also preserve authored display-space opacity for floating shadows without a modal.
- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — render preserves the authored alpha on separate WebGPU and Canvas overlay planes.

<!-- /sites -->

## Cleanup and verification

Remove the split-plane replacements and the shared browser backdrop helper. Require [Canvas tests](../../tests/backdrop.test.mjs) and [GPU rendering](../../tests/backdrop-gpu.mjs) to agree in light and dark across a drawer and a modal. The browser frame signals a dialog through `frame.modal`. Its controls contain only interactive leaves.
