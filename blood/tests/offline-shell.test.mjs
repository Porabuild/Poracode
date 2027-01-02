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
      const navigations = [];
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) navigations.push(frame.url());
      });
      const home = page.getByRole("button", { name: "New thread", exact: true }).first();
      await page.goto(link);
      await home.waitFor();
      await page.waitForFunction(() => !!navigator.serviceWorker.controller);
      const shellMeta = await page.evaluate(() => ({
        buildVersion:
          document.querySelector('meta[name="poracode-build-version"]')?.getAttribute("content") ??
          "",
        bootHidden: document.querySelector("#poracode-boot")?.hidden === true,
      }));
      assert.match(shellMeta.buildVersion, /^[a-f0-9]{20}$/u);
      assert.equal(shellMeta.bootHidden, true);
      assert.equal(
        navigations.some((url) => url.includes("__poracode_reload")),
        false,
        `unexpected mid-session SW reload: ${navigations.join(", ")}`,
      );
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

await test("built web shell settles #poracode-boot on non-stale startup error and recovers stale dynamic-import errors", async () => {
  await standalone(async ({ link }) => {
    const browser = await chromium.launch();
    try {
      // 1. Non-stale startup error (broken surface.wasm) reveals #error and settles
      // boot recovery so the 20s bootTimer never covers #error.
      const errCtx = await browser.newContext({ reducedMotion: "reduce" });
      await errCtx.addInitScript(() => {
        const orig = window.setTimeout.bind(window);
        window.setTimeout = (fn, ms, ...args) => orig(fn, ms >= 20000 ? 50 : ms, ...args);
      });
      await errCtx.route("**/surface.wasm", (route) =>
        route.fulfill({ status: 500, contentType: "application/wasm", body: "broken" }),
      );
      const errPage = await errCtx.newPage();
      await errPage.goto(link);
      await errPage.waitForFunction(() => !document.querySelector("#error")?.hidden);
      await errPage.waitForTimeout(150);
      const errState = await errPage.evaluate(() => ({
        errorHidden: document.querySelector("#error")?.hidden,
        errorText: document.querySelector("#error")?.textContent ?? "",
        bootHidden: document.querySelector("#poracode-boot")?.hidden,
      }));
      assert.equal(errState.errorHidden, false);
      assert.ok(errState.errorText.length > 0);
      assert.equal(errState.bootHidden, true);
      await errCtx.close();

      // 2. Stale dynamic-import error caught in app.js routes to bootRecovery.recover(false).
      const staleCtx = await browser.newContext({ reducedMotion: "reduce" });
      await staleCtx.addInitScript(() => {
        window.__captureBloodLayout = true;
      });
      await staleCtx.route("**/text-layout.js", (route) => route.abort("failed"));
      const stalePage = await staleCtx.newPage();
      const staleNavs = [];
      stalePage.on("framenavigated", (frame) => {
        if (frame === stalePage.mainFrame()) staleNavs.push(frame.url());
      });
      await stalePage.goto(link);
      await stalePage.waitForFunction(
        () =>
          location.search.includes("__poracode_reload=") ||
          document.querySelector("#poracode-boot")?.dataset?.state === "updating",
      );
      const staleState = await stalePage.evaluate(() => ({
        errorHidden: document.querySelector("#error")?.hidden,
        bootState: document.querySelector("#poracode-boot")?.dataset?.state ?? "",
        href: location.href,
      }));
      assert.equal(staleState.errorHidden, true);
      assert.ok(
        staleState.bootState === "updating" ||
          staleState.href.includes("__poracode_reload=") ||
          staleNavs.some((u) => u.includes("__poracode_reload=")),
      );
      await staleCtx.close();
    } finally {
      await browser.close();
    }
  });
});
