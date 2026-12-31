import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { session, key } from "./settings-session.mjs";
import { DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY } from "../packages/app_web/browser/font-access.js";
import { releaseStorage } from "../packages/app_web/browser/releases.js";

const current = JSON.parse(
  await readFile(new URL("../../package.json", import.meta.url), "utf8"),
).version;

async function scrollSettings(page, end = true) {
  const size = page.viewportSize();
  await page.mouse.move(size.width * 0.68, size.height * 0.72);
  await page.mouse.wheel(0, end ? 2400 : -2400);
}

await test("device controls persist across restart, follow storage events and preserve unrelated fields", async () => {
  await session(async ({ page, link, pair, target, press, stored }) => {
    await page.addInitScript(
      ([k, dismissal]) => {
        // The desktop font prompt otherwise covers the Word wrap switch.
        localStorage.setItem(dismissal, "dismissed");
        if (!localStorage.getItem(k))
          localStorage.setItem(k, JSON.stringify({ chatWidth: "wide", unknownFuture: { a: 42 } }));
      },
      [key, DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY],
    );
    await page.goto(link);
    await press("Settings");
    await press("Appearance");
    await target("Light").waitFor();
    await scrollSettings(page);
    await press("Word wrap", "switch");
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k)).codeWordWrap === true,
      key,
    );
    await scrollSettings(page, false);
    await press("Light");
    await page.waitForFunction(() => document.documentElement.classList.contains("light"));
    await scrollSettings(page);
    await press("13px");
    const firstOption = target("8px", "option");
    await firstOption.waitFor();
    const item = await firstOption.boundingBox();
    assert.ok(item);
    await page.mouse.move(item.x + item.width / 2, item.y + item.height / 2);
    await page.mouse.wheel(0, 200);
    await press("14px", "option");
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k)).guiChatFontSize === 14,
      key,
    );
    const { workspaces, ...saved } = await stored();
    assert.deepEqual(
      workspaces.map((w) => [w.name, w.icon]),
      [
        ["Work", "briefcase"],
        ["Side Hustle", "rocket"],
      ],
    );
    assert.deepEqual(saved, {
      chatWidth: "wide",
      unknownFuture: { a: 42 },
      codeWordWrap: true,
      themeMode: "light",
      guiChatFontSize: 14,
    });
    await press("General");
    await press("Language");
    await press("Deutsch");
    await page.waitForFunction(() => document.documentElement.lang === "de");
    assert.equal((await stored()).locale, "de");
    await page.goto(new URL("/index.html", link).href);
    await page.goto(pair());
    await page.waitForFunction(
      () =>
        document.documentElement.lang === "de" &&
        document.documentElement.classList.contains("light"),
    );
    const tab = await page.context().newPage();
    try {
      await tab.goto(new URL("/index.html", link).href);
      await tab.evaluate((k) => {
        const doc = JSON.parse(localStorage.getItem(k));
        localStorage.setItem(
          k,
          JSON.stringify({ ...doc, locale: "en", themeMode: "dark", codeWordWrap: false }),
        );
      }, key);
      await page.waitForFunction(
        () =>
          document.documentElement.lang === "en" &&
          document.documentElement.classList.contains("dark"),
      );
    } finally {
      await tab.close();
    }
    await press("Settings");
    await press("Appearance");
    await target("Light").waitFor();
    await scrollSettings(page);
    await target("Word wrap", "switch").waitFor();
    assert.equal(await target("Word wrap", "switch").getAttribute("aria-checked"), "false");
    assert.deepEqual((await stored()).unknownFuture, { a: 42 });
  });
});

await test("host settings publish only the chosen field and converge on a fresh isolated client", async () => {
  await session(async ({ page, link, pair, press, target, stored }) => {
    const settings = (method) =>
      page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/api/settings" && r.request().method() === method,
      );
    const [initial] = await Promise.all([settings("GET"), page.goto(link)]);
    assert.equal((await initial.json()).settings.searchUseIgnoreFiles, true);
    await press("Settings");
    await press("Search");
    const [saved] = await Promise.all([settings("POST"), press("Use ignore files", "switch")]);
    assert.deepEqual(saved.request().postDataJSON(), { searchUseIgnoreFiles: false });
    assert.equal(saved.status(), 200);
    assert.equal((await saved.json()).settings.searchUseIgnoreFiles, false);
    assert.equal((await stored())?.searchUseIgnoreFiles, undefined);
    await page.goto("about:blank");
    const [fresh] = await Promise.all([settings("GET"), page.goto(pair())]);
    assert.equal((await fresh.json()).settings.searchUseIgnoreFiles, false);
    await press("Settings");
    await press("Search");
    assert.equal(await target("Use ignore files", "switch").getAttribute("aria-checked"), "false");
    const [restored] = await Promise.all([settings("POST"), press("Use ignore files", "switch")]);
    assert.equal((await restored.json()).settings.searchUseIgnoreFiles, true);
  });
});

await test("compact settings drill in and back, and the release dialog acknowledges only when dismissed", async () => {
  await session(async ({ page, link, press, target, visits }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      localStorage.setItem("lightcode-changelog-seen-version", "0.1.0");
      localStorage.setItem("lightcode-changelog-ack-version", "0.1.0");
      localStorage.setItem("lightcode-whatsnew-hidden", "true");
    });
    await page.goto(link);
    await press("More");
    assert.equal(await target("Got it").count(), 0);
    assert.deepEqual(
      await page.evaluate(() =>
        ["changelog-seen-version", "changelog-ack-version", "whatsnew-hidden"].map((k) =>
          localStorage.getItem("poracode-" + k),
        ),
      ),
      ["0.1.0", "0.1.0", "true"],
    );
    await press("Settings");
    await press("Appearance Theme and chat font size");
    await target("Light").waitFor();
    await scrollSettings(page);
    await target("Word wrap", "switch").waitFor();
    assert.equal(await target("General Language, home scope, and shortcuts").count(), 0);
    await press("Return to app");
    await target("Appearance Theme and chat font size").waitFor();
    await press("Desktop Settings Agents, skills, MCP, plugins, usage, and more");
    // The row description is painted text. The picker has a separate
    // accessible name and its current value is the button description.
    await page.evaluate(() => {
      const context = document.getElementById("labels").getContext("2d");
      const paint = context.fillText;
      context.fillText = function (text, ...args) {
        const result = paint.call(this, text, ...args);
        if (text === "Display quotas as amount used or remaining." && this.globalAlpha > 0) {
          this.canvas.dataset.quotaDescription = text;
          this.fillText = paint;
        }
        return result;
      };
    });
    await press("Provider Usage Tracking and display");
    const picker = target("Quota display");
    await picker.waitFor();
    assert.equal(await picker.getAttribute("aria-description"), "Used");
    await page
      .locator('#labels[data-quota-description="Display quotas as amount used or remaining."]')
      .waitFor();
    await press("Quota display");
    await target("Remaining").waitFor();
    await press("Used");
    await picker.waitFor();
    await press("Return to app");
    await target("Profile Identity and usage stats").waitFor();
    await press("Return to app");
    await target("Appearance Theme and chat font size").waitFor();
    await press("Return to app");
    await press("More");
    await press("What's New");
    await target("Got it").waitFor();
    assert.equal(
      await page.evaluate(() => localStorage.getItem("poracode-changelog-ack-version")),
      "0.1.0",
    );
    await press("Got it");
    await page.waitForFunction(
      (version) => localStorage.getItem("poracode-changelog-ack-version") === version,
      current,
    );
    assert.equal(
      await page.evaluate(() => localStorage.getItem("poracode-whatsnew-hidden")),
      "true",
    );
    await press("More");
    await target("Settings").waitFor();
    assert.equal(await target("What's New").count(), 0);
    assert.ok(visits.length >= 2);
  });
});

await test("release history keeps current markers over legacy keys and supports unavailable storage", () => {
  const db = new Map([
    ["lightcode-changelog-seen-version", "1.1.0"],
    ["poracode-changelog-seen-version", "1.2.0"],
    ["lightcode-changelog-cache", "cached"],
  ]);
  const store = releaseStorage({
    getItem: (k) => db.get(k) ?? null,
    setItem: (k, v) => db.set(k, v),
  });
  assert.equal(store.read("seen"), "1.2.0");
  assert.equal(store.read("cache"), "cached");
  assert.equal(db.get("poracode-changelog-cache"), "cached");
  store.save("acknowledged", "1.3.0");
  assert.equal(db.get("poracode-changelog-ack-version"), "1.3.0");
  const blocked = releaseStorage();
  assert.equal(blocked.read("seen"), null);
  assert.doesNotThrow(() => blocked.save("seen", "1.3.0"));
});

await test("device appearance imports an editable copy, exports versioned JSON, and never sends palette data to the owner", async () => {
  await session(async ({ page, link, target, press, stored }) => {
    const writes = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && new URL(r.url()).pathname.includes("settings"))
        writes.push(r.url());
    });
    const theme = {
      version: 1,
      label: "Aegean",
      light: {
        bg: "#fafafa",
        surface: "#f4f4f5",
        fg: "#18181b",
        accent: "#71717a",
        accentFg: "#ffffff",
        border: "#d4d4d8",
      },
      dark: {
        bg: "#101420",
        surface: "#202637",
        fg: "#ffffff",
        accent: "#9adaff",
        accentFg: "#121223",
        border: "#445566",
      },
    };
    await page.goto(link);
    await press("Settings");
    await press("Appearance");
    await target("Standard", "radio").waitFor();
    assert.equal(await target("Standard", "radio").getAttribute("aria-checked"), "true");
    assert.equal(await target("Contrast", "slider").getAttribute("aria-valuenow"), "100");
    await press("Wide", "radio");
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k))?.chatWidth === "wide",
      key,
    );
    assert.equal(await target("Wide", "radio").getAttribute("aria-checked"), "true");
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k))?.chatWidth === "full",
      key,
    );
    assert.equal(await target("Full", "radio").getAttribute("aria-checked"), "true");
    const choose = async (bytes) => {
      const taking = page.waitForEvent("filechooser");
      await press("Import theme");
      const picker = await taking;
      assert.equal(picker.isMultiple(), false);
      await picker.setFiles({ name: "theme.json", mimeType: "application/json", buffer: bytes });
    };
    await choose(Buffer.alloc(32769, 32));
    await page
      .getByText(/Could not import this theme/u)
      .first()
      .waitFor({ state: "attached" });
    assert.equal(await target("Theme name", "textbox").count(), 0);
    assert.equal((await stored()).customThemes, undefined);
    await choose(Buffer.from(JSON.stringify(theme)));
    const name = target("Theme name", "textbox");
    await name.waitFor();
    assert.equal(await name.inputValue(), "Aegean");
    assert.equal((await stored()).customThemes, undefined);
    const exporting = page.waitForEvent("download");
    await press("Export theme");
    const download = await exporting;
    assert.equal(download.suggestedFilename(), "poracode-theme.json");
    const json = JSON.parse(await readFile(await download.path(), "utf8"));
    assert.deepEqual(json, theme);
    await download.delete();
    await press("Save and apply");
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k))?.themePreset === "custom:theme-1",
      key,
    );
    const prefs = await stored();
    assert.deepEqual(prefs.customThemes, [{ ...theme, id: prefs.themePreset }]);
    assert.deepEqual(writes, []);
    const cache = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("poracode.web-blood.boot.v1")),
    );
    assert.deepEqual(cache, { dark: true, compact: false, bg: theme.dark.bg });
    assert.equal(await target("Theme name", "textbox").count(), 0);
    assert.equal(await page.locator("body > input[type=file]").count(), 0);
  });
});

await test("device appearance applies and clears the renderer's width, density, font, contrast and wrapping overrides", async () => {
  await session(async ({ page, link, target, press, stored }) => {
    const initial = {
      chatWidth: "wide",
      uiDensity: "compact",
      interfaceContrast: 130,
      uiFontFamily: "Inter",
      codeFontFamily: "JetBrains Mono",
      codeWordWrap: true,
    };
    await page.addInitScript(
      ([k, config]) => localStorage.setItem(k, JSON.stringify(config)),
      [key, initial],
    );
    await page.goto(link);
    await press("Settings");
    await press("Appearance");
    await target("Light").waitFor();
    const style = () =>
      page.evaluate(() => {
        const root = document.documentElement;
        const take = (name) => root.style.getPropertyValue(name);
        return {
          max: take("--poracode-chat-max-width"),
          shell: take("--poracode-chat-shell-max-width"),
          density: root.dataset.uiDensity,
          wrap: root.dataset.codeWordWrap,
          soft: take("--hairline-soft"),
          ui: take("--poracode-font-sans"),
          code: take("--poracode-font-mono"),
          sans: take("--font-sans"),
          mono: take("--font-mono"),
        };
      });
    const before = await style();
    assert.equal(before.max, "1160px");
    assert.equal(before.shell, "1280px");
    assert.equal(before.density, "compact");
    assert.match(before.soft, /6%/u);
    assert.equal(before.wrap, "on");
    assert.ok(before.ui.includes('"Inter"') && before.sans === before.ui);
    assert.ok(before.code.includes('"JetBrains Mono"') && before.mono === before.code);
    await press("Restore defaults");
    await page.waitForFunction(() => !document.documentElement.dataset.codeWordWrap);
    const reset = await style();
    for (const name of ["max", "shell", "soft", "ui", "code", "mono", "sans"])
      assert.equal(reset[name], "");
    assert.equal(reset.wrap, undefined);
    assert.equal(reset.density, undefined);
    const values = await stored();
    assert.equal(values.uiDensity, "comfortable");
    assert.equal(values.interfaceContrast, 100);
    const updated = {
      ...values,
      chatWidth: "full",
      uiDensity: "spacious",
      interfaceContrast: 80,
      uiFontFamily: "system",
      codeFontFamily: 'Fira "Code"',
    };
    await page.evaluate(
      ([k, value]) => {
        const text = JSON.stringify(value);
        localStorage.setItem(k, text);
        window.dispatchEvent(
          new StorageEvent("storage", { key: k, newValue: text, storageArea: localStorage }),
        );
      },
      [key, updated],
    );
    await page.waitForFunction(() => document.documentElement.dataset.uiDensity === "spacious");
    const next = await style();
    assert.equal(next.max, "100%");
    assert.equal(next.shell, "100%");
    assert.equal(next.density, "spacious");
    assert.match(next.ui, /system-ui/u);
    assert.ok(next.code.includes('"Fira \\22 Code\\22 "'));
    assert.equal(await target("Show more (9)").getAttribute("aria-expanded"), "false");
    await press("Show more (9)");
    assert.equal(await target("Show less").getAttribute("aria-expanded"), "true");
    await press("Show less");
    await scrollSettings(page);
    const font = target("Interface & chat font", "combobox");
    await font.waitFor();
    assert.equal(await font.inputValue(), "System UI");
    assert.equal(await target("Code font", "combobox").inputValue(), 'Fira "Code"');
    assert.equal(
      await page.getByRole("button", { name: "Show font suggestions", exact: true }).count(),
      2,
    );
    await font.focus();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText("Aegean Sans");
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k)).uiFontFamily === "Aegean Sans",
      key,
    );
    assert.equal(await font.inputValue(), "Aegean Sans");
    await font.focus();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText("Pending family");
    await page.keyboard.press("Escape");
    assert.equal((await stored()).uiFontFamily, "Aegean Sans");
    assert.equal(await font.inputValue(), "Aegean Sans");
  });
});

await test("commit language survives a fresh browser client without changing interface language", async () => {
  await session(async ({ page, link, pair, press, stored }) => {
    await page.goto(link);
    await press("Settings");
    await press("General");
    await press("Commit & PR language");
    await press("Deutsch");
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k)).gitTextLanguage === "de",
      key,
    );
    assert.notEqual((await stored()).locale, "de");
    await page.goto(new URL("/index.html", link).href);
    await page.goto(pair());
    await press("Settings");
    await press("General");
    await press("Commit & PR language");
    await press("Match app language");
    await page.waitForFunction(
      (k) => JSON.parse(localStorage.getItem(k)).gitTextLanguage === "match-app",
      key,
    );
  });
});
