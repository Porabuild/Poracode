import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { wasm } from "./runtime.mjs";

export function loadLingui() {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [resolve(here, "../../../../package.json")];
  try {
    const commonGit = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: here,
      encoding: "utf8",
    }).trim();
    candidates.push(join(dirname(resolve(here, commonGit)), "package.json"));
  } catch {
    // Ignore when run outside a git repository.
  }
  for (const pkgPath of candidates) {
    if (!existsSync(pkgPath)) continue;
    try {
      const req = createRequire(pkgPath);
      return {
        formatPo: req("@lingui/format-po"),
        core: req("@lingui/core"),
        compileMessage: req("@lingui/message-utils/compileMessage").compileMessage,
      };
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export const PLURAL_NAMES = ["zero", "one", "two", "few", "many", "other"];
export const ARG_STRING = 0;
export const ARG_INT = 1;
export const ARG_FLOAT = 2;
export const RUN_TEXT = 0;
export const RUN_TAG_SPAN = 1;
export const RUN_SELF_CLOSING = 2;
export const NO_TAG_ID = 0xffffffff;
export const NUM_DECIMAL = 0;
export const NUM_INTEGER = 1;
export const NUM_PERCENT = 2;
export const NUM_COMPACT_SHORT = 3;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function toBytes(v) {
  if (v instanceof Uint8Array) return v;
  if (typeof v === "string") return encoder.encode(v);
  if (Array.isArray(v)) return Uint8Array.from(v);
  throw new TypeError("Expected Uint8Array, string, or byte array");
}

function normalizeArgs(args) {
  if (!args) return [];
  if (Array.isArray(args)) return args;
  return Object.entries(args).map(([name, value]) => {
    if (typeof value === "number") {
      if (Number.isInteger(value) && value >= -9007199254740991 && value <= 9007199254740991) {
        return { name, kind: ARG_INT, value };
      }
      return { name, kind: ARG_FLOAT, value };
    }
    if (typeof value === "bigint") {
      return { name, kind: ARG_INT, value };
    }
    return { name, kind: ARG_STRING, value: String(value) };
  });
}

export function model({
  poCapacity = 4 * 1024 * 1024,
  outCapacity = 65536,
  argPoolCapacity = 16384,
  maxArgs = 64,
  maxRuns = 256,
} = {}) {
  const { api, allocate, close } = wasm();
  const argStride = api.poraintl_arg_bytes();
  const runStride = api.poraintl_run_bytes();
  assert.equal(argStride, 40);
  assert.equal(runStride, 32);

  const poBuf = allocate(poCapacity);
  const outBuf = allocate(outCapacity);
  const locBuf = allocate(256);
  const ctxBuf = allocate(4096);
  const idBuf = allocate(65536);
  const patBuf = allocate(65536);
  const argBuf = allocate(maxArgs * argStride);
  const argPoolBuf = allocate(argPoolCapacity);
  const runsBuf = allocate(maxRuns * runStride);

  const bytes = (ptr, n) => new Uint8Array(api.memory.buffer, ptr, n);

  function write(ptr, cap, data) {
    const src = toBytes(data);
    assert.ok(src.length <= cap, `buffer overflow: ${src.length} > ${cap}`);
    if (src.length > 0) bytes(ptr, src.length).set(src);
    return src.length;
  }

  function stageArgs(args) {
    const list = normalizeArgs(args);
    assert.ok(list.length <= maxArgs, `too many args: ${list.length}`);
    let poolOff = 0;
    const view = new DataView(api.memory.buffer);
    const pool = bytes(argPoolBuf, argPoolCapacity);
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      const nameBytes = toBytes(a.name);
      assert.ok(poolOff + nameBytes.length <= argPoolCapacity);
      pool.set(nameBytes, poolOff);
      const nameOff = poolOff;
      poolOff += nameBytes.length;

      let strOff = 0;
      let strLen = 0;
      let intVal = 0n;
      let floatVal = 0;
      const kind = a.kind ?? (typeof a.value === "number" ? ARG_FLOAT : ARG_STRING);
      if (kind === ARG_STRING) {
        const valBytes = toBytes(a.value ?? "");
        assert.ok(poolOff + valBytes.length <= argPoolCapacity);
        pool.set(valBytes, poolOff);
        strOff = poolOff;
        strLen = valBytes.length;
        poolOff += valBytes.length;
      } else if (kind === ARG_INT) {
        intVal = typeof a.value === "bigint" ? a.value : BigInt(Math.trunc(Number(a.value)));
        floatVal = Number(a.value);
      } else {
        floatVal = Number(a.value);
      }
      const base = argBuf + i * argStride;
      view.setUint32(base + 0, nameOff, true);
      view.setUint32(base + 4, nameBytes.length, true);
      view.setUint32(base + 8, kind, true);
      view.setUint32(base + 12, a.flags ?? 0, true);
      view.setUint32(base + 16, strOff, true);
      view.setUint32(base + 20, strLen, true);
      view.setBigInt64(base + 24, intVal, true);
      view.setFloat64(base + 32, floatVal, true);
    }
    return { count: list.length, poolLen: poolOff };
  }

  function compilePo(po) {
    const poLen = write(poBuf, poCapacity, po);
    const need = Number(api.poraintl_compile_po(poBuf, poLen, 0, 0));
    if (need === 0) return null;
    const dst = allocate(need);
    const wrote = Number(api.poraintl_compile_po(poBuf, poLen, dst, need));
    assert.equal(wrote, need);
    return Buffer.from(bytes(dst, need));
  }

  function allocCatalogSlot(cap = poCapacity) {
    return { ptr: allocate(cap), cap };
  }

  function compilePoInto(po, slot) {
    const poLen = write(poBuf, poCapacity, po);
    const res = Number(api.poraintl_compile_po(poBuf, poLen, slot.ptr, slot.cap));
    if (res === 0) return null;
    assert.ok(res <= slot.cap, `catalog overflow: ${res} > ${slot.cap}`);
    return { ptr: slot.ptr, len: res, count: api.poraintl_catalog_count(slot.ptr, res) >>> 0 };
  }

  function loadCatalog(catBytes) {
    const src = toBytes(catBytes);
    const ptr = allocate(Math.max(1, src.length));
    if (src.length > 0) bytes(ptr, src.length).set(src);
    return { ptr, len: src.length };
  }

  function catalogCount(cat) {
    if (cat && typeof cat === "object" && "ptr" in cat) {
      return api.poraintl_catalog_count(cat.ptr, cat.len) >>> 0;
    }
    const handle = loadCatalog(cat);
    return api.poraintl_catalog_count(handle.ptr, handle.len) >>> 0;
  }

  function lookup(cat, ctx, id) {
    const handle = cat && typeof cat === "object" && "ptr" in cat ? cat : loadCatalog(cat);
    const ctxLen = write(ctxBuf, 4096, ctx);
    const idLen = write(idBuf, 65536, id);
    const res = api.poraintl_lookup(
      handle.ptr,
      handle.len,
      ctxBuf,
      ctxLen,
      idBuf,
      idLen,
      outBuf,
      outCapacity,
    );
    if (res === 0n) return null;
    const need = Number(res - 1n);
    assert.ok(need <= outCapacity);
    return decoder.decode(bytes(outBuf, need));
  }

  function plural(locale, n, { ordinal = false, fracDigits = 0 } = {}) {
    const locLen = write(locBuf, 256, locale);
    return api.poraintl_plural(locBuf, locLen, ordinal ? 1 : 0, n, fracDigits) >>> 0;
  }

  function pluralName(locale, n, opts) {
    const code = plural(locale, n, opts);
    return code < PLURAL_NAMES.length ? PLURAL_NAMES[code] : null;
  }

  function format(locale, pattern, args = {}) {
    const locLen = write(locBuf, 256, locale);
    const patLen = write(patBuf, 65536, pattern);
    const { count, poolLen } = stageArgs(args);
    const res = api.poraintl_format(
      locBuf,
      locLen,
      patBuf,
      patLen,
      argBuf,
      count,
      argPoolBuf,
      poolLen,
      outBuf,
      outCapacity,
    );
    if (res === 0n) return null;
    const need = Number(res - 1n);
    assert.ok(need <= outCapacity);
    return decoder.decode(bytes(outBuf, need));
  }

  function readRuns(runCount, patternBytes = null, textLen = null) {
    const fields = new Uint32Array(api.memory.buffer, runsBuf, runCount * 8);
    const runs = [];
    for (let i = 0; i < runCount; i++) {
      const [kind, tagId, tagOff, tagLen, start, end, depth, parent] = fields.subarray(
        i * 8,
        i * 8 + 8,
      );
      if (textLen !== null) assert.ok(start <= end && end <= textLen);
      const tagName =
        patternBytes && tagLen > 0
          ? decoder.decode(patternBytes.subarray(tagOff, tagOff + tagLen))
          : "";
      runs.push({ kind, tagId, tagOff, tagLen, tagName, start, end, depth, parent });
    }
    return runs;
  }

  function formatRich(locale, pattern, args = {}) {
    const locLen = write(locBuf, 256, locale);
    const patBytes = toBytes(pattern);
    const patLen = write(patBuf, 65536, patBytes);
    const { count, poolLen } = stageArgs(args);
    const res = api.poraintl_format_rich(
      locBuf,
      locLen,
      patBuf,
      patLen,
      argBuf,
      count,
      argPoolBuf,
      poolLen,
      outBuf,
      outCapacity,
      runsBuf,
      maxRuns,
    );
    if (res === 0n) return null;
    const runCount = Number(res >> 32n) - 1;
    const textLen = Number(res & 0xffffffffn);
    assert.ok(runCount >= 0 && runCount <= maxRuns && textLen <= outCapacity);
    return {
      text: decoder.decode(bytes(outBuf, textLen)),
      runs: readRuns(runCount, patBytes, textLen),
      raw: res,
      textBytes: Buffer.from(bytes(outBuf, textLen)),
      runBytes: Buffer.from(bytes(runsBuf, runCount * runStride)),
    };
  }

  function resolveFormat(primary, fallback, locale, ctx, id, args = {}) {
    const pPtr = primary ? primary.ptr : 0;
    const pLen = primary ? primary.len : 0;
    const fPtr = fallback ? fallback.ptr : 0;
    const fLen = fallback ? fallback.len : 0;
    const locLen = write(locBuf, 256, locale);
    const ctxLen = write(ctxBuf, 4096, ctx);
    const idLen = write(idBuf, 65536, id);
    const { count, poolLen } = stageArgs(args);
    const res = api.poraintl_resolve_format(
      pPtr,
      pLen,
      fPtr,
      fLen,
      locBuf,
      locLen,
      ctxBuf,
      ctxLen,
      idBuf,
      idLen,
      argBuf,
      count,
      argPoolBuf,
      poolLen,
      outBuf,
      outCapacity,
    );
    if (res === 0n) return null;
    const need = Number(res - 1n);
    assert.ok(need <= outCapacity);
    return decoder.decode(bytes(outBuf, need));
  }

  function formatNumber(locale, value, style = NUM_DECIMAL, minFrac = 0, maxFrac = 3) {
    const locLen = write(locBuf, 256, locale);
    const res = api.poraintl_format_number(
      locBuf,
      locLen,
      value,
      style,
      minFrac,
      maxFrac,
      outBuf,
      outCapacity,
    );
    if (res === 0n) return null;
    const need = Number(res - 1n);
    assert.ok(need <= outCapacity);
    return decoder.decode(bytes(outBuf, need));
  }

  function canonicalLocale(raw) {
    const locLen = write(locBuf, 256, raw);
    const res = api.poraintl_canonical_locale(locBuf, locLen, outBuf, outCapacity);
    if (res === 0n) return null;
    const need = Number(res - 1n);
    assert.ok(need <= outCapacity);
    return decoder.decode(bytes(outBuf, need));
  }

  return {
    api,
    allocate,
    bytes,
    write,
    argStride,
    runStride,
    poBuf,
    poCapacity,
    outBuf,
    outCapacity,
    locBuf,
    ctxBuf,
    idBuf,
    patBuf,
    argBuf,
    argPoolBuf,
    runsBuf,
    maxArgs,
    maxRuns,
    stageArgs,
    compilePo,
    allocCatalogSlot,
    compilePoInto,
    loadCatalog,
    catalogCount,
    lookup,
    plural,
    pluralName,
    format,
    formatRich,
    readRuns,
    resolveFormat,
    formatNumber,
    canonicalLocale,
    allocs: () => api.poraintl_allocs(),
    close,
  };
}
