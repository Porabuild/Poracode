import { strict as assert } from "node:assert";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { installedFonts } from "../packages/app_web/browser/font-access.js";
import { session, key } from "./settings-session.mjs";

await test("device font discovery waits for a request or a grant and discards late results after navigation", async () => {
  const modes = [],
    responses = [];
  let active = 0n,
    calls = 0,
    paints = 0,
    complete;
  const host = {
    terminalFontsRequest: () => active,
    terminalFontsMode: (mode) => {
      modes.push(mode);
      return true;
    },
    terminalFontsReply: (...parts) => {
      responses.push(parts);
      return true;
    },
  };
  const browser = {
    navigator: {
      permissions: {
        async query({ name }) {
          assert.equal(name, "local-fonts");
          return { state: "prompt" };
        },
      },
    },
    queryLocalFonts() {
      calls++;
      return new Promise((resolve) => {
        complete = resolve;
      });
    },
  };
  const fonts = installedFonts(host, () => paints++, browser);
  active = 1n;
  fonts.frame();
  await setImmediate();
  assert.deepEqual(modes, [1]);
  assert.equal(calls, 0);
  active = 2n;
  fonts.frame();
  fonts.frame();
  assert.equal(calls, 1);
  active = 0n;
  fonts.frame();
  complete([{ family: "Stale family" }]);
  await setImmediate();
  assert.deepEqual(responses, []);
  assert.equal(paints, 0);
  browser.navigator.permissions.query = async () => ({ state: "granted" });
  active = 1n;
  fonts.frame();
  await setImmediate();
  assert.equal(modes.at(-1), 2);
  assert.equal(paints, 1);
  active = 4n;
  fonts.frame();
  fonts.frame();
  complete([
    { family: "A" },
    { family: "A" },
    { family: "B" },
    { family: "" },
    { family: "x".repeat(257) },
  ]);
  await setImmediate();
  assert.deepEqual(responses, [[4n, true, ["A", "B"]]]);
  assert.equal(calls, 2);
  active = 5n;
  fonts.frame();
  fonts.close();
  complete([{ family: "Closed" }]);
  await setImmediate();
  assert.equal(responses.length, 1);
  assert.equal(paints, 2);
  const unsupported = installedFonts(host, () => paints++, {});
  unsupported.frame();
  assert.equal(modes.at(-1), 0);
  unsupported.close();
});

await test("Wasm loads installed fonts by gesture, supports retry and keeps the inventory off the host and out of storage", async () => {
  await session(async ({ page, link, target, press, stored }) => {
    const sent = [];
    page.on("request", (r) => {
      if (r.postData()?.includes("OnlyInInventory")) sent.push(new URL(r.url()).pathname);
    });
    page.on("websocket", (socket) =>
      socket.on("framesent", ({ payload }) => {
        if (String(payload).includes("OnlyInInventory")) sent.push("ws");
      }),
    );
    await page.addInitScript(() => {
      window.fontRequests = 0;
      Object.defineProperty(navigator.permissions, "query", {
        value: async () => ({ state: "prompt" }),
      });
      Object.defineProperty(window, "queryLocalFonts", {
        value: async () => {
          if (++window.fontRequests === 1) throw new DOMException("Denied", "NotAllowedError");
          return [
            { family: "OnlyInInventory" },
            { family: "Garden Mono" },
            { family: "Garden Mono" },
          ];
        },
      });
    });
    await page.goto(link);
    await press("Settings");
    const search = target("Search settings", "textbox");
    await search.fill("Terminal");
    await press("Terminal");
    const field = target("Terminal font face", "combobox");
    await field.waitFor();
    assert.equal(await page.evaluate(() => window.fontRequests), 0);
    await press("Load installed fonts");
    await page.waitForFunction(() => window.fontRequests === 1);
    await target("Load installed fonts").waitFor();
    await press("Load installed fonts");
    await target("Load installed fonts").waitFor({ state: "hidden" });
    await press("Show font suggestions");
    assert.equal(await target("Garden Mono", "option").count(), 1);
    assert.equal(await target("OnlyInInventory", "option").count(), 1);
    await press("Garden Mono", "option");
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k) || "{}").terminalFontFamily === "Garden Mono",
      key,
    );
    assert.equal(await field.inputValue(), "Garden Mono");
    assert.equal(await page.evaluate(() => window.fontRequests), 2);
    assert.match(
      await page.evaluate(() =>
        document.documentElement.style.getPropertyValue("--blood-terminal"),
      ),
      /^"Garden Mono",/u,
    );
    assert.equal((await stored()).terminalFontFamily, "Garden Mono");
    assert.equal(
      await page.evaluate(() =>
        JSON.stringify([localStorage, sessionStorage]).includes("OnlyInInventory"),
      ),
      false,
    );
    assert.deepEqual(sent, []);
  });
});

await test("Terminal font suggestions own IME and Escape, restore focus and retain a quoted single family", async () => {
  await session(async ({ page, link, target, press }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, "queryLocalFonts", { value: undefined });
    });
    await page.goto(link);
    await press("Settings");
    await press("Terminal");
    const input = target("Terminal font face", "combobox");
    await input.waitFor();
    assert.equal(await input.getAttribute("aria-autocomplete"), "list");
    const preference = () =>
      page.evaluate(
        (k) => JSON.parse(localStorage.getItem(k) ?? "{}").terminalFontFamily ?? "",
        key,
      );
    await input.fill("日本語");
    for (const extra of [{ isComposing: true }, { keyCode: 229 }]) {
      for (const name of ["Enter", "Escape"]) {
        await input.dispatchEvent("keydown", {
          key: name,
          code: name,
          bubbles: true,
          cancelable: true,
          ...extra,
        });
        assert.equal(await input.inputValue(), "日本語");
        assert.equal(await preference(), "");
      }
    }
    await input.press("Escape");
    assert.equal(await input.inputValue(), "");
    assert.equal(await input.evaluate((node) => document.activeElement === node), true);
    await input.fill("bad\tname");
    await input.press("Enter");
    await page
      .getByRole("alert")
      .filter({ hasText: "Enter a font family" })
      .waitFor({ state: "attached" });
    assert.equal(await preference(), "");
    await input.press("Escape");
    const requested = 'Custom "Mono", Other';
    await input.fill(requested);
    await input.press("Enter");
    await page.waitForFunction(
      ([k, value]) => JSON.parse(localStorage.getItem(k) ?? "{}").terminalFontFamily === value,
      [key, requested],
    );
    assert.equal(await preference(), requested);
    const stack = await page.evaluate(() =>
      document.documentElement.style.getPropertyValue("--blood-terminal"),
    );
    assert.ok(stack.startsWith('"Custom \\22 Mono\\22 , Other",'), stack);
    await input.fill("discard");
    await target("Search settings", "textbox").focus();
    assert.equal(await input.inputValue(), requested);
    assert.equal(await preference(), requested);
    await press("Use default font");
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k) ?? "{}").terminalFontFamily === "",
      key,
    );
    assert.equal(await input.inputValue(), "");
  });
});
