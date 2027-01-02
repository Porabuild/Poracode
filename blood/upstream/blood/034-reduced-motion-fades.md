# Stop fades and exit ghosts under reduced motion

[anomalyco/blood](https://github.com/anomalyco/blood) · `UPSTREAM(blood/reduced-motion-fades)`

Version `0.0.28` · Platforms Desktop, Wasm browser and PWA · Status Confirmed gap

## Root cause

`Curve.resolve` in `ui/motion/track.blood` snaps only the `Geometry` channel under `MotionPref.Reduced`. Fades keep their curve, and `keep_ghosts` drops exit ghosts only under `Instant`. `ui.web` `Surface.open` maps the browser preference to `Reduced`, so dialogs, scrims and popovers still animate.

## Minimal repro

Enable reduced motion, open the web client and open then close a dialog. The scrim and panel cross-fade over several frames. CSS `transition: none` would change in one frame.

## Proposed fix

Offer a preference, or define `Reduced`, so that opacity and color fades and exit ghosts settle in one frame. Map the browser and OS preference to it.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/bridge.blood`](../../packages/app_web/bridge.blood) — a live change snaps every channel, as on open.
- [`packages/app_web/surface.blood`](../../packages/app_web/surface.blood) — snap every channel, because ui.web maps the preference to .Reduced.
- [`packages/shell_desktop/desktop_policy.blood`](../../packages/shell_desktop/desktop_policy.blood) — use .Instant on both windows, since .Reduced still fades and ghosts exits.

<!-- /sites -->

## Cleanup and verification

Restore the default preference mapping when upstream stops the fades. Run `blood test packages/ui_app -k motion` and `python3 blood/scripts/visual_parity.py --verify-motion --compare-reference`.
