import { strict as assert } from "node:assert";
import { test } from "node:test";
import sharp from "sharp";
import { openWeb, waitForSurface } from "./web.mjs";

async function checkTheme(page, mode) {
  await page.locator("html." + mode).waitFor({ state: "attached" });
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
      ),
  );
  const pixels = await sharp(await page.screenshot({ clip: { x: 1, y: 1, width: 12, height: 12 } }))
    .removeAlpha()
    .raw()
    .toBuffer();
  const mean = pixels.reduce((a, b) => a + b, 0) / pixels.length;
  assert.equal(mean > 128, mode === "light", mode + " background was " + mean);
}

await test("device appearance overrides the OS, while system mode follows changes without losing the form", async () => {
  await openWeb(async (browser, endpoint) => {
    const page = await browser.newPage({
      colorScheme: "light",
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
    });
    page.setDefaultTimeout(7500);
    await page.goto(endpoint);
    await waitForSurface(page);
    await checkTheme(page, "dark");
    for (const mode of ["light", "system"]) {
      await page.evaluate(
        (themeMode) =>
          localStorage.setItem("poracode-shared-settings", JSON.stringify({ themeMode })),
        mode,
      );
      await page.reload();
      await waitForSurface(page);
      await checkTheme(page, "light");
      const field = page.getByRole("textbox").first();
      await field.fill("preserve text");
      await page.emulateMedia({ colorScheme: "dark" });
      await checkTheme(page, mode === "system" ? "dark" : "light");
      assert.equal(await field.inputValue(), "preserve text");
      await page.emulateMedia({ colorScheme: "light" });
      await checkTheme(page, "light");
    }
    await page.close();
  });
});
