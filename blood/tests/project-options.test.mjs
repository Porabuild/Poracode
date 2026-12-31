import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

await test("a project rename commits once and a second client sees the host value through compact settings", async () => {
  await standalone(
    async ({ link, pair }) => {
      const browser = await chromium.launch();
      try {
        const changes = [];
        const errors = [];
        const open = async (width, url) => {
          const page = await browser.newPage({
            viewport: { width, height: 844 },
            hasTouch: width < 768,
            deviceScaleFactor: width < 768 ? 3 : 2,
            reducedMotion: "reduce",
          });
          page.setDefaultTimeout(7500);
          page.on("pageerror", (error) => errors.push(error.name));
          page.on("request", (request) => {
            if (
              new URL(request.url()).pathname === "/api/projects/command" &&
              request.method() === "POST"
            )
              changes.push(request.postDataJSON());
          });
          await page.route(/^https:/u, (route) => route.abort());
          const onResponse = page.waitForResponse(
            (r) => new URL(r.url()).pathname === "/api/agent-statuses" && r.ok(),
          );
          await Promise.all([onResponse, page.goto(url)]);
          const action = (name) => page.getByRole("button", { name, exact: true }).first();
          const click = async (name) => {
            const button = action(name);
            await button.waitFor();
            const box = await button.boundingBox();
            assert.ok(box && box.width > 0 && box.height > 0, name);
            const center = [box.x + box.width / 2, box.y + box.height / 2];
            if (width < 768) await page.touchscreen.tap(...center);
            else await page.mouse.click(...center);
          };
          await action("New thread").waitFor();
          await click("Search");
          await click("Open Project Settings");
          if (width < 768) {
            await action("Worktrees").waitFor();
            const sections = [
              "General",
              "Worktrees",
              "Actions",
              "Skills",
              "Memory",
              "MCP Servers",
              "Plugins",
              "Search",
            ];
            for (const [i, name] of sections.entries()) {
              const rect = await action(name).boundingBox();
              assert.ok(rect && rect.height === 44 && Math.abs(rect.y - (56 + i * 50)) < 0.6, name);
            }
            await click("General");
          }
          const field = page.getByRole("textbox", { name: "Project name", exact: true });
          await field.waitFor();
          assert.equal(await page.getByRole("button", { name: "", exact: true }).count(), 0);
          return { page, field, action, click };
        };
        const first = await open(1280, link);
        const phone = await open(390, pair());
        assert.equal(await first.field.inputValue(), "project");
        assert.equal(await phone.field.inputValue(), "project");
        const rename = async (client, other, next, enter) => {
          const { page, field } = client;
          const before = changes.length;
          await field.focus();
          await field.fill(next);
          await page.waitForFunction((value) => document.activeElement?.value === value, next);
          assert.equal(changes.length, before);
          const update = page.waitForResponse(
            (r) => new URL(r.url()).pathname === "/api/projects/command",
          );
          if (enter) await field.press("Enter");
          await field.blur();
          const accepted = await update;
          assert.equal(accepted.status(), 200);
          assert.deepEqual(changes.slice(before), [
            { kind: "update", projectId: "smoke-project", patch: { name: next } },
          ]);
          assert.equal(
            (await accepted.json()).projects.find((p) => p.id === "smoke-project")?.name,
            next,
          );
          await other.page.waitForFunction(
            (value) =>
              Array.from(document.querySelectorAll("input")).some(
                (input) =>
                  input.getAttribute("aria-label") === "Project name" && input.value === value,
              ),
            next,
          );
          assert.equal(await other.field.inputValue(), next);
          assert.equal(changes.length, before + 1);
        };
        await rename(first, phone, "Central settings", true);
        await rename(phone, first, "Phone update", false);
        await phone.click("Back");
        await phone.click("Return to app");
        await phone.action("More").waitFor();
        await first.click("Return to app");
        await first.action("New thread").waitFor();
        assert.equal(changes.length, 2);
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
});
