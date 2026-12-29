# Bind application fonts before the first headless frame

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/capture-fonts)`

Version `0.2.0` · Platforms Native desktop · Status API gap

## Root cause

[`hero.capture.launch`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/headless/runtime.blood#L151) owns the window. An application can register faces on its interactive window with `Window.font`, but has no handle for the capture window before measurement. Identical declarations then measure system glyphs in the snapshot.

## Minimal repro

Register Geist Regular at `ui.FACE_USER` on a desktop window and draw “Field border” and “Sidebar panel” at 12pt. Pass that same model to `hero.capture.run` at 2× and inspect the widths. The stock capture has no way to supply that binding. Repeating the text at different weights distinguishes a file from its first variable-font descriptor.

## Proposed fix

[The patch](010-capture-fonts.patch) accepts an optional list of trusted slots, font files or family names, and weights supplied by the native caller. Bind them before the first scene step. Reject invalid slots and missing fonts. Keep font paths out of replay JSON and preserve existing behavior for empty bindings.

## Poracode workarounds

<!-- sites -->

- [`scripts/kit_build.py`](../../scripts/kit_build.py) — capture_fonts adds window face registration to an isolated capture build only.
- [`tests/kit/desktop/main.blood`](../../tests/kit/desktop/main.blood) — Register the same bundled faces before measuring a kit or host-backed capture.

<!-- /sites -->

## Cleanup and verification

Delete the test builder's disposable workspace adaptation once the pinned release provides this API. Native and browser application packages must never receive modified dependency sources. Use `python3 blood/scripts/visual_parity.py --scene kit-tokens --surface electron --guard-kit` to check the exported rectangles and Retina pixels, then check kit-buttons, kit-inputs and a host-backed draft. The same binding must be active in the capture window and in the control export window. Remove a staged font in a disposable copy and require the capture to fail before emitting an image.
