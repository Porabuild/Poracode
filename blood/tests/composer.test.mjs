import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true }).first();

await test("Wasm composer keeps IME input, uses desktop Enter and compact tap, restores a rejected prompt at both widths", async () => {
  for (const width of [1440, 390])
    await standalone(
      async ({ pair }) => {
        const browser = await chromium.launch();
        try {
          const failures = [];
          const page = await browser.newPage({
            viewport: { width, height: width === 390 ? 844 : 900 },
            colorScheme: "dark",
          });
          page.setDefaultTimeout(7500);
          const posts = [];
          page.on("pageerror", (error) => failures.push(error.name));
          page.on("request", (request) => {
            if (/^\/api\/threads\/[^/]+\/command$/u.test(new URL(request.url()).pathname))
              posts.push(request.postDataJSON());
          });
          const statuses = page.waitForResponse(
            (response) => new URL(response.url()).pathname === "/api/agent-statuses",
          );
          await page.goto(pair());
          const catalog = await (await statuses).json();
          const provider = catalog.windows.find((agent) => agent.installed);
          assert.ok(provider);
          await button(page, "New thread").focus();
          await page.keyboard.press("Enter");
          const field = page.getByRole("textbox", {
            name: width < 768 ? "Plan, ask, build…" : "Send a message...",
          });
          await field.waitFor();
          assert.equal(await field.getAttribute("placeholder"), "Plan, ask, build…");
          const box = await field.boundingBox();
          assert.ok(box.x > 0 && box.x + box.width < width);
          const launch = button(page, "Launch thread");
          assert.ok(await launch.isDisabled());
          await field.fill("one");
          await field.press("Shift+Enter");
          await page.keyboard.insertText("東京 🎨");
          assert.equal(await field.inputValue(), "one\n東京 🎨");
          await field.dispatchEvent("keydown", {
            key: "Enter",
            isComposing: true,
            bubbles: true,
            cancelable: true,
          });
          assert.equal(posts.length, 0);
          await button(page, "Select model").focus();
          await page.keyboard.press("Enter");
          const search = page.getByRole("combobox", { name: "Search models..." });
          await search.waitFor();
          assert.equal(await search.getAttribute("aria-expanded"), "true");
          const item = page.getByRole("option", {
            name: provider.capabilities.models[1].label,
            exact: true,
          });
          assert.equal(await item.getAttribute("aria-selected"), "false");
          await item.focus();
          await page.keyboard.press("Enter");
          await field.waitFor();
          assert.equal(await field.inputValue(), "one\n東京 🎨");
          assert.ok(await launch.isEnabled());
          const receipt = page.waitForResponse((response) =>
            /^\/api\/threads\/[^/]+\/command$/u.test(new URL(response.url()).pathname),
          );
          if (width < 768) {
            await field.press("Enter");
            assert.equal(await field.inputValue(), "one\n東京 🎨\n");
            assert.equal(posts.length, 0);
            await field.press("Backspace");
            assert.equal(await field.inputValue(), "one\n東京 🎨");
            await launch.focus();
            await page.keyboard.press("Enter");
          } else {
            await field.press("Enter");
          }
          const response = await receipt;
          // The isolated dev host must refuse starting a live provider during
          // mock QA. The prompt stays editable, with no silent retry.
          assert.ok(!response.ok(), String(response.status()));
          const reason = await response.text();
          assert.match(reason, /mock QA session|Agent launch refused/iu);
          await page.getByRole("textbox", { disabled: false }).first().waitFor();
          assert.equal(posts.length, 1);
          assert.equal(posts[0].kind, "start");
          assert.equal(posts[0].agentKind, provider.kind);
          assert.equal(posts[0].config.model, provider.capabilities.models[1].id);
          assert.equal(posts[0].presentationMode, "gui");
          assert.equal(posts[0].prompt, "one\n東京 🎨");
          assert.equal(await field.inputValue(), posts[0].prompt);
          assert.equal(await page.locator("#error").textContent(), "");
          await page.close();
          assert.deepEqual(failures, []);
        } finally {
          await browser.close();
        }
      },
      { seedAgent: true },
    );
});
await test("device model preferences restore on a fresh page and carry the selected model and read-only policy to the host", async () => {
  await standalone(
    async ({ pair }) => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({
          viewport: { width: 1440, height: 900 },
          serviceWorkers: "block",
        });
        page.setDefaultTimeout(7500);
        const statuses = page.waitForResponse(
          (r) => new URL(r.url()).pathname === "/api/agent-statuses" && r.ok(),
        );
        await page.goto(pair());
        const source = await (await statuses).json();
        const agent = source.windows.find((e) => e.installed && e.capabilities.models.length >= 2);
        assert.ok(agent);
        const model = agent.capabilities.models[1].id;
        const preferences = {
          providerConfigs: { [agent.kind]: { model, mode: "plan", approvalPolicy: "read-only" } },
          providerModelPreferences: { [agent.kind]: { [model]: { fast: false } } },
          agentSettings: { [agent.kind]: { privateToken: "local-only-private" } },
        };
        await page.evaluate(
          (data) => localStorage.setItem("poracode-shared-settings", JSON.stringify(data)),
          preferences,
        );
        await page.goto("about:blank");
        const ready = page.waitForResponse(
          (r) => new URL(r.url()).pathname === "/api/settings" && r.ok(),
        );
        await page.goto(pair());
        await ready;
        await button(page, "New thread").focus();
        await page.keyboard.press("Enter");
        const prompt = page.getByRole("textbox", { name: "Send a message..." });
        await prompt.fill("Preserve my choices");
        const request = page.waitForRequest((r) => new URL(r.url()).pathname.endsWith("/command"));
        await prompt.press("Enter");
        const submitted = await request;
        assert.ok(!submitted.postData().includes("local-only-private"));
        const data = submitted.postDataJSON();
        assert.equal(data.config.model, model);
        assert.equal(data.config.approvalPolicy, "read-only");
        assert.notEqual(data.config.mode, "plan");
        assert.equal(data.agentKind, agent.kind);
        const response = await submitted.response();
        assert.ok(!response.ok());
        assert.match(await response.text(), /mock QA session|Agent launch refused/iu);
        await page.getByRole("textbox", { disabled: false }).first().waitFor();
        assert.equal(await prompt.inputValue(), "Preserve my choices");
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true },
  );
});

await test("paired project and effort choices use host names, active state and phone sheet geometry", async () => {
  await standalone(
    async ({ pair }) => {
      const browser = await chromium.launch();
      try {
        for (const width of [1280, 390]) {
          const phone = width < 768;
          const page = await browser.newPage({
            viewport: { width, height: 844 },
            hasTouch: phone,
            reducedMotion: "reduce",
          });
          page.setDefaultTimeout(7500);
          const errors = [];
          page.on("pageerror", (error) => errors.push(error.name));
          const press = async (locator) => {
            await locator.waitFor();
            const rect = await locator.boundingBox();
            assert.ok(
              rect &&
                rect.x >= 0 &&
                rect.x + rect.width <= width + 0.01 &&
                rect.y >= 0 &&
                rect.y + rect.height <= 844.01,
            );
            const x = rect.x + rect.width / 2,
              y = rect.y + rect.height / 2;
            if (phone) await page.touchscreen.tap(x, y);
            else await page.mouse.click(x, y);
          };
          const statuses = page.waitForResponse(
            (r) => new URL(r.url()).pathname === "/api/agent-statuses" && r.ok(),
          );
          await page.goto(pair());
          const agent = (await (await statuses).json()).windows.find((a) => a.installed);
          assert.ok(agent);
          await press(button(page, "New thread"));
          await press(button(page, "Switch project"));
          const role = phone ? "button" : "menuitemradio";
          const selected = page.getByRole(role, { name: /^project .+/u }).first();
          const home = page.getByRole(role, { name: /^Home .+/u }).first();
          await home.waitFor();
          await selected.waitFor();
          if (phone) {
            assert.equal((await home.boundingBox()).height, 44);
            assert.equal((await selected.boundingBox()).height, 44);
          } else {
            assert.equal(await selected.getAttribute("aria-checked"), "true");
            assert.equal(await home.getAttribute("aria-checked"), "false");
            assert.equal(await page.getByRole("menu").count(), 1);
          }
          await press(selected);
          await press(button(page, "Effort and context"));
          const choices = agent.capabilities.efforts;
          assert.equal(choices.length, 4);
          for (const [i, label] of ["Low", "Medium", "High", "Extra High"].entries()) {
            const entry = page.getByRole(phone ? "button" : "option", { name: label, exact: true });
            if (!phone)
              assert.equal(await entry.getAttribute("aria-selected"), String(label === "High"));
            await entry.waitFor();
            const rect = await entry.boundingBox();
            assert.equal(rect.height, phone ? 44 : 28);
            if (phone) assert.equal(rect.y, 660 + i * 44);
          }
          await press(page.getByRole(phone ? "button" : "option", { name: "Medium", exact: true }));
          await page
            .getByRole(phone ? "button" : "option", { name: "Medium", exact: true })
            .waitFor({ state: "detached" });
          await button(page, "Launch thread").waitFor();
          assert.deepEqual(errors, []);
          await page.close();
        }
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
});
