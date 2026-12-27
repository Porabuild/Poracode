import { strict as assert } from "node:assert";
import { test } from "node:test";
import { session, settings, freshSettings, visit, checked } from "./settings-session.mjs";

for (const width of [390, 1280])
  await test(
    "Search exclusions at " +
      width +
      " lock repository metadata and persist only the edited host field",
    async () => {
      await session(async (client) => {
        const { page, target, press, pair, stored } = client;
        const initial = await visit(client, width, "Search", "File search exclusions");
        const toggle = target("Use ignore files", "switch");
        await toggle.waitFor();
        assert.equal(initial.searchUseIgnoreFiles, true);
        await checked(toggle, true);
        const writes = [];
        await page.route("**/api/settings", async (route) => {
          const req = route.request();
          if (req.method() === "POST") {
            writes.push(req.postDataJSON());
            if (writes.length === 1)
              return route.fulfill({ status: 403, json: { code: "permission_denied" } });
          }
          return route.continue();
        });
        async function save(action, patch, status = 200) {
          const [response] = await Promise.all([settings(page, "POST"), action()]);
          assert.equal(response.status(), status);
          assert.deepEqual(response.request().postDataJSON(), patch);
          if (response.ok()) {
            const persisted = (await response.json()).settings;
            for (const [key, value] of Object.entries(patch))
              assert.deepEqual(persisted[key], value);
          }
        }
        const change = { searchUseIgnoreFiles: false };
        await save(() => press("Use ignore files", "switch"), change, 403);
        await target("Retry").waitFor();
        await checked(toggle, true);
        assert.ok((await freshSettings(page, pair)).searchUseIgnoreFiles);
        await save(() => press("Retry"), change);
        await checked(toggle, false);
        await target("Retry").waitFor({ state: "detached" });
        assert.equal(await target("Remove **/.git").count(), 0);
        assert.equal(initial.searchExclude["**/node_modules"], true);
        const ownRemoved = { ...initial.searchExclude };
        delete ownRemoved["**/node_modules"];
        await save(() => press("Remove **/node_modules"), { searchExclude: ownRemoved });
        await page.waitForFunction(() =>
          document
            .querySelector(".semantic-text")
            ?.textContent?.toUpperCase()
            .includes("INHERITED"),
        );
        const removed = { ...ownRemoved, "**/node_modules": false };
        await save(() => press("Remove **/node_modules"), { searchExclude: removed });
        await target("Remove **/node_modules").waitFor({ state: "detached" });
        const input = target("Add pattern", "textbox");
        await input.waitFor();
        await input.fill("   **/private Ω   ");
        const added = { ...removed, "**/private Ω": true };
        await save(() => input.press("Enter"), { searchExclude: added });
        await page.waitForFunction(() =>
          [...document.querySelectorAll("input,textarea")].some(
            (el) => el.ariaLabel === "Add pattern" && el.value === "",
          ),
        );
        await input.fill("**/private Ω");
        await press("Add");
        await page.waitForFunction(() =>
          [...document.querySelectorAll("input,textarea")].some(
            (el) => el.ariaLabel === "Add pattern" && el.value === "",
          ),
        );
        const live = await freshSettings(page, pair);
        assert.deepEqual(live.searchExclude, added);
        assert.equal(live.searchUseIgnoreFiles, false);
        assert.deepEqual(writes, [
          change,
          change,
          { searchExclude: ownRemoved },
          { searchExclude: removed },
          { searchExclude: added },
        ]);
        for (const key of ["searchUseIgnoreFiles", "searchExclude"])
          assert.equal((await stored())?.[key], undefined);
      });
    },
  );

await test("Project Search inherits the host, resets to no project document and publishes sparse overrides to a second client", async () => {
  await session(async (client) => {
    const { page, link, pair, press, target } = client;
    const mutations = [];
    page.on("request", (r) => {
      if (
        r.method() === "POST" &&
        ["/api/projects/command", "/api/settings"].includes(new URL(r.url()).pathname)
      )
        mutations.push(r.postDataJSON());
    });
    const [initial] = await Promise.all([settings(page, "GET"), page.goto(link)]);
    const before = (await initial.json()).settings;
    assert.equal(before.searchUseIgnoreFiles, true);
    await target("New thread").waitFor();
    await press("Search");
    await press("Open Project Settings");
    await target("Project name", "textbox").waitFor();
    await press("Search");
    const toggle = target("Use ignore files", "switch");
    await checked(toggle, true);
    assert.equal(await target("reset").count(), 0);
    assert.equal(await target("Remove **/.git").count(), 0);
    const patch = async (action, value) => {
      const [response] = await Promise.all([
        page.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === "/api/projects/command" &&
            r.request().method() === "POST",
        ),
        action(),
      ]);
      assert.equal(response.status(), 200);
      assert.deepEqual(response.request().postDataJSON(), {
        kind: "update",
        projectId: "smoke-project",
        patch: { searchSettings: value },
      });
      const project = (await response.json()).projects.find((p) => p.id === "smoke-project");
      assert.ok(project);
      assert.deepEqual(project.searchSettings ?? null, value);
    };
    await patch(() => press("Use ignore files", "switch"), { useIgnoreFiles: false });
    await checked(toggle, false);
    await target("reset").waitFor();
    await patch(() => press("reset"), null);
    await checked(toggle, true);
    await target("reset").waitFor({ state: "detached" });
    await patch(() => press("Remove **/dist"), { exclude: { "**/dist": false } });
    await target("Remove **/dist").waitFor({ state: "detached" });
    const input = target("Add pattern", "textbox");
    await input.fill("   **/private Ω  ");
    const expected = { exclude: { "**/dist": false, "**/private Ω": true } };
    await patch(() => press("Add"), expected);
    const peer = await page.context().newPage();
    try {
      peer.setDefaultTimeout(7500);
      await peer.setViewportSize({ width: 390, height: 844 });
      const [snapshot, read] = await Promise.all([
        peer.waitForResponse((r) => new URL(r.url()).pathname === "/api/snapshot" && r.ok()),
        settings(peer, "GET"),
        peer.goto(pair()),
      ]);
      const project = (await snapshot.json()).projects.find((p) => p.id === "smoke-project");
      assert.deepEqual(project.searchSettings, expected);
      const current = (await read.json()).settings;
      assert.deepEqual(current.searchExclude, before.searchExclude);
      assert.equal(current.searchUseIgnoreFiles, before.searchUseIgnoreFiles);
      assert.equal(mutations.length, 4);
    } finally {
      await peer.close();
    }
  });
});
