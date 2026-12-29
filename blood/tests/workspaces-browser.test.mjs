import { strict as assert } from "node:assert";
import { test } from "node:test";
import { session, visit, key } from "./settings-session.mjs";
import { workspaceWindow } from "../packages/app_web/browser/workspace-window.js";

const windowKey = "poracode-active-workspace";
await test("workspace window state is independent of device preferences and read once per window", () => {
  const stored = new Map();
  const storage = {
    getItem: (name) => stored.get(name) ?? null,
    setItem: (name, v) => stored.set(name, v),
  };
  const first = { saved: "", booted: [] },
    second = { saved: "", booted: [] };
  const port = (data) => ({
    restoreWorkspace(value) {
      data.booted.push(value);
      return true;
    },
    workspaceSnapshot() {
      const next = data.saved;
      data.saved = "";
      return next;
    },
  });
  const one = workspaceWindow(port(first), { localStorage: storage });
  const two = workspaceWindow(port(second), { localStorage: storage });
  const write = (id) =>
    JSON.stringify({
      state: { activeWorkspaceId: id, compactWorkspaceFilter: null, lastProjectIdByWorkspace: {} },
      version: 1,
    });
  first.saved = write("a");
  one.frame();
  two.frame();
  assert.deepEqual(first.booted, [""]);
  assert.deepEqual(second.booted, [""]);
  assert.equal(stored.get(windowKey), write("a"));
  second.saved = write("b");
  two.frame();
  one.frame();
  assert.equal(stored.get(windowKey), write("b"));
  assert.deepEqual(first.booted, [""]);
  assert.equal(stored.has(key), false);
  const legacy = { saved: "", booted: [] };
  workspaceWindow(port(legacy), { localStorage: storage });
  assert.deepEqual(legacy.booted, [write("b")]);
  const blocked = workspaceWindow(port(first), {
    get localStorage() {
      throw new Error("disabled");
    },
  });
  blocked.frame();
  assert.deepEqual(first.booted, [""]);
});

await test("workspace names use a single device write and live host projects file, move and survive deletion", async () => {
  await session(async (client) => {
    const { page, stored, press, target, pair } = client;
    const calls = [];
    await page.addInitScript(() => {
      window.workspaceChanges = [];
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        if (name === "poracode-shared-settings") {
          const current = JSON.parse(value);
          if (current.workspaces) window.workspaceChanges.push(current.workspaces);
        }
        return save.call(this, name, value);
      };
    });
    page.on("request", (r) => {
      const route = new URL(r.url()).pathname;
      if (r.method() === "POST" && (route === "/api/projects/command" || route === "/api/settings"))
        calls.push({ route, body: r.postDataJSON() });
    });
    await visit(client, 1280, "Workspaces", "");
    await target("Add workspace").waitFor();
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k) ?? "{}").workspaces?.length === 2,
      key,
    );
    const initial = (await stored()).workspaces;
    assert.deepEqual(
      initial.map(({ name, icon }) => [name, icon]),
      [
        ["Work", "briefcase"],
        ["Side Hustle", "rocket"],
      ],
    );
    assert.equal(await page.evaluate(() => window.workspaceChanges.length), 1);
    assert.notEqual(initial[0].id, initial[1].id);
    await press("Add workspace");
    const field = target("Work", "textbox");
    await field.waitFor();
    await field.fill("   ");
    assert.equal(await target("Create").isDisabled(), true);
    await field.fill("   Review 🌎  ");
    await field.press("Enter");
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k)).workspaces.length === 3,
      key,
    );
    const next = (await stored()).workspaces;
    assert.equal(next[2].name, "Review 🌎");
    assert.deepEqual(next.slice(0, 2), initial);
    await page.waitForFunction(
      ([k, id]) => JSON.parse(localStorage.getItem(k) ?? "{}").state?.activeWorkspaceId === id,
      [windowKey, next[2].id],
    );
    const assign = async (name, id) => {
      await press("Workspace");
      const result = page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === "/api/projects/command" && r.request().method() === "POST",
      );
      await press(name);
      const response = await result;
      assert.equal(response.status(), 200);
      const body = response.request().postDataJSON();
      assert.deepEqual(body, {
        kind: "set-workspace",
        projectId: "smoke-project",
        workspaceId: id,
      });
      const commandId = await response.request().headerValue("x-poracode-command-id");
      assert.match(commandId, /^workspace-\S+$/u);
      const receipt = await response.json();
      assert.equal(receipt.ok, true);
      assert.equal(receipt.project.id, "smoke-project");
      assert.equal(receipt.project.workspaceId, id);
      assert.equal(receipt.projects, undefined);
    };
    await assign("Review 🌎", next[2].id);
    const remove = page.getByRole("button", { name: "Delete workspace", exact: true });
    assert.equal(await remove.count(), 3);
    const clickLast = async () => {
      const r = await remove.last().boundingBox();
      assert.ok(r && r.width && r.height);
      await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
    };
    await clickLast();
    await press("Cancel");
    await remove.first().waitFor();
    assert.equal((await stored()).workspaces.length, 3);
    await clickLast();
    const response = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/projects/command",
    );
    await press("Delete");
    const receipt = await response;
    assert.equal(receipt.status(), 200);
    assert.deepEqual(receipt.request().postDataJSON(), {
      kind: "set-workspace",
      projectId: "smoke-project",
      workspaceId: initial[0].id,
    });
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k)).workspaces.length === 2,
      key,
    );
    assert.deepEqual((await stored()).workspaces, initial);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(({ route }) => route === "/api/projects/command"));
    await page.goto("about:blank");
    const hydrated = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/snapshot" && r.request().method() === "GET",
    );
    await page.goto(pair());
    const snapshot = await (await hydrated).json();
    assert.equal(
      snapshot.projects.find((p) => p.id === "smoke-project")?.workspaceId,
      initial[0].id,
    );
    assert.equal(
      snapshot.threads.find((t) => t.id === "smoke-fork-source")?.projectId,
      "smoke-project",
    );
    await target("Switch workspace").waitFor();
    assert.deepEqual((await stored()).workspaces, initial);
    const saved = () => page.evaluate((k) => JSON.parse(localStorage.getItem(k)), windowKey);
    const first = await saved();
    assert.equal(first.version, 1);
    assert.equal(first.state.activeWorkspaceId, initial[0].id);
    assert.equal(first.state.compactWorkspaceFilter, null);
    // The global overview keeps non-Home recents across workspace switches.
    // The sidebar independently filters projects by the active workspace.
    const prompts = page.getByRole("button", { name: "Fork smoke source", exact: true });
    const rendered = async (sidebar) => {
      await page.waitForFunction((show) => {
        const nodes = [...document.querySelectorAll('button[aria-label="Fork smoke source"]')];
        return (
          nodes.length === (show ? 2 : 1) &&
          nodes.some((el) => el.getBoundingClientRect().left > 350) &&
          nodes.some((el) => el.getBoundingClientRect().left < 350) === show
        );
      }, sidebar);
      assert.equal(await prompts.count(), sidebar ? 2 : 1);
    };
    await rendered(true);
    await press("Switch workspace");
    await page.waitForFunction(
      ([k, v]) => JSON.parse(localStorage.getItem(k)).state.activeWorkspaceId === v,
      [windowKey, initial[1].id],
    );
    assert.equal((await saved()).state.compactWorkspaceFilter, null);
    await rendered(false);
    await press("Switch workspace");
    await rendered(true);
    assert.equal(calls.length, 2);
  });
});
