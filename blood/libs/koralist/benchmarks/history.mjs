import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { model } from "./model.mjs";
import { native } from "./runtime.mjs";

const n = 100000;
const page = 1024;
const input = Float64Array.from({ length: n }, (_, i) => 12 + ((i * 1777) % 155) / 4);
const top = 1500234.5;
const expected = input.subarray(0, page).reduce((a, b) => a + b, top);
const c = [[], []];
const w = [[], []];
for (const line of execFileSync(native("./history.c"), { encoding: "utf8" }).trim().split("\n")) {
  const [bulk, elapsed, offset] = line.split(" ").map(Number);
  assert.equal(offset, expected);
  c[bulk].push(elapsed);
}

function stats(times) {
  assert.equal(times.length, 31);
  times.sort((a, b) => a - b);
  return { median_ns: times[15], p95_ns: times[29], blood_allocations: 0 };
}

const m = model(input, page);
const { api, tree, slots, data } = m;
let failed = false;
try {
  for (let batch = -5; batch < 31; batch++) {
    for (let j = 0; j < 2; j++) {
      const bulk = (batch + 5 + j) % 2;
      assert.equal(api.koralist_init(data, n, tree, slots), n + 2);
      const before = api.koralist_allocs();
      let offset = top;
      const start = process.hrtime.bigint();
      if (bulk) {
        offset = api.koralist_prepend(tree, slots, data, page, top, 720, 0);
      } else {
        for (let i = page - 1; i >= 0; i--) offset = m.change(1, 0, input[i], offset, 720);
      }
      const elapsed = Number(process.hrtime.bigint() - start);
      assert.equal(api.koralist_allocs(), before);
      assert.equal(offset, expected);
      if (batch >= 0) w[bulk].push(elapsed);
    }
  }
  console.log(
    JSON.stringify({
      n,
      page,
      native: { individual: stats(c[0]), bulk: stats(c[1]) },
      wasm: { individual: stats(w[0]), bulk: stats(w[1]) },
    }),
  );
} catch (err) {
  failed = true;
  throw err;
} finally {
  m.close(failed);
}
