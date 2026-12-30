# Punch out interior drop-shadow behind translucent frosted split overlays

[Porabuild/PoraUI](https://github.com/Porabuild/PoraUI/tree/4c28f6d08672aa51364bc53a57b7f9b9f0a903b7) · `UPSTREAM(bloodheroui/web-frost-alpha)`

Version `0.4.0` · Platforms WebGPU and Canvas 2D with a separate transparent overlay · Status Reproduced

## Root cause

Blood `0.0.28` `ui.web` (`presentPipeline` + offscreen `linearFormat`, adopted in PoraUI `0.4.0` [`bindings/blood/scripts/build_wasm.py`](https://github.com/Porabuild/PoraUI/blob/4c28f6d08672aa51364bc53a57b7f9b9f0a903b7/bindings/blood/scripts/build_wasm.py#L1253)) fixed the earlier split-plane linear-vs-sRGB premultiplication clip, retiring Poracode's `web_frost_shader` / `split_frost` inversion workaround. One gap remains on the split overlay plane: when a detached drop-shadow caster draws behind a translucent rounded frosted overlay, the interior shadow alpha bleeds through the translucent tint and darkens it instead of matching CSS `box-shadow` (which clips shadow to the exterior of the rounded box).

## Minimal repro

Draw a light rounded panel with `frost:1.0`, translucent overlay fill, and a detached drop-shadow caster behind it on a separate premultiplied WebGPU or Canvas 2D overlay plane. Without punching out the destination inside the rounded rectangle before drawing the translucent frosted fill, interior shadow alpha darkens the panel fill relative to CSS `box-shadow`.

## Proposed fix

Before drawing translucent rounded frosted overlays on the split overlay plane, punch out the destination inside the rounded rectangle (WebGPU `frostPunchPipeline` using `quad_vs` + `vibrancy_fs` on `linearFormat` with `zero / one-minus-src-alpha`, and Canvas 2D `destination-out`) so detached interior shadow alpha cannot bleed into the translucent tint. Native, unsplit, full-screen, and ordinary opaque fills remain unchanged.

## Poracode workarounds

<!-- sites -->

- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — punch out detached interior overlay shadows inside translucent frosted panels.

<!-- /sites -->

## Cleanup and verification

After adoption remove the local split-frost punch-out adapters in both builders. Run `python3 blood/scripts/build.py all`, `python3 blood/tests/hero_runtime_test.py` and `python3 blood/scripts/visual_parity.py --scene kit-chrome --variant main --guard-kit`. Inspect the delayed Home, Search and Settings backgrounds on both web backends in both themes. Reopen a dialog after dismissal to catch stale plane flags.
