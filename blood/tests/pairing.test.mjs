import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { openWeb, waitForSurface } from "./web.mjs";

test("the compiled browser uses the shared portable Blood view with no host imports", async () => {
  const bytes = await readFile(new URL("../../dist/web-blood/surface.wasm", import.meta.url));
  assert.deepEqual(WebAssembly.Module.imports(await WebAssembly.compile(bytes)), []);
  await openWeb(async (browser, endpoint) => {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
    await page.goto(endpoint);
    await waitForSurface(page);
    const connect = page.getByRole("button", { name: "Connect", exact: true });
    assert.ok(await connect.isDisabled());
    await page.getByRole("textbox").fill("invalid");
    await page.waitForFunction(() => document.querySelector("#access button:enabled"));
    await connect.focus();
    await page.keyboard.press("Enter");
    await page.setViewportSize({ width: 767, height: 844 });
    const manual = page.getByRole("button", { name: "Other ways to connect" });
    await manual.waitFor();
    assert.equal(await page.getByRole("textbox").count(), 0);
    await page.setViewportSize({ width: 768, height: 844 });
    await connect.waitFor();
    assert.equal(await manual.count(), 0);
    await page.setViewportSize({ width: 390, height: 844 });
    await manual.waitFor();
    await manual.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("textbox").waitFor();
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.context().setOffline(true);
    await page.reload();
    await waitForSurface(page);
    await manual.waitFor();
    const keys = await page.evaluate(async () =>
      (await (await caches.open((await caches.keys())[0])).keys()).map(
        (r) => new URL(r.url).pathname,
      ),
    );
    assert.ok(keys.includes("/surface.wasm"));
    assert.ok(keys.every((path) => !path.startsWith("/api/")));
  });
});
