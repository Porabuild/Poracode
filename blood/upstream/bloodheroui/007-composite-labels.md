# Composite children need independent accessible names and hints

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/composite-labels)`

Version `0.2.0` · Platforms Desktop and Wasm · Status API gap

[`packages/components/forms/field.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/forms/field.blood) · [`packages/components/buttons/button.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/buttons/button.blood) · [`packages/components/overlays/picker.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/overlays/picker.blood)

## Root cause

Framework-generated child buttons and edit fields can share a visual label or placeholder with their host. The application cannot always assign the child name independently through a public option. Mutating the declaration table ties the application to child ids and text offsets.

## Minimal repro

Create a text area with a persistent accessible name and a distinct empty-state hint, then a picker with an icon-only toggle. Inspect the names before typing, after typing and with two instances in one view.

## Proposed fix

Add localized `accessible_name`, `placeholder` and optional child-label slots. Keep names stable as values change. Never derive private field names from their contents. Provide typed access to child targets for focusing.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/controls.blood`](../../packages/ui_app/controls.blood) — label_control writes the child name into the declaration text storage.

<!-- /sites -->

## Cleanup and verification

Delete `label_control` and migrate its callers to public options after [runtime form tests](../../tests/runtime-requests.test.mjs) and [the terminal font tests](../../tests/font-access.test.mjs) pass with unchanged accessible names.
