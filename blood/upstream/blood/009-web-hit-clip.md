# DOM input hit boxes can occlude an inset action

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/web-hit-clip)`

Version `0.0.30` · Platforms Wasm and browser touch · Status Confirmed gap ([#13181](https://github.com/anomalyco/blood/issues/13181))

[`pkg/ui/web/js/host.js`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/js/host.js) · [`pkg/ui/web/surface.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/surface.blood)

## Root cause

The transparent DOM edit target spans its entire canvas field. A clear, pick or visibility action drawn inside that rectangle can receive a different hit in the DOM and in the Blood scene.

## Minimal repro

Draw an input with a 24pt icon button inset at its trailing edge. Click the center of the button, click the adjacent input and repeat with RTL and a partially clipped field. Inspect the active control id each time.

Repeat with a 16pt trailing resize grip on a multiline field. Drag vertically, release, and type into the same field. Only a pointer in the lower trailing corner may resize. Confirm that selection, line breaks and emoji in the field survive the gesture.

## Proposed fix

Project the effective edit hit region, including covered rectangles, into the frame ABI. Clip the transparent input without shifting text or selection. Distinguish overlaid layers from ordinary siblings.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/browser/field-hit.js`](../../packages/app_web/browser/field-hit.js) — fieldHitClip excludes overlapping actionable children from the DOM field.
- [`scripts/web_controls.py`](../../scripts/web_controls.py) — host applies the clip to the current field without changing its layout.

<!-- /sites -->

## Cleanup and verification

Remove the JS intersection and clip-path adapter. Run [field-hit](../../tests/field-hit.test.mjs), [project browser](../../tests/project-browser.test.mjs) and [font access](../../tests/font-access.test.mjs) with the stock host.
