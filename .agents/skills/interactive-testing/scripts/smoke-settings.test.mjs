import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { JSDOM } from "jsdom";
import { findActiveDialogCloseButton, runSettingsScenario } from "./smoke-settings.mjs";

await test("scopes the skills import close button to the active import dialog", () => {
  const dom = new JSDOM(
    `<main>
      <div role="dialog" inert aria-labelledby="telemetry-title">
        <h2 id="telemetry-title">Help improve Poracode?</h2>
        <button id="telemetry-close" aria-label="Close">x</button>
      </div>
      <div role="dialog" id="import-dialog" aria-labelledby="import-title">
        <h2 id="import-title">Import external agent skills</h2>
        <button id="import-close" aria-label="Close">x</button>
      </div>
    </main>`,
    { url: "https://smoke.test" },
  );
  try {
    const { document } = dom.window;
    assert.equal(
      findActiveDialogCloseButton(document, "Import external agent skills")?.id,
      "import-close",
    );
    document.getElementById("import-dialog").setAttribute("inert", "");
    assert.equal(findActiveDialogCloseButton(document, "Import external agent skills"), null);
  } finally {
    dom.window.close();
  }
});

await test("releases the owned MCP fixture even when renderer setup and restoration both fail", async () => {
  const server = createServer((_request, response) => response.end());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const failure = new Error("renderer disconnected");
  const close = () =>
    new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  try {
    await assert.rejects(
      runSettingsScenario({
        client: {},
        mode: "mock",
        outDir: "/unused",
        startMcpProbeFixture: async () => ({ origin: "http://127.0.0.1", close }),
        evaluate: async () => {
          throw failure;
        },
      }),
      failure,
    );
    assert.equal(server.listening, false);
  } finally {
    if (server.listening) await close();
  }
});

await test("persists the MCP fixture through the host and restores it on scenario failure", async (t) => {
  const dom = new JSDOM("", { runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const original = [{ id: "existing" }];
  let servers = original;
  const writes = [];
  dom.window.__poracodeDev = {
    stores: {
      app: {
        getState: () => ({ projects: [{ id: "smoke-project" }], openDraft() {} }),
        setState() {},
      },
    },
    loadMcpPersistence: async () => ({
      loadServers: async () => servers,
      saveServers: async (next, previous) => {
        assert.equal(previous, servers);
        servers = next;
        writes.push(next.map((server) => server.id).join(","));
      },
    }),
    closeSettings() {},
  };
  await assert.rejects(
    runSettingsScenario({
      mode: "mock",
      startMcpProbeFixture: async () => ({ origin: "http://127.0.0.1", async close() {} }),
      evaluate: async (_, expression, awaitPromise) => {
        assert.equal(awaitPromise, true);
        if (expression.includes("openSettings(")) throw new Error("section failed");
        return dom.window.eval(expression);
      },
    }),
    /section failed/,
  );
  assert.deepEqual(writes, ["smoke-mcp-connected,smoke-mcp-auth", "existing"]);
  assert.equal(servers, original);
});
