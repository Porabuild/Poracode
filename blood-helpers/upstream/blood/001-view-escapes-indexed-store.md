# Storing a view over a `Vec` element is reported as an escape

- **Upstream:** `anomalyco/blood@v0.0.30`
- **Platforms:** All
- **State:** Reproduced on 0.0.25, 0.0.28 and 0.0.30. 0.0.23 accepts it.
- **Tracking:** [#13174](https://github.com/anomalyco/blood/issues/13174) (filed under `SDSLeon`, reproduced on `0.0.28`). Labelled `needs-retest` upstream.
- **Tag:** `UPSTREAM(blood/view-escapes-indexed-store)`

## Cause

A function stores one borrowed `DocNode` over an element of a local `Vec` and writes unrelated bytes to a `mut` parameter. The ownership check then treats the bytes as a borrow of the node. A caller that returns the owned text from a closure is refused with `view_escapes`, far from the cause. #8147 fixed a related case (#8021) in 0.0.25, but not this one. Binding a temporary first does not help.

## Repro

[001-view-escapes-indexed-store.blood](001-view-escapes-indexed-store.blood) fails `blood check` and passes without `values[0] = child`.

## Proposed fix

Keep an indexed store inside the `Vec` it writes to, as #8147 does for other open slot stores, and add the repro as a regression test.

## Workaround

- `common/serde.blood`: `put_ordered` appends the repeated member and points the index at it.

## Removal

- [ ] The repro passes `blood check`.
- [ ] Remove the tag and this note. The code can stay, because it costs nothing extra.
- [ ] `blood test --guard common hook` passes, including the test of repeated members.
