import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import qrcode from "qrcode";
import jsQR from "jsqr";
import { scanQR } from "../packages/app_web/browser/qr-worker.js";

const modulePath = async () => {
  if (process.env.KODAQR_TEST_WASM) return pathToFileURL(process.env.KODAQR_TEST_WASM);
  const root = new URL("../../dist/web-blood/", import.meta.url);
  const index = await readFile(new URL("index.html", root), "utf8");
  const path = index.match(/src="(.*?app\.js)"/u)[1];
  return new URL("./kodaqr.wasm", new URL(path, root));
};
const mod = await WebAssembly.compile(await readFile(await modulePath()));
assert.deepEqual(WebAssembly.Module.imports(mod), []);
const { exports: api } = await WebAssembly.instantiate(mod);
api.__wasm_call_ctors?.();
assert.equal(api.kodaqr_abi_version(), 1);

function withBuffers(bytes, size, run) {
  const n = bytes.length + size;
  const ptr = api.blood_alloc(n, 16) >>> 0;
  assert.ok(ptr);
  let trapped = true;
  try {
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes);
    const result = run(ptr, ptr + bytes.length);
    trapped = false;
    return result;
  } finally {
    if (!trapped) api.blood_free(ptr, n);
  }
}
function decode(matrix) {
  const cells = matrix.data;
  return withBuffers(cells, 8192, (ptr, out) => {
    const count = api.kodaqr_decode(matrix.size, ptr, cells.length, out, 8192) >>> 0;
    assert.ok(count <= 8192, "reference symbol must decode");
    return new TextDecoder("utf-8", { fatal: true }).decode(
      new Uint8Array(api.memory.buffer, out, count),
    );
  });
}
function encode(text, level) {
  const bytes = new TextEncoder().encode(text);
  return withBuffers(bytes, 177 * 177, (ptr, out) => {
    const size = api.kodaqr_encode(ptr, bytes.length, level, out, 177 * 177) >>> 0;
    assert.ok(size >= 21 && size <= 177);
    return { size, data: new Uint8Array(api.memory.buffer, out, size * size).slice() };
  });
}
function raster({ size, data }, scale = 5, flipped = false) {
  const edge = (size + 8) * scale;
  const pixels = new Uint8ClampedArray(edge * edge * 4).fill(flipped ? 0 : 255);
  for (let y = 0; y < edge; y++) {
    for (let x = 0; x < edge; x++) {
      const row = Math.floor(y / scale) - 4;
      const col = Math.floor(x / scale) - 4;
      const bit = row >= 0 && col >= 0 && row < size && col < size && data[row * size + col] !== 0;
      const offset = (y * edge + x) * 4;
      pixels.fill(bit !== flipped ? 0 : 255, offset, offset + 3);
      pixels[offset + 3] = 255;
    }
  }
  return { pixels, edge };
}

await test("all 160 reference version and correction-level combinations decode as exact text", () => {
  for (const errorCorrectionLevel of ["L", "M", "Q", "H"]) {
    for (let version = 1; version <= 40; version++) {
      const value = "a" + version;
      const code = qrcode.create(value, {
        version,
        errorCorrectionLevel,
        maskPattern: version % 8,
      });
      assert.equal(decode(code.modules), value, errorCorrectionLevel + " " + version);
    }
  }
});

await test("the existing JS image reader can scan Blood UTF-8 output at every correction level", () => {
  for (let level = 0; level < 4; level++) {
    for (const text of [
      "HELLO 123",
      "Документ 旅 🌏",
      "https://sample.example.test/reader/?zoom=2#page=20",
    ]) {
      const matrix = encode(text, level);
      const { pixels, edge } = raster(matrix);
      assert.equal(jsQR(pixels, edge, edge, { inversionAttempts: "dontInvert" })?.data, text);
    }
  }
});

await test("the shipped Wasm camera fallback accepts QR screenshots and rejects empty, truncated and oversized frames", () => {
  for (const text of [
    "1234567890",
    "HTTPS://EXAMPLE.TEST",
    "#issue-135 · Überprüfung",
    "https://sample.example.test/a/b/#section=1",
  ]) {
    const symbol = qrcode.create(text, { errorCorrectionLevel: "M" });
    for (const inverted of [false, true]) {
      const { pixels, edge } = raster(symbol.modules, 6, inverted);
      assert.equal(scanQR(api, pixels, edge, edge), text);
      assert.equal(scanQR(api, pixels.subarray(0, -1), edge, edge), null);
    }
  }
  assert.equal(scanQR(api, new Uint8Array(4), 0, 1), null);
  assert.equal(scanQR(api, new Uint8Array(4), 4096, 4096), null);
  assert.equal(scanQR(api, new Uint8Array(300 * 300 * 4), 300, 300), null);
});
