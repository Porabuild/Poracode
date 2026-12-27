// Pass a directory containing the native and WebAssembly products named in README.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dir = resolve(process.argv[2]);
const binary = readFileSync(join(dir, "poradiff.wasm"));
const module = new WebAssembly.Module(binary);
assert.deepEqual(WebAssembly.Module.imports(module), []);
const api = new WebAssembly.Instance(module).exports;
api.__wasm_call_ctors();
assert.equal(api.poradiff_abi_version(), 1);
const blocks = [];
function allocate(data) {
  const size = data.byteLength;
  const ptr = api.blood_alloc(size, 16) >>> 0;
  assert.ok(ptr);
  blocks.push([ptr, size]);
  new Uint8Array(api.memory.buffer, ptr, size).set(data);
  return [ptr, size];
}

function windowBytes() {
  const left = allocate(Buffer.from("line\ncafé 🌱\ntail\n"));
  const right = allocate(Buffer.from("line\ncafé 🍃\ntail\n"));
  const patch = allocate(Buffer.from("@@ -1 +1,2 @@\n-old\n+one\n+two\n"));
  assert.equal(api.poradiff_stat(...left, ...right), 0x100000001n);
  assert.equal(api.poradiff_patch_rows(...patch), 0x100000002n);
  const tiny = allocate(Uint8Array.of(127));
  const args = [...left, ...right, 1n, 1, 5];
  const size = api.poradiff_rows(...args, ...tiny);
  assert.ok(size > 1);
  assert.equal(new Uint8Array(api.memory.buffer)[tiny[0]], 127);
  const [ptr] = allocate(new Uint8Array(size + 1).fill(127));
  assert.equal(api.poradiff_rows(...args, ptr, size), size);
  assert.equal(new Uint8Array(api.memory.buffer)[ptr + size], 127);
  return Buffer.from(new Uint8Array(api.memory.buffer, ptr, size));
}

let bytes;
try {
  bytes = windowBytes();
} finally {
  for (const [ptr, size] of blocks.reverse()) api.blood_free(ptr, size);
}
const data = JSON.parse(bytes.toString("utf8"));
assert.equal(data.version, 1);
assert.deepEqual([data.start, data.total, data.rows.length], [1, 3, 1]);
for (const [key, text] of [
  ["old", "café 🌱"],
  ["fresh", "café 🍃"],
]) {
  const item = data.rows[0][key];
  assert.equal(item.number, 2);
  assert.equal(item.text, text);
  assert.equal(item.changed, true);
  assert.deepEqual(item.ranges, [{ start: 6, end: 10 }]);
}
console.log("Wasm exports, UTF-8 byte ranges and output bounds passed");
const work = mkdtempSync(join(dir, "links-"));
try {
  const source = fileURLToPath(new URL("./abi.c", import.meta.url));
  const executable = join(work, "example");
  const shared = process.platform === "darwin" ? "libporadiff.dylib" : "libporadiff.so";
  for (const { lib, flag } of [
    { lib: "libporadiff.a", flag: "-DSTATIC_LINK" },
    { lib: shared, flag: "-Wl,-rpath," + dir },
  ]) {
    execFileSync(process.env.CC || "cc", [
      "-std=c11",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-I",
      dir,
      flag,
      source,
      join(dir, lib),
      "-lm",
      "-pthread",
      "-o",
      executable,
    ]);
    const result = execFileSync(executable, { cwd: dir });
    assert.deepEqual(result, bytes);
    console.log(lib + " returned the identical JSON window");
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
