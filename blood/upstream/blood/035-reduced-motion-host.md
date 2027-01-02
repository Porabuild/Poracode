# Report the reduced-motion preference and its changes

[anomalyco/blood](https://github.com/anomalyco/blood) · `UPSTREAM(blood/reduced-motion-host)`

Version `0.0.30` · Platforms macOS, Windows, Linux, Wasm browser and PWA · Status API gap

## Root cause

`CAP_REDUCE_MOTION` in `ui/window/caps.blood` is reserved and no host advertises it. Desktop hosts do not report the OS setting. `ui.web/js/host.js` reads the media query once at open and observes no change.

## Minimal repro

Run a desktop or web Blood app, then turn on the OS reduce-motion setting. The app keeps animating until restart on the web, and always on desktop.

## Proposed fix

Deliver the initial preference and later changes through the host ABI and advertise `CAP_REDUCE_MOTION`: NSWorkspace accessibility notifications, `SPI_GETCLIENTAREAANIMATION` with `WM_SETTINGCHANGE`, the XDG appearance portal with the GNOME animation setting, and a `matchMedia` change listener.

## Poracode workarounds

<!-- sites -->

- [`packages/app_web/browser/transport.js`](../../packages/app_web/browser/transport.js) — forward the media query and its changes to the surface.
- [`packages/shell_desktop/tray_bus.h`](../../packages/shell_desktop/tray_bus.h) — read the Linux appearance portal, then GNOME.
- [`packages/shell_desktop/tray_darwin.h`](../../packages/shell_desktop/tray_darwin.h) — observe the macOS accessibility setting.
- [`packages/shell_desktop/tray_windows.h`](../../packages/shell_desktop/tray_windows.h) — read the Windows client-area animation setting.

<!-- /sites -->

## Cleanup and verification

Remove the host observers when Blood delivers the preference. Run `blood test packages/shell_desktop packages/app_web` and `node --test blood/tests/reduced-motion-transport.test.mjs`, then toggle the OS setting on each desktop with the app open.
