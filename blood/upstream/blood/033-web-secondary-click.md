# Forward browser secondary clicks to Blood surface controls

[anomalyco/blood](https://github.com/anomalyco/blood) · `UPSTREAM(blood/web-secondary-click)`

Version `0.0.30` · Platforms Wasm browser and PWA · Status Confirmed gap

## Root cause

The pointerdown listener in `ui.web/js/host.js` drops nonzero DOM buttons. Its down and up events also send zero button bits, so a surface control cannot receive the same secondary gesture as a native control.

## Minimal repro

Open the compiled web client with a thread in the sidebar. Right-click its title or Control-click it on macOS. The unadapted host either shows the browser menu or activates the primary action.

## Proposed fix

Translate DOM button 2 and Apple Control-click to Blood Right at `UI_BUTTON_SHIFT`. Keep that value through release. Suppress the competing browser context menu on the surface while preserving native editing for inputs, textareas and editable descendants.

## Poracode workarounds

<!-- sites -->

- [`scripts/web_controls.py`](../../scripts/web_controls.py) — Route surface secondary presses through HostEvent.mods and leave DOM editing to the edit menu.

<!-- /sites -->

## Cleanup and verification

Remove the adapter when upstream handles both gestures. Rebuild the Wasm host and run `node --test --test-concurrency=1 blood/tests/secondary-click.test.mjs blood/tests/secondary-click-browser.test.mjs` with the staged standalone helpers. Check primary clicks, chorded releases, editable targets and browser menu suppression.
