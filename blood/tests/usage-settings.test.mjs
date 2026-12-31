import { strict as assert } from "node:assert";
import { test } from "node:test";
import { session, settings, freshSettings, visit, checked } from "./settings-session.mjs";

const call = (page, procedure) =>
  page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/git/call" &&
      r.request().postDataJSON().procedure === procedure,
  );
const intervalLabel = "Auto-refresh interval in minutes, 0 to turn off";
async function saved(page, field, expected) {
  await page.waitForFunction(
    ([key, value]) => {
      const local = JSON.parse(localStorage.getItem("poracode-shared-settings") ?? "{}");
      return (key === "usageDisplayMode" ? local[key] : local.usageDisplay?.[key]) === value;
    },
    [field, expected],
  );
}

for (const width of [390, 1280])
  await test(
    "Provider Usage at " +
      width +
      " keeps display on this device and submits the host refresh policy",
    async () => {
      await session(async (client) => {
        const { page, target, press, pair, stored } = client;
        const writes = [],
          resources = [];
        page.on("request", (r) => {
          const path = new URL(r.url()).pathname;
          if (r.method() === "POST" && path === "/api/settings") writes.push(r.postDataJSON());
          if (path.endsWith("usage-catalog.json")) resources.push(path);
        });
        const read = call(page, "getProviderUsage");
        const initial = await visit(client, width, "Provider Usage", "Tracking and display");
        const response = await read;
        assert.equal(response.status(), 200);
        assert.deepEqual(response.request().postDataJSON().payload, {});
        const result = (await response.json()).result;
        assert.ok(Array.isArray(result.snapshots));
        await target("Visible in sidebar").waitFor();
        assert.deepEqual(
          resources,
          [],
          "a paired client cannot load an inventory from its own build",
        );
        const circles = target("Show circles in sidebar", "switch");
        const cost = target("Show estimated cost", "switch");
        await checked(circles, true);
        await checked(cost, false);
        await press("Show circles in sidebar", "switch");
        await checked(circles, false);
        await saved(page, "showInSidebar", false);
        await press("Show estimated cost", "switch");
        await checked(cost, true);
        await saved(page, "showEstimatedCost", true);
        await press(width < 768 ? "Quota display" : "Used");
        await press("Remaining");
        await saved(page, "usageDisplayMode", "remaining");
        assert.deepEqual(writes, []);
        const auto = target(intervalLabel, "textbox");
        if (!(await auto.isVisible())) {
          await page.mouse.move(width * 0.7, 610);
          await page.mouse.wheel(0, 320);
        }
        await auto.waitFor();
        const update = async (value, minutes) => {
          await auto.fill(value);
          const [write] = await Promise.all([settings(page, "POST"), auto.press("Enter")]);
          assert.equal(write.status(), 200);
          const patch = write.request().postDataJSON();
          assert.deepEqual(Object.keys(patch), ["usage"]);
          assert.equal(patch.usage.autoRefresh, minutes !== 0);
          if (minutes) assert.equal(patch.usage.refreshIntervalMinutes, minutes);
          const accepted = (await write.json()).settings.usage;
          assert.equal(accepted.autoRefresh, minutes !== 0);
          if (minutes) assert.equal(accepted.refreshIntervalMinutes, minutes);
          assert.equal(accepted.showInSidebar, initial.usage.showInSidebar);
          assert.equal(accepted.showEstimatedCost, initial.usage.showEstimatedCost);
          await auto.and(page.locator(":enabled")).waitFor();
        };
        await update("0", 0);
        await update("1", 2);
        await update("321", 120);
        const fresh = await freshSettings(page, pair);
        assert.equal(fresh.usage.refreshIntervalMinutes, 120);
        assert.equal(fresh.usage.autoRefresh, true);
        assert.deepEqual(
          writes.map((r) => r.usage.autoRefresh),
          [false, true, true],
        );
        const prefs = await stored();
        assert.equal(prefs.usage, undefined);
        assert.equal(prefs.usageDisplayMode, "remaining");
        assert.equal(prefs.usageDisplay.showInSidebar, false);
        assert.equal(prefs.usageDisplay.showEstimatedCost, true);
      });
    },
  );

await test("paired Usage renders one validated reading, changes units locally and refreshes the same account", async () => {
  await session(
    async (client) => {
      const { page, target, press } = client;
      const agent = page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/api/agent-statuses" && r.ok(),
      );
      const read = call(page, "getProviderUsage");
      await visit(client, 1280, "Provider Usage", "Tracking and display");
      const statuses = (await (await agent).json()).windows;
      const report = (await (await read).json()).result;
      assert.equal(report.fromCache, true);
      assert.equal(report.snapshots.length, 1);
      const [record] = report.snapshots;
      const descriptor = statuses.find((item) => item.kind === record.providerId);
      assert.ok(descriptor?.label);
      assert.equal(record.windows.length, 1);
      assert.equal(record.windows[0].usedPercent, 37.5);
      const quota = async (text) =>
        page.waitForFunction((value) => {
          const rendered = document.querySelector(".semantic-text")?.textContent;
          return rendered?.includes("Daily") && rendered.includes(value);
        }, text);
      await quota("38%");
      const label = "Refresh " + descriptor.label;
      await target(label).waitFor();
      assert.equal(await page.getByRole("button", { name: label, exact: true }).count(), 1);
      await press("Used");
      await press("Remaining");
      await quota("63%");
      const [reply] = await Promise.all([call(page, "refreshProviderUsage"), press(label)]);
      assert.equal(reply.status(), 200);
      assert.deepEqual(reply.request().postDataJSON().payload, {
        force: true,
        providerIds: [record.providerId],
      });
      const result = (await reply.json()).result;
      assert.deepEqual(result.snapshots, [record]);
      await quota("63%");
      await target(label).and(page.locator(":enabled")).waitFor();
      await press("Visible in sidebar");
      await page.waitForFunction(() =>
        document.querySelector(".semantic-text")?.textContent?.includes("1 of 1 visible"),
      );
      assert.equal(
        await page.getByRole("option", { name: descriptor.label, exact: true }).count(),
        1,
      );
    },
    { seedUsage: true },
  );
});
