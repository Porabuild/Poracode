# Let a popover close without an exit fade

[Porabuild/PoraUI](https://github.com/Porabuild/PoraUI/tree/v0.5.0) · `UPSTREAM(bloodheroui/popover-exit-fade)`

Version `0.5.0` · Platforms Desktop and Wasm · Status API gap

## Root cause

`layer_motion` in `overlays/layer.blood` sets `fade_exit: true` for every popover layer, and `Popover` has no option to turn it off. The React menus unmount at once.

## Minimal repro

Open a `poraui.popover` and press Escape. A ghost of the panel stays for several frames.

## Proposed fix

Add an exit option to `Popover`, separate from the entrance animation.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/panels.blood`](../../packages/ui_app/panels.blood) — React menus unmount at once, so only the entrance animates.

<!-- /sites -->

## Cleanup and verification

Pass the option and remove the style change when PoraUI offers it. Run `blood test packages/ui_app -k popover` and confirm that a closed popover leaves no ghost.
