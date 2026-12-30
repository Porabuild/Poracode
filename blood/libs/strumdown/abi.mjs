import assert from "node:assert/strict";
import { model } from "./benchmarks/model.mjs";
import { compare } from "./benchmarks/runtime.mjs";

const m = model(512);
const { api, nodes, pool, state, input, bytes, stride } = m;
const src =
  "# Résumé 🌱\n\n- [x] **ok** with $x^2$\n\n" +
  "| a | b |\n| :- | -: |\n| ~~no~~ | [link](https://example.org) |\n\n" +
  "~~~js\nalert('$x$')\n~~~\n";
try {
  assert.equal(m.parse(m.load([0xf0, 0x80, 0x80, 0x80])), 0n);
  assert.equal(m.append(4, true), 0n);
  assert.equal(m.cursor()[0], 0);
  const n = m.load(src);
  const need = api.strumdown_parse(input, n, 0, 0, 0, 0, 0);
  const { count, length } = m.size(need);
  assert.ok(count > 15 && length > 32);
  bytes(nodes, (count + 1) * stride).fill(119);
  bytes(pool, length + 1).fill(119);
  assert.equal(api.strumdown_parse(input, n, 0, nodes, count - 1, pool, length), need);
  assert.equal(api.strumdown_parse(input, n, 0, nodes, count, pool, length - 1), need);
  assert.equal(api.strumdown_append(input, n, 1, state, 1, nodes, count, pool, length - 1), need);
  assert.ok(m.cursor().every((v) => v === 0));
  assert.ok(bytes(nodes, (count + 1) * stride).every((v) => v === 119));
  assert.ok(bytes(pool, length + 1).every((v) => v === 119));
  assert.equal(m.parse(n), need);
  assert.equal(bytes(pool, length + 1)[length], 119);
  assert.equal(bytes(nodes, (count + 1) * stride)[count * stride], 119);
  const ast = m.read(need);
  assert.equal(ast[1].text, "Résumé 🌱");
  assert.ok(ast.some((a) => a.type === "listItem" && (a.flags & 12) === 12));
  assert.ok(ast.some((a) => a.type === "inlineMath" && a.text === "x^2"));
  assert.ok(ast.some((a) => a.type === "link" && a.flags & 32 && a.text === "https://example.org"));
  assert.ok(ast.some((a) => a.type === "code" && a.aux === "js" && a.text === "alert('$x$')"));
  const expected = m.snapshot(need);
  for (let i = 1; i <= n; i++) {
    assert.ok(m.append(i));
    assert.equal(m.cursor()[0], i);
    assert.ok(m.cursor()[1] <= i);
  }
  assert.equal(m.append(n, true), need);
  assert.deepEqual(m.snapshot(need), expected);
  assert.equal(m.append(n), 0n);
  m.reset();
  const end = m.load("~~~js\n" + "x".repeat(256));
  let result = m.append(6);
  const initial = api.strumdown_allocs();
  for (let i = 7; i <= end; i++) {
    const before = m.snapshot(result);
    const cursor = m.cursor().slice();
    const required = api.strumdown_append(input, i, 0, state, 1, nodes, 1, pool, i - 5);
    assert.deepEqual(m.cursor(), cursor);
    assert.deepEqual(m.snapshot(result), before);
    result = m.append(i);
    assert.equal(result, required);
    assert.deepEqual(m.size(result), { count: 1, length: i - 4 });
  }
  assert.equal(api.strumdown_allocs(), initial);
  const [code] = m.read(result);
  assert.equal(code.text, "x".repeat(256));
  assert.equal(code.aux, "js");
  compare(Buffer.concat([expected, m.snapshot(result)]));
} catch (error) {
  if (error instanceof WebAssembly.RuntimeError) m.retire();
  throw error;
} finally {
  m.close();
}
