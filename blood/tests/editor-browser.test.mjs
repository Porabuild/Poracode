import { strict as assert } from "node:assert";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import sharp from "sharp";
import { chooseFolder, registerFolder } from "./project-session.mjs";
import { standalone } from "./host.mjs";
import { makeRepository } from "./git-fixture.mjs";

async function openProject(run, width = 1280) {
  await standalone(async (host) => {
    const { repository, filename } = await makeRepository(host);
    const second = "plans.txt";
    await writeFile(join(repository, second), "Next release\n");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({
        viewport: { width, height: 800 },
        reducedMotion: "reduce",
      });
      const errors = [];
      const requests = [];
      page.setDefaultTimeout(7500);
      page.on("pageerror", (error) => errors.push(error.name));
      const proc = (message) =>
        new URL(message.url()).pathname === "/api/git/call" ? message.postDataJSON() : null;
      page.on("request", (r) => {
        const job = proc(r);
        if (job) requests.push(job);
      });
      const reply = (kind, path) =>
        page.waitForResponse((r) => {
          const job = proc(r.request());
          return job?.procedure === kind && (path === undefined || path === job.payload.path);
        });
      const named = (name, role = "button") =>
        page.getByRole(role, { name, exact: true }).filter({ visible: true }).last();
      const press = async (name) => {
        const target = named(name);
        await target.waitFor();
        const b = await target.boundingBox();
        assert.ok(b && b.width > 0 && b.height > 0, name);
        assert.ok(
          b.y + b.height / 2 < page.viewportSize().height &&
            b.x + b.width / 2 < page.viewportSize().width,
          name,
        );
        await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
      };
      const loaded = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/settings");
      await page.goto(host.pair());
      assert.ok((await loaded).ok());
      await press("Add Project");
      await chooseFolder(page, "mouse");
      await named("Folder path on the server", "textbox").fill(repository);
      await registerFolder(page, repository, () => press("Add Project"));
      const prompt = named("Send a message...", "textbox");
      await prompt.fill("Preserve the chat draft");
      await press("Review changes");
      const listed = reply("listProjectTree");
      await press("Files");
      assert.ok((await listed).ok());
      await named(filename).waitFor();
      const editor = named("Edit file", "textbox");
      await run({
        page,
        named,
        press,
        editor,
        prompt,
        reply,
        requests,
        filename,
        second,
        repository,
      });
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });
}

await test("paired editor keeps per-file drafts through fullscreen expansion, tab changes and a dirty return", async () => {
  await openProject(
    async ({
      page,
      named,
      press,
      editor,
      prompt,
      reply,
      requests,
      filename,
      second,
      repository,
    }) => {
      const first = reply("readProjectFile", filename);
      await press(filename);
      assert.ok((await first).ok());
      assert.equal(await editor.inputValue(), "# Garden\nCafé 🌱\n");
      assert.deepEqual(
        await editor.evaluate((field) => {
          const style = getComputedStyle(field);
          return [style.paddingTop, style.lineHeight, style.paddingLeft];
        }),
        ["4px", "20px", "12px"],
      );
      const strip = named("Editor tabs", "tablist");
      await strip.waitFor();
      const firstTab = named(filename, "tab");
      assert.equal(await firstTab.getAttribute("aria-selected"), "true");
      const center = await editor.boundingBox();
      const lastPanel = await named("Hide panel").boundingBox();
      assert.ok(
        center.x >= 350 && center.x + center.width < lastPanel.x,
        "editor is between the sidebar and the prior Files panel",
      );
      await editor.fill("# Draft\nFirst file\n");
      assert.equal(await editor.inputValue(), "# Draft\nFirst file\n");
      await press("Open fullscreen");
      await named("Open fullscreen").waitFor({ state: "hidden" });
      assert.equal(await editor.inputValue(), "# Draft\nFirst file\n");
      await press("Show preview");
      await named("Show source").waitFor();
      assert.equal(await editor.count(), 0);
      await press("Show source");
      assert.equal(await editor.inputValue(), "# Draft\nFirst file\n");
      const next = reply("readProjectFile", second);
      await press(second);
      assert.ok((await next).ok());
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll("textarea")).some((f) => f.value === "Next release\n"),
      );
      await editor.fill("Changed only here\n");
      const saved = reply("writeProjectFile", second);
      const refreshed = reply("gitProjectSnapshot");
      await press("Save");
      assert.ok((await saved).ok());
      // A completed save invalidates the Git snapshot. Drain the new
      // authoritative read before tearing down the isolated owner.
      assert.ok((await refreshed).ok());
      assert.equal(await readFile(join(repository, second), "utf8"), "Changed only here\n");
      assert.equal(await readFile(join(repository, filename), "utf8"), "# Garden\nCafé 🌱\n");
      await press(filename);
      assert.equal(await editor.inputValue(), "# Draft\nFirst file\n");
      await press(second);
      assert.equal(await editor.inputValue(), "Changed only here\n");
      await press("Return to app");
      await press("Cancel");
      await named("Discard").waitFor({ state: "hidden" });
      await press(filename);
      assert.equal(await editor.inputValue(), "# Draft\nFirst file\n");
      await press("Return to app");
      await press("Discard");
      // Returning restores the Files panel. At the same breakpoint as the
      // shell it overlays the center and owns all accessible controls.
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForFunction(
        () => document.querySelector("#surface canvas").width === 1280 * devicePixelRatio,
      );
      await prompt.waitFor({ state: "hidden" });
      await named("Hide panel").waitFor();
      await press("Hide panel");
      await named("Hide panel").waitFor({ state: "hidden" });
      assert.equal(await prompt.inputValue(), "Preserve the chat draft");
      assert.equal(requests.filter((r) => r.procedure === "writeProjectFile").length, 1);
      assert.equal(await readFile(join(repository, filename), "utf8"), "# Garden\nCafé 🌱\n");
      assert.equal(
        await page.evaluate(() => JSON.stringify(localStorage).includes("First file")),
        false,
      );
    },
    1440,
  );
});

await test("the fullscreen tree debounces a real search and keeps the selected file across compact navigation", async () => {
  await openProject(async ({ page, named, press, editor, reply, second }) => {
    const listing = reply("listProjectTree");
    await press("Open fullscreen");
    assert.ok((await listing).ok());
    const search = named("Search files", "textbox");
    const results = reply("searchProjectTree");
    await search.fill("plans");
    const found = await results;
    assert.ok(found.ok());
    assert.equal(found.request().postDataJSON().payload.query, "plans");
    assert.equal(found.request().postDataJSON().payload.limit, 50);
    const opened = reply("readProjectFile", second);
    await press(second);
    assert.ok((await opened).ok());
    assert.equal(await editor.inputValue(), "Next release\n");
    await editor.fill("Stay here");
    await page.setViewportSize({ width: 390, height: 844 });
    await named("Back").waitFor();
    assert.equal(await editor.inputValue(), "Stay here");
    await press("Back");
    await search.waitFor();
    assert.equal(await editor.count(), 0);
    await press(second);
    assert.equal(await editor.inputValue(), "Stay here");
    await press("Back");
    await press("Return to app");
    await press("Discard");
    await named("Files", "tab").waitFor();
  });
});

await test("the center editor keeps the Git review and can stay open with the right panel hidden", async () => {
  await openProject(async ({ page, editor, press, named, reply, filename, prompt }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    // The drawer becomes an inline right panel only after the Wasm host
    // has committed the new viewport. The old button has a different x.
    await page.waitForFunction(
      () => document.querySelector("#surface canvas").width === 1440 * devicePixelRatio,
    );
    assert.ok((await named("Git").boundingBox()).x >= 960);
    await press("Git");
    await named("Stage all").waitFor();
    const read = reply("readProjectFile", filename);
    const changedRow = await named(filename).boundingBox();
    assert.ok(changedRow);
    const openers = await page.getByRole("button", { name: "Open in editor", exact: true }).all();
    const boxes = await Promise.all(openers.map((opener) => opener.boundingBox()));
    const chosen = boxes.find(
      (b) => b && Math.abs(b.y + b.height / 2 - changedRow.y - changedRow.height / 2) < 1,
    );
    assert.ok(chosen);
    await page.mouse.click(chosen.x + chosen.width / 2, chosen.y + chosen.height / 2);
    assert.ok((await read).ok());
    assert.equal(await editor.inputValue(), "# Garden\nCafé 🌱\n");
    const file = await editor.boundingBox();
    const changes = await named("Stage all").boundingBox();
    assert.ok(file.x >= 350 && file.width > 400 && file.x + file.width <= changes.x);
    const fileSearch = named("Search files", "textbox");
    assert.equal(await named("Search files").count(), 0);
    assert.equal(await fileSearch.count(), 0);
    // When the right panel covers part of the editor the live DOM field
    // becomes inert, but the unobscured source must still be painted.
    await page.setViewportSize({ width: 1280, height: 800 });
    await editor.waitFor({ state: "hidden" });
    await named("Stage all").waitFor();
    await page.waitForFunction(
      () => document.querySelector("#surface canvas").width === 1280 * devicePixelRatio,
    );
    const crop = await page.screenshot({ clip: { x: 405, y: 37, width: 144, height: 38 } });
    const values = await sharp(crop).greyscale().raw().toBuffer();
    assert.ok(
      values.filter((v) => v > 42).length > 30,
      "file text is still visible under the drawer scrim",
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await editor.waitFor();
    assert.equal(await editor.inputValue(), "# Garden\nCafé 🌱\n");
    await editor.fill("Changes stay in the middle");
    await press("Hide panel");
    await named("Stage all").waitFor({ state: "hidden" });
    assert.equal(await editor.inputValue(), "Changes stay in the middle");
    const wider = await editor.boundingBox();
    assert.equal(wider.x, file.x);
    assert.equal(wider.width - file.width, 480);
    await press("Git");
    await named("Stage all").waitFor();
    assert.equal(await editor.inputValue(), "Changes stay in the middle");
    await press("Files");
    await fileSearch.waitFor();
    assert.ok((await fileSearch.boundingBox()).x >= file.x + file.width);
    assert.equal(await fileSearch.inputValue(), "");
    assert.equal(await editor.inputValue(), "Changes stay in the middle");
    await press("Git");
    await named("Stage all").waitFor();
    await press("Close editor");
    await press("Cancel");
    await named("Discard").waitFor({ state: "hidden" });
    assert.equal(await editor.inputValue(), "Changes stay in the middle");
    await press("Close editor");
    await press("Discard");
    await editor.waitFor({ state: "hidden" });
    await named("Stage all").waitFor();
    assert.equal(await prompt.inputValue(), "Preserve the chat draft");
  });
});
