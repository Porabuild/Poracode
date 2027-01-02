# Web controls omit multiline edit ownership

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/web-multiline)`

Version `0.0.30` · Platforms wasm32 · Status API gap ([#2815](https://github.com/anomalyco/blood/issues/2815))

[`pkg/ui/web/surface.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/surface.blood#L259) · [`pkg/ui/web/js/host.js`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/js/host.js)

## Root cause

`finish_step` records the presence of a `MultiLine` field then skips the focused single-line projection for it. The DOM host needs the actual editor owner, selection, text span, revision, insets and privacy attributes to support a native IME.

The browser also skips pointer moves on an input. An application that draws field chrome on the canvas receives no hover. Inserting a multiline owner after projection loses its original position among controls unless the adapter merges it into the hit sequence.

## Minimal repro

Place a single-line input next to a multiline editor. Switch focus between them, compose `日本語` across a line break and replace an emoji selection. Inspect the active control id, selection offsets, clipboard and text runs in the frame.

Tab through a name, search, description and picker in order. Hover the name without clicking. A static press must leave composition and selection intact. Verify the input gets one hover response, each Tab moves one place and the native textarea retains a range across redraws.

## Proposed fix

Publish one typed edit descriptor per visible editable owner. Include multiline, password, placeholder, composition, geometry, colors, inset, UTF-8 selection and revision. Keep a single text owner through selection and focus transfers. Never expose a secret in semantic text.

Restore multiline projection directly in the original hit loop. Keep the text editor under DOM ownership and send idle pointer movement to the canvas for hit feedback. Do not send mouse selection events as canvas clicks or interrupt a preedit.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/edit.blood`](../../packages/app_web/edit.blood) — covered_document removes duplicate painted glyph runs under the editable field.
- [`packages/app_web/edit.blood`](../../packages/app_web/edit.blood) — mount_field and multiline add revisioned edit owners and masked fields.
- [`packages/app_web/edit.blood`](../../packages/app_web/edit.blood) — project_field_style restores text style and insets for DOM fields.
- [`scripts/web_controls.py`](../../scripts/web_controls.py) — host forwards hover to the field paint plane without handing text selection to the canvas.
- [`scripts/web_controls.py`](../../scripts/web_controls.py) — host keeps private answers in password controls while the editor owns the document.
- [`scripts/web_controls.py`](../../scripts/web_controls.py) — window decodes typed editor, placeholder and private field bits.

<!-- /sites -->

## Cleanup and verification

Remove the private flag packing and duplicate ink suppression only after the new ABI supports the same cases. Run [composer](../../tests/composer.test.mjs), [request forms](../../tests/runtime-requests.test.mjs), [pairing](../../tests/pairing.test.mjs) and [font input](../../tests/font-access.test.mjs) under Chromium.
