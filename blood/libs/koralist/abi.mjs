import assert from "node:assert/strict";
import { compare } from "./benchmarks/runtime.mjs";
import { model } from "./benchmarks/model.mjs";

const m = model([40, 35, 18.5, 58, 60], 1);
const { api, data, tree, slots, out, view } = m;
try {
  assert.equal(api.koralist_init(data, 5, 0, 0), 7);
  const state = new Uint8Array(api.memory.buffer, tree, slots * 48);
  const original = state.slice();
  assert.equal(api.koralist_init(data, 5, tree, 6), 7);
  view(data, 5)[0] = NaN;
  assert.equal(api.koralist_init(data, 5, tree, slots), 0);
  assert.deepEqual(state, original);
  view(out, 12).fill(-9);
  assert.equal(api.koralist_frame(tree, 6, 51, 70, 1, out, 11), 0);
  assert.equal(api.koralist_frame(tree, slots, Infinity, 70, 1, out, 11), 0);
  assert.equal(api.koralist_frame(tree, slots, 51, 70, 1, out, 10), 11);
  assert.ok(view(out, 12).every((x) => x === -9));
  assert.equal(m.jump(1, 1, 0, 70), 22.5);
  assert.equal(api.koralist_navigate(tree, slots, 0, 6, 0, 70, out, 2), 0);
  assert.equal(api.koralist_navigate(tree, slots, 0, 3, 0, 70, out, 1), 2);
  assert.equal(view(out, 2)[0], -9);
  assert.equal(api.koralist_navigate(tree, slots, 0, 3, 0, 70, out, 2), 2);
  assert.deepEqual(Array.from(view(out, 2)), [4, 141.5]);
  assert.equal(api.koralist_step(tree, slots, 0, 70, 120, 0, out, 2), 0);
  assert.equal(api.koralist_step(tree, slots, 0, 70, 120, 0.1, out, 1), 2);
  assert.equal(view(out, 2)[0], 4);
  assert.equal(api.koralist_step(tree, slots, 0, 70, 120, 0.1, out, 2), 2);
  assert.ok(Math.abs(view(out, 2)[0] - 20 * (1 - Math.exp(-0.6))) < 1e-8);
  assert.ok(Math.abs(view(out, 2)[1] - 120 * Math.exp(-0.6)) < 1e-8);
  assert.equal(m.change(0, 6, 1, 41, 70), -1);
  assert.equal(m.change(0, 0, -1, 41, 70), -1);
  assert.equal(m.change(3, 0, 1, 41, 70), 41);
  assert.equal(m.change(3, 2, 1, 41, 70), 41);
  assert.equal(m.change(1, 0, 10, 41, 70), 51);
  assert.equal(m.change(1, 0, 10, 51, 70), -1);
  assert.deepEqual(m.frame(51, 70, 1), [2, 5, 1, 6, 51, 1, 221.5, 1, -6, 40, 6]);
  assert.equal(view(out, 12)[11], -9);
  compare(Buffer.from(new Uint8Array(api.memory.buffer, out, 88)));
  state.fill(255, 48, 52);
  assert.equal(api.koralist_frame(tree, slots, 51, 70, 1, out, 11), 0);
} finally {
  m.close();
}
