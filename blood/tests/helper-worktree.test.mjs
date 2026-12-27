import { strict as assert } from "node:assert";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { session } from "./settings-session.mjs";

const settings = (page, method) =>
  page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/settings" && r.request().method() === method,
  );
const browse = (page) =>
  page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/git/call" &&
      r.request().postDataJSON().procedure === "browseHostDirectory",
  );

// A pairing URL differs by fragment only. Navigating the active page
// would never create the fresh client whose persisted settings we assert.
async function freshSettings(page, pair) {
  const other = await page.context().newPage();
  try {
    other.setDefaultTimeout(7500);
    const [read] = await Promise.all([settings(other, "GET"), other.goto(pair())]);
    assert.equal(read.status(), 200);
    return (await read.json()).settings;
  } finally {
    await other.close();
  }
}
async function visit(client, width, section, hint) {
  const { page, link, press, target } = client;
  await page.setViewportSize({ width, height: 844 });
  const [bootstrap] = await Promise.all([settings(page, "GET"), page.goto(link)]);
  assert.equal(bootstrap.status(), 200);
  if (width < 768) await press("More");
  await press("Settings");
  if (width < 768) await press("Desktop Settings Agents, skills, MCP, plugins, usage, and more");
  const name = width < 768 ? section + " " + hint : section;
  if (!(await target(name).isVisible())) {
    await page.mouse.move(width / 2, 640);
    await page.mouse.wheel(0, 1000);
  }
  await press(name);
  return (await bootstrap.json()).settings;
}
async function set(client, action, key, value) {
  const [response] = await Promise.all([settings(client.page, "POST"), action()]);
  assert.equal(response.status(), 200);
  const fields = response.request().postDataJSON();
  assert.equal(fields[key], value);
  assert.equal((await response.json()).settings[key], value);
  return fields;
}
async function checked(control, active) {
  await control
    .page()
    .waitForFunction(
      ({ id, expected }) => document.getElementById(id)?.getAttribute("aria-checked") === expected,
      { id: await control.getAttribute("id"), expected: String(active) },
    );
}

for (const width of [1280, 390]) {
  await test(
    "AI Helpers at " + width + " handles delayed saves, keyboard selection and a fresh pairing",
    async () => {
      await session(async (client) => {
        const { page, pair } = client;
        const discovered = page.waitForResponse(
          (r) => new URL(r.url()).pathname === "/api/agent-statuses" && r.ok(),
        );
        const initial = await visit(
          client,
          width,
          "AI Helpers",
          "Title, commit, and conflict models",
        );
        assert.equal(initial.titleGenProvider, "auto");
        const title = page.getByRole("radiogroup", { name: "Title Generation mode", exact: true });
        await title.waitFor();
        const available = (await (await discovered).json()).windows.filter((a) => a.installed);
        assert.equal(available.length, 1);
        const caps = available[0].capabilities;
        const light = caps.models.find((m) => /\bmini\b/iu.test(m.id + " " + m.label));
        assert.ok(light && light.id !== caps.models[0].id);
        assert.ok(caps.efforts.includes("low") && caps.efforts.includes("medium"));
        const options = async (name) =>
          page
            .getByRole("button", { name, exact: true })
            .evaluateAll((rows) => rows.map((b) => b.getAttribute("aria-description")));
        assert.deepEqual(await options("Select model"), [
          light.label,
          light.label,
          caps.models[0].label,
        ]);
        assert.deepEqual(await options("Effort and context"), ["Low", "Low", "Medium"]);
        const names = await page
          .getByRole("radiogroup")
          .evaluateAll((nodes) => nodes.map((el) => el.ariaLabel));
        for (const field of [
          "Title Generation mode",
          "Commit Message Generation mode",
          "Conflict Resolver mode",
          "Open conflict resolver in",
        ])
          assert.ok(names.includes(field), field);
        const radio = async (name) => {
          const ids = (await title.getAttribute("aria-owns")).split(" ");
          const control = page
            .locator(ids.map((id) => "#" + id).join(","))
            .and(page.getByRole("radio", { name, exact: true }));
          await control.waitFor();
          return control;
        };
        const auto = await radio("Auto");
        const disabled = await radio("Disabled");
        await checked(auto, true);
        const reached = Promise.withResolvers(),
          ack = Promise.withResolvers();
        const writes = [];
        await page.route("**/api/settings", async (route) => {
          if (route.request().method() === "POST") {
            writes.push(route.request().postDataJSON());
            if (writes.length === 1) {
              reached.resolve();
              await ack.promise;
            }
          }
          await route.continue();
        });
        const response = settings(page, "POST");
        try {
          await auto.focus();
          const sent = page.waitForRequest(
            (r) => new URL(r.url()).pathname === "/api/settings" && r.method() === "POST",
          );
          await page.keyboard.press("End");
          await sent;
          await reached.promise;
          assert.equal(writes[0].titleGenProvider, "disabled");
          assert.ok(
            !Object.keys(writes[0]).some((k) => k.startsWith("commitGen") || k.startsWith("wsl")),
          );
          await checked(auto, true);
          await checked(disabled, false);
          assert.equal(await disabled.getAttribute("aria-disabled"), "true");
          await page.keyboard.press("Home");
        } finally {
          ack.resolve();
        }
        assert.equal((await (await response).json()).settings.titleGenProvider, "disabled");
        await checked(disabled, true);
        assert.equal(writes.length, 1);
        assert.equal(await disabled.getAttribute("aria-disabled"), "false");
        assert.ok(await disabled.evaluate((e) => document.activeElement === e));
        await set(client, () => page.keyboard.press("Home"), "titleGenProvider", "auto");
        await checked(auto, true);
        assert.equal(writes.length, 2);
        assert.equal((await freshSettings(page, pair)).titleGenProvider, "auto");
      });
    },
  );
  await test(
    "Worktrees at " +
      width +
      " browses the paired host, filters folders, cancels and saves a scoped selection",
    async () => {
      await session(async (client) => {
        const { dir, page, press, target, pair, stored } = client;
        const base = await realpath(dir);
        const name = "Branch Ω";
        const chosen = join(base, name);
        await mkdir(chosen);
        await mkdir(join(base, "Elsewhere"));
        await writeFile(join(base, "Read-only file"), "first");
        const requests = [];
        page.on("request", (r) => {
          if (new URL(r.url()).pathname === "/api/settings" && r.method() === "POST")
            requests.push(r.postDataJSON());
        });
        const initial = await visit(client, width, "Worktrees", "Storage location and base folder");
        assert.equal(initial.worktreeStorageMode, "global");
        const launch = "Choose worktree base folder";
        const [root] = await Promise.all([browse(page), press(launch)]);
        assert.equal(root.status(), 200);
        const listing = (await root.json()).result;
        assert.equal(await realpath(listing.homePath), base);
        assert.equal(await realpath(listing.path), base);
        assert.ok(listing.entries.some((item) => item.name === name && item.type === "directory"));
        await target(name).waitFor();
        assert.equal(await target("Read-only file").count(), 0);
        const search = target("Search this folder", "textbox");
        await search.fill("Bran");
        await target("Elsewhere").waitFor({ state: "detached" });
        const [next] = await Promise.all([browse(page), press(name)]);
        assert.equal(next.status(), 200);
        assert.equal(await realpath(next.request().postDataJSON().payload.path), chosen);
        assert.equal(await realpath((await next.json()).result.path), chosen);
        await press("Cancel");
        await target("Use this folder").waitFor({ state: "detached" });
        assert.deepEqual(requests, []);
        await Promise.all([browse(page), press(launch)]);
        await Promise.all([browse(page), press(name)]);
        const choose = target("Use this folder");
        await page.waitForFunction(() =>
          [...document.querySelectorAll("button")].some(
            (b) => b.ariaLabel === "Use this folder" && !b.disabled,
          ),
        );
        assert.ok(await choose.isEnabled());
        const [write] = await Promise.all([settings(page, "POST"), press("Use this folder")]);
        assert.equal(write.status(), 200);
        assert.equal(await realpath((await write.json()).settings.worktreeBasePath), chosen);
        assert.deepEqual(Object.keys(requests[0]), ["worktreeBasePath"]);
        assert.equal(await realpath(requests[0].worktreeBasePath), chosen);
        assert.ok(!(await stored())?.worktreeBasePath);
        await set(
          client,
          () => press("Restore default worktree base folder"),
          "worktreeBasePath",
          "",
        );
        await press(width < 768 ? "Worktree storage location" : "Global folder");
        await set(
          client,
          () => press("Inside each project"),
          "worktreeStorageMode",
          "project-relative",
        );
        await target(launch).waitFor({ state: "detached" });
        assert.equal((await freshSettings(page, pair)).worktreeStorageMode, "project-relative");
        assert.equal(requests.length, 3);
      });
    },
  );
}
