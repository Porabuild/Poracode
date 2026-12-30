import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const dir = resolve(process.argv[2]);
const lib = "koralist";

export function wasm() {
  const binary = readFileSync(join(dir, lib + ".wasm"));
  const module = new WebAssembly.Module(binary);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const api = new WebAssembly.Instance(module).exports;
  api.__wasm_call_ctors?.();
  assert.equal(api[lib + "_abi_version"](), 1);
  const blocks = [];
  return {
    api,
    allocate(bytes) {
      const n = Math.max(1, bytes);
      const ptr = api.blood_alloc(n, 16) >>> 0;
      assert.ok(ptr);
      blocks.push([ptr, n]);
      return ptr;
    },
    close(trapped = false) {
      const allocated = blocks.splice(0).reverse();
      if (
        trapped ||
        (typeof api.__blood_last_trap_ptr === "function" &&
          (api.__blood_last_trap_ptr() >>> 0) !== 0)
      ) {
        return;
      }
      for (const [ptr, size] of allocated) api.blood_free(ptr, size);
    },
  };
}

export function native(source, shared = false) {
  const extension = process.platform === "darwin" ? ".dylib" : ".so";
  const product = join(dir, "lib" + lib + (shared ? extension : ".a"));
  const executable = join(dir, lib + (shared ? "-dynamic" : "-static"));
  execFileSync(process.env.CC || "cc", [
    "-std=c11",
    "-O3",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-I",
    dir,
    shared ? "-Wl,-rpath," + dir : "-DSTATIC_LINK",
    fileURLToPath(new URL(source, import.meta.url)),
    product,
    "-lm",
    "-pthread",
    "-o",
    executable,
  ]);
  return executable;
}

export function compare(bytes) {
  for (const shared of [false, true]) {
    const result = execFileSync(native("../abi.c", shared), { cwd: dir });
    assert.deepEqual(result, bytes);
    console.log(`${shared ? "Dynamic" : "Static"} C and Wasm agree on ${bytes.length} bytes`);
  }
}
