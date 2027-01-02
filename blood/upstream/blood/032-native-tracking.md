# Include letter spacing in native text advances

[anomalyco/blood](https://github.com/anomalyco/blood) · `UPSTREAM(blood/native-tracking)`

Version `0.0.30` · Platforms Native desktop · Status Reproduced on macOS

## Root cause

The View cache encodes spacing in the feature bits. Its cold fallback includes spacing, but the resolved macOS measure omits it. The web glyph table already includes tracking. Poracode measures an untracked native run and adds the requested advance once per grapheme on both cold and warm paths.

## Minimal repro

Measure PULL REQUESTS in the sidebar’s 12 pt semibold face with zero and 1.44 pt tracking. On macOS the native advance is the same. The following action starts 18.72 pt too early.

## Proposed fix

Include tracking in native shaping, measurement and cache identity. Apply spacing once per grapheme, preserving combining sequences.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/appearance_theme.blood`](../../packages/ui_app/appearance_theme.blood) — Keep the heading a single shaped and accessible run with the bundled 0.12em advances.
- [`packages/ui_app/markdown.blood`](../../packages/ui_app/markdown.blood) — Include letter spacing once per grapheme in native advances.
- [`scripts/desktop_fonts.py`](../../scripts/desktop_fonts.py) — Bake the renderer heading's 0.12em tracking into the bundled semibold advances.

<!-- /sites -->

## Cleanup and verification

Once the native advance includes tracking, remove the extra spacing calculation. Run the [desktop chrome tests](../../packages/ui_app/desktop_chrome_tests.blood) and compare the sort and refresh positions in both desktop clients with zero and nonzero tracking.
