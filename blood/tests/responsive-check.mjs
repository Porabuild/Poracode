// Pure responsive-layout invariants. The live runner collects the page state and
// these functions turn it into findings, so every rule is testable without a browser.
import { compareGeometry, describeFinding, normalizeLabel } from "./control-geometry.mjs";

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
export const COMPACT_BELOW = 768;
export const HEADER_BAND = 48;
export const INSPECT_GATES = ["EDGE_CLIP", "MISSING_BORDER_SIDE", "VERTICAL_MISALIGN"];

const MIN_CONTROL = 16;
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
  if (!match) throw Error("Invalid viewport " + size);
  return { width: Number(match[1]), height: Number(match[2]) };
}

export const isCompact = (width) => width < COMPACT_BELOW;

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
  for (const canvas of metrics.canvases) {
    if (canvas.hidden) continue;
    const expected = Math.round(viewport.width * Math.min(dpr, 3));
    if (Math.abs(canvas.cssWidth - viewport.width) > 1 || Math.abs(canvas.width - expected) > 1)
      findings.push(
        finding(
          "stale-canvas",
          canvas.name +
            " is " +
            canvas.cssWidth +
            "px (" +
            canvas.width +
            " device px) in a " +
            viewport.width +
            "px viewport at " +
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

// The geometry checker's clipping rule, applied without a reference tree. Each
// finding names its control so the live runner can try to scroll it into view.
export function clippedFindings(controls, viewport) {
  const interactive = controls.filter((c) => INTERACTIVE.has(c.role) || c.role === "separator");
  return compareGeometry([], interactive, viewport, { minSize: MIN_CONTROL })
    .findings.filter((f) => f.kind === "clipped")
    .map((f) =>
      finding("clipped", describeFinding(f), {
        box: box(f.after),
        control: { role: f.after.role, label: f.after.label },
      }),
    );
}

// Blood reports a control inside a scroll area already cut to that area, so the
// only way to tell a scroll edge from a clipped control is to scroll it. A
// vertical scroll can only repair a short box.
export const scrollCandidate = ([, , w, h]) => w >= MIN_CONTROL && h < MIN_CONTROL;

export const revealed = ([x, , w, h], after) =>
  Math.abs(after.x - x) <= 1 && after.w >= w - 1 && after.h >= MIN_CONTROL && after.h > h;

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
      if (w <= 1 || h <= 1 || contains(a, b) || contains(b, a)) continue;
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
  (requirement.role === c.role ||
    (Array.isArray(requirement.role) && requirement.role.includes(c.role))) &&
  (requirement.name instanceof RegExp
    ? requirement.name.test(nameOf(c))
    : normalizeLabel(requirement.name) === normalizeLabel(nameOf(c)));

// A field often hosts a button at its end and reports only the part beside it.
// The hidden strip is accounted for when such a control fills it.
function hostsInlineControl(visible, full, controls) {
  return [
    [right(visible), right(full)],
    [full.x, visible.x],
  ].some(([from, to]) => {
    if (to - from <= 1) return false;
    return controls.some((c) => {
      if (c === visible) return false;
      const w = Math.min(right(c), to) - Math.max(c.x, from);
      const h = Math.min(bottom(c), bottom(full)) - Math.max(c.y, full.y);
      return w >= (to - from) * 0.8 && h >= full.h * 0.5;
    });
  });
}

// Composer, footer and primary actions stay fully inside the viewport and clear
// of the header row.
export function primaryFindings(controls, raw, requirements, viewport) {
  const findings = [];
  for (const requirement of requirements) {
    const label = String(requirement.role) + " " + String(requirement.name);
    const visible = controls.find((c) => matches(requirement, c));
    if (!visible) {
      findings.push(finding("primary-missing", label + " is not reachable"));
      continue;
    }
    const full =
      raw.find((c) => matches(requirement, c) && Math.abs(c.y - visible.y) < 2) ?? visible;
    if (
      full.x < -EPSILON ||
      full.y < -EPSILON ||
      right(full) > viewport.width + EPSILON ||
      bottom(full) > viewport.height + EPSILON
    )
      findings.push(finding("primary-outside", label + " leaves the viewport", { box: box(full) }));
    else if (
      visible.h < Math.min(full.h, MIN_CONTROL) ||
      (visible.w < full.w * 0.9 && !hostsInlineControl(visible, full, controls))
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
  const off = corners.filter((corner) =>
    corner.rgb.some((value, i) => Math.abs(value - surface[i]) > 4),
  );
  return off.length
    ? [
        finding(
          "modal-not-fullscreen",
          "dialog surface rgb(" +
            surface.join(",") +
            ") does not reach " +
            off.map((c) => c.name).join(", "),
        ),
      ]
    : [];
}

// uidiff takes the background from the border, so a full-height sheet beside a
// scrim reads as content cut at the edge. A cut glyph or border leaves short
// runs of color along that edge; flat surfaces leave only long ones.
export function flatFill(line, { run = 8, stray = 3 } = {}) {
  let start = 0;
  let short = 0;
  for (let i = 1; i <= line.length; i++) {
    const same = i < line.length && line[i].every((v, c) => Math.abs(v - line[i - 1][c]) <= 2);
    if (same) continue;
    if (i - start < run) short += i - start;
    start = i;
  }
  return short <= stray;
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

export function summarize(results) {
  const byKind = {};
  let failed = 0;
  for (const result of results) {
    if (result.findings.length) failed++;
    for (const f of result.findings) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1;
  }
  return {
    checked: results.length,
    failed,
    byKind,
    status: failed ? "fail" : results.length ? "pass" : "empty",
  };
}

export const exitCode = (summary) => (summary.status === "pass" ? 0 : 2);
