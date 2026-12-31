import { strict as assert } from "node:assert";
import { test } from "node:test";
import { freshSettings, session, settings, visit } from "./settings-session.mjs";

import { projectInventory } from "./agent-catalog.mjs";

// A provider's installed flag is insufficient to offer a crew. Project
// the same declared GUI capability on hydration and live status updates.
async function inventory(page, authenticated) {
  await projectInventory(page, (rows) => {
    const source = rows.find((row) => row.installed);
    assert.ok(source);
    const item = structuredClone(source);
    delete item.runtimeVariants;
    item.authState = authenticated ? "authenticated" : "missing";
    item.capabilities = {
      models: [
        { id: "sample-lead", label: "Lead model" },
        { id: "sample-helper", label: "Helper model" },
      ],
      efforts: ["low", "high"],
      modelEfforts: { "sample-lead": ["low", "high"], "sample-helper": ["low", "high"] },
      modes: ["agent"],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "server",
      presentationMode: "gui",
      presentationModes: ["gui"],
      mcpScope: { gui: "launch", terminal: "none" },
      settingDefs: [],
    };
    return [item];
  });
}
await test("New crew remains unavailable when the installed lead has no authenticated helper", async () => {
  await session(async (client) => {
    await inventory(client.page, false);
    const loaded = client.page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/agent-statuses",
    );
    await visit(client, 1280, "Crews", "Saved crews for the model picker");
    assert.equal((await loaded).status(), 200);
    const button = client.target("New crew");
    await button.waitFor();
    assert.ok(await button.isDisabled());
    assert.equal(await client.target("Lead + Sidekick").count(), 0);
  });
});

for (const width of [390, 1280]) {
  await test(
    "crews persist on the selected owner, keep failed edits and delete only after confirmation at " +
      width,
    async () => {
      await session(async (client) => {
        const { page, target, press, pair, stored } = client;
        await inventory(page, true);
        const initial = await visit(client, width, "Crews", "Saved crews for the model picker");
        assert.deepEqual(initial.crews, []);
        const add = target("New crew");
        await add.and(page.locator("button:enabled")).waitFor();
        assert.equal(await add.isDisabled(), false);
        // HeroUI hides the underlying page from assistive technology while
        // the picker is presented. Measure its trigger before opening.
        const box = await add.boundingBox();
        assert.ok(box && box.width > 0 && box.height > 0);
        await press("New crew");
        const kind = width < 768 ? "button" : "option";
        const choice = target("Lead + Sidekick", kind);
        await choice.waitFor();
        const description = await choice.getAttribute("aria-description");
        assert.ok(description?.includes("explores, builds and verifies"));
        if (width >= 768) {
          const item = await choice.boundingBox();
          assert.ok(item.x <= box.x && item.y >= box.y + box.height);
          await choice.focus();
          await page.keyboard.press("ArrowDown");
          await page.waitForFunction(() => document.activeElement?.ariaLabel === "Ship crew");
        } else {
          const sheet = await choice.boundingBox();
          assert.ok(sheet.width > 300 && sheet.height >= 48);
        }
        await page.keyboard.press("Escape");
        await choice.waitFor({ state: "detached" });
        await press("New crew");
        await press("Lead + Sidekick", kind);
        const field = target("Crew name", "textbox");
        await field.waitFor();
        assert.equal(await field.inputValue(), "Lead + Sidekick");
        await field.fill("Review group");
        const write = async (label, status = 200) => {
          const [response] = await Promise.all([settings(page, "POST"), press(label)]);
          assert.equal(response.status(), status);
          const patch = response.request().postDataJSON();
          assert.deepEqual(Object.keys(patch), ["crews"]);
          if (response.ok()) assert.deepEqual((await response.json()).settings.crews, patch.crews);
          return patch.crews;
        };
        await page.route(
          "**/api/settings",
          async (route) => {
            if (route.request().method() !== "POST") return route.continue();
            await route.fulfill({ status: 403, json: { code: "permission_denied" } });
          },
          { times: 1 },
        );
        const refused = await write("Save", 403);
        assert.equal(refused.length, 1);
        assert.equal(refused[0].name, "Review group");
        await page.waitForFunction(() =>
          document
            .querySelector(".semantic-text")
            ?.textContent?.includes("Couldn't save this change on the host."),
        );
        assert.equal(await field.inputValue(), "Review group");
        assert.deepEqual((await freshSettings(page, pair)).crews, []);
        const saved = await write("Save");
        assert.equal(saved[0].id, refused[0].id);
        assert.equal(saved[0].roles.length, 1);
        assert.equal(saved[0].policy, "crew-only");
        await target("Edit Review group").waitFor();
        assert.deepEqual((await freshSettings(page, pair)).crews, saved);
        assert.equal((await stored())?.crews, undefined);
        await press("Duplicate Review group");
        await field.waitFor();
        await field.fill("Second group");
        const both = await write("Save");
        assert.equal(both.length, 2);
        assert.equal(both[0].id, saved[0].id);
        assert.notEqual(both[1].id, both[0].id);
        await press("Delete Second group");
        await press("Cancel");
        await target("Delete Second group").waitFor();
        assert.deepEqual((await freshSettings(page, pair)).crews, both);
        await press("Delete Second group");
        assert.deepEqual(await write("Delete"), saved);
        await target("Delete Second group").waitFor({ state: "detached" });
        await press("Delete Review group");
        assert.deepEqual(await write("Delete"), []);
        assert.deepEqual((await freshSettings(page, pair)).crews, []);
      });
    },
  );
}
