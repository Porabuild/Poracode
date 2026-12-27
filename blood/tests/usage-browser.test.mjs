import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

await test("the compact thread obtains its named usage ring from the active host and previews it without a model change", async () => {
  await standalone(
    async ({ link }) => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          deviceScaleFactor: 2,
        });
        const errors = [];
        page.setDefaultTimeout(7500);
        page.on("pageerror", (error) => errors.push(error.name));
        const button = (name) => page.getByRole("button", { name, exact: true }).first();
        const tap = async (name) => {
          const target = button(name);
          await target.waitFor();
          const b = await target.boundingBox();
          assert.ok(b);
          await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
        };
        const catalog = page.waitForResponse(
          (r) => new URL(r.url()).pathname === "/api/agent-statuses",
        );
        await page.goto(link);
        const agent = (await (await catalog).json()).windows.find((a) => a.installed);
        assert.ok(agent && agent.capabilities.approvalPolicies.every((p) => p.id && p.label));
        const read = page.waitForResponse(
          (r) => new URL(r.url()).pathname === "/api/provider-usage",
        );
        await tap("Workspace review");
        const reply = await read;
        assert.equal(reply.status(), 200);
        assert.ok(Array.isArray((await reply.json()).snapshots));
        const label = agent.label + " usage";
        await button(label).waitFor();
        const frame = await button(label).boundingBox();
        assert.equal(frame.width, 28);
        assert.equal(frame.height, 28);
        assert.equal(await button("Review changes").count(), 0);
        await tap(label);
        await button("Close usage details").waitFor();
        assert.equal(await button(label).getAttribute("aria-expanded"), "true");
        await tap("Close usage details");
        await button("Close usage details").waitFor({ state: "hidden" });
        await tap(label);
        await tap(label + " — open usage panel");
        await button("Refresh").waitFor();
        await page.keyboard.press("Escape");
        await button("Refresh").waitFor({ state: "hidden" });
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true, standaloneDefault: true },
  );
});
