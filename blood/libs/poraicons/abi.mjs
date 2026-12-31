// Pass a directory containing the native and WebAssembly products in README.md.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const dir = resolve(process.argv[2]);
const colors = [
  [12, 88, 48, 255],
  [240, 90, 8, 128],
  [20, 25, 30, 255],
];
function u32(n) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(n);
  return bytes;
}
function chunk(kind, bytes) {
  const body = Buffer.concat([Buffer.from(kind), bytes]);
  return Buffer.concat([u32(bytes.length), body, u32(crc32(body))]);
}
const tileSheet = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", Buffer.concat([u32(3), u32(1), Buffer.from([8, 6, 0, 0, 0])])),
  chunk("IDAT", deflateSync(Buffer.from([0, ...colors.flat()]))),
  chunk("IEND", Buffer.alloc(0)),
]);
const table = Buffer.from(
  "[defaults]\nfile\tplain\nfolder\tfolder\n[file_names]\n[file_extensions]\ntxt\tnote\n[folder_names]\n[language_ids]\n[ext_languages]\n",
);
const pack = Buffer.concat([
  Buffer.from(["PORAICONS/1", "1", table.toString(), "note\nfolder\nplain", ""].join("\0")),
  tileSheet,
]);
const expected = Buffer.from(colors.flatMap((c) => Array(4).fill(c).flat()));
const module = new WebAssembly.Module(readFileSync(join(dir, "poraicons.wasm")));
assert.deepEqual(WebAssembly.Module.imports(module), []);
const api = new WebAssembly.Instance(module).exports;
api.__wasm_call_ctors();
assert.equal(api.poraicons_abi_version(), 1);
const heap = [];
function input(bytes) {
  const n = bytes.length;
  const base = api.blood_alloc(n, 16) >>> 0;
  assert.ok(base);
  heap.push([base, n]);
  new Uint8Array(api.memory.buffer, base, n).set(bytes);
  return [base, n];
}
try {
  const name = input(Buffer.from("src/Дані.TXT"));
  const text = input(table);
  const [ptr] = input(Buffer.alloc(49, 127));
  const result = () => Buffer.from(new Uint8Array(api.memory.buffer, ptr, 49));
  assert.equal(api.poraicons_resolve(...text, ...name, 0, ptr, 3), 4);
  assert.deepEqual(result(), Buffer.alloc(49, 127));
  assert.equal(api.poraicons_resolve(...text, ...name, 0, ptr, 4), 4);
  assert.equal(result().subarray(0, 4).toString(), "note");
  new Uint8Array(api.memory.buffer, ptr, 49).fill(127);
  const sheet = input(pack);
  const [list, n] = input(Buffer.from("Fsrc/Дані.TXT\0Dsrc\0Fexample.bin\0"));
  assert.equal(api.poraicons_raster(...sheet, list, n - 1, 2, ptr, 49), 0);
  assert.equal(api.poraicons_raster(...sheet, list, n, 2, ptr, 47), 48);
  assert.deepEqual(result(), Buffer.alloc(49, 127));
  assert.equal(api.poraicons_raster(...sheet, list, n, 2, ptr, 48), 48);
  assert.deepEqual(result().subarray(0, 48), expected);
  assert.equal(result()[48], 127);
  console.log("Wasm returned the expected UTF-8 name and all RGBA channels");
} finally {
  for (const [ptr, n] of heap.reverse()) api.blood_free(ptr, n);
}

const root = mkdtempSync(join(dir, "caller-"));
try {
  const image = join(root, "atlas.pack"),
    catalog = join(root, "catalog.tsv");
  writeFileSync(image, pack);
  writeFileSync(catalog, table);
  const source = fileURLToPath(new URL("./abi.c", import.meta.url));
  const executable = join(root, "sample");
  const lib = process.platform === "darwin" ? "libporaicons.dylib" : "libporaicons.so";
  for (const [file, flag] of [
    ["libporaicons.a", "-DSTATIC_LINK"],
    [lib, "-Wl,-rpath," + dir],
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
      join(dir, file),
      "-lm",
      "-pthread",
      "-o",
      executable,
    ]);
    assert.deepEqual(execFileSync(executable, [image, catalog]), expected);
    console.log(file + " returned the identical RGBA bytes");
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
