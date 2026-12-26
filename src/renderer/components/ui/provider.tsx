import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { resolveThemeMode } from "@/shared/themeMode";
import { applyAppTheme, persistThemeBoot, systemPrefersDark } from "@/renderer/theme/applyAppTheme";
import { applyAppearancePreferences } from "@/renderer/theme/applyAppearancePrefs";
import { applySidebarGlassTint } from "@/renderer/theme/sidebarGlass";
import { isRemoteSession, readBridge } from "@/renderer/bridge";
import { captureRendererException } from "@/renderer/diagnostics/sentry";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { dynamicActivate } from "@/renderer/i18n/i18n";
import { AppLocaleProvider } from "@/renderer/i18n/AppLocaleProvider";
import { detectOSLocale, resolveLocale } from "@/renderer/i18n/locales";
import { EditContextMenuHost } from "@/renderer/components/common/EditContextMenuHost";
import { AppToastProvider } from "./AppToastProvider";

function systemPrefersReducedTransparency(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-transparency: reduce)").matches
  );
}

const AppearanceContext = createContext<"light" | "dark">("dark");

export function useResolvedAppearance(): "light" | "dark" {
  return useContext(AppearanceContext);
}

export function AppProvider(props: {
  children: ReactNode;
  contentReady?: boolean;
  syncWindowChrome?: boolean;
}) {
  // `contentReady` gates the glass material: the window stays opaque through
  // loading and only goes translucent once the main content is mounted, so the
  // app never shows a bare translucent window mid-load.
  const { children, contentReady = false, syncWindowChrome = true } = props;
  const themeMode = useSharedSettings((state) => state.themeMode);
  const themePreset = useSharedSettings((state) => state.themePreset);
  const customThemes = useSharedSettings((state) => state.customThemes);
  const locale = useSharedSettings((state) => state.locale);
  const [prefersDark, setPrefersDark] = useState(systemPrefersDark);
  const sidebarTranslucency = useSharedSettings((state) => state.sidebarTranslucency);
  const sidebarGlassTint = useSharedSettings((state) => state.sidebarGlassTint);
  const chatWidth = useSharedSettings((state) => state.chatWidth);
  const uiDensity = useSharedSettings((state) => state.uiDensity);
  const interfaceContrast = useSharedSettings((state) => state.interfaceContrast);
  const uiFontFamily = useSharedSettings((state) => state.uiFontFamily);
  const codeFontFamily = useSharedSettings((state) => state.codeFontFamily);
  const codeWordWrap = useSharedSettings((state) => state.codeWordWrap);
  const [reducedTransparency, setReducedTransparency] = useState(systemPrefersReducedTransparency);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent) => {
      setPrefersDark(event.matches);
    };

    media.addEventListener("change", onChange);
    return () => {
      media.removeEventListener("change", onChange);
    };
  }, []);

  useEffect(() => {
    const resolved = resolveLocale(locale, detectOSLocale());
    void dynamicActivate(resolved).catch((error: unknown) => {
      captureRendererException(error, { featureArea: "i18n" });
      // Keep the app usable in the source locale if a catalog fails to load.
    });
  }, [locale]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }

    const media = window.matchMedia("(prefers-reduced-transparency: reduce)");
    const onChange = (event: MediaQueryListEvent) => {
      setReducedTransparency(event.matches);
    };

    media.addEventListener("change", onChange);
    return () => {
      media.removeEventListener("change", onChange);
    };
  }, []);

  const appearance = resolveThemeMode(themeMode, prefersDark);
  // Every client honors its own Translucent sidebar preference (default on)
  // while respecting reduced-transparency. Native window material stays desktop-only.
  const remoteSession = isRemoteSession();
  const effectiveGlassEnabled = !reducedTransparency && sidebarTranslucency;

  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove("light", "dark");
    root.classList.add(appearance);
    root.dataset.theme = appearance;
    root.dataset.themePreset = themePreset;
    applyAppTheme(root, appearance, themePreset, customThemes);
    persistThemeBoot(appearance, themePreset, customThemes);
  }, [appearance, themePreset, customThemes]);

  useEffect(() => {
    applyAppearancePreferences(document.documentElement, {
      chatWidth,
      uiDensity,
      interfaceContrast,
      uiFontFamily,
      codeFontFamily,
      codeWordWrap,
    });
  }, [chatWidth, uiDensity, interfaceContrast, uiFontFamily, codeFontFamily, codeWordWrap]);

  // Gates the in-app CSS sidebar tint/fallback. Held off until content is ready
  // so the loading screen stays opaque.
  useEffect(() => {
    document.documentElement.dataset.sidebarGlass =
      effectiveGlassEnabled && contentReady ? "on" : "off";
  }, [effectiveGlassEnabled, contentReady]);

  useEffect(() => {
    if (remoteSession) {
      document.documentElement.dataset.nativeMaterial = "off";
      return;
    }
    if (!syncWindowChrome || typeof window === "undefined" || !("poracode" in window)) {
      return;
    }

    const root = document.documentElement;
    const styles = window.getComputedStyle(root);
    const wantMaterial = effectiveGlassEnabled && contentReady;

    void readBridge()
      .setWindowChrome({
        backgroundColor:
          styles.getPropertyValue("--window-overlay-background").trim() || "rgba(0, 0, 0, 0)",
        symbolColor: appearance === "dark" ? "#fafafa" : "#1f2937",
        materialEnabled: wantMaterial,
        appearance,
      })
      .then((result) => {
        // The native material is toggled live by the main process; reveal it via
        // the transparent-window CSS only where the OS actually supports it.
        root.dataset.nativeMaterial = wantMaterial && !!result?.nativeCapable ? "on" : "off";
      })
      .catch((error: unknown) => {
        root.dataset.nativeMaterial = "off";
        captureRendererException(error, { featureArea: "window-chrome" });
        // Keep renderer boot resilient if Electron rejects a color value.
      });
  }, [appearance, effectiveGlassEnabled, contentReady, syncWindowChrome, remoteSession]);

  // User-tuned sidebar frosting (Appearance slider): override the glass tint
  // alpha for the active appearance. No-op on platforms without a native blur
  // material / when an appearance has no override, leaving the styles.css
  // per-platform default authoritative.
  useEffect(() => {
    applySidebarGlassTint(
      document.documentElement,
      sidebarGlassTint[appearance],
      effectiveGlassEnabled && contentReady,
    );
  }, [appearance, effectiveGlassEnabled, contentReady, sidebarGlassTint]);

  return (
    <AppLocaleProvider>
      <AppearanceContext.Provider value={appearance}>
        <AppToastProvider />
        {children}
        <EditContextMenuHost />
      </AppearanceContext.Provider>
    </AppLocaleProvider>
  );
}
