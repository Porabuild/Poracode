import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { openWeb, waitForSurface } from "./web.mjs";

await test("the browser and native packages contain the same complete, localized message set", async () => {
  const dist = new URL("../../dist/", import.meta.url);
  const reference = JSON.parse(
    await readFile(new URL("../parity/message-catalogs.json", import.meta.url)),
  );
  const index = await readFile(new URL("web-blood/index.html", dist), "utf8");
  const script = index.match(/src="(.*?app\.js)"/u)[1];
  const base = new URL(script, new URL("web-blood/", dist));
  const locales = Object.entries(reference.locales);
  assert.equal(locales.length, 13);
  const source = await readFile(
    new URL("../packages/state/languages.blood", import.meta.url),
    "utf8",
  );
  const count = Number(source.match(/const MESSAGE_COUNT: u64 = (\d+)/u)?.[1]);
  assert.ok(count > 0);
  assert.equal(reference.keys, count);
  await openWeb(async (browser, endpoint) => {
    for (const [locale, entry] of locales) {
      const file = "locales/" + locale + ".json";
      const native = await readFile(new URL("desktop-blood/" + file, dist));
      const web = await readFile(new URL(file, base));
      assert.ok(web.equals(native));
      assert.equal(createHash("sha256").update(native).digest("hex"), entry.sha256);
      const { messages, shared } = JSON.parse(web);
      assert.equal(shared.length, 263);
      assert.equal(new Set(shared).size, shared.length);
      assert.ok(shared.every((key) => Object.hasOwn(messages, key)));
      assert.ok(!shared.includes("Send"));
      assert.ok(shared.includes("The voice connection failed. Try again."));
      assert.equal(Object.keys(messages).length, reference.keys);
      assert.ok(Object.values(messages).every((text) => text.length > 0));
      const page = await browser.newPage({
        locale,
        viewport: { width: 1280, height: 800 },
        serviceWorkers: "block",
      });
      try {
        const arrived = Promise.withResolvers();
        const release = Promise.withResolvers();
        await page.route("**/locales/*.json", async (route) => {
          arrived.resolve();
          await release.promise;
          await route.continue();
        });
        await page.goto(endpoint, { waitUntil: "commit" });
        await arrived.promise;
        try {
          await page.setViewportSize({ width: 1024, height: 768 });
          await page.evaluate(
            () =>
              new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
          );
          assert.equal(await page.locator("#access button").count(), 0);
        } finally {
          release.resolve();
        }
        await waitForSurface(page);
        assert.equal(await page.locator("html").getAttribute("lang"), locale);
        assert.equal(
          await page.getByRole("button", { name: messages.Connect, exact: true }).count(),
          1,
        );
        assert.equal(
          await page.getByRole("textbox").getAttribute("placeholder"),
          messages["Paste pairing URL…"],
        );
        await page.setViewportSize({ width: 390, height: 844 });
        await page
          .getByRole("button", { name: messages["Other ways to connect"], exact: true })
          .waitFor();
      } finally {
        await page.close();
      }
    }
  });
});
