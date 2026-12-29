# Give a text area one pointer and keyboard owner

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/textarea-events)`

Version `0.2.0` · Platforms Desktop and Wasm · Status API gap

## Root cause

[`text_area`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/forms/textarea.blood#L120) takes the field's one raw input request, including events that `area_edit` passes through. A later `on_input` misses blur and resize. Adding a separate decorative drag handle creates an invisible keyboard stop because Blood's `pkg/ui/routing/routes.blood` includes every projected button hit in its Tab traversal.

## Minimal repro

Place a multiline editor between two buttons. Add a trailing draggable canvas with `v.decorative()`. Tab from the editor. The next press reaches the canvas, then the second reaches the button. Put an `on_input` handler on the editor after construction and try to catch Blur. In the alternate version use the [single-owner test](textarea-repro.blood). The resize corner should intercept the pointer, normal text should edit and a single Tab should reach Next.

## Proposed fix

Apply [007](007-composite-labels.patch) then [012](012-textarea-events.patch) to the pinned source. Provide a borrowed event preview before the text edit path. A caller may handle resize, blur or a local shortcut. Preserve the existing editor and keyboard behavior when the callback passes the event through.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/field_controls.blood`](../../packages/ui_app/field_controls.blood) — app_area offers corner gestures and blur to the field before the built-in editor consumes its input.

<!-- /sites -->

## Cleanup and verification

Copy the repro into `packages/components/textarea_repro_tests.blood` and run `blood load . && blood check && blood lint && blood test --guard -k "resize proposal"`. Replace the temporary input request handling with the public callback, leave the grip decorative, and verify both directions of native Tab navigation, the actual textarea edit and drag and `python3 blood/scripts/visual_parity.py --scene kit-inputs --guard-kit`.
