import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

const settings = "/api/settings/mcp-servers";
const command = settings + "/command";
const remote = { kind: "global" };

function fixture(id, name, enabled) {
  return {
    id,
    name,
    enabled,
    timeoutMs: 30000,
    description: "original",
    transport: { type: "stdio", command: "fixture-only", args: [], env: { API_KEY: "test-value" } },
  };
}

async function menu(width, run) {
  await standalone(
    async ({ link, url }) => {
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
        page.on("request", (req) => {
          if (new URL(req.url()).pathname === command) submissions.push(req.postDataJSON());
        });
        await page.route(/^https:/u, (route) => route.abort());
        const response = (path) => page.waitForResponse((r) => new URL(r.url()).pathname === path);
        const [shell] = await Promise.all([response("/api/snapshot"), page.goto(link)]);
        const { projects } = await shell.json();
        const projectId = projects.find((row) => row.id !== "__lightcode_home__")?.id;
        assert.ok(projectId);
        const scope = { kind: "project", projectId };
        const project = "/api/projects/" + encodeURIComponent(projectId) + "/settings";
        const token = await shell.request().headerValue("authorization");
        const version = await shell.request().headerValue("x-poracode-protocol-version");
        assert.ok(token && version && url.startsWith("http://127.0.0.1:"));
        const api = async (path, input) => {
          assert.ok([settings, command, project].includes(path));
          const result = await fetch(url + path, {
            method: input ? "POST" : "GET",
            redirect: "error",
            credentials: "omit",
            headers: {
              "x-poracode-protocol-version": version,
              authorization: token,
              ...(input ? { "content-type": "application/json" } : {}),
            },
            ...(input ? { body: JSON.stringify(input) } : {}),
          });
          assert.equal(result.status, 200, "fixture rejected " + path);
          return result.json();
        };
        const entry = (name, role = "button") =>
          page.getByRole(role, { name, exact: true }).first();
        const press = async (name, role) => {
          const target = entry(name, role);
          await target.waitFor();
          const rect = await target.boundingBox();
          assert.ok(rect && rect.width > 0 && rect.height > 0);
          const point = [rect.x + rect.width / 2, rect.y + rect.height / 2];
          if (touch) await page.touchscreen.tap(...point);
          else await page.mouse.click(...point);
        };
        const add = async () => {
          await press("New thread");
          await press("Add attachment or capability");
          await press("MCP Servers");
          await entry("Manage MCP servers").waitFor();
        };
        const checkbox = async (name, want) => {
          const control = entry(name, touch ? "button" : "switch");
          const attribute = touch ? "aria-pressed" : "aria-checked";
          await control.and(page.locator("[" + attribute + '="' + want + '"]')).waitFor();
          assert.ok(await control.isEnabled());
          const rect = await control.boundingBox();
          assert.ok(rect && rect.width > 200 && rect.height === (touch ? 44 : 28));
        };
        await run({
          page,
          api,
          scope,
          project,
          add,
          submissions,
          entry,
          press,
          checkbox,
          response,
        });
        assert.deepEqual(failures, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
}

await test("the phone draft reads current project bindings, keeps redactions and confirms the project separately", async () => {
  await menu(
    390,
    async ({ page, api, scope, project, add, submissions, checkbox, press, response }) => {
      const globalRow = fixture("one", "Docs", true);
      const local = fixture("two", "docs", false);
      await api(command, { kind: "upsert", scope: remote, server: globalRow });
      await api(command, {
        kind: "compare-and-set-project",
        scope,
        serverId: local.id,
        expected: null,
        desired: local,
      });
      await add();
      await checkbox(local.name, false);
      assert.equal(await page.getByRole("button", { name: "Docs", exact: true }).count(), 0);
      const current = (await api(project)).mcpServers[0];
      assert.equal(current.transport.env.API_KEY, "«redacted»");
      const revised = { ...current, description: "second client" };
      await api(command, {
        kind: "compare-and-set-project",
        scope,
        serverId: local.id,
        expected: current,
        desired: revised,
      });
      const [saved] = await Promise.all([response(command), press(local.name, "button")]);
      assert.equal(saved.status(), 200);
      await checkbox(local.name, true);
      assert.equal(submissions.length, 1);
      const [input] = submissions;
      assert.equal(input.kind, "compare-and-set-project");
      assert.deepEqual(input.scope, scope);
      assert.equal(input.expected.description, "second client");
      assert.equal(input.expected.enabled, false);
      assert.equal(input.expected.transport.env.API_KEY, "«redacted»");
      assert.deepEqual(input.desired, { ...input.expected, enabled: true });
      const effective = (await api(project)).mcpServers[0];
      assert.equal(effective.enabled, true);
      assert.equal(effective.description, "second client");
      assert.equal(
        (await api(settings)).servers.find((row) => row.id === globalRow.id).enabled,
        true,
      );
    },
  );
});

await test("the desktop PWA switches a global server, handles a stale project row safely and reloads the authoritative list", async () => {
  await menu(1280, async ({ api, scope, project, add, submissions, checkbox, press, entry }) => {
    const globalRow = fixture("one", "Docs", true);
    const local = fixture("local", "Issues", true);
    await api(command, { kind: "upsert", scope: remote, server: globalRow });
    await api(command, {
      kind: "compare-and-set-project",
      scope,
      serverId: local.id,
      expected: null,
      desired: local,
    });
    await add();
    await checkbox(globalRow.name, true);
    await press(globalRow.name, "switch");
    await checkbox(globalRow.name, false);
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].kind, "upsert");
    assert.deepEqual(submissions[0].scope, remote);
    assert.equal(submissions[0].server.transport.env.API_KEY, "«redacted»");
    assert.equal((await api(settings)).servers[0].enabled, false);
    const current = (await api(project)).mcpServers[0];
    await api(command, {
      kind: "compare-and-set-project",
      scope,
      serverId: current.id,
      expected: current,
      desired: null,
    });
    await press(local.name, "switch");
    await entry("Retry").waitFor();
    assert.equal(submissions.length, 1);
    await press("Retry");
    await checkbox(globalRow.name, false);
    assert.equal(await entry(local.name, "switch").count(), 0);
    assert.equal(submissions.length, 1);
  });
});
