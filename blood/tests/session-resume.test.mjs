import { strict as assert } from "node:assert";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

const path = (r) => new URL(r.url()).pathname;
const connect = (page) => page.getByRole("button", { name: "Connect", exact: true });
async function open(page, url) {
  const snapshot = page.waitForResponse((r) => path(r) === "/api/snapshot" && r.ok());
  const socket = page.waitForEvent("websocket").then((s) => s.waitForEvent("framereceived"));
  const [response, frame] = await Promise.all([snapshot, socket, page.goto(url)]);
  assert.equal(JSON.parse(frame.payload).type, "ready");
  await page.getByRole("button", { name: "New thread", exact: true }).first().waitFor();
  assert.equal(new URL(page.url()).hash, "");
  assert.equal(await page.locator("#error").textContent(), "");
  return response.request();
}

async function ensurePrivate(page) {
  const result = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("poracode.blood.sessions");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const rows = await new Promise((resolve, reject) => {
        const req = db.transaction("sessions").objectStore("sessions").getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const publicStorage = JSON.stringify([localStorage, sessionStorage, rows]);
      const row = rows[0];
      return {
        rows: rows.length,
        protected:
          row?.key instanceof CryptoKey &&
          row.key.algorithm.name === "AES-GCM" &&
          row.key.algorithm.length === 256 &&
          !row.key.extractable &&
          row.iv?.length === 12 &&
          row.data instanceof ArrayBuffer &&
          row.data.byteLength > 16,
        clean: !/(lc_access_|lc_refresh_|lc_pair_|#token=)/u.test(publicStorage),
      };
    } finally {
      db.close();
    }
  });
  assert.deepEqual(result, { rows: 1, protected: true, clean: true });
}

await test("a real paired PWA reload verifies the public owner before reading any state, then refuses a different owner", async () => {
  await standalone(async ({ link, url }) => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ serviceWorkers: "block" });
      page.setDefaultTimeout(7500);
      const exchanges = [];
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.name));
      page.on("response", (r) => {
        if (path(r) === "/oauth/token") exchanges.push(r.status());
      });
      const issued = await open(page, link);
      await ensurePrivate(page);
      const first = await issued.headerValue("authorization");
      assert.ok(first?.startsWith("Bearer "));
      await page.goto("about:blank");
      const discovered = page.waitForRequest((r) => path(r).endsWith("/poracode/environment"));
      const resumed = await open(page, url);
      assert.equal(await (await discovered).headerValue("authorization"), null);
      assert.ok((await resumed.headerValue("authorization")) === first);
      assert.deepEqual(exchanges, [200]);
      await ensurePrivate(page);
      await page.goto("about:blank");
      const seen = [];
      await page.route("**/.well-known/poracode/environment", async (route) => {
        const reply = await route.fetch();
        const body = await reply.json();
        await route.fulfill({ response: reply, json: { ...body, desktopId: "replacement-host" } });
      });
      page.on("request", (r) => {
        if (path(r).startsWith("/api/") || path(r) === "/oauth/token") seen.push(path(r));
      });
      const fresh = page.waitForResponse((r) => path(r).endsWith("/poracode/environment"));
      await page.goto(url);
      await fresh;
      await connect(page).waitFor();
      assert.deepEqual(seen, []);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });
});

await test("two tabs encountering an expired live access token rotate exactly once and use the same successor", async () => {
  await standalone(
    async ({ link, url }) => {
      const browser = await chromium.launch();
      try {
        const context = await browser.newContext({ serviceWorkers: "block" });
        context.setDefaultTimeout(12000);
        const grants = [];
        context.on("response", (r) => {
          if (path(r) === "/oauth/token")
            grants.push([r.request().postDataJSON().grantType, r.status()]);
        });
        const before = await context.newPage();
        const minted = before.waitForResponse((r) => path(r) === "/oauth/token");
        const first = await open(before, link);
        const prior = await first.headerValue("authorization");
        const expiry = Date.parse((await (await minted).json()).expiresAt);
        assert.ok(Number.isFinite(expiry) && expiry - Date.now() < 7000);
        await before.close();
        const left = await context.newPage(),
          right = await context.newPage();
        let release;
        const ready = new Promise((r) => {
          release = r;
        });
        let count = 0;
        // Both real tabs have read the first encrypted grant before either
        // request can reach the real host. The host clock supplies the 401.
        await context.route("**/api/snapshot*", async (route) => {
          if ((await route.request().headerValue("authorization")) === prior) {
            if (++count === 2) release();
            await ready;
          }
          await route.continue();
        });
        await delay(Math.max(0, expiry - Date.now() + 30));
        const [a, b] = await Promise.all([open(left, url), open(right, url)]);
        const auth = await a.headerValue("authorization");
        assert.equal(count, 2);
        assert.ok(auth && auth !== prior && auth === (await b.headerValue("authorization")));
        assert.deepEqual(grants, [
          ["pairing-token", 200],
          ["refresh_token", 200],
        ]);
        await ensurePrivate(right);
        await left.close();
        await right.goto("about:blank");
        const next = await open(right, url);
        assert.ok((await next.headerValue("authorization")) === auth);
        assert.equal(grants.length, 2);
      } finally {
        await browser.close();
      }
    },
    { sessionTtlMs: 5000 },
  );
});

await test("blocked browser storage leaves the paired document usable without a plaintext fallback", async () => {
  await standalone(async ({ link, url }) => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ serviceWorkers: "block" });
      page.setDefaultTimeout(7500);
      await page.addInitScript(() =>
        Object.defineProperty(window, "indexedDB", {
          get() {
            throw new DOMException("Blocked", "SecurityError");
          },
        }),
      );
      await open(page, link);
      assert.ok(
        await page.evaluate(
          () =>
            !/(lc_refresh_|lc_access_|#token=)/u.test(
              JSON.stringify([localStorage, sessionStorage]),
            ),
        ),
      );
      await page.goto("about:blank");
      const calls = [];
      page.on("request", (r) => {
        if (path(r).startsWith("/api/") || path(r) === "/oauth/token") calls.push(path(r));
      });
      await page.goto(url);
      await connect(page).waitFor();
      assert.deepEqual(calls, []);
    } finally {
      await browser.close();
    }
  });
});

await test("the paired client keeps a live grant after policy denials and a retried 401 but forgets explicit revocation", async () => {
  await standalone(async ({ link, url }) => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ serviceWorkers: "block" });
      context.setDefaultTimeout(12000);
      const page = await context.newPage();
      const original = await (await open(page, link)).headerValue("authorization");
      assert.ok(original);
      await ensurePrivate(page);
      const token = "**/oauth/token";
      const snapshot = "**/api/snapshot*";
      const denyAccess = (route) =>
        route.fulfill({
          status: 401,
          json: { error: { code: "invalid_access_token", message: "Expired" } },
        });
      await context.route(snapshot, denyAccess);
      const refuse = async (status, code) => {
        await page.goto("about:blank");
        const response = page.waitForResponse((r) => path(r) === "/oauth/token");
        const interceptor = (route) =>
          route.fulfill({ status, json: code ? { error: { code, message: "Denied" } } : {} });
        await context.route(token, interceptor);
        try {
          const [exchange] = await Promise.all([response, page.goto(url)]);
          assert.equal(exchange.request().postDataJSON().grantType, "refresh_token");
          assert.equal(exchange.status(), status);
          await connect(page).waitFor();
          const fields = page.getByRole("textbox");
          if (code === "invalid_refresh_token") {
            await fields.first().waitFor();
          } else {
            assert.equal(
              await fields.count(),
              0,
              "A temporary denial cannot request a new pairing",
            );
            await page.getByRole("button", { name: "Cancel", exact: true }).waitFor();
          }
        } finally {
          await context.unroute(token, interceptor);
        }
      };
      for (const [status, code] of [
        [403, "origin_not_allowed"],
        [429, "rate_limited"],
        [400, "invalid_request"],
        [401, "invalid_access_token"],
        [401, null],
        [503, "host_busy"],
      ]) {
        await refuse(status, code);
        await ensurePrivate(page);
      }
      // The grant is real. Reject the application request twice and
      // let the actual owner rotate credentials exactly once in between.
      const bearers = [];
      const rotations = [];
      const observe = (r) => {
        if (path(r) === "/api/snapshot") bearers.push(r.request());
        if (path(r) === "/oauth/token") rotations.push(r.status());
      };
      await page.goto("about:blank");
      page.on("response", observe);
      await page.goto(url);
      await connect(page).waitFor();
      page.off("response", observe);
      assert.deepEqual(rotations, [200]);
      assert.equal(bearers.length, 2);
      assert.ok(original === (await bearers[0].headerValue("authorization")));
      const successor = await bearers[1].headerValue("authorization");
      assert.ok(successor && successor !== original);
      await ensurePrivate(page);
      await context.unroute(snapshot, denyAccess);
      assert.equal(await page.getByRole("textbox").count(), 0);
      // A retry in this same document must rediscover the public endpoint
      // before it reuses the already rotated bearer.
      const discovery = page.waitForRequest((r) => path(r).endsWith("/poracode/environment"));
      const retry = page.waitForRequest((r) => path(r) === "/api/snapshot");
      const button = await connect(page).boundingBox();
      assert.ok(button && button.width > 0 && button.height > 0);
      await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
      assert.equal(await (await discovery).headerValue("authorization"), null);
      assert.ok((await (await retry).headerValue("authorization")) === successor);
      await page.getByRole("button", { name: "New thread", exact: true }).first().waitFor();
      await ensurePrivate(page);
      await page.goto("about:blank");
      const resumed = await open(page, url);
      assert.ok((await resumed.headerValue("authorization")) === successor);

      await context.route(snapshot, denyAccess);
      await refuse(401, "invalid_refresh_token");
      await page.waitForFunction(async () => {
        const db = await new Promise((ok, fail) => {
          const request = indexedDB.open("poracode.blood.sessions");
          request.onsuccess = () => ok(request.result);
          request.onerror = () => fail(request.error);
        });
        try {
          const n = await new Promise((ok, fail) => {
            const q = db.transaction("sessions").objectStore("sessions").count();
            q.onsuccess = () => ok(q.result);
            q.onerror = () => fail(q.error);
          });
          return n === 0;
        } finally {
          db.close();
        }
      });
      const calls = [];
      page.on("request", (r) => {
        if (path(r) === "/oauth/token" || path(r) === "/api/snapshot") calls.push(path(r));
      });
      await page.goto(url);
      await connect(page).waitFor();
      assert.deepEqual(calls, []);
    } finally {
      await browser.close();
    }
  });
});

await test("a former tab loses access before exchange when the saved pairing disappears", async () => {
  await standalone(async ({ link, url }) => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ serviceWorkers: "block" });
      context.setDefaultTimeout(12000);
      const page = await context.newPage();
      await open(page, link);
      await ensurePrivate(page);
      const sibling = await context.newPage();
      await open(sibling, url);
      await page.goto("about:blank");
      const calls = [];
      page.on("request", (r) => {
        if (path(r) === "/oauth/token" || path(r) === "/api/snapshot") calls.push(path(r));
      });
      // One tab forgets the pair after discovery and before the failed
      // protected request reaches the original tab's refresh handler.
      await page.route("**/api/snapshot*", async (route) => {
        await sibling.evaluate(async () => {
          const db = await new Promise((ok, fail) => {
            const q = indexedDB.open("poracode.blood.sessions");
            q.onsuccess = () => ok(q.result);
            q.onerror = () => fail(q.error);
          });
          try {
            await new Promise((ok, fail) => {
              const tx = db.transaction("sessions", "readwrite");
              tx.oncomplete = ok;
              tx.onabort = () => fail(tx.error);
              tx.objectStore("sessions").clear();
            });
          } finally {
            db.close();
          }
        });
        await route.fulfill({
          status: 401,
          json: { error: { code: "invalid_access_token", message: "Expired" } },
        });
      });
      await page.goto(url);
      await connect(page).waitFor();
      await page.getByRole("textbox").first().waitFor();
      assert.equal(await page.getByRole("button", { name: "Cancel", exact: true }).count(), 0);
      assert.deepEqual(calls, ["/api/snapshot"]);
      await page.goto("about:blank");
      await page.goto(url);
      await connect(page).waitFor();
      assert.deepEqual(calls, ["/api/snapshot"]);
    } finally {
      await browser.close();
    }
  });
});
