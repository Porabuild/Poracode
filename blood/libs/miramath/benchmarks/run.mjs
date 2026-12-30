import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";
import * as katex from "katex";
import { formulas } from "./corpus.mjs";
import { engine } from "./model.mjs";
import { native } from "./runtime.mjs";

function measure(run, counter) {
  const samples = new Float64Array(17 * formulas.length);
  let i = 0,
    sum = 0;
  let bytes = 0;
  for (let pass = -3; pass < 17; pass++) {
    const before = counter?.();
    const heap = getHeapStatistics().total_allocated_bytes;
    for (const { tex, displayMode } of formulas) {
      const t = process.hrtime.bigint();
      const n = run(tex, displayMode);
      const elapsed = Number(process.hrtime.bigint() - t);
      if (pass >= 0) samples[i++] = elapsed;
      sum += n;
    }
    if (pass >= 0) {
      bytes += getHeapStatistics().total_allocated_bytes - heap;
      if (counter) assert.equal(counter() - before, 0n);
    }
  }
  samples.sort();
  return {
    median_ns: samples[i >> 1],
    p95_ns: samples[Math.floor(i * 0.95)],
    sum,
    v8_bytes_estimate: Math.round(bytes / i),
  };
}

const [median, p95, check] = execFileSync(
  native("./layout.c"),
  [fileURLToPath(new URL("./equations.tex", import.meta.url))],
  { encoding: "utf8" },
)
  .trim()
  .split(" ")
  .map(Number);
const m = engine(512);
let trapped = false;
try {
  const { api, input, tree, cap, out } = m;
  const encoder = new TextEncoder();
  const buffer = new Uint8Array(api.memory.buffer, input, 512);
  const wasm = measure((tex, display) => {
    const { read, written } = encoder.encodeInto(tex, buffer);
    if (read !== tex.length) throw new Error("Truncated input");
    return api.miramath_layout(input, written, +display, tree, cap, out, cap * 4);
  }, api.miramath_allocs);
  assert.equal(wasm.sum, check);
  const js = measure(
    (tex, displayMode) =>
      katex.renderToString(tex, {
        throwOnError: false,
        displayMode,
        strict: "ignore",
        trust: false,
      }).length,
  );
  assert.ok(js.sum > 0);
  console.log(
    JSON.stringify({
      cases: formulas.length,
      native: { median_ns: median, p95_ns: p95 },
      wasm,
      katex: js,
      native_allocations: 0,
      wasm_allocations: 0,
    }),
  );
  assert.ok(median < 200000 && wasm.median_ns < 200000);
} catch (err) {
  trapped = err instanceof WebAssembly.RuntimeError;
  throw err;
} finally {
  m.close(trapped);
}
