import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

await test("Chromium runs the Wasm shell served by isolated hostd, exchanges once and opens a ticket socket", async () => {
  await standalone(async ({ link, url }) => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const seen = [];
      const failures = [];
      const sockets = [];
      const targets = [];
      const snapshots = [];
      page.on("pageerror", (e) => failures.push(e.name));
      page.on("response", (response) => {
        const path = new URL(response.url()).pathname;
        if (response.status() >= 400) failures.push([path, response.status()]);
        if (path === "/api/snapshot") snapshots.push(response.json());
        if (path === "/oauth/token") seen.push(response.status());
      });
      page.on("websocket", (socket) => {
        const target = new URL(socket.url());
        assert.equal(target.host, new URL(url).host);
        assert.equal(target.pathname, "/ws");
        assert.ok(target.searchParams.has("ticket"));
        assert.ok(!target.searchParams.has("token"));
        targets.push(target);
        socket.on("framereceived", ({ payload }) => sockets.push(JSON.parse(payload).type));
      });
      const firstReady = page
        .waitForEvent("websocket")
        .then((socket) => socket.waitForEvent("framereceived"));
      await page.goto(link);
      await firstReady;
      const home = page.getByRole("button", { name: "New thread", exact: true }).first();
      await home.waitFor({ timeout: 10000 }).catch(() => {
        throw Error(JSON.stringify({ failures, seen, sockets }));
      });
      assert.equal(new URL(page.url()).hash, "");
      assert.deepEqual(seen, [200]);
      assert.equal(sockets[0], "ready");
      const snapshot = await snapshots[0];
      assert.equal(targets[0].searchParams.get("lastSeenSeq"), String(snapshot.snapshotSeq));
      assert.equal(targets[0].searchParams.get("lastSeenEpoch"), snapshot.snapshotEpoch ?? null);
      assert.equal(targets[0].searchParams.get("eventEpoch"), "v1");
      assert.deepEqual(failures, []);
      assert.equal(await page.locator("#error").textContent(), "");
      assert.ok(await page.evaluate(async () => !!(await navigator.serviceWorker.ready)));
    } finally {
      await browser.close();
    }
  });
});
