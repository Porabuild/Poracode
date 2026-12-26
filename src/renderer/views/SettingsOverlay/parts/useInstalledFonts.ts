import { useEffect, useState } from "react";
import { hasClientCapability } from "@/renderer/clientRuntime";
import {
  listInstalledFontFamilies,
  queryInstalledFontPermission,
  supportsInstalledFonts,
} from "@/renderer/components/terminal/terminalFonts";

export type InstalledFontsStatus = "idle" | "loading" | "ready" | "failed";

/**
 * Enumerates locally installed font families when the client supports it
 * (automatically on desktop or once browser permission is already granted),
 * with an explicit `loadFonts` action for gesture-gated browser prompts.
 */
export function useInstalledFonts() {
  const supported = supportsInstalledFonts();
  // Desktop permission is app-owned. Browsers must request access from a gesture.
  const native = hasClientCapability("nativeShell");
  const [families, setFamilies] = useState<string[]>([]);
  const [status, setStatus] = useState<InstalledFontsStatus>(() =>
    supported && native ? "loading" : "idle",
  );

  useEffect(() => {
    if (!supported) return;
    let cancelled = false;
    void (async () => {
      const canEnumerate = native || (await queryInstalledFontPermission()) === "granted";
      if (!canEnumerate || cancelled) return;
      setStatus("loading");
      try {
        const fonts = await listInstalledFontFamilies();
        if (cancelled) return;
        setFamilies(fonts);
        setStatus("ready");
      } catch {
        if (!cancelled) setStatus("failed");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [supported, native]);

  const loadFonts = async () => {
    setStatus("loading");
    try {
      setFamilies(await listInstalledFontFamilies());
      setStatus("ready");
    } catch {
      setStatus("failed");
    }
  };

  return { families, status, supported, loadFonts };
}
