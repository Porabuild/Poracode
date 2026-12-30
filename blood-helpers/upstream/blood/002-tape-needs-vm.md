# `std.Tape` tests do not run under `--guard`

- **Upstream:** `anomalyco/blood@v0.0.25`
- **Platforms:** All
- **State:** Reproduced on 0.0.23 and 0.0.25. Fixed in Blood `0.0.28` — ready to drop in the `blood-helpers/` `0.0.28` upgrade PR (`002-tape-needs-vm.blood` passes `blood test --guard` on `0.0.28`; keep while `blood-helpers/workspace.blood` is pinned to `0.0.25`).
- **Tracking:** Fixed in `0.0.28` via PR [#7135](https://github.com/anomalyco/blood/pull/7135) + PR [#10222](https://github.com/anomalyco/blood/pull/10222)
- **Tag:** `UPSTREAM(blood/tape-needs-vm)`

## Cause

`blood test --guard` uses the native engine, and a tape, a search or a trace needs the VM. A workspace that contains one tape test cannot be tested under the guard as a whole.

## Repro

Run `blood test --guard` on a package with [002-tape-needs-vm.blood](002-tape-needs-vm.blood): `tape, search and trace require VM execution`. It passes with `--fuzz 5`.

## Proposed fix

Skip tape tests under `--guard` with a notice, or support tapes in the guarded engine.

## Workaround

- `scripts/build.py`: `fuzz` copies the workspace, adds the drivers from `fuzz/` and tests the copy without the guard.

## Removal

- [ ] The repro passes or is skipped under `--guard`.
- [ ] Move the drivers next to their packages and delete the copy.
- [ ] `python3 scripts/build.py --verify` runs every driver.
