# Verify small swatches before reporting a palette change

[Porabuild/uidiff](https://github.com/Porabuild/uidiff/tree/dd06c0fdba94f2529889f454a2ba2f91ae4ce4aa) · `UPSTREAM(uidiff/swatch-search)`

Version `1.0.4` · Platforms All paired token scans · Status Confirmed bug

## Root cause

[`analyze_tokens_with_opts`](https://github.com/Porabuild/uidiff/blob/dd06c0fdba94f2529889f454a2ba2f91ae4ce4aa/src/inspect.blood#L812) compares the first 16 swatches with a shortlist of 24. A five-bit bucket that falls out of the candidate shortlist is no longer available for matching, even when hundreds of pixels still carry its color. A neighboring centroid can be far enough away to trigger `TOKEN_DRIFT`. The control and background checks are independent.

## Minimal repro

The [patch](009-swatch-search.patch) includes a guard with 64 unchanged swatches and one grey square. Shrink the square from 64×64 to 32×32. Its 1,024 pixels still have identical color but the search no longer includes them. The 3×3 and absent-square controls must still report drift.

In the 2× dark kit, the Search tooltip pair reported `#63656a` missing from Metal. The five-bit bucket had 947 samples in Electron and 478 in Blood. Neither image contained even one pixel of that exact centroid, and none of the bucket members had four neighbors in the same bucket. The effect also occurred on Terminal (901 and 481 samples) and the desktop PWA New thread tooltip (837 and 361 samples in the first WebGPU pair). All control colors matched. The first pair's underlying data is retained under `tmp/blood/swatch-study/captures`.

## Proposed fix

Keep the shortlist for presentation. On a failed match, consult the existing histogram for the same quantized bin before declaring a drift. Require its mean to pass the requested perceptual threshold and enough support to exclude isolated specks. This proposal uses at least eight samples and a quarter of the source ratio. Preserve independent per-control audits and the original compact JSON schema.

## Poracode workarounds

<!-- sites -->

- [`tests/kit/swatch-support.mjs`](../../tests/kit/swatch-support.mjs) — record the original five-bit bin independently of the CLI shortlist.
- [`tests/kit/swatch-support.mjs`](../../tests/kit/swatch-support.mjs) — require the exact reviewed capture pair and its independent full-histogram result.

<!-- /sites -->

## Cleanup and verification

Run `blood test --guard -k tokens` in a disposable copy with the patch. Check the three real captures with both control trees and a scale of two. When the CLI includes the fix, remove the diagnostic helper and its test and run the complete kit with the installed command.
