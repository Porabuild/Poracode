# Keep the edit origin stable when clearing an input

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/field-origin)`

Version `0.2.0` · Platforms Desktop and Wasm · Status Confirmed bug

## Root cause

[`input_style`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/forms/field.blood#L110) gives the empty edit leaf a geometry transition. Once the value is nonempty, `input` splits out leading and trailing slots and removes those insets. Clearing restores the insets immediately while the presented bounds still start at the old x. This offsets the placeholder and caret by the leading slot for the first frame with motion enabled.

## Minimal repro

Copy [field-origin-repro.blood](field-origin-repro.blood) to `packages/components/field_origin_tests.blood` in a disposable upstream checkout. Run `blood test --guard -k "clearable field proposal"`. With an origin of 8pt in the application, the edit box still started at 44pt after clearing. The first empty frame must restore its original bounds and the same text origin.

## Proposed fix

[Apply the patch](019-field-origin.patch) to make the two representations of a clearable input switch their bounds and padding together. Keep the ordinary transition on unrelated controls and on the clear action itself.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/field_controls.blood`](../../packages/ui_app/field_controls.blood) — field_material moves clearable input bounds and padding together.

<!-- /sites -->

## Cleanup and verification

After upgrading the component, remove the conditional transition from `field_material`. Rerun the standalone guard, `blood test --guard -k "settings sidebar filter"`, rebuild Web and run `node --test --test-concurrency=1 blood/tests/hero-runtime.test.mjs`. Inspect the first empty frame after clearing and verify Escape keeps the sidebar open.
