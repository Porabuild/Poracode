# Mouse focus check overlooks an inset ring

[Porabuild/uidiff](https://github.com/Porabuild/uidiff/tree/dd06c0fdba94f2529889f454a2ba2f91ae4ce4aa) · `UPSTREAM(uidiff/inset-focus)`

Version `1.0.4` · Platforms All CLI platforms · Status Confirmed gap

## Root cause

[`split_active_counts`](https://github.com/Porabuild/uidiff/blob/dd06c0fdba94f2529889f454a2ba2f91ae4ce4aa/src/states.blood#L30) assigns every changed pixel inside the target to the core. [The mouse leak check](https://github.com/Porabuild/uidiff/blob/dd06c0fdba94f2529889f454a2ba2f91ae4ce4aa/src/states.blood#L181) uses only the external perimeter. The renderer's keyboard ring occupies one logical pixel within the button.

## Minimal repro

Use a 100×60 physical pixel button at (40,30) on a 180×120 image with DPR 2. Paint a 2px bright ring inside the button for both keyboard focus and the image after a pointer click. Run `uidiff states --rest rest.png --focus focus.png --click-after click.png --target 40,30,100,60 --scale 2 --fail-on any`. The external perimeter stays unchanged. The [fixture](../../tests/ui-diff.test.mjs) exercises the real CLI and verifies that the additional perimeter check rejects this leak. Removing the click ring must pass.

## Proposed fix

[The patch](007-inset-focus.patch) counts changed pixels on the inside perimeter only when they also match the keyboard-focus sample. Include the normal outer perimeter. A toggle with a different committed fill must still pass. An explicit inset width could additionally cover designs with thicker rings.

## Poracode workarounds

<!-- sites -->

- [`tests/kit/states.mjs`](../../tests/kit/states.mjs) — evaluate checks the inner perimeter of controls expected to return to rest.
- [`tests/ui-diff.mjs`](../../tests/ui-diff.mjs) — inspectInsetFocus also checks the inside perimeter on momentary buttons.

<!-- /sites -->

## Cleanup and verification

Run the retained-ring fixture with the upgraded binary. Require `MOUSE_FOCUS_RING_LEAK` on the real target with a retained inside or outside ring, and pass with focus cleared. Remove the second inset invocation in the shared comparison helper and the button state driver. Check both WebGPU and Canvas 2D and a Retina button strip.
