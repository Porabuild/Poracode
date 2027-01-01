// Pure responsive-layout invariants. The live runner collects the page state and
// these functions turn it into findings, so every rule is testable without a browser.
import { compareGeometry, describeFinding, normalizeLabel } from "./control-geometry.mjs";
import { isCompact } from "./live-rules.mjs";

export const VIEWPORTS = [
  { size: "375x667", dpr: 3 },
  { size: "390x844", dpr: 3 },
  { size: "540x720", dpr: 3 },
  { size: "767x844", dpr: 3 },
  { size: "768x844", dpr: 2 },
  { size: "889x844", dpr: 2 },
  { size: "890x844", dpr: 2 },
  { size: "1280x480", dpr: 2 },
  { size: "1280x800", dpr: 2 },
  { size: "1440x900", dpr: 2 },
  { size: "1920x1080", dpr: 1 },
  { size: "1920x1080", dpr: 2 },
];
export const RESIZE_CHAIN = ["1280x800", "768x844", "767x844", "390x844", "890x844", "1440x900"];
export const HEADER_BAND = 48;
export const INSPECT_GATES = ["EDGE_CLIP", "MISSING_BORDER_SIDE", "VERTICAL_MISALIGN"];
// Wheel deltas that bring a cut control into view, down first. Rows of one name
// repeating at the first distance do not also repeat at the second.
export const SCROLL_STEPS = [64, -64, 40, -40];

const MIN_CONTROL = 16;
const MIN_HANDLE = 6;
const EPSILON = 0.5;
const INTERACTIVE = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

export function parseSize(size) {
  const match = /^(\d+)x(\d+)$/u.exec(size);
  const [width, height] = match ? [Number(match[1]), Number(match[2])] : [];
  if (!(width > 0 && height > 0)) throw Error("Invalid viewport " + size);
  return { width, height };
}

const right = (c) => c.x + c.w;
const bottom = (c) => c.y + c.h;
const nameOf = (c) => c.name ?? c.label ?? "";
const describe = (c) => c.role + " " + JSON.stringify(nameOf(c));
const box = (c) => [c.x, c.y, c.w, c.h].map((n) => Math.round(n * 10) / 10);
const finding = (kind, detail, extra = {}) => ({ kind, detail, ...extra });

// Root and scroll containers must not scroll sideways, and the canvas must match
// the viewport. A canvas left at its old size is stale layout after a resize.
export function overflowFindings(metrics, viewport, dpr) {
  const findings = [];
  for (const node of metrics.containers)
    if (node.scrollWidth > node.clientWidth + 1)
      findings.push(
        finding(
          "horizontal-overflow",
          node.name + " scrolls " + node.scrollWidth + " > " + node.clientWidth,
        ),
      );
  const shown = metrics.canvases.filter((canvas) => !canvas.hidden);
  if (!shown.length) findings.push(finding("missing-canvas", "no canvas is visible"));
  for (const canvas of shown) {
    const fits = [
      [canvas.cssWidth, canvas.width, viewport.width],
      [canvas.cssHeight, canvas.height, viewport.height],
    ].every(
      ([css, device, size]) =>
        Math.abs(css - size) <= 1 && Math.abs(device - Math.round(size * Math.min(dpr, 3))) <= 1,
    );
    if (!fits)
      findings.push(
        finding(
          "stale-canvas",
          canvas.name +
            " is " +
            canvas.cssWidth +
            "x" +
            canvas.cssHeight +
            "px (" +
            canvas.width +
            "x" +
            canvas.height +
            " device px) in a " +
            viewport.width +
            "x" +
            viewport.height +
            " viewport at " +
            dpr +
            "x",
        ),
      );
  }
  return findings;
}

// `raw` keeps unclipped geometry, so a control hanging off either side shows up.
export function boundsFindings(raw, viewport) {
  return raw
    .filter((c) => c.x < -EPSILON || right(c) > viewport.width + EPSILON)
    .map((c) =>
      finding("outside-viewport", describe(c) + " spans " + c.x + " to " + right(c), {
        box: box(c),
      }),
    );
}

const target = (c) => ({ box: box(c), control: { role: c.role, label: nameOf(c) } });

// A box past the top or bottom edge is fine only in a list that scrolls it back
// whole, which the live runner tries before it keeps the finding.
export function overhangFindings(raw, viewport) {
  return raw
    .filter((c) => c.y < -EPSILON || bottom(c) > viewport.height + EPSILON)
    .map((c) =>
      finding("outside-viewport", describe(c) + " spans y " + c.y + " to " + bottom(c), {
        ...target(c),
        overhang: true,
      }),
    );
}

// A control already reported as cut needs no second finding for its edge. A
// namesake in the same column is another control unless the two boxes meet.
export function unclippedOverhang(overhang, clipped) {
  return overhang.filter((o) => {
    const [x, y, , h] = o.box;
    return !clipped.some(
      (c) =>
        c.control.role === o.control.role &&
        c.control.label === o.control.label &&
        Math.abs(c.box[0] - x) <= 1 &&
        c.box[1] <= y + h + 1 &&
        c.box[1] + c.box[3] >= y - 1,
    );
  });
}

// A split handle is thin by design, so it only has to be long and inside.
const usableHandle = (c, viewport) =>
  c.x >= -EPSILON &&
  c.y >= -EPSILON &&
  right(c) <= viewport.width + EPSILON &&
  bottom(c) <= viewport.height + EPSILON &&
  Math.min(c.w, c.h) >= MIN_HANDLE &&
  Math.max(c.w, c.h) >= MIN_CONTROL;

// The geometry checker's clipping rule, applied without a reference tree. Each
// finding names its control so the live runner can try to scroll it into view.
export function clippedFindings(controls, viewport) {
  const interactive = controls.filter((c) => INTERACTIVE.has(c.role));
  const cut = compareGeometry([], interactive, viewport, { minSize: MIN_CONTROL })
    .findings.filter((f) => f.kind === "clipped")
    .map((f) => finding("clipped", describeFinding(f), target(f.after)));
  const handles = controls
    .filter((c) => c.role === "separator" && !usableHandle(c, viewport))
    .map((c) =>
      finding(
        "clipped",
        describe(c) + " is " + c.w.toFixed(1) + " x " + c.h.toFixed(1) + " px",
        target(c),
      ),
    );
  return [...cut, ...handles];
}

// Blood reports a control inside a scroll area already cut to that area, so the
// only way to tell a scroll edge from a clipped control is to scroll it. A
// vertical scroll can only repair a short box.
export const scrollCandidate = ([, , w, h]) => w >= MIN_CONTROL && h < MIN_CONTROL;

// Whether `after`, seen once the list scrolled, is the cut control now whole.
export function revealed(entry, after, before, viewport) {
  const [x, y, w, h] = entry.box;
  // One step moves a row this far at most. A namesake farther away is another control.
  const reach = Math.max(...SCROLL_STEPS) + 1;
  if (!(Math.abs(after.x - x) <= 1 && after.w >= w - 1 && Math.abs(after.y - y) <= reach))
    return false;
  // A namesake that was already whole at that spot proves nothing.
  const sitting = before.some(
    (c) =>
      c.role === after.role &&
      nameOf(c) === nameOf(after) &&
      Math.abs(c.x - after.x) <= 1 &&
      Math.abs(c.y - after.y) <= 1 &&
      c.h >= MIN_CONTROL &&
      // An overhanging control is not whole where it sits, so it is not its own proof.
      (!entry.overhang || (c.y >= -EPSILON && bottom(c) <= viewport.height + EPSILON)),
  );
  if (sitting) return false;
  return entry.overhang
    ? after.y >= -EPSILON && bottom(after) <= viewport.height + EPSILON && after.h >= h - 1
    : after.h >= MIN_CONTROL && after.h > h;
}

const contains = (outer, inner, slack = 1) =>
  inner.x >= outer.x - slack &&
  inner.y >= outer.y - slack &&
  right(inner) <= right(outer) + slack &&
  bottom(inner) <= bottom(outer) + slack;

const isBackdrop = (c, viewport) => c.w * c.h >= viewport.width * viewport.height * 0.9;

// Controls in different layers legitimately stack: an overlay covers the page.
// Inside one layer a partial intersection means two targets compete for a click.
export function overlapFindings(controls, viewport) {
  const findings = [];
  const targets = controls.filter((c) => INTERACTIVE.has(c.role) && !isBackdrop(c, viewport));
  for (let i = 0; i < targets.length; i++) {
    for (let j = i + 1; j < targets.length; j++) {
      const a = targets[i];
      const b = targets[j];
      if ((a.layer ?? "base") !== (b.layer ?? "base")) continue;
      const w = Math.min(right(a), right(b)) - Math.max(a.x, b.x);
      const h = Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y);
      // Nesting is by design. Two targets on one box are not nesting.
      if (w <= 1 || h <= 1 || contains(a, b) !== contains(b, a)) continue;
      findings.push(
        finding(
          "overlap",
          describe(a) +
            " and " +
            describe(b) +
            " overlap by " +
            w.toFixed(1) +
            " x " +
            h.toFixed(1),
          { box: box(a), other: box(b) },
        ),
      );
    }
  }
  return findings;
}

const SIDEBAR_TOGGLE = /^(?:hide|show) sidebar$/u;
const DESKTOP_CHROME = /^(?:hide sidebar|show sidebar|collapse footer)$/u;

export function layoutFindings(state, viewport, { desktopSidebar = false } = {}) {
  const findings = [];
  const compact = isCompact(viewport.width);
  if (state.compactAttribute !== compact)
    findings.push(
      finding(
        "breakpoint",
        "data-compact-layout is " +
          state.compactAttribute +
          " at " +
          viewport.width +
          "px, expected " +
          compact,
      ),
    );
  const layout = compact ? "mobile-pwa" : "desktop-pwa";
  if (state.layout !== layout)
    findings.push(
      finding("breakpoint", "data-poracode-layout is " + state.layout + ", expected " + layout),
    );
  const labels = state.controls.map((c) => normalizeLabel(nameOf(c)));
  if (compact) {
    for (const label of new Set(labels.filter((l) => DESKTOP_CHROME.test(l))))
      findings.push(
        finding("docked-sidebar", "desktop chrome " + JSON.stringify(label) + " in compact layout"),
      );
  } else if (desktopSidebar && !labels.some((l) => SIDEBAR_TOGGLE.test(l))) {
    findings.push(finding("desktop-chrome-missing", "no sidebar toggle in the desktop layout"));
  }
  return findings;
}

const matches = (requirement, c) =>
  requirement.role === c.role &&
  (requirement.name instanceof RegExp
    ? requirement.name.test(nameOf(c))
    : normalizeLabel(requirement.name) === normalizeLabel(nameOf(c)));

// A field often hosts a button at its end and reports only the part beside it.
// Every hidden strip must be filled by such a control in the same layer.
function hostsInlineControl(visible, full, controls, viewport) {
  const beside = controls.filter(
    (c) =>
      c !== visible &&
      (c.layer ?? "base") === (visible.layer ?? "base") &&
      !isBackdrop(c, viewport),
  );
  return [
    [right(visible), right(full)],
    [full.x, visible.x],
  ]
    .filter(([from, to]) => to - from > 1)
    .every(([from, to]) =>
      beside.some((c) => {
        const w = Math.min(right(c), to) - Math.max(c.x, from);
        const h = Math.min(bottom(c), bottom(full)) - Math.max(c.y, full.y);
        return w >= (to - from) * 0.8 && h >= full.h * 0.5;
      }),
    );
}

// Composer, footer and primary actions stay fully inside the viewport and clear
// of the header row.
export function primaryFindings(controls, raw, requirements, viewport) {
  const findings = [];
  for (const requirement of requirements) {
    const label = requirement.role + " " + String(requirement.name);
    const visible = controls.find((c) => matches(requirement, c));
    if (!visible) {
      findings.push(finding("primary-missing", label + " is not reachable"));
      continue;
    }
    // The tightest unclipped box around what is visible.
    const full =
      raw
        .filter((c) => matches(requirement, c) && contains(c, visible))
        .sort((a, b) => a.w * a.h - b.w * b.h)[0] ?? visible;
    if (
      full.x < -EPSILON ||
      full.y < -EPSILON ||
      right(full) > viewport.width + EPSILON ||
      bottom(full) > viewport.height + EPSILON
    )
      findings.push(finding("primary-outside", label + " leaves the viewport", { box: box(full) }));
    else if (
      visible.h < full.h * 0.9 ||
      visible.h < Math.min(full.h, MIN_CONTROL) ||
      (visible.w < full.w * 0.9 && !hostsInlineControl(visible, full, controls, viewport))
    )
      findings.push(finding("primary-clipped", label + " is clipped", { box: box(visible) }));
    if (requirement.minWidth && visible.w < requirement.minWidth)
      findings.push(
        finding(
          "content-squeezed",
          label + " is " + visible.w.toFixed(0) + "px wide, needs " + requirement.minWidth,
          { box: box(visible) },
        ),
      );
    if (!requirement.footer) continue;
    const header = controls.find(
      (c) =>
        c !== visible &&
        bottom(c) <= HEADER_BAND &&
        c.y < bottom(visible) &&
        bottom(c) > visible.y &&
        c.x < right(visible) &&
        right(c) > visible.x &&
        !isBackdrop(c, viewport),
    );
    if (visible.y < HEADER_BAND || header)
      findings.push(
        finding(
          "header-collision",
          label + " collides with the header" + (header ? " " + describe(header) : ""),
          { box: box(visible) },
        ),
      );
  }
  return findings;
}

// A compact modal fills the screen: its surface reaches all four corners. A
// centered card leaves the dimmed page showing there instead.
export function modalFillFindings({ surface, corners }) {
  // A sample outside the image reads as undefined, which must not pass.
  const off = corners.filter((corner) =>
    corner.rgb.some((value, i) => !(Math.abs(value - surface[i]) <= 4)),
  );
  if (corners.length && !off.length) return [];
  return [
    finding(
      "modal-not-fullscreen",
      "dialog surface rgb(" +
        surface.join(",") +
        ") does not reach " +
        (off.map((c) => c.name).join(", ") || "any sampled corner"),
    ),
  ];
}

const sameColor = (a, b) => a.every((v, c) => Math.abs(v - b[c]) <= 2);

// uidiff takes the background from the border, so a full-height sheet beside a
// scrim reads as content cut at the edge. Such panels cross the edge as long flat
// runs. Glyphs and borders leave short ones, and a gradient breaks apart because
// each run is measured from its first pixel.
export function flatFill(line, { panel = 32, seam = 16, stray = 3 } = {}) {
  if (!line.length) return false;
  const runs = [];
  let start = 0;
  for (let i = 1; i <= line.length; i++) {
    if (i < line.length && sameColor(line[i], line[start])) continue;
    runs.push({ color: line[start], length: i - start });
    start = i;
  }
  const wide = (run) => run?.length >= panel;
  // One narrow run between two different panels is a sheet's shadow or rim.
  const rim = (run, i) =>
    run.length < seam &&
    wide(runs[i - 1]) &&
    wide(runs[i + 1]) &&
    !sameColor(runs[i - 1].color, runs[i + 1].color);
  const short = runs.reduce((n, run, i) => (wide(run) || rim(run, i) ? n : n + run.length), 0);
  // A solid button sits on one background, seen on both sides of it.
  const panels = runs.filter(wide);
  const sitting = panels.some(
    ({ color }, i) =>
      i > 1 && sameColor(panels[i - 2].color, color) && !sameColor(panels[i - 1].color, color),
  );
  // With no panel at all, a line shorter than `stray` would be excused as ink.
  return panels.length > 0 && short <= stray && !sitting;
}

// Every pixel line of an edge finding's strip that lies inside the image.
function stripLines({ x, y, w, h }, { width, height }) {
  const span = (from, length, size) => {
    if (!(length > 0)) return [];
    const first = Math.max(from, 0);
    const last = Math.min(from + length - 1, size - 1);
    return last >= first ? Array.from({ length: last - first + 1 }, (_, i) => first + i) : [];
  };
  const xs = span(x, w, width);
  const ys = span(y, h, height);
  return w >= h
    ? ys.map((row) => xs.map((col) => [col, row]))
    : xs.map((col) => ys.map((row) => [col, row]));
}

export function flatStrip(edge, size, pixel) {
  const lines = stripLines(edge, size);
  return lines.length > 0 && lines.every((line) => flatFill(line.map(pixel)));
}

export function inspectFindings(report, isFlatEdge = () => false) {
  const findings = [];
  const advisories = [];
  for (const f of report.findings ?? []) {
    const entry = finding("inspect-" + f.kind, f.fix_hint ?? f.kind, { box: [f.x, f.y, f.w, f.h] });
    const gated = INSPECT_GATES.includes(f.kind) && !(f.kind === "EDGE_CLIP" && isFlatEdge(f));
    (gated ? findings : advisories).push(entry);
  }
  return { findings, advisories };
}

// A page resized into a viewport must match a page loaded at that viewport.
export function staleFindings(fresh, resized, viewport) {
  const report = compareGeometry(fresh, resized, viewport, { tolerance: 2, headerTolerance: 2 });
  return report.findings
    .filter((f) => f.kind !== "clipped")
    .map((f) => finding("stale-layout", describeFinding(f)));
}
