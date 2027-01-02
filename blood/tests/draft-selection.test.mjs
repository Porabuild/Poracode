import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { projectInventory } from "./agent-catalog.mjs";
import { standalone } from "./host.mjs";
import { saveComposerEntries } from "../packages/app_web/browser/composer-settings.js";

const key = "poracode-shared-settings";
const nextDraft = (page) =>
  page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/projects/command" &&
      r.request().postDataJSON().kind === "set-draft-config",
  );
const button = (page, name) => page.getByRole("button", { name, exact: true }).first();
const settings = (page) => page.evaluate((name) => JSON.parse(localStorage.getItem(name)), key);

async function choose(page, control) {
  await control.focus();
  await page.keyboard.press("Enter");
}

async function start(page, host) {
  const request = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/agent-statuses");
  await page.goto(host.pair());
  const { windows } = await (await request).json();
  await choose(page, button(page, "New thread"));
  await button(page, "Launch thread").waitFor();
  return windows.find((entry) => entry.installed);
}

async function privateProject(run) {
  await standalone(
    async (host) => {
      const browser = await chromium.launch();
      const errors = [];
      const open = async (width) => {
        const page = await browser.newPage({
          viewport: { width, height: 844 },
          serviceWorkers: "block",
        });
        page.setDefaultTimeout(7500);
        page.on("pageerror", (e) => errors.push(e.name));
        return page;
      };
      try {
        await run(host, open);
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
}

await test("a fresh phone restores the acknowledged desktop model from the same real project owner", async () => {
  await privateProject(async (host, open) => {
    const desktop = await open(1440);
    const agent = await start(desktop, host);
    const selected = agent.capabilities.models[1];
    await choose(desktop, button(desktop, "Select model"));
    const item = desktop.getByRole("option", { name: selected.label, exact: true });
    assert.equal(await item.getAttribute("aria-selected"), "false");
    const ack = nextDraft(desktop);
    await choose(desktop, item);
    const result = await ack;
    assert.equal(result.status(), 200);
    const { project, ok } = await result.json();
    assert.equal(ok, true);
    assert.ok(project.id);
    assert.equal(project.lastDraftConfig.agentKind, agent.kind);
    assert.equal(project.lastDraftConfig.model, selected.id);
    assert.equal(result.request().postDataJSON().lastDraftConfig.model, selected.id);
    assert.equal((await settings(desktop)).providerConfigs[agent.kind].model, selected.id);

    const mobile = await open(390);
    const writes = [];
    mobile.on("request", (req) => {
      if (new URL(req.url()).pathname === "/api/projects/command") writes.push(req.postDataJSON());
    });
    await start(mobile, host);
    await choose(mobile, button(mobile, "Select model"));
    const option = mobile.getByRole("option", { name: selected.label, exact: true });
    assert.equal(await option.getAttribute("aria-selected"), "true");
    assert.equal((await settings(mobile))?.providerConfigs, undefined);
    assert.deepEqual(writes, []);
  });
});

// The host may refetch its catalog between the initial snapshot and a
// click. Project the same fictional surface declarations onto both paths.
async function familyInventory(page, allowFast, initialMode) {
  const selectors = [
    {
      id: "lead",
      labelKey: "modelSelection.lead",
      options: [
        { id: "a", label: "One" },
        { id: "b", label: "Two" },
      ],
    },
  ];
  const terminal = {
    models: ["one", "one-fast", "two"].map((id) => ({ id, label: id })),
    modelFamilies: [
      {
        model: "one",
        label: "Encoded",
        selectors,
        bindings: { effort: "model", fast: "model" },
        redundantValues: { effort: ["", "default"], fast: [false] },
        members: [
          { model: "one", selections: { lead: "a" }, effort: "low", fast: false },
          { model: "one-fast", selections: { lead: "a" }, effort: "low", fast: true },
          { model: "two", selections: { lead: "b" }, effort: "low", fast: false },
        ],
      },
    ],
  };
  const gui = {
    models: [
      { id: "a", label: "One" },
      { id: "b", label: "Two" },
    ],
    modelFamilies: [
      {
        model: "a",
        label: "Pair",
        selectors,
        bindings: { effort: "config", fast: "config" },
        members: [
          { model: "a", selections: { lead: "a" } },
          { model: "b", selections: { lead: "b" } },
        ],
      },
    ],
    efforts: ["low", "high"],
    fastModels: allowFast ? ["a", "b"] : [],
  };
  const project = (rows) => {
    const first = rows.find((row) => row.installed);
    if (!first) return [];
    delete first.runtimeVariants;
    const c = first.capabilities;
    Object.assign(c, terminal, {
      presentationMode: "terminal",
      presentationModes: ["terminal", "gui"],
      presentationCapabilities: { terminal, gui },
      modes: ["agent"],
    });
    return [first];
  };
  await projectInventory(page, project);
  return async (kind) => {
    const model =
      initialMode === "terminal"
        ? { model: "one-fast", effort: "", fast: false }
        : { model: "a", effort: "low", fast: true };
    const data = {
      lastPresentationModeByAgent: { [kind]: initialMode },
      providerConfigs: { [kind]: { ...model, mode: "agent" } },
      providerModelPreferences: { [kind]: { other: { fast: true } } },
      agentSettings: { [kind]: { privateToken: "local-only-private" } },
    };
    await page.evaluate(
      (snapshot) => localStorage.setItem(snapshot.key, JSON.stringify(snapshot.data)),
      {
        key,
        data,
      },
    );
    return data;
  };
}

for (const [width, mode, allow] of [
  [1280, "terminal", true],
  [1440, "terminal", false],
  [390, "gui", false],
]) {
  await test(`draft ${mode} at ${width} with target Fast ${allow} commits only an exact mapping`, async () => {
    await privateProject(async (host, open) => {
      const page = await open(width);
      const agent = await start(page, host);
      const seed = await familyInventory(page, allow, mode);
      const before = await seed(agent.kind);
      const writes = [];
      page.on("request", (r) => {
        if (new URL(r.url()).pathname === "/api/projects/command") writes.push(r.postDataJSON());
      });
      await page.goto("about:blank");
      await start(page, host);
      const settledBefore = await settings(page);
      const from = mode === "terminal" ? "CLI" : "Chat";
      const to = mode === "terminal" ? "Chat" : "CLI";
      const target =
        width < 768
          ? button(page, "Thread mode: " + from)
          : page.getByRole("tab", { name: to, exact: true });
      const field = page.getByRole("textbox", {
        name: width < 768 ? "Plan, ask, build…" : "Send a message...",
      });
      await field.fill("unsent");
      if (width >= 768) await page.getByRole("tab", { name: from, selected: true }).waitFor();
      const refused = mode === "terminal" && !allow;
      const result = refused ? null : nextDraft(page);
      await choose(page, target);
      if (refused) {
        await button(page, "Dismiss notification").waitFor();
        const lines = (await page.getByRole("main").textContent()).split("\n");
        assert.equal(
          lines.filter((line) => line === "Can't use this model selection on that surface").length,
          1,
        );
        assert.equal(
          await page.getByRole("tab", { name: from }).getAttribute("aria-selected"),
          "true",
        );
        assert.deepEqual(writes, []);
        assert.deepEqual(await settings(page), settledBefore);
        const seededKeys = Object.keys(settledBefore).filter((k) => !(k in before));
        assert.ok(
          seededKeys.every((k) => k === "workspaces"),
          `unexpected boot-seeded settings keys: ${seededKeys.join(", ")}`,
        );
        for (const [k, v] of Object.entries(before)) assert.deepEqual(settledBefore[k], v);
      } else {
        const reply = await result;
        assert.equal(reply.status(), 200);
        const row = (await reply.json()).project.lastDraftConfig;
        const expected =
          mode === "terminal"
            ? { model: "a", effort: "low", fast: true }
            : { model: "one-fast", effort: "", fast: false };
        const saved = await settings(page);
        for (const candidate of [
          row,
          writes[0].lastDraftConfig,
          saved.providerConfigs[agent.kind],
        ]) {
          for (const [name, value] of Object.entries(expected))
            assert.equal(candidate[name], value);
          if (mode === "gui") {
            assert.equal(candidate.selectionBinding.owner.presentationMode, "terminal");
            assert.equal(candidate.selectionBinding.owner.agentKind, agent.kind);
            assert.deepEqual(candidate.selectionBinding.inertValues, { effort: "", fast: false });
          }
        }
        assert.equal(writes.length, 1);
        assert.ok(!JSON.stringify(writes).includes("local-only-private"));
        assert.deepEqual(saved.agentSettings, before.agentSettings);
        assert.equal(saved.providerModelPreferences[agent.kind].other.fast, true);
        assert.equal(
          saved.providerModelPreferences[agent.kind][expected.model].fast,
          expected.fast,
        );
        if (width < 768) await button(page, "Thread mode: " + to).waitFor();
        else await page.getByRole("tab", { name: to, selected: true }).waitFor();
      }
      assert.equal(await field.inputValue(), "unsent");
    });
  });
}

await test("a stale or malformed browser draft edit cannot overwrite another window's settings", () => {
  const existing = { providerConfigs: { sample: { model: "newer" } }, privacy: { enabled: false } };
  const replies = [];
  for (const entry of ["sample", "constructor", "__proto__", "prototype", ""]) {
    saveComposerEntries(
      {
        entry,
        base: { providerConfigs: '{"model":"old"}' },
        patch: { providerConfigs: { model: "stale" } },
        revision: 7,
      },
      () => existing,
      { deviceReply: (revision, ok, raw) => replies.push([revision, ok, raw]) },
    );
  }
  assert.equal(replies.length, 5);
  for (const [revision, ok, raw] of replies) {
    assert.equal(revision, 7);
    assert.equal(ok, false);
    assert.ok(!raw.includes("privacy"));
  }
  assert.equal(existing.providerConfigs.sample.model, "newer");
});

for (const width of [1440, 390]) {
  await test(`a terminal-only model is reachable from Chat at ${width} and the explicit choice survives restart`, async () => {
    await privateProject(async (host, open) => {
      const page = await open(width);
      const project = (rows) => {
        const installed = rows.find((entry) => entry.installed);
        if (!installed) return [];
        const terminal = structuredClone(installed);
        terminal.kind = "secondary";
        terminal.label = "Secondary";
        delete terminal.runtimeVariants;
        delete terminal.capabilities.modelFamilies;
        delete terminal.capabilities.presentationCapabilities;
        terminal.capabilities.presentationModes = ["terminal"];
        terminal.capabilities.presentationMode = "terminal";
        terminal.capabilities.models = [{ id: "terminal-only", label: "Only on CLI" }];
        return [installed, terminal];
      };
      await projectInventory(page, project);
      await start(page, host);
      const mode = (text) =>
        width < 768
          ? button(page, "Thread mode: " + text)
          : page.getByRole("tab", { name: text, selected: true, exact: true });
      await mode("Chat").waitFor();
      await choose(page, button(page, "Select model"));
      const item = page.getByRole("option", { name: "Only on CLI", exact: true });
      assert.equal(await item.getAttribute("aria-selected"), "false");
      const next = nextDraft(page);
      await choose(page, item);
      await mode("CLI").waitFor();
      const saved = await next;
      assert.equal(saved.status(), 200);
      const row = (await saved.json()).project.lastDraftConfig;
      assert.equal(row.model, "terminal-only");
      assert.equal(row.agentKind, "secondary");
      assert.equal((await settings(page)).providerConfigs.secondary.model, row.model);
      await page.goto("about:blank");
      await start(page, host);
      await mode("CLI").waitFor();
      await choose(page, button(page, "Select model"));
      assert.equal(await item.getAttribute("aria-selected"), "true");
    });
  });
}
