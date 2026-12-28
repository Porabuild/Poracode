import { registerChromeNativeHost } from "@/shared/host/browser/external/chromeNativeHost";
import { resolveChromeSidebarExtensionIds } from "@/shared/chromeSidebarProtocol";

export interface ChromeNativeHostSelection {
  readonly homeDir: string;
  /** Verified experimental host, read when registration runs. */
  readonly selectedBinary?: () => string | undefined;
  /** Calls the listener when `selectedBinary` changes after startup. */
  readonly onSelectionChange?: (listener: () => void) => void;
}

/** Points the installed browsers at the selected host, again after a fallback. */
export function registerSelectedChromeNativeHost(
  { homeDir, selectedBinary, onSelectionChange }: ChromeNativeHostSelection,
  hostDir: string,
): void {
  let registration = Promise.resolve();
  // One after another, so that the latest selection is the one browsers keep.
  const register = () => {
    registration = registration
      .then(async () => {
        const binaryPath = selectedBinary?.();
        await registerChromeNativeHost({
          hostDir,
          homeDir,
          platform: process.platform,
          env: process.env,
          extensionIds: resolveChromeSidebarExtensionIds(process.env),
          ...(binaryPath ? { binaryPath } : {}),
        });
      })
      .catch((err) => {
        console.error("[poracode] chrome native host registration failed:", err);
      });
  };
  register();
  onSelectionChange?.(register);
}
