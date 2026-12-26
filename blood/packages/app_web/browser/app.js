import { start } from "./host.js";

function readLink() {
  const initial = new URL(location.href);
  if (!new URLSearchParams(initial.hash.slice(1)).has("token")) return "";
  history.replaceState(null, "", initial.pathname);
  return initial.href;
}
let link = readLink();
const dark = matchMedia("(prefers-color-scheme: dark)").matches;
document.documentElement.style.colorScheme = dark ? "dark" : "light";
const surface = document.querySelector("#surface");
const viewport = window.visualViewport;
function resize() {
  surface.style.height = viewport ? `${viewport.height}px` : "100dvh";
  surface.style.top = `${viewport?.offsetTop || 0}px`;
}
resize();
viewport?.addEventListener("resize", resize);
viewport?.addEventListener("scroll", resize);
try {
  await Promise.all(["Geist", "GeistMono"].map((name) => document.fonts.load(`14px ${name}`)));
  const stop = await start({ dark, link });
  link = "";
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) stop();
  });
  if ("serviceWorker" in navigator && window.isSecureContext) {
    await navigator.serviceWorker.register("./service-worker.js", { scope: "./" });
  }
} catch (error) {
  const box = document.querySelector("#error");
  box.hidden = false;
  box.textContent = error.message;
}
