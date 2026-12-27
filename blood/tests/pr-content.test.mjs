import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

const title = "#7 Keep garden notes with the project";
const uiText = (page, value) =>
  page.waitForFunction(
    (text) => document.querySelector(".semantic-text")?.textContent?.includes(text),
    value,
  );

for (const width of [1440, 390])
  await test(
    "a populated PR at " +
      width +
      " loads the selected owner's details, files and patch and switches sides locally",
    async () => {
      await standalone(
        async ({ dir, pair }) => {
          const browser = await chromium.launch();
          try {
            const phone = width < 768;
            const page = await browser.newPage({
              viewport: { width, height: phone ? 844 : 900 },
              hasTouch: phone,
              deviceScaleFactor: phone ? 3 : 2,
              reducedMotion: "reduce",
            });
            page.setDefaultTimeout(7500);
            const failures = [],
              commands = [],
              writes = [];
            page.on("pageerror", (error) => failures.push(error.name));
            await page.route(/^https:/u, (r) => r.abort());
            const detailGate = Promise.withResolvers();
            const loading = page.getByRole("img", { name: "Loading", exact: true });
            await page.route("**/api/git/call", async (r) => {
              const call = r.request().postDataJSON();
              if (/^(?:forge|gh)(?!List|Get)/u.test(call.procedure)) {
                writes.push(call.procedure);
                return r.abort();
              }
              commands.push(call);
              if (call.procedure === "forgeGetPrDetails") await detailGate.promise;
              await r.continue();
            });
            const button = (name) =>
              ["Summary", "Timeline", "Changes"].includes(name)
                ? page.getByRole("tab", { name: new RegExp("^" + name + "(?: |$)", "u") })
                : page.getByRole("button", { name, exact: true }).first();
            const press = async (name) => {
              const control = button(name);
              await control.waitFor();
              const rect = await control.boundingBox();
              assert.ok(
                rect &&
                  rect.width > 0 &&
                  rect.height > 0 &&
                  rect.x >= 0 &&
                  rect.x + rect.width <= width + 0.01,
                name,
              );
              const x = rect.x + rect.width / 2,
                y = rect.y + rect.height / 2;
              if (phone) await page.touchscreen.tap(x, y);
              else await page.mouse.click(x, y);
            };
            const responseFor = (op) =>
              page.waitForResponse(
                (r) =>
                  new URL(r.url()).pathname === "/api/git/call" &&
                  r.request().postDataJSON().procedure === op,
              );
            await page.goto(pair());
            if (phone) await press("More");
            const read = responseFor("ghListPullRequests");
            await press("Pull requests");
            const list = await read;
            assert.equal(list.status(), 200);
            const entry = (await list.json()).result.pullRequests[0];
            assert.equal(entry.pr.title, "Keep garden notes with the project");
            assert.equal(entry.pr.number, 7);
            const detail = responseFor("forgeGetPrDetails");
            const files = responseFor("forgeGetPrFiles");
            const diff = responseFor("forgeGetPrDiff");
            await press(title);
            try {
              await loading.waitFor();
              assert.ok(
                !(await page.locator(".semantic-text").first().innerText()).includes(
                  "No activity yet.",
                ),
              );
            } finally {
              detailGate.resolve();
            }
            for (const response of await Promise.all([detail, files, diff])) {
              assert.equal(response.status(), 200);
              const payload = response.request().postDataJSON().payload;
              assert.equal(payload.forgeAccount.login, "viewer");
              assert.equal(payload.forgeRepository, "example/garden");
              assert.equal(payload.prNumber, 7);
              assert.deepEqual(
                payload.projectLocation,
                list.request().postDataJSON().payload.projectLocation,
              );
            }
            await uiText(page, "Please keep the current wording.");
            assert.equal(await loading.count(), 0);
            await page.getByRole("tablist", { name: "Pull request sections" }).waitFor();
            assert.equal(await button("Summary").getAttribute("aria-selected"), "true");
            await press("Changes");
            assert.equal(await button("Changes").getAttribute("aria-selected"), "true");
            await uiText(page, "+Project notes");
            await uiText(page, "+Use the worktree selected in the draft.");
            await uiText(page, "-fixture data");
            await press("Split view");
            await uiText(page, "-fixture data");
            await uiText(page, "+Project notes");
            assert.equal(await button("Split view").getAttribute("aria-pressed"), "true");
            await press("Unified view");
            assert.equal(await button("Unified view").getAttribute("aria-pressed"), "true");
            await press("Timeline");
            await uiText(page, "Please keep the current wording.");
            const before = await button("Timeline").boundingBox();
            assert.ok(before);
            if (phone) {
              assert.equal(before.height, 40);
              assert.ok(before.y >= 844 - 56);
              assert.equal((await button("Merge").boundingBox()).height, 44);
              assert.equal(await button("More merge options").count(), 0);
            }
            await press("Change order");
            await page
              .locator('button[aria-label="Change order"][aria-description="Newest first"]')
              .waitFor();
            await press("Filter timeline");
            await press("Commits");
            await uiText(page, "Nothing matches this filter.");
            await press("Filter timeline");
            await press("Reviews & comments");
            await uiText(page, "Please keep the current wording.");
            assert.deepEqual(await button("Timeline").boundingBox(), before);
            await press("Summary");
            await uiText(page, "documentation");
            assert.equal(commands.filter((c) => c.procedure === "forgeGetPrDiff").length, 1);
            assert.deepEqual(failures, []);
            assert.deepEqual(writes, []);
            const seen = (await readFile(join(dir, "review-tools/calls"), "utf8")).split("\n");
            for (const step of ["list", "files", "details", "patch"])
              assert.ok(seen.includes(step), step);
            assert.ok(!seen.includes("mutation-blocked"));
          } finally {
            await browser.close();
          }
        },
        { seedAgent: true, seedTools: true, seedReview: true },
      );
    },
  );
