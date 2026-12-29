# Expose hit height separately from text density

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/control-sizing)`

Version `0.2.0` · Platforms Desktop and Wasm · Status API gap

[`packages/components/buttons/button.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/buttons/button.blood#L119) · [`packages/components/forms/choice.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/forms/choice.blood#L24) · [`packages/components/forms/field.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/forms/field.blood)

## Root cause

`button_with_target` derives height entirely from its size. Several controls need mobile hit areas without increasing the font or changing alignment. Switches also fuse the track dimensions and hit geometry. A medium switch currently paints a 40×24 track where the reference track is 40×20.

## Minimal repro

Create a small button and a medium switch next to a label. Request a 44pt touch target while retaining the desktop label and a 40×20 track. Compare the outer rectangle and the actual keyboard and pointer owner.

## Proposed fix

Apply an optional finite minimum to the button, field and switch owner. Preserve the density-based type scale and allow a separate painted track height. Check group corners, focus rings, pending state and intrinsic width.

[Proposed patch](005-control-sizing.patch)

## Patch exercise

The [patch](005-control-sizing.patch) separates the switch track and the outer button and field heights. Exercise the following in a 390px fixture. The button and field must remain small type, and all three focus owners must be at least 44px tall. The switch's `indicator/track` must remain 40×20 before and after the toggle.

```blood
hero.button(mut v,"add","Add",t,hero.Button {size:.Sm,min_height:44.0},.Add)
hero.switch(mut v,"choice","Enabled",enabled,t,
    hero.Choice {size:.Md,compact:true,min_height:44.0,track_height:20.0},.Toggle)
hero.input(mut v,"name","Name",name,t,hero.Input {size:.Sm,min_height:44.0}) {move value=>.Name(move value)}
```

Apply patches 002 through 007 together on a disposable v0.2.0 checkout. Copy [the guarded geometry repro](geometry-repro.blood) to `packages/components/geometry_repro_tests.blood` and run `blood load . && blood test --guard -k "adapter proposal"`.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/button_controls.blood`](../../packages/ui_app/button_controls.blood) — app_button ties the root and actual child to measured CSS heights and inset.
- [`packages/ui_app/controls.blood`](../../packages/ui_app/controls.blood) — app_switch measures the thumb inset and track separately from its keyboard and pointer owner.
- [`packages/ui_app/dialog_controls.blood`](../../packages/ui_app/dialog_controls.blood) — control_height adjusts both wrapper and interactive child minimum heights.
- [`packages/ui_app/field_controls.blood`](../../packages/ui_app/field_controls.blood) — field_material applies measured input pitch and padding without replacing the edit owner.

<!-- /sites -->

## Cleanup and verification

Remove the declaration edits in `control_height` and the height adjustments for inner controls after all required variants are supported. Keep device-specific layout policy. Run [dialog control checks](../../packages/ui_app/shared_control_tests.blood), [terminal settings](../../packages/ui_app/terminal_prefs_tests.blood) and [mobile pairing](../../tests/pairing.test.mjs).
