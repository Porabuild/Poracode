import { Chrome } from "./chrome";
import { FileMarks } from "./filemarks";
// Production controls run under the renderer cascade in an isolated window.
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { applyAppearancePreferences } from "../../../../src/renderer/theme/applyAppearancePrefs";
import { Buttons } from "./buttons";
import { Surfaces } from "./surfaces";
import { Inputs } from "./inputs";
import { ProjectStrip } from "./projects";
import { Artmarks } from "./artmarks";
import { Indicators } from "./indicators";
import { IconStrip } from "./icons";
import { Overlays } from "./overlays";
import { Tokens } from "./tokens";

const params = new URLSearchParams(location.search);
const native = params.get("source") === "electron";
const compact = !native && innerWidth < 768;
const theme = params.get("theme");
const spec = {
  compact,
  native,
  theme,
  variant: params.get("variant") || "main",
  disabled: params.has("disabled"),
};
const root = document.documentElement;
root.className = theme;
root.dataset.theme = theme;
root.dataset.themePreset = "default";
root.dataset.windowKind = "main";
root.dataset.clientHost = native ? "electron" : "browser";
root.dataset.platform = native ? "darwin" : "unknown";
root.dataset.mobilePlatform = compact ? "ios" : "macos";
root.toggleAttribute("data-compact-layout", compact);
root.toggleAttribute("data-coarse-input", compact);
root.dataset.poracodeLayout = native ? "desktop" : compact ? "mobile-pwa" : "desktop-pwa";
applyAppearancePreferences(root, { uiDensity: "comfortable", interfaceContrast: 100 });
window.addEventListener(
  "keydown",
  (event) => {
    if (!event.metaKey && !event.ctrlKey && !event.altKey)
      root.toggleAttribute("data-keyboard-navigation", true);
  },
  true,
);
window.addEventListener(
  "pointerdown",
  () => root.removeAttribute("data-keyboard-navigation"),
  true,
);
i18n.loadAndActivate({ locale: "en", messages: {} });
const scenes = {
  "kit-tokens": Tokens,
  "kit-overlays": Overlays,
  "kit-chrome": ({ variant, disabled }) => {
    if (variant === "main") return <Chrome native={native} compact={compact} disabled={disabled} />;
    if (variant === "indicators") return <Indicators compact={compact} disabled={disabled} />;
    if (variant === "filemarks") return <FileMarks compact={compact} />;
    if (variant === "artmarks") return <Artmarks compact={compact} />;
    if (variant === "icons") return <IconStrip />;
    if (variant === "projects" || variant === "colorful")
      return <ProjectStrip colorful={variant === "colorful"} />;
    throw Error("Unknown chrome variant");
  },
  "kit-inputs": Inputs,
  "kit-surfaces": Surfaces,
  "kit-buttons": Buttons,
};
const Scene = scenes[params.get("scene")];
if (!Scene) throw Error("Unknown kit scene");
const view = createRoot(document.getElementById("root"));
flushSync(() => {
  view.render(
    <I18nProvider i18n={i18n}>
      <main
        style={{
          width: "100vw",
          height: "100dvh",
          display: "grid",
          placeItems: "center",
          background: "var(--content-background)",
          color: "var(--foreground)",
        }}
      >
        <Scene {...spec} />
      </main>
    </I18nProvider>,
  );
});
// SVG-only fixtures don't otherwise force a matching CSS face to load.
await document.fonts.load('14px "Geist"');
await document.fonts.ready;
window.kitReady = true;
