import { strict as assert } from "node:assert";
import { test } from "node:test";
import { forwardPanel, samplePort } from "./ports-session.mjs";

await test("paired desktop mints fresh links and raw addresses through separate actions without weakening the entry URL", async () => {
  await forwardPanel(1440, async ({ page, button, tap, requests, url }) => {
    await tap("localhost:3000 Frontend");
    await button("Port 3000").waitFor();
    await page.waitForFunction(() => window.opened.length === 1);
    const origin = new URL(url).origin;
    const base = origin + "/forward/" + samplePort.id + "/enter?fwt=ticket";
    assert.equal(await page.evaluate(() => window.opened[0]), base + "1");
    assert.equal(await button("localhost:3000 Frontend").count(), 0);
    await tap("Port 3000");
    await page.waitForFunction(() => window.opened.length === 2);
    assert.equal(await page.evaluate(() => window.opened[1]), base + "2");
    await tap("Actions");
    await page.getByRole("menu").waitFor();
    assert.equal(await button("Copy link").count(), 0);
    await tap("Copy link", "menuitem");
    await page.waitForFunction(() => window.copies.length === 1);
    assert.equal(await page.evaluate(() => window.copies[0]), base + "3");
    await tap("Actions");
    await tap("Copy raw address", "menuitem");
    await page.waitForFunction(() => window.copies.length === 2);
    assert.equal(
      await page.evaluate(() => window.copies[1]),
      "http://127.0.0.1:47111/\nfixture-connect-ticket",
    );
    assert.equal(await page.evaluate(() => window.opened.length), 2);
    await tap("Actions");
    await tap("Stop forwarding", "menuitem");
    await button("localhost:3000 Frontend").waitFor();
    assert.deepEqual(
      requests.map((r) => r.path),
      [
        "/api/ports",
        "/api/ports/forward",
        "/api/ports",
        "/api/ports/enter",
        "/api/ports/enter",
        "/api/ports/forward",
        "/api/ports/unforward",
        "/api/ports",
      ],
    );
    assert.deepEqual(requests[6].body, { id: samplePort.id });
  });
});

await test("the phone uses a bottom action sheet and keeps the selected forward when browser navigation fails", async () => {
  await forwardPanel(390, async ({ page, button, tap, requests, state }) => {
    await button("localhost:3000 Frontend").waitFor();
    const refresh = await button("Refresh").boundingBox(),
      add = await button("Forward a port").boundingBox();
    assert.ok(refresh.x < 20 && refresh.y > 760 && add.x > 320 && refresh.y === add.y);
    const fresh = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/ports" && r.ok());
    await tap("Refresh");
    await fresh;
    assert.equal(requests.length, 2);
    await page.evaluate(() => {
      window.blockOpens = true;
    });
    await tap("Forward a port");
    const input = page.getByRole("textbox", { name: "Port", exact: true });
    await page.getByRole("dialog", { name: "Forward a port", exact: true }).waitFor();
    await input.fill("65536");
    assert.ok(await button("Forward").isDisabled());
    await input.fill("3000");
    await tap("Forward");
    await button("Port 3000 localhost:3000 on desktop").waitFor();
    assert.equal(await page.evaluate(() => window.opened.length), 0);
    assert.equal(state.active, true);
    await tap("Actions");
    await page.getByRole("dialog", { name: "Port 3000", exact: true }).waitFor();
    assert.equal(await page.getByRole("menu").count(), 0);
    const action = button("Copy link");
    await action.waitFor();
    const box = await action.boundingBox();
    assert.ok(box.y > 610 && box.height >= 44);
    const response = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/ports/enter" && r.status() === 503,
    );
    state.status = 503;
    await tap("Copy link");
    await response;
    assert.equal(await page.evaluate(() => window.copies.length), 0);
    await tap("Stop forwarding");
    await button("localhost:3000 Frontend").waitFor();
    assert.equal(state.active, false);
    await tap("Return to app");
    await button("More").waitFor();
  });
});

await test("long press on a compact forward and right click on a wide one preserve the separate row-open action", async () => {
  await forwardPanel(
    390,
    async ({ page, button, tap, ctx }) => {
      const row = button("Port 3000 localhost:3000 on desktop");
      await row.waitFor();
      const b = await row.boundingBox();
      const remote = await ctx.newCDPSession(page);
      try {
        await remote.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: b.x + 40, y: b.y + 20 }],
        });
        await button("Copy link").waitFor();
        await remote.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        assert.equal(await page.evaluate(() => window.opened.length), 0);
        await page.keyboard.press("Escape");
        await button("Copy link").waitFor({ state: "detached" });
      } finally {
        await remote.detach();
      }
      await page.setViewportSize({ width: 1440, height: 844 });
      await button("Hide panel").waitFor();
      const wide = await button("Port 3000").boundingBox();
      assert.ok(wide.x > 930);
      await page.mouse.click(wide.x + 18, wide.y + 12, { button: "right" });
      const item = page.getByRole("menuitem", { name: "Copy link", exact: true });
      await item.waitFor();
      const menu = await item.boundingBox();
      assert.ok(menu.y < wide.y + 130);
      assert.equal(await page.evaluate(() => window.opened.length), 0);
      await tap("Open in browser", "menuitem");
      await page.waitForFunction(() => window.opened.length === 1);
    },
    { active: true },
  );
});
