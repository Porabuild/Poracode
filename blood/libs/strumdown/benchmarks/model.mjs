import assert from "node:assert/strict";
import { wasm } from "./runtime.mjs";

export const types = [
  "",
  "paragraph",
  "heading",
  "blockquote",
  "list",
  "listItem",
  "code",
  "thematicBreak",
  "table",
  "tableRow",
  "tableCell",
  "text",
  "emphasis",
  "strong",
  "delete",
  "inlineCode",
  "link",
  "image",
  "break",
  "inlineMath",
  "math",
  "html",
  "tail",
];

export function model(limit = 65536) {
  const { api, allocate, retire, close } = wasm();
  const stride = api.strumdown_node_bytes();
  const stateSize = api.strumdown_stream_bytes();
  assert.equal(stride, 40);
  assert.equal(stateSize, 64);
  const input = allocate(limit);
  const state = allocate(stateSize);
  const maxNodes = Math.min(262144, limit * 2 + 128);
  const maxText = limit * 8 + 512;
  const nodes = allocate(maxNodes * stride);
  const pool = allocate(maxText);
  const bytes = (ptr, n) => new Uint8Array(api.memory.buffer, ptr, n);
  function reset() {
    bytes(state, stateSize).fill(0);
  }
  function load(data) {
    const source = Buffer.from(data);
    assert.ok(source.length <= limit);
    bytes(input, source.length).set(source);
    return source.length;
  }
  function size(result) {
    const count = Number(result >> 32n) - 1;
    const length = Number(result & 0xffffffffn);
    assert.ok(count >= 0 && count <= maxNodes && length <= maxText, "size rejection");
    return { count, length };
  }
  function snapshot(result) {
    const { count, length } = size(result);
    return Buffer.concat([bytes(nodes, count * stride), bytes(pool, length)]);
  }
  function read(result) {
    const { count, length } = size(result);
    const fields = new Uint32Array(api.memory.buffer, nodes, count * 10);
    const text = Buffer.from(api.memory.buffer, pool, length);
    const raw = Buffer.from(api.memory.buffer, input, limit);
    const entries = [];
    for (let i = 0; i < count; i++) {
      const [tag, flags, from, to, start, len, aux, n, end, value] = fields.subarray(
        i * 10,
        i * 10 + 10,
      );
      assert.ok(
        types[tag] && from <= to && to <= limit && start + len <= length && aux + n <= length,
      );
      assert.ok(end > i && end <= count);
      const content =
        tag === 22 ? raw.toString("utf8", from, to) : text.toString("utf8", start, start + len);
      entries.push({
        type: types[tag],
        flags,
        from,
        to,
        text: content,
        aux: text.toString("utf8", aux, aux + n),
        end,
        value,
      });
    }
    return entries;
  }
  const parse = (n, mode = 0) =>
    api.strumdown_parse(input, n, mode, nodes, maxNodes, pool, maxText);
  const append = (n, final = false) =>
    api.strumdown_append(input, n, +final, state, 1, nodes, maxNodes, pool, maxText);
  const cursor = () => new Uint32Array(api.memory.buffer, state, stateSize / 4);
  reset();
  return {
    api,
    input,
    pool,
    nodes,
    state,
    maxNodes,
    maxText,
    stride,
    bytes,
    load,
    parse,
    append,
    read,
    size,
    cursor,
    snapshot,
    reset,
    retire,
    close,
  };
}
