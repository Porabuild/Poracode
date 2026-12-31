import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import remend from "remend";
import { dir } from "./benchmarks/runtime.mjs";
import { model } from "./benchmarks/model.mjs";
import { actual, expected, marked } from "./benchmarks/oracle.mjs";
import { gfmCases, mathCases, streams } from "./benchmarks/examples.mjs";

const m = model();
const common = JSON.parse(readFileSync(join(dir, "commonmark.json"), "utf8"));
const replay = readFileSync(join(dir, "transcript.md"), "utf8");
const failures = [];
let prefixes = 0;
function compare(group, id, a, b) {
  if (!isDeepStrictEqual(a, b)) {
    const diff = { group, id, a, b };
    if (process.env.DETAIL) console.error(JSON.stringify(diff));
    failures.push(group + " " + id);
  }
}
function verify(text, mode, group, id) {
  const size = m.load(text);
  const result = m.parse(size, mode);
  const tree = actual(m.read(result));
  compare(group, id, tree, expected(text, mode));
  return tree.map((t) => t[0]);
}
function chunks(text, width, offsets) {
  const size = m.load(text);
  const settled = m.parse(size);
  const batch = m.snapshot(settled);
  const base = m.size(settled).count * m.stride;
  let committed = 0;
  let poolEnd = 0;
  m.reset();
  for (let step = width; step < (offsets?.length ?? size); step += width) {
    const i = offsets ? offsets[step] : step;
    const result = m.append(i);
    assert.ok(result !== 0n);
    const state = m.cursor();
    assert.equal(state[0], i);
    const nodeEnd = state[8] * m.stride;
    assert.ok(nodeEnd >= committed && state[9] >= poolEnd);
    if (nodeEnd > committed) {
      // Check each newly sealed range at the very first prefix that
      // exposes it. Total comparison work stays linear in output size.
      assert.ok(
        batch
          .subarray(committed, nodeEnd)
          .equals(m.bytes(m.nodes + committed, nodeEnd - committed)),
        "changed committed node at byte " + i + " of " + size,
      );
      assert.ok(
        batch
          .subarray(base + poolEnd, base + state[9])
          .equals(m.bytes(m.pool + poolEnd, state[9] - poolEnd)),
        "changed committed text at byte " + i + " of " + size,
      );
    }
    committed = nodeEnd;
    poolEnd = state[9];
    prefixes++;
  }
  assert.ok(m.append(size));
  assert.equal(m.append(size, true), settled);
  const final = m.snapshot(settled);
  const diff = final.findIndex((b, i) => b !== batch[i]);
  assert.equal(diff, -1, "batch / incremental byte mismatch at " + diff + " for chunk " + width);
}

try {
  assert.equal(common.length, 652);
  for (const { markdown, example } of common) verify(markdown, 2, "CommonMark", example);
  for (const [i, text] of gfmCases.entries()) {
    const blocks = verify(text, 1, "GFM", i);
    compare("Marked", i, blocks, marked(text));
  }
  for (const [i, text] of mathCases.entries()) verify(text, 0, "Math", i);

  for (const text of streams) {
    m.reset();
    const size = m.load(text);
    for (let i = 1; i <= size; i++) {
      const prefix = text.slice(0, i);
      const nodes = m.read(m.append(i));
      const projected = actual(nodes, true);
      if (prefix.startsWith("|") && nodes[0]?.type === "table" && marked(prefix)[0] !== "table") {
        // A synthesized delimiter is a deliberate preview extension.
        assert.equal(nodes[0].value, 2);
        assert.equal(nodes.filter((n) => n.type === "tableCell" && n.flags & 16).length, 2);
      } else {
        compare("Prefix", prefix, projected, expected(remend(prefix), 0, true));
      }
      prefixes++;
    }
    const final = m.snapshot(m.append(size, true));
    assert.deepEqual(final, m.snapshot(m.parse(size)));
  }
  for (const text of [...gfmCases, ...mathCases])
    for (const width of [1, 4, 29]) chunks(text, width);
  assert.equal(Buffer.byteLength(replay), 51200);
  verify(replay, 0, "UltraChat", "50 KiB");
  for (const width of [1, 4, 256]) chunks(replay, width);
  // Byte feeds above split UTF-8 too. Replay at exact scalar boundaries
  // as well, and cover arbitrary CommonMark inputs in streaming chat mode.
  const offsets = [0];
  for (const scalar of replay) offsets.push(offsets.at(-1) + Buffer.byteLength(scalar));
  for (const width of [1, 4]) chunks(replay, width, offsets);
  for (const { markdown, example } of common) {
    try {
      chunks(markdown, 1);
    } catch (error) {
      if (process.env.DETAIL)
        console.error("Streaming example " + example + ": " + error.message.slice(0, 200));
      if (
        error instanceof WebAssembly.RuntimeError ||
        error instanceof RangeError ||
        (m.api.__blood_last_trap_ptr?.() ?? 0) !== 0
      ) {
        throw error;
      }
      failures.push("Streaming example " + example);
    }
  }
  for (const [kind, source] of [
    ["code", "~~~js\n" + "let a = 1;\n".repeat(900)],
    ["math", "~~~math\n" + "a+b\n".repeat(600)],
    ["table", "| a | b |\n|:-|-:|\n" + "| hello | ~~goodbye~~ |\n".repeat(160)],
  ]) {
    const length = m.load(source);
    m.reset();
    for (let i = 1; i <= length; i++) {
      const result = m.append(i);
      if (i > 512) {
        const { count } = m.size(result);
        const first = new Uint32Array(m.api.memory.buffer, m.nodes, 10);
        assert.equal(first[8], count, kind + " fragmented at " + i);
        if (i % 257 === 0) assert.equal(m.read(result)[0].type, kind);
      }
      prefixes++;
    }
    const final = m.snapshot(m.append(length, true));
    assert.deepEqual(final, m.snapshot(m.parse(length)));
  }
  for (const text of [
    "- [x] see [x]\n\nplain\n\n[x]: /target\n",
    "[a\\](x)]\n\n[a\\](x)]: /target\n",
    "~~~\n\t~~~\n[click](/guide)\n\n~~~\n",
    "intro\n$$\nx\n$$\noutro",
    "intro\r\n\\[\r\nx\r\n\\]\r\noutro",
    "a\n\n~~~js\nx **bc",
  ]) {
    for (let i = 1; i < Buffer.byteLength(text); i++) chunks(text, i);
  }

  for (const lang of ["math", "js"]) {
    m.reset();
    const length = m.load("a\n\n~~~" + lang + "\nx **bc");
    for (const n of [length - 1, length]) {
      const current = m.read(m.append(n)).at(-1);
      assert.equal(current.type, lang === "math" ? "math" : "code");
      assert.equal(current.text, n === length ? "x **bc" : "x **b");
    }
  }

  m.reset();
  const length = m.load("Ordinary text: the quick brown fox. ".repeat(1000));
  let sent = 0,
    size = 0;
  for (let n = 1; n <= length; n++) {
    size = m.size(m.append(n)).length;
    sent += size - m.cursor()[13];
  }
  assert.equal(sent, size, "a consumer received old prose again");
  assert.equal(m.cursor()[14], 0, "ordinary prose invoked the block parser");
  for (const input of [
    "x".repeat(8192),
    "**" + "x".repeat(8192),
    "[pending]\n\n" + "q".repeat(520),
    "~~~js\ncode",
    "|a|b|\n|--|--|\n" + "|a|b|\n".repeat(95),
  ]) {
    m.reset();
    const total = m.load(input + "🌍");
    const complete = total - 4;
    const before = m.snapshot(m.append(complete));
    const allocations = m.api.strumdown_allocs();
    for (let i = complete; i < total; i++) {
      assert.deepEqual(m.snapshot(m.append(i)), before, "partial scalar changed a block");
      assert.equal(m.cursor()[0], i);
      assert.equal(m.cursor()[1], complete);
      prefixes++;
    }
    assert.equal(m.api.strumdown_allocs(), allocations);
    const final = m.snapshot(m.append(total, true));
    assert.deepEqual(final, m.snapshot(m.parse(total)));
  }
  assert.deepEqual(failures, []);
  console.log(
    common.length +
      " CommonMark, " +
      gfmCases.length +
      " GFM/Marked, " +
      mathCases.length +
      " math cases, " +
      prefixes +
      " streaming prefixes and five 50 KiB replays",
  );
} catch (err) {
  m.close(true);
  throw err;
}
m.close();
