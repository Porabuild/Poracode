import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getHeapStatistics } from "node:v8";
import { model } from "./model.mjs";
import { reference } from "./reference.mjs";
import { native } from "./runtime.mjs";

const allocated = () => getHeapStatistics().total_allocated_bytes;
function time(fn, n, checksum, counter) {
  let sum = 0;
  const times = [];
  let bytes = 0;
  const before = counter?.();
  for (let batch = -5; batch < 31; batch++) {
    const first = allocated();
    const start = process.hrtime.bigint();
    for (let i = 0; i < 2048; i++) sum += fn((i * 81281) % (n * 30));
    const elapsed = Number(process.hrtime.bigint() - start);
    if (batch >= 0) {
      times.push(elapsed / 2048);
      bytes += allocated() - first;
    }
  }
  assert.equal(sum, checksum);
  if (counter) assert.equal(counter() - before, 0n);
  times.sort((a, b) => a - b);
  return {
    median_ns: +times[15].toFixed(1),
    p95_ns: +times[29].toFixed(1),
    blood_allocations: counter ? 0 : null,
    v8_bytes_estimate: Math.round(bytes / (31 * 2048)),
  };
}

const rows = execFileSync(native("./scroll.c"), { encoding: "utf8" }).trim().split("\n");
for (const row of rows) {
  const [n, median, p95, check] = row.split(" ").map(Number);
  const heights = Float64Array.from({ length: n }, (_, i) => 12 + ((i * 1777) % 155) / 4);
  const m = model(heights);
  const { api, tree, out, slots } = m;
  let failed = false;
  try {
    const buf = m.view(out, 11);
    const ref = reference(heights, 720, 5);
    const wasm = time(
      (top) => {
        if (api.koralist_frame(tree, slots, top, 720, 5, out, 11) !== 11) throw new Error("frame");
        return buf[2] + buf[3];
      },
      n,
      check,
      api.koralist_allocs,
    );
    const js = time(
      (top) => {
        ref.scrollOffset = top;
        const r = ref.calculateRange();
        return Math.max(0, r.startIndex - 5) + Math.min(n, r.endIndex + 6);
      },
      n,
      check,
    );
    console.log(
      JSON.stringify({
        n,
        native: { median_ns: median, p95_ns: p95, blood_allocations: 0 },
        wasm,
        tanstack: js,
      }),
    );
    assert.ok(median < 50000 && wasm.median_ns < 50000);
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    m.close(failed);
  }
}
