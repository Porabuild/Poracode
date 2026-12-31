import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { openWeb, waitForSurface } from "./web.mjs";
import { session } from "./settings-session.mjs";
import { measureFaces, resolveFont, fontGeneration } from "../packages/app_web/browser/themes.js";

const bloodRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function loadUpstreamAtlas() {
  const dir = await mkdtemp(join(tmpdir(), "poraui-atlas-"));
  execFileSync(
    "python3",
    [
      "-c",
      `import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); import build, hero_runtime; (Path(sys.argv[2]) / "atlas.js").write_bytes(hero_runtime.read(build.CACHE, "bindings/blood/gallery/browser/atlas.js"))`,
      join(bloodRoot, "scripts"),
      dir,
    ],
    { encoding: "utf8" },
  );
  const mod = await import(pathToFileURL(join(dir, "atlas.js")).href);
  return { ...mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

await test("centered and RTL multiline text wraps while cap-trimmed controls stay on one baseline", async (t) => {
  const { paintLines, withFonts, cleanup } = await loadUpstreamAtlas();
  t.after(cleanup);
  const render = (text, align, trimCap = false) => {
    const lines = [];
    const ink = {
      measureText(value) {
        return {
          width:
            [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)].length *
            8,
        };
      },
      fillText(...args) {
        lines.push(args);
      },
    };
    paintLines(ink, { text, w: 48, h: 48, size: 13, align, trimCap }, 24, 32, 2);
    return lines;
  };
  for (const align of [0, 1, 2]) {
    assert.deepEqual(render("Alpha beta", align), [
      ["Alpha", 24, 24],
      ["beta", 24, 40],
    ]);
    assert.deepEqual(render("مرحبا بكم", align), [
      ["مرحبا", 24, 24],
      ["بكم", 24, 40],
    ]);
    assert.deepEqual(render("Alpha\nbeta", align), [
      ["Alpha", 24, 24],
      ["beta", 24, 40],
    ]);
    assert.deepEqual(render("Alpha beta", align, true), [["Alpha…", 24, 32]]);
    assert.deepEqual(render("Alpha\nbeta", align, true), [["Alpha…", 24, 32]]);
    assert.deepEqual(render("a👩🏾‍💻bcd efgh", align, true), [["a👩🏾‍💻bcd…", 24, 32]]);
  }
  const resolved = withFonts(
    [
      { face: 1, size: 14, tabularDigits: false },
      { face: 1, size: 14, tabularDigits: true },
      { face: 4, size: 13, tabularDigits: false },
      { face: 23, size: 12, tabularDigits: false },
    ],
    resolveFont,
    fontGeneration(),
  );
  assert.equal(resolved[0].cssFont, "500 14px Geist,system-ui,sans-serif");
  assert.equal(resolved[1].cssFont, "500 14px GeistTabular,system-ui,sans-serif");
  assert.equal(
    resolved[2].cssFont,
    "400 13px GeistMono,ui-monospace,SFMono-Regular,Menlo,monospace",
  );
  assert.equal(resolved[3].cssFont, "400 12px GeistMono,ui-monospace,monospace");
});

await test("the width table follows the active browser font per surface, including live face changes", () => {
  const records = [];
  const port = {
    advances(widths) {
      records.push(widths);
      return true;
    },
  };
  const ink = {
    font: "",
    measureText(text) {
      return {
        width: this.font.includes("Mono")
          ? 60
          : (text === "W" ? 80 : 35) + Number(this.font.slice(0, 3)) / 100,
      };
    },
  };
  assert.ok(measureFaces(port, ink, "Regular", "Mono"));
  assert.equal(records[0].length, 570);
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map((i) => Math.round(records[0][i * 95 + 55] * 100)),
    [84, 85, 86, 87, 60, 83],
  );
  assert.equal(measureFaces(port, ink, "Regular", "Mono"), false);
  assert.ok(measureFaces(port, ink, "Alternate", "Mono"));
  assert.ok(measureFaces(port, ink, "Alternate", "OtherMono"));
  assert.ok(measureFaces({ ...port }, ink, "Alternate", "OtherMono"));
  assert.equal(records.length, 4);
  const retry = { advances: () => false };
  assert.equal(measureFaces(retry, ink, "Regular", "Mono"), false);
  retry.advances = port.advances;
  assert.ok(measureFaces(retry, ink, "Regular", "Mono"));
});

await test("the HeroUI host uses the physical viewport, respects the texture budget and paints without WebGPU", async () => {
  await openWeb(async (browser, endpoint) => {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 4,
      reducedMotion: "reduce",
    });
    await page.addInitScript(() => Object.defineProperty(navigator, "gpu", { value: undefined }));
    await page.goto(endpoint);
    await waitForSurface(page);
    const metrics = await page.evaluate(async () => {
      await document.fonts.load("500 100px GeistTabular");
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.font = "500 100px Geist";
      const ordinary = ctx.measureText("1").width;
      ctx.font = "500 100px GeistTabular";
      const advances = Array.from("0123456789", (digit) => ctx.measureText(digit).width);
      const ref = document.createElement("span");
      ref.style.cssText =
        "position:fixed;left:0;top:0;pointer-events:none;opacity:0;font:500 100px Geist;font-variant-numeric:tabular-nums";
      ref.textContent = "0123456789";
      document.body.append(ref);
      const total = ref.getBoundingClientRect().width;
      ref.remove();
      return { ordinary, advances, total };
    });
    assert.ok(metrics.advances[1] - metrics.ordinary > 15);
    assert.ok(metrics.advances.every((value) => Math.abs(value - metrics.total / 10) < 0.1));
    const sizes = () =>
      page
        .locator("#surface canvas")
        .evaluateAll((nodes) => nodes.map(({ width, height }) => [width, height]));
    assert.deepEqual(await sizes(), Array(4).fill([1560, 3376]));
    assert.equal(
      await page
        .locator("#back, #labels")
        .evaluateAll((nodes) =>
          Math.max(...nodes.map((node) => node.getContext("2d").getImageData(1, 1, 1, 1).data[3])),
        ),
      255,
    );
    const scale = Math.sqrt(8388608 / (1280 * 800));
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "Connect", exact: true }).waitFor();
    assert.deepEqual(
      await sizes(),
      Array(4).fill([Math.round(1280 * scale), Math.round(800 * scale)]),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Other ways to connect" }).waitFor();
    assert.deepEqual(await sizes(), Array(4).fill([1560, 3376]));
    await page.evaluate(() => navigator.serviceWorker.ready);
    const assets = await page.evaluate(async () =>
      (await (await caches.open((await caches.keys())[0])).keys()).map((r) =>
        new URL(r.url).pathname.split("/").at(-1),
      ),
    );
    for (const name of ["atlas.js", "frost.js", "host.js", "render.js", "surface.wasm"])
      assert.ok(assets.includes(name), name);
    await page.close();
  });
});

await test("the setting search input gives the clear target its own hit area and preserves the text origin", async () => {
  await session(async ({ page, link, target, press }) => {
    await page.goto(link);
    await press("Settings");
    const field = target("Search settings", "textbox");
    const geometry = () =>
      field.evaluate((input) => {
        const rect = input.getBoundingClientRect();
        const style = getComputedStyle(input);
        return {
          x: rect.x,
          right: rect.right,
          leftInset: parseFloat(style.paddingLeft),
          rightInset: parseFloat(style.paddingRight),
        };
      });
    const empty = await geometry();
    assert.equal(empty.leftInset, 36);
    await field.fill("Appear");
    const clear = target("Clear text");
    await clear.waitFor();
    const filled = await geometry();
    const button = await clear.boundingBox();
    assert.ok(button && button.width > 0 && button.height > 0);
    assert.equal(filled.leftInset, 0);
    assert.equal(filled.rightInset, 0);
    assert.equal(filled.x, empty.x + empty.leftInset);
    assert.ok(filled.right <= button.x && button.x + button.width <= empty.right);
    await press("Clear text");
    assert.equal(await field.inputValue(), "");
    assert.deepEqual(await geometry(), empty);
    assert.equal(await clear.count(), 0);
    await field.focus();
    await page.keyboard.type("Search");
    await page.keyboard.press("Escape");
    assert.equal(await field.inputValue(), "");
    await target("Appearance").waitFor();
  });
});

await test("modal keyboard focus wraps in both directions and returns after dismissal", async () => {
  await session(async ({ page, link, press, target }) => {
    await page.goto(link);
    await press("Settings");
    await press("Appearance");
    const trigger = target("Create custom theme");
    await trigger.focus();
    await page.keyboard.press("Enter");
    await target("Theme name", "textbox").waitFor();
    const overlay = page.locator("#access-overlay");
    const controls = overlay.locator(
      ":scope > :is(button,input,textarea):not([hidden],[disabled],[aria-hidden=true],[data-offscreen='1'],[tabindex='-1'])",
    );
    assert.ok((await controls.count()) > 2);
    const first = controls.first();
    const last = controls.last();
    await first.focus();
    await page.keyboard.press("Shift+Tab");
    assert.ok(await last.evaluate((button) => button === document.activeElement));
    await page.keyboard.press("Tab");
    assert.ok(await first.evaluate((button) => button === document.activeElement));
    await page.keyboard.press("Escape");
    await target("Theme name", "textbox").waitFor({ state: "detached" });
    assert.ok(await trigger.evaluate((button) => button === document.activeElement));
  });
});

await test("a font that resolves during contract loading cannot send a frame before the semantic tree exists", async () => {
  await openWeb(async (browser, endpoint) => {
    const page = await browser.newPage({ serviceWorkers: "block" });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const hold = Promise.withResolvers();
    const reached = page.waitForRequest("**/artwork.json", { timeout: 7500 });
    await page.route("**/artwork.json", async (route) => {
      await hold.promise;
      await route.continue();
    });
    try {
      await page.goto(endpoint, { waitUntil: "commit" });
      await reached;
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done(true))),
        );
      });
      assert.deepEqual(errors, []);
      assert.equal(await page.locator("#error").textContent(), "");
      hold.resolve();
      await waitForSurface(page);
      assert.ok((await page.locator("#access button").count()) > 0);
      assert.deepEqual(errors, []);
    } finally {
      hold.resolve();
      await page.close();
    }
  });
});

// Proportional labels use pair advances. The monospaced terminal and
// device-specific faces keep their independent width contracts.
await test("browser pair adjustments follow the actual family and weight once per binding", () => {
  const calls = [];
  const measure = {
    font: "",
    measureText(text) {
      const offset = this.font.includes("Second") ? 4 : 2;
      const weight = this.font.startsWith("500 ") ? 1 : 0;
      const width = text === "AV" ? 100 - offset - weight : text.length * 50;
      return { width };
    },
  };
  const port = {
    advances(values) {
      assert.equal(values.length, 570);
      return true;
    },
    pairs(values) {
      calls.push(values);
      return true;
    },
  };
  assert.equal(measureFaces(port, measure, "First", "Mono"), true);
  assert.equal(measureFaces(port, measure, "First", "Mono"), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 45125);
  const position = (65 - 32) * 95 + 86 - 32;
  assert.ok(Math.abs(calls[0][position] + 0.02) < 0.000001);
  assert.ok(Math.abs(calls[0][9025 + position] + 0.03) < 0.000001);
  assert.equal(calls[0][position + 1], 0);
  assert.equal(measureFaces(port, measure, "Second", "Mono"), true);
  assert.ok(Math.abs(calls[1][position] + 0.04) < 0.000001);
});

await test("tabular glyph metrics follow the selected family and retry a rejected table", () => {
  const records = [];
  const port = {
    advances: () => true,
    tabular: (values) => {
      records.push(values);
      return records.length > 1;
    },
  };
  const ink = {
    font: "",
    measureText(text) {
      return { width: this.font.includes("GeistTabular") ? 61.2 : text === "1" ? 40.6 : 64 };
    },
  };
  assert.equal(measureFaces(port, ink, "Geist,system-ui", "Code"), false);
  assert.ok(measureFaces(port, ink, "Geist,system-ui", "Code"));
  assert.equal(measureFaces(port, ink, "Geist,system-ui", "Code"), false);
  assert.ok(measureFaces(port, ink, '"Alternate",Geist,system-ui', "Code"));
  assert.equal(records.length, 3);
  assert.equal(records[1].length, 50);
  assert.ok(records[1].every((value) => Math.abs(value - 0.612) < 1e-6));
  assert.ok(Math.abs(records[2][1] - 0.406) < 1e-6);
  assert.ok(Math.abs(records[2][9] - 0.64) < 1e-6);
});
