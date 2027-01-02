# A clone returned from one branch counts as a borrow

- **Upstream:** `anomalyco/blood@v0.0.30`
- **Platforms:** All
- **State:** Reproduced on 0.0.25, 0.0.28 and 0.0.30.
- **Tracking:** [#1610](https://github.com/anomalyco/blood/issues/1610) (open duplicate; reproduced on `0.0.28`)
- **Tag:** `UPSTREAM(blood/conditional-clone-borrows)`

## Cause

A function returns `s.clone()` in one branch and other text in another. Its result is owned, but the ownership check records it as a borrow of `s`. A caller that passes a slice of a local and returns the result is refused with `view_escapes`. An unconditional `s.clone()` is accepted.

## Repro

[009-conditional-clone-borrows.blood](009-conditional-clone-borrows.blood) fails `blood build` and passes when both branches build new text, for example with `"$s"`. `blood check` alone does not report it.

## Proposed fix

Treat the result of `.clone()` on an owned type as fresh in every branch, and add the repro as a regression test.

## Workaround

- `hostdb-writer/text.blood`: `own` copies text with an interpolation. Functions that return a copy in one branch call it.

## Removal

- [ ] The repro passes `blood build`.
- [ ] `own` can become `s.clone()`, then remove the tag and this note.
- [ ] `blood test --guard hostdb` passes.
