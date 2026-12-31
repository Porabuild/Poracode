# Bind shortcuts to a composite control's focus owner

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/focus-key-owner)`

Version `0.0.28` · Platforms Desktop and Wasm · Status API gap ([#13183](https://github.com/anomalyco/blood/issues/13183))

[`pkg/ui/view.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/view.blood#L2997)

## Root cause

`View.key` uses the current declaration scope. A composite control can focus an inner node after its builder returns. Callers attaching Enter or arrow keys from the outer scope have to retarget the key records to the actual child.

## Minimal repro

Render two composite inputs. Register Enter for each after the builder returns. Focus one, then the other, followed by a button. Confirm that only the focused field submits, and that composition Enter commits text without submitting.

## Proposed fix

Provide a typed `key_for(owner, key, mods, message)` or a binding closure on the editable child. Validate that the owner exists in the same live scene and has not been retired.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/controls.blood`](../../packages/ui_app/controls.blood) — input_enter routes Enter to the named edit owner.
- [`packages/ui_app/request_questions.blood`](../../packages/ui_app/request_questions.blood) — question_panel scopes navigation to the active question control.
- [`packages/ui_app/request_questions.blood`](../../packages/ui_app/request_questions.blood) — question_tabs retargets arrow and digit keys to each selectable tab.
- [`packages/ui_app/request_questions.blood`](../../packages/ui_app/request_questions.blood) — request_field binds to the generated child field rather than the surrounding card.

<!-- /sites -->

## Cleanup and verification

Remove the writes to `v.decl.keys`. Run [request forms](../../tests/runtime-requests.test.mjs), [pairing](../../tests/pairing.test.mjs) and [shortcut focus tests](../../packages/ui_app/shortcuts_tests.blood). Check multiple sibling controls and IME events.
