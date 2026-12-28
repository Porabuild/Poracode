# Expose hit height separately from text density

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/control-sizing)`

Version `0.2.0` · Platforms Desktop and Wasm · Status API gap

[`packages/components/buttons/button.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/buttons/button.blood#L119) · [`packages/components/forms/choice.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/forms/choice.blood#L24) · [`packages/components/forms/field.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/forms/field.blood)

## Root cause

`button_with_target` derives height entirely from its size. Several controls need mobile hit areas without increasing the font or changing alignment. Switches also fuse the track dimensions and hit geometry. A medium switch currently paints a 40×24 track where the reference track is 40×20.

## Minimal repro

Create a small button and a medium switch next to a label. Request a 44pt touch target while retaining the desktop label and a 40×20 track. Compare the outer rectangle and the actual keyboard and pointer owner.

## Proposed fix

The proposed button change adds an optional finite minimum and retains density-based type. Add equivalent field sizing and separate switch track and outer hit-box dimensions. Check group corners, focus rings, pending state and intrinsic width.

[Proposed patch](005-control-sizing.patch)

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/controls.blood`](../../packages/ui_app/controls.blood) — app_switch centralizes size and appearance pending independent track dimensions.
- [`packages/ui_app/dialog_controls.blood`](../../packages/ui_app/dialog_controls.blood) — control_height adjusts both wrapper and interactive child minimum heights.

<!-- /sites -->

## Cleanup and verification

Remove the declaration edits in `control_height` and the height adjustments for inner controls after all required variants are supported. Keep device-specific layout policy. Run [dialog control checks](../../packages/ui_app/shared_control_tests.blood), [terminal settings](../../packages/ui_app/terminal_prefs_tests.blood) and [mobile pairing](../../tests/pairing.test.mjs).
