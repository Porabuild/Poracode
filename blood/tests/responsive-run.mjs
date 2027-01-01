// Live responsive checker: a breakpoint sweep plus resizes of one live page.
// Run through scripts/visual_parity.py --verify-responsive.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import sharp from "sharp";
import { repo } from "./host.mjs";
import { liveApp, locate, requireBuilds, settle, stableFrame } from "./live-app.mjs";
import { SCENES, SCENE_NAMES, THREAD, openThread } from "./live-scenes.mjs";
import { contactGrid, uidiffJson, uidiffVersion } from "./live-report.mjs";
import {
  HEADER_BAND,
  INSPECT_GATES,
  RESIZE_CHAIN,
  VIEWPORTS,
  boundsFindings,
  clippedFindings,
  exitCode,
  flatFill,
  inspectFindings,
  isCompact,
  layoutFindings,
  modalFillFindings,
  overflowFindings,
  overlapFindings,
  parseSize,
  primaryFindings,
  revealed,
  scrollCandidate,
  staleFindings,
  summarize,
} from "./responsive-check.mjs";
import { captureControls } from "./visual-controls.mjs";

const request = JSON.parse(process.argv[2] ?? "{}");
const scenes = request.scenes?.length ? request.scenes : SCENE_NAMES;
const themes = request.themes?.length ? request.themes : ["dark", "light"];
const viewports = request.sizes?.length
  ? VIEWPORTS.filter((v) => request.sizes.includes(v.size))
  : VIEWPORTS;
const chain = request.sizes?.length
  ? RESIZE_CHAIN.filter((size) => request.sizes.includes(size))
  : RESIZE_CHAIN;
const out = join(repo, "tmp/pr-shots/blood/responsive");
const SCROLL_STEP = 64;

// Runs in the page: everything the control tree cannot express.
function probePage() {
  const containers = [document.documentElement, document.body];
  for (const el of document.querySelectorAll("body *")) {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) continue;
    if (/^(?:auto|scroll)$/u.test(getComputedStyle(el).overflowX)) containers.push(el);
  }
  const canvases = [...document.querySelectorAll("#surface canvas")].map((canvas, i) => ({
    name: "canvas " + (canvas.id || i),
    width: canvas.width,
    cssWidth: canvas.getBoundingClientRect().width,
    hidden: !canvas.checkVisibility(),
  }));
  const overlay = [
    ...document.querySelectorAll(
      "#access-overlay :is(button, input, select, textarea, a[href], [role])",
    ),
  ].map((el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, w: width, h: height };
  });
  const paintedOutside = (window.__bloodTextLayout?.() ?? [])
    .filter((run) => run.x < innerWidth && (run.x < -0.5 || run.x + run.w > innerWidth + 0.5))
    .slice(0, 5)
    .map((run) => ({ x: run.x, y: run.y, w: run.w }));
  return {
    compactAttribute: document.documentElement.hasAttribute("data-compact-layout"),
    layout: document.documentElement.dataset.poracodeLayout,
    containers: containers.map((el) => ({
      name: el.id ? "#" + el.id : el.tagName.toLowerCase(),
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    })),
    canvases,
    overlay,
    paintedOutside,
  };
}

const sameBox = (a, b) => ["x", "y", "w", "h"].every((key) => Math.abs(a[key] - b[key]) < 0.5);

async function modalSample(file, controls, dpr) {
  const close = controls.find((c) => c.label === "Close");
  if (!close) return null;
  const { data, info } = await sharp(file)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const rgb = (x, y) => {
    const at = (Math.round(y) * info.width + Math.round(x)) * 3;
    return [data[at], data[at + 1], data[at + 2]];
  };
  const far = { x: info.width - 3, y: info.height - 3 };
  return {
    surface: rgb((close.x - 8) * dpr, (close.y + close.h / 2) * dpr),
    corners: [
      { name: "top-left", rgb: rgb(2, 2) },
      { name: "top-right", rgb: rgb(far.x, 2) },
      { name: "bottom-left", rgb: rgb(2, far.y) },
      { name: "bottom-right", rgb: rgb(far.x, far.y) },
    ],
  };
}

async function scrollsIntoView(page, file, { box, control }) {
  if (!scrollCandidate(box)) return false;
  const [x, y, w, h] = box;
  const probe = file.replace(/\.png$/u, "-scrolled.png");
  await page.mouse.move(x + w / 2, y + h / 2);
  // Down for a control cut at the bottom of its list, up for one cut at the top.
  for (const step of [SCROLL_STEP, -SCROLL_STEP]) {
    await page.mouse.wheel(0, step);
    await stableFrame(page);
    await page.screenshot({ path: probe });
    await captureControls(page, probe, false, { layout: false });
    const after = JSON.parse(await readFile(probe.replace(/\.png$/u, ".json"), "utf8"));
    await page.mouse.wheel(0, -step);
    await stableFrame(page);
    for (const suffix of [".png", ".json", ".raw.json"])
      await rm(probe.replace(/\.png$/u, suffix), { force: true });
    const same = (c) => c.role === control.role && c.label === control.label;
    if (after.some((c) => same(c) && revealed(box, c))) return true;
  }
  return false;
}

// Reads the pixel line an edge finding refers to: its outermost row or column.
async function edgeReader(file) {
  const { data, info } = await sharp(file)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return (f) => {
    const horizontal = f.w >= f.h;
    const fixed = horizontal ? (f.y > 0 ? info.height - 1 : 0) : f.x > 0 ? info.width - 1 : 0;
    const from = horizontal ? f.x : f.y;
    const length = horizontal ? f.w : f.h;
    const line = Array.from({ length }, (_, i) => {
      const [x, y] = horizontal ? [from + i, fixed] : [fixed, from + i];
      const at = (y * info.width + x) * 3;
      return [data[at], data[at + 1], data[at + 2]];
    });
    return flatFill(line);
  };
}

async function examine(client, scene, size, dir) {
  const { page, dpr } = client;
  const viewport = parseSize(size);
  await mkdir(dir, { recursive: true });
  const file = join(dir, "blood.png");
  await page.mouse.move(viewport.width - 1, HEADER_BAND + 1);
  await page.waitForTimeout(250);
  await page.screenshot({ path: file });
  await captureControls(page, file, false, { layout: false });
  const json = async (suffix) =>
    JSON.parse(await readFile(file.replace(/\.png$/u, suffix), "utf8"));
  const controls = await json(".json");
  const raw = await json(".raw.json");
  const state = await page.evaluate(probePage);
  for (const control of controls)
    control.layer = state.overlay.some((o) => sameBox(o, control)) ? "overlay" : "base";
  const definition = SCENES[scene];
  const clipped = clippedFindings(controls, viewport);
  const inspected = inspectFindings(
    uidiffJson(["inspect", file, "--json", "--fail-on", "any"]),
    await edgeReader(file),
  );
  const findings = [
    ...overflowFindings(state, viewport, dpr),
    ...boundsFindings(raw, viewport),
    ...clipped,
    ...overlapFindings(controls, viewport),
    ...layoutFindings({ ...state, controls }, viewport, definition),
    ...primaryFindings(
      controls,
      raw,
      definition.primary(isCompact(viewport.width), viewport),
      viewport,
    ),
    ...inspected.findings,
  ];
  if (definition.modal && isCompact(viewport.width)) {
    const sample = await modalSample(file, controls, dpr);
    if (sample) findings.push(...modalFillFindings(sample));
  }
  const advisories = [...inspected.advisories];
  // Scrolling moves the page, so it runs after every check of the capture.
  for (const entry of clipped) {
    if (!(await scrollsIntoView(page, file, entry))) continue;
    findings.splice(findings.indexOf(entry), 1);
    advisories.push({ ...entry, kind: "scroll-edge" });
  }
  for (const message of client.failures.splice(0))
    findings.push({ kind: "page-error", detail: message });
  for (const run of state.paintedOutside)
    advisories.push({ kind: "painted-text-outside", detail: JSON.stringify(run) });
  return { findings, advisories, controls, file };
}

async function reach(client, scene, size, dir) {
  try {
    await SCENES[scene].reach(client.page);
    return await examine(client, scene, size, dir);
  } catch (error) {
    await mkdir(dir, { recursive: true });
    const file = join(dir, "blood.png");
    await client.page.screenshot({ path: file });
    const lines = error.message.split("\n");
    const waiting = lines.find((line) => line.includes("waiting for"));
    const detail = [lines[0], waiting?.trim()].filter(Boolean).join(" ").slice(0, 300);
    return { findings: [{ kind: "unreachable", detail }], advisories: [], controls: [], file };
  }
}

async function record(results, entry, outcome) {
  const { findings, advisories, controls, file } = outcome;
  const result = {
    ...entry,
    controls: controls.length,
    findings,
    advisories,
    screenshot: findings.length ? relative(repo, file) : null,
  };
  results.push(result);
  const title = [entry.mode, entry.scene, entry.theme, entry.viewport + "@" + entry.dpr + "x"];
  console.log((findings.length ? "FAIL " : "pass ") + title.join(" "));
  for (const f of findings.slice(0, 6)) console.log("     " + f.kind + ": " + f.detail);
  if (findings.length > 6) console.log("     … " + (findings.length - 6) + " more in the report");
  // Passing captures are not evidence. Keep the tree small.
  if (!findings.length && !request.keep)
    for (const suffix of [".png", ".json", ".raw.json"])
      await rm(file.replace(/\.png$/u, suffix), { force: true });
}

// The first visit to a seeded thread asks the mock host to reopen its runtime.
// Let that happen once, so every capture sees the same owner state.
async function warmUp(open) {
  const client = await open({ width: 1280, height: 800 });
  await openThread(client.page);
  await locate(client.page, "button", THREAD).waitFor();
  await client.page.waitForTimeout(1500);
  await client.close();
}

// One paired client per theme and pixel ratio, resized between captures.
const clients = new Map();

async function sweep(open, theme, scene, results, baselines) {
  for (const { size, dpr } of viewports) {
    const viewport = parseSize(size);
    const key = theme + "/" + dpr;
    let client = clients.get(key);
    if (client) {
      await client.page.setViewportSize(viewport);
      await client.reset();
    } else {
      client = await open({ ...viewport, dpr, theme });
      clients.set(key, client);
    }
    const dir = join(out, scene, theme, size + "@" + dpr + "x");
    const outcome = await reach(client, scene, size, dir);
    if (!outcome.findings.some((f) => f.kind === "unreachable"))
      baselines.set(size, outcome.controls);
    await record(results, { mode: "sweep", scene, theme, viewport: size, dpr }, outcome);
  }
}

// Resize one live page across the breakpoints and compare each stop with a
// fresh load at that viewport.
async function resize(open, theme, scene, results, baselines) {
  if (chain.length < 2) return;
  const key = theme + "/2";
  let client = clients.get(key);
  if (client) {
    await client.page.setViewportSize(parseSize(chain[0]));
    await client.reset();
  } else {
    client = await open({ ...parseSize(chain[0]), dpr: 2, theme });
    clients.set(key, client);
  }
  const path = [];
  for (const [step, size] of chain.entries()) {
    const viewport = parseSize(size);
    path.push(size);
    const dir = join(out, scene, theme, "resize-" + step + "-" + size);
    let outcome;
    if (step === 0) outcome = await reach(client, scene, size, dir);
    else {
      await client.page.setViewportSize(viewport);
      await client.page.waitForTimeout(200);
      await settle(client);
      outcome = await examine(client, scene, size, dir);
      const fresh = baselines.get(size);
      if (fresh) outcome.findings.push(...staleFindings(fresh, outcome.controls, viewport));
    }
    const entry = { mode: "resize", scene, theme, viewport: size, dpr: 2, path: [...path] };
    await record(results, entry, outcome);
    if (outcome.findings.some((f) => f.kind === "unreachable")) break;
  }
}

await requireBuilds();
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const results = [];
await liveApp(async ({ open }) => {
  await warmUp(open);
  for (const theme of themes)
    for (const scene of scenes) {
      const baselines = new Map();
      await sweep(open, theme, scene, results, baselines);
      await resize(open, theme, scene, results, baselines);
    }
});

const summary = summarize(results);
if (summary.status === "empty") throw Error("No viewport matched the requested sizes");
const failing = results.filter((r) => r.findings.length);
const contact = failing.length
  ? await contactGrid(
      join(out, "responsive-contact.png"),
      failing.map((r) => ({
        file: join(repo, r.screenshot),
        title: [r.mode, r.scene, r.theme, r.viewport].join(" "),
        lines: r.findings.map((f) => f.kind + ": " + f.detail),
      })),
    )
  : null;
const report = join(out, "responsive-report.json");
await writeFile(
  report,
  JSON.stringify(
    {
      schema: 1,
      uidiff: uidiffVersion(),
      scenes,
      themes,
      viewports,
      resizeChain: chain,
      inspectGates: INSPECT_GATES,
      contact: contact && relative(repo, contact),
      summary,
      results,
    },
    null,
    1,
  ) + "\n",
);
console.log(
  "responsive " + summary.status + " " + summary.failed + "/" + summary.checked + " failing",
);
console.log(JSON.stringify(summary.byKind));
console.log("report " + relative(repo, report));
process.exitCode = exitCode(summary);
