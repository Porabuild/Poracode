# Reply to the private cursor position request

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/vt-decxcpr)`

Version `0.0.28` · Platforms Portable VT on desktop and Wasm · Status API gap ([#10617](https://github.com/anomalyco/blood/issues/10617))

## Root cause

[`screen_dispatch_csi`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/vt/ops.blood#L2902) handles a private color-scheme query and returns. Its ordinary status arm implements CPR. The private form used by xterm clients never reaches it.

## Minimal repro

Move the cursor to row 3, column 9 and send `CSI ? 6 n` in two fragments. [The test](vt-decxcpr.blood) expects one reply `CSI ? 3 ; 9 R`, then an ordinary CPR reply. A printer status query and a cancelled CSI must produce no bytes.

## Proposed fix

[The patch](022-vt-decxcpr.patch) emits the xterm-compatible private response through the existing bounded reply sink, using one-based buffer coordinates. Preserve the color-scheme branch and the standard origin-relative CPR behavior.

## Poracode workarounds

<!-- sites -->

- [`packages/state/terminal_controls.blood`](../../packages/state/terminal_controls.blood) — hand the private cursor reply to the same bounded event sink and replay gate as ordinary CPR.

<!-- /sites -->

## Cleanup and verification

Run [the isolated repro](exercise_vt.py) with the locked release and the proposals. Once upstream emits the private reply, remove `terminal_private_position` and the private dispatch from `TerminalControls.before`. Run the guarded terminal replay tests. Expect exactly one private response on live input and none written to the PTY for historical queries, including an escaped request spanning two writes.
