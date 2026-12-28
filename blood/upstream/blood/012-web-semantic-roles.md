# Transfer headings, tab groups and named choices to web controls

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/web-semantic-roles)`

Version `0.0.25` · Platforms Wasm and native capture · Status API gap

[`pkg/ui/a11y.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/a11y.blood) · [`pkg/ui/web/surface.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/surface.blood#L244) · [`pkg/ui/web/js/host.js`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/js/host.js)

## Root cause

The visible web controls do not carry the full role, group relationship and document order of the native tree. The application uses role-specific reserved bits and a separate read-only label plane. Native screenshots also need an independent non-secret projection of the same visible owners.

## Minimal repro

Create a page heading, two radio choices, a tab list, an icon-only toggle and a modal with a heading. Inspect the native nodes and browser roles before opening and after replacing the modal. Verify that only the current modal owns its interactive controls.

## Proposed fix

Expose typed heading levels, role/subrole, description, selected/expanded state, group ids, position, overlay and visible clipping in the revisioned frame. Retain the public ABI's value-redaction rules. Project passive labels in order and give dialogs the current heading.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/edit.blood`](../../packages/app_web/edit.blood) — project_controls maps selectable, grouped and passive labels into the browser ABI.
- [`packages/shell_desktop/control_tree.blood`](../../packages/shell_desktop/control_tree.blood) — controls projects the visible native owners and excludes sensitive edit values.
- [`scripts/web_controls.py`](../../scripts/web_controls.py) — host exposes headings, alerts and progress images from the passive labels.
- [`scripts/web_controls.py`](../../scripts/web_controls.py) — host restores typed group, tab, slider and option semantics.

<!-- /sites -->

## Cleanup and verification

Remove the reserved bits and duplicate passive tree once the public projection has corresponding native and web output. Run [role contracts](../../tests/visual-controls.test.mjs), [pairing](../../tests/pairing.test.mjs) and [frame reuse](../../tests/hero-frames.test.mjs).
