# Let the palette accept text on the first frame

[Porabuild/PoraUI](https://github.com/Porabuild/PoraUI/tree/v0.4.0) · `UPSTREAM(bloodheroui/modal-focus)`

Version `0.4.0` · Platforms Desktop and Wasm · Status API gap

## Root cause

The modal layer starts at zero opacity. Blood defers focus until the field is visible, which loses text committed during the opening frame.

## Minimal repro

Open the command palette with Cmd+K, draw one frame and commit text to the query field. With the default fade, the field has yet to receive focus.

## Proposed fix

Expose a panel option that admits initial focus immediately and preserves the backdrop transition.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/command_palette.blood`](../../packages/ui_app/command_palette.blood) — the modal's own entrance is off, so the palette times one.
- [`packages/ui_app/modals.blood`](../../packages/ui_app/modals.blood) — the fading layer rejects field focus on the opening frame.

<!-- /sites -->

## Cleanup and verification

Remove the layer style change and the palette's own entrance timing when the panel supports immediate focus. Run the command palette tests for opening, typing and Escape on desktop and compact surfaces.
