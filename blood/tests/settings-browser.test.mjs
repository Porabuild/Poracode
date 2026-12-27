import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";
import { releaseStorage } from "../packages/app_web/browser/releases.js";

const key = "poracode-shared-settings";
const notes = "https://poracode.com/changelog.json";
const packaged = JSON.parse(
  await readFile(new URL("../../website/public/changelog.json", import.meta.url), "utf8"),
);
const current = JSON.parse(
  await readFile(new URL("../../package.json", import.meta.url), "utf8"),
).version;

async function session(run) {
  await standalone(
    async ({ link, pair }) => {
      const browser = await chromium.launch();
      try {
        const context = await browser.newContext({
          viewport: { width: 1280, height: 800 },
          deviceScaleFactor: 2,
          reducedMotion: "reduce",
        });
        const page = await context.newPage();
        const errors = [];
        page.setDefaultTimeout(7500);
        page.on("pageerror", (e) => errors.push(e.name));
        const visits = [];
        await context.route(notes, async (route) => {
          const request = route.request();
          const headers = await request.allHeaders();
          visits.push({
            method: request.method(),
            safe:
              !headers.authorization &&
              !headers.cookie &&
              !headers.referer &&
              !headers["x-poracode-protocol-version"],
          });
          await route.fulfill({ json: packaged, headers: { "access-control-allow-origin": "*" } });
        });
        const target = (name, role = "button") =>
          page.getByRole(role, { name, exact: true }).first();
        const press = async (name, role) => {
          const element = target(name, role);
          await element.waitFor();
          const box = await element.boundingBox();
          assert.ok(box);
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        };
        const stored = () => page.evaluate((k) => JSON.parse(localStorage.getItem(k)), key);
        await run({ page, link, pair, target, press, stored, visits });
        assert.deepEqual(errors, []);
        assert.ok(visits.length > 0);
        for (const row of visits) assert.deepEqual(row, { method: "GET", safe: true });
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
}

await test("device controls persist across restart, follow storage events and preserve unrelated fields", async () => {
  await session(async ({ page, link, pair, target, press, stored }) => {
    await page.addInitScript((k) => {
      if (!localStorage.getItem(k))
        localStorage.setItem(k, JSON.stringify({ chatWidth: "wide", unknownFuture: { a: 42 } }));
    }, key);
    await page.goto(link);
    await press("Settings");
    await press("Appearance");
    await press("Word wrap", "switch");
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k)).codeWordWrap === true,
      key,
    );
    await press("Color scheme");
    await press("Light");
    await page.waitForFunction(() => document.documentElement.classList.contains("light"));
    await press("Increase");
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k)).guiChatFontSize === 14,
      key,
    );
    assert.deepEqual(await stored(), {
      chatWidth: "wide",
      unknownFuture: { a: 42 },
      codeWordWrap: true,
      themeMode: "light",
      guiChatFontSize: 14,
    });
    await press("General");
    await press("Language");
    await press("Deutsch");
    await page.waitForFunction(() => document.documentElement.lang === "de");
    assert.equal((await stored()).locale, "de");
    await page.goto(new URL("/index.html", link).href);
    await page.goto(pair());
    await page.waitForFunction(
      () =>
        document.documentElement.lang === "de" &&
        document.documentElement.classList.contains("light"),
    );
    const tab = await page.context().newPage();
    try {
      await tab.goto(new URL("/index.html", link).href);
      await tab.evaluate((k) => {
        const doc = JSON.parse(localStorage.getItem(k));
        localStorage.setItem(
          k,
          JSON.stringify({ ...doc, locale: "en", themeMode: "dark", codeWordWrap: false }),
        );
      }, key);
      await page.waitForFunction(
        () =>
          document.documentElement.lang === "en" &&
          document.documentElement.classList.contains("dark"),
      );
    } finally {
      await tab.close();
    }
    await press("Settings");
    await press("Appearance");
    assert.equal(await target("Word wrap", "switch").getAttribute("aria-checked"), "false");
    assert.deepEqual((await stored()).unknownFuture, { a: 42 });
  });
});

await test("host settings publish only the chosen field and converge on a fresh isolated client", async () => {
  await session(async ({ page, link, pair, press, target, stored }) => {
    const settings = (method) =>
      page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/api/settings" && r.request().method() === method,
      );
    const [initial] = await Promise.all([settings("GET"), page.goto(link)]);
    assert.equal((await initial.json()).settings.searchUseIgnoreFiles, true);
    await press("Settings");
    await press("Search");
    const [saved] = await Promise.all([settings("POST"), press("Use ignore files", "switch")]);
    assert.deepEqual(saved.request().postDataJSON(), { searchUseIgnoreFiles: false });
    assert.equal(saved.status(), 200);
    assert.equal((await saved.json()).settings.searchUseIgnoreFiles, false);
    assert.equal((await stored())?.searchUseIgnoreFiles, undefined);
    await page.goto("about:blank");
    const [fresh] = await Promise.all([settings("GET"), page.goto(pair())]);
    assert.equal((await fresh.json()).settings.searchUseIgnoreFiles, false);
    await press("Settings");
    await press("Search");
    assert.equal(await target("Use ignore files", "switch").getAttribute("aria-checked"), "false");
    const [restored] = await Promise.all([settings("POST"), press("Use ignore files", "switch")]);
    assert.equal((await restored.json()).settings.searchUseIgnoreFiles, true);
  });
});

await test("compact settings drill in and back, and the release dialog acknowledges only when dismissed", async () => {
  await session(async ({ page, link, press, target, visits }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      localStorage.setItem("lightcode-changelog-seen-version", "0.1.0");
      localStorage.setItem("lightcode-changelog-ack-version", "0.1.0");
      localStorage.setItem("lightcode-whatsnew-hidden", "true");
    });
    await page.goto(link);
    await press("More");
    assert.equal(await target("Got it").count(), 0);
    assert.deepEqual(
      await page.evaluate(() =>
        ["changelog-seen-version", "changelog-ack-version", "whatsnew-hidden"].map((k) =>
          localStorage.getItem("poracode-" + k),
        ),
      ),
      ["0.1.0", "0.1.0", "true"],
    );
    await press("Settings");
    await press("Appearance Theme and chat font size");
    await target("Word wrap", "switch").waitFor();
    assert.equal(await target("General Language, home scope, and shortcuts").count(), 0);
    await press("Return to app");
    await target("Appearance Theme and chat font size").waitFor();
    await press("Desktop Settings Agents, skills, MCP, plugins, usage, and more");
    await press("Provider Usage Tracking and display");
    await target("Display quotas as amount used or remaining.").waitFor();
    await press("Return to app");
    await target("Profile Identity and usage stats").waitFor();
    await press("Return to app");
    await target("Appearance Theme and chat font size").waitFor();
    await press("Return to app");
    await press("More");
    await press("What's New");
    await target("Got it").waitFor();
    assert.equal(
      await page.evaluate(() => localStorage.getItem("poracode-changelog-ack-version")),
      "0.1.0",
    );
    await press("Got it");
    await page.waitForFunction(
      (version) => localStorage.getItem("poracode-changelog-ack-version") === version,
      current,
    );
    assert.equal(
      await page.evaluate(() => localStorage.getItem("poracode-whatsnew-hidden")),
      "true",
    );
    await press("More");
    await target("Settings").waitFor();
    assert.equal(await target("What's New").count(), 0);
    assert.ok(visits.length >= 2);
  });
});

await test("release history keeps current markers over legacy keys and supports unavailable storage", () => {
  const db = new Map([
    ["lightcode-changelog-seen-version", "1.1.0"],
    ["poracode-changelog-seen-version", "1.2.0"],
    ["lightcode-changelog-cache", "cached"],
  ]);
  const store = releaseStorage({
    getItem: (k) => db.get(k) ?? null,
    setItem: (k, v) => db.set(k, v),
  });
  assert.equal(store.read("seen"), "1.2.0");
  assert.equal(store.read("cache"), "cached");
  assert.equal(db.get("poracode-changelog-cache"), "cached");
  store.save("acknowledged", "1.3.0");
  assert.equal(db.get("poracode-changelog-ack-version"), "1.3.0");
  const blocked = releaseStorage();
  assert.equal(blocked.read("seen"), null);
  assert.doesNotThrow(() => blocked.save("seen", "1.3.0"));
});
