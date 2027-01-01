import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import {
  captureControls,
  settingsDestination,
  settleReference,
  reachSettingsDestination,
} from "./visual-controls.mjs";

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
      <button><span aria-hidden="true">1</span> Plan</button>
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
  assert.equal(react.find((e) => e.label === "Plan").text, "1 Plan");
  assert.equal(await page.getByRole("button", { name: "Plan", exact: true }).count(), 1);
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

await test("HeroUI native inputs use the visible switch, checkbox and range bounds without exporting form values", async (t) => {
  const root = new URL("../../tmp/blood/", import.meta.url);
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(new URL("wrapped-controls-", root));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
  });
  await page.setContent(`<style>
    *{margin:0;padding:0;border:0}
    .hidden-input {position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
    label,[data-slot=slider-track]{position:absolute;display:block;left:300px;top:80px;width:40px;height:20px}
    [data-slot=slider-track]{top:120px;width:220px}
  </style>
  <label data-slot="switch-content"><span class="hidden-input">
    <input role="switch" type="checkbox" aria-label="Colorful project badges" value="sensitive-value">
  </span></label>
  <div data-slot="slider" role="group" aria-label="Contrast"><div data-slot="slider-track">
    <div data-slot="slider-thumb"><div class="hidden-input"><input type="range" aria-labelledby="range-number" value="99"></div>
        <span id="range-number">99%</span></div>
  </div></div>
  <label data-slot="checkbox-content" style="top:160px;width:416px"><span class="hidden-input">
    <input type="checkbox" value="sensitive-value">
  </span><span>Include changes</span></label>
  <label data-slot="checkbox-content" style="top:830px"><span class="hidden-input">
    <input type="checkbox" aria-label="Hidden check">
  </span></label>
  <label data-slot="switch-content" style="top:830px"><span class="hidden-input"><input role="switch" type="checkbox" aria-label="Hidden"></span></label>`);
  await captureControls(page, join(dir, "visible.png"), true);
  const raw = await readFile(join(dir, "visible.raw.json"), "utf8");
  assert.ok(!raw.includes("sensitive-value") && !raw.includes('"99"'));
  const original = JSON.parse(raw).find(
    (c) => c.role === "checkbox" && c.label === "Include changes",
  );
  assert.ok(original && original.w < 416);
  const painted = JSON.parse(await readFile(join(dir, "visible.json"), "utf8"));
  assert.deepEqual(painted, [
    { role: "switch", label: "Colorful project badges", text: "", x: 300, y: 80, w: 40, h: 20 },
    { role: "slider", label: "Contrast", text: "", x: 300, y: 120, w: 220, h: 20 },
    { role: "checkbox", label: "Include changes", text: "", x: 300, y: 160, w: 416, h: 20 },
  ]);
});

await test("reference settings navigation ignores identically named controls in a covered pane", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <button aria-label="Terminal" onclick="window.clicked='pane'">+</button>
      <div id="wide"><div><label data-poracode-find-scope="settings"><input/></label></div>
        <div><button onclick="window.clicked='wide'">Terminal</button></div>
      </div>
      <div class="m-settings-group"><div class="m-more-list">
        <button onclick="window.clicked='phone'"><span>Terminal</span><span>Fonts and scrolling</span></button>
      </div></div>`);
    for (const compact of [false, true]) {
      await settingsDestination(page, "Terminal", compact).click();
      assert.equal(await page.evaluate(() => window.clicked), compact ? "phone" : "wide");
    }
  } finally {
    await browser.close();
  }
});

await test("reference capture waits for reconnect and development toasts without masking unrelated errors or controls", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(
    '<button>Connected</button><div class="lc-toast"><p>Disconnected</p></div><div class="lc-toast"><p>Connected</p></div><div class="lc-toast"><p>Update error: Update checks are not available in development mode.</p></div>',
  );
  await page.evaluate(() => {
    const [, connection, updater] = document.querySelectorAll(".lc-toast");
    requestAnimationFrame(() => connection.remove());
    setTimeout(() => updater.remove(), 180);
  });
  await settleReference(page);
  assert.deepEqual(await page.locator(".lc-toast").allTextContents(), ["Disconnected"]);
  assert.ok(await page.getByRole("button", { name: "Connected", exact: true }).isVisible());
});

await test("reused settings captures can navigate from a lower section to an upper one in the same canvas", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const viewport = { width: 1280, height: 800 };
  const page = await browser.newPage({ viewport });
  await page.setContent(
    '<input aria-label="Search settings"><main style="width:330px;height:740px"></main>',
  );
  await page.evaluate(() => {
    let first = 48;
    const root = document.querySelector("main");
    const render = () => {
      root.replaceChildren();
      for (let i = first; i < first + 16; i++) {
        const button = document.createElement("button");
        button.ariaLabel = "Section " + i;
        button.textContent = button.ariaLabel;
        button.style.cssText = "display:block;width:300px;height:40px";
        root.append(button);
      }
    };
    root.addEventListener("wheel", (e) => {
      first = Math.max(0, Math.min(48, first + Math.round(e.deltaY / 40)));
      requestAnimationFrame(render);
    });
    render();
  });
  const control = (n) => page.getByRole("button", { name: "Section " + n, exact: true });
  for (const n of [4, 35, 60, 8]) {
    await reachSettingsDestination(page, control(n), viewport);
    assert.ok(await control(n).isVisible());
  }
});

await test("screen-reader summaries stay in the raw export without creating a second visible tooltip owner", async (t) => {
  const dir = await mkdtemp(new URL("../../tmp/blood/tooltip-tree-", import.meta.url));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<style>
    .sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
    [role=button],button{display:block;width:40px;height:36px;margin:0;padding:0}
  </style>
  <div role=button><button aria-label="Show details"><span class="sr-only">36% full</span></button></div>
  <button><span class="sr-only">Accessible only</span></button>
  <div role=button aria-label="Container"><button aria-label="Nested">Run</button></div>`);
  await captureControls(page, join(dir, "owners.png"), true);
  const raw = JSON.parse(await readFile(join(dir, "owners.raw.json"), "utf8"));
  const projected = JSON.parse(await readFile(join(dir, "owners.json"), "utf8"));
  assert.equal(raw.length, 5);
  assert.equal(raw[0].text, "36% full");
  assert.deepEqual(
    projected.map(({ label, text }) => [label, text]),
    [
      ["Show details", ""],
      ["Accessible only", ""],
      ["Container", "Run"],
      ["Nested", "Run"],
    ],
  );
});

await test("resizable separators keep their accessible name, static separators stay out of the control tree", async (t) => {
  const dir = await mkdtemp(new URL("../../tmp/blood/split-tree-", import.meta.url));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<style>button,div[role]{display:block;width:360px;height:10px}</style>
    <div id="access">
     <div role="separator" aria-label="Decorative"></div>
     <div role="separator" aria-label="Resize split" tabindex="0" aria-valuenow="50"
          aria-orientation="horizontal" aria-valuemin="20" aria-valuemax="80"></div>
     <button aria-label="Move panel">Files</button>
     <button aria-label="Switch workspace">Work</button>
     <button aria-label="Details" aria-description="Not painted"></button>
    </div>`);
  for (const reference of [true, false]) {
    await captureControls(page, join(dir, "split.png"), reference);
    const tree = JSON.parse(await readFile(join(dir, "split.json"), "utf8"));
    assert.deepEqual(
      tree.map((item) => [item.role, item.label, item.text]),
      [
        ["separator", "Resize split", ""],
        ["button", "Move panel", "Files"],
        ["button", "Switch workspace", "Work"],
        ["button", "Details", ""],
      ],
    );
    assert.equal(tree[0].w, 360);
    assert.equal(tree[0].h, 10);
  }
});

await test("layout captures rasterized fonts, editor lines, visible values and placeholders without private text", async (t) => {
  const root = new URL("../../tmp/blood/", import.meta.url);
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(new URL("layout-", root));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<style>
    body { font: 14px/20px DefinitelyMissing, monospace }
    input,textarea {font:inherit}
    input::placeholder {font-style: italic}
    h2 {font:600 12px/18px sans-serif;letter-spacing:1.44px}
    [role=tab] {font:italic 500 13px/18px sans-serif}
    .cm-line {font-variant-numeric:tabular-nums}
  </style>
  <div role="tab">hello.txt</div><h2>EDITOR</h2>
  <div class="cm-line">123</div><div class="view-line" aria-hidden="true">let x</div>
  <input value="Find me"><input placeholder="Search files">
  <textarea rows="2">first line
second line
NOT_VISIBLE</textarea>
  <input type="password" value="NEVER"><textarea aria-label="Private key">NEVER</textarea>
  <input autocomplete="one-time-code" value="NEVER">
  <input style="-webkit-text-security:disc" value="NEVER">
  <input hidden value="NEVER"><input style="opacity:0" value="NEVER">
  <input type="checkbox" value="NEVER"><span style="display:none">NEVER</span>`);
  await captureControls(page, join(dir, "react.png"), true);
  const runs = JSON.parse(await readFile(join(dir, "react.layout.json")));
  const byText = (text) => runs.find((r) => r.text === text);
  assert.equal(byText("hello.txt").fontStyle, "italic");
  assert.equal(byText("EDITOR").letterSpacing, 1.44);
  assert.equal(byText("EDITOR").fontWeight, 600);
  assert.equal(byText("123").tabularNums, true);
  assert.equal(byText("let x").lineHeight, 20);
  assert.equal(byText("Search files").fontStyle, "italic");
  for (const text of ["Find me", "first line", "second line", "let x"]) {
    const run = byText(text);
    assert.match(run.fontFamily, /DefinitelyMissing/u);
    assert.ok(run.renderedFamily && !run.renderedFamily.includes("Missing"));
    assert.equal(run.fontSize, 14);
  }
  assert.ok(!byText("NOT_VISIBLE"));
  for (const ext of ["json", "raw.json", "layout.json"])
    assert.doesNotMatch(await readFile(join(dir, "react." + ext), "utf8"), /NEVER/u);
  await page.evaluate(() => {
    window.__bloodTextLayout = () => [
      {
        text: "Canvas",
        x: 2,
        y: 4,
        w: 100,
        h: 18,
        fontSize: 12,
        lineHeight: 18,
        fontFamily: "DefinitelyMissing, monospace",
        fontStyle: "italic",
        fontWeight: 500,
        letterSpacing: 0,
        tabularNums: false,
      },
    ];
  });
  await captureControls(page, join(dir, "wasm.png"), false);
  const wasm = JSON.parse(await readFile(join(dir, "wasm.layout.json")));
  assert.ok(wasm.some((r) => r.text === "first line"));
  assert.equal(
    wasm.find((r) => r.text === "Canvas").renderedFamily,
    byText("let x").renderedFamily,
  );
  assert.equal(await page.evaluate(() => "__visualFontNodes" in window), false);
});

async function fontPage(t, html) {
  const root = new URL("../../tmp/blood/", import.meta.url);
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(new URL("control-fonts-", root));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(html);
  const read = async (name) => JSON.parse(await readFile(join(dir, name + ".layout.json")));
  return { dir, page, read };
}

// Route the capture's CDP session through `intercept` before each command.
function interceptSession(page, intercept) {
  const context = page.context();
  const open = context.newCDPSession.bind(context);
  context.newCDPSession = async (target) => {
    const session = await open(target);
    return {
      send: async (method, params) => {
        await intercept(method);
        return session.send(method, params);
      },
      detach: () => session.detach(),
    };
  };
}

await test("a node detached mid-capture is sampled offscreen, transport errors still throw", async (t) => {
  const { dir, page, read } = await fontPage(
    t,
    `<div id="gone" style="font:italic 14px serif">Vanishing</div><div>Stays</div>`,
  );
  let detached = 0;
  let failure;
  interceptSession(page, async (method) => {
    if (method !== "CSS.getPlatformFontsForNode") return;
    if (failure) throw Error(failure);
    const removed = await page.evaluate(() => {
      const node = document.querySelector("#gone");
      node?.remove();
      return Boolean(node);
    });
    // Lookups run concurrently, so add only after the await.
    if (removed) detached++;
  });
  await captureControls(page, join(dir, "detached.png"), true);
  const runs = await read("detached");
  assert.equal(detached, 1);
  assert.deepEqual(
    runs.map((run) => [run.text, Boolean(run.renderedFamily)]),
    [
      ["Vanishing", true],
      ["Stays", true],
    ],
  );
  failure = "Target closed";
  await assert.rejects(captureControls(page, join(dir, "closed.png"), true), /Target closed/u);
  assert.equal(
    await page.evaluate(() => "__visualFontNodes" in window || "__visualFontSamples" in window),
    false,
  );
});

await test("offscreen textarea scripts do not change the family of a visible line", async (t) => {
  const font = "font:14px/20px Menlo, Consolas, monospace";
  const { dir, page, read } = await fontPage(
    t,
    `<div style="${font}">control</div>
     <textarea rows="1" style="${font};width:600px">plain ascii
${"\u4e2d\u6587".repeat(30)}</textarea>`,
  );
  await captureControls(page, join(dir, "scripts.png"), true);
  const runs = await read("scripts");
  const byText = (text) => runs.find((run) => run.text === text);
  assert.equal(runs.length, 2);
  assert.equal(byText("plain ascii").renderedFamily, byText("control").renderedFamily);
});

await test("the composer draft stays out of the evidence and tree-only captures skip fonts", async (t) => {
  const { dir, page, read } = await fontPage(
    t,
    `<div data-composer-input-anchor><div contenteditable="true"><p>unsent draft</p></div></div>
     <button>Send</button>`,
  );
  await captureControls(page, join(dir, "composer.png"), true);
  assert.deepEqual(
    (await read("composer")).map((run) => run.text),
    ["Send"],
  );
  for (const kind of [".json", ".raw.json", ".layout.json"])
    assert.doesNotMatch(await readFile(join(dir, "composer" + kind), "utf8"), /unsent draft/u);
  interceptSession(page, () => assert.fail("A tree-only capture opened a font session"));
  await captureControls(page, join(dir, "composer.png"), true, { layout: false });
  assert.ok((await readFile(join(dir, "composer.json"), "utf8")).includes("Send"));
  await assert.rejects(read("composer"), { code: "ENOENT" });
});
