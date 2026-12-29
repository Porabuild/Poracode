// Run with Node 26 and katex@0.19.1. Materialize numeric font metrics and
// character definitions. No generated code or package import at runtime.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import * as katex from "katex";

assert.equal(katex.version, "0.19.1");
const root = dirname(dirname(createRequire(import.meta.url).resolve("katex")));
const read = (file) => readFileSync(join(root, "src", file), "utf8");
const { default: symbols } = await import(
  "data:text/javascript;base64," +
    Buffer.from(stripTypeScriptTypes(read("symbols.ts"))).toString("base64")
);
const { default: metrics } = await import(
  "data:text/javascript;base64," + Buffer.from(read("fontMetricsData.js")).toString("base64")
);

function save(name, lines) {
  const banner = [
    "// Generated from KaTeX 0.19.1 by benchmarks/generate.mjs.",
    "// Copyright (c) 2013-2020 Khan Academy and other contributors. See KATEX-LICENSE.",
    "namespace miramath",
    "",
  ];
  const data = [...banner, ...lines, ""].join("\n");
  const dest = new URL("../core/" + name + ".blood", import.meta.url);
  if (process.argv.includes("--check")) assert.equal(readFileSync(dest, "utf8"), data);
  else writeFileSync(dest, data);
}

const faces = [
  "Main-Regular",
  "Math-Italic",
  "AMS-Regular",
  "Caligraphic-Regular",
  "Main-Bold",
  "Main-Italic",
  "Fraktur-Regular",
  "SansSerif-Regular",
  "Typewriter-Regular",
  "Size1-Regular",
  "Size2-Regular",
  "Size3-Regular",
  "Size4-Regular",
  "Math-BoldItalic",
  "Script-Regular",
  "Main-BoldItalic",
];
const ids = [];
const data = [];
for (const [i, name] of faces.entries()) {
  for (const [code, [d, a, ic, skew, w]] of Object.entries(metrics[name])) {
    ids.push(i * 65536 + Number(code));
    data.push([w, a, d, ic, skew].map((x) => Math.round(x * 100000)));
  }
}
assert.deepEqual(
  ids,
  [...new Set(ids)].sort((a, b) => a - b),
);
function table(name, type, values, n) {
  const lines = [`priv const ${name}: [${type}; ${values.length}] = [`];
  for (let i = 0; i < values.length; i += n) {
    lines.push("    " + values.slice(i, i + n).join(", ") + ",");
  }
  return lines.concat("]");
}
save("metrics_data", [
  ...table("METRIC_KEYS", "u32", ids, 12),
  "",
  ...table("METRIC_VALUES", "i32", data.flat(), 15),
]);
const groups = {
  mathord: "ORD",
  textord: "ORD",
  open: "OPEN",
  close: "CLOSE",
  rel: "REL",
  bin: "BIN",
  inner: "INNER",
  punct: "PUNCT",
  "op-token": "OP",
};
const chars = new Map();
const commands = [];
for (const [tex, s] of Object.entries(symbols.math)) {
  const group = groups[s.group];
  if (!group || !s.replace || Array.from(s.replace).length !== 1) continue;
  const cp = s.replace.codePointAt(0);
  const face = s.font === "ams" ? "AMS" : s.group === "mathord" && cp < 0x10000 ? "ITALIC" : "MAIN";
  const value = `symbol(${cp}, ${group}, ${face})`;
  if (/^\\[a-zA-Z]+$/.test(tex)) commands.push([tex.slice(1), value]);
  // The literal switch covers exactly one BMP scalar per key.
  if (tex.length === 1 && tex.isWellFormed()) chars.set(tex.charCodeAt(0), value);
}
function cases(key, type, items, fallback) {
  return [
    `priv fn ${key}(name: ${type}) -> Symbol {`,
    "    match name {",
    ...items.map(([name, value]) => `        ${JSON.stringify(name)} => ${value}`),
    `        _ => ${fallback}`,
    "    }",
    "}",
  ];
}
save(
  "unicode_data",
  cases(
    "character",
    "u32",
    [...chars].sort(([a], [b]) => a - b),
    "symbol(name, ORD, MAIN)",
  ),
);
const dispatch = [];
const methods = [];
for (const c of [...new Set(commands.map(([name]) => name[0]))].sort()) {
  const items = commands.filter(([name]) => name[0] === c).sort(([a], [b]) => (a < b ? -1 : 1));
  dispatch.push(`        '${c}' => lookup_${c.charCodeAt(0)}(name)`);
  methods.push("", ...cases("lookup_" + c.charCodeAt(0), "str", items, "Symbol {}"));
}
save("symbols_data", [
  "priv fn command_symbol(name: str) -> Symbol {",
  "    if name.is_empty() { return Symbol {} }",
  "    match name.byte(0) {",
  ...dispatch,
  "        _ => Symbol {}",
  "    }",
  "}",
  ...methods,
]);
console.log(`${ids.length} metrics, ${chars.size} characters, ${commands.length} control words`);
