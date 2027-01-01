import assert from "node:assert/strict";
import { test } from "node:test";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  compareTypography,
  describeTypographyFinding,
  inspectTypography,
} from "./control-typography.mjs";

const base = {
  text: "hello.txt",
  x: 30,
  y: 18,
  w: 76,
  h: 20,
  fontFamily: "Geist, system-ui",
  renderedFamily: "Geist",
  fontStyle: "normal",
  fontWeight: 500,
  fontSize: 12,
  lineHeight: 18,
  letterSpacing: 0,
  tabularNums: false,
};
for (const [kind, before, after] of [
  ["font_style", { fontStyle: "italic" }, {}],
  ["font_style", {}, { fontStyle: "oblique 12deg" }],
  ["font_family", { renderedFamily: "Menlo" }, { renderedFamily: "Geist Mono" }],
  ["font_family", {}, { renderedFamily: "Inter" }],
  ["font_family", {}, { renderedFamily: "SF Pro" }],
  ["letter_spacing", { text: "EDITOR", letterSpacing: 1.44 }, { text: "editor" }],
  ["font_weight", {}, { fontWeight: 400 }],
  ["font_weight", {}, { fontWeight: 600 }],
  ["font_size", {}, { fontSize: 12.51 }],
  ["line_height", {}, { lineHeight: 16.49 }],
  ["tabular_nums", { text: "12%", tabularNums: true }, { text: "12%" }],
]) {
  await test(kind + " fails for " + JSON.stringify(before) + " vs " + JSON.stringify(after), () => {
    const report = compareTypography([{ ...base, ...before }], [{ ...base, ...after }]);
    assert.equal(report.status, 2);
    assert.deepEqual(
      report.findings.map((f) => f.kind),
      [kind],
    );
    const message = describeTypographyFinding(report.findings[0]);
    assert.ok(
      message.includes(kind) && message.includes("Blood=") && message.includes("reference="),
    );
  });
}

await test("boundaries are inclusive, and missing line pitch is not a zero", () => {
  for (const lineHeight of [19.5, null, undefined]) {
    const result = compareTypography(
      [{ ...base, tabularNums: true, fontStyle: "italic" }],
      [
        {
          ...base,
          fontFamily: "ignored",
          renderedFamily: '"Geist Variable"',
          fontWeight: 599,
          fontSize: 11.5,
          letterSpacing: 0.25,
          lineHeight,
          fontStyle: "oblique",
        },
      ],
    );
    assert.equal(result.status, 0);
    assert.equal(result.matched, 1);
  }
});

await test("nearest repeated rows consume a single slot each, regardless of order or a missing row", () => {
  const ref = [base, { ...base, y: 40, fontWeight: 600 }, { ...base, y: 60, fontWeight: 400 }];
  const after = [
    { ...ref[2], y: 59 },
    { ...ref[1], text: " Hello.txt  " },
    { ...base, fontWeight: 900, visible: false },
  ];
  const report = compareTypography(ref, after);
  assert.equal(report.matched, 2);
  assert.equal(report.status, 0);
  assert.throws(() => compareTypography(ref, [{ ...base, renderedFamily: "" }]), /recapture/u);
});

await test("legacy reference-only kit evidence stays readable, incomplete new evidence fails closed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "poracode-typography-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = ["ref.png", "after.png"].map((file) => join(dir, file));
  const path = join(dir, "ref.layout.json");
  assert.equal(await inspectTypography(files), null);
  await writeFile(path, JSON.stringify([{ font: "12px Geist" }]));
  assert.equal(await inspectTypography(files), null);
  await assert.rejects(inspectTypography(files, true), /recapture/u);
  await writeFile(path, JSON.stringify([base]));
  await assert.rejects(inspectTypography(files), /recapture/u);
});

await test("monospaced digits need no tnum, proportional ones do", () => {
  for (const renderedFamily of ["Menlo", "Geist Mono", "SF Mono", "Consolas", "monospace"]) {
    const row = { ...base, text: "12", renderedFamily };
    assert.equal(compareTypography([{ ...row, tabularNums: true }], [row]).status, 0);
  }
});

await test("evidence sharing no text fails instead of passing empty", () => {
  for (const after of [[], [{ ...base, text: "Something went wrong" }]]) {
    const report = compareTypography([base], after);
    assert.equal(report.status, 2);
    assert.deepEqual(
      report.findings.map((f) => f.kind),
      ["no_matched_text"],
    );
    assert.ok(describeTypographyFinding(report.findings[0]).includes("hello.txt"));
  }
  assert.equal(compareTypography([], []).status, 0);
});

await test("the Wasm layout hook keeps line pitch when memory grows before the frame callback", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "poracode-text-layout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // abi.js and themes.js are generated beside the hook at build time.
  await copyFile(
    new URL("../packages/app_web/browser/text-layout.js", import.meta.url),
    join(dir, "text-layout.js"),
  );
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  await writeFile(
    join(dir, "abi.js"),
    "export const STRIDE={run:64};export const RUN={sizeMilli:0,align:2,clip:4};" +
      "export const RUN_BANDED=8;export const RUN_CLIP_INDEX=64;",
  );
  await writeFile(
    join(dir, "themes.js"),
    'export const resolveFont=(face,size)=>"400 "+size+"px Menlo";',
  );
  globalThis.window = {};
  t.after(() => delete globalThis.window);
  const { observeTextLayout } = await import(pathToFileURL(join(dir, "text-layout.js")));
  const memory = new WebAssembly.Memory({ initial: 1 });
  const view = new DataView(memory.buffer);
  view.setUint16(0, 832, true);
  view.setUint8(2, 8 | 64);
  view.setUint32(8, 320 << 19, true);
  const run = {
    text: "fixture",
    x: 1,
    y: 2,
    w: 30,
    h: 20,
    size: 13,
    face: 0,
    bounds: [0, 0, 0, 0],
    alpha: 255,
    letterSpacing: 0,
    tabularDigits: false,
  };
  const ui = { step: () => ({ runs: [run], runBytes: new Uint8Array(memory.buffer, 0, 64) }) };
  const hook = observeTextLayout();
  hook.onStart({ ui });
  const frame = ui.step();
  memory.grow(1);
  assert.equal(frame.runBytes.byteLength, 0);
  hook.onFrame(frame);
  const [row] = window.__bloodTextLayout();
  assert.equal(row.lineHeight, 20);
  assert.equal(row.fontFamily, "Menlo");
});

await test("a typography finding vetoes the reviewed raster edge before its evidence is read", async () => {
  const { reviewedEdge } = await import("./kit/compare.mjs");
  const review = JSON.parse(await readFile(new URL("./kit/reviewed-edge.json", import.meta.url)));
  const [scene, variant, surface, theme, size, backend] = review.key.split("/");
  const [width, height] = size.split("x").map(Number);
  const job = {
    scene,
    variant,
    surface,
    theme,
    width,
    height,
    backend,
    dpr: 3,
    ref: "/nonexistent/reference.png",
    after: "/nonexistent/blood.png",
  };
  const report = {
    review: {
      status: 2,
      summary: {
        profile: review.profile,
        missing_count: 0,
        extra_count: 1,
        shifted_count: 0,
        tree_findings: [],
        ignored_px: 0,
        boxes: [review.box],
      },
    },
    strict: { status: 0 },
    perceptual: { status: 0, summary: { fg_iou: 0.999 } },
    perceptualExit: 0,
    colors: { colorExit: 0 },
  };
  // Every other precondition holds, so the clean report reaches the PNG digests.
  await assert.rejects(reviewedEdge(job, report), { code: "ENOENT" });
  assert.equal(await reviewedEdge(job, { ...report, typography: { status: 2 } }), null);
});
