# Separate accessible labels on single-line inputs and number steppers

[Porabuild/PoraUI](https://github.com/Porabuild/PoraUI/tree/v0.5.0) · `UPSTREAM(bloodheroui/composite-labels)`

Version `0.5.0` · Platforms Desktop and Wasm · Status API gap

## Root cause

PoraUI `v0.4.0` landed `Button.{icon_size, icon_gap, inset}`, `DisclosureNames`, `combo_box_named`, and `text_area_with_hint`, retiring most of this workaround. Two gaps remain:

1. `poraui.input` accepts a single `hint: str` and has no separate accessible `name` + display `hint` overload (`app_search`, `project_repositories`, `project_form_view`).
2. `poraui.number_field` hardcodes `"Decrease"` and `"Increase"` stepper labels (`settings_scopes.blood`).

## Minimal repro

Render `poraui.input` with accessible label `"Search"` and placeholder `"Filter projects..."` or `poraui.number_field` with localized stepper labels. Neither API exposes separate label parameters without mutating the declaration text storage.

## Proposed fix

Add an optional `label: view str` (or `input_named` overload) on `poraui.input` that keeps the persistent accessible name distinct from the empty display hint, and add localized stepper label fields on `poraui.NumberField`.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/controls.blood`](../../packages/ui_app/controls.blood) — label_control writes the child name into the declaration text storage.
- [`packages/ui_app/field_controls.blood`](../../packages/ui_app/field_controls.blood) — poraui.input still lacks a separate name+hint overload for single-line inputs.

<!-- /sites -->

## Cleanup and verification

Delete `label_control` and migrate `app_search` and `settings_scopes.blood` to the public PoraUI options after `blood/tests/runtime-requests.test.mjs`, `blood/tests/font-access.test.mjs`, and Stage 2 visual kit (`kit-inputs`) pass with unchanged accessible names.
