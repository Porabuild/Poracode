import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true }).first();

// Exercise the browser user's prompt gesture in a fresh context. The Push
// Service endpoint is an inert fixture. VAPID and registration go to hostd.
async function installPushApi(page, permission = "default") {
  await page.addInitScript((initial) => {
    let choice = initial;
    const calls = [];
    Object.defineProperty(globalThis, "permissionCalls", { value: calls });
    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      value: {
        get permission() {
          return choice;
        },
        requestPermission() {
          calls.push(navigator.userActivation.isActive);
          choice = "granted";
          return Promise.resolve(choice);
        },
      },
    });
    Object.defineProperty(globalThis, "PushManager", {
      configurable: true,
      value: class PushManager {},
    });
    Object.defineProperty(navigator.serviceWorker, "ready", {
      configurable: true,
      value: Promise.resolve({
        pushManager: {
          getSubscription: async () => null,
          subscribe: async (input) => {
            if (!input.userVisibleOnly || !input.applicationServerKey?.byteLength)
              throw new Error("Missing VAPID key");
            return {
              toJSON: () => ({
                endpoint: "https://push.example.test/web/1",
                expirationTime: null,
                keys: { p256dh: "public-key", auth: "private-browser-subscription" },
              }),
              unsubscribe: async () => true,
            };
          },
        },
      }),
    });
  }, permission);
}

await test("the Blood Web Push prompt requires Allow and registers against the paired owner at both PWA widths", async () => {
  await standalone(async ({ pair }) => {
    const browser = await chromium.launch();
    try {
      for (const width of [390, 1280]) {
        const page = await browser.newPage({
          viewport: { width, height: width === 390 ? 844 : 800 },
          reducedMotion: "reduce",
        });
        page.setDefaultTimeout(10000);
        const requests = [];
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.name));
        page.on("request", (request) => {
          const path = new URL(request.url()).pathname;
          if (path.startsWith("/api/push/")) requests.push(path);
        });
        await installPushApi(page);
        await page.goto(pair());
        const allow = button(page, "Allow");
        await allow.waitFor();
        const pos = await allow.boundingBox();
        assert.ok(pos && pos.x >= 0 && pos.x + pos.width <= width);
        const cancel = await button(page, "Cancel").boundingBox();
        const close = await button(page, "Close").boundingBox();
        const side = width < 768 ? 36 : 28;
        assert.ok(close && close.height === side && close.width === side);
        assert.equal(pos.height, width < 768 ? 44 : 36);
        assert.ok(cancel && cancel.height === pos.height && cancel.y === pos.y);
        // Layout rounds the width to 1/64 CSS px before the containing
        // transform places the fitted text buttons at fractional offsets.
        assert.ok(Math.abs(cancel.x + cancel.width + 8 - pos.x) < 1 / 64);
        assert.equal(await button(page, "New thread").count(), 0);
        if (width < 768) {
          assert.equal(pos.y + pos.height, 832);
          assert.ok(Math.abs(close.x + side - pos.x - pos.width) < 0.01);
        }
        assert.deepEqual(await page.evaluate(() => window.permissionCalls), []);
        assert.deepEqual(requests, []);
        const registered = page.waitForResponse(
          (r) => new URL(r.url()).pathname === "/api/push/register",
        );
        await page.mouse.click(pos.x + pos.width / 2, pos.y + pos.height / 2);
        const response = await registered;
        assert.equal(response.status(), 200);
        assert.equal((await response.json()).ok, true);
        const body = response.request().postDataJSON();
        assert.equal(body.platform, "web");
        assert.ok(body.deviceId.length >= 8);
        assert.equal(body.webAppBasePath, "/");
        assert.equal(body.webPushSubscription.endpoint, "https://push.example.test/web/1");
        await allow.waitFor({ state: "detached" });
        await page.waitForFunction(
          () => localStorage.getItem("poracode.webPushRegistrationActive") === "1",
        );
        assert.deepEqual(await page.evaluate(() => window.permissionCalls), [true]);
        assert.deepEqual(requests, ["/api/push/config", "/api/push/register"]);
        assert.ok(
          !(await page.evaluate(() => JSON.stringify(localStorage))).includes(
            "private-browser-subscription",
          ),
        );
        assert.deepEqual(errors, []);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  });
});

await test("Cancel dismisses for this launch without subscribing or invoking a browser permission sheet", async () => {
  await standalone(async ({ pair }) => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
        reducedMotion: "reduce",
      });
      page.setDefaultTimeout(10000);
      await installPushApi(page);
      const requests = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith("/api/push/")) requests.push(path);
      });
      await page.goto(pair());
      const cancel = button(page, "Cancel");
      await cancel.waitFor();
      await cancel.focus();
      await page.keyboard.press("Enter");
      await cancel.waitFor({ state: "detached" });
      await page.setViewportSize({ width: 1280, height: 800 });
      await button(page, "New thread").waitFor();
      assert.equal(await button(page, "Allow").count(), 0);
      assert.deepEqual(await page.evaluate(() => window.permissionCalls), []);
      assert.deepEqual(requests, []);
    } finally {
      await browser.close();
    }
  });
});

await test("device opt-out blocks prompts and registration across reloads while host hydration continues", async () => {
  await standalone(async ({ link }) => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      await installPushApi(page);
      await page.addInitScript(() => {
        const key = "poracode-shared-settings";
        if (!localStorage.getItem("push-choice-initialized")) {
          localStorage.setItem(key, JSON.stringify({ notificationsEnabled: false }));
          localStorage.setItem("push-choice-initialized", "1");
        }
      });
      const calls = [];
      page.on("request", (r) => {
        const path = new URL(r.url()).pathname;
        if (path.startsWith("/api/push/")) calls.push(path);
        if (path === "/api/settings" && r.method() === "POST") calls.push("host-settings");
      });
      const cleanup = () =>
        page.waitForResponse((r) => new URL(r.url()).pathname === "/api/push/unregister");
      for (const navigate of [() => page.goto(link), () => page.reload()]) {
        const [response] = await Promise.all([cleanup(), navigate()]);
        assert.equal(response.status(), 200);
        assert.equal(await button(page, "Allow").count(), 0);
        assert.deepEqual(await page.evaluate(() => window.permissionCalls), []);
      }
      assert.deepEqual(calls, ["/api/push/unregister", "/api/push/unregister"]);
      // Drive the same storage event sent by a second device-preferences tab.
      const editor = await context.newPage();
      await editor.goto(new URL("/manifest.webmanifest", link).href);
      const change = async (enabled) =>
        editor.evaluate((next) => {
          const key = "poracode-shared-settings";
          localStorage.setItem(
            key,
            JSON.stringify({
              ...JSON.parse(localStorage.getItem(key)),
              notificationsEnabled: next,
            }),
          );
        }, enabled);
      await change(true);
      await button(page, "Allow").waitFor();
      const revoked = cleanup();
      await change(false);
      await button(page, "Allow").waitFor({ state: "detached" });
      assert.equal((await revoked).status(), 200);
      assert.deepEqual(await page.evaluate(() => window.permissionCalls), []);
      assert.deepEqual(calls, [
        "/api/push/unregister",
        "/api/push/unregister",
        "/api/push/unregister",
      ]);
      await editor.close();
    } finally {
      await browser.close();
    }
  });
});
