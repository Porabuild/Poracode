import assert from "node:assert/strict";
import { wasm } from "./runtime.mjs";

export function model(heights, extra = 0) {
  const { api, allocate, close } = wasm();
  const slots = heights.length + 2 + extra;
  const bytes = api.koralist_slot_bytes();
  assert.equal(bytes, 48);
  const tree = allocate(slots * bytes);
  const data = allocate(heights.length * 8);
  const out = allocate(12 * 8);
  const view = (ptr, n) => new Float64Array(api.memory.buffer, ptr, n);
  view(data, heights.length).set(heights);
  assert.equal(api.koralist_init(data, heights.length, tree, slots), heights.length + 2);
  return {
    api,
    tree,
    data,
    out,
    slots,
    close,
    view,
    frame(top, height, overscan = 0) {
      assert.equal(api.koralist_frame(tree, slots, top, height, overscan, out, 11), 11);
      return Array.from(view(out, 11));
    },
    change(op, index, value, top, height, pinned = 0) {
      return api.koralist_change(tree, slots, op, index, value, top, height, pinned);
    },
    jump(index, mode, top, height) {
      return api.koralist_jump(tree, slots, index, mode, top, height);
    },
  };
}
