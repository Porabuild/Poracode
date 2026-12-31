import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { chooseFolder, registerFolder } from "./project-session.mjs";
import { standalone } from "./host.mjs";
import { makeRepository } from "./git-fixture.mjs";

const button = (page, name) =>
  page.getByRole("button", { name, exact: true, disabled: false }).first();
const tab = (page, name) => page.getByRole("tab", { name, exact: true });
async function hit(page, target) {
  await target.waitFor();
  const box = await target.boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0);
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

async function resize(page, width) {
  await page.setViewportSize({ width, height: 844 });
  // Media-query notification can precede ResizeObserver. Only sample a
  // committed Wasm frame, including at two widths with the same layout.
  await page.waitForFunction(
    (w) =>
      document.documentElement.hasAttribute("data-compact-layout") === w < 768 &&
      document.querySelector("#surface canvas").width === Math.round(w * devicePixelRatio),
    width,
  );
}

function rpc(page, kind) {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/git/call" &&
      response.request().postDataJSON().procedure === kind,
  );
}

async function start(page, host, project) {
  const settings = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/settings",
  );
  await page.goto(host.pair());
  await settings;
  await hit(page, button(page, "Add Project"));
  await chooseFolder(page, "touch");
  await page.getByRole("textbox", { name: "Folder path on the server" }).fill(project);
  await registerFolder(page, project, () =>
    hit(
      page,
      page.getByRole("button", { name: "Add Project", exact: true, disabled: false }).last(),
    ),
  );
  await button(page, "Review changes").waitFor();
}

async function hold(page, target, action) {
  const size = await target.boundingBox();
  const position = { x: size.x + size.width / 2, y: size.y + size.height / 2 };
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [position] });
    await action.waitFor({ timeout: 2200 });
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    assert.ok(await action.isVisible());
  } finally {
    await session.detach();
  }
}

await test("mobile workspace uses a full Git page and a real Files tab, including touch actions and stale-write protection", async () => {
  await standalone(async (host) => {
    const { repository, filename, git } = await makeRepository(host);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        hasTouch: true,
        colorScheme: "dark",
      });
      page.setDefaultTimeout(7500);
      const failures = [],
        commands = [];
      page.on("pageerror", (err) => failures.push(err.name));
      page.on("request", (r) => {
        if (new URL(r.url()).pathname === "/api/git/call")
          commands.push(r.postDataJSON().procedure);
      });
      await start(page, host, repository);
      const draft = page.getByRole("textbox", { name: "Send a message..." });
      await draft.fill("Keep the draft 🪴");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("textbox", { name: "Plan, ask, build…" }).waitFor();
      await hit(page, button(page, "Review changes"));
      await tab(page, "Git").waitFor();
      assert.equal(await tab(page, "Git").getAttribute("aria-selected"), "true");
      assert.equal(await tab(page, "Files").getAttribute("aria-selected"), "false");
      const back = button(page, "Return to app");
      const refresh = button(page, "Refresh");
      const commit = page.getByRole("textbox", { name: "Commit message" });
      const file = button(page, filename);
      for (const control of [back, refresh, file, commit, tab(page, "Files"), tab(page, "Git")])
        await control.waitFor();
      assert.equal(await button(page, "Hide panel").count(), 0);
      assert.equal(await button(page, "Maximize").count(), 0);
      assert.equal(await button(page, "Stage all").count(), 0);
      assert.equal(await button(page, "Stage").count(), 0);
      const bounds = await commit.boundingBox();
      assert.equal(bounds.x, 8);
      assert.ok(Math.abs(bounds.y - 682) < 2 && bounds.height === 40);
      const bottom = await tab(page, "Files").boundingBox();
      assert.equal(bottom.width, 44);
      assert.ok(Math.abs(bottom.y - 790) < 2);
      const get = rpc(page, "getGitDiff");
      await hit(page, file);
      assert.equal((await get).status(), 200);
      await page.waitForFunction(() =>
        document.querySelector(".semantic-text")?.textContent?.includes("Café 🌱"),
      );
      const stage = button(page, "Stage");
      await hold(page, file, stage);
      const change = rpc(page, "gitStage");
      await hit(page, stage);
      assert.equal((await change).status(), 200);
      await button(page, "Staged").waitFor();
      assert.equal(git("diff", "--cached", "--name-only"), filename);
      assert.equal(commands.filter((n) => n === "getGitDiff").length, 1);
      await commit.fill("One\nTwo");
      assert.equal(await commit.inputValue(), "One\nTwo");
      const list = rpc(page, "listProjectTree");
      await hit(page, tab(page, "Files"));
      assert.equal((await list).status(), 200);
      assert.equal(await tab(page, "Files").getAttribute("aria-selected"), "true");
      await button(page, "Search files").waitFor();
      const fetch = rpc(page, "readProjectFile");
      await hit(page, button(page, filename));
      assert.equal((await fetch).status(), 200);
      const editor = page.getByRole("textbox", { name: "Edit file" });
      await editor.waitFor();
      assert.equal(await editor.inputValue(), "# Garden\nCafé 🌱\n");
      await editor.fill("# Garden\nUpdated in Blood\n");
      const originalDocument = await page.evaluate(() => performance.timeOrigin);
      for (const width of [767, 768, 1280, 768, 767, 390]) {
        await resize(page, width);
        assert.equal((await button(page, "Save").boundingBox()).x, width - 55);
        assert.equal(await page.evaluate(() => performance.timeOrigin), originalDocument);
        await editor.waitFor();
        assert.equal(await editor.inputValue(), "# Garden\nUpdated in Blood\n");
      }
      const save = rpc(page, "writeProjectFile");
      await hit(page, button(page, "Save"));
      assert.equal((await save).status(), 200);
      assert.equal(
        await readFile(join(repository, filename), "utf8"),
        "# Garden\nUpdated in Blood\n",
      );
      await editor.fill("Still editing");
      await writeFile(join(repository, filename), "Another editor changed this file\n");
      const stale = rpc(page, "writeProjectFile");
      await hit(page, button(page, "Save"));
      assert.ok(!(await stale).ok());
      await button(page, "Cancel").waitFor();
      await hit(page, button(page, "Cancel"));
      assert.equal(await editor.inputValue(), "Still editing");
      assert.equal(
        await readFile(join(repository, filename), "utf8"),
        "Another editor changed this file\n",
      );
      await hit(page, back);
      await hit(page, button(page, "Discard"));
      await hit(page, tab(page, "Git"));
      await commit.waitFor();
      assert.equal(await commit.inputValue(), "One\nTwo");
      for (const width of [767, 768, 1440, 390]) {
        await resize(page, width);
        if (width < 768) {
          await tab(page, "Git").waitFor();
          assert.equal(await button(page, "Hide panel").count(), 0);
        } else {
          await button(page, "Hide panel").waitFor();
          assert.equal(await tab(page, "Git").count(), 0);
        }
        assert.equal(await commit.inputValue(), "One\nTwo");
        assert.ok(await commit.evaluate((field) => field.matches("textarea[data-commit]")));
        await commit.fill("One\nTwo\nThree");
        await commit.fill("One\nTwo");
      }
      await hit(page, back);
      const prompt = page.getByRole("textbox", { name: "Plan, ask, build…" });
      assert.equal(await prompt.inputValue(), "Keep the draft 🪴");
      assert.deepEqual(failures, []);
    } finally {
      await browser.close();
    }
  });
});

await test("Files actions create, rename, search and delete only inside the active project and require confirmation", async () => {
  await standalone(async (host) => {
    const { repository, filename } = await makeRepository(host);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        hasTouch: true,
        colorScheme: "light",
      });
      page.setDefaultTimeout(7500);
      const failures = [],
        commands = [];
      page.on("pageerror", (err) => failures.push(err.name));
      page.on("request", (r) => {
        if (new URL(r.url()).pathname === "/api/git/call") commands.push(r.postDataJSON());
      });
      const tap = (name) => hit(page, button(page, name));
      const name = page.getByRole("textbox", { name: "Name", exact: true });
      const save = async (procedure, action) => {
        const [res] = await Promise.all([rpc(page, procedure), tap(action)]);
        assert.equal(res.status(), 200, procedure + " status " + res.status());
        return res.json();
      };
      await start(page, host, repository);
      await resize(page, 390);
      await tap("Review changes");
      await hit(page, tab(page, "Files"));
      await button(page, filename).waitFor();
      await tap("Add");
      await tap("New Folder");
      await name.fill("Herbs");
      await save("createProjectEntry", "Create");
      await button(page, "Herbs").waitFor();
      await save("listProjectTree", "Herbs");
      await tap("Add");
      await tap("New File");
      await name.fill("Mint tea.md");
      const note = join(repository, "Herbs", "Mint tea.md");
      await save("createProjectEntry", "Create");
      assert.equal(await readFile(note, "utf8"), "");
      const editor = page.getByRole("textbox", { name: "Edit file" });
      await editor.waitFor();
      await editor.fill("Lemon 🍋\n");
      await save("writeProjectFile", "Save");
      await page.getByRole("button", { name: "Save", disabled: true }).first().waitFor();
      await tap("Return to app");
      const mint = button(page, "Mint tea.md");
      await mint.waitFor();
      await hold(page, mint, button(page, "Rename"));
      await tap("Rename");
      await name.fill("Lemon tea.md");
      await save("renameProjectEntry", "Rename");
      await button(page, "Lemon tea.md").waitFor();
      const lemon = join(repository, "Herbs", "Lemon tea.md");
      await assert.rejects(readFile(note), { code: "ENOENT" });
      assert.equal(await readFile(lemon, "utf8"), "Lemon 🍋\n");
      await save("listProjectTree", "Back");
      await button(page, filename).waitFor();
      await tap("Search files");
      const query = page.getByRole("textbox", { name: "Search files" });
      const [search] = await Promise.all([rpc(page, "searchProjectTree"), query.fill("Lemon")]);
      assert.ok(search.ok());
      const result = button(page, "Lemon tea.md");
      await result.waitFor();
      await hold(page, result, button(page, "Delete"));
      await tap("Delete");
      await tap("Cancel");
      assert.equal(commands.filter((cmd) => cmd.procedure === "deleteProjectEntry").length, 0);
      await hold(page, result, button(page, "Delete"));
      await tap("Delete");
      await save("deleteProjectEntry", "Delete");
      await result.waitFor({ state: "hidden" });
      await assert.rejects(readFile(lemon), { code: "ENOENT" });
      assert.equal(commands.filter((cmd) => cmd.procedure === "deleteProjectEntry").length, 1);
      assert.equal(await readFile(join(repository, filename), "utf8"), "# Garden\nCafé 🌱\n");
      assert.deepEqual(failures, []);
    } finally {
      await browser.close();
    }
  });
});
