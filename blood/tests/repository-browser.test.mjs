import { strict as assert } from "node:assert";
import { test } from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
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

await test("the commit field stays editable across drawer widths and the keyboard commits one multiline message", async () => {
  await standalone(
    async (host) => {
      const { repository, filename, git, base } = await makeRepository(host);
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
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
        const input = page.getByRole("textbox", { name: "Commit message" });
        const commit = button(page, "Commit");
        const generate = button(page, "Generate commit message");
        await generate.waitFor();
        const apple = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
        assert.equal(
          await input.getAttribute("placeholder"),
          apple ? "Commit message (⌘⏎)" : "Commit message (Ctrl+Enter)",
        );
        const entry = await input.boundingBox();
        const submit = await commit.boundingBox();
        const action = await generate.boundingBox();
        assert.equal(entry.height, 38);
        assert.equal(submit.height, 36);
        assert.equal(submit.y - entry.y - entry.height, 4);
        assert.equal(entry.x + entry.width - action.x - action.width, 4);
        assert.ok(action.width === 24 && action.height === 24);
        // The text editor fills the row. Its visible trailing action must
        // still receive pointer-up on the canvas, including in a drawer.
        await page.route("**/api/git/call", async (route) => {
          if (route.request().postDataJSON().procedure === "generateCommitMessage")
            return route.fulfill({ json: { result: { message: "Suggested title" } } });
          return route.continue();
        });
        const point = { x: action.x + action.width / 2, y: action.y + action.height / 2 };
        assert.equal(
          await page.evaluate(
            ({ x, y }) => document.elementFromPoint(x, y) instanceof HTMLTextAreaElement,
            point,
          ),
          false,
        );
        const suggestion = procedure(page, "generateCommitMessage");
        await page.mouse.click(point.x, point.y);
        assert.equal((await suggestion).status(), 200);
        await page.waitForFunction(
          () => document.querySelector("textarea[data-commit]")?.value === "Suggested title",
        );
        assert.deepEqual(
          commands.filter((n) => n === "generateCommitMessage"),
          ["generateCommitMessage"],
        );
        const generatedCalls = commands.length;
        await input.fill("Garden 🌱");
        await input.press("Enter");
        await input.pressSequentially("Details");
        assert.equal(await input.inputValue(), "Garden 🌱\nDetails");
        assert.equal((await input.boundingBox()).height, 58);
        assert.ok(await commit.isEnabled());
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForFunction(
          () => document.querySelector("#surface canvas").width === 1440 * devicePixelRatio,
        );
        await input.waitFor();
        assert.equal(await input.inputValue(), "Garden 🌱\nDetails");
        await input.focus();
        const posted = procedure(page, "gitCommit");
        await input.press(apple ? "Meta+Enter" : "Control+Enter");
        assert.ok((await posted).ok());
        await page.waitForFunction(() =>
          document.querySelector(".semantic-text")?.textContent?.includes("No changes"),
        );
        assert.equal(await input.inputValue(), "");
        assert.equal(git("rev-parse", "HEAD^"), base);
        assert.equal(git("status", "--porcelain"), "");
        assert.equal(git("log", "-1", "--format=%B"), "Garden 🌱\nDetails");
        assert.equal(commands.filter((p) => p === "gitCommit").length, 1);
        assert.ok(!commands.slice(generatedCalls).includes("generateCommitMessage"));
        assert.deepEqual(failures, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true },
  );
});

await test("one real Git patch toggles split and unified without refetching and expands only from matching working tree contents", async () => {
  await standalone(async (host) => {
    const { repository, filename, git } = await makeRepository(host);
    const lines = Array.from({ length: 18 }, (_, i) => "story " + (i + 1));
    const contents = () => lines.join("\n") + "\n";
    await writeFile(join(repository, filename), contents());
    git("add", filename);
    git("commit", "-qm", "Story before review");
    lines[8] = "story nine 🌱";
    await writeFile(join(repository, filename), contents());
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(7500);
      const failures = [],
        commands = [];
      page.on("pageerror", (error) => failures.push(error.name));
      page.on("request", (r) => {
        if (new URL(r.url()).pathname === "/api/git/call")
          commands.push(r.postDataJSON().procedure);
      });
      const first = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/settings");
      await page.goto(host.pair());
      assert.equal((await first).status(), 200);
      await press(page, "Add Project");
      await page.getByRole("textbox", { name: "Folder path on the server" }).fill(repository);
      await press(page, "Add Project");
      const snapshot = procedure(page, "gitProjectSnapshot");
      await press(page, "garden");
      assert.equal((await snapshot).status(), 200);
      await press(page, "Git");
      const diff = procedure(page, "getGitDiff");
      await press(page, filename);
      const text = (await (await diff).json()).result.diff;
      assert.ok(text.includes("+story nine 🌱") && !text.includes(" story 1\n"));
      const spoken = () => page.locator(".semantic-text").first().textContent();
      const contains = (line) =>
        page.waitForFunction(
          (value) => document.querySelector(".semantic-text")?.textContent?.includes(value),
          line,
        );
      await contains("+story nine 🌱");
      assert.ok(!(await spoken()).includes(" story 1\n"));
      await press(page, "Split view");
      await contains("-story 9");
      assert.ok((await spoken()).includes("+story nine 🌱"));
      await press(page, "Unified view");
      await contains("+story nine 🌱");
      assert.equal(commands.filter((n) => n === "getGitDiff").length, 1);
      assert.ok(!commands.includes("getGitFileContent"));
      const sources = procedure(page, "getGitFileContent");
      await press(page, "Expand all");
      const response = await sources;
      assert.equal(response.status(), 200);
      const payload = response.request().postDataJSON().payload;
      assert.equal(payload.filePath, filename);
      assert.equal(payload.staged, false);
      await contains(" story 1\n");
      await contains(" story 18");
      assert.ok((await spoken()).includes("+story nine 🌱"));
      assert.equal(await button(page, "Expand all").count(), 0);
      await press(page, "Split view");
      await contains(" story 1\n");
      assert.equal(commands.filter((n) => n === "getGitFileContent").length, 1);
      assert.deepEqual(failures, []);
      assert.equal(git("diff", "--name-only"), filename);
      assert.equal(git("diff", "--cached", "--name-only"), "");
    } finally {
      await browser.close();
    }
  });
});
