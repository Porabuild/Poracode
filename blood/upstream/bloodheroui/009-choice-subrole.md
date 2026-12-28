# Choice kind is encoded in the accessibility value

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/choice-subrole)`

Version `0.2.0` · Platforms Desktop and Wasm · Status API gap

[`packages/components/forms/choice.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/forms/choice.blood#L94) · [`packages/components/overlays/picker.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/overlays/picker.blood)

## Root cause

The component choices can reuse a native switch role for checkbox and switch state. Segmented controls store the display label on the selectable row. A consumer has to examine value strings or child ids to restore the web role.

## Minimal repro

Render an unchecked switch, an unchecked checkbox, an indeterminate checkbox, a radio group and tabs. Compare the raw named nodes with the DOM role and accessible value. Change locale and repeat.

## Proposed fix

Publish explicit semantic subroles for checkbox, switch, radio, tab and option. Keep the label, value, group and state flags independent. Remove dependencies on English marker strings.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/edit.blood`](../../packages/app_web/edit.blood) — project_controls recovers tab labels and group ownership from child state.
- [`packages/shell_desktop/control_tree.blood`](../../packages/shell_desktop/control_tree.blood) — choice_role recovers control kind from the native role, flags and value.

<!-- /sites -->

## Cleanup and verification

Remove the marker-string and child-name special cases after running [control-tree fixtures](../../tests/visual-controls.test.mjs), [appearance](../../tests/appearance.test.mjs) and [notification settings](../../tests/notification-prefs.test.mjs).
