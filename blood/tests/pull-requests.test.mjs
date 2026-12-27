import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

await test("pull requests retain one selected owner across compact, rail and full-width layouts", async () => {
  await standalone(
    async ({ pair }) => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          deviceScaleFactor: 3,
          reducedMotion: "reduce",
        });
        page.setDefaultTimeout(7500);
        const failures = [],
          searches = [],
          writes = [];
        page.on("pageerror", (error) => failures.push(error.name));
        await page.route(/^https:/u, (route) => route.abort());
        await page.route("**/api/git/call", (route) => {
          const body = route.request().postDataJSON();
          if (
            body.procedure === "ghListPullRequests" ||
            body.procedure === "forgeListPullRequestsInState"
          )
            searches.push(body);
          if (/^(?:forge|gh)(?!List|Get)/u.test(body.procedure)) {
            writes.push(body.procedure);
            return route.abort();
          }
          return route.continue();
        });
        const responseFor = (procedure) =>
          page.waitForResponse(
            (r) =>
              new URL(r.url()).pathname === "/api/git/call" &&
              r.request().postDataJSON().procedure === procedure,
          );
        const button = (name) =>
          page.getByRole("button", { name, exact: typeof name === "string" }).first();
        const bounds = async (name) => {
          const control = button(name);
          await control.waitFor();
          const b = await control.boundingBox();
          assert.ok(
            b &&
              b.x >= 0 &&
              b.y >= 0 &&
              b.width > 0 &&
              b.height > 0 &&
              b.x + b.width <= page.viewportSize().width + 0.1 &&
              b.y + b.height <= page.viewportSize().height + 0.1,
            name,
          );
          return b;
        };
        const click = async (name) => {
          const b = await bounds(name);
          if (page.viewportSize().width < 768)
            await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
          else await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
        };
        const initial = page.waitForResponse(
          (r) => new URL(r.url()).pathname === "/api/agent-statuses" && r.ok(),
        );
        const env = page.waitForResponse(
          (r) => new URL(r.url()).pathname === "/.well-known/poracode/environment" && r.ok(),
        );
        const [owner] = await Promise.all([env, page.goto(pair()), initial]);
        const { label } = await owner.json();
        assert.equal(label, "Poracode");
        await click("More");
        const listed = responseFor("ghListPullRequests");
        await click("Pull requests");
        const reply = await listed;
        assert.equal(reply.status(), 200);
        assert.deepEqual((await reply.json()).result.pullRequests, []);
        assert.equal(searches.length, 1);
        const controls = await Promise.all(
          ["Filter and sort", "Connections", "Search"].map(bounds),
        );
        for (const ctrl of controls) assert.equal(ctrl.height, 44);
        const [filters, host, search] = controls;
        assert.ok(filters.x + filters.width < host.x && host.x + host.width < search.x);
        assert.ok(Math.abs(host.x + host.width / 2 - 195) < 0.2);
        assert.equal(await button("Connections").getAttribute("aria-description"), label);
        await click("Connections");
        await click(label);
        await button(label).waitFor({ state: "hidden" });
        await click("Search");
        const field = page.getByRole("textbox", {
          name: "Search or paste a pull request link",
          exact: true,
        });
        await field.waitFor();
        await click("Close search");
        await field.waitFor({ state: "hidden" });
        await click("Filter and sort");
        const closed = responseFor("forgeListPullRequestsInState");
        await click("Closed");
        assert.equal((await closed).status(), 200);
        assert.equal(searches[1].payload.state, "closed");
        assert.deepEqual(searches[1].payload.projectLocation, searches[0].payload.projectLocation);
        const resize = (width) => page.setViewportSize({ width, height: 844 });
        await resize(767);
        await button(/^Filter and sort/u).waitFor();
        await resize(768);
        await button("Show sidebar").waitFor();
        assert.equal(await button("Search").count(), 0);
        await resize(889);
        await button("Show sidebar").waitFor();
        await resize(890);
        await button("Hide sidebar").waitFor();
        await resize(768);
        await button("Show sidebar").waitFor();
        await click("Show sidebar");
        await button("Hide sidebar").waitFor();
        await click("Hide sidebar");
        await button("Show sidebar").waitFor();
        // Manual collapse persists at wide widths. Only an automatic
        // collapse reverts when the shell grows back to 890px.
        await resize(1280);
        await button("Show sidebar").waitFor();
        await click("Show sidebar");
        await button("Sort pull requests").waitFor();
        await field.waitFor();
        await click("Sort pull requests");
        await click("Largest");
        await button("Largest").waitFor({ state: "hidden" });
        await click("Return to app");
        await button("Pull requests").waitFor();
        assert.equal(searches.length, 2);
        assert.deepEqual(writes, []);
        assert.deepEqual(failures, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
});
