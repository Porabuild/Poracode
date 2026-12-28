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

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/dialog_controls.blood`](../../packages/ui_app/dialog_controls.blood) — dialog_heading aligns the custom title row by correcting the panel padding.
- [`packages/ui_app/panels.blood`](../../packages/ui_app/panels.blood) — compact_panel implements the common compact dialog, media and bottom-sheet policies.
- [`packages/ui_app/panels.blood`](../../packages/ui_app/panels.blood) — cover_modal fixes the measured body height for large reviews and editors.
- [`packages/ui_app/project_form_view.blood`](../../packages/ui_app/project_form_view.blood) — project_dialog fits the clone body to the available viewport.

<!-- /sites -->

## Cleanup and verification

Drop the direct padding and height edits. Replace the compact positioning code with the supported variant, keeping one shared dialog API. Run [project forms](../../packages/ui_app/project_form_tests.blood), [review requests](../../tests/runtime-requests.test.mjs) and [pairing sheets](../../tests/pairing.test.mjs).
