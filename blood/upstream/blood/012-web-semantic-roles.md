# Transfer headings, tab groups and named choices to web controls

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/web-semantic-roles)`

Version `0.0.30` · Platforms Wasm and Desktop · Status API gap ([#352](https://github.com/anomalyco/blood/issues/352), [#7685](https://github.com/anomalyco/blood/issues/7685))

[`pkg/ui/a11y.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/a11y.blood) · [`pkg/ui/web/surface.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/surface.blood#L244) · [`pkg/ui/web/js/host.js`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/js/host.js)

## Root cause

The visible web controls do not carry the full role, group relationship and document order of the native tree. The application uses role-specific reserved bits and a separate read-only label plane. Native screenshots also need an independent non-secret projection of the same visible owners.

The native role set lacks alert and status roles. `ui.View.describe_live_polite` writes a marker, but the committed semantic data omits its announcement priority. The shell can post a separate native announcement with `ui.Window.a11y_announce_bytes`. Replaying a semantic update on every geometry change would repeat the notification.

The same problem affects a focusable range separator and buttons with distinct visible captions. A split handle retains its range through `describe_range`, but the native `Role` enum has no separator. An ordinary button value in `host.js` is exposed as a description. The Web control then lacks its painted caption.

## Minimal repro

Create a page heading, two radio choices, a tab list, an icon-only toggle and a modal with a heading. Inspect the native nodes and browser roles before opening and after replacing the modal. Verify that only the current modal owns its interactive controls.

Render a danger message followed by an informational status. Move their container without changing either message. Inspect the browser live regions and native announcement requests. Only changed text or a new owner should be announced. A silent override should never announce.

In `kit-chrome/main` use a button named “Switch workspace” with visible text “Work” and a “Move panel” handle titled “Files”. With ordinary button projection, both visible captions are empty in Wasm even though the canvas shows them. Tab to “Resize split” between the two sheets and compare orientation and live percentages with the underlying view.

## Proposed fix

Expose typed heading levels, role/subrole, description, selected/expanded state, group ids, position, overlay and visible clipping in the revisioned frame. Retain the public ABI's value-redaction rules. Project passive labels in order and give dialogs the current heading. Send a typed live-region priority and owner id. Post a single notification per changed, visible owner on each platform without exposing input values.

Add an optional public caption distinct from the accessible name, description and protected input value. Add a focusable separator subrole carrying orientation, percentage and range. Map these to the native split handle and the browser separator role. Decorative lines must remain outside the tab order.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/edit.blood`](../../packages/app_web/edit.blood) — project_controls maps selectable, grouped and passive labels into the browser ABI.
- [`packages/shell_desktop/control_tree.blood`](../../packages/shell_desktop/control_tree.blood) — controls projects the visible native owners and excludes sensitive edit values.
- [`packages/shell_desktop/notice_reader.blood`](../../packages/shell_desktop/notice_reader.blood) — announce only authored live labels until Access provides native status and alert announcements.
- [`packages/ui_app/inline_alerts.blood`](../../packages/ui_app/inline_alerts.blood) — notice_role preserves alert and status intent absent from the native semantic role set.
- [`scripts/web_controls.py`](../../scripts/web_controls.py) — host exposes headings, alerts and progress images from the passive labels.
- [`scripts/web_controls.py`](../../scripts/web_controls.py) — host keeps the renderer's default switch cursor even when links use the pointer cursor.
- [`scripts/web_controls.py`](../../scripts/web_controls.py) — host restores typed group, tab, slider and option semantics.

<!-- /sites -->

## Cleanup and verification

Delete the local live-role keys, the label projection bits and the native notification reader after `blood test --guard -k 'inline alerts'` and the four live regions in `kit-surfaces` pass against upstream alone. Verify one native announcement per text change with assistive technology enabled.

Remove the reserved bits and duplicate passive tree once the public projection has corresponding native and web output. Run [role contracts](../../tests/visual-controls.test.mjs), [pairing](../../tests/pairing.test.mjs) and [frame reuse](../../tests/hero-frames.test.mjs).

Remove the caption and splitter discriminants from the web and capture projections when the revisioned frame carries them. Run `node --test --test-concurrency=1 blood/tests/visual-controls.test.mjs` and repeat `kit-chrome/main` in both themes. Check both raw trees, Tab traversal through the handle, live resize, Home and End and the visible caption checks. Confirm an unrelated description stays out of the comparison and typed input remains redacted.
