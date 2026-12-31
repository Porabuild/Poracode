import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";
import { settings, visit } from "./settings-session.mjs";

await test("paired browser and phone preserve both advertised permission axes through a rejected launch", async () => {
  await standalone(
    async ({ pair }) => {
      const browser = await chromium.launch();
      try {
        // The owner projects "Show all permission modes" to both clients.
        const config = await browser.newPage({ reducedMotion: "reduce" });
        config.setDefaultTimeout(7500);
        const preference = (name, role = "button") =>
          config.getByRole(role, { name, exact: true }).first();
        const choose = async (name, role) => {
          await preference(name, role).focus();
          await config.keyboard.press("Enter");
        };
        const before = await visit(
          { page: config, link: pair(), target: preference, press: choose },
          1280,
          "Threads",
          "Follow-up and archive behavior",
        );
        assert.ok(!before.showAllPermissionModes);
        const [write] = await Promise.all([
          settings(config, "POST"),
          choose("Show all permission modes", "switch"),
        ]);
        assert.equal((await write.json()).settings.showAllPermissionModes, true);
        await config.close();
        for (const phone of [false, true]) {
          const width = phone ? 390 : 1280;
          const page = await browser.newPage({
            viewport: { width, height: 844 },
            hasTouch: phone,
            reducedMotion: "reduce",
          });
          page.setDefaultTimeout(7500);
          const failures = [];
          const posts = [];
          page.on("pageerror", (e) => failures.push(e.name));
          const command = (r) =>
            /^\/api\/threads\/[^/]+\/command$/u.test(new URL(r.url()).pathname);
          page.on("request", (r) => {
            if (command(r)) posts.push(r.postDataJSON());
          });
          const advertised = page.waitForResponse(
            (r) => new URL(r.url()).pathname === "/api/agent-statuses" && r.ok(),
          );
          await page.goto(pair());
          const { windows } = await (await advertised).json();
          const agent = windows.find((a) => a.installed);
          const { approvalPolicies, sandboxModes } = agent.capabilities;
          const policy = approvalPolicies.find((p) => p.id === "on-request");
          const sandbox = sandboxModes.find((s) => s.id === "read-only");
          assert.ok(policy && sandbox);
          const button = (name) => page.getByRole("button", { name, exact: true }).first();
          const option = (name) =>
            page.getByRole(phone ? "button" : "option", { name, exact: true });
          const press = async (target) => {
            await target.waitFor();
            const r = await target.boundingBox();
            assert.ok(
              r.x >= 0 && r.y >= 0 && r.x + r.width <= width + 0.01 && r.y + r.height <= 844.01,
            );
            if (phone) await page.touchscreen.tap(r.x + r.width / 2, r.y + r.height / 2);
            else {
              await target.focus();
              await page.keyboard.press("Enter");
            }
          };
          const open = async () => {
            await press(button("Select"));
            for (const item of [...approvalPolicies, ...sandboxModes]) {
              const row = option(item.label);
              await row.waitFor();
              assert.equal((await row.boundingBox()).height, phone ? 44 : 28);
            }
          };
          await press(button("New thread"));
          const field = page.getByRole("textbox", {
            name: phone ? "Plan, ask, build…" : "Send a message...",
          });
          await field.fill("Read the project without editing");
          await open();
          await press(option(sandbox.label));
          await option(sandbox.label).waitFor({ state: "detached" });
          await open();
          const selectedState = phone ? "aria-pressed" : "aria-selected";
          assert.equal(await option(sandbox.label).getAttribute(selectedState), "true");
          await press(option(policy.label));
          await option(policy.label).waitFor({ state: "detached" });
          assert.equal(posts.length, 0);
          const receipt = page.waitForResponse(command);
          await press(button("Launch thread"));
          const response = await receipt;
          assert.ok(!response.ok());
          assert.match(await response.text(), /mock QA session|Agent launch refused/iu);
          await page.getByRole("textbox", { disabled: false }).first().waitFor();
          assert.equal(posts.length, 1);
          const [submitted] = posts;
          assert.equal(submitted.agentKind, agent.kind);
          assert.equal(submitted.config.sandboxMode, sandbox.id);
          assert.equal(submitted.config.approvalPolicy, policy.id);
          assert.ok(!Object.hasOwn(submitted.config, "approvalsReviewer"));
          assert.equal(submitted.prompt, "Read the project without editing");
          assert.equal(await field.inputValue(), submitted.prompt);
          await open();
          for (const row of [...approvalPolicies, ...sandboxModes]) {
            const selected = row.id === policy.id || row.id === sandbox.id;
            assert.equal(await option(row.label).getAttribute(selectedState), String(selected));
          }
          assert.deepEqual(failures, []);
          await page.close();
        }
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true },
  );
});

await test("paired collapsed picker never treats a partially matched policy as full access", async () => {
  // Resetting the policy now saves a real host draft. Each independent
  // device starts with the same unmodified host and partial local policy.
  for (const phone of [false, true])
    await standalone(
      async ({ pair }) => {
        const browser = await chromium.launch();
        try {
          const page = await browser.newPage({
            viewport: { width: phone ? 390 : 1280, height: 844 },
            hasTouch: phone,
            reducedMotion: "reduce",
          });
          page.setDefaultTimeout(7500);
          const posts = [];
          const isLaunch = (r) =>
            /^\/api\/threads\/[^/]+\/command$/u.test(new URL(r.url()).pathname);
          page.on("request", (r) => {
            if (isLaunch(r)) posts.push(r.postDataJSON());
          });
          const statuses = page.waitForResponse(
            (r) => new URL(r.url()).pathname === "/api/agent-statuses" && r.ok(),
          );
          await page.goto(pair());
          const { windows } = await (await statuses).json();
          const agent = windows.find((a) => a.installed);
          const { approvalPolicies, sandboxModes, models } = agent.capabilities;
          const never = approvalPolicies.find((a) => a.id === "never").id;
          const workspace = sandboxModes.find((a) => a.id === "workspace-write").id;
          const full = sandboxModes.find((a) => a.id === "danger-full-access").id;
          await page.evaluate(
            (data) => localStorage.setItem("poracode-shared-settings", JSON.stringify(data)),
            {
              providerConfigs: {
                [agent.kind]: {
                  model: models[0].id,
                  approvalPolicy: never,
                  sandboxMode: workspace,
                },
              },
            },
          );
          await page.goto("about:blank");
          await page.goto(pair());
          const button = (name) => page.getByRole("button", { name, exact: true }).first();
          const row = (name) => page.getByRole(phone ? "button" : "option", { name, exact: true });
          const press = async (el) => {
            await el.waitFor();
            const r = await el.boundingBox();
            assert.ok(r.width > 0 && r.height > 0);
            if (phone) await page.touchscreen.tap(r.x + r.width / 2, r.y + r.height / 2);
            else await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
          };
          await press(button("New thread"));
          const field = page.getByRole("textbox", {
            name: phone ? "Plan, ask, build…" : "Send a message...",
          });
          await field.fill("Read this document");
          await press(button("Select"));
          const selected = phone ? "aria-pressed" : "aria-selected";
          const custom = row("Custom"),
            grant = row("Trusted No prompts");
          assert.equal(await custom.getAttribute(selected), "true");
          assert.equal(await grant.getAttribute(selected), "false");
          assert.equal(
            (await grant.boundingBox()).y - (await custom.boundingBox()).y,
            phone ? 46 : 32,
          );
          await press(custom);
          await custom.waitFor({ state: "detached" });
          const submit = async () => {
            const pending = page.waitForResponse(isLaunch);
            await press(button("Launch thread"));
            const r = await pending;
            assert.ok(!r.ok());
            assert.match(await r.text(), /mock QA session|Agent launch refused/iu);
            await page.getByRole("textbox", { disabled: false }).first().waitFor();
            assert.equal(await field.inputValue(), "Read this document");
            return posts.at(-1).config;
          };
          const kept = await submit();
          assert.equal(kept.approvalPolicy, never);
          assert.equal(kept.sandboxMode, workspace);
          await press(button("Select"));
          await press(grant);
          assert.equal(await button("Trusted").getAttribute("aria-pressed"), "true");
          const explicit = await submit();
          assert.equal(explicit.approvalPolicy, never);
          assert.equal(explicit.sandboxMode, full);
          assert.ok(!Object.hasOwn(explicit, "approvalsReviewer"));
          await press(button("Trusted"));
          await button("Select").waitFor();
          const reset = await submit();
          for (const k of ["approvalPolicy", "approvalsReviewer", "sandboxMode"])
            assert.ok(!Object.hasOwn(reset, k));
          assert.equal(posts.length, 3);
          await page.close();
        } finally {
          await browser.close();
        }
      },
      { seedAgent: true },
    );
});
