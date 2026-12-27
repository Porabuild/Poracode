import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";
export const key = "poracode-shared-settings";
const notes = "https://poracode.com/changelog.json";
const packaged = JSON.parse(
  await readFile(new URL("../../website/public/changelog.json", import.meta.url), "utf8"),
);
export async function session(run) {
  await standalone(
    async ({ link, pair, dir }) => {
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
        await run({ page, link, pair, dir, target, press, stored, visits });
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
