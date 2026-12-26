import { start } from "./host.js";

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
  const stop = await start();
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) stop();
  });
  if ("serviceWorker" in navigator && window.isSecureContext) {
    await navigator.serviceWorker.register("./sw.js", { scope: "./" });
  }
} catch (error) {
  const box = document.querySelector("#error");
  box.hidden = false;
  box.textContent = error.message;
}
