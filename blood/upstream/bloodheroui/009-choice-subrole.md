# Preserve switch, checkbox, radio and tab roles in semantic output

[Porabuild/PoraUI](https://github.com/Porabuild/PoraUI/tree/v0.5.0) · `UPSTREAM(bloodheroui/choice-subrole)`

Version `0.5.0` · Platforms Desktop and Wasm · Status API gap ([blood#352](https://github.com/anomalyco/blood/issues/352), [blood#3000](https://github.com/anomalyco/blood/issues/3000))

## Root cause

PoraUI `v0.5.0` `Choice`, `Tabs`, and `Picker` still emit generic native checkbox/button roles because Blood `0.0.30` `ui.Role` does not distinguish switches, checkboxes, radios, tabs, and listboxes ([blood#352](https://github.com/anomalyco/blood/issues/352), [blood#3000](https://github.com/anomalyco/blood/issues/3000)). Control-tree export and browser ARIA projection must infer subroles from child structure and state.

## Minimal repro

Render a switch, checkbox, radio group, and tablist on desktop or Wasm and inspect the emitted `ui.Role` values: native semantic output collapses choice variants and tabs without subrole metadata.

## Proposed fix

Once Blood exposes distinct semantic subroles (`Switch`, `Checkbox`, `Radio`, `Tab`, `TabList`), emit them directly from PoraUI `Choice`, `Tabs`, and `Picker` controls.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/edit.blood`](../../packages/app_web/edit.blood) — project_controls recovers tab labels and group ownership from child state.
- [`packages/shell_desktop/control_tree.blood`](../../packages/shell_desktop/control_tree.blood) — choice_role recovers control kind from the native role, flags and value.

<!-- /sites -->

## Cleanup and verification

Remove the child-name and role-inference special cases in `app_web/edit.blood` and `shell_desktop/control_tree.blood` after running `blood/tests/visual-controls.test.mjs`, `blood/tests/appearance.test.mjs`, `blood/tests/notification-prefs.test.mjs`, and Stage 2 visual kit (`160/160`).
