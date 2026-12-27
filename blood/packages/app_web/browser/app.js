import { observeViewport } from "./viewport.js";
import { paintBoot } from "./themes.js";
import { start } from "./host.js";

function readLink() {
  const initial = new URL(location.href);
  if (!new URLSearchParams(initial.hash.slice(1)).has("token")) return "";
  const query =
    initial.searchParams.get("surface") === "chat-sidebar" ? "?surface=chat-sidebar" : "";
  history.replaceState(null, "", initial.pathname + query);
  return initial.href;
}
let link = readLink();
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
const disconnectViewport = observeViewport(surface, window, document.documentElement, "__TARGET__");
try {
  await Promise.all(["Geist", "GeistMono"].map((name) => document.fonts.load(`14px ${name}`)));
  const stop = await start({ dark, link, appearance, system });
  link = "";
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) {
      disconnectViewport();
      stop();
    }
  });
  if ("serviceWorker" in navigator && window.isSecureContext) {
    await navigator.serviceWorker.register("./service-worker.js", { scope: "./" });
  }
} catch (error) {
  disconnectViewport();
  const box = document.querySelector("#error");
  box.hidden = false;
  box.textContent = error.message;
}
