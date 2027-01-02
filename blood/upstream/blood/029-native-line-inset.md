# Match CSS 50/50 half-leading on untrimmed `Font.line_height` runs

[anomalyco/blood](https://github.com/anomalyco/blood) · `UPSTREAM(blood/native-line-inset)`

Version `0.0.30` · Platforms macOS Metal, Linux Vulkan, Windows D3D12 (native text renderers) · Status Reproduced ([#13331](https://github.com/anomalyco/blood/issues/13331))

## Root cause

In Blood `0.0.30`, `pkg/ui/ui_clips.h` (`ui_line_inset`) distributes extra leading on untrimmed explicit-`line_height` runs (`trim_line_height: false`, `0x80000000` in `Font.run_style()`) proportionally to `baseline / natural` (~78% top, 22% bottom) instead of CSS's 50/50 half-leading `(h + asc - desc) * 0.5`. On 12/18px single-line text (such as `InlineAlert` rows in `kit-surfaces`), this shifts glyphs downward by ~1.0–1.5 pt (`3 px` at 2×) relative to Chromium/Electron and `ui.web`.

## Minimal repro

Render a single-line `poraui.text` with `size: 12.0, line_height: 18.0` (which sets `trim_line_height: false`) in a bordered box on macOS Metal at 2× and compare with Electron. In `kit-surfaces/main/electron/{dark,light}/1280x800/metal`, all four `InlineAlert` labels shifted downward by `dy = +3 px`.

## Proposed fix

Add a CSS half-leading option or split positive extra leading 50/50 (`(pitch - natural) * 0.5`) in `ui_line_inset` / `ui.line_inset` so native backends match CSS `line-height` and `ui.web`.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/appearance_theme.blood`](../../packages/ui_app/appearance_theme.blood) — normalize_css_line_height keeps native explicit line_height text on CSS 50/50 half-leading.
- [`packages/ui_app/field_controls.blood`](../../packages/ui_app/field_controls.blood) — Center the first multiline Geist run within the CSS line box on Metal.

<!-- /sites -->

## Cleanup and verification

Once native `ui_line_inset` matches CSS 50/50 half-leading (or exposes a CSS half-leading mode), remove `normalize_css_line_height` from `appearance_theme.blood` and `app.blood` and re-run `python3 blood/scripts/visual_parity.py --scene kit-surfaces kit-chrome --surface electron --theme dark light --size 1280x800`.
