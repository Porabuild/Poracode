# Support live-region roles, caller layout boxes, and flat iconless alerts on `poraui.inline_alert`

[Porabuild/PoraUI](https://github.com/Porabuild/PoraUI/tree/v0.4.0) · `UPSTREAM(bloodheroui/content-surfaces)`

Version `0.4.0` · Platforms Desktop and Wasm · Status API gap

## Root cause

PoraUI `v0.4.0` landed `poraui.empty_state_with_frame` and `poraui.EmptyLayout` (adopted in `empty_states.blood`), but `poraui.inline_alert` still:

1. Hardcodes `"title"` and `"message"` child keys without `describe_live_polite()`, breaking `ui_app.notice_role` / `app_web` ARIA `role="alert"` and `role="status"` projection.
2. Ignores a caller-supplied `layout: ui.Box` (needed for responsive padding and sizing).
3. Always wraps single-line iconless alerts inside a nested `"content"` column.

## Minimal repro

Replace `alert_content` in `blood/packages/ui_app/inline_alerts.blood` with `poraui.inline_alert` and run `python3 blood/scripts/visual_parity.py --scene kit-surfaces --guard-kit` and `ui_app` live-region tests (`notice_role`): `role="alert"`/`role="status"` projection and compact single-line alert geometry break.

## Proposed fix

Allow `poraui.InlineAlert` to accept an optional live-region policy (`Alert` / `Status` / `None` calling `describe_live_polite()`), an optional caller `ui.Box` layout, and a flat single-line layout when no icon or title is present.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/inline_alerts.blood`](../../packages/ui_app/inline_alerts.blood) — poraui.inline_alert hardcodes title/message keys without live-region roles or caller layout Box, so alert_content preserves notice_role semantics and flat iconless boxes.

<!-- /sites -->

## Cleanup and verification

Switch `alert_content` in `inline_alerts.blood` to `poraui.inline_alert` and verify `python3 blood/scripts/visual_parity.py --scene kit-surfaces --guard-kit`, `notice_role` ARIA tests, and `frame_tests.blood` (`0` steady-state allocs).
