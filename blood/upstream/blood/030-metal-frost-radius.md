# Expose configurable blur radius on macOS Metal `frost` surfaces

[anomalyco/blood](https://github.com/anomalyco/blood) · `UPSTREAM(blood/metal-frost-radius)`

Version `0.0.30` · Platforms macOS Metal · Status API gap ([#13332](https://github.com/anomalyco/blood/issues/13332))

## Root cause

In Blood `0.0.30`, `pkg/ui/style.blood` (`ui.Style`) exposes only `frost: f32` (opacity/strength `0..1`) with no blur radius or sigma field. `pkg/ui/mac/shaders.metal.inc` (`fs_blur`, lines 981–1007) hardcodes a 9-tap separable Gaussian (`BLUR_WEIGHTS[5]`) across 6 ping-pong passes at 3 fixed spacings on half-point targets.

On light-theme Electron tooltips (`backdrop-filter: blur(24px) saturate(110%)`, `--overlay: oklch(0.99 0.002 286)`), Chromium's wider `24px` blur kernel pulls in the hovered rail button 5 pt to the left (producing `[250, 250, 253]` over `#f6f6f9`), while Blood `0.0.30` Metal's narrower fixed blur kernel samples pure `#f6f6f9` (producing `[251, 252, 253]`, ΔG = +2 on `New thread`, `rail-settings`, and `Show sidebar`). Blood `0.0.25` masked this by accidentally casting box shadow inside the tooltip interior; Blood `0.0.28` fixed `has_shadow` to exterior-only (`fill_cov < 1.0f`).

## Minimal repro

Run `python3 blood/scripts/visual_parity.py --scene kit-chrome --variant main --surface electron --theme light --guard-kit` on macOS Metal at 2×. Compare the leading inset tint of the `New thread`, `rail-settings`, and `Show sidebar` tooltips: Electron renders `[250, 250, 253]` while Blood `0.0.30` Metal renders `[251, 252, 253]` (pixel values measured on 0.0.28) (strict geometry, controls, and token checks all exit 0 with `fg_iou >= 0.995`).

## Proposed fix

Add an optional `frost_radius: f32` (or blur sigma) field to `ui.Style` and scale the `fs_blur` kernel spacing in `pkg/ui/mac/shaders.metal.inc` so native frosted panels can match CSS `backdrop-filter: blur(24px)`.

## Poracode workarounds

<!-- sites -->

- [`tests/kit/swatch-support.mjs`](../../tests/kit/swatch-support.mjs) — require the exact reviewed light Metal tooltip capture when Metal's fixed frost kernel differs by two green steps.

<!-- /sites -->

## Cleanup and verification

Once Blood exposes a configurable Metal `frost` blur radius, set `24.0` on `sidebar_tooltip`'s `inset_frost` quad, remove `reviewHintTint`, `reviewed-hint-tint.json`, and `verified_hint_tint`, and re-run `python3 blood/scripts/visual_parity.py --scene kit-chrome --variant main --surface electron --theme light --guard-kit`.
