import { strict as assert } from "node:assert";
import test from "node:test";
import {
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

const viewport = { width: 390, height: 844 };
const desktop = { width: 1280, height: 800 };
const control = (label, x, y, w = 100, h = 32, extra = {}) => ({
  role: "button",
  label,
  x,
  y,
  w,
  h,
  ...extra,
});
const kinds = (findings) => findings.map((f) => f.kind);
const metrics = (over = {}) => ({
  containers: [{ name: "body", scrollWidth: 390, clientWidth: 390 }],
  canvases: [{ name: "#back", width: 780, cssWidth: 390, hidden: false }],
  ...over,
});

await test("the matrix covers both sides of the breakpoint and every requested size", () => {
  const sizes = new Set(VIEWPORTS.map((v) => v.size));
  for (const size of ["375x667", "767x844", "768x844", "889x844", "890x844", "1280x480"])
    assert.ok(sizes.has(size), size);
  assert.ok(VIEWPORTS.some((v) => v.dpr === 2));
  assert.deepEqual(RESIZE_CHAIN, [
    "1280x800",
    "768x844",
    "767x844",
    "390x844",
    "890x844",
    "1440x900",
  ]);
  assert.equal(isCompact(767), true);
  assert.equal(isCompact(768), false);
  assert.deepEqual(parseSize("890x844"), { width: 890, height: 844 });
  assert.throws(() => parseSize("890"));
});

await test("horizontal overflow and a canvas left at its old size are reported", () => {
  assert.deepEqual(overflowFindings(metrics(), viewport, 2), []);
  const wide = metrics({ containers: [{ name: "body", scrollWidth: 412, clientWidth: 390 }] });
  assert.deepEqual(kinds(overflowFindings(wide, viewport, 2)), ["horizontal-overflow"]);
  const stale = metrics({
    canvases: [{ name: "#back", width: 2560, cssWidth: 1280, hidden: false }],
  });
  assert.deepEqual(kinds(overflowFindings(stale, viewport, 2)), ["stale-canvas"]);
});

await test("a control that hangs off either side is outside the viewport", () => {
  assert.deepEqual(boundsFindings([control("Fits", 290, 10)], viewport), []);
  assert.deepEqual(
    kinds(boundsFindings([control("Left", -2, 10), control("Right", 300, 10)], viewport)),
    ["outside-viewport", "outside-viewport"],
  );
});

await test("a short control is clipped and names itself for the scroll check", () => {
  const [finding] = clippedFindings([control("Save", 10, 700, 100, 6)], viewport);
  assert.equal(finding.kind, "clipped");
  assert.deepEqual(finding.control, { role: "button", label: "Save" });
  assert.deepEqual(clippedFindings([control("Save", 10, 700)], viewport), []);
});

await test("a short box is a scroll candidate and must grow to pass", () => {
  const cut = [8, 362, 333, 10];
  assert.equal(scrollCandidate(cut), true);
  assert.equal(scrollCandidate([8, 362, 10, 32]), false);
  assert.equal(scrollCandidate([8, 362, 333, 32]), false);
  assert.equal(revealed(cut, { x: 8, y: 300, w: 333, h: 32 }), true);
  assert.equal(revealed(cut, { x: 8, y: 362, w: 333, h: 10 }), false);
  assert.equal(revealed(cut, { x: 400, y: 300, w: 333, h: 32 }), false);
});

await test("partial intersections overlap, nesting and overlay layers do not", () => {
  const a = control("A", 10, 10);
  assert.deepEqual(kinds(overlapFindings([a, control("B", 80, 20)], viewport)), ["overlap"]);
  assert.deepEqual(overlapFindings([a, control("Inside", 20, 15, 40, 20)], viewport), []);
  assert.deepEqual(overlapFindings([a, control("Next", 110, 10)], viewport), []);
  assert.deepEqual(
    overlapFindings([a, control("Menu", 80, 20, 100, 32, { layer: "overlay" })], viewport),
    [],
  );
  assert.deepEqual(overlapFindings([control("Backdrop", 0, 0, 390, 844), a], viewport), []);
});

const layout = (compact, names, over = {}) => ({
  compactAttribute: compact,
  layout: compact ? "mobile-pwa" : "desktop-pwa",
  controls: names.map((name, i) => control(name, 0, i * 40)),
  ...over,
});

await test("breakpoint flips must change the layout and its chrome", () => {
  assert.deepEqual(layoutFindings(layout(true, ["More"]), viewport), []);
  assert.deepEqual(
    layoutFindings(layout(false, ["Hide sidebar"]), desktop, { desktopSidebar: true }),
    [],
  );
  assert.deepEqual(kinds(layoutFindings(layout(false, []), viewport)), [
    "breakpoint",
    "breakpoint",
  ]);
  assert.deepEqual(kinds(layoutFindings(layout(true, ["Hide sidebar"]), viewport)), [
    "docked-sidebar",
  ]);
  assert.deepEqual(
    kinds(layoutFindings(layout(false, ["More"]), desktop, { desktopSidebar: true })),
    ["desktop-chrome-missing"],
  );
});

const composer = { role: "textbox", name: /^Send/u, footer: true, minWidth: 200 };
const field = (x, y, w, h = 40) => ({ role: "textbox", label: "Send a message", x, y, w, h });
const primary = (visible, raw = visible, view = viewport) =>
  kinds(primaryFindings(visible, raw, [composer], view));

await test("the composer must be present, inside, unclipped, wide and under the header", () => {
  assert.deepEqual(primary([field(10, 780, 370)]), []);
  assert.deepEqual(primary([]), ["primary-missing"]);
  assert.deepEqual(primary([field(10, 830, 370)]), ["primary-outside"]);
  assert.deepEqual(primary([field(10, 780, 370, 8)], [field(10, 780, 370)]), ["primary-clipped"]);
  assert.deepEqual(primary([field(10, 780, 120)]), ["content-squeezed"]);
  assert.deepEqual(primary([field(10, 20, 370)]), ["header-collision"]);
});

await test("a field that hosts a button at its end is not clipped", () => {
  const full = field(10, 700, 370, 80);
  const visible = field(10, 700, 320, 80);
  const inline = control("Generate", 332, 700, 46, 60);
  assert.deepEqual(primary([visible, inline], [full, inline]), []);
  assert.deepEqual(primary([visible], [full]), ["primary-clipped"]);
});

await test("a compact dialog surface reaches every corner", () => {
  const corners = (rgb) => [
    { name: "top-left", rgb },
    { name: "bottom-right", rgb },
  ];
  const surface = [20, 20, 24];
  assert.deepEqual(modalFillFindings({ surface, corners: corners([22, 21, 25]) }), []);
  assert.deepEqual(kinds(modalFillFindings({ surface, corners: corners([8, 8, 10]) })), [
    "modal-not-fullscreen",
  ]);
});

await test("layout inspect findings gate and contrast stays advisory", () => {
  const report = {
    findings: [
      ...INSPECT_GATES.map((kind) => ({ kind, x: 0, y: 0, w: 1, h: 1 })),
      { kind: "LOW_CONTRAST", x: 0, y: 0, w: 1, h: 1 },
    ],
  };
  const { findings, advisories } = inspectFindings(report);
  assert.deepEqual(
    kinds(findings),
    INSPECT_GATES.map((kind) => "inspect-" + kind),
  );
  assert.deepEqual(kinds(advisories), ["inspect-LOW_CONTRAST"]);
});

await test("only ink at the edge makes an edge clip gate", () => {
  const run = (length, value) => Array(length).fill([value, value, value]);
  const sheet = [...run(700, 118), ...run(900, 246)];
  assert.equal(flatFill(sheet), true);
  const glyphs = [...run(100, 246), ...[20, 246, 30, 246, 10, 246].map((v) => [v, v, v])];
  assert.equal(flatFill([...glyphs, ...run(100, 246)]), false);
  const report = { findings: [{ kind: "EDGE_CLIP", x: 0, y: 0, w: 1600, h: 2 }] };
  assert.deepEqual(inspectFindings(report, () => true).findings, []);
  assert.deepEqual(kinds(inspectFindings(report, () => false).findings), ["inspect-EDGE_CLIP"]);
});

await test("a resized page must match a fresh load", () => {
  const fresh = [control("Commit", 260, 780)];
  assert.deepEqual(staleFindings(fresh, [control("Commit", 261, 780)], viewport), []);
  assert.ok(
    kinds(staleFindings(fresh, [control("Commit", 600, 780)], viewport)).includes("stale-layout"),
  );
});

await test("any finding exits 2, a clean run exits 0, and nothing checked is not a pass", () => {
  const clean = summarize([{ findings: [] }]);
  assert.equal(clean.status, "pass");
  assert.equal(exitCode(clean), 0);
  const failed = summarize([{ findings: [{ kind: "overlap" }] }, { findings: [] }]);
  assert.deepEqual(failed, { checked: 2, failed: 1, byKind: { overlap: 1 }, status: "fail" });
  assert.equal(exitCode(failed), 2);
  assert.equal(exitCode(summarize([])), 2);
});
