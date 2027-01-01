// Live responsive checker: a breakpoint sweep plus resizes of one live page.
// Run through scripts/visual_parity.py --verify-responsive.
import { mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import sharp from "sharp";
import { repo } from "./host.mjs";
import { liveApp, locate, requireBuilds, settle, stableFrame } from "./live-app.mjs";
import { SCENES, SCENE_NAMES, THREAD, openThread } from "./live-scenes.mjs";
import { contactGrid, formatUnreachable, uidiffJson, uidiffVersion } from "./live-report.mjs";
import { exitCode, isCompact, summarize } from "./live-rules.mjs";
import {
  HEADER_BAND,
  INSPECT_GATES,
  RESIZE_CHAIN,
  SCROLL_STEPS,
  VIEWPORTS,
  boundsFindings,
  clippedFindings,
  flatStrip,
  inspectFindings,
  layoutFindings,
  modalFillFindings,
  overflowFindings,
  overhangFindings,
  overlapFindings,
  parseSize,
  primaryFindings,
  revealed,
  scrollCandidate,
  staleFindings,
} from "./responsive-check.mjs";
import { captureControls } from "./visual-controls.mjs";

const request = JSON.parse(process.argv[2] ?? "{}");
const scenes = request.scenes?.length ? request.scenes : SCENE_NAMES;
const unknown = scenes.filter((scene) => !SCENE_NAMES.includes(scene));
if (unknown.length) throw Error("Unknown responsive scene: " + unknown.join(", "));
const themes = request.themes?.length ? request.themes : ["dark", "light"];
const viewports = request.sizes?.length
  ? VIEWPORTS.filter((v) => request.sizes.includes(v.size))
  : VIEWPORTS;
const chain = request.sizes?.length
  ? RESIZE_CHAIN.filter((size) => request.sizes.includes(size))
  : RESIZE_CHAIN;
const out = join(repo, "tmp/pr-shots/blood/responsive");

// Runs in the page: everything the control tree cannot express.
function probePage() {
  const containers = [document.documentElement, document.body];
  for (const el of document.querySelectorAll("body *")) {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) continue;
    if (/^(?:auto|scroll)$/u.test(getComputedStyle(el).overflowX)) containers.push(el);
  }
  const canvases = [...document.querySelectorAll("#surface canvas")].map((canvas, i) => {
    const { width, height } = canvas.getBoundingClientRect();
    return {
      name: "canvas " + (canvas.id || i),
      width: canvas.width,
      height: canvas.height,
      cssWidth: width,
      cssHeight: height,
      hidden: !canvas.checkVisibility(),
    };
  });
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

// Decodes a capture once, and only when a rule needs its pixels.
function lazyPixels(file) {
  let image;
  return async () => {
    image ??= sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const { data, info } = await image;
    const rgb = (x, y) => {
      const at = (y * info.width + x) * 3;
      return [data[at], data[at + 1], data[at + 2]];
    };
    return { info, rgb };
  };
}

function modalSample({ info, rgb }, close, dpr) {
  const clamp = (v, size) => Math.min(Math.max(Math.round(v), 0), size - 1);
  const at = (x, y) => rgb(clamp(x, info.width), clamp(y, info.height));
  const far = { x: info.width - 3, y: info.height - 3 };
  return {
    surface: at((close.x - 8) * dpr, (close.y + close.h / 2) * dpr),
    corners: [
      { name: "top-left", rgb: at(2, 2) },
      { name: "top-right", rgb: at(far.x, 2) },
      { name: "bottom-left", rgb: at(2, far.y) },
      { name: "bottom-right", rgb: at(far.x, far.y) },
    ],
  };
}

// Whether wheel scrolling brings a cut control fully into view.
async function scrollsIntoView(page, file, entry, before, viewport) {
  const { box, control, overhang } = entry;
  if (!overhang && !scrollCandidate(box)) return false;
  const [x, y, w, h] = box;
  const probe = file.replace(/\.png$/u, "-scrolled.png");
  const sidecar = (suffix) => probe.replace(/\.png$/u, suffix);
  const same = (c) => c.role === control.role && c.label === control.label;
  // Point at the part of the control that is on screen.
  await page.mouse.move(x + w / 2, Math.min(Math.max(y + h / 2, 1), viewport.height - 1));
  await stableFrame(page);
  const rest = await page.screenshot();
  try {
    for (const step of SCROLL_STEPS) {
      await page.mouse.wheel(0, step);
      await stableFrame(page);
      // Undoing a step that moved nothing would scroll the list away.
      if ((await page.screenshot()).equals(rest)) continue;
      await captureControls(page, probe, false, { layout: false });
      const after = JSON.parse(await readFile(sidecar(overhang ? ".raw.json" : ".json"), "utf8"));
      await page.mouse.wheel(0, -step);
      await stableFrame(page);
      if (after.some((c) => same(c) && revealed(entry, c, before, viewport))) return true;
    }
    return false;
  } finally {
    for (const suffix of [".json", ".raw.json"]) await rm(sidecar(suffix), { force: true });
  }
}

const pageErrors = (client) =>
  client.failures.splice(0).map((detail) => ({ kind: "page-error", detail }));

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
  const compact = isCompact(viewport.width);
  const clipped = clippedFindings(controls, viewport);
  // A control already reported as cut needs no second finding for its edge.
  const overhang = overhangFindings(raw, viewport).filter(
    (o) =>
      !clipped.some(
        (c) =>
          c.control.role === o.control.role &&
          c.control.label === o.control.label &&
          Math.abs(c.box[0] - o.box[0]) <= 1,
      ),
  );
  const pixels = lazyPixels(file);
  const report = uidiffJson(["inspect", file, "--json", "--fail-on", "any"]);
  const edge = report.findings?.some((f) => f.kind === "EDGE_CLIP") ? await pixels() : null;
  const inspected = inspectFindings(
    report,
    edge ? (f) => flatStrip(f, edge.info, ([x, y]) => edge.rgb(x, y)) : undefined,
  );
  const findings = [
    ...overflowFindings(state, viewport, dpr),
    ...boundsFindings(raw, viewport),
    ...clipped,
    ...overhang,
    ...overlapFindings(controls, viewport),
    ...layoutFindings({ ...state, controls }, viewport, definition),
    ...primaryFindings(controls, raw, definition.primary(compact, viewport), viewport),
    ...inspected.findings,
  ];
  const close = controls.find((c) => c.label === "Close");
  if (definition.modal && compact && close)
    findings.push(...modalFillFindings(modalSample(await pixels(), close, dpr)));
  const advisories = [...inspected.advisories];
  // Scrolling moves the page, so it runs after every check of the capture.
  for (const entry of [...clipped, ...overhang]) {
    const before = entry.overhang ? raw : controls;
    if (!(await scrollsIntoView(page, file, entry, before, viewport))) continue;
    findings.splice(findings.indexOf(entry), 1);
    advisories.push({ ...entry, kind: "scroll-edge" });
  }
  findings.push(...pageErrors(client));
  for (const run of state.paintedOutside)
    advisories.push({ kind: "painted-text-outside", detail: JSON.stringify(run) });
  return { findings, advisories, controls, file };
}

async function unreachable(client, error, size, dir) {
  await mkdir(dir, { recursive: true });
  const file = join(dir, "blood.png");
  await client.page.screenshot({ path: file });
  const state = await client.page.evaluate(probePage);
  const findings = [
    { kind: "unreachable", detail: formatUnreachable(error) },
    // A stuck breakpoint is a likely reason a control is not where expected.
    ...layoutFindings({ ...state, controls: [] }, parseSize(size)),
    ...pageErrors(client),
  ];
  return { findings, advisories: [], controls: [], file };
}

// A scene that cannot be reached is a finding about the client. Only the way
// there may time out: a failure while examining is a harness error.
async function reach(client, scene, size, dir) {
  try {
    await SCENES[scene].reach(client.page);
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    return unreachable(client, error, size, dir);
  }
  return examine(client, scene, size, dir);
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
  if (!findings.length && !request.keep) await rm(dirname(file), { recursive: true, force: true });
}

// The first visit to a seeded thread asks the mock host to reopen its runtime.
// Let that happen once, so every capture sees the same owner state.
async function warmUp(open) {
  const client = await open({ width: 1280, height: 800, strictBreakpoint: false });
  try {
    await openThread(client.page);
    await locate(client.page, "button", THREAD).waitFor();
    await client.page.waitForTimeout(1500);
  } catch (error) {
    // The scenes that need the thread report it as unreachable.
    if (error.name !== "TimeoutError") throw error;
  }
  await client.close();
}

// One paired client per pixel ratio of a theme, resized between captures.
async function clientFor(open, pool, theme, dpr, viewport) {
  const pooled = pool.get(dpr);
  if (pooled) {
    await pooled.page.setViewportSize(viewport);
    await pooled.reset();
    return pooled;
  }
  const options = { ...viewport, dpr, theme, captureLayout: true, strictBreakpoint: false };
  const client = await open(options);
  pool.set(dpr, client);
  return client;
}

async function sweep(open, pool, theme, scene, results, baselines) {
  for (const { size, dpr } of viewports) {
    const client = await clientFor(open, pool, theme, dpr, parseSize(size));
    const dir = join(out, scene, theme, size + "@" + dpr + "x");
    const outcome = await reach(client, scene, size, dir);
    if (!outcome.findings.some((f) => f.kind === "unreachable"))
      baselines.set(size, outcome.controls);
    await record(results, { mode: "sweep", scene, theme, viewport: size, dpr }, outcome);
  }
}

// Resize one live page across the breakpoints and compare each stop with a
// fresh load at that viewport.
async function resize(open, pool, theme, scene, results, baselines) {
  if (chain.length < 2) return;
  const client = await clientFor(open, pool, theme, 2, parseSize(chain[0]));
  const path = [];
  for (const [step, size] of chain.entries()) {
    const viewport = parseSize(size);
    path.push(size);
    const dir = join(out, scene, theme, "resize-" + step + "-" + size);
    let outcome;
    if (step === 0) outcome = await reach(client, scene, size, dir);
    else {
      await client.page.setViewportSize(viewport);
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
const uidiff = uidiffVersion();
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const results = [];
await liveApp(async ({ open }) => {
  await warmUp(open);
  for (const theme of themes) {
    const pool = new Map();
    try {
      for (const scene of scenes) {
        const baselines = new Map();
        await sweep(open, pool, theme, scene, results, baselines);
        await resize(open, pool, theme, scene, results, baselines);
      }
    } finally {
      for (const client of pool.values()) await client.close().catch(() => {});
    }
  }
});
// Passing captures removed their own directories. Drop the empty parents too.
for (const scene of scenes) {
  for (const theme of themes) await rmdir(join(out, scene, theme)).catch(() => {});
  await rmdir(join(out, scene)).catch(() => {});
}

const summary = summarize(results.map((r) => r.findings));
if (summary.status === "empty") throw Error("No viewport matched the requested sizes");
const failing = results.filter((r) => r.findings.length);
const sheet = await contactGrid(
  join(out, "responsive-contact.png"),
  failing.map((r) => ({
    file: join(repo, r.screenshot),
    title: [r.mode, r.scene, r.theme, r.viewport].join(" "),
    lines: r.findings.map((f) => f.kind + ": " + f.detail),
  })),
);
const report = join(out, "responsive-report.json");
await writeFile(
  report,
  JSON.stringify(
    {
      schema: 1,
      uidiff,
      scenes,
      themes,
      viewports,
      resizeChain: chain,
      inspectGates: INSPECT_GATES,
      contact: sheet && relative(repo, sheet),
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
