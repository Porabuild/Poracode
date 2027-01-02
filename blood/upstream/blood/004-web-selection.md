# DOM focus can overwrite a browser selection

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/web-selection)`

Version `0.0.30` · Platforms Chromium and WebKit · Status Adapter gap ([#13180](https://github.com/anomalyco/blood/issues/13180), related: [#6728](https://github.com/anomalyco/blood/issues/6728))

[`pkg/ui/web/js/host.js`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/js/host.js) · [`pkg/ui/web/js/editor.js`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/web/js/editor.js)

## Root cause

Calling `select()` on an unfocused input can dispatch `focus` before the browser publishes the intended range. Synchronizing the old Blood selection inside that callback writes the stale caret back. The first gesture on a replacement field also needs to survive detachment.

In addition, `editor.js` `applySync()` unconditionally calls `b.setSelectionRange(anchor, caret)` on every focused frame sync even when `value`, `rev`, `anchor`, and `caret` are unchanged from the previous frame. Any Blood frame tick (timer, pointer move, or host event) arriving in the async gap between a DOM caret/drag action (such as `ArrowLeft` in a masked input) and `selectionchange` overwrites the pending DOM caret back to Blood's previous selection.

## Minimal repro

1. Focus a second field, call `first.select()` on the unfocused first field, then type a single character. Assert that the character replaces the entire previous value. Repeat with an IME and switch controls during the same frame.
2. Focus a single-line or masked input with text `"ab"`, move the DOM caret left (`ArrowLeft` or `setSelectionRange(1, 1)`), trigger an unchanged Blood frame redraw before `selectionchange` fires, then insert `"x"`. Without the `applySync()` guard, the frame redraw resets `selectionStart` back to `2` and produces `"abx"` instead of `"axb"`.

## Proposed fix

Capture the browser selection after synchronous focus events have unwound. Before publishing, verify that the same connected control still has focus, the current basis revision and the same composition owner. Acknowledge the first keyboard event once. In `editor.js` `applySync()`, skip `setSelectionRange` when the editor was already focused and `value`, `rev`, `anchor`, and `caret` are unchanged so pending DOM caret and drag selections survive unchanged Blood frames.

## Poracode workarounds

<!-- sites -->

- [`scripts/web_controls.py`](../../scripts/web_controls.py) — host defers synchronization until the DOM has established the selection.
- [`scripts/web_controls.py`](../../scripts/web_controls.py) — preserve pending DOM caret/drag selection across unchanged Blood frames.

<!-- /sites -->

## Cleanup and verification

Drop the focus deferral, manual selection restoration, and `editor()` `applySync()` guard in [web_controls.py](../../scripts/web_controls.py). Run [font-access](../../tests/font-access.test.mjs), [composer](../../tests/composer.test.mjs), and [runtime-requests](../../tests/runtime-requests.test.mjs) with focus changes, Japanese composition, select-all replacement, and masked-input `ArrowLeft` across unchanged frame ticks.
