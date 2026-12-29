# Allow an application header and exact modal bounds

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/panel-geometry)`

Version `0.2.0` · Platforms Desktop and Wasm · Status API gap

[`packages/components/overlays/layer.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/overlays/layer.blood)

## Root cause

The generic panel allocates its own title, padding and intrinsic height. A custom icon, an aligned close affordance and a full-height compact presentation cannot be requested together without changing child declarations.

## Minimal repro

Render a modal with a header icon, two-line title and close button, then change the viewport from 1280×800 to 390×844. Check the content bounds, title baseline, outside click, Escape and safe-area behavior. Repeat with the folder clone form and a tall review.

## Proposed fix

Expose a header slot, explicit body extent, safe-area policy, sheet grip and full-viewport variant. Preserve the same modal barrier, focus restoration, dismissal and accessibility title for every variant.

## Patch exercise

The [patch](006-panel-geometry.patch) keeps the common barrier, readout, Escape route and focus owner. `custom_header` supplies an application header as the first body slot. The existing bottom drawer supplies the grip. Opting into the existing height field avoids storing a second optional dimension when the shadow proposal also applies. Use a central dialog with a 480px height at 1280×800. At 390×844 the full-viewport variant must occupy [0,0,390,844] with no radius and with content above the safe area.

```blood
let spec=hero.Panel {fixed_height:true,height:480.0,full_viewport:compact,
    safe_bottom:34.0,header_gap:12.0,header_icon:.Some(.Settings)}
hero.modal(mut v,"prefs","Settings",t,spec,.Close) {mut v=>body(mut v)}
```

Apply patches 002 through 007 together on a disposable v0.2.0 checkout. Copy [the guarded geometry repro](geometry-repro.blood) to `packages/components/geometry_repro_tests.blood` and run `blood load . && blood test --guard -k "adapter proposal"`.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/dialog_controls.blood`](../../packages/ui_app/dialog_controls.blood) — dialog_heading keeps the icon row, optional description, and independently inset close control aligned.
- [`packages/ui_app/modals.blood`](../../packages/ui_app/modals.blood) — fit_dialog_height reserves a stable body for scrolling editors, reviews and clone progress.
- [`packages/ui_app/panels.blood`](../../packages/ui_app/panels.blood) — compact_panel implements the common compact dialog, media and bottom-sheet policies.

<!-- /sites -->

## Cleanup and verification

Drop the direct padding and height edits. Replace the compact positioning code with the supported variant, keeping one shared dialog API. Run [project forms](../../packages/ui_app/project_form_tests.blood), [review requests](../../tests/runtime-requests.test.mjs) and [pairing sheets](../../tests/pairing.test.mjs).
