import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true }).first();

await test("Wasm composer keeps IME input, uses desktop Enter and compact tap, restores a rejected prompt at both widths", async () => {
  await standalone(
    async ({ pair }) => {
      const browser = await chromium.launch();
      try {
        const failures = [];
        for (const width of [1440, 390]) {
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
          await page.getByRole("textbox", { name: "Search models..." }).waitFor();
          await button(page, provider.capabilities.models[1].label).focus();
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
        }
        assert.deepEqual(failures, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true },
  );
});
