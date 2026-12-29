# Composite children need independent accessible names and hints

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/composite-labels)`

Version `0.2.0` · Platforms Desktop and Wasm · Status API gap

[`packages/components/forms/field.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/forms/field.blood) · [`packages/components/buttons/button.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/buttons/button.blood) · [`packages/components/overlays/picker.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/overlays/picker.blood)

## Root cause

The button reserves a fixed 8px gap and pins its icon to the edge of a full-width owner even when the label is centered. Framework-generated child buttons and edit fields can share a visual label or placeholder with their host. The application cannot always assign the child name independently through a public option. Mutating the declaration table ties the application to child ids and text offsets.

## Minimal repro

Create a text area with a persistent accessible name and a distinct empty-state hint, then a picker with an icon-only toggle. Inspect the names before typing, after typing and with two instances in one view.

## Proposed fix

Add localized `accessible_name`, `placeholder` and optional child-label slots. Keep names stable as values change. Never derive private field names from their contents. Provide typed access to child targets for focusing.

## Patch exercise

The [patch](007-composite-labels.patch) gives buttons independent icon size, gap and inset. A single centered group reserves the label width on full-width actions. It gives fields a separate placeholder and supports a localized combo-box toggle. At 240px width, compare a 16px icon with a 6px gap to the centered text as one group. Test trailing and RTL as well. The empty field must announce “Message” while displaying “Write here”. Entering text must keep the same name and changing the menu state must change the disclosure name.

```blood
hero.button(mut v,"save","Save",t,hero.Button {
    full_width:true,icon:.Some(.Check),icon_size:.Some(16.0),icon_gap:6.0,inset:.Some(12.0)
},.Save)
hero.text_area_with_hint(mut v,"content","Message","Write here",area,96.0,t,hero.Input {},edit)
hero.combo_box_named(mut v,"folder","Folder",hero.DisclosureNames {
    open:"Choose folder",close:"Hide folders"
},picker,t,hero.Picker {},choose)
```

Apply patches 002 through 007 together on a disposable v0.2.0 checkout. Copy [the guarded geometry repro](geometry-repro.blood) to `packages/components/geometry_repro_tests.blood` and run `blood load . && blood test --guard -k "adapter proposal"`.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/button_controls.blood`](../../packages/ui_app/button_controls.blood) — app_button centers the leading icon and its label together with the CSS gap.
- [`packages/ui_app/controls.blood`](../../packages/ui_app/controls.blood) — label_control writes the child name into the declaration text storage.
- [`packages/ui_app/field_controls.blood`](../../packages/ui_app/field_controls.blood) — app_search changes only the empty display hint and preserves the persistent field label.
- [`packages/ui_app/icon_controls.blood`](../../packages/ui_app/icon_controls.blood) — fit_button_glyph scales the button's own stroke geometry to its measured CSS icon size.

<!-- /sites -->

## Cleanup and verification

Delete `label_control` and migrate its callers to public options after [runtime form tests](../../tests/runtime-requests.test.mjs) and [the terminal font tests](../../tests/font-access.test.mjs) pass with unchanged accessible names.
