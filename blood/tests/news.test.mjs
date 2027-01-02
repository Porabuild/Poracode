import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";
import { checked, session, visit } from "./settings-session.mjs";
import { DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY } from "../packages/app_web/browser/font-access.js";
import { newsLine } from "../packages/app_web/browser/news.js";

const feed = "https://poracode.com/news.json";
const key = "poracode-shared-settings";
const cache = "poracode-news-feed-cache";
const sample = {
  version: 1,
  items: [
    {
      id: "fixture",
      kind: "announcement",
      text: { en: "A new way to schedule" },
      action: { type: "feature", feature: "schedules" },
    },
  ],
};
const get = (page, name) => page.getByRole("button", { name, exact: true }).first();
const region = (page) => page.getByRole("region", { name: "News", exact: true });

async function click(page, name) {
  await get(page, name).focus();
  await page.keyboard.press("Enter");
}

async function setup(width, run, options = {}) {
  await standalone(
    async (host) => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({
          viewport: { width, height: 844 },
          serviceWorkers: "block",
          reducedMotion: "reduce",
        });
        const errors = [],
          publicReads = [],
          privateReads = [];
        page.setDefaultTimeout(7500);
        page.on("pageerror", (error) => errors.push(error.name));
        page.on("request", (r) => {
          const path = new URL(r.url()).pathname;
          if (
            ["/api/profile/core-stats", "/api/profile/token-stats", "/api/schedules"].includes(path)
          )
            privateReads.push(path);
        });
        // The floating desktop-fonts prompt covers the foot of a short release
        // note, and covered controls leave the accessibility tree.
        await page.addInitScript((name) => {
          if (location.protocol === "http:") localStorage.setItem(name, "dismissed");
        }, DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY);
        // Browser tests never send real traffic or follow promotional URLs.
        await page.route("https://poracode.com/changelog.json", (route) => route.abort());
        await page.route(feed, async (route) => {
          publicReads.push(await route.request().allHeaders());
          await route.fulfill({
            status: 200,
            headers: { "access-control-allow-origin": "*" },
            json: sample,
          });
        });
        if (options.disabled)
          await page.addInitScript((name) => {
            if (location.protocol === "http:")
              localStorage.setItem(name, JSON.stringify({ newsLineEnabled: false }));
          }, key);
        if (options.cached)
          await page.addInitScript(
            ({ name, doc }) => {
              if (location.protocol === "http:")
                localStorage.setItem(name, JSON.stringify({ fetchedAt: Date.now(), feed: doc }));
            },
            { name: cache, doc: sample },
          );
        const open = async () => {
          await page.goto(host.pair());
          await click(page, "New thread");
          await get(page, "Launch thread").waitFor();
        };
        await open();
        await run({ page, publicReads, privateReads, host, open });
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
}

await test("a disabled line never mounts, reads a feed or requests personal activity", async () => {
  await setup(
    1440,
    async ({ page, publicReads, privateReads }) => {
      const draft = page.getByRole("textbox", { name: "Send a message..." });
      await draft.fill("Keep my choices");
      await get(page, "Launch thread").waitFor();
      assert.equal(await region(page).count(), 0);
      assert.deepEqual(publicReads, []);
      assert.deepEqual(privateReads, []);
      assert.equal(await page.evaluate((name) => localStorage.getItem(name), cache), null);
    },
    { disabled: true },
  );
});

await test("compact web defers the feed and the same desktop visit survives compact and wide transitions", async () => {
  await setup(390, async ({ page, publicReads, privateReads }) => {
    assert.equal(await region(page).count(), 0);
    assert.deepEqual(publicReads, []);
    assert.deepEqual(privateReads, []);
    const original = page.getByRole("textbox", { name: "Plan, ask, build…" });
    await original.fill("Draft retained");
    const reads = Promise.all(
      ["/api/profile/core-stats", "/api/profile/token-stats", "/api/schedules"].map((path) =>
        page.waitForResponse(
          (response) => new URL(response.url()).pathname === path && response.ok(),
        ),
      ),
    );
    await page.setViewportSize({ width: 768, height: 844 });
    const news = region(page);
    await news.waitFor({ state: "attached" });
    await page.waitForFunction((name) => !!localStorage.getItem(name), cache);
    await reads;
    assert.equal(publicReads.length, 1);
    for (const field of ["cookie", "authorization", "referer", "x-poracode-protocol-version"])
      assert.ok(!Object.hasOwn(publicReads[0], field));
    assert.deepEqual(
      new Set(privateReads),
      new Set(["/api/profile/core-stats", "/api/profile/token-stats", "/api/schedules"]),
    );
    assert.equal(await news.getAttribute("aria-roledescription"), "carousel");
    await click(page, "Pause news");
    await get(page, "Resume news").waitFor();
    assert.equal(await get(page, "Resume news").getAttribute("aria-pressed"), "true");
    const text = await news.textContent();
    assert.ok(text.length > 5);
    await page.setViewportSize({ width: 767, height: 844 });
    await news.waitFor({ state: "detached" });
    assert.equal(await original.inputValue(), "Draft retained");
    await page.setViewportSize({ width: 1280, height: 800 });
    await get(page, "Resume news").waitFor();
    assert.equal(await news.textContent(), text);
    assert.equal(publicReads.length, 1);
    assert.equal(privateReads.length, 3);
  });
});

await test("News is polite only during interaction, navigates both ways and keeps the editor anchored", async () => {
  await setup(
    1280,
    async ({ page, publicReads }) => {
      const news = region(page);
      const line = news.locator("[aria-live]");
      await news.waitFor({ state: "attached" });
      await get(page, "Next").waitFor();
      const box = await page.getByRole("textbox", { name: "Send a message..." }).boundingBox();
      assert.equal(await line.getAttribute("aria-live"), "off");
      assert.ok(await get(page, "Previous").isDisabled());
      const before = await line.textContent();
      await click(page, "Next");
      await page.waitForFunction(
        (prev) =>
          document.querySelector('[aria-roledescription="carousel"] span')?.textContent !== prev,
        before,
      );
      assert.equal(await line.getAttribute("aria-live"), "polite");
      assert.notEqual(await line.textContent(), before);
      await click(page, "Previous");
      assert.equal(await line.textContent(), before);
      assert.deepEqual(
        await page.getByRole("textbox", { name: "Send a message..." }).boundingBox(),
        box,
      );
      await click(page, "Pause news");
      const plain = page.getByRole("textbox", { name: "Send a message..." });
      await plain.focus();
      await get(page, "Resume news").waitFor();
      assert.equal(await line.getAttribute("aria-live"), "polite");
      await click(page, "Resume news");
      await plain.focus();
      await page.waitForFunction(
        () =>
          document
            .querySelector('[aria-roledescription="carousel"] span')
            ?.getAttribute("aria-live") === "off",
      );
      await plain.press("ArrowRight");
      await page.waitForFunction(
        () =>
          document
            .querySelector('[aria-roledescription="carousel"] span')
            ?.getAttribute("aria-live") === "polite",
      );
      await plain.fill("Testing typing pause");
      await page.waitForFunction(
        () =>
          document
            .querySelector('[aria-roledescription="carousel"] span')
            ?.getAttribute("aria-live") === "polite",
      );
      assert.deepEqual(publicReads, []);
    },
    { cached: true },
  );
});

await test("the public feed caches only a checked document and a closed client discards in-flight replies", async () => {
  let end;
  const completion = new Promise((resolve) => {
    end = resolve;
  });
  let sent = 0,
    draws = 0;
  const originals = ["fetch", "localStorage"].map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
  ]);
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: () => null, setItem: () => assert.fail("no writes expected") },
    });
    let abort;
    globalThis.fetch = (url, init) => {
      assert.equal(url, feed);
      assert.equal(init.credentials, "omit");
      assert.equal(init.referrerPolicy, "no-referrer");
      assert.equal(init.redirect, "error");
      abort = init.signal;
      sent += 1;
      return completion;
    };
    const handler = newsLine(
      {
        newsInput(mode) {
          assert.equal(mode, 1);
        },
        newsOutput(mode) {
          return mode === 0;
        },
      },
      () => {
        draws += 1;
      },
      () => new Uint8Array(),
    );
    handler.frame();
    handler.frame();
    handler.close();
    assert.equal(sent, 1);
    assert.equal(abort.aborted, true);
    end(new Response("{}"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(draws, 0);
  } finally {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

for (const width of [390, 1280]) {
  await test(`General controls the draft news and activity independently on this device at ${width}`, async () => {
    await session(async (client) => {
      const { page, press, target, stored } = client;
      const writes = [];
      page.on("request", (r) => {
        if (new URL(r.url()).pathname === "/api/settings" && r.method() === "POST")
          writes.push(r.postDataJSON());
      });
      if (width < 768) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(client.link);
        await press("More");
        await press("Settings");
        await press("General Language, home scope, and shortcuts");
      } else await visit(client, width, "General", "Language, home scope, and shortcuts");
      const master = target("News line", "switch");
      const activity = target("Activity highlights", "switch");
      await checked(master, true);
      await checked(activity, true);
      await press("Activity highlights", "switch");
      await checked(activity, false);
      assert.equal((await stored()).newsLineActivity, false);
      await press("News line", "switch");
      await checked(master, false);
      await activity.waitFor({ state: "detached" });
      assert.equal((await stored()).newsLineEnabled, false);
      await press("News line", "switch");
      await checked(master, true);
      await checked(activity, false);
      assert.equal((await stored()).newsLineEnabled, true);
      assert.deepEqual(writes, []);
    });
  });
}

await test("a pointer over the news text pauses rotation and controls are centered beneath it", async () => {
  await setup(
    1440,
    async ({ page }) => {
      const line = region(page).locator("[aria-live]");
      await line.waitFor({ state: "attached" });
      await get(page, "Select branch").waitFor();
      const draft = await page.getByRole("textbox", { name: "Send a message..." }).boundingBox();
      const next = await get(page, "Next").boundingBox();
      assert.ok(Math.abs(next.x + next.width / 2 - (draft.x + draft.width / 2)) < 28);
      await page.mouse.move(draft.x + 30, next.y - 15);
      await page.waitForFunction(
        () =>
          document
            .querySelector('[aria-roledescription="carousel"] span')
            ?.getAttribute("aria-live") === "polite",
      );
      await page.mouse.move(next.x + 10, next.y + 10);
      assert.equal(await line.getAttribute("aria-live"), "polite");
      await page.mouse.move(1100, 65);
      await page.waitForFunction(
        () =>
          document
            .querySelector('[aria-roledescription="carousel"] span')
            ?.getAttribute("aria-live") === "off",
      );
    },
    { cached: true },
  );
});

await test("a public feature action opens its in-app page and stays hidden across visits", async () => {
  await setup(
    1440,
    async ({ page, publicReads, open }) => {
      const line = region(page).locator("[aria-live]");
      await line.waitFor({ state: "attached" });
      await click(page, "Pause news");
      for (
        let i = 0;
        i < 64 && !(await line.textContent()).includes("A new way to schedule");
        i += 1
      ) {
        await click(page, "Next");
      }
      assert.ok((await line.textContent()).includes("A new way to schedule"));
      await click(page, "Create an automation");
      await region(page).waitFor({ state: "detached" });
      await page.waitForFunction(() =>
        JSON.parse(localStorage.getItem("poracode-newsline-hidden") ?? "[]").includes(
          "remote:fixture",
        ),
      );
      await page.goto("about:blank");
      await open();
      await line.waitFor({ state: "attached" });
      await click(page, "Pause news");
      for (let i = 0; i < 24; i += 1) {
        assert.ok(!(await line.textContent()).includes("A new way to schedule"));
        await click(page, "Next");
      }
      assert.equal(publicReads.length, 0);
    },
    { cached: true },
  );
});

await test("release details are an inline group with point numbers, Escape and focus restoration", async () => {
  await setup(
    1440,
    async ({ page }) => {
      const news = region(page);
      await news.waitFor({ state: "attached" });
      await click(page, "Pause news");
      const trigger = get(page, "Show me");
      for (let i = 0; i < 64 && !(await trigger.count()); i += 1) await click(page, "Next");
      const field = page.getByRole("textbox", { name: "Send a message..." });
      const before = await field.boundingBox();
      assert.equal(await trigger.getAttribute("aria-expanded"), "false");
      await click(page, "Show me");
      const card = news.getByRole("group", { name: "Release note" });
      await card.waitFor({ state: "attached" });
      assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      const first = await card.textContent();
      assert.match(first, /Point \d+ of \d+ in \d+\.\d+\.\d+/u);
      await click(page, "Next point");
      assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      assert.notEqual(await card.textContent(), first);
      assert.deepEqual(await field.boundingBox(), before);
      await page.keyboard.press("Escape");
      await card.waitFor({ state: "detached" });
      assert.equal(await trigger.getAttribute("aria-expanded"), "false");
      assert.ok(await trigger.evaluate((el) => document.activeElement === el));
      assert.ok(
        await page.evaluate(
          () => JSON.parse(localStorage.getItem("poracode-newsline-highlights")).retired.length > 0,
        ),
      );
    },
    { cached: true },
  );
});
