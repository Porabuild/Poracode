# A draggable button needs a separate click threshold

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/drag-release)`

Version `0.0.28` · Platforms Desktop and Wasm · Status API gap ([#7144](https://github.com/anomalyco/blood/issues/7144))

[`pkg/ui/view.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/view.blood#L1660) · [`pkg/ui/routing/routes.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/routing/routes.blood)

## Root cause

`View.on_drag` takes over the release path on a draggable action. The application must separately decide whether the gesture started as a click or became a reorder. A drag that returns to the origin must not activate.

## Minimal repro

Attach a button and drag handler to the same usage chip. Press and release without motion. Repeat after moving six pixels away and returning. The first gesture should open the chip once, the second should never open it.

## Proposed fix

Offer a combined button and drag recognizer. Use maximum displacement over the whole gesture, a configurable logical-point threshold, a distinct cancellation path and one final activation. Keep keyboard activation independent.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/usage_rail.blood`](../../packages/ui_app/usage_rail.blood) — UsagePress retains the maximum movement decision for a press.
- [`packages/ui_app/usage_rail.blood`](../../packages/ui_app/usage_rail.blood) — usage_rail_action distinguishes a click from a completed drag.

<!-- /sites -->

## Cleanup and verification

Remove `UsagePress` and the handoff logic after a shared recognizer can reject stale targets. Run [rail tests](../../packages/ui_app/usage_rail_tests.blood) and [browser usage](../../tests/usage-browser.test.mjs).
