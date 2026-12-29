# Honor an explicit disabled button palette on every child

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/disabled-paint)`

Version `0.2.0` · Platforms Native, WebGPU, Canvas 2D · Status API gap

## Root cause

[`button_with_target`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/buttons/button.blood#L119) always derives a new disabled palette in light mode. The tertiary button mixes muted with the background and enforces a contrast target. The icon is emitted separately with this derived ink. A caller with an already resolved accessible disabled palette can set the theme, yet the glyph still receives a second wash.

## Minimal repro

Draw a disabled tertiary icon-only `ArrowUp` using the light theme, a foreground and muted ink of `#68686f`, and `disabled_opacity = 1`. Observe the center stroke. In the compact composer comparison it was `#717178` on all three engines. The CSS source and the actual React stroke were both `#68686f`.

## Proposed fix

[The patch](023-disabled-paint.patch) adds a small `Button.disabled_paint` enum. With `.AsProvided`, use the supplied theme’s final fill, foreground and edge for the action, label, icon and progress art without another layer of opacity. Preserve automatic contrast adjustment for callers using the defaults. The opt-in palette does not change hit testing, accessible state, or focus.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/icon_controls.blood`](../../packages/ui_app/icon_controls.blood) — Apply the resolved disabled foreground to the same monochrome icon as its label.

<!-- /sites -->

## Cleanup and verification

Run [the proposal guard](disabled-paint-repro.blood) via `python3 blood/upstream/exercise_hero.py`. After upgrading, pass the precomputed palette to `hero.Button` and remove just the disabled stroke rewrite in `fit_button_glyph`. Keep the independent geometry adaptation until issues 005 and 007 ship. Run `python3 blood/scripts/visual_parity.py --scene kit-buttons --variant composer --guard-kit` and verify all ten captures, disabled click refusal and the exact disabled stroke on both schemes.
