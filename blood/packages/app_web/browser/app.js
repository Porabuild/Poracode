import { pairingLinks } from "./recovery.js";
import { documentTarget } from "./thread-path.js";
import { observeViewport } from "./viewport.js";
import { paintBoot, resolveFont, fontGeneration } from "./themes.js";
import { start } from "./host.js";
import { installPwaBootRecovery, isStaleBuildError } from "./boot-screen.js";
import { registerCanonicalServiceWorker } from "./worker-registration.js";

const target = documentTarget(location.href, new URL("../../", import.meta.url));
const links = pairingLinks(window, target);
const preferences = () => {
  try {
    const data = JSON.parse(localStorage.getItem("poracode-shared-settings") ?? "null");
    return {
      mode: data?.themeMode ?? "dark",
      wrap: data?.codeWordWrap === true,
      fontSize: Number.isFinite(data?.guiChatFontSize)
        ? Math.max(8, Math.min(20, Math.round(data.guiChatFontSize)))
        : 13,
    };
  } catch {
    return { mode: "dark", wrap: false, fontSize: 13 };
  }
};
const system = matchMedia("(prefers-color-scheme: dark)");
const appearance = () => {
  const { mode, wrap, fontSize } = preferences();
  const dark = mode === "system" ? system.matches : mode !== "light";
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.classList.toggle("light", !dark);
  root.style.colorScheme = dark ? "dark" : "light";
  return { dark, wrap, fontSize };
};
const { dark } = appearance();
paintBoot(dark);
const surface = document.querySelector("#surface");
const optionsTarget = "__TARGET__";
// Register the SW build-version responder before async font/Wasm startup so an
// activating service worker does not force-reload a live tab mid-pairing.
// Defer readiness until start() finishes so pre-Wasm overlay mutations on
// #surface cannot disarm the startup timeout.
const bootRecovery =
  optionsTarget === "web" ? installPwaBootRecovery({ observeRoot: false }) : null;
const disconnectViewport = observeViewport(
  surface,
  window,
  document.documentElement,
  optionsTarget,
);
try {
  await Promise.all(
    ["Geist", "GeistMono", "GeistTabular"].map((name) => document.fonts.load(`14px ${name}`)),
  );
  const layout =
    window.__captureBloodLayout === true
      ? (await import("./text-layout.js")).observeTextLayout()
      : undefined;
  const stop = await start({
    ...layout,
    dark,
    links,
    appearance,
    system,
    target,
    version: Number("__PROTOCOL_VERSION__"),
    displayScrim: true,
    resolveFont,
    fontGeneration,
  });
  bootRecovery?.finish();
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) {
      links.close();
      disconnectViewport();
      stop();
    }
  });
  if (optionsTarget === "web") {
    registerCanonicalServiceWorker();
  }
} catch (error) {
  links.close();
  disconnectViewport();
  if (bootRecovery && isStaleBuildError(error)) {
    bootRecovery.recover(false);
  } else {
    bootRecovery?.settle();
    const box = document.querySelector("#error");
    box.hidden = false;
    box.textContent = error?.message ?? String(error);
  }
}
