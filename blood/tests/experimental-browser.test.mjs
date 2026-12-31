import { strict as assert } from "node:assert";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { repo } from "./host.mjs";
import { checked, session, settings } from "./settings-session.mjs";
import { reachSettingsDestination } from "./visual-controls.mjs";

await test("all shipped catalogs translate runtime choices, notices and fallback reasons", async () => {
  const assets = join(repo, "dist/web-blood/assets");
  const [hash] = await readdir(assets);
  const locales = join(assets, hash, "locales");
  const files = await readdir(locales);
  assert.equal(files.length, 13);
  const reference = await readFile(
    join(repo, "src/renderer/views/SettingsOverlay/parts/ExperimentalSettings.tsx"),
    "utf8",
  );
  const keys = new Set([...reference.matchAll(/\bt`([^`]+)`/gu)].map((match) => match[1]));
  assert.ok(keys.size >= 25);
  for (const file of files) {
    const { messages } = JSON.parse(await readFile(join(locales, file), "utf8"));
    for (const key of keys) assert.ok(messages[key]?.trim(), file + " " + key);
  }
});

for (const width of [1280, 390]) {
  await test("paired runtime controls change only the backend at width " + width, async () => {
    await session(async ({ page, link, press, target, stored }) => {
      await page.setViewportSize({ width, height: 844 });
      // Exercise the real isolated host's writes. The test binary has no
      // optional helper distribution, so advertise availability on reads.
      await page.route("**/api/settings", async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (body.settings) {
          body.settings.experimentalRuntime = {
            ...body.settings.experimentalRuntime,
            requestedBackend: "rust",
            activeBackend: "rust",
            available: true,
            environmentOverride: false,
            frontendAvailable: true,
            helpers: [],
          };
        }
        await route.fulfill({ response, json: body });
      });
      const [snapshot] = await Promise.all([settings(page, "GET"), page.goto(link)]);
      assert.equal((await snapshot.json()).settings.bloodHelpersBackend, "rust");
      if (width < 768) await press("More");
      await press("Settings");
      if (width < 768)
        await press("Desktop Settings Agents, skills, MCP, plugins, usage, and more");
      await reachSettingsDestination(page, target("Experimental"), page.viewportSize());
      await press("Experimental");
      const backend = target("Blood Backend", "switch");
      await checked(backend, false);
      assert.equal(await target("Blood Frontend", "switch").isDisabled(), true);
      for (const choice of ["blood", "rust"]) {
        const [response] = await Promise.all([
          settings(page, "POST"),
          press("Blood Backend", "switch"),
        ]);
        assert.equal(response.status(), 200);
        assert.deepEqual(response.request().postDataJSON(), { bloodHelpersBackend: choice });
        assert.equal((await response.json()).settings.bloodHelpersBackend, choice);
        await checked(backend, choice === "blood");
      }
      assert.equal((await stored())?.bloodHelpersBackend, undefined);
      assert.equal((await stored())?.bloodFrontend, undefined);
    });
  });
}
