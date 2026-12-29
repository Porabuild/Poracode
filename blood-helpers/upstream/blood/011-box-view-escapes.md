# A view of a boxed value in an enum is reported as an escape

- **Upstream:** `anomalyco/blood@v0.0.25`
- **Platforms:** All
- **State:** Reproduced on 0.0.25.
- **Tag:** `UPSTREAM(blood/box-view-escapes)`

## Cause

A match binds the `Box<T>` of an enum variant, and the function returns `b.view()` with `from { v }`. The ownership check ties the view to the binding `b` and not to `v`, and refuses it with `view_escapes`. The same function over `Vec<T>` with `b[0]` is accepted, although both own one heap block.

## Repro

[011-box-view-escapes.blood](011-box-view-escapes.blood) fails `blood check`. It passes with `Held(Vec<Item>)` and `.Some(b[0])`.

## Proposed fix

Trace a view of `Box.view` through the binding to the matched value, as for an element of a `Vec`.

## Workaround

- `hostdb-writer/value.blood`: `J.Obj` holds a `Vec` with exactly one map. A map inside the enum would make every JSON value 136 bytes large instead of 32, and a whole transcript needs 34 MiB more.

## Removal

- [ ] The repro passes `blood check`.
- [ ] `J.Obj` can hold a `Box<Map<str, J>>`. Change `m[0]` to a view in every match on `.Obj`, then remove the tag and this note.
- [ ] `blood test --guard hostdb` passes, and the transcript in `scripts/hostdb_benchmark.py` needs no more memory.
