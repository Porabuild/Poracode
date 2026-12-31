import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { projectInventory } from "./agent-catalog.mjs";
import { standalone } from "./host.mjs";

const selectors = [
  {
    id: "lead",
    labelKey: "modelSelection.lead",
    options: [
      { id: "a", label: "One" },
      { id: "b", label: "Two" },
    ],
  },
  { id: "sidekick", labelKey: "modelSelection.sidekick", options: [{ id: "x", label: "Partner" }] },
];

function profile(seed, kind, mode, root, alternate) {
  const agent = structuredClone(seed);
  delete agent.runtimeVariants;
  delete agent.capabilities.presentationCapabilities;
  agent.label = mode === "terminal" ? "Current profile" : "Other profile";
  agent.kind = kind;
  const label = mode === "terminal" ? "Original" : "Other family";
  Object.assign(agent.capabilities, {
    presentationMode: mode,
    presentationModes: [mode],
    models: [
      ...(mode === "gui" ? [{ id: "plain", label: "Plain model" }] : []),
      { id: root, label },
      { id: alternate, label: "Alternative" },
    ],
    efforts: [],
    fastModels: [],
    modes: ["agent"],
    modelFamilies: [
      {
        model: root,
        label,
        selectors,
        bindings: { effort: "model", fast: "model" },
        members: [
          { model: root, selections: { lead: "a", sidekick: "x" }, effort: "low", fast: false },
          {
            model: alternate,
            selections: { lead: "b", sidekick: "x" },
            effort: "high",
            fast: false,
          },
        ],
      },
    ],
  });
  return agent;
}

for (const [title, source, effort, selected, alternate] of [
  ["a plain row wins over matching source coordinates", "base", "", "plain", "other"],
  ["a family defaults independently of a legacy override", "base", "high", "target", "other"],
  [
    "a matching UID in both profiles still selects the new family default",
    "shared",
    "",
    "target",
    "shared",
  ],
]) {
  await test(title, async () => {
    await standalone(
      async (host) => {
        const browser = await chromium.launch();
        try {
          const page = await browser.newPage({
            viewport: { width: 1440, height: 900 },
            serviceWorkers: "block",
          });
          page.setDefaultTimeout(7500);
          const errors = [];
          page.on("pageerror", (e) => errors.push(e.name));
          await projectInventory(page, (rows) => {
            const seed = rows.find((row) => row.installed);
            if (!seed) return [];
            return [
              profile(seed, "first", "terminal", "base", "shared"),
              profile(seed, "second", "gui", "target", alternate),
            ];
          });
          const before = { model: source, effort, fast: false, mode: "agent" };
          await page.addInitScript((data) => {
            if (location.protocol === "http:") {
              localStorage.setItem(
                "poracode-shared-settings",
                JSON.stringify({
                  providerConfigs: { first: data },
                  lastPresentationModeByAgent: { first: "terminal" },
                }),
              );
            }
          }, before);
          await page.goto(host.pair());
          const button = (name) => page.getByRole("button", { name, exact: true }).first();
          const choose = async (item) => {
            await item.focus();
            await page.keyboard.press("Enter");
          };
          await choose(button("New thread"));
          await page.getByRole("tab", { name: "CLI", selected: true }).waitFor();
          await choose(button("Select model"));
          const name = selected === "plain" ? "Plain model" : "Other family";
          const item = page.getByRole("option", { name, exact: true });
          assert.equal(await item.getAttribute("aria-selected"), "false");
          const response = page.waitForResponse(
            (r) =>
              new URL(r.url()).pathname === "/api/projects/command" &&
              r.request().postDataJSON().kind === "set-draft-config",
          );
          await choose(item);
          await page.getByRole("tab", { name: "Chat", selected: true }).waitFor();
          const ack = await response;
          assert.equal(ack.status(), 200);
          const project = (await ack.json()).project.lastDraftConfig;
          assert.equal(project.agentKind, "second");
          const local = await page.evaluate(
            () => JSON.parse(localStorage.getItem("poracode-shared-settings")).providerConfigs,
          );
          assert.deepEqual(local.first, before);
          for (const target of [project, local.second]) {
            assert.equal(target.model, selected);
            if (selected !== "plain") {
              assert.equal(target.effort, "");
              assert.equal(target.fast, false);
            }
          }
          assert.equal(await button("Dismiss notification").count(), 0);
          await choose(button("Select model"));
          assert.equal(await item.getAttribute("aria-selected"), "true");
          assert.deepEqual(errors, []);
        } finally {
          await browser.close();
        }
      },
      { seedAgent: true, seedTools: true },
    );
  });
}
