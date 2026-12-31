# Accessibility test speech loses non-ASCII labels

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/utf8-speech)`

Version `0.0.28` · Platforms All UI targets · Status Reproduced ([#13179](https://github.com/anomalyco/blood/issues/13179))

[`pkg/ui/a11y.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/a11y.blood#L1392)

## Root cause

`ui.engine.Access.speak` passes the UTF-8 byte slice to `say_text`. That function substitutes one question mark for each byte above 127. The accessible name buffer and the debug sentence are separate paths. This affects both names and values.

## Minimal repro

Give a disabled pending button the label `Pairing…` and value `Busy`. Redraw it and call `h.speak(path)`. The v0.0.25 guarded run returned `Pairing???, button, Busy, dimmed` instead of `Pairing…, button, Busy, dimmed`. Also try a bare label `A·界😀`.

## Proposed fix

Decode each validated byte slice as UTF-8 once. Retain the bounds check and use a replacement character for malformed data. Add a test of labels, values, multi-byte combining marks and an invalid slice.

[Proposed patch](001-utf8-speech.patch)

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/notices_tests.blood`](../../packages/ui_app/notices_tests.blood) — Check the published notification label including its middle dots.
- [`packages/ui_app/pair_scene_tests.blood`](../../packages/ui_app/pair_scene_tests.blood) — Desktop link handoff checks the actual UTF-8 label and the spoken state separately.
- [`packages/ui_app/pullreq_checks_tests.blood`](../../packages/ui_app/pullreq_checks_tests.blood) — review_text reads the committed semantic value for localized checks.
- [`packages/ui_app/terminal_prefs_tests.blood`](../../packages/ui_app/terminal_prefs_tests.blood) — Unavailable font tests preserve the em dash in the selected value.
- [`packages/ui_app/tool_rows_tests.blood`](../../packages/ui_app/tool_rows_tests.blood) — Tool summary checks the middle dot in the packed control tree.
- [`packages/ui_app/tree_prefs_tests.blood`](../../packages/ui_app/tree_prefs_tests.blood) — twu_label and twu_value decode the real localized names and values.
- [`packages/ui_app/usage_prefs_tests.blood`](../../packages/ui_app/usage_prefs_tests.blood) — up_value reads the raw value without the lossy debug conversion.
- [`packages/ui_app/usage_rail_tests.blood`](../../packages/ui_app/usage_rail_tests.blood) — Quota rail reads the full name containing an em dash.

<!-- /sites -->

## Cleanup and verification

Replace the Unicode-only manual decoding with exact `speak` assertions. Keep independent ABI and state assertions. Run [pairing](../../tests/pairing.test.mjs), [tool groups](../../packages/ui_app/tool_rows_tests.blood), [terminal settings](../../packages/ui_app/terminal_prefs_tests.blood) and [usage](../../packages/ui_app/usage_rail_tests.blood) under `blood test --guard`.
