# Preserve independent title stacks across terminal fragments

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/vt-window-titles)`

Version `0.0.30` · Platforms Portable VT on desktop and Wasm · Status API gap ([#286](https://github.com/anomalyco/blood/issues/286))

## Root cause

[`screen_dispatch_csi`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/vt/ops.blood#L3291) handles window-size queries but omits window operations 22 and 23. The [terminal sink](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/vt/terminal.blood#L145) retains only the current title and icon.

## Minimal repro

Set the title to FIRST, push both names with `CSI 22 ; 0 t`, set SECOND and pop with `CSI 23 ; 0 t`. [The tests](vt-window-titles.blood) expect the title events FIRST, SECOND, FIRST. Also check a standalone icon restore, ten-entry eviction, underflow and reset.

## Proposed fix

[The patch](023-vt-window-titles.patch) keeps two ten-entry stacks per terminal. Match xterm selectors 0 for both names, 1 for the icon and 2 for the window. Pop through the normal bounded event sink and clear both stacks on reset. Never execute title text.

## Poracode workarounds

<!-- sites -->

- [`packages/state/terminal_controls.blood`](../../packages/state/terminal_controls.blood) — keep the bounded title and icon stacks across input fragments until reset.

<!-- /sites -->

## Cleanup and verification

Use [the isolated repro](exercise_vt.py), then rerun the replay and cursor-sequence guards without the two stacks in `TerminalControls`. When both VT proposals ship, drop the input interception entirely. Preserve the existing Unicode and historical query guards.
