import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

await test("the installed shell opens offline without cached host authority and rediscovers the owner online", async () => {
  await standalone(async ({ link }) => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ reducedMotion: "reduce" });
      const page = await context.newPage();
      const errors = [];
      const grants = [];
      const snapshots = [];
      page.setDefaultTimeout(7500);
      page.on("pageerror", (e) => errors.push(e.name));
      page.on("response", (response) => {
        const path = new URL(response.url()).pathname;
        if (path === "/oauth/token") grants.push(response.status());
        if (path === "/api/snapshot") snapshots.push(response.fromServiceWorker());
      });
      const home = page.getByRole("button", { name: "New thread", exact: true }).first();
      await page.goto(link);
      await home.waitFor();
      await page.waitForFunction(() => !!navigator.serviceWorker.controller);
      const urls = await page.evaluate(async () => {
        const records = [];
        for (const key of await caches.keys()) {
          const cache = await caches.open(key);
          for (const request of await cache.keys()) {
            const url = new URL(request.url);
            if (
              url.origin !== location.origin ||
              url.search ||
              url.hash ||
              request.headers.has("authorization") ||
              request.headers.has("cookie")
            )
              throw new Error("Non-public cache entry");
            records.push(url.pathname);
          }
        }
        return records;
      });
      assert.ok(urls.includes("/index.html"));
      const prefixes = new Set();
      for (const path of urls) {
        if (["/index.html", "/icons/icon.png", "/manifest.webmanifest"].includes(path)) continue;
        assert.match(path, /^\/assets\/[a-f0-9]{20}\//u);
        prefixes.add(path.split("/")[2]);
      }
      assert.equal(prefixes.size, 1);
      const root = "/assets/" + [...prefixes][0] + "/";
      for (const file of ["app.js", "surface.wasm", "contract.json", "locales/en.json"])
        assert.ok(urls.includes(root + file), file);
      assert.deepEqual(grants, [200]);
      await context.setOffline(true);
      const offline = await page.reload();
      assert.equal(offline.status(), 200);
      assert.ok(offline.fromServiceWorker());
      await page.getByRole("button", { name: "Connect", exact: true }).waitFor();
      assert.equal(await home.count(), 0);
      assert.equal(await page.locator("#error").textContent(), "");
      assert.deepEqual(grants, [200]);
      await context.setOffline(false);
      await page.reload();
      await home.waitFor();
      assert.deepEqual(grants, [200]);
      assert.deepEqual(snapshots, [false, false]);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });
});
