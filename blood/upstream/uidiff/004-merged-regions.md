# One large changed region can swallow independent controls

[Porabuild/uidiff](https://github.com/Porabuild/uidiff/tree/259f624857bbe01c5b4674a03c00fa93f7169347) · `UPSTREAM(uidiff/merged-regions)`

Version `1.0.3` · Platforms All CLI platforms · Status Reproduced

[`src/diff.blood`](https://github.com/Porabuild/uidiff/blob/259f624857bbe01c5b4674a03c00fa93f7169347/src/diff.blood#L505) · [`src/diff.blood`](https://github.com/Porabuild/uidiff/blob/259f624857bbe01c5b4674a03c00fa93f7169347/src/diff.blood#L1569)

## Root cause

`extract_dilated_components` joins nearby changes. A page-spanning background delta can turn a missing comment action or an altered commit footer into part of a single CHANGED rectangle. The full viewport measurement remains valid.

## Minimal repro

Run the test named `a full-height change cannot bury the commit footer` in [ui-diff.test.mjs](../../tests/ui-diff.test.mjs). Use a full-height background change and a removed footer control. Compare the full-frame boxes with the separate commit crop.

## Proposed fix

Allow named control groups to produce independent, local boxes and crops in the same pass. Preserve the full result, identify the containing component, and record a stable history key for each group.

## Poracode workarounds

<!-- sites -->

- [`tests/ui-diff.mjs`](../../tests/ui-diff.mjs) — inspectRegions keeps the comment editor and the commit footer observable independently.

<!-- /sites -->

## Cleanup and verification

Remove the repeated focused comparisons after the CLI can emit the same independent measurements. Verify simultaneous review and commit groups, separate histories and cleanup when one disappears using [ui-diff.test.mjs](../../tests/ui-diff.test.mjs).
