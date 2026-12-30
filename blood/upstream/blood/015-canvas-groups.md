# Join overlapping canvas strokes before applying opacity

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/canvas-groups)`

Version `0.0.28` · Platforms Desktop and Wasm · Status API gap ([#13184](https://github.com/anomalyco/blood/issues/13184))

## Root cause

[Ctx.set_alpha](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/canvas.blood#L179) multiplies the ink written by each call to `put`. CAP_ROUND rounds each segment independently. It does not create an isolated path. Overlapping translucent caps and crossing strokes accumulate twice on the GPU and in the Canvas 2D fallback. The host can composite one subtree using `Style.group_opacity`, but this requires rotation support and the single offscreen card slot. Several icons can share a frame.

## Minimal repro

Copy [canvas-groups.blood](canvas-groups.blood) to `packages/components/canvas_groups_tests.blood` in a disposable BloodHeroUI 0.2.0 checkout. Execute `blood test --guard -k "canvas group"`. At 2× and 3×, compare the alpha at `(12,12)` with `(8,12)`. Render the same two lines as one SVG group at 50% opacity. The expected interior alpha at both positions is 0.5. Independent source-over yields 0.75 at the center.

## Proposed fix

Introduce a bounded, isolated opacity group with explicit start and end records, a validated clip and stroke range, and no ABI change to old ungrouped frames. Render joined strokes as a single coverage mask, preserving round joins and the union of separate subpaths, then apply group alpha once. Use a pooled alpha texture on GPU targets and an offscreen canvas on Canvas 2D. Invalidate reuse on path, scale, transform, clip or pixel grid changes. A per-segment alpha correction cannot handle arbitrary intersections.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/button_controls.blood`](../../packages/ui_app/button_controls.blood) — Resolve uniform icon backgrounds once until the canvas supports isolated groups.

<!-- /sites -->

## Cleanup and verification

Exercise the repro on Metal, D3D12, Vulkan, WebGPU and Canvas 2D. Verify matching center and arm alpha, clipped and rotated joins, disabled colors over a gradient and zero steady-state allocations. Replace the [known-ground and tile path](../bloodheroui/015-icon-opacity.md) only after all backends have group support.
