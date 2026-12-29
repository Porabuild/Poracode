import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/** An AppImage terminal can pass its own APPIMAGE into an unrelated desktop app. */
export function selectedDesktopAppImage(input: {
  readonly platform: NodeJS.Platform;
  readonly resourcesDir: string;
  readonly executablePath: string;
  readonly env: NodeJS.ProcessEnv;
}): string | undefined {
  if (input.platform !== "linux" || !input.env.APPIMAGE || !input.env.APPDIR) return undefined;
  try {
    const mount = realpathSync.native(input.env.APPDIR);
    return realpathSync.native(input.resourcesDir) === join(mount, "resources") &&
      dirname(realpathSync.native(input.executablePath)) === mount
      ? realpathSync.native(input.env.APPIMAGE)
      : undefined;
  } catch {
    return undefined;
  }
}
