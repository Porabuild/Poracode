import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

await test("automation snapshots and suggestions use the selected device zone without writing a schedule", async () => {
  await standalone(
    async ({ pair }) => {
      const browser = await chromium.launch();
      try {
        for (const [width, timezoneId] of [
          [390, "Asia/Kathmandu"],
          [1280, "Europe/Malta"],
        ]) {
          const phone = width < 768;
          const page = await browser.newPage({
            viewport: { width, height: 844 },
            hasTouch: phone,
            deviceScaleFactor: phone ? 3 : 2,
            timezoneId,
            reducedMotion: "reduce",
          });
          page.setDefaultTimeout(7500);
          const errors = [],
            reads = [],
            writes = [];
          page.on("pageerror", (error) => errors.push(error.name));
          await page.route(/^https:/u, (route) => route.abort());
          await page.route("**/api/schedules/**", (route) => {
            if (route.request().method() === "GET") return route.continue();
            writes.push(route.request().method());
            return route.abort();
          });
          page.on("request", (r) => {
            const url = new URL(r.url());
            if (url.pathname === "/api/automations")
              reads.push([
                r.method(),
                url.searchParams.get("filter"),
                url.searchParams.get("limit"),
              ]);
          });
          const target = (name, role = "button") =>
            page.getByRole(role, { name, exact: typeof name === "string" }).first();
          const click = async (name, role) => {
            const item = target(name, role);
            await item.waitFor();
            const rect = await item.boundingBox();
            assert.ok(rect && rect.width > 0 && rect.height > 0);
            const center = [rect.x + rect.width / 2, rect.y + rect.height / 2];
            if (phone) await page.touchscreen.tap(...center);
            else await page.mouse.click(...center);
          };
          const status = page.waitForResponse(
            (r) => new URL(r.url()).pathname === "/api/agent-statuses" && r.ok(),
          );
          await Promise.all([page.goto(pair()), status]);
          if (phone) await click("More");
          const incoming = page.waitForResponse(
            (r) => new URL(r.url()).pathname === "/api/automations",
          );
          await click("Automations");
          const response = await incoming;
          assert.equal(response.status(), 200);
          assert.deepEqual((await response.json()).schedules, []);
          await target("Scheduled", "tab").waitFor();
          assert.equal(await target("Scheduled", "tab").getAttribute("aria-selected"), "true");
          await click("Results", "tab");
          await target("Results", "tab").and(page.locator('[aria-selected="true"]')).waitFor();
          await click("Scheduled", "tab");
          const title = /^Daily brief Start each day with priorities and next steps\. Weekdays at/u;
          const card = target(title);
          await card.waitFor();
          const bounds = await card.boundingBox();
          assert.equal(bounds.height, 52);
          assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
          await click(title);
          await target("Create automation").waitFor();
          const resolved = await page.evaluate(
            () => Intl.DateTimeFormat().resolvedOptions().timeZone,
          );
          if (phone) assert.match(resolved, /^Asia\/Kath?mandu$/u);
          else assert.equal(resolved, timezoneId);
          await page.mouse.move(width * 0.6, 683);
          // Chromium divides mouse.wheel deltaY by deviceScaleFactor (3 on compact phone).
          await page.mouse.wheel(0, phone ? 344 * 3 : 344);
          const zone = target("Time zone");
          await zone.waitFor();
          assert.ok(await zone.isEnabled());
          assert.equal(await zone.getAttribute("aria-description"), resolved);
          await click("Time zone");
          await target(resolved).waitFor();
          await click("UTC");
          await zone.and(page.locator('[aria-description="UTC"]')).waitFor();
          assert.equal(await target(resolved).count(), 0);
          assert.deepEqual(reads, [["GET", "unread", "50"]]);
          assert.deepEqual(writes, []);
          assert.deepEqual(errors, []);
          await page.close();
        }
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
});
