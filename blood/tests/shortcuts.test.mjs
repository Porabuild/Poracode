import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { chooseFolder, registerFolder } from "./project-session.mjs";
import { standalone } from "./host.mjs";
import { makeRepository } from "./git-fixture.mjs";

const storage = "poracode.browser.keybindings.v1";
const button = (page, name) =>
  page.getByRole("button", { name, exact: true, disabled: false }).first();
async function connect(browser, host, raw) {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(7500);
  if (raw)
    await page.addInitScript(({ key, raw: contents }) => localStorage.setItem(key, contents), {
      key: storage,
      raw,
    });
  const settings = page.waitForResponse(
    (resp) => new URL(resp.url()).pathname === "/api/settings" && resp.ok(),
  );
  await page.goto(host.pair());
  await settings;
  await button(page, "New thread").waitFor();
  return page;
}

await test("Wasm keeps browser shortcut migration local and leaves invalid or future data untouched", async () => {
  await standalone(async (host) => {
    const browser = await chromium.launch();
    try {
      const legacy = {
        command: "thread.search.open",
        key: "Ctrl+Alt+G",
        mac: "Meta+Alt+G",
        windows: "Ctrl+Shift+G",
        linux: "Ctrl+Alt+Shift+G",
        when: "hasProject",
        args: { source: "custom" },
      };
      const unrelated = { command: "settings.open", key: "Ctrl+Alt+," };
      const doc = {
        version: 1,
        keybindings: [legacy, { command: "thread.search.open" }, unrelated],
      };
      const migrated = await connect(browser, host, JSON.stringify(doc));
      const actual = await migrated.evaluate((k) => JSON.parse(localStorage.getItem(k)), storage);
      assert.deepEqual(actual, {
        version: 1,
        keybindings: [
          { ...legacy, command: "palette.open" },
          { command: "palette.open" },
          unrelated,
        ],
      });
      await migrated.close();
      for (const text of [
        '{"version":2,"keybindings":[{"command":"thread.search.open"}]}',
        "{ not valid json",
      ]) {
        const page = await connect(browser, host, text);
        assert.equal(await page.evaluate((k) => localStorage.getItem(k), storage), text);
        const mod = await page.evaluate(() =>
          document.documentElement.dataset.mobilePlatform === "macos" ? "Meta" : "Control",
        );
        await page.keyboard.press(mod + "+k");
        await page
          .getByRole("textbox", {
            name: "Search threads, commands, settings, and files…",
            exact: true,
          })
          .waitFor();
        await page.close();
      }
    } finally {
      await browser.close();
    }
  });
});

await test("desktop PWA uses the saved chord, respects input focus and dispatches the same editor save command", async () => {
  await standalone(async (host) => {
    const { repository, filename } = await makeRepository(host);
    const browser = await chromium.launch();
    try {
      const doc = {
        version: 1,
        keybindings: [
          { command: "files.toggle", key: "Ctrl+Shift+J", when: "hasProject && !inputFocus" },
          { command: "editor.save", key: "Ctrl+Alt+S", when: "editorFocus" },
          { command: "palette.open", key: "Ctrl+Shift+K" },
        ],
      };
      const page = await connect(browser, host, JSON.stringify(doc));
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.name));
      await button(page, "Add Project").focus();
      await page.keyboard.press("Enter");
      await chooseFolder(page);
      await page.getByRole("textbox", { name: "Folder path on the server" }).fill(repository);
      await page
        .getByRole("button", { name: "Add Project", disabled: false, exact: true })
        .last()
        .focus();
      await registerFolder(page, repository, () => page.keyboard.press("Enter"));
      await button(page, "Review changes").waitFor();
      await page.getByRole("textbox", { name: "Send a message..." }).focus();
      await page.keyboard.press("Control+Shift+j");
      assert.equal(await button(page, "Hide panel").count(), 0);
      await button(page, "Review changes").focus();
      await page.keyboard.press("Control+Shift+e");
      assert.equal(await button(page, "Hide panel").count(), 0);
      await page.keyboard.press("Control+Shift+j");
      await button(page, filename).waitFor();
      await button(page, filename).focus();
      await page.keyboard.press("Enter");
      const editor = page.getByRole("textbox", { name: "Edit file" });
      await editor.fill("Saved by an authored shortcut");
      const saved = page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === "/api/git/call" &&
          r.request().postDataJSON().procedure === "writeProjectFile",
      );
      await page.keyboard.press("Control+Alt+s");
      assert.ok((await saved).ok());
      assert.equal(await editor.inputValue(), "Saved by an authored shortcut");
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });
});
