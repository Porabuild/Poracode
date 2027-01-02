# Contextual casing and mark categories need extra data

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/unicode-properties)`

Version `0.0.30` · Platforms All targets · Status Partial since 0.0.28 ([#1128](https://github.com/anomalyco/blood/issues/1128), [#11029](https://github.com/anomalyco/blood/issues/11029); combining marks via std.text.mark_kind)

[`std/text/case.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/std/text/case.blood) · [`pkg/regex/ucd/unicode16_props.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/regex/ucd/unicode16_props.blood)

## Root cause

The public `std.text` converters apply simple case mappings. Contextual final sigma, full uppercase expansions and direct combining-mark classification are separate operations. The regex tables do not provide the portable scalar interface used by these callers.

## Minimal repro

Compare `ΟΣ` at the end of a word with `ΟΣΑ` when lowercasing. Test the uppercase of `straße`. Tokenize a decomposed letter plus U+0301 and verify that the mark remains in the same word. Preserve original byte ranges throughout matching.

## Proposed fix

Expose versioned full case conversions with context and expansion offsets, plus scalar category and case-ignorable predicates. Keep the existing simple conversion API for callers that require a one-scalar result.

## Poracode workarounds

<!-- sites -->

- [`libs/poradiff/core/inline_unicode.blood`](../../libs/poradiff/core/inline_unicode.blood) — The inline tokenizer supplies Unicode mark and script ranges.
- [`packages/protocol/find_index_match.blood`](../../packages/protocol/find_index_match.blood) — FindFold.read handles contextual sigma and expansion without losing source indices.
- [`scripts/case-ranges.mjs`](../../scripts/case-ranges.mjs) — The case-ranges generator supplies Cased and Case_Ignorable.
- [`scripts/defaults.mjs`](../../scripts/defaults.mjs) — The defaults generator preserves full uppercase mappings for localized labels.

<!-- /sites -->

## Cleanup and verification

Replace only the extra case and mark tables. Keep product-specific message formatting and word-tokenization rules. Run [matching tests](../../packages/protocol/find_index_match_tests.blood) and guarded `poradiff` core tests. Regenerate and compare all catalogs before removing generated data.
