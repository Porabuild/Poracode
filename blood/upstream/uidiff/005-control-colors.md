# Small icon and border colors can escape the global palette

[Porabuild/uidiff](https://github.com/Porabuild/uidiff/tree/259f624857bbe01c5b4674a03c00fa93f7169347) · `UPSTREAM(uidiff/control-colors)`

Version `1.0.3` · Platforms All CLI platforms · Status Fixed in 1.0.4

[`src/inspect.blood`](https://github.com/Porabuild/uidiff/blob/259f624857bbe01c5b4674a03c00fa93f7169347/src/inspect.blood#L89) · [`src/inspect.blood`](https://github.com/Porabuild/uidiff/blob/259f624857bbe01c5b4674a03c00fa93f7169347/src/inspect.blood#L169) · [`src/main.blood`](https://github.com/Porabuild/uidiff/blob/259f624857bbe01c5b4674a03c00fa93f7169347/src/main.blood#L1451)

## Root cause

`extract_palette` samples every other pixel above 500,000 pixels, merges nearby swatches and retains eight. A 1px rule can sit between samples. On large pairs `analyze_tokens` ignores reference swatches below 0.1% and new candidate swatches below 0.5%. A foreground color can also be present elsewhere on the page.

## Minimal repro

On a black 1080×720 canvas recolor a single 16×16 white glyph to `#991155` at (100,100). It occupies 0.033% of the frame. Compare `uidiff tokens --json ref.png after.png` with the same command plus `--crop 80,80,64,64`. The [focused crop test](../../tests/ui-diff.test.mjs) builds this fixture.

## Proposed fix

[Version 1.0.4](https://github.com/Porabuild/uidiff/commit/dd06c0fdba94f2529889f454a2ba2f91ae4ce4aa) adds matched control rectangles, local backgrounds, ink, border samples and grouped color maps. The 1.0.3 thresholds above are historical. The earlier request follows.

Support `--ref-tree`, `--after-tree` and `--scale` in tokens mode. Pair controls by role and accessible name, then sample their clipped boxes at full resolution. Report background, border and glyph deltas against local adjacent colors with the control id, sample count, OKLab distance and contrast. Keep whole-page swatches too.

## Poracode workarounds

<!-- sites -->

- [`tests/ui-diff.test.mjs`](../../tests/ui-diff.test.mjs) — Version 1.0.4 covers per-control sampling. Keep the shifted-ink regression.

<!-- /sites -->

## Cleanup and verification

Remove per-region token subprocesses after the single run reports these changes. Test the glyph, a 1px divider on an odd scanline and a switch tint in both themes. Require an unchanged control in the same scene to remain clean.
