import assert from "node:assert/strict";
import { model } from "./benchmarks/model.mjs";
import { reference } from "./benchmarks/reference.mjs";

const modes = ["start", "center", "end", "auto"];
let seed = 193;
const pick = (n) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor((seed / 2 ** 32) * n);
};
let ranges = 0;
let jumps = 0;

function compare(m, ref, top, height, overscan, count) {
  ref.scrollOffset = top;
  const r = ref.calculateRange();
  const indexes = ref.getVirtualIndexes();
  const w = m.frame(top, height, overscan);
  assert.deepEqual(
    w.slice(0, 4),
    r ? [r.startIndex, r.endIndex + 1, indexes[0], indexes.at(-1) + 1] : [0, 0, 0, 0],
  );
  assert.equal(w[6], ref.getTotalSize());
  assert.equal(w[10], count);
  ranges++;
  if (!r) return;
  for (const i of [0, r.startIndex, r.endIndex, pick(count), count - 1]) {
    for (const [mode, alignment] of modes.entries()) {
      const expected = ref.getOffsetForIndex(i, alignment)[0];
      assert.equal(
        m.jump(i, mode, top, height),
        expected,
        `jump ${alignment} row ${i} in viewport ${height} at ${top}`,
      );
      jumps++;
    }
  }
}

for (const n of [0, 1, 2, 20, 800, 10000, 100000]) {
  const heights = Array.from({ length: n }, (_, i) => (i % 23 ? 1 + pick(300) / 4 : 630));
  const m = model(heights);
  let failed = false;
  try {
    for (const [height, overscan] of [
      [0, 0],
      [15, 2],
      [332.5, 0],
      [960, 12],
    ]) {
      const ref = reference(heights, height, overscan);
      const max = Math.max(0, ref.getTotalSize() - height);
      for (const top of [
        0,
        Math.min(630, max),
        max,
        ...Array.from({ length: 60 }, () => pick(max * 4 + 1) / 4),
      ]) {
        compare(m, ref, top, height, overscan, n);
      }
    }
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    m.close(failed);
  }
}

// Rebuild the reference after structural changes so its measurement cache
// cannot reuse stale keys. Koralist uses the original, in-place index.
const h = [12, 150, 88, 600, 11, 42];
const m = model(h, 1200);
let top = 72.5;
let view = 60;
let failed = false;
try {
  for (let step = 0; step < 1200; step++) {
    const op = pick(7);
    const i = op === 0 ? 0 : pick(h.length);
    const size = 0.25 + pick(1200) / 4;
    const prev = h.slice(0, i).reduce((a, b) => a + b, 0);
    let next;
    if (op <= 1 || h.length < 2) {
      next = m.change(1, i, size, top, view);
      if (prev <= top) top += size;
      h.splice(i, 0, size);
    } else if (op === 2) {
      next = m.change(2, i, 0, top, view);
      if (prev + h[i] <= top) top -= h[i];
      else if (prev <= top) top = prev;
      h.splice(i, 1);
    } else if (op === 3) {
      next = m.change(0, i, size, top, view);
      if (prev + h[i] <= top) top += size - h[i];
      else if (prev <= top && prev + size <= top) top = prev + size - 1 / 64;
      h[i] = size;
    } else if (op === 4) {
      view = size;
    } else if (op === 5) {
      top = prev;
    } else {
      next = m.change(0, h.length - 1, size, top, view, 1);
      h[h.length - 1] = size;
      top = Infinity;
    }
    const ref = reference(h, view, 3);
    top = Math.min(top, Math.max(0, ref.getTotalSize() - view));
    if (next !== undefined) assert.equal(next, top, `anchor drift at step ${step}`);
    compare(m, ref, top, view, 3, h.length);
  }
} catch (err) {
  failed = true;
  throw err;
} finally {
  m.close(failed);
}
console.log(`TanStack: ${ranges} ranges, ${jumps} jumps, 1200 state transitions`);

// Exercise the reference's live measurement cache as well as rebuilds.
// A resize above the visible row and a pinned tail both adjust scrollOffset
// synchronously before the host observes its next scroll event.
for (const pinned of [false, true]) {
  const values = Array.from({ length: 200 }, (_, i) => 24 + ((i * 7) % 41));
  const a = model(values);
  const b = reference(values, 300, 4, pinned);
  let liveFailed = false;
  try {
    let scroll = pinned ? b.getTotalSize() - 300 : 2800;
    b.scrollOffset = scroll;
    for (let i = 0; i < 320; i++) {
      const row = pinned ? values.length - 1 : (i * 17) % 40;
      const height = 18.5 + ((i * 11) % 90);
      const delta = height - values[row];
      b.scrollElement.scrollHeight += delta;
      b.resizeItem(row, height);
      values[row] = height;
      scroll = a.change(0, row, height, scroll, 300, +pinned);
      assert.equal(scroll, b.scrollOffset, "live measurement scroll adjustment");
      const w = a.frame(scroll, 300, 4);
      assert.equal(w[6], b.getTotalSize());
      const ref = b.calculateRange();
      assert.deepEqual(w.slice(0, 2), [ref.startIndex, ref.endIndex + 1]);
    }
  } catch (err) {
    liveFailed = true;
    throw err;
  } finally {
    a.close(liveFailed);
  }
}
console.log("640 live TanStack resizeItem adjustments");

const decimal = model(Array.from({ length: 15 }, () => 0.1));
let decimalFailed = false;
try {
  const edge = decimal.jump(7, 0, 0, 0.2);
  assert.equal(decimal.frame(0, edge)[1], 7);
  const [first, end] = decimal.frame(0.7, 0.2);
  const oracle = reference(new Array(15).fill(0.1), 0.2, 0);
  oracle.scrollOffset = 0.7;
  const expected = oracle.calculateRange();
  assert.deepEqual([first, end], [expected.startIndex, expected.endIndex + 1]);
  for (let i = 0; i < 14; i++) {
    const boundary = decimal.jump(i, 0, 0, 0.025);
    assert.deepEqual(decimal.frame(boundary, 0.025).slice(0, 2), [i, i + 1]);
  }
} catch (err) {
  decimalFailed = true;
  throw err;
} finally {
  decimal.close(decimalFailed);
}

const sticky = model(new Array(10).fill(20));
let stickyFailed = false;
try {
  assert.equal(sticky.change(3, 0, 1, 40, 60), 40);
  assert.equal(sticky.change(3, 5, 1, 40, 60), 40);
  assert.equal(sticky.jump(2, 3, 40, 60), 20);
  assert.equal(sticky.jump(4, 3, 90, 60), 60);
  assert.equal(
    sticky.api.koralist_navigate(sticky.tree, sticky.slots, 3, 0, 40, 60, sticky.out, 2),
    2,
  );
  assert.deepEqual(Array.from(sticky.view(sticky.out, 2)), [2, 20]);
} catch (err) {
  stickyFailed = true;
  throw err;
} finally {
  sticky.close(stickyFailed);
}
console.log("Decimal bounds and sticky keyboard targets passed");

const timeline = Array.from({ length: 300 }, (_, i) => 16 + (i % 41) * 0.25);
const history = model(timeline, 3600);
let historyFailed = false;
try {
  let scroll = 2437.5;
  for (let batch = 0; batch < 24; batch++) {
    const page = Array.from({ length: 1 + ((batch * 149) % 265) }, (_, i) => 10 + (i % 23));
    const pin = batch % 5 === 3;
    if (pin) scroll = Math.max(0, timeline.reduce((a, b) => a + b, 0) - 320);
    const previous = history.frame(scroll, 320, 3);
    history.view(history.data, page.length).set(page);
    const before = history.api.koralist_allocs();
    const next = history.api.koralist_prepend(
      history.tree,
      history.slots,
      history.data,
      page.length,
      scroll,
      320,
      +pin,
    );
    assert.equal(history.api.koralist_allocs(), before);
    assert.equal(next, scroll + page.reduce((a, b) => a + b, 0));
    timeline.unshift(...page);
    const now = history.frame(next, 320, 3);
    assert.equal(now[0], previous[0] + page.length);
    assert.equal(now[5], previous[5]);
    compare(history, reference(timeline, 320, 3), next, 320, 3, timeline.length);
    scroll = next - 60;
  }
} catch (err) {
  historyFailed = true;
  throw err;
} finally {
  history.close(historyFailed);
}
console.log(`Including 24 history pages, ${ranges} TanStack ranges and ${jumps} jumps matched`);
