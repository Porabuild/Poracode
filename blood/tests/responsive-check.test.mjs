import { strict as assert } from "node:assert";
import test from "node:test";
import {
  INSPECT_GATES,
  RESIZE_CHAIN,
  VIEWPORTS,
  boundsFindings,
  clippedFindings,
  flatFill,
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
  unclippedOverhang,
} from "./responsive-check.mjs";
import { exitCode, isCompact, summarize } from "./live-rules.mjs";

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
const canvas = (over = {}) => ({
  name: "#back",
  width: 780,
  height: 1688,
  cssWidth: 390,
  cssHeight: 844,
  hidden: false,
  ...over,
});
const metrics = (over = {}) => ({
  containers: [{ name: "body", scrollWidth: 390, clientWidth: 390 }],
  canvases: [canvas()],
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
  assert.throws(() => parseSize("0x844"));
  assert.throws(() => parseSize("890x0"));
});

await test("horizontal overflow and a canvas left at its old size are reported", () => {
  assert.deepEqual(overflowFindings(metrics(), viewport, 2), []);
  const wide = metrics({ containers: [{ name: "body", scrollWidth: 412, clientWidth: 390 }] });
  assert.deepEqual(kinds(overflowFindings(wide, viewport, 2)), ["horizontal-overflow"]);
  for (const old of [
    { width: 2560, cssWidth: 1280 },
    { height: 1000, cssHeight: 500 },
  ]) {
    const stale = metrics({ canvases: [canvas(old)] });
    assert.deepEqual(kinds(overflowFindings(stale, viewport, 2)), ["stale-canvas"]);
  }
  const hidden = metrics({ canvases: [canvas({ hidden: true })] });
  assert.deepEqual(kinds(overflowFindings(hidden, viewport, 2)), ["missing-canvas"]);
  assert.deepEqual(kinds(overflowFindings(metrics({ canvases: [] }), viewport, 2)), [
    "missing-canvas",
  ]);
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

await test("a split handle is measured by length and place, not thickness", () => {
  const handle = (x, y, w, h) => ({ role: "separator", label: "Resize", x, y, w, h });
  assert.deepEqual(clippedFindings([handle(300, 0, 8, 800), handle(0, 400, 390, 6)], viewport), []);
  for (const broken of [handle(300, 0, 4, 800), handle(388, 0, 8, 800), handle(300, 0, 8, 12)])
    assert.deepEqual(kinds(clippedFindings([broken], viewport)), ["clipped"]);
});

await test("a control past the top or bottom edge is reported for the scroll check", () => {
  assert.deepEqual(overhangFindings([control("Fits", 10, 812)], viewport), []);
  const [low, high] = overhangFindings(
    [control("Low", 10, 830), control("High", 10, -8)],
    viewport,
  );
  assert.equal(low.kind, "outside-viewport");
  assert.equal(low.overhang, true);
  assert.deepEqual(low.control, { role: "button", label: "Low" });
  assert.deepEqual(high.box, [10, -8, 100, 32]);
});

const row = (y, h = 32, x = 8) => control("Plugins", x, y, 333, h);
const shows = (entry, after, before = []) => revealed(entry, after, before, viewport);

await test("a short box is a scroll candidate and must grow to pass", () => {
  assert.equal(scrollCandidate([8, 362, 333, 10]), true);
  assert.equal(scrollCandidate([8, 362, 10, 32]), false);
  assert.equal(scrollCandidate([8, 362, 333, 32]), false);
  const cut = { box: [8, 362, 333, 10] };
  assert.equal(shows(cut, row(300)), true);
  assert.equal(shows(cut, row(362, 10)), false);
  assert.equal(shows(cut, row(300, 32, 400)), false);
});

await test("a namesake elsewhere, or already whole, does not excuse a cut control", () => {
  const cut = { box: [8, 362, 333, 10] };
  assert.equal(shows(cut, row(100)), false);
  assert.equal(shows(cut, row(330), [row(330), row(362, 10)]), false);
  assert.equal(shows(cut, row(322), [row(330), row(362, 10)]), true);
});

await test("an overhanging control passes only once scrolled fully into view", () => {
  const low = { box: [8, 830, 333, 32], overhang: true };
  assert.equal(shows(low, row(766)), true);
  assert.equal(shows(low, row(830), [row(830)]), false);
  assert.equal(shows(low, row(820)), false);
  // A whole namesake already at that spot proves nothing.
  assert.equal(shows(low, row(766), [row(766)]), false);
});

await test("a hair of overhang scrolled into view is not excused away by itself", () => {
  const hair = { box: [8, 814.8, 333, 30], overhang: true };
  assert.equal(shows(hair, row(814, 30), [row(814.8, 30)]), true);
});

await test("an overhang is dropped only for a cut control that meets it", () => {
  const overhang = overhangFindings([control("Delete", 10, 830, 100, 30)], viewport);
  const cutAt = (y) => clippedFindings([control("Delete", 10, y, 100, 6)], viewport);
  assert.equal(cutAt(200).length, 1);
  assert.deepEqual(unclippedOverhang(overhang, cutAt(200)), overhang);
  assert.deepEqual(unclippedOverhang(overhang, cutAt(838)), []);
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
  assert.deepEqual(kinds(overlapFindings([a, control("Covering", 10, 10)], viewport)), ["overlap"]);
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

await test("a composer crushed or cut from above is clipped", () => {
  assert.deepEqual(primary([field(10, 740, 370, 40)], [field(10, 740, 370, 80)]), [
    "primary-clipped",
  ]);
  assert.deepEqual(primary([field(10, 710, 370, 30)], [field(10, 700, 370, 40)]), [
    "primary-clipped",
  ]);
});

await test("only same-layer controls filling every hidden strip excuse a narrow field", () => {
  const full = field(10, 700, 370, 80);
  const middle = field(60, 700, 270, 80);
  const before = control("Attach", 10, 700, 50, 60);
  const after = control("Send", 330, 700, 50, 60);
  assert.deepEqual(primary([middle, before, after], [full]), []);
  assert.deepEqual(primary([middle, after], [full]), ["primary-clipped"]);
  const overlay = { ...before, layer: "overlay" };
  assert.deepEqual(primary([middle, overlay, after], [full]), ["primary-clipped"]);
  const backdrop = control("Backdrop", 0, 0, 390, 844);
  assert.deepEqual(primary([middle, after, backdrop], [full]), ["primary-clipped"]);
});

await test("a compact dialog surface reaches every corner", () => {
  const corners = (rgb) => [
    { name: "top-left", rgb },
    { name: "bottom-right", rgb },
  ];
  const surface = [20, 20, 24];
  assert.deepEqual(modalFillFindings({ surface, corners: corners([22, 21, 25]) }), []);
  for (const bad of [
    corners([8, 8, 10]),
    corners([undefined, undefined, undefined]),
    corners([NaN, 20, 24]),
    [],
  ])
    assert.deepEqual(kinds(modalFillFindings({ surface, corners: bad })), ["modal-not-fullscreen"]);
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

await test("panels cross an edge, gradients and solid buttons do not", () => {
  const run = (length, value) => Array(length).fill([value, value, value]);
  assert.equal(flatFill([]), false);
  const gradient = Array.from({ length: 900 }, (_, i) => run(1, Math.floor(i / 4))[0]);
  assert.equal(flatFill(gradient), false);
  assert.equal(flatFill([...run(600, 30), ...run(120, 200), ...run(600, 30)]), false);
  assert.equal(flatFill([...run(600, 30), ...run(20, 200), ...run(600, 60)]), false);
  assert.equal(flatFill([...run(520, 30), ...run(900, 246), ...run(700, 60)]), true);
  // A sheet's 11px rim, as seen on the git scene, is not content.
  assert.equal(
    flatFill([...run(700, 119), ...run(889, 123), ...run(11, 112), ...run(960, 246)]),
    true,
  );
  assert.equal(flatFill([...run(600, 30), ...run(12, 200), ...run(600, 30)]), false);
  const glyph = [...run(6, 20), ...run(6, 200)];
  assert.equal(flatFill([...run(600, 30), ...glyph, ...run(600, 246)]), false);
  // One surface split by hairlines is not a button on a background.
  assert.equal(flatFill([...run(99, 30), ...run(1, 90), ...run(99, 30), ...run(99, 30)]), true);
});

await test("an edge strip is read on every line and stays inside the image", () => {
  const size = { width: 100, height: 10 };
  const inked = ([x, y]) => {
    assert.ok(x >= 0 && x < 100 && y >= 0 && y < 10, "outside the image");
    return y === 8 && x % 2 ? [0, 0, 0] : [240, 240, 240];
  };
  assert.equal(flatStrip({ x: 0, y: 8, w: 200, h: 4 }, size, inked), false);
  assert.equal(flatStrip({ x: 0, y: 9, w: 200, h: 4 }, size, inked), true);
  assert.equal(flatStrip({ x: 98, y: 0, w: 4, h: 40 }, size, inked), false);
  assert.equal(flatStrip({ x: 0, y: undefined, w: 100, h: 2 }, size, inked), false);
});

await test("a line too short to hold a panel is not excused", () => {
  const colors = (...values) => values.map((v) => [v, v, v]);
  assert.equal(flatFill(colors(0, 240, 0)), false);
  assert.equal(flatFill(colors(0, 0, 0)), false);
});

await test("an edge box outside the image or without size is not excused", () => {
  const size = { width: 100, height: 40 };
  const plain = () => [240, 240, 240];
  assert.equal(flatStrip({ x: 0, y: 0, w: 100, h: 2 }, size, plain), true);
  for (const box of [
    { x: 200, y: 0, w: 4, h: 40 },
    { x: 200, y: 0, w: 100, h: 2 },
    { x: 0, y: 50, w: 100, h: 2 },
    { x: -10, y: 0, w: 5, h: 40 },
    { x: 10, y: 10, w: 0, h: 0 },
    { x: 10, y: 0, w: 0, h: 40 },
  ])
    assert.equal(flatStrip(box, size, plain), false, JSON.stringify(box));
});

await test("a resized page must match a fresh load", () => {
  const fresh = [control("Commit", 260, 780)];
  assert.deepEqual(staleFindings(fresh, [control("Commit", 261, 780)], viewport), []);
  assert.ok(
    kinds(staleFindings(fresh, [control("Commit", 600, 780)], viewport)).includes("stale-layout"),
  );
});

await test("any finding exits 2, a clean run exits 0, and nothing checked is not a pass", () => {
  const clean = summarize([[]]);
  assert.equal(clean.status, "pass");
  assert.equal(exitCode(clean), 0);
  const failed = summarize([[{ kind: "overlap" }], []]);
  assert.deepEqual(failed, { checked: 2, failed: 1, byKind: { overlap: 1 }, status: "fail" });
  assert.equal(exitCode(failed), 2);
  assert.equal(exitCode(summarize([])), 2);
});
