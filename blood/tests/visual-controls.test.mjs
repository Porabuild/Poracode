import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { captureControls } from "./visual-controls.mjs";

await test("the control tree follows the browser's real fixed, transformed and scrolling clips", async (t) => {
  const root = new URL("../../tmp/blood/", import.meta.url);
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(new URL("control-tree-", root));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
  });
  await page.setContent(`<style>
    *{margin:0;padding:0;border:0}
    button{display:block;width:300px;height:44px}
    .scroll{overflow:hidden;height:66px}
    .sheet{position:fixed;left:12px;bottom:8px;width:366px}
    .clip{overflow:hidden;width:20px;height:10px}
  </style>
  <div class="clip">
    <div class="sheet">
      <button>File <span>Attach</span></button>
      <button>Plan</button>
      <div class="scroll"><button>Memory</button><button>Plugins</button><button>MCP Servers</button></div>
    </div>
  </div>
  <div class="clip" style="transform:translateZ(0)">
    <button style="position:fixed;left:0;top:10px">Clipped by transformed parent</button>
  </div>
  <div aria-hidden="true"><button>Hidden</button></div>
  <div inert><button>Inactive</button></div>
  <input aria-label="Private field" value="never export me">`);
  const capture = async (react, base) => {
    await captureControls(page, join(dir, base + ".png"), react);
    const raw = await readFile(join(dir, base + ".raw.json"), "utf8");
    assert.ok(!raw.includes("never export me"));
    return JSON.parse(await readFile(join(dir, base + ".json"), "utf8"));
  };
  const expected = [
    ["File Attach", 12, 682, 300, 44],
    ["Plan", 12, 726, 300, 44],
    ["Memory", 12, 770, 300, 44],
    ["Plugins", 12, 814, 300, 22],
  ];
  const fields = (rows) =>
    rows.filter((el) => el.role === "button").map(({ label, x, y, w, h }) => [label, x, y, w, h]);
  const react = await capture(true, "reference");
  assert.deepEqual(fields(react), expected);
  assert.equal(react.find((e) => e.role === "textbox").label, "Private field");
  await page.evaluate(() => {
    const overlay = document.querySelector(".clip");
    overlay.id = "access-overlay";
    overlay.style.opacity = 0;
  });
  const wasm = await capture(false, "client");
  assert.deepEqual(fields(wasm), expected);
});

await test("the reference retains partially exposed controls and raw evidence behind full-page overlays", async (t) => {
  const root = new URL("../../tmp/blood/", import.meta.url);
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(new URL("overlay-controls-", root));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.setContent(`<style>
    *{margin:0;box-sizing:border-box}
    button{display:block;width:160px;height:40px;border-radius:20px}
    .page{position:fixed;inset:0 auto auto 0;background:#121217;width:300px;height:70px;z-index:2}
    .float{position:fixed;inset:80px auto auto 0;background:rgba(0,0,0,.2);width:300px;height:40px}
  </style>
  <button>Under overlay</button><button>Partially visible</button>
  <button>Under translucent scrim</button><button disabled>Disabled</button>
  <div class="page"><button><span>Return to app</span></button></div><div class="float"></div>`);
  await captureControls(page, join(dir, "reference.png"), true);
  const names = async (file) =>
    JSON.parse(await readFile(join(dir, file), "utf8")).map((x) => x.label);
  assert.deepEqual(await names("reference.json"), [
    "Partially visible",
    "Under translucent scrim",
    "Disabled",
    "Return to app",
  ]);
  assert.deepEqual(await names("reference.raw.json"), [
    "Under overlay",
    "Partially visible",
    "Under translucent scrim",
    "Disabled",
    "Return to app",
  ]);
});
