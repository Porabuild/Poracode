import { strict as assert } from "node:assert";

export const normalizeLabel = (s) => s.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
export const byPosition = (a, b) => a.y - b.y || a.x - b.x || a.w - b.w || a.h - b.h;
const describe = (c) => c.role + " " + JSON.stringify(c.name);
const right = (c) => c.x + c.w;
const bottom = (c) => c.y + c.h;

function inventory(tree) {
  const groups = new Map();
  for (const entry of tree) {
    if (entry.visible === false) continue;
    const c = { ...entry, name: entry.name ?? entry.label ?? "" };
    assert.ok(
      [c.x, c.y, c.w, c.h].every(Number.isFinite) && c.w >= 0 && c.h >= 0,
      "Invalid control box",
    );
    const id = JSON.stringify([normalizeLabel(c.role), normalizeLabel(c.name)]);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(c);
  }
  for (const rows of groups.values()) rows.sort(byPosition);
  return groups;
}

// Preserve multiplicity among boxes sharing a label. Consume exact slots first
// so an absent repeated row doesn't shift every following one, then the closest
// remaining pairs, breaking equal distances by `extent` and reading order.
// Yields [ref, candidate], with no candidate for an unmatched ref. Consumed
// candidates leave `pool` or become null.
export function* pairBoxes(refs, pool, extent = () => 0) {
  const pending = [];
  for (const ref of refs) {
    const i = pool.findIndex((after) => after && byPosition(ref, after) === 0);
    if (i >= 0) yield [ref, pool.splice(i, 1)[0]];
    else pending.push(ref);
  }
  const edges = pending.flatMap((ref, i) =>
    pool.map((after, j) => ({
      i,
      j,
      distance: Math.abs(ref.x - after.x) + Math.abs(ref.y - after.y),
      extent: extent(ref, after),
    })),
  );
  edges.sort((a, b) => a.distance - b.distance || a.extent - b.extent || a.i - b.i || a.j - b.j);
  for (const { i, j } of edges) {
    if (!pending[i] || !pool[j]) continue;
    yield [pending[i], pool[j]];
    pending[i] = pool[j] = null;
  }
  for (const ref of pending) if (ref) yield [ref];
}

function match(reference, after, findings) {
  const pairs = [];
  for (const [key, rows] of reference) {
    for (const [ref, candidate] of pairBoxes(rows, after.get(key) ?? [])) {
      if (!candidate) findings.push({ kind: "missing", control: describe(ref), ref });
      // A shared empty accessible name establishes only a role count.
      // Keep disjoint slots visible as an inventory failure without
      // measuring a sidebar wrapper against an unrelated transcript row.
      else if (
        !normalizeLabel(ref.name) &&
        byPosition(ref, candidate) !== 0 &&
        (right(ref) <= candidate.x ||
          right(candidate) <= ref.x ||
          bottom(ref) <= candidate.y ||
          bottom(candidate) <= ref.y)
      )
        findings.push({ kind: "ambiguous", control: describe(ref), ref, after: candidate });
      else pairs.push({ ref, after: candidate });
    }
  }
  for (const rows of after.values())
    for (const c of rows) if (c) findings.push({ kind: "extra", control: describe(c), after: c });
  return pairs.sort((a, b) => byPosition(a.ref, b.ref));
}

// Flat trees have no DOM ancestry. Prefer explicit bounds, otherwise use
// full-height split handles as pane edges, falling back to the viewport.
function pane(c, tree, viewport) {
  if (c.container) return c.container;
  let x = 0,
    end = viewport.width;
  for (const s of tree) {
    if (s.role !== "separator" || s.h < viewport.height / 2 || s.visible === false) continue;
    if (right(s) <= c.x) x = Math.max(x, right(s));
    if (s.x >= right(c)) end = Math.min(end, s.x);
  }
  return { x, w: end - x, y: 0, h: viewport.height };
}

function spacing(pairs, measure, tolerance) {
  for (const [axis, cross, end] of [
    ["x", "y", right],
    ["y", "x", bottom],
  ]) {
    const groups = [];
    for (const pair of [...pairs].sort((a, b) => a.ref[cross] - b.ref[cross])) {
      const row = groups.find(
        (g) =>
          Math.abs(g[0].ref[cross] - pair.ref[cross]) <= 4 &&
          g[0].left.x === pair.left.x &&
          g[0].left.w === pair.left.w &&
          g[0].left.y === pair.left.y &&
          g[0].left.h === pair.left.h,
      );
      if (row) row.push(pair);
      else groups.push([pair]);
    }
    for (const group of groups) {
      group.sort((a, b) => a.ref[axis] - b.ref[axis]);
      for (let i = 0; i < group.length; i++) {
        const { ref, after, left, actual } = group[i];
        if ((axis === "x" && i === 0) || (axis === "y" && group.length > 1)) {
          measure("inset", ref, "left", ref.x - left.x, after.x - actual.x, tolerance);
        }
        if ((axis === "x" && i === group.length - 1) || (axis === "y" && group.length > 1)) {
          measure(
            "inset",
            ref,
            "right",
            right(left) - right(ref),
            right(actual) - right(after),
            tolerance,
          );
        }
        const prev = group[i - 1];
        if (!prev || end(prev.ref) > ref[axis]) continue;
        measure(
          "gap",
          ref,
          axis,
          ref[axis] - end(prev.ref),
          after[axis] - end(prev.after),
          tolerance,
          describe(prev.ref),
        );
      }
    }
  }
}

export function compareGeometry(reference, candidate, viewport, options = {}) {
  const { width, height } = viewport;
  const {
    tolerance = 2,
    headerTolerance = 1,
    gapTolerance = 2,
    minSize = 16,
    overflow = 0.5,
  } = options;
  assert.ok([width, height].every((n) => Number.isFinite(n) && n > 0));
  assert.ok(
    [tolerance, headerTolerance, gapTolerance, minSize, overflow].every(
      (n) => Number.isFinite(n) && n >= 0,
    ),
  );
  const findings = [];
  const after = inventory(candidate);
  const candidates = [...after.values()].flat();
  const pairs = match(inventory(reference), after, findings);
  const originals = new Map(pairs.map((p) => [p.after, p.ref]));
  const clipped = [];
  for (const c of candidates) {
    const w = Math.max(0, c.w - Math.max(0, -c.x) - Math.max(0, right(c) - width));
    const h = Math.max(0, c.h - Math.max(0, -c.y) - Math.max(0, bottom(c) - height));
    const outside = Math.max(-c.x, -c.y, right(c) - width, bottom(c) - height, 0);
    // Compact labels and split handles may be intentionally smaller
    // than 16px. Keep the floor on each axis independent.
    const ref = originals.get(c);
    const minWidth = Math.min(minSize, Math.max(8, ref?.w ?? minSize));
    const minHeight = Math.min(minSize, Math.max(8, ref?.h ?? minSize));
    if (
      outside > overflow ||
      w < minWidth ||
      h < minHeight ||
      (c.role === "separator" && Math.max(w, h) < minSize)
    )
      clipped.push({
        kind: "clipped",
        control: describe(c),
        after: c,
        visible: { w, h },
        outside,
      });
  }
  findings.unshift(...clipped);
  const insets = new Map();
  let maxDrift = 0;
  const measure = (kind, c, field, ref, value, limit, previous) => {
    const delta = value - ref;
    maxDrift = Math.max(maxDrift, Math.abs(delta));
    const duplicate = kind === "inset" && insets.get(c)?.has(field);
    if (Math.abs(delta) > limit && !duplicate) {
      findings.push({
        kind,
        control: describe(c),
        field,
        ref,
        after: value,
        delta,
        limit,
        previous,
      });
      if (kind === "inset") {
        if (!insets.has(c)) insets.set(c, new Set());
        insets.get(c).add(field);
      }
    }
  };
  for (const pair of pairs) {
    const { ref, after: a } = pair;
    pair.left = pane(ref, reference, viewport);
    pair.actual = pane(a, candidate, viewport);
    const precise =
      ref.variant === "outline" ||
      (ref.role === "button" && (ref.y <= 44 || Math.abs(ref.w - ref.h) <= 2));
    for (const field of ["x", "y", "w", "h"])
      measure("box", ref, field, ref[field], a[field], precise ? headerTolerance : tolerance);
  }
  spacing(pairs, measure, gapTolerance);
  const count = (kind) => findings.filter((f) => f.kind === kind).length;
  return {
    matched: pairs.length,
    missing: count("missing"),
    extra: count("extra"),
    ambiguous: count("ambiguous"),
    clipped: count("clipped"),
    maxDrift: Number(maxDrift.toFixed(9)),
    findings,
    status: findings.length ? 2 : 0,
  };
}

export function describeFinding(f) {
  if (f.kind === "clipped")
    return (
      f.control + " clipped to " + f.visible.w.toFixed(1) + " × " + f.visible.h.toFixed(1) + " px"
    );
  if (f.kind === "ambiguous")
    return (
      "Unrelated unnamed " +
      f.ref.role +
      " slots at (" +
      f.ref.x +
      ", " +
      f.ref.y +
      ") and (" +
      f.after.x +
      ", " +
      f.after.y +
      ")"
    );
  if (!f.field) return f.kind + " " + f.control;
  const label = f.previous ? f.previous + " → " + f.control : f.control;
  return (
    label +
    " " +
    f.kind +
    " " +
    f.field +
    " Blood=" +
    f.after.toFixed(1) +
    " vs reference=" +
    f.ref.toFixed(1) +
    " (" +
    (f.delta >= 0 ? "+" : "") +
    f.delta.toFixed(1) +
    "px)"
  );
}
