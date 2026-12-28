# Contrast checks only run for single images

[Porabuild/uidiff](https://github.com/Porabuild/uidiff/tree/259f624857bbe01c5b4674a03c00fa93f7169347) · `UPSTREAM(uidiff/pair-contrast)`

Version `1.0.3` · Platforms All CLI platforms · Status Confirmed gap

[`src/inspect.blood`](https://github.com/Porabuild/uidiff/blob/259f624857bbe01c5b4674a03c00fa93f7169347/src/inspect.blood#L176) · [`src/main.blood`](https://github.com/Porabuild/uidiff/blob/259f624857bbe01c5b4674a03c00fa93f7169347/src/main.blood#L1451)

## Root cause

`analyze_tokens` emits `CONTRAST_LOW` only in its single-image branch. The two-image branch measures palette deltas. A pair with the same low-contrast swatch can pass even though the candidate alone is flagged.

## Minimal repro

Paint an 80×40 `#303030` block on a black 400×200 image. Pass two identical copies to `uidiff tokens --json` and then pass only the candidate. The single-image result flags low contrast. The pair does not.

## Proposed fix

Share the contrast analyzer between modes. In pair mode return candidate findings plus inherited versus introduced status, and allow consumers to gate these independently of palette drift.

## Poracode workarounds

<!-- sites -->

- [`tests/ui-diff.mjs`](../../tests/ui-diff.mjs) — inspectColors checks the candidate separately to catch CONTRAST_LOW.

<!-- /sites -->

## Cleanup and verification

Drop the extra single-image execution while retaining its reported values and status. Run the recolored-glyph and identical-low-contrast checks in [ui-diff.test.mjs](../../tests/ui-diff.test.mjs).
