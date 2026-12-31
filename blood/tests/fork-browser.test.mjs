import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";
import { verifyFork } from "./fork.mjs";

async function tap(page, button) {
  await button.waitFor({ timeout: 5000 });
  const rect = await button.boundingBox();
  assert.ok(rect && rect.width > 0 && rect.height > 0);
  await page.touchscreen.tap(rect.x + rect.width / 2, rect.y + rect.height / 2);
}

for (const standaloneDefault of [true, false]) {
  await test(
    "fork through a finished answer preserves the exact title on the first mobile edit in " +
      (standaloneDefault ? "helper" : "cli") +
      " mode",
    async () => {
      await standalone(
        async (host) => {
          const browser = await chromium.launch();
          try {
            const page = await browser.newPage({
              viewport: { width: 390, height: 844 },
              hasTouch: true,
              deviceScaleFactor: 2,
            });
            const errors = [];
            const posts = [];
            page.on("pageerror", (error) => errors.push(error.name));
            page.on("request", (r) => {
              const url = new URL(r.url());
              if (r.method() === "POST" && url.pathname.startsWith("/api/threads/"))
                posts.push(url.pathname.split("/").at(-1));
            });
            await page.addInitScript(() => {
              const copies = [];
              Object.defineProperty(navigator, "clipboard", {
                value: {
                  writeText: async (text) => {
                    copies.push(text);
                  },
                },
              });
              Object.defineProperty(window, "capturedCopies", { value: copies });
            });
            await page.goto(host.link);
            await tap(page, page.getByRole("button", { name: "Workspace review", exact: true }));
            await verifyFork(page, tap);
            // The advisor is a read-scoped POST. The only mutation may be
            // the one verified fork, never an implicit runtime restart.
            assert.ok(posts.includes("item-presentations"));
            assert.deepEqual(
              posts.filter((action) => action !== "item-presentations"),
              ["command"],
            );
            assert.deepEqual(errors, []);
          } finally {
            await browser.close();
          }
        },
        { seedAgent: true, seedTools: true, standaloneDefault },
      );
    },
  );
}
