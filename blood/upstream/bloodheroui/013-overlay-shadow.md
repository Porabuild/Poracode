# Control overlay shadow independently of the appearance preset

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/overlay-shadow)`

Version `0.2.0` · Platforms Desktop and Wasm · Status API gap

## Root cause

[`floating`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/overlays/layer.blood#L92) always uses the theme's [`elevated`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/paint.blood#L108) output. That helper suppresses the shadow on dark overlays and selects the third default elevation on light overlays. A caller has no local option for a deeper menu, a shadow-free cover or a negative offset on a bottom sheet.

## Minimal repro

Request a 20pt downward offset, 60pt blur and 0.2 opacity for a modal, popover and hover card. Read the actual `place/panel` style. In the stock component the dark appearance has no shadow and the light one uses 14pt, 28pt and 0.08. Repeat with an explicit zero for a full-viewport dialog.

## Proposed fix

[The patch](013-overlay-shadow.patch) gives Panel and Popover an optional `hero.theme.Elevation`. It keeps existing overlay motion, focus, corner radii and hit testing. An omitted elevation preserves the current appearance.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/panels.blood`](../../packages/ui_app/panels.blood) — surface_elevation resolves the current panel without mutating a shared, interned style.

<!-- /sites -->

## Cleanup and verification

In a disposable copy of the pinned checkout apply the patch and copy [shadow-repro.blood](shadow-repro.blood) to `packages/components/shadow_repro_tests.blood`. Run `blood load . && blood check && blood lint && blood test --guard -k "overlay proposal" -k modal -k popover`. Replace the declaration-slot override with public properties and rerun `python3 blood/scripts/visual_parity.py --scene kit-overlays --guard-kit` for Metal, WebGPU and Canvas 2D.
