import assert from "node:assert/strict";
import { wasm } from "./runtime.mjs";

export function engine(maximum = 4096) {
  const { api, allocate, close } = wasm();
  const cap = api.miramath_capacity(maximum);
  const bytes = api.miramath_command_bytes();
  const nodeBytes = api.miramath_node_bytes();
  assert.ok(cap);
  assert.equal(bytes, 52);
  assert.equal(nodeBytes, 64);
  const input = allocate(maximum);
  const tree = allocate(cap * nodeBytes);
  const out = allocate(cap * 4 * bytes);
  function load(tex) {
    const source = Buffer.from(tex);
    assert.ok(source.length <= maximum);
    new Uint8Array(api.memory.buffer, input, source.length).set(source);
    return source.length;
  }
  function draw(tex, display = false) {
    const size = load(tex);
    const len = api.miramath_layout(input, size, +display, tree, cap, out, cap * 4);
    assert.ok(len > 0 && len <= cap * 4);
    const data = new DataView(api.memory.buffer);
    const u = (pos) => data.getUint32(pos, true);
    const f = (pos) => data.getFloat32(pos, true);
    const commands = [];
    for (let i = 1; i < len; i++) {
      const o = out + bytes * i;
      commands.push({
        kind: u(o),
        code: u(o + 4),
        face: u(o + 8),
        color: u(o + 12),
        x: f(o + 16),
        y: f(o + 20),
        w: f(o + 24),
        h: f(o + 28),
        u: f(o + 32),
        v: f(o + 36),
        s: f(o + 40),
        t: f(o + 44),
        em: f(o + 48),
      });
    }
    const root = u(out + 8);
    const used = u(out + 12);
    assert.ok(root > 0 && root < used && used <= cap);
    const nodes = [];
    for (let i = 0; i < used; i++) {
      const o = tree + i * nodeBytes;
      nodes.push({
        first: u(o),
        next: u(o + 8),
        kind: u(o + 16),
        code: u(o + 20),
        face: u(o + 24),
        atom: u(o + 28),
      });
    }
    return {
      status: u(out + 4),
      width: f(out + 24),
      ascent: f(out + 28),
      descent: f(out + 32),
      nodes,
      root,
      commands,
      len,
    };
  }
  return { api, cap, bytes, tree, input, out, load, draw, close };
}
