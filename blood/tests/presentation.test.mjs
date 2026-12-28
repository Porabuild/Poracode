import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

async function openDraft(browser, host, width, modes) {
  const page = await browser.newPage({
    viewport: { width, height: 844 },
    hasTouch: true,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  const command = (req) =>
    req.method() === "POST" &&
    /^\/api\/threads\/[^/]+\/command$/u.test(new URL(req.url()).pathname);
  const calls = [];
  if (modes.length === 1) {
    // Limit both the snapshot and live status events. The real owner can
    // publish a newer catalog before the HTTP response is consumed.
    const limit = (rows) => {
      const first = rows.find((row) => row.installed);
      if (!first) return [];
      delete first.runtimeVariants;
      const caps = first.capabilities;
      delete caps.presentationCapabilities;
      delete caps.modelFamilies;
      caps.presentationMode = modes[0];
      caps.presentationModes = modes;
      caps.models = [{ id: "single", label: "Single" }];
      return [first];
    };
    await page.route("**/api/agent-statuses", async (route) => {
      const response = await route.fetch();
      const inventory = await response.json();
      await route.fulfill({
        response,
        json: { ...inventory, windows: limit(inventory.windows), wsl: [] },
      });
    });
    await page.routeWebSocket("**/ws?*", (socket) => {
      const server = socket.connectToServer();
      server.onMessage((data) => {
        if (typeof data === "string" && data.includes("agent-statuses")) {
          const packet = JSON.parse(data);
          if (packet.event?.type === "windows-agent-statuses")
            packet.event.statuses = limit(packet.event.statuses);
          if (packet.event?.type === "wsl-agent-statuses") packet.event.statuses = [];
          socket.send(JSON.stringify(packet));
        } else socket.send(data);
      });
    });
  }
  await page.route("**/api/threads/**/command", async (route) => {
    if (!command(route.request())) return route.continue();
    calls.push(route.request().postDataJSON());
    await route.fulfill({ status: 409, json: { code: "fixture-rejection" } });
  });
  const button = (name) => page.getByRole("button", { name, exact: true }).first();
  const tap = async (control) => {
    await control.waitFor();
    const box = await control.boundingBox();
    assert.ok(box && box.width > 0 && box.height > 0);
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  };
  const statuses = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/agent-statuses" && r.ok(),
  );
  await page.goto(host.pair());
  const advertised = (await (await statuses).json()).windows;
  const agent = advertised.find((row) => row.installed);
  assert.ok(agent);
  assert.deepEqual(new Set(agent.capabilities.presentationModes), new Set(modes));
  await tap(button("New thread"));
  await button("Launch thread").waitFor();
  return { page, button, tap, calls, errors };
}

await test("desktop web announces ordered Chat and CLI tabs and switches by arrow key", async () => {
  await standalone(
    async (host) => {
      const browser = await chromium.launch();
      try {
        const { page, button, errors } = await openDraft(browser, host, 1280, ["gui", "terminal"]);
        const tabs = page.getByRole("tab");
        const chat = page.getByRole("tab", { name: "Chat", exact: true });
        const terminal = page.getByRole("tab", { name: "CLI", exact: true });
        await page.getByRole("tablist", { name: "Thread mode", exact: true }).waitFor();
        assert.deepEqual(await tabs.evaluateAll((items) => items.map((item) => item.ariaLabel)), [
          "Chat",
          "CLI",
        ]);
        assert.equal(await button("Chat").count(), 0);
        assert.equal(await button("CLI").count(), 0);
        assert.equal(await button("Thread mode: Chat").count(), 0);
        assert.equal(await chat.getAttribute("aria-selected"), "true");
        await chat.focus();
        await page.keyboard.press("ArrowRight");
        await page.getByRole("tab", { name: "CLI", selected: true }).waitFor();
        assert.equal(await terminal.getAttribute("aria-selected"), "true");
        assert.equal(await chat.getAttribute("aria-selected"), "false");
        await terminal.focus();
        await page.keyboard.press("ArrowLeft");
        await page.getByRole("tab", { name: "Chat", selected: true }).waitFor();
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true },
  );
});

await test("the phone draft switches to the opposite presentation with a single tap and preserves the prompt through resize", async () => {
  await standalone(
    async (host) => {
      const browser = await chromium.launch();
      try {
        const { page, button, tap, calls, errors } = await openDraft(browser, host, 390, [
          "gui",
          "terminal",
        ]);
        const chat = button("Thread mode: Chat");
        const terminal = button("Thread mode: CLI");
        await chat.waitFor();
        const draft = page.getByRole("textbox", { name: "Plan, ask, build…" });
        await draft.fill("preserve this text");
        for (const [current, next] of [
          [chat, terminal],
          [terminal, chat],
          [chat, terminal],
        ]) {
          assert.equal(await page.getByRole("tab").count(), 0);
          assert.equal(await page.getByRole("button", { name: /^Thread mode: /u }).count(), 1);
          assert.equal(await current.getAttribute("aria-pressed"), null);
          assert.equal(await current.isEnabled(), true);
          assert.equal(await button("Add attachment or capability").count(), 1);
          await tap(current);
          await next.waitFor();
          assert.equal(await draft.inputValue(), "preserve this text");
          assert.equal(await page.getByRole("dialog").count(), 0);
        }
        await page.setViewportSize({ width: 768, height: 844 });
        await page.getByRole("tab", { name: "CLI", selected: true }).waitFor();
        assert.equal(await terminal.count(), 0);
        await page.setViewportSize({ width: 767, height: 844 });
        await terminal.waitFor();
        assert.equal(await page.getByRole("tab").count(), 0);
        assert.equal(await draft.inputValue(), "preserve this text");
        assert.deepEqual(calls, []);
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true },
  );
});

await test("a single-mode inventory keeps either current phone mode visible and disabled", async () => {
  await standalone(
    async (host) => {
      const browser = await chromium.launch();
      try {
        for (const [id, label] of [
          ["gui", "Chat"],
          ["terminal", "CLI"],
        ]) {
          const { page, button, calls, errors } = await openDraft(browser, host, 390, [id]);
          const mode = button("Thread mode: " + label);
          await mode.waitFor();
          assert.equal(await button("Select model").getAttribute("aria-description"), "Single");
          assert.equal(await mode.isDisabled(), true);
          assert.equal(await mode.getAttribute("aria-pressed"), null);
          assert.equal(await page.getByRole("tab").count(), 0);
          assert.deepEqual(calls, []);
          assert.deepEqual(errors, []);
          await page.close();
        }
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true },
  );
});
