import { strict as assert } from "node:assert";
import { test } from "node:test";
import { session } from "./settings-session.mjs";

function profileResponse(page, route) {
  return page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/profile/" + route,
  );
}

async function loadProfile({ page, press, target }, compact) {
  if (compact) await press("More");
  await press("Settings");
  if (compact) await press("Desktop Settings Agents, skills, MCP, plugins, usage, and more");
  const headers = profileResponse(page, "devices"),
    tokens = profileResponse(page, "token-stats"),
    core = profileResponse(page, "core-stats");
  await press(compact ? "Profile Identity and usage stats" : "Profile");
  const responses = await Promise.all([headers, tokens, core]);
  for (const response of responses) assert.equal(response.status(), 200);
  await page.getByRole("button", { name: "Edit", exact: true, disabled: false }).waitFor();
  assert.equal(await target("Share").count(), 0);
  return responses[2].json();
}

await test("profile range and metric tabs keep distinct names, selection and disabled state against hostd", async () => {
  await session(async (client) => {
    const { page, link, target, press } = client;
    await page.goto(link);
    const core = await loadProfile(client, false);
    assert.equal(core.scope, "device");
    for (const [name, selected] of [
      ["Activity", true],
      ["Costs", false],
      ["7d", false],
      ["30d", false],
      ["All", true],
      ["Prompts", true],
      ["Tokens", false],
    ]) {
      assert.equal(await target(name, "tab").getAttribute("aria-selected"), String(selected), name);
    }
    for (const title of ["Profile tabs", "Profile stats range", "Activity metric"])
      assert.ok(await target(title, "tablist").count(), title);
    assert.ok(await target("Tokens", "tab").isDisabled());
    const coreResponse = profileResponse(page, "core-stats"),
      tokens = profileResponse(page, "token-stats");
    await press("7d", "tab");
    const offset = await page.evaluate(() => -new Date().getTimezoneOffset());
    for (const response of await Promise.all([coreResponse, tokens])) {
      assert.equal(response.status(), 200);
      assert.deepEqual(response.request().postDataJSON(), {
        scope: "device",
        window: "7d",
        utcOffsetMinutes: offset,
      });
    }
    assert.equal(await target("7d", "tab").getAttribute("aria-selected"), "true");
    await press("Costs", "tab");
    assert.equal(await target("Costs", "tab").getAttribute("aria-selected"), "true");
    assert.equal(await target("Prompts", "tab").count(), 0);
    await press("Activity", "tab");
    assert.equal(await target("Activity", "tab").getAttribute("aria-selected"), "true");
    // The trigger and its option share a name. Opening the popover
    // removes the trigger from the accessibility tree.
    const menu = page.locator("#access-overlay");
    const dismiss = target("Dismiss popover", "button", menu);
    await press("All devices");
    await dismiss.waitFor();
    await press("All devices", "button", menu);
    await dismiss.waitFor({ state: "detached" });
    await target("All devices", "button", page.locator("#access")).waitFor();
    await press("General");
    await target("Language").waitFor();
    assert.equal(await target("Costs", "tab").count(), 0);
  });
});

await test("profile identity edits persist on the owner and are visible to a newly paired compact browser", async () => {
  await session(async (client) => {
    const { page, link, pair, target, press } = client;
    await page.goto(link);
    await loadProfile(client, false);
    await press("Edit");
    await target("Your name", "textbox").fill("Example Owner");
    await target("handle", "textbox").fill("Demo-123");
    const saved = profileResponse(page, "identity");
    await press("Save");
    const reply = await saved;
    assert.equal(reply.status(), 200);
    assert.equal(reply.request().postDataJSON().name, "Example Owner");
    assert.equal(reply.request().postDataJSON().handle, "demo123");
    assert.equal((await reply.json()).identity.name, "Example Owner");
    await target("Save").waitFor({ state: "detached" });
    await page.goto(new URL("/index.html", link).href);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(pair());
    const current = await loadProfile(client, true);
    assert.equal(current.identity.name, "Example Owner");
    assert.equal(current.identity.handle, "demo123");
    await press("Edit");
    await target("Your name", "textbox").fill("Discard");
    await press("Cancel");
    await press("Edit");
    assert.equal(await target("Your name", "textbox").inputValue(), "Example Owner");
    await press("Cancel");
    await press("Costs", "tab");
    const breakdown = target("Cost breakdown");
    const box = await breakdown.boundingBox();
    assert.equal(box?.height, 44);
    await press("Cost breakdown");
    await press("Daily costs");
    assert.equal(await target("Daily costs").count(), 0);
    await press("Cost breakdown");
    await press("Models");
    await press("Return to app");
    await target("Profile Identity and usage stats").waitFor();
  });
});
