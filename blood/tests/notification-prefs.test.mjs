import { strict as assert } from "node:assert";
import { test } from "node:test";
import { checked, key, session, settings } from "./settings-session.mjs";
import { reachSettingsDestination } from "./visual-controls.mjs";

async function openNotifications(client, width) {
  const { page, link, target, press } = client;
  await page.setViewportSize({ width, height: 844 });
  const [bootstrap] = await Promise.all([settings(page, "GET"), page.goto(link)]);
  assert.equal(bootstrap.status(), 200);
  if (width < 768) await press("More");
  await press("Settings");
  const tab = width < 768 ? "Notifications Alerts when threads need you" : "Notifications";
  await reachSettingsDestination(page, target(tab), page.viewportSize());
  await press(tab);
  await target("Enable notifications", "switch").waitFor();
}
async function setFixturePermission(page, initial, enabled) {
  await page.addInitScript(
    (fixture) => {
      window.permissionCalls = [];
      let current = fixture.initial;
      window.changePermission = (to) => {
        current = to;
        dispatchEvent(new Event("poracode:browser-notification-permission-changed"));
      };
      Object.defineProperty(globalThis, "Notification", {
        configurable: true,
        value: {
          get permission() {
            return current;
          },
          async requestPermission() {
            window.permissionCalls.push(navigator.userActivation.isActive);
            current = "denied";
            return current;
          },
        },
      });
      if (!localStorage.getItem(fixture.key))
        localStorage.setItem(
          fixture.key,
          JSON.stringify({ notificationsEnabled: fixture.enabled }),
        );
    },
    { key, initial, enabled },
  );
}
for (const width of [390, 1280]) {
  await test(
    "notification switches and the filter remain device-local and preserve other statuses at " +
      width,
    async () => {
      await session(async (client) => {
        const { page, target, press, stored } = client;
        await setFixturePermission(page, "denied", true);
        const writes = [];
        page.on("request", (r) => {
          if (r.method() !== "GET" && new URL(r.url()).pathname === "/api/settings")
            writes.push(r.method());
        });
        await openNotifications(client, width);
        const toggle = async (name, on) => {
          const item = target(name, "switch");
          await checked(item, !on);
          await reachSettingsDestination(page, item, page.viewportSize());
          await press(name, "switch");
          await checked(item, on);
        };
        await toggle("Play notification sound", false);
        assert.equal((await stored()).notificationSound, false);
        await toggle("Needs Attention", false);
        await toggle("Done", false);
        assert.deepEqual((await stored()).notificationStatuses, {
          done: false,
          needsAttention: false,
          error: true,
        });
        await toggle("Notify for L2 CLI threads", false);
        assert.equal((await stored()).notifyL2Cli, false);
        const filter = width < 768 ? "Show notifications" : "Always";
        await reachSettingsDestination(page, target(filter), page.viewportSize());
        await press(filter);
        await press("Only when unfocused");
        await page.waitForFunction(
          (k) => JSON.parse(localStorage.getItem(k)).notificationFilter === "unfocused",
          key,
        );
        await toggle("Enable notifications", false);
        assert.equal(await target("Play notification sound", "switch").isDisabled(), true);
        assert.equal((await stored()).notificationsEnabled, false);
        await toggle("Enable notifications", true);
        await checked(target("Done", "switch"), false);
        await checked(target("Play notification sound", "switch"), false);
        assert.equal((await stored()).notificationFilter, "unfocused");
        assert.deepEqual(await page.evaluate(() => window.permissionCalls), []);
        assert.deepEqual(writes, []);
      });
    },
  );
}
await test("settings never invokes notification permission on entry and follows browser changes before and after a gesture", async () => {
  await session(async (client) => {
    const { page, target, press, stored } = client;
    await setFixturePermission(page, "default", false);
    await openNotifications(client, 1280);
    const allow = target("Allow");
    await allow.waitFor();
    assert.deepEqual(await page.evaluate(() => window.permissionCalls), []);
    await page.evaluate(() => window.changePermission("granted"));
    await allow.waitFor({ state: "detached" });
    await page.evaluate(() => window.changePermission("default"));
    await allow.waitFor();
    await press("Allow");
    await allow.waitFor({ state: "detached" });
    assert.deepEqual(await page.evaluate(() => window.permissionCalls), [true]);
    assert.equal((await stored()).notificationsEnabled, false);
    await page.waitForFunction(() =>
      document
        .querySelector(".semantic-text")
        ?.textContent?.includes("Blocked in browser settings."),
    );
    await press("Enable notifications", "switch");
    await checked(target("Enable notifications", "switch"), true);
    assert.deepEqual(await page.evaluate(() => window.permissionCalls), [true]);
  });
});
