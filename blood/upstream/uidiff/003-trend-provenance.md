# Trend comparisons lack a build and option fingerprint

[Porabuild/uidiff](https://github.com/Porabuild/uidiff/tree/259f624857bbe01c5b4674a03c00fa93f7169347) · `UPSTREAM(uidiff/trend-provenance)`

Version `1.0.3` · Platforms All CLI platforms · Status API gap

[`src/main.blood`](https://github.com/Porabuild/uidiff/blob/259f624857bbe01c5b4674a03c00fa93f7169347/src/main.blood#L428)

## Root cause

`compute_trend_from_json` has no executable identity. Two runs can use the same reference hash and different matching algorithms, crop semantics, threshold settings or profiles. A numerical delta alone then misstates what changed.

## Minimal repro

Keep the images unchanged. Compare once with strict settings, then compare using the same `--previous` file after switching the CLI build or pixel thresholds. Inspect `trend.comparable` and the stored metadata.

## Proposed fix

Emit a versioned analysis fingerprint containing algorithm revision, profile, thresholds, crop, alignment, control scale, ignore regions and input tree identity. Report why a trend is incomparable. Permit explicit migration for known-equivalent profile aliases.

## Poracode workarounds

<!-- sites -->

- [`tests/ui-diff.mjs`](../../tests/ui-diff.mjs) — inspectProfile checks the prior engine and comparison scope before showing a trend.
- [`tests/ui-diff.mjs`](../../tests/ui-diff.mjs) — tool fingerprints the actual executable for each comparison history.

<!-- /sites -->

## Cleanup and verification

Remove the sidecar binary hash and scope comparison only when the CLI invalidates incompatible histories. Keep the two histories separate. Run the tool-update and profile-rename cases in [ui-diff.test.mjs](../../tests/ui-diff.test.mjs).
