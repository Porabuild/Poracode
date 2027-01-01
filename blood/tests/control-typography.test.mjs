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

await test("only an absent or shorthand-only reference may skip the comparison", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "poracode-typography-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = ["ref.png", "after.png"].map((file) => join(dir, file));
  const [ref, after] = ["ref", "after"].map((name) => join(dir, name + ".layout.json"));
  await assert.rejects(inspectTypography(files, true), /recapture/u);
  // Present but unusable evidence is never mistaken for a missing file.
  const unusable = ["null", "false", "0", '""', "{}", "[null]", "[]", '[{"text":"a"}]'];
  for (const body of [...unusable, JSON.stringify([{ ...base, font: "12px Geist" }])]) {
    await writeFile(ref, body);
    await assert.rejects(inspectTypography(files), /recapture/u, "reference " + body);
  }
  await rm(ref);
  for (const body of unusable.slice(0, 5)) {
    await writeFile(after, body);
    await assert.rejects(inspectTypography(files), /recapture/u, "candidate " + body);
  }
  for (const body of ["{}", "[null]", "[1]"]) {
    await writeFile(ref, body);
    await writeFile(after, JSON.stringify([base]));
    await assert.rejects(inspectTypography(files), /recapture/u, "pair " + body);
  }
});

await test("unreadable evidence fields fail instead of disabling their check", () => {
  for (const broken of [
    { text: 5 },
    { fontStyle: "  " },
    { fontStyle: 1 },
    { renderedFamily: "  " },
    { fontSize: 0 },
    { fontWeight: -400 },
    { lineHeight: "18px" },
    { lineHeight: 0 },
    { lineHeight: -18 },
    { w: null },
    { h: null },
  ])
    assert.throws(
      () => compareTypography([base], [{ ...base, ...broken }]),
      /recapture/u,
      JSON.stringify(broken),
    );
});

await test("text painted beside an empty reference fails", () => {
  const report = compareTypography([], [{ ...base, text: "Something went wrong" }]);
  assert.equal(report.status, 2);
  assert.deepEqual(
    report.findings.map((f) => [f.kind, f.text]),
    [["no_matched_text", "Something went wrong"]],
  );
  assert.equal(compareTypography([], [{ ...base, visible: false }]).status, 0);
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

// The real hook and theme table, with only the generated ABI stubbed.
async function wasmHook(t, viewport = { innerWidth: 400, innerHeight: 300 }) {
  const dir = await mkdtemp(join(tmpdir(), "poracode-text-layout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ["text-layout.js", "themes.js"])
    await copyFile(
      new URL("../packages/app_web/browser/" + name, import.meta.url),
      join(dir, name),
    );
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  await writeFile(
    join(dir, "abi.js"),
    "export const STRIDE={run:64};export const RUN={sizeMilli:0,align:2,clip:4};" +
      "export const RUN_BANDED=8;export const RUN_CLIP_INDEX=64;",
  );
  globalThis.window = { ...viewport };
  t.after(() => delete globalThis.window);
  const { observeTextLayout } = await import(pathToFileURL(join(dir, "text-layout.js")));
  return observeTextLayout();
}

const wasmRun = {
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
// Every run records a 20px line pitch in its banded clip lane.
function wasmFrame(memory, runs) {
  const view = new DataView(memory.buffer);
  runs.forEach((_, i) => {
    view.setUint16(i * 64, 832, true);
    view.setUint8(i * 64 + 2, 8 | 64);
    view.setUint32(i * 64 + 8, 320 << 19, true);
  });
  return { runs, runBytes: new Uint8Array(memory.buffer, 0, runs.length * 64) };
}

await test("the Wasm layout hook keeps line pitch when memory grows before the frame callback", async (t) => {
  const hook = await wasmHook(t);
  const memory = new WebAssembly.Memory({ initial: 1 });
  const ui = { step: () => wasmFrame(memory, [wasmRun]) };
  hook.onStart({ ui });
  const frame = ui.step();
  memory.grow(1);
  assert.equal(frame.runBytes.byteLength, 0);
  hook.onFrame(frame);
  const [row] = window.__bloodTextLayout();
  assert.equal(row.lineHeight, 20);
  assert.equal(row.fontFamily, "Geist,system-ui,sans-serif");
  assert.equal(row.fontWeight, 400);
});

await test("a re-entrant redraw cannot restore the older Wasm frame", async (t) => {
  const hook = await wasmHook(t);
  const memory = new WebAssembly.Memory({ initial: 1 });
  const ui = { step: (text) => wasmFrame(memory, [{ ...wasmRun, text }]) };
  hook.onStart({ ui });
  const outer = ui.step("older");
  const inner = ui.step("newer");
  hook.onFrame(inner);
  hook.onFrame(outer);
  assert.deepEqual(
    window.__bloodTextLayout().map((row) => row.text),
    ["newer"],
  );
});

await test("the Wasm layout reports face styles and only runs inside clip and viewport", async (t) => {
  const hook = await wasmHook(t, { innerWidth: 100, innerHeight: 100 });
  const memory = new WebAssembly.Memory({ initial: 1 });
  const runs = [
    { ...wasmRun, text: "italic", face: 30 },
    { ...wasmRun, text: "figures", face: 6 },
    { ...wasmRun, text: "partly clipped", x: 80, bounds: [90, 0, 40, 40] },
    // Run meets clip, and run meets viewport, but not all three together.
    { ...wasmRun, text: "offscreen clip", x: 90, bounds: [105, 0, 20, 40] },
    { ...wasmRun, text: "empty clip", bounds: [1, 2, 0, 20] },
    { ...wasmRun, text: "below", y: 100 },
    { ...wasmRun, text: "transparent", alpha: 0 },
  ];
  const ui = { step: () => wasmFrame(memory, runs) };
  hook.onStart({ ui });
  hook.onFrame(ui.step());
  const rows = window.__bloodTextLayout();
  assert.deepEqual(
    rows.map((row) => row.text),
    ["italic", "figures", "partly clipped"],
  );
  assert.deepEqual([rows[0].fontStyle, rows[0].fontWeight], ["italic", 500]);
  assert.equal(rows[1].tabularNums, true);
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
