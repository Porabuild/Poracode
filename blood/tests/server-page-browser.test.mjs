import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { session } from "./settings-session.mjs";

const command = "/api/settings/mcp-servers/command";
const list = "/api/settings/mcp-servers";
const invalid = "The MCP server configuration is invalid or uses a reserved name.";

async function servers({ page, press, target }, compact) {
  if (compact) await press("More");
  await press("Settings");
  if (compact) await press("Desktop Settings Agents, skills, MCP, plugins, usage, and more");
  const ready = page.waitForResponse((r) => new URL(r.url()).pathname === list);
  await press(compact ? "MCP Servers Configured MCP servers" : "MCP Servers");
  assert.equal((await ready).status(), 200);
  await target("Import MCP servers").waitFor();
}

async function message(page, exact) {
  // ui.web projects read-only labels into a single accessible text node.
  await page.waitForFunction(
    (text) =>
      [...document.querySelectorAll(".semantic-text")].some((node) =>
        node.textContent.split("\n").includes(text),
      ),
    exact,
  );
}

async function choose({ page, press }, content) {
  const next = page.waitForEvent("filechooser");
  await press("Import MCP servers");
  const picker = await next;
  await picker.setFiles({
    name: "servers.json",
    mimeType: "application/json",
    buffer: Buffer.isBuffer(content) ? content : Buffer.from(JSON.stringify(content)),
  });
}

async function download({ page, press }) {
  const receipt = page.waitForEvent("download");
  await press("Export MCP servers without secrets");
  const file = await receipt;
  assert.equal(file.suggestedFilename(), "poracode-mcp-servers.json");
  const json = await readFile(await file.path(), "utf8");
  assert.ok(json.endsWith("\n"));
  return JSON.parse(json).mcpServers;
}

async function openDraft(page, link, events) {
  const ready = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/projects/smoke-project/settings" && r.ok(),
  );
  await page.goto(link);
  await ready;
  // The initial draft must load both scopes. Subsequent requests below
  // belong to Settings and must respect its separately selected scope.
  assert.deepEqual(events, [
    [list, "GET"],
    ["/api/projects/smoke-project/settings", "GET"],
  ]);
  events.length = 0;
}

function record(page) {
  const events = [];
  page.on("request", (r) => {
    const route = new URL(r.url()).pathname;
    if (route.startsWith(list) || route === "/api/projects/smoke-project/settings")
      events.push([route, r.method()]);
  });
  return events;
}

const definition = { command: "fixture-only", args: ["--id=public"], type: "stdio", enabled: true };
async function addDisabled(client, name) {
  const { page, target } = client;
  const receipt = page.waitForResponse((r) => new URL(r.url()).pathname === command);
  await choose(client, { mcpServers: { [name]: definition } });
  const response = await receipt;
  assert.equal(response.status(), 200);
  const data = response.request().postDataJSON();
  assert.equal(data.kind, "upsert");
  assert.equal(data.server.enabled, false);
  assert.equal(data.server.name, name);
  assert.ok(data.server.id.length > 0);
  await target("Edit " + name).waitFor();
  return data.scope;
}

await test("paired MCP imports validate files before reading, deduplicate against the host and download only the global list", async () => {
  await session(async (client) => {
    const { page, link, target, press } = client;
    const events = record(page);
    await openDraft(page, link, events);
    await servers(client, false);
    assert.deepEqual(events, [[list, "GET"]]);
    await choose(client, Buffer.alloc(1024 * 1024 + 1, 32));
    await message(page, invalid);
    await choose(client, {
      mcpServers: { Example: { ...definition, env: { TOKEN: "«redacted»" } } },
    });
    await message(page, "Replace redacted values in the file before importing.");
    assert.deepEqual(events, [[list, "GET"]]);
    assert.deepEqual(await addDisabled(client, "Notebook"), { kind: "global" });
    assert.deepEqual(events, [
      [list, "GET"],
      [list, "GET"],
      [command, "POST"],
    ]);
    await target("Enable Notebook", "switch").waitFor();
    const copy = await download(client);
    assert.deepEqual(copy, { Notebook: { ...definition, enabled: false, timeoutMs: 30000 } });
    const refresh = page.waitForResponse((r) => new URL(r.url()).pathname === list);
    await choose(client, { mcpServers: { NOTEBOOK: definition } });
    assert.equal((await refresh).status(), 200);
    await page.waitForFunction(
      () => document.querySelector('[aria-label="Import MCP servers"]')?.disabled === false,
    );
    assert.deepEqual(await download(client), copy);
    assert.equal(events.filter(([p]) => p === command).length, 1);
    await press("Return to app");
  });
});

await test("the compact MCP project picker opens its scoped editor and re-reads the owner after a write", async () => {
  await session(async (client) => {
    const { page, link, pair, target, press } = client;
    const events = record(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await openDraft(page, link, events);
    await servers(client, true);
    await press("Open a project's MCP settings");
    await press("project");
    await target("Back").waitFor();
    await target("Import MCP servers").waitFor();
    const project = "/api/projects/smoke-project/settings";
    assert.equal(events.filter(([p]) => p === project).length, 1);
    assert.deepEqual(await addDisabled(client, "Archive"), {
      kind: "project",
      projectId: "smoke-project",
    });
    assert.deepEqual(events.slice(-3), [
      [project, "GET"],
      [command, "POST"],
      [project, "GET"],
    ]);
    assert.deepEqual(await download(client), {
      Archive: { ...definition, enabled: false, timeoutMs: 30000 },
    });
    await press("Back");
    await target("MCP Servers").waitFor();
    const previousReads = events.filter(([path]) => path === project).length;
    await press("MCP Servers");
    await target("Import MCP servers").waitFor();
    assert.equal(events.filter(([path]) => path === project).length, previousReads + 1);
    await target("Enable Archive", "switch").waitFor();
    await press("Back");
    await target("MCP Servers").waitFor();
    await page.setViewportSize({ width: 1280, height: 800 });
    await target("Enable Archive", "switch").waitFor();
    assert.equal(events.filter(([path]) => path === project).length, previousReads + 2);
    await page.setViewportSize({ width: 390, height: 844 });
    await target("Enable Archive", "switch").waitFor();
    await page.goto(new URL("/index.html", link).href);
    await page.goto(pair());
    await servers(client, true);
    assert.equal(await target("Edit Archive").count(), 0);
    await press("Open a project's MCP settings");
    await press("project");
    await target("Enable Archive", "switch").waitFor();
  });
});

await test("paired OAuth requires an explicit gesture, validates the destination and completes only on the chosen host", async () => {
  await session(async (client) => {
    const { page, link, press, target } = client;
    const calls = [];
    const id = "docs-remote";
    const callback = "http://127.0.0.1:49150/callback?code=test&state=test";
    const expected = "https://login.example.test/auth?prompt=select";
    let authenticated = false;
    await page.addInitScript(() => {
      window.requestedWindows = [];
      window.open = (url, where, features) => {
        window.requestedWindows.push([url, where, features]);
        return null;
      };
    });
    const events = record(page);
    await openDraft(page, link, events);
    await page.route("**" + list, (route) =>
      route.fulfill({
        json: {
          servers: [
            {
              id,
              name: "Docs",
              description: "",
              enabled: true,
              timeoutMs: 30000,
              transport: { type: "http", url: "https://mcp.example.test/", headers: {} },
            },
          ],
        },
      }),
    );
    await page.route("**" + list + "/operation", async (route) => {
      const request = route.request();
      assert.equal(new URL(request.url()).origin, new URL(link).origin);
      assert.equal(request.method(), "POST");
      const data = request.postDataJSON();
      const { kind } = data;
      assert.deepEqual(data.scope, { kind: "global" });
      calls.push(data);
      switch (kind) {
        case "probe":
          return route.fulfill({
            json: {
              kind,
              result: {
                status: "auth-required",
                environment: { runtime: "host", projectScoped: false },
                latencyMs: 1,
                toolCount: 0,
                error: { code: "auth-required", message: "Sign in first" },
              },
            },
          });
        case "oauth-status":
          return route.fulfill({
            json: { kind, authenticatedServerIds: authenticated ? [id] : [] },
          });
        case "oauth-begin":
          return route.fulfill({
            json: {
              kind,
              result: { status: "redirect", flowId: "flow", authorizationUrl: expected },
            },
          });
        case "oauth-complete":
          authenticated = true;
          return route.fulfill({ json: { kind, result: { status: "authorized" } } });
        default:
          throw new Error("Unexpected operation");
      }
    });
    await servers(client, false);
    assert.ok(await target("Export MCP servers without secrets").isEnabled());
    await press("Check Docs again");
    await press("Authenticate");
    const open = target("Open in browser");
    await open.waitFor();
    assert.equal(await page.getByRole("dialog").count(), 1);
    assert.deepEqual(await page.evaluate(() => window.requestedWindows), []);
    assert.equal(await target("Continue").isDisabled(), true);
    await press("Open in browser");
    const field = target("Callback URL", "textbox");
    assert.deepEqual(
      await field.evaluate((node) => [
        node.type,
        node.maxLength,
        node.autocomplete,
        node.spellcheck,
      ]),
      ["url", 8192, "off", false],
    );
    await field.fill("   " + callback + " ");
    assert.deepEqual(await page.evaluate(() => window.requestedWindows), [
      [expected, "_blank", "noopener,noreferrer"],
    ]);
    await press("Continue");
    await target("Sign out of Docs").waitFor();
    assert.deepEqual(
      calls.filter(({ kind }) => kind === "oauth-complete"),
      [
        {
          kind: "oauth-complete",
          scope: { kind: "global" },
          serverId: id,
          flowId: "flow",
          callbackUrl: callback,
        },
      ],
    );
    assert.ok(
      calls
        .slice(calls.findIndex(({ kind }) => kind === "oauth-complete") + 1)
        .some(({ kind }) => kind === "oauth-status"),
    );
    assert.deepEqual(await page.evaluate(() => window.requestedWindows), [
      [expected, "_blank", "noopener,noreferrer"],
    ]);
    assert.equal(await page.getByRole("dialog").count(), 0);
    assert.equal(
      await page.evaluate(
        (sent) => Object.values(localStorage).some((value) => value.includes(sent)),
        callback,
      ),
      false,
    );
  });
});

await test("live project MCP settings retain other-client edits and redactions and reload on a genuine CAS conflict", async () => {
  await session(async (client) => {
    const { page, link, target, press } = client;
    const project = "/api/projects/smoke-project/settings";
    const scope = { kind: "project", projectId: "smoke-project" };
    const snap = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/snapshot" && r.ok(),
    );
    const events = record(page);
    await openDraft(page, link, events);
    const req = (await snap).request();
    const origin = new URL(req.url()).origin;
    assert.ok(origin.startsWith("http://127.0.0.1:"));
    const authorization = await req.headerValue("authorization");
    const version = await req.headerValue("x-poracode-protocol-version");
    assert.ok(authorization && version);
    const api = async (input) => {
      const result = await fetch(origin + (input ? command : project), {
        redirect: "error",
        credentials: "omit",
        headers: {
          authorization,
          "x-poracode-protocol-version": version,
          ...(input ? { "content-type": "application/json" } : {}),
        },
        ...(input ? { method: "POST", body: JSON.stringify(input) } : {}),
      });
      assert.equal(result.status, 200);
      return result.json();
    };
    const persist = (expected, desired) =>
      api({ kind: "compare-and-set-project", scope, serverId: "reference", expected, desired });
    const current = async () =>
      (await api()).mcpServers.find((server) => server.id === "reference");
    await persist(null, {
      id: "reference",
      name: "Reference",
      description: "initial",
      enabled: false,
      timeoutMs: 30000,
      transport: {
        type: "stdio",
        command: "fixture-only",
        args: [],
        env: { API_KEY: "test-value" },
      },
    });
    await servers(client, false);
    await press("Open a project's MCP settings");
    await press("project");
    await target("Enable Reference", "switch").waitFor();
    const first = await current();
    assert.equal(first.transport.env.API_KEY, "«redacted»");
    await persist(first, { ...first, description: "changed elsewhere", disabledTools: ["view"] });
    const change = async (name) => {
      const receipt = page.waitForResponse((r) => new URL(r.url()).pathname === command);
      await press(name, "switch");
      return receipt;
    };
    const saved = await change("Enable Reference");
    assert.equal(saved.status(), 200);
    const body = saved.request().postDataJSON();
    assert.equal(body.kind, "compare-and-set-project");
    assert.deepEqual(body.scope, scope);
    assert.equal(body.expected.description, "changed elsewhere");
    assert.equal(body.expected.transport.env.API_KEY, "«redacted»");
    assert.deepEqual(body.expected.disabledTools, ["view"]);
    assert.deepEqual(body.desired, { ...body.expected, enabled: true });
    await target("Disable Reference", "switch").waitFor();
    await page.route(
      "**" + command,
      async (route) => {
        const before = await current();
        await persist(before, { ...before, name: "Updated", timeoutMs: 48000 });
        await route.continue();
      },
      { times: 1 },
    );
    const conflict = await change("Disable Reference");
    assert.equal(conflict.status(), 409);
    await target("Disable Updated", "switch").waitFor();
    assert.equal(await target("Enable Reference", "switch").count(), 0);
    const result = await current();
    assert.equal(result.name, "Updated");
    assert.equal(result.timeoutMs, 48000);
    assert.equal(result.enabled, true);
    assert.deepEqual(result.disabledTools, ["view"]);
    assert.equal(result.transport.env.API_KEY, "«redacted»");
    assert.deepEqual(events.slice(-3), [
      [project, "GET"],
      [command, "POST"],
      [project, "GET"],
    ]);
    assert.equal(events.filter(([route]) => route === command).length, 2);
  });
});

const pairedServer = {
  id: "shared-id",
  name: "Lookup",
  description: "Search files",
  enabled: true,
  timeoutMs: 30000,
  transport: { type: "stdio", command: "fixture-only", args: [], env: { API_KEY: "«redacted»" } },
};

await test("paired Auth and redactions follow a single remote row edit and an optimistic switch reverts on refusal", async () => {
  await session(async (client) => {
    const { page, link, target, press } = client;
    const history = record(page);
    const shell = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/snapshot" && r.ok(),
    );
    await openDraft(page, link, history);
    const expected = await (await shell).request().headerValue("authorization");
    assert.ok(expected?.startsWith("Bearer "));
    let current = pairedServer;
    const fail = Promise.withResolvers();

    let denied = false;
    await page.route("**" + list + "/**", async (route) => {
      const request = route.request();
      assert.equal(new URL(request.url()).origin, new URL(link).origin);
      assert.equal(new URL(request.url()).pathname, command);
      assert.ok((await request.headerValue("authorization")) === expected);
      const next = { ...current, enabled: !current.enabled };
      assert.deepEqual(request.postDataJSON(), {
        kind: "upsert",
        scope: { kind: "global" },
        server: next,
      });
      if (denied) {
        await fail.promise;
        return route.fulfill({ status: 500, body: "denied" });
      }
      current = next;
      await route.fulfill({ json: { servers: [next] } });
    });
    await page.route("**" + list, async (route) => {
      assert.equal(new URL(route.request().url()).origin, new URL(link).origin);
      assert.ok((await route.request().headerValue("authorization")) === expected);
      await route.fulfill({ json: { servers: [current] } });
    });
    await servers(client, false);
    assert.deepEqual(history, [[list, "GET"]]);
    await press("Disable Lookup", "switch");
    const enabled = target("Enable Lookup", "switch");
    await enabled.waitFor();
    await page.waitForFunction(
      () => document.querySelector('[aria-label="Enable Lookup"]')?.disabled === false,
    );
    assert.deepEqual(history, [
      [list, "GET"],
      [list, "GET"],
      [command, "POST"],
    ]);
    denied = true;
    const refused = page.waitForRequest((r) => new URL(r.url()).pathname === command);
    const replied = page.waitForResponse((r) => new URL(r.url()).pathname === command);
    try {
      await press("Enable Lookup", "switch");
      await refused;
      await target("Disable Lookup", "switch").waitFor();
      assert.equal(current.enabled, false);
    } finally {
      fail.resolve();
    }
    assert.equal((await replied).status(), 500);
    await enabled.waitFor();
    assert.equal(current.enabled, false);
    assert.deepEqual(history.slice(-2), [
      [list, "GET"],
      [command, "POST"],
    ]);
  });
});

await test("a paired host without MCP settings shows a retryable alert and no local editor", async () => {
  await session(async (client) => {
    const { page, link, press, target } = client;
    const events = record(page);
    await openDraft(page, link, events);
    await page.route(
      "**" + list,
      (route) =>
        route.fulfill({
          status: 404,
          json: { error: { code: "not_found", message: "Route not found." } },
        }),
      { times: 1 },
    );
    await press("Settings");
    await press("MCP Servers");
    await target("Retry").waitFor();
    assert.equal(await target("Add MCP server").count(), 0);
    const alert = page.getByRole("alert").filter({ hasText: "Route not found." });
    await alert.waitFor({ state: "attached" });
    assert.equal(await alert.textContent(), "Route not found.");
    const fresh = page.waitForResponse((r) => new URL(r.url()).pathname === list);
    await press("Retry");
    assert.equal((await fresh).status(), 200);
    await target("Add MCP server").waitFor();
    assert.equal(await alert.count(), 0);
    assert.deepEqual(events, [
      [list, "GET"],
      [list, "GET"],
    ]);
  });
});
