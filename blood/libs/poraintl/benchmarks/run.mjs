import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getHeapStatistics } from "node:v8";
import { loadCorpus, WORKLOAD } from "./corpus.mjs";
import { model, loadLingui, ARG_STRING, ARG_INT } from "./model.mjs";
import { native } from "./runtime.mjs";

function time(count, fn, counter) {
  const values = new Float64Array(count);
  const bytesBefore = getHeapStatistics().total_allocated_bytes;
  const allocsBefore = counter?.();
  let last;
  for (let i = 0; i < count; i++) {
    const start = process.hrtime.bigint();
    last = fn(i);
    values[i] = Number(process.hrtime.bigint() - start);
    assert.ok(last);
  }
  const v8Bytes = Math.round((getHeapStatistics().total_allocated_bytes - bytesBefore) / count);
  const bloodAllocs = counter ? Number(counter() - allocsBefore) / count : null;
  values.sort();
  return {
    median_ns: values[count >> 1],
    p95_ns: values[Math.floor(count * 0.95)],
    blood_allocations: bloodAllocs,
    v8_bytes_estimate: v8Bytes,
    last: String(last),
  };
}

const { enPath, ukPath, enPo, ukPo } = loadCorpus();
const lingui = loadLingui();
const m = model();

try {
  const nativeRows = new Map();
  const nativeOut = execFileSync(native("./format.c"), [enPath, ukPath], { encoding: "utf8" })
    .trim()
    .split("\n");
  for (const line of nativeOut) {
    const [name, median, p95, allocs, check] = line.split(" ");
    nativeRows.set(name, {
      median_ns: Number(median),
      p95_ns: Number(p95),
      blood_allocations: Number(allocs),
      check,
    });
  }

  const {
    api,
    write,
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
    maxRuns,
  } = m;

  const enCatBuf = m.allocate(poCapacity);
  const ukCatBuf = m.allocate(poCapacity);
  const enPoLen = write(poBuf, poCapacity, enPo);
  let enCatLen = 0;
  for (let i = 0; i < 4; i++)
    enCatLen = Number(api.poraintl_compile_po(poBuf, enPoLen, enCatBuf, poCapacity));
  const wasmCompileEn = time(
    31,
    () => api.poraintl_compile_po(poBuf, enPoLen, enCatBuf, poCapacity),
    m.allocs,
  );

  const ukPoLen = write(poBuf, poCapacity, ukPo);
  let ukCatLen = 0;
  for (let i = 0; i < 4; i++)
    ukCatLen = Number(api.poraintl_compile_po(poBuf, ukPoLen, ukCatBuf, poCapacity));
  const wasmCompileUk = time(
    31,
    () => api.poraintl_compile_po(poBuf, ukPoLen, ukCatBuf, poCapacity),
    m.allocs,
  );

  const ctxLen = write(ctxBuf, 4096, WORKLOAD.lookupCtx);
  const idLen = write(idBuf, 65536, WORKLOAD.lookupId);
  for (let i = 0; i < 32; i++) {
    assert.ok(
      api.poraintl_lookup(ukCatBuf, ukCatLen, ctxBuf, ctxLen, idBuf, idLen, outBuf, outCapacity),
    );
  }
  const wasmLookup = time(
    501,
    () =>
      api.poraintl_lookup(ukCatBuf, ukCatLen, ctxBuf, ctxLen, idBuf, idLen, outBuf, outCapacity),
    m.allocs,
  );

  const enLocLen = write(locBuf, 256, "en");
  const plainPatLen = write(patBuf, 65536, WORKLOAD.plainPattern);
  const plainArgs = m.stageArgs([
    { name: "branch", kind: ARG_STRING, value: "feat/intl" },
    { name: "count", kind: ARG_INT, value: 42 },
    { name: "base", kind: ARG_STRING, value: "main" },
  ]);
  for (let i = 0; i < 32; i++) {
    assert.ok(
      api.poraintl_format(
        locBuf,
        enLocLen,
        patBuf,
        plainPatLen,
        argBuf,
        plainArgs.count,
        argPoolBuf,
        plainArgs.poolLen,
        outBuf,
        outCapacity,
      ),
    );
  }
  const wasmPlain = time(
    501,
    () =>
      api.poraintl_format(
        locBuf,
        enLocLen,
        patBuf,
        plainPatLen,
        argBuf,
        plainArgs.count,
        argPoolBuf,
        plainArgs.poolLen,
        outBuf,
        outCapacity,
      ),
    m.allocs,
  );

  const richPatLen = write(patBuf, 65536, WORKLOAD.richPatternEn);
  for (let i = 0; i < 32; i++) {
    assert.ok(
      api.poraintl_format_rich(
        locBuf,
        enLocLen,
        patBuf,
        richPatLen,
        argBuf,
        2,
        argPoolBuf,
        plainArgs.poolLen,
        outBuf,
        outCapacity,
        runsBuf,
        maxRuns,
      ),
    );
  }
  const wasmRich = time(
    501,
    () =>
      api.poraintl_format_rich(
        locBuf,
        enLocLen,
        patBuf,
        richPatLen,
        argBuf,
        2,
        argPoolBuf,
        plainArgs.poolLen,
        outBuf,
        outCapacity,
        runsBuf,
        maxRuns,
      ),
    m.allocs,
  );

  const ukLocLen = write(locBuf, 256, "uk");
  const pluralPatLen = write(patBuf, 65536, WORKLOAD.pluralPatternUk);
  const pluralArgs = m.stageArgs([{ name: "0", kind: ARG_INT, value: 23 }]);
  for (let i = 0; i < 32; i++) {
    assert.ok(
      api.poraintl_format(
        locBuf,
        ukLocLen,
        patBuf,
        pluralPatLen,
        argBuf,
        pluralArgs.count,
        argPoolBuf,
        pluralArgs.poolLen,
        outBuf,
        outCapacity,
      ),
    );
  }
  const wasmPlural = time(
    501,
    () =>
      api.poraintl_format(
        locBuf,
        ukLocLen,
        patBuf,
        pluralPatLen,
        argBuf,
        pluralArgs.count,
        argPoolBuf,
        pluralArgs.poolLen,
        outBuf,
        outCapacity,
      ),
    m.allocs,
  );

  const pluralIdLen = write(idBuf, 65536, WORKLOAD.pluralId);
  for (let i = 0; i < 32; i++) {
    assert.ok(
      api.poraintl_resolve_format(
        ukCatBuf,
        ukCatLen,
        enCatBuf,
        enCatLen,
        locBuf,
        ukLocLen,
        0,
        0,
        idBuf,
        pluralIdLen,
        argBuf,
        pluralArgs.count,
        argPoolBuf,
        pluralArgs.poolLen,
        outBuf,
        outCapacity,
      ),
    );
  }
  const wasmResolve = time(
    501,
    () =>
      api.poraintl_resolve_format(
        ukCatBuf,
        ukCatLen,
        enCatBuf,
        enCatLen,
        locBuf,
        ukLocLen,
        0,
        0,
        idBuf,
        pluralIdLen,
        argBuf,
        pluralArgs.count,
        argPoolBuf,
        pluralArgs.poolLen,
        outBuf,
        outCapacity,
      ),
    m.allocs,
  );

  for (let i = 0; i < 32; i++) {
    assert.ok(
      api.poraintl_format_number(
        locBuf,
        ukLocLen,
        WORKLOAD.numberValue,
        0,
        2,
        2,
        outBuf,
        outCapacity,
      ),
    );
  }
  const wasmNumber = time(
    501,
    () =>
      api.poraintl_format_number(
        locBuf,
        ukLocLen,
        WORKLOAD.numberValue,
        0,
        2,
        2,
        outBuf,
        outCapacity,
      ),
    m.allocs,
  );

  const wasmRows = new Map([
    ["compile_po_en", wasmCompileEn],
    ["compile_po_uk", wasmCompileUk],
    ["lookup", wasmLookup],
    ["format_plain", wasmPlain],
    ["format_plural_uk", wasmPlural],
    ["format_rich", wasmRich],
    ["resolve_format", wasmResolve],
    ["format_number", wasmNumber],
  ]);

  /* JS reference benchmarks (@lingui/format-po + @lingui/core + Intl.NumberFormat) */
  const jsRows = new Map();
  if (lingui) {
    const poFmt = lingui.formatPo.formatter();
    const enStr = enPo.toString("utf8");
    const ukStr = ukPo.toString("utf8");
    for (let i = 0; i < 4; i++) poFmt.parse(enStr);
    jsRows.set(
      "compile_po_en",
      time(31, () => Object.keys(poFmt.parse(enStr)).length),
    );
    for (let i = 0; i < 4; i++) poFmt.parse(ukStr);
    jsRows.set(
      "compile_po_uk",
      time(31, () => Object.keys(poFmt.parse(ukStr)).length),
    );

    const ukParsed = poFmt.parse(ukStr);
    const ukByKey = new Map();
    const ukCompiled = {};
    for (const v of Object.values(ukParsed)) {
      const fullKey = (v.context ? `${v.context}\u0004` : "") + v.message;
      const tr = v.translation || v.message;
      ukByKey.set(fullKey, tr);
      if (v.message === WORKLOAD.pluralId && !v.context) {
        ukCompiled[WORKLOAD.pluralId] = lingui.compileMessage(tr);
      }
    }
    const lookupFullKey = `${WORKLOAD.lookupCtx}\u0004${WORKLOAD.lookupId}`;
    assert.equal(ukByKey.get(lookupFullKey), "Усі");
    assert.ok(ukCompiled[WORKLOAD.pluralId], "missing Ukrainian plural entry in corpus");

    const i18nUk = lingui.core.setupI18n({ locale: "uk", messages: { uk: ukCompiled } });
    const i18nEn = lingui.core.setupI18n({
      locale: "en",
      messages: {
        en: {
          plain: lingui.compileMessage(WORKLOAD.plainPattern),
          rich: lingui.compileMessage(WORKLOAD.richPatternEn),
        },
      },
    });
    const nfUk = new Intl.NumberFormat("uk", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

    assert.equal(i18nUk._(WORKLOAD.pluralId, { 0: 23 }), "23 змінені файли");
    assert.equal(
      i18nEn._("plain", { branch: "feat/intl", count: 42, base: "main" }),
      "Branch feat/intl has 42 commits ahead of main",
    );
    const stripTags = (s) => s.replace(/<\/?[0-9]+\/?>/g, "");
    assert.equal(
      stripTags(i18nEn._("rich", { branch: "feat/intl", count: 42 })),
      " Switch to feat/intl (42 files)",
    );

    for (let i = 0; i < 32; i++) i18nUk._(WORKLOAD.pluralId, { 0: 23 });
    jsRows.set(
      "lookup",
      time(501, () => ukByKey.get(lookupFullKey)),
    );
    jsRows.set(
      "format_plain",
      time(501, () => i18nEn._("plain", { branch: "feat/intl", count: 42, base: "main" })),
    );
    jsRows.set(
      "format_plural_uk",
      time(501, () => i18nUk._(WORKLOAD.pluralId, { 0: 23 })),
    );
    jsRows.set(
      "format_rich",
      time(501, () => stripTags(i18nEn._("rich", { branch: "feat/intl", count: 42 }))),
    );
    jsRows.set(
      "resolve_format",
      time(501, () => i18nUk._(WORKLOAD.pluralId, { 0: 23 })),
    );
    jsRows.set(
      "format_number",
      time(501, () => nfUk.format(WORKLOAD.numberValue)),
    );
  }

  for (const [name, nat] of nativeRows) {
    const w = wasmRows.get(name);
    assert.equal(w.last, nat.check, `Native vs Wasm result mismatch on ${name}`);
    if (!name.startsWith("compile_po")) {
      assert.equal(nat.blood_allocations, 0, `Native hot path allocated on ${name}`);
      assert.equal(w.blood_allocations, 0, `Wasm hot path allocated on ${name}`);
    }
    const row = {
      workload: name,
      native: {
        median_ns: nat.median_ns,
        p95_ns: nat.p95_ns,
        blood_allocations: nat.blood_allocations,
      },
      wasm: {
        median_ns: w.median_ns,
        p95_ns: w.p95_ns,
        blood_allocations: w.blood_allocations,
        v8_bytes_estimate: w.v8_bytes_estimate,
      },
    };
    const js = jsRows.get(name);
    if (js) {
      row.js = {
        median_ns: js.median_ns,
        p95_ns: js.p95_ns,
        v8_bytes_estimate: js.v8_bytes_estimate,
      };
    }
    console.log(JSON.stringify(row));
  }
} finally {
  m.close();
}
