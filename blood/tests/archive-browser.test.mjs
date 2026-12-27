import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

const snapshot = (page) =>
  page.waitForResponse((r) => new URL(r.url()).pathname === "/api/snapshot" && r.ok());
const waitCopy = (page, phrase) =>
  page.waitForFunction(
    (value) => document.querySelector(".semantic-text")?.textContent?.includes(value),
    phrase,
  );

for (const width of [390, 1280])
  await test(
    "Archived Threads at " +
      width +
      " restores one row, cancels and then confirms deletion with a second client",
    async () => {
      await standalone(
        async ({ pair }) => {
          const browser = await chromium.launch();
          try {
            const phone = width < 768;
            async function open() {
              const page = await browser.newPage({
                viewport: { width, height: 844 },
                hasTouch: phone,
                deviceScaleFactor: phone ? 3 : 2,
                reducedMotion: "reduce",
              });
              page.setDefaultTimeout(7500);
              await page.route(/^https:/u, (r) => r.abort());
              const [response] = await Promise.all([snapshot(page), page.goto(pair())]);
              return { page, rows: (await response.json()).threads };
            }
            const mutations = [],
              errors = [];
            const button = (page, name) => page.getByRole("button", { name, exact: true });
            const press = async (page, name, index = 0) => {
              const element = button(page, name).nth(index);
              await element.waitFor();
              const rect = await element.boundingBox();
              assert.ok(
                rect &&
                  rect.width > 0 &&
                  rect.x >= 0 &&
                  rect.x + rect.width <= width + 0.01 &&
                  rect.y >= 0 &&
                  rect.y + rect.height <= 844.01,
                name,
              );
              const x = rect.x + rect.width / 2,
                y = rect.y + rect.height / 2;
              if (phone) await page.touchscreen.tap(x, y);
              else await page.mouse.click(x, y);
            };
            const enter = async ({ page, rows }) => {
              assert.deepEqual(
                rows
                  .filter((r) => r.archived)
                  .map((r) => r.id)
                  .sort(),
                ["archive-latest", "archive-old"],
              );
              page.on("pageerror", (error) => errors.push(error.name));
              page.on("request", (r) => {
                const path = new URL(r.url()).pathname;
                if (path.endsWith("/command") && r.method() === "POST")
                  mutations.push([path, r.postDataJSON()]);
              });
              if (phone) await press(page, "More");
              await press(page, "Settings");
              if (phone)
                await press(page, "Desktop Settings Agents, skills, MCP, plugins, usage, and more");
              const label = phone ? "Archived Threads Restore or delete" : "Archived Threads";
              if (!(await button(page, label).first().isVisible())) {
                await page.mouse.move(width / 2, 640);
                await page.mouse.wheel(0, 1000);
              }
              await press(page, label);
              await waitCopy(page, "Review the garden plan");
              await waitCopy(page, "Organize project notes");
              assert.equal(await button(page, "Restore thread").count(), 2);
              assert.equal(await button(page, "Delete thread").count(), 2);
              assert.equal(await button(page, "Clear all").count(), 0);
            };
            const first = await open();
            const second = await open();
            await enter(first);
            await enter(second);
            const { page } = first;
            const send = async (target, name, thread, kind) => {
              const path = "/api/threads/" + thread + "/command";
              const [reply] = await Promise.all([
                target.waitForResponse(
                  (r) => new URL(r.url()).pathname === path && r.request().method() === "POST",
                ),
                press(target, name),
              ]);
              assert.equal(reply.status(), 200);
              assert.deepEqual(reply.request().postDataJSON(), { kind });
            };
            await press(page, "Delete thread");
            await press(page, "Cancel");
            await button(page, "Cancel").waitFor({ state: "detached" });
            assert.deepEqual(mutations, []);
            await press(page, "Delete thread");
            await button(page, "Delete").waitFor();
            await send(second.page, "Restore thread", "archive-latest", "unarchive");
            await page.waitForFunction(
              () =>
                !document
                  .querySelector(".semantic-text")
                  ?.textContent?.includes("Organize project notes"),
            );
            if (await button(page, "Delete").isVisible()) await press(page, "Delete");
            await button(page, "Cancel").waitFor({ state: "detached" });
            assert.equal(mutations.length, 1, "a stale confirmation cannot follow the removed row");
            assert.equal(await button(page, "Delete thread").count(), 1);
            await press(page, "Delete thread");
            await send(page, "Delete", "archive-old", "delete");
            await waitCopy(page, "No archived threads.");
            await waitCopy(second.page, "No archived threads.");
            assert.equal(mutations.length, 2);
            assert.deepEqual(errors, []);
            const final = await open();
            assert.equal(
              final.rows.find((r) => r.id === "archive-latest")?.archived ?? false,
              false,
            );
            assert.ok(final.rows.some((r) => r.id === "archive-latest"));
            assert.ok(!final.rows.some((r) => r.id === "archive-old"));
          } finally {
            await browser.close();
          }
        },
        { seedAgent: true, seedArchive: true },
      );
    },
  );
