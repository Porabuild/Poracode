# Honor full viewport sizing on side drawers

[Porabuild/PoraUI](https://github.com/Porabuild/PoraUI/tree/v0.5.0) · `UPSTREAM(bloodheroui/drawer-full-viewport)`

Version `0.5.0` · Platforms Desktop and Wasm · Status API gap

## Root cause

The dialog layer enables full viewport sizing only for a panel without a drawer side. A right drawer reserves 32 points and ignores the panel's safe insets.

## Minimal repro

Request a full viewport right drawer in a 390 × 844 window with a 390-point child and a top inset for macOS window controls. The drawer measures 358 points and its first row starts beneath the window controls.

## Proposed fix

Apply the full viewport width and safe insets when a side drawer requests them. Preserve Escape dismissal and focus ownership.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/panels.blood`](../../packages/ui_app/panels.blood) — side drawers reserve a gutter and ignore viewport safe insets.

<!-- /sites -->

## Cleanup and verification

Remove the modal branch when a full viewport drawer honors both width and insets. Run the narrow desktop Git and commit panel guards, then check Files, Git and Close under macOS window controls.
