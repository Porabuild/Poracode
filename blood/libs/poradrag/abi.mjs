// Pass the output directory from the build commands in README.md.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dir = resolve(process.argv[2]);
const ids = Buffer.from("first\0два\0last\0");
const expected = Buffer.from("два\0first\0last\0");
const module = new WebAssembly.Module(readFileSync(join(dir, "poradrag.wasm")));
assert.deepEqual(WebAssembly.Module.imports(module), []);
const api = new WebAssembly.Instance(module).exports;
api.__wasm_call_ctors();
assert.equal(api.poradrag_abi_version(), 1);
assert.equal(api.poradrag_split(50, 25, 100, 20, 1), 25);
assert.equal(api.poradrag_split(50, 250, 100, 20, 0), 80);
assert.equal(api.poradrag_split(50, NaN, 100, 20, 0), 50);
const size = ids.length;
const input = api.blood_alloc(size, 16) >>> 0;
const output = api.blood_alloc(size + 1, 16) >>> 0;
try {
  assert.ok(input && output);
  const bytes = () => Buffer.from(new Uint8Array(api.memory.buffer, output, size + 1));
  new Uint8Array(api.memory.buffer, output, size + 1).fill(127);
  new Uint8Array(api.memory.buffer, input, size).set(Buffer.from("a\0a\0"));
  assert.equal(api.poradrag_reorder(input, 4, 0, 1, output, size), 0);
  new Uint8Array(api.memory.buffer, input, size).set(ids);
  assert.equal(api.poradrag_reorder(input, size - 1, 0, 2, output, size), 0);
  assert.equal(api.poradrag_reorder(input, size, 0, 3, output, size), 0);
  assert.equal(api.poradrag_reorder(input, size, 1, 0, output, 1), size);
  assert.deepEqual(bytes(), Buffer.alloc(size + 1, 127));
  assert.equal(api.poradrag_reorder(input, size, 1, 0, output, size), size);
  assert.deepEqual(bytes().subarray(0, size), expected);
  assert.equal(bytes()[size], 127);
  console.log("Wasm split and reorder results passed");
} finally {
  api.blood_free(output, size + 1);
  api.blood_free(input, size);
}
const root = mkdtempSync(join(dir, "caller-"));
try {
  const src = fileURLToPath(new URL("./abi.c", import.meta.url));
  const caller = join(root, "caller");
  const shared = process.platform === "darwin" ? "libporadrag.dylib" : "libporadrag.so";
  for (const [lib, option] of [
    ["libporadrag.a", "-DSTATIC_LINK"],
    [shared, "-Wl,-rpath," + dir],
  ]) {
    execFileSync(process.env.CC || "cc", [
      "-std=c11",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-I",
      dir,
      option,
      src,
      join(dir, lib),
      "-lm",
      "-pthread",
      "-o",
      caller,
    ]);
    assert.deepEqual(execFileSync(caller), expected);
    console.log(lib + " split and reorder results passed");
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
