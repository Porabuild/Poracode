# Cropped images and full-frame control trees use different origins

[Porabuild/uidiff](https://github.com/Porabuild/uidiff/tree/259f624857bbe01c5b4674a03c00fa93f7169347) · `UPSTREAM(uidiff/crop-coordinates)`

Version `1.0.3` · Platforms All CLI platforms · Status API gap

[`src/main.blood`](https://github.com/Porabuild/uidiff/blob/259f624857bbe01c5b4674a03c00fa93f7169347/src/main.blood#L1178) · [`src/main.blood`](https://github.com/Porabuild/uidiff/blob/259f624857bbe01c5b4674a03c00fa93f7169347/src/main.blood#L1186) · [`src/tree.blood`](https://github.com/Porabuild/uidiff/blob/259f624857bbe01c5b4674a03c00fa93f7169347/src/tree.blood#L218)

## Root cause

`load_pair_parallel` crops the images. The subsequent control correlation and `diff_trees` calls receive the complete unshifted trees. The API has no coordinate-space flag for a full-page tree used with a pixel crop.

## Minimal repro

At DPR 2 put the button at CSS `(55,105)` with size `10×10`. Pass `--crop 100,200,80,80 --scale 2` and the original trees. The corresponding change is at local pixel `(10,10)`, while the control still maps to `(110,210)`. Add an unrelated control outside the crop and remove it on the other side.

## Proposed fix

Accept `--tree-space viewport|crop`. In viewport mode convert each image crop to CSS units, intersect rectangles, rebase to the correct origin, then compute matches. Preserve doubles until rendering. Keep crop-local mode for existing consumers.

## Poracode workarounds

<!-- sites -->

- [`tests/ui-diff.mjs`](../../tests/ui-diff.mjs) — inRegion clips both control trees before a native pixel crop.

<!-- /sites -->

## Cleanup and verification

Delete `inRegion` and the temporary clipped tree writes once the CLI supports viewport coordinates. Run the independent comment and commit region cases in [ui-diff.test.mjs](../../tests/ui-diff.test.mjs), including unequal origins, clipping and scale 2.
