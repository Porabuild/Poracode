import { observeViewport } from "./viewport.js";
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
const dark = matchMedia("(prefers-color-scheme: dark)").matches;
document.documentElement.style.colorScheme = dark ? "dark" : "light";
const surface = document.querySelector("#surface");
const disconnectViewport = observeViewport(surface, window, document.documentElement, "__TARGET__");
try {
  await Promise.all(["Geist", "GeistMono"].map((name) => document.fonts.load(`14px ${name}`)));
  const stop = await start({ dark, link });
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
