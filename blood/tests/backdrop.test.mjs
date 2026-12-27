import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";
import { makeRepository } from "./git-fixture.mjs";

async function press(page, name) {
  const widget = page.getByRole("button", { name, exact: true, disabled: false }).first();
  await widget.focus();
  await page.keyboard.press("Enter");
}

for (const theme of ["light", "dark"])
  await test(
    "Canvas 2D preserves the " +
      theme +
      " drawer's CSS opacity across the separate editor and overlay planes",
    async () => {
      await standalone(async (host) => {
        const { repository, filename } = await makeRepository(host);
        const browser = await chromium.launch();
        try {
          const page = await browser.newPage({
            viewport: { width: 1280, height: 800 },
            deviceScaleFactor: 2,
            reducedMotion: "reduce",
          });
          page.setDefaultTimeout(7500);
          await page.addInitScript((mode) => {
            Object.defineProperty(navigator, "gpu", { value: undefined });
            localStorage.setItem("poracode-shared-settings", JSON.stringify({ themeMode: mode }));
          }, theme);
          const ready = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/settings");
          await page.goto(host.pair());
          assert.equal((await ready).status(), 200);
          await press(page, "Add Project");
          await page.getByRole("textbox", { name: "Folder path on the server" }).fill(repository);
          await press(page, "Add Project");
          const snap = page.waitForResponse(
            (r) =>
              new URL(r.url()).pathname === "/api/git/call" &&
              r.request().postDataJSON().procedure === "gitProjectSnapshot",
          );
          await press(page, "garden");
          assert.equal((await snap).status(), 200);
          await press(page, "Git");
          await page.getByRole("button", { name: filename, exact: true }).first().waitFor();
          const colors = await page.evaluate(async () => {
            const below = document.getElementById("labels").getContext("2d");
            const above = document.getElementById("overlay-labels").getContext("2d");
            const pixel = (ctx) => [...ctx.getImageData(1000, 640, 1, 1).data];
            let last = 0,
              stable = 0;
            for (let i = 0; i < 120; i++) {
              await new Promise(requestAnimationFrame);
              const current = pixel(above)[3];
              stable = current !== 0 && current === last ? stable + 1 : 0;
              last = current;
              if (stable >= 6) return { base: pixel(below), overlay: pixel(above) };
            }
            throw new Error("Drawer did not finish opening");
          });
          assert.deepEqual(
            colors.base,
            theme === "light" ? [246, 246, 248, 255] : [11, 11, 18, 255],
          );
          assert.ok(colors.overlay.slice(0, 3).every((n) => n <= 1));
          assert.ok(Math.abs(colors.overlay[3] - 128) <= 1, JSON.stringify(colors));
          await page.keyboard.press("Escape");
          await page.waitForFunction(
            () =>
              document
                .getElementById("overlay-labels")
                .getContext("2d")
                .getImageData(1000, 640, 1, 1).data[3] === 0,
          );
        } finally {
          await browser.close();
        }
      });
    },
  );
