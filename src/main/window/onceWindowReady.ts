import type { BrowserWindow } from "electron";

/** How long a loaded page may still take to report its first paint. */
const FIRST_PAINT_GRACE_MS = 250;

/**
 * Run `reveal` once the window can be shown without a flash.
 *
 * Electron reports that with `ready-to-show`, on the first paint. A Wayland
 * compositor may ask a hidden window for no frames at all, so on Linux the
 * event can stay away and the window would never open. There a finished page
 * load reveals the window as well.
 */
export function onceWindowReady(
  window: BrowserWindow,
  reveal: () => void,
  platform: NodeJS.Platform = process.platform,
): void {
  let revealed = false;
  const revealOnce = () => {
    if (revealed || window.isDestroyed()) return;
    revealed = true;
    reveal();
  };
  window.once("ready-to-show", revealOnce);
  if (platform !== "linux") return;
  window.webContents.on("did-finish-load", () => {
    if (!revealed) setTimeout(revealOnce, FIRST_PAINT_GRACE_MS);
  });
}
