# Give tooltips independent text metrics and a viewport inset

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/tooltip-metrics)`

Version `0.2.0` · Platforms Desktop and Wasm · Status API gap

## Root cause

[`hero.tooltip`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/overlays/popover.blood#L150) fixes the label pitch at 20pt with standard typography, adds 2pt of width and forces 8pt padding. Changing `Theme.line_height` affects unrelated text. `Popover.resolve` also forces an 8pt viewport inset. This makes the position of a bottom rail hint depend on the wrong height and edge constraint.

## Minimal repro

On a 480×300 surface place a 32pt square at (8, 260) and attach a right tooltip labeled Search. The default 36pt panel ends at y=292. A 16pt label line with 8pt padding and a 12pt viewport inset needs a 32pt panel ending at y=288. Copy [the guard](tooltip-repro.blood) to `packages/components/tooltip_repro_tests.blood` to test both configurations with the real scene.

## Proposed fix

[The patch](020-tooltip-metrics.patch) adds an optional `TooltipMetrics` argument and a shared `Popover.viewport_inset`. Existing callers retain the default typography and positioning. In narrow windows constrain the requested inset so at least one point remains available.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/panels.blood`](../../packages/ui_app/panels.blood) — sidebar_tooltip sizes a nonblocking hover card from the renderer's label metrics.

<!-- /sites -->

## Cleanup and verification

Run `python3 blood/upstream/exercise_hero.py` against the pinned archive. Once released, replace the sizing and bottom-edge adjustment in `sidebar_tooltip` with `hero.tooltip` configured from the generated CSS measurements. Recheck `blood test --guard -k "sidebar tooltip"` and the delayed rail and footer hovers in `kit-chrome` on Metal, WebGPU and Canvas.
