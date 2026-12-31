# A closure that calls its own function does not link

- **Upstream:** `anomalyco/blood@v0.0.25`
- **Platforms:** All
- **State:** Reproduced on 0.0.25. Fixed in Blood `0.0.28` — ready to drop in the `blood-helpers/` `0.0.28` upgrade PR (`010-recursive-closure-callback.blood` passes `check`/`build`/run on `0.0.28`; keep while `blood-helpers/workspace.blood` is pinned to `0.0.25`, drop tag & note on `0.0.28` upgrade).
- **Tracking:** Fixed in `0.0.28` via [#2598](https://github.com/anomalyco/blood/issues/2598)
- **Tag:** `UPSTREAM(blood/recursive-closure-callback)`

## Cause

A recursive function passes a closure that calls the function again. The program is refused with `unsupported link: bad_callback` when it is built. `blood check` accepts it.

## Repro

[010-recursive-closure-callback.blood](010-recursive-closure-callback.blood) fails `blood build`.

## Proposed fix

Support the recursive instance, or refuse it in `blood check` with the place of the closure.

## Workaround

- `hostdb-writer/value.blood`: `J.lift`, `J.lift_item` and `J.put_item` take a child out and put it back, so that a recursive change needs no closure.

## Removal

- [ ] The repro passes `blood build`.
- [ ] Remove the tag and this note. The helpers can stay.
