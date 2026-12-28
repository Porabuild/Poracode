# Text mismatch prints two identical strings

[Porabuild/uidiff](https://github.com/Porabuild/uidiff/tree/259f624857bbe01c5b4674a03c00fa93f7169347) · `UPSTREAM(uidiff/tree-text)`

Version `1.0.3` · Platforms All CLI platforms · Status Fixed in 1.0.4

[`src/tree.blood`](https://github.com/Porabuild/uidiff/blob/259f624857bbe01c5b4674a03c00fa93f7169347/src/tree.blood#L273) · [`src/tree.blood`](https://github.com/Porabuild/uidiff/blob/259f624857bbe01c5b4674a03c00fa93f7169347/src/tree.blood#L349)

## Root cause

`diff_trees` matches raw name and text. On the fuzzy path it substitutes the accessible name when the reported text is empty. The substitution can erase the difference from the report. Duplicated names and genuinely missing captions must stay distinguishable.

## Minimal repro

Compare identical images with `--ref-tree` and `--after-tree`. Use one control `[{"role":"button","label":"Connect","text":"Connect","x":0,"y":0,"w":80,"h":32}]` on both sides, clearing only the second `text`. The desktop pairing capture reports `TEXT_MISMATCH` with both strings equal to `Connect`.

## Proposed fix

[uidiff 1.0.4](https://github.com/Porabuild/uidiff/commit/dd06c0fdba94f2529889f454a2ba2f91ae4ce4aa) now treats a repeated name and an empty caption as equivalent during the first match. In the 1280×800 dark desktop PWA Crews comparison the text mismatch count fell from 20 to zero. The patch below documents the earlier reporting proposal and is superseded for that case.

Preserve the two raw text fields. Also show both names and a reason if a future fuzzy match pairs controls with unequal names. A reporting fix must leave strict matching and missing-control counts unchanged.

[Proposed patch](001-tree-text.patch)

## Poracode workarounds

<!-- sites -->

- [`tests/ui-diff.test.mjs`](../../tests/ui-diff.test.mjs) — The version 1.0.4 regression test keeps both redundant and genuinely different captions covered.

<!-- /sites -->

## Cleanup and verification

Stop reopening the source JSON to disambiguate equal-looking mismatch messages. Check both the omitted-caption case and two equal names with different nonempty text. Run [the tree comparisons](../../tests/ui-diff.test.mjs) and recheck the Connect row in the pairing capture.
