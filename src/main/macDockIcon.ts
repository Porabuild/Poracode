import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { app, nativeImage } from "electron";

/** Persisted once per app version: the Dock only needs the override after an update. */
const DOCK_ICON_STAMP_FILE = "dock-icon-refresh.json";
/** Give the Dock time to consume the image before releasing the native buffer. */
const DEFAULT_CLEAR_DELAY_MS = 5_000;

export interface MacDockIconOptions {
  /** Test seam; defaults to Electron's userData directory. */
  readonly userDataPath?: string;
  /** Test seam; defaults to `app.getVersion()`. */
  readonly appVersion?: string;
  /** How long the Dock keeps the override before it is cleared. */
  readonly clearDelayMs?: number;
}

interface DockIconStamp {
  readonly version: string;
}

function readStamp(path: string): DockIconStamp | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<DockIconStamp>;
    return typeof parsed.version === "string" ? { version: parsed.version } : null;
  } catch {
    return null;
  }
}

/**
 * Force the Dock to read the channel-specific icon from the newly installed
 * bundle. macOS can retain the previous icon when an updater replaces an app
 * in place under the same bundle identifier.
 *
 * The override pins a 32 MB native image buffer for as long as it is set, so
 * it is applied at most once per app version (an update changes the version)
 * and then cleared once the Dock has consumed it.
 */
export function refreshMacDockIcon(
  platform: NodeJS.Platform = process.platform,
  resourcesPath: string = process.resourcesPath,
  options: MacDockIconOptions = {},
): void {
  if (platform !== "darwin" || !app.isPackaged) return;

  let stampPath: string;
  try {
    stampPath = join(options.userDataPath ?? app.getPath("userData"), DOCK_ICON_STAMP_FILE);
  } catch {
    // Without a writable userData path the refresh is still cosmetic.
    stampPath = "";
  }
  const version = options.appVersion ?? app.getVersion();
  if (stampPath && readStamp(stampPath)?.version === version) return;

  try {
    const icon = nativeImage.createFromPath(join(resourcesPath, "app-icon.png"));
    if (icon.isEmpty()) return;
    app.dock?.setIcon(icon);
    if (stampPath) {
      try {
        mkdirSync(dirname(stampPath), { recursive: true });
        writeFileSync(stampPath, JSON.stringify({ version }), "utf8");
      } catch {
        // The Dock refresh already happened; a missing stamp only repeats it.
      }
    }
    const clear = setTimeout(() => {
      try {
        // Passing null restores the bundle icon and releases the pinned image.
        (app.dock as { setIcon(image: string | null): void } | undefined)?.setIcon(null);
      } catch {
        // The Dock may be gone while the app quits.
      }
    }, options.clearDelayMs ?? DEFAULT_CLEAR_DELAY_MS);
    clear.unref?.();
  } catch (error) {
    // Icon refresh is cosmetic and must never prevent startup after an update.
    console.warn("[poracode] failed to refresh macOS Dock icon", error);
  }
}
