# Web controls omit multiline edit ownership

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/web-multiline)`

Version `0.0.25` · Platforms wasm32 · Status API gap

[`pkg/ui/web/surface.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/surface.blood#L259) · [`pkg/ui/web/js/host.js`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/js/host.js)

## Root cause

`finish_step` records the presence of a `MultiLine` field then skips the focused single-line projection for it. The DOM host needs the actual editor owner, selection, text span, revision, insets and privacy attributes to support a native IME.

## Minimal repro

Place a single-line input next to a multiline editor. Switch focus between them, compose `日本語` across a line break and replace an emoji selection. Inspect the active control id, selection offsets, clipboard and text runs in the frame.

## Proposed fix

Publish one typed edit descriptor per visible editable owner. Include multiline, password, placeholder, composition, geometry, colors, inset, UTF-8 selection and revision. Keep a single text owner through selection and focus transfers. Never expose a secret in semantic text.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/edit.blood`](../../packages/app_web/edit.blood) — covered_document removes duplicate painted glyph runs under the editable field.
- [`packages/app_web/edit.blood`](../../packages/app_web/edit.blood) — mount_field and multiline add revisioned edit owners and masked fields.
- [`packages/app_web/edit.blood`](../../packages/app_web/edit.blood) — project_field_style restores text style and insets for DOM fields.
- [`scripts/web_controls.py`](../../scripts/web_controls.py) — host keeps private answers in password controls while the editor owns the document.
- [`scripts/web_controls.py`](../../scripts/web_controls.py) — window decodes typed editor, placeholder and private field bits.

<!-- /sites -->

## Cleanup and verification

Remove the private flag packing and duplicate ink suppression only after the new ABI supports the same cases. Run [composer](../../tests/composer.test.mjs), [request forms](../../tests/runtime-requests.test.mjs), [pairing](../../tests/pairing.test.mjs) and [font input](../../tests/font-access.test.mjs) under Chromium.
