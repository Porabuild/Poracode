import { strict as assert } from "node:assert";
import { mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";
import { makeRepository } from "./git-fixture.mjs";
import { chooseFolder, registerFolder } from "./project-session.mjs";

for (const width of [390, 1280])
  await test(
    "the paired folder chooser at " +
      width +
      " cannot register an unavailable folder, restores its parent and selects a search result",
    async () => {
      await standalone(async (host) => {
        const { repository } = await makeRepository(host);
        const lost = join(host.dir, "vanished");
        await mkdir(lost);
        const browser = await chromium.launch();
        try {
          const page = await browser.newPage({
            viewport: { width, height: 844 },
            reducedMotion: "reduce",
            hasTouch: width < 768,
          });
          page.setDefaultTimeout(7500);
          const requests = [];
          const posted = [];
          const errors = [];
          page.on("pageerror", (err) => errors.push(err.name));
          page.on("request", (request) => {
            const pathname = new URL(request.url()).pathname;
            if (pathname === "/api/projects/command") posted.push(request.postDataJSON());
            if (pathname === "/api/git/call") {
              const job = request.postDataJSON();
              if (job.procedure === "browseHostDirectory") requests.push(job.payload.path);
            }
          });
          const button = (name, disabled = false) =>
            page.getByRole("button", { name, exact: true, disabled }).first();
          const press = async (name) => {
            const target = button(name);
            await target.waitFor();
            const box = await target.boundingBox();
            assert.ok(
              box &&
                box.width > 0 &&
                box.height > 0 &&
                box.x >= 0 &&
                box.x + box.width <= width + 0.01 &&
                box.y >= 0 &&
                box.y + box.height <= 844.01,
              name,
            );
            const x = box.x + box.width / 2,
              y = box.y + box.height / 2;
            if (width < 768) await page.touchscreen.tap(x, y);
            else await page.mouse.click(x, y);
          };
          const open = async () => {
            if (width < 768) await press("More");
            await press("Add Project");
            await page
              .getByRole(width < 768 ? "button" : "menuitem", {
                name: "Add remote connection",
                exact: true,
              })
              .waitFor();
            for (const label of ["Clone a repository", "New project"])
              assert.equal(
                await page
                  .getByRole("button", { name: label, exact: true })
                  .or(page.getByRole("menuitem", { name: label, exact: true }))
                  .count(),
                0,
              );
            await chooseFolder(page, width < 768 ? "touch" : "mouse");
            await button("garden").waitFor();
            await button("Use this folder").waitFor();
          };
          await page.goto(host.link);
          await button("New thread").waitFor();
          assert.equal(await page.getByRole("dialog").count(), 0);
          assert.deepEqual(requests, []);
          await open();
          assert.deepEqual(requests, [""]);
          await press("Cancel");
          await button("New thread").waitFor();
          assert.deepEqual(posted, []);
          await open();
          const search = page.getByRole("textbox", { name: "Search this folder", exact: true });
          await search.fill("vanish");
          await button("garden").waitFor({ state: "detached" });
          await button("vanished").waitFor();
          await rmdir(lost);
          await press("vanished");
          await button("Retry").waitFor();
          await button("Use this folder", true).waitFor();
          assert.equal(requests.at(-1), lost);
          assert.deepEqual(posted, []);
          await press("Up one level");
          await button("garden").waitFor();
          await button("Use this folder").waitFor();
          assert.equal(requests.at(-1), host.dir);
          await search.fill("GARDEN");
          await button("garden").waitFor();
          await search.press("Enter");
          await button("garden").waitFor({ state: "detached" });
          await button("Use this folder").waitFor();
          assert.equal(await search.inputValue(), "");
          assert.deepEqual(requests, ["", "", lost, host.dir, repository]);
          await registerFolder(page, repository, () => press("Use this folder"));
          assert.deepEqual(posted, [{ kind: "add-existing", path: repository }]);
          assert.deepEqual(errors, []);
        } finally {
          await browser.close();
        }
      });
    },
  );
