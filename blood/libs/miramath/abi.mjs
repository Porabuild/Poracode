import assert from "node:assert/strict";
import { compare } from "./benchmarks/runtime.mjs";
import { engine } from "./benchmarks/model.mjs";

const m = engine(512);
const { api, cap, bytes, out, load, tree, input } = m;
let trapped = false;
try {
  assert.equal(api.miramath_capacity(16385), 0);
  const tex = "\\frac{α_1+\\sqrt{x}}{\\sum_{k=1}^n k}";
  const n = load(tex);
  const size = api.miramath_layout(input, n, 1, tree, cap, 0, 0);
  assert.ok(size > 12);
  const sentinel = new Uint8Array(api.memory.buffer, out, (size + 1) * bytes).fill(0xa5);
  assert.equal(api.miramath_layout(input, n, 1, tree, cap, out, size - 1), size);
  assert.equal(api.miramath_layout(input, n, 1, tree, api.miramath_capacity(n) - 1, out, size), 0);
  assert.equal(api.miramath_layout(input, n, 2, tree, cap, out, size), 0);
  new Uint8Array(api.memory.buffer, input, 2).set([0xc0, 0x80]);
  assert.equal(api.miramath_layout(input, 2, 1, tree, cap, out, size), 0);
  assert.ok(sentinel.every((c) => c === 0xa5));
  const bad = m.draw("\\frac{x}{");
  assert.equal(bad.status, 1);
  assert.ok(bad.commands.every((c) => c.color === 0xcc0000ff));
  const result = m.draw(tex, true);
  assert.equal(result.status, 0);
  assert.ok(result.ascent > 0 && result.width > 0 && result.descent > 0);
  assert.equal(result.len, size);
  assert.equal(result.nodes[result.root].kind, 5);
  assert.ok(result.commands.some((c) => c.kind === 1 && c.code === 945));
  assert.equal(result.commands.filter((c) => c.kind === 2).length, 2);
  assert.equal(result.commands.filter((c) => c.kind === 3).length, 3);
  assert.ok(sentinel.subarray(size * bytes).every((c) => c === 0xa5));
  const original = Buffer.from(sentinel.subarray(0, size * bytes));
  const grid = "\\begin{array}{::::::::::::::::c}" + "x\\\\".repeat(9) + "x\\end{array}";
  const length = load(grid);
  const minimum = api.miramath_capacity(length);
  const count = api.miramath_layout(input, length, 0, tree, minimum, out, cap * 4);
  assert.ok(count > 600 && count <= 4 * minimum);
  const exact = Buffer.from(new Uint8Array(api.memory.buffer, out, count * bytes));
  const warm = m.draw(grid);
  assert.equal(warm.len, count);
  assert.equal(warm.status, 0);
  assert.ok(warm.commands.every((c) => c.kind !== 2 || (c.h > 0 && c.h <= 0.16)));
  assert.deepEqual(Buffer.from(new Uint8Array(api.memory.buffer, out, count * bytes)), exact);
  compare(Buffer.concat([original, exact]));
} catch (err) {
  trapped = err instanceof WebAssembly.RuntimeError;
  throw err;
} finally {
  m.close(trapped);
}
