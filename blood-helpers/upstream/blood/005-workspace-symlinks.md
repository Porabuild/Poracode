# A load refuses symlinks

- **Upstream:** `anomalyco/blood@v0.0.30`
- **Platforms:** All
- **State:** Reproduced on 0.0.25, 0.0.28 and 0.0.30.
- **Tracking:** [#4052](https://github.com/anomalyco/blood/issues/4052) (open duplicate; reproduced on `0.0.28`)
- **Tag:** `UPSTREAM(blood/workspace-symlinks)`

## Cause

A load reads only the regular files of a package. The rule is deliberate, but a link anywhere in a package stops the build, so vendored C inputs must be copied.

## Repro

`ln -s main.blood a/link.blood && blood check`: `is a symbolic link, and a load reads only a package's own regular files`.

## Proposed fix

Allow C inputs from a declared external folder, see [003](003-clang-search-env.md). The rule for Blood sources can stay.

## Workaround

- `scripts/build.py`: `copy_workspace` and `main` fail early on a link.
- `scripts/libraries.py`: `stage_files` copies headers and archives into `vendor/`.
- `scripts/macos_universal.py`: `main` checks for links and copies the Intel archives.

## Removal

- [ ] If upstream accepts external C inputs, stop copying them into `vendor/`.
- [ ] Remove the checks and build all four targets.
