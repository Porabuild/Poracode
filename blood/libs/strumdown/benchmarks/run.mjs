import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getHeapStatistics } from "node:v8";
import { Lexer } from "streamdown-marked";
import { parseMarkdownIntoBlocks } from "streamdown";
import { unified } from "unified";
import parse from "remark-parse";
import gfm from "remark-gfm";
import { model } from "./model.mjs";
import { native, dir } from "./runtime.mjs";

const file = join(dir, "transcript.md");
const data = readFileSync(file);
assert.equal(data.length, 51200);
const source = data.toString("utf8");
const processor = unified().use(parse).use(gfm);
const m = model();
function time(count, run, counter) {
  const values = new Float64Array(count);
  const bytes = getHeapStatistics().total_allocated_bytes;
  const before = counter?.();
  let last;
  for (let i = 1; i <= count; i++) {
    const start = process.hrtime.bigint();
    last = run(i);
    values[i - 1] = Number(process.hrtime.bigint() - start);
    assert.ok(last);
  }
  const estimate = Math.round((getHeapStatistics().total_allocated_bytes - bytes) / count);
  const allocations = counter ? Number(counter() - before) / count : null;
  values.sort();
  return {
    median_ns: values[count >> 1],
    p95_ns: values[Math.floor(count * 0.95)],
    blood_allocations: allocations,
    v8_bytes_estimate: estimate,
    last: String(last),
  };
}
try {
  const results = execFileSync(native("./parse.c"), [file], { encoding: "utf8" })
    .trim()
    .split("\n");
  const n = m.load(data);
  const reference = new Map();
  for (const [name, fn] of [
    ["marked", () => Lexer.lex(source, { gfm: true }).length],
    ["remark-gfm", () => processor.parse(source).children.length],
  ]) {
    for (let i = 0; i < 8; i++) fn();
    const stats = time(101, fn);
    reference.set(name, stats);
    console.log(JSON.stringify({ name, ...stats }));
  }
  for (let i = 0; i < 8; i++) assert.ok(m.parse(n));
  for (const row of results) {
    const [width, median, p95, allocations, check] = row.split(" ");
    const step = Number(width);
    m.reset();
    const stats =
      step === 0
        ? time(101, () => m.parse(n), m.api.strumdown_allocs)
        : time(n / step, (i) => m.append(i * step, i * step === n), m.api.strumdown_allocs);
    assert.equal(stats.last, check);
    const nativeNs = Number(median);
    console.log(
      JSON.stringify({
        step,
        native: {
          median_ns: nativeNs,
          p95_ns: Number(p95),
          blood_allocations: Number(allocations),
        },
        wasm: stats,
        scanned: m.cursor()[14],
      }),
    );
    if (step > 0) {
      // The reference receives the same prefixes at completed UTF-8 boundaries.
      const decoder = new TextDecoder();
      let prefix = "";
      parseMarkdownIntoBlocks("reset");
      const js = time(n / step, (i) => {
        prefix += decoder.decode(data.subarray((i - 1) * step, i * step), {
          stream: i * step !== n,
        });
        return parseMarkdownIntoBlocks(prefix).length + 1;
      });
      assert.equal(prefix, source);
      console.log(JSON.stringify({ step, streamdown: js }));
      assert.ok(nativeNs < 500000 && stats.median_ns < 500000);
    } else {
      const ms = reference.get("marked").median_ns;
      assert.ok(nativeNs < ms && stats.median_ns < ms, "full parse must beat Marked");
    }
  }
  // The initial series includes V8 tiering. Keep it intact and report a
  // second series for an already active client with a warmed module.
  for (let i = 0; i < 256; i++) assert.ok(m.parse(n));
  const steady = time(101, () => m.parse(n), m.api.strumdown_allocs);
  assert.equal(steady.last, results[0].split(" ")[4]);
  assert.ok(steady.median_ns < reference.get("marked").median_ns);
  console.log(JSON.stringify({ name: "wasm-full-warm", ...steady }));
} catch (error) {
  if (error instanceof WebAssembly.RuntimeError) m.retire();
  throw error;
} finally {
  m.close();
}
