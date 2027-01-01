# Inset native traffic lights in a full-size content window

[anomalyco/blood](https://github.com/anomalyco/blood) · `UPSTREAM(blood/hidden-inset)`

Version `0.0.28` · Platforms macOS · Status Reproduced locally

## Root cause

The standard WindowHost surface uses a transparent AppKit titlebar with default button placement. Its unified toolbar option changes the titlebar height. Neither exposes the hiddenInset position or a matching native hover tracking area. AppKit can reposition the standard buttons during layout.

## Minimal repro

Open a standard resizable window and compare its red button with a hiddenInset Electron window on the same display. In the 2× captures the standard button starts at (9, 9) points and the reference at (12, 11). Resize the window, change appearance, then move the pointer over each control and the spaces between them. A headless surface omits these buttons.

## Proposed fix

Expose a macOS inset titlebar mode that keeps the system button group and its native hover tracking area aligned through AppKit layout and fullscreen transitions.

## Poracode workarounds

<!-- sites -->

- [`packages/shell_desktop/window_chrome.m`](../../packages/shell_desktop/window_chrome.m) — Align AppKit's standard controls until WindowHost supports hiddenInset placement and hover tracking.

<!-- /sites -->

## Cleanup and verification

Switch to the native mode and remove the bridge, observer and non-Apple stub. Compare visible windows at both sizes in both themes. Check button centers, hover glyphs, focus changes, live resize, sheets and fullscreen exit. Run the [AppKit probe](../../tests/window-chrome-macos.m) before retiring the local observer tests.
