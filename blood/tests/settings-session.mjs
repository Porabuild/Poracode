import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { reachSettingsDestination } from "./visual-controls.mjs";
import { standalone } from "./host.mjs";
export const key = "poracode-shared-settings";
const notes = "https://poracode.com/changelog.json";
const packaged = JSON.parse(
  await readFile(new URL("../../website/public/changelog.json", import.meta.url), "utf8"),
);
export async function session(run, { seedUsage = false } = {}) {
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
        const target = (name, role = "button", scope = page) =>
          scope.getByRole(role, { name, exact: true }).first();
        const press = async (name, role, scope) => {
          // A picker can replace its projected DOM node during entrance.
          // Resolve the visible owner and read its bounds in the same frame.
          const element = target(name, role, scope).filter({ visible: true });
          const box = await element.evaluate((node) => {
            const { x, y, width, height } = node.getBoundingClientRect();
            return node.isConnected ? { x, y, width, height } : null;
          });
          assert.ok(box && box.width > 0 && box.height > 0, name);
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
    { seedAgent: true, seedTools: true, seedUsage },
  );
}

export const settings = (page, method) =>
  page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/settings" && r.request().method() === method,
  );
// A pairing URL differs by fragment only. Navigating the active page
// would never create the fresh client whose persisted settings we assert.
export async function freshSettings(page, pair) {
  const other = await page.context().newPage();
  try {
    other.setDefaultTimeout(7500);
    const [read] = await Promise.all([settings(other, "GET"), other.goto(pair())]);
    assert.equal(read.status(), 200);
    return (await read.json()).settings;
  } finally {
    await other.close();
  }
}
export async function visit(client, width, section, hint) {
  const { page, link, press, target } = client;
  await page.setViewportSize({ width, height: 844 });
  const [bootstrap] = await Promise.all([settings(page, "GET"), page.goto(link)]);
  assert.equal(bootstrap.status(), 200);
  if (width < 768) await press("More");
  await press("Settings");
  if (width < 768) await press("Desktop Settings Agents, skills, MCP, plugins, usage, and more");
  const name = width < 768 ? section + " " + hint : section;
  await reachSettingsDestination(page, target(name), page.viewportSize());
  await press(name);
  return (await bootstrap.json()).settings;
}
export async function checked(control, active) {
  await control.and(control.page().locator('[aria-checked="' + String(active) + '"]')).waitFor();
}
