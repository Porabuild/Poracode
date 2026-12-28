import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { collectRendererTokens, bootStyles } from "../scripts/extract-theme-tokens.mjs";
import { openWeb, waitForSurface } from "./web.mjs";

await test("live Wasm publishes the CSS palette on both sides of 768px without retaining a cached tint", async () => {
  const tokens = await collectRendererTokens();
  const startup = await readFile(
    new URL("../packages/app_web/browser/theme-defaults.css", import.meta.url),
    "utf8",
  );
  assert.equal(bootStyles(tokens), startup);
  await openWeb(async (browser, endpoint) => {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      colorScheme: "dark",
      serviceWorkers: "block",
      reducedMotion: "reduce",
    });
    try {
      page.setDefaultTimeout(7500);
      await page.addInitScript(() => {
        localStorage.setItem("poracode-shared-settings", JSON.stringify({ themeMode: "system" }));
        localStorage.setItem(
          "poracode.web-blood.boot.v1",
          JSON.stringify({ dark: true, bg: "#ef01fd" }),
        );
      });
      await page.goto(endpoint);
      await waitForSurface(page);
      for (const theme of ["dark", "light"]) {
        await page.emulateMedia({ colorScheme: theme });
        for (const width of [1280, 767, 390, 768]) {
          const compact = width < 768;
          const display = compact ? "MobilePwa" : "DesktopPwa";
          const { color } = tokens.find(
            (entry) => entry.display === display && entry.theme === theme,
          );
          const bg = "#" + color["content-background"].slice(0, 6);
          await page.setViewportSize({ width, height: compact ? 844 : 800 });
          await page.waitForFunction(
            (expected) => {
              const cached = JSON.parse(localStorage.getItem("poracode.web-blood.boot.v1"));
              return (
                cached?.compact === expected.compact &&
                cached?.dark === expected.dark &&
                cached.bg === expected.bg
              );
            },
            { bg, compact, dark: theme === "dark" },
          );
          const actual = await page.evaluate((keys) => {
            const root = document.documentElement;
            const style = getComputedStyle(root);
            const colors = {};
            for (const key of keys) {
              const value = style.getPropertyValue("--" + key).trim();
              if (value.startsWith("#")) {
                colors[key] = value.slice(1).padEnd(8, "f");
              } else {
                const probe = document.createElement("i");
                probe.style.color = "color(from " + value + " srgb r g b / alpha)";
                root.append(probe);
                const channels = getComputedStyle(probe).color.match(/-?[\d.]+(?:e[+-]?\d+)?/gu);
                colors[key] = channels
                  .map((s) =>
                    Math.round(Number(s) * 255)
                      .toString(16)
                      .padStart(2, "0"),
                  )
                  .join("")
                  .padEnd(8, "f");
                probe.remove();
              }
            }
            return {
              compact: root.hasAttribute("data-compact-layout"),
              meta: document.querySelector('meta[name="theme-color"]').content,
              bg: style.getPropertyValue("--blood-window"),
              colors,
            };
          }, Object.keys(color));
          assert.equal(actual.compact, compact);
          assert.equal(actual.meta, bg);
          assert.equal(actual.bg, bg);
          assert.deepEqual(actual.colors, color, display + " " + theme + " at " + width + "px");
        }
      }
    } finally {
      await page.close();
    }
  });
});
