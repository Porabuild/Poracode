# A GUI program needs EDITBIN

- **Upstream:** `anomalyco/blood@v0.0.25`
- **Platforms:** Windows
- **State:** Not retested on 0.0.25. Fixed in Blood `0.0.28` — ready to drop in the `blood-helpers/` `0.0.28` upgrade PR (`-Wl,/SUBSYSTEM:WINDOWS` + auto `/ENTRY:mainCRTStartup`; keep while `blood-helpers/workspace.blood` is pinned to `0.0.25`, drop the `EDITBIN` step on `0.0.28` upgrade with Windows verification).
- **Tracking:** Fixed in `0.0.28` via PR [#401](https://github.com/anomalyco/blood/pull/401) + PR [#6451](https://github.com/anomalyco/blood/pull/6451)
- **Tag:** `UPSTREAM(blood/gui-subsystem)`

## Cause

Blood links console programs, and a console program that a GUI starts opens a console window. The FFI guides of 0.0.23 and 0.0.25 list `-Wl,/SUBSYSTEM:WINDOWS`. The linker then expects `WinMainCRTStartup` by default, and the helpers have only `main`. The flag has not been tried here.

## Repro

On Windows, build `hook.main` and read the subsystem with `dumpbin /HEADERS`: 3, console.

## Proposed fix

Add a subsystem option to the Windows settings that keeps `mainCRTStartup` as the entry point.

## Workaround

- `scripts/windows_release.py`: `finish` runs EDITBIN on the programs in `lab.GUI`.
- `.github/workflows/_blood-helpers.yml`: the MSVC step provides EDITBIN.

## Removal

- [ ] Try the link flag in the manifests of the programs in `lab.GUI`.
- [ ] `windows_subsystem` returns 2, the standard streams still work, and the `console` case passes.
