# Avoid a second coverage ramp around a translucent frosted panel

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/frost-coverage)`

Version `0.0.30` · Platforms macOS Metal · Status Confirmed bug ([#13177](https://github.com/anomalyco/blood/issues/13177))

## Root cause

[`fs_frosted`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/mac/shaders.metal.inc#L1072) applies the rounded coverage to the blurred base before `quad_fs` applies that same coverage again to the tint. A half-covered edge of an opaque panel ends up with 25% of the blur showing through the edge. A bright neighbor can therefore light up a dark panel’s corners.

## Minimal repro

On a dark surface, draw a bright word just beyond an 8pt radius panel. Set `ui.Style {overlay:true,blocks_input:false,frost:1.0,border_w:0.0}` with an opaque dark fill. At 2×, compare the edge to a matching panel with frost off. Their edge colors should agree for an opaque fill. In `tmp/blood/chrome-21.log` the independent strict RGB report counted two extra corner fragments on the Home caption, two on Search and two on Terminal.

## Proposed fix

[The patch](021-frost-coverage.patch) compensates the first pass on plain borderless rectangles for the tint that follows. For coverage `c` and tint alpha `a`, the desired blur weight is `c × (1 − a)` at full frost. Divide by the remaining contribution `1 − c × a` before applying the tint. Leave glass, gradient and border materials unchanged. [The numeric guard](frost-coverage.py) exercises the corner and clip products, opaque and transparent limits and partial frost.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/panels.blood`](../../packages/ui_app/panels.blood) — inset_frost limits the second coverage pass to the panel interior.

<!-- /sites -->

## Cleanup and verification

After an upstream fix remove `inset_frost` and apply the overlay's frost directly to the shared panel. Run `python3 blood/upstream/blood/frost-coverage.py` and `python3 blood/scripts/visual_parity.py --scene kit-chrome --variant main --surface electron --guard-kit`. Inspect the corners of the Home, Search and Terminal captions over real content in both themes. Recheck that arrows and keyboard focus remain attached to their own buttons.
