import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

const add = "Add attachment or capability";

async function tools(width, run) {
  await standalone(
    async ({ link, pair }) => {
      const browser = await chromium.launch();
      try {
        const touch = width < 768;
        const page = await browser.newPage({
          viewport: { width, height: touch ? 844 : 800 },
          deviceScaleFactor: touch ? 3 : 2,
          hasTouch: touch,
          reducedMotion: "reduce",
        });
        page.setDefaultTimeout(7500);
        const failures = [],
          submissions = [];
        page.on("pageerror", (error) => failures.push(error.name));
        await page.route(/^https:/u, (route) => route.abort());
        await page.route("**/api/threads/*/send", (route) => {
          submissions.push(route.request().postDataJSON());
          return route.fulfill({ status: 409, json: { code: "thread-busy" } });
        });
        const named = (name, role = "button") =>
          page.getByRole(role, { name, exact: true }).first();
        const tap = async (name, role) => {
          const item = named(name, role);
          await item.waitFor();
          const rect = await item.boundingBox();
          assert.ok(rect && rect.width > 0 && rect.height > 0, name);
          const point = [rect.x + rect.width / 2, rect.y + rect.height / 2];
          if (touch) await page.touchscreen.tap(...point);
          else await page.mouse.click(...point);
        };
        const settings = (method) =>
          page.waitForResponse(
            (r) => new URL(r.url()).pathname === "/api/settings" && r.request().method() === method,
          );
        const open = async (url) => {
          const [loaded] = await Promise.all([settings("GET"), page.goto(url)]);
          await tap("Workspace review");
          await named("Copy code").waitFor();
          await tap(add);
          await named("File Attach").waitFor();
          return (await loaded.json()).settings;
        };
        const initial = await open(link);
        await run({ page, initial, open, tap, named, settings, pair, submissions });
        assert.deepEqual(failures, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
}

for (const width of [390, 1280]) {
  await test(
    "thread add menu at " +
      width +
      " keeps run bindings read-only and writes the selected host's memory fields",
    async () => {
      await tools(width, async ({ page, initial, open, tap, named, settings, pair }) => {
        const active = initial.memory?.enabled === true;
        const before = active ? "Memory On" : "Memory Off";
        const after = active ? "Memory Off" : "Memory On";
        for (const label of ["File Attach", "Plan", before, "Plugins", "MCP Servers"]) {
          await named(label).waitFor();
        }
        assert.equal(await named("Side chat /btw").count(), 0);
        await tap("Plugins");
        await named("Back").waitFor();
        for (const field of await page.getByRole("switch").all())
          assert.equal(await field.isDisabled(), true);
        await tap("Back");
        await tap("MCP Servers");
        await named("Manage MCP servers").waitFor();
        if (width < 768) {
          await tap("Back");
        } else {
          await named("File Attach").waitFor();
          await page.keyboard.press("Escape");
          await named("Manage MCP servers").waitFor({ state: "detached" });
          await named("File Attach").waitFor();
        }
        await tap(before);
        const checked = () => named("Use memory", "switch").getAttribute("aria-checked");
        assert.equal(await checked(), String(active));
        assert.equal(await named("Learn from chats", "switch").isDisabled(), !active);
        assert.equal(await named("Learn from this thread", "switch").count(), 0);
        const [write] = await Promise.all([settings("POST"), tap("Use memory", "switch")]);
        assert.equal(write.status(), 200);
        const patch = write.request().postDataJSON();
        assert.deepEqual(Object.keys(patch), ["memory"]);
        assert.equal(patch.memory.enabled, !active);
        assert.deepEqual(patch.memory, { ...initial.memory, enabled: !active });
        assert.equal((await write.json()).settings.memory.enabled, !active);
        await named("Use memory", "switch")
          .and(page.locator('[aria-checked="' + !active + '"]'))
          .waitFor();
        await tap("Back");
        await named(after).waitFor();
        await page.goto("about:blank");
        assert.equal((await open(pair())).memory.enabled, !active);
        await tap(after);
        const [reset] = await Promise.all([settings("POST"), tap("Use memory", "switch")]);
        assert.equal((await reset.json()).settings.memory.enabled, active);
        // The menu and the settings page both have "Use memory". Follow
        // the original owner across navigation, then verify the new one.
        const menuId = await named("Use memory", "switch").getAttribute("data-id");
        assert.match(menuId, /^[a-f0-9]+$/iu);
        const menuSwitch = page.locator('[data-id="' + menuId + '"]');
        assert.equal(await menuSwitch.count(), 1);
        await tap("Memory settings");
        await menuSwitch.waitFor({ state: "detached" });
        await named("Memory settings").waitFor({ state: "detached" });
        const pageSwitch = named("Use memory", "switch");
        await pageSwitch.waitFor();
        assert.notEqual(await pageSwitch.getAttribute("data-id"), menuId);
        assert.equal(await checked(), String(active));
        const size = page.viewportSize();
        await page.mouse.move(size.width * 0.68, size.height * 0.72);
        await page.mouse.wheel(0, 2400);
        await named("Manage memories").waitFor();
      });
    },
  );
}

await test("plan remains an in-place mode change if the selected session model is absent from the model picker", async () => {
  await tools(390, async ({ page, tap, named, submissions }) => {
    const checked = async () => named("Plan").getAttribute("aria-pressed");
    assert.equal(await checked(), "false");
    await tap("Plan");
    await tap(add);
    assert.equal(await checked(), "true");
    await page.keyboard.press("Escape");
    const prompt = named("Send a message...", "textbox");
    await prompt.focus();
    await named("Collapse composer").waitFor();
    const editor = page.locator("#access textarea:not([data-collapsed])");
    await editor.waitFor();
    assert.ok(await editor.evaluate((field) => document.activeElement === field));
    await editor.fill("Make a plan");
    assert.equal(await editor.inputValue(), "Make a plan");
    const [post] = await Promise.all([
      page.waitForRequest((r) => new URL(r.url()).pathname.endsWith("/send")),
      tap("Send message"),
    ]);
    const input = post.postDataJSON();
    assert.equal(input.prompt, "Make a plan");
    assert.equal(input.config.mode, "plan");
    assert.equal(input.config.model, "smoke-model");
    assert.equal(input.modelSwitchItemId, undefined);
    assert.equal(submissions.length, 1);
  });
});
