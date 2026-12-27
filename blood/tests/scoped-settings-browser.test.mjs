import { strict as assert } from "node:assert";
import { test } from "node:test";
import { session, key } from "./settings-session.mjs";

const settings = (page, method) =>
  page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/settings" && r.request().method() === method,
  );
async function saved(page, field, value) {
  await page.waitForFunction(
    (expected) =>
      JSON.parse(localStorage.getItem(expected.key) ?? "{}")[expected.field] === expected.value,
    { key, field, value },
  );
}
async function visit(client, section, width) {
  const { page, press, target } = client;
  if (width < 768) await press("More");
  await press("Settings");
  if (width < 768) await press("Desktop Settings Agents, skills, MCP, plugins, usage, and more");
  const label =
    width >= 768
      ? section
      : section === "Git"
        ? "Git Pull request defaults"
        : "Threads Follow-up and archive behavior";
  if (width < 768 && !(await target(label).isVisible())) {
    await page.mouse.move(width / 2, 640);
    await page.mouse.wheel(0, 1000);
  }
  await press(label);
}

for (const width of [390, 1280]) {
  await test(
    "Git device defaults and the three-step host automation slider at " + width,
    async () => {
      await session(async (client) => {
        const { link, page, target, press, stored, pair } = client;
        await page.setViewportSize({ width, height: 844 });
        const [first] = await Promise.all([settings(page, "GET"), page.goto(link)]);
        const initial = (await first.json()).settings;
        assert.equal(initial.prAutomationDefault, "off");
        await visit(client, "Git", width);
        await target("Create PR action").waitFor();
        assert.equal(await target("Git review mode").count(), Number(width >= 768));
        if (width >= 768) {
          await press("Git review mode");
          await press("Page");
          await saved(page, "gitReviewMode", "page");
        }
        await press("Create PR action");
        await press("Open dialog");
        await saved(page, "prCreateMode", "dialog");
        const slider = target("Default PR automation", "slider");
        await slider.waitFor();
        assert.equal(await slider.getAttribute("aria-valuemin"), "0");
        assert.equal(await slider.getAttribute("aria-valuemax"), "2");
        assert.equal(Number(await slider.getAttribute("aria-valuenow")), 0);
        assert.equal(await slider.getAttribute("aria-valuetext"), null);
        await slider.focus();
        const [result] = await Promise.all([
          settings(page, "POST"),
          page.keyboard.press("ArrowRight"),
        ]);
        assert.equal(result.status(), 200);
        assert.deepEqual(result.request().postDataJSON(), { prAutomationDefault: "fix" });
        assert.equal((await result.json()).settings.prAutomationDefault, "fix");
        const local = await stored();
        assert.equal(local.prAutomationDefault, undefined);
        assert.equal(local.prCreateMode, "dialog");
        await page.goto("about:blank");
        const [again] = await Promise.all([settings(page, "GET"), page.goto(pair())]);
        assert.equal((await again.json()).settings.prAutomationDefault, "fix");
        await visit(client, "Git", width);
        await slider.waitFor();
        assert.equal(Number(await slider.getAttribute("aria-valuenow")), 1);
        await slider.focus();
        const [reset] = await Promise.all([
          settings(page, "POST"),
          page.keyboard.press("ArrowLeft"),
        ]);
        assert.equal((await reset.json()).settings.prAutomationDefault, "off");
      });
    },
  );
  await test(
    "Threads keeps follow-up and confirmation choices local and writes just one scoped host field at " +
      width,
    async () => {
      await session(async (client) => {
        const { page, link, target, press, stored, pair } = client;
        await page.setViewportSize({ width, height: 844 });
        await page.goto(link);
        const refreshed = settings(page, "GET");
        await visit(client, "Threads", width);
        const initial = (await (await refreshed).json()).settings;
        const follow = target("Follow-up behavior");
        await follow.waitFor();
        await press("Follow-up behavior");
        await press("Queue");
        await saved(page, "followUpBehavior", "queue");
        await press("Confirm before deleting threads", "switch");
        await saved(page, "confirmThreadDelete", false);
        await press("Open GitHub pull requests in Poracode", "switch");
        await saved(page, "openChatPullRequests", false);
        const label = "Show all permission modes";
        if (width < 768 && !(await target(label, "switch").isVisible())) {
          await page.mouse.move(width / 2, 600);
          await page.mouse.wheel(0, 393);
        }
        const value = !initial.showAllPermissionModes;
        const [result] = await Promise.all([settings(page, "POST"), press(label, "switch")]);
        assert.equal(result.status(), 200);
        assert.deepEqual(result.request().postDataJSON(), { showAllPermissionModes: value });
        assert.equal((await result.json()).settings.showAllPermissionModes, value);
        assert.equal((await stored()).showAllPermissionModes, undefined);
        await page.goto("about:blank");
        const [again] = await Promise.all([settings(page, "GET"), page.goto(pair())]);
        assert.equal((await again.json()).settings.showAllPermissionModes, value);
        await visit(client, "Threads", width);
        await follow.waitFor();
        assert.equal(
          await target("Open GitHub pull requests in Poracode", "switch").getAttribute(
            "aria-checked",
          ),
          "false",
        );
        assert.equal(
          await target("Confirm before deleting threads", "switch").getAttribute("aria-checked"),
          "false",
        );
      });
    },
  );
}
