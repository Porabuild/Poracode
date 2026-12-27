import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

await test("workflow reads the authorized manifest and switches between two synthetic chats without dispatching a thread", async () => {
  await standalone(
    async ({ link }) => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          deviceScaleFactor: 2,
        });
        const errors = [];
        const requests = [];
        page.setDefaultTimeout(7500);
        page.on("pageerror", (error) => errors.push(error.name));
        page.on("request", (r) => {
          if (r.method() !== "POST") return;
          const path = new URL(r.url()).pathname;
          if (path === "/api/git/call") requests.push(r.postDataJSON().procedure);
          if (path.endsWith("/send") || path.endsWith("/command"))
            errors.push("unexpected thread mutation");
        });
        const button = (name) => page.getByRole("button", { name, exact: true }).first();
        const tap = async (name) => {
          const target =
            name === "Verify 1/1"
              ? page.getByRole("tab", { name, exact: true })
              : name === "Workflow"
                ? page.locator('button[aria-label="Workflow"][aria-description="Check the draft"]')
                : button(name);
          await target.waitFor();
          const b = await target.boundingBox();
          assert.ok(b);
          await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
        };
        const read = (name) =>
          page.waitForResponse(
            (r) =>
              new URL(r.url()).pathname === "/api/git/call" &&
              r.request().postDataJSON().procedure === name,
          );
        await page.goto(link);
        await tap("Draft workflow");
        const [run] = await Promise.all([read("workflowGetRun"), tap("Workflow")]);
        assert.equal(run.status(), 200);
        const manifest = (await run.json()).result.run;
        assert.equal(manifest.runId, "run-1");
        assert.deepEqual(
          manifest.phases.map((p) => p.title),
          ["Build", "Verify"],
        );
        const texts = async (text) =>
          page.waitForFunction(
            (t) => document.querySelector(".semantic-text")?.textContent?.includes(t),
            text,
          );
        for (const [name, id, reply] of [
          ["Builder", "a1", "The draft is intact."],
          ["Reviewer", "a2", "All checks passed."],
        ]) {
          if (id === "a2") {
            assert.equal(
              await page
                .getByRole("tab", { name: "Build 1/1", exact: true })
                .getAttribute("aria-selected"),
              "true",
            );
            await tap("Verify 1/1");
            assert.equal(
              await page.getByRole("tab", { name: "Verify 1/1" }).getAttribute("aria-selected"),
              "true",
            );
          }
          const [chat] = await Promise.all([read("workflowAgentChat"), tap(name)]);
          assert.equal(chat.status(), 200);
          const ask = chat.request().postDataJSON().payload;
          assert.equal(ask.agentId, id);
          assert.equal(ask.threadId, "wf-agent-chat:" + id);
          assert.equal(ask.agentFinished, true);
          const events = (await chat.json()).result.events;
          assert.ok(events.some((event) => event.delta === reply));
          await texts(reply);
        }
        await page.keyboard.press("Escape");
        await page
          .getByRole("tab", { name: "Verify 1/1", exact: true })
          .waitFor({ state: "hidden" });
        assert.deepEqual(
          requests.filter((name) => name.startsWith("workflow")),
          ["workflowGetRun", "workflowAgentChat", "workflowAgentChat"],
        );
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedWorkflow: true, standaloneDefault: true },
  );
});
