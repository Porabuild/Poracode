import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";
import { makeRepository } from "./git-fixture.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true }).first();
async function press(page, name) {
  const widget = page.getByRole("button", { name, exact: true, disabled: false }).first();
  await widget.waitFor();
  assert.ok(await widget.isEnabled());
  await widget.focus();
  await page.keyboard.press("Enter");
}
function procedure(page, name) {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/git/call" &&
      response.request().postDataJSON().procedure === name,
  );
}

await test("Wasm reviews, stages and commits the selected project and hostd reports it clean", async () => {
  await standalone(async (host) => {
    const { repository, filename, git, base } = await makeRepository(host);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(7500);
      const failures = [],
        commands = [];
      page.on("pageerror", (error) => failures.push(error.name));
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/git/call")
          commands.push(request.postDataJSON().procedure);
      });
      const grant = host.pair();
      const session = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/settings",
      );
      await page.goto(grant);
      await session;
      await press(page, "Add Project");
      await page.getByRole("textbox", { name: "Folder path on the server" }).fill(repository);
      await press(page, "Add Project");
      const initial = procedure(page, "gitProjectSnapshot");
      await press(page, "garden");
      assert.equal((await initial).status(), 200);
      await press(page, "Git");
      const file = button(page, filename);
      await file.waitFor();
      const patch = procedure(page, "getGitDiff");
      await press(page, filename);
      const response = await patch;
      assert.equal(response.status(), 200);
      const diff = (await response.json()).result.diff;
      assert.ok(diff.includes("-Original") && diff.includes("+Café 🌱"));
      await page.waitForFunction(() =>
        document.querySelector(".semantic-text")?.textContent?.includes("+Café 🌱"),
      );
      const stage = procedure(page, "gitStage");
      await press(page, "Stage");
      assert.equal((await stage).status(), 200);
      await button(page, "Unstage").waitFor();
      assert.equal(git("diff", "--cached", "--name-only"), filename);
      assert.equal(git("diff", "--name-only"), "");
      const input = page.getByRole("textbox", { name: "Commit message" });
      const commit = button(page, "Commit");
      assert.equal(await commit.isDisabled(), true);
      await input.fill("Garden from the browser");
      assert.equal(await commit.isEnabled(), true);
      const write = procedure(page, "gitCommit");
      await press(page, "Commit");
      assert.equal((await write).status(), 200);
      await page.waitForFunction(() =>
        document.querySelector(".semantic-text")?.textContent?.includes("No changes"),
      );
      assert.equal(await input.inputValue(), "");
      assert.equal(git("log", "-1", "--format=%s"), "Garden from the browser");
      assert.equal(git("rev-parse", "HEAD^"), base);
      assert.equal(git("status", "--porcelain"), "");
      assert.equal(commands.filter((name) => name === "gitStage").length, 1);
      assert.equal(commands.filter((name) => name === "gitCommit").length, 1);
      assert.deepEqual(failures, []);
    } finally {
      await browser.close();
    }
  });
});
