import { observeTextLayout } from "./text-layout.js";
import { start } from "./host.js";
import { observeViewport } from "./viewport.js";

const query = new URLSearchParams(location.search);
const spec = {
  scene: query.get("scene"),
  variant: query.get("variant") || "main",
  dark: query.get("theme") === "dark",
  disabled: query.has("disabled"),
};
const root = document.documentElement;
root.className = spec.dark ? "dark" : "light";
root.style.colorScheme = root.className;
const disconnect = observeViewport(document.getElementById("surface"));
await Promise.all(
  ["Geist", "GeistMono", "GeistTabular"].map((name) => document.fonts.load("14px " + name)),
);
const stop = await start({ spec, dark: spec.dark, ...observeTextLayout() });
addEventListener(
  "pagehide",
  () => {
    disconnect();
    stop();
  },
  { once: true },
);
