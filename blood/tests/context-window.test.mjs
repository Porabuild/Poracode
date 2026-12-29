import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

await test("thread context is sourced from owner history and closes independently across the compact boundary", async () => {
  await standalone(
    async ({ link }) => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({
          viewport: { width: 1280, height: 800 },
          deviceScaleFactor: 2,
          reducedMotion: "reduce",
        });
        page.setDefaultTimeout(7500);
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.name));
        await page.route(/^https:/u, (route) => route.abort());
        const button = (name) => page.getByRole("button", { name, exact: true });
        const press = async (name) => {
          // The same thread is available in both Home and its persistent sidebar.
          const node =
            name === "Workspace review"
              ? button(name).filter({ visible: true }).first()
              : button(name);
          await node.waitFor();
          const bounds = await node.boundingBox();
          assert.ok(bounds && bounds.width > 0 && bounds.height > 0, name);
          await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        };
        // The sidebar is actionable as soon as the owner snapshot arrives.
        // Hold the real ticket until the pointer release has been processed.
        const hold = Promise.withResolvers();
        const ticket = "**/api/auth/websocket-ticket";
        const history = "/api/threads/sample-tools/history";
        const requests = [];
        page.on("request", (r) => {
          if (new URL(r.url()).pathname === history) requests.push(r.method());
        });
        await page.route(
          ticket,
          async (route) => {
            await hold.promise;
            await route.continue();
          },
          { times: 1 },
        );
        try {
          await Promise.all([page.waitForRequest(ticket), page.goto(link)]);
          await press("Workspace review");
          assert.deepEqual(requests, []);
        } catch (error) {
          hold.resolve();
          throw error;
        }
        const response = page.waitForResponse((r) => new URL(r.url()).pathname === history);
        hold.resolve();
        const result = await response;
        assert.equal(result.status(), 200);
        const info = await result.json();
        assert.deepEqual(info.contextUsage, {
          usedTokens: 71000,
          maxTokens: 200000,
          breakdown: [{ id: "input", label: "Input", tokens: 71000 }],
        });
        const label = "Show context usage details";
        const trigger = button(label);
        const panel = page.getByRole("region", { name: "Thread context usage", exact: true });
        await trigger.waitFor();
        assert.equal(await trigger.getAttribute("aria-pressed"), "false");
        assert.equal(await panel.count(), 0);
        const before = await trigger.boundingBox();
        assert.equal(before.height, 36);
        await press(label);
        await panel.waitFor();
        assert.equal(
          await button("Hide context usage details").getAttribute("aria-pressed"),
          "true",
        );
        for (const text of ["36% Full", "71K used", "200K limit", "Input", "71,000"]) {
          const entry = panel.getByText(text, { exact: true });
          assert.equal(await entry.count(), 1, text);
          assert.ok(await entry.isVisible(), text);
        }
        await press("Close usage details");
        await panel.waitFor({ state: "detached" });
        await trigger.waitFor();
        await press(label);
        await panel.waitFor();
        await page.setViewportSize({ width: 767, height: 844 });
        await panel.waitFor({ state: "detached" });
        assert.equal(await button(label).count(), 0);
        assert.equal(await button("Hide context usage details").count(), 0);
        await page.setViewportSize({ width: 768, height: 844 });
        await trigger.waitFor();
        assert.equal(await panel.count(), 0);
        assert.equal(await trigger.getAttribute("aria-pressed"), "false");
        assert.deepEqual(requests, ["GET"]);
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true, seedContext: true },
  );
});
