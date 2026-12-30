// Pass the output directory from the build commands in README.md.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dir = resolve(process.argv[2]);
const message = Buffer.from("Grit \u2014 \u2600", "utf8");
const module = new WebAssembly.Module(readFileSync(join(dir, "kodaqr.wasm")));
assert.deepEqual(WebAssembly.Module.imports(module), []);
const api = new WebAssembly.Instance(module).exports;
api.__wasm_call_ctors?.();
assert.equal(api.kodaqr_abi_version(), 1);

function rasterize(side, grid, scale = 5) {
  const edge = (side + 8) * scale;
  const rgba = new Uint8Array(edge * edge * 4).fill(255);
  for (let y = 0; y < edge; y++) {
    const row = Math.floor(y / scale) - 4;
    for (let x = 0; x < edge; x++) {
      const col = Math.floor(x / scale) - 4;
      if (row >= 0 && col >= 0 && row < side && col < side && grid[row * side + col] !== 0) {
        const off = (y * edge + x) * 4;
        rgba[off] = 0;
        rgba[off + 1] = 0;
        rgba[off + 2] = 0;
      }
    }
  }
  return { edge, rgba };
}

for (let level = 0; level < 4; level++) {
  const maxGrid = 177 * 177;
  const inPtr = api.blood_alloc(message.length, 16) >>> 0;
  const gridPtr = api.blood_alloc(maxGrid + 1, 16) >>> 0;
  const textPtr = api.blood_alloc(128, 16) >>> 0;
  assert.ok(inPtr && gridPtr && textPtr);
  let rgbaPtr = 0;
  let rgbaLen = 0;
  try {
    new Uint8Array(api.memory.buffer, inPtr, message.length).set(message);
    new Uint8Array(api.memory.buffer, gridPtr, maxGrid + 1).fill(127);
    assert.equal(api.kodaqr_encode(inPtr, message.length, 4, gridPtr, maxGrid) >>> 0, 0);
    const side = api.kodaqr_encode(inPtr, message.length, level, gridPtr, 1) >>> 0;
    assert.ok(side >= 21 && side <= 177);
    assert.equal(new Uint8Array(api.memory.buffer, gridPtr, 1)[0], 127);
    assert.equal(api.kodaqr_encode(inPtr, message.length, level, gridPtr, maxGrid) >>> 0, side);
    const cellsLen = side * side;
    assert.equal(new Uint8Array(api.memory.buffer, gridPtr + cellsLen, 1)[0], 127);

    new Uint8Array(api.memory.buffer, textPtr, 128).fill(127);
    assert.equal(api.kodaqr_decode(side, gridPtr, cellsLen, textPtr, 1) >>> 0, message.length);
    assert.equal(new Uint8Array(api.memory.buffer, textPtr, 1)[0], 127);
    assert.equal(api.kodaqr_decode(side, gridPtr, cellsLen, textPtr, 128) >>> 0, message.length);
    assert.deepEqual(
      Buffer.from(new Uint8Array(api.memory.buffer, textPtr, message.length)),
      message,
    );
    assert.equal(new Uint8Array(api.memory.buffer, textPtr + message.length, 1)[0], 127);
    assert.equal(api.kodaqr_decode(side, gridPtr, cellsLen - 1, textPtr, 128) >>> 0, 0xffffffff);

    const grid = new Uint8Array(api.memory.buffer, gridPtr, cellsLen).slice();
    const { edge, rgba } = rasterize(side, grid, 5);
    rgbaLen = rgba.length;
    rgbaPtr = api.blood_alloc(rgbaLen, 16) >>> 0;
    assert.ok(rgbaPtr);
    new Uint8Array(api.memory.buffer, rgbaPtr, rgbaLen).set(rgba);
    new Uint8Array(api.memory.buffer, textPtr, 128).fill(127);
    assert.equal(api.kodaqr_scan(rgbaPtr, rgbaLen, edge, edge, textPtr, 1) >>> 0, message.length);
    assert.equal(new Uint8Array(api.memory.buffer, textPtr, 1)[0], 127);
    assert.equal(api.kodaqr_scan(rgbaPtr, rgbaLen, edge, edge, textPtr, 128) >>> 0, message.length);
    assert.deepEqual(
      Buffer.from(new Uint8Array(api.memory.buffer, textPtr, message.length)),
      message,
    );
    assert.equal(new Uint8Array(api.memory.buffer, textPtr + message.length, 1)[0], 127);
  } finally {
    if (rgbaPtr) api.blood_free(rgbaPtr, rgbaLen);
    api.blood_free(textPtr, 128);
    api.blood_free(gridPtr, maxGrid + 1);
    api.blood_free(inPtr, message.length);
  }
}
console.log("Wasm encode, decode and scan results passed at all four levels");

const root = mkdtempSync(join(dir, "caller-"));
try {
  const src = fileURLToPath(new URL("./abi.c", import.meta.url));
  const caller = join(root, "caller");
  const shared = process.platform === "darwin" ? "libkodaqr.dylib" : "libkodaqr.so";
  for (const [lib, option] of [
    ["libkodaqr.a", "-DSTATIC_LINK"],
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
    assert.deepEqual(execFileSync(caller), message);
    console.log(lib + " encode, decode and scan results passed at all four levels");
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
