import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setupI18n } from "@lingui/core";
import { formatter as poFormatter } from "@lingui/format-po";
import { compileMessage } from "@lingui/message-utils/compileMessage";
import { model } from "./benchmarks/model.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const localesDir = join(repoRoot, "src", "renderer", "locales");

const PLURAL_CATS = ["zero", "one", "two", "few", "many", "other"];
const ALL_14_LOCALES = [
  "de",
  "en",
  "es",
  "fr",
  "ja",
  "ko",
  "pl",
  "pt-BR",
  "ru",
  "tr",
  "uk",
  "vi",
  "zh-CN",
  "zh-TW",
];
const PLURAL_COUNTS = [0, 1, 2, 3, 4, 5, 11, 21, 22, 100, 101, 1234];

function createDriver(m) {
  const api = m.api;
  const argStride = api.poraintl_arg_bytes();
  const runStride = api.poraintl_run_bytes();
  assert.equal(argStride, 40, "FfiArg stride");
  assert.equal(runStride, 32, "RichRun stride");

  const capPo = 2 * 1024 * 1024;
  const capCat = 2 * 1024 * 1024;
  const capBuf = 65536;
  const maxArgs = 64;
  const maxRuns = 256;

  const alloc = (n) => {
    const ptr = api.blood_alloc(Math.max(1, n), 16) >>> 0;
    assert.ok(ptr !== 0, "wasm alloc failed");
    return ptr;
  };
  const blocks = [];
  const take = (n) => {
    const p = alloc(n);
    blocks.push([p, Math.max(1, n)]);
    return p;
  };

  const poPtr = take(capPo);
  const catPtr = take(capCat);
  const fbCatPtr = take(capCat);
  const locPtr = take(128);
  const ctxPtr = take(4096);
  const idPtr = take(4096);
  const patPtr = take(capBuf);
  const argPtr = take(maxArgs * argStride);
  const poolPtr = take(capBuf);
  const outPtr = take(capBuf);
  const runPtr = take(maxRuns * runStride);

  const mem = () => new Uint8Array(api.memory.buffer);
  const writeStr = (ptr, cap, s) => {
    const b = Buffer.isBuffer(s) || s instanceof Uint8Array ? s : Buffer.from(s, "utf8");
    assert.ok(b.length <= cap, `buffer overflow: ${b.length} > ${cap}`);
    mem().set(b, ptr);
    return b.length;
  };
  const readStr = (ptr, len) => Buffer.from(api.memory.buffer, ptr, len).toString("utf8");

  function encodeArgs(obj) {
    const entries = Object.entries(obj || {});
    assert.ok(entries.length <= maxArgs);
    const dv = new DataView(api.memory.buffer);
    let poolOff = 0;
    for (let i = 0; i < entries.length; i++) {
      const [name, val] = entries[i];
      const nameBytes = Buffer.from(name, "utf8");
      mem().set(nameBytes, poolPtr + poolOff);
      const nameOff = poolOff;
      poolOff += nameBytes.length;

      let kind = 0;
      let strOff = 0;
      let strLen = 0;
      let intVal = 0n;
      let floatVal = 0;
      if (typeof val === "number") {
        if (Number.isInteger(val) && Number.isSafeInteger(val)) {
          kind = 1;
          intVal = BigInt(val);
        } else {
          kind = 2;
          floatVal = val;
        }
      } else {
        const sBytes = Buffer.from(String(val), "utf8");
        mem().set(sBytes, poolPtr + poolOff);
        strOff = poolOff;
        strLen = sBytes.length;
        poolOff += sBytes.length;
      }
      const base = argPtr + i * argStride;
      dv.setUint32(base + 0, nameOff, true);
      dv.setUint32(base + 4, nameBytes.length, true);
      dv.setUint32(base + 8, kind, true);
      dv.setUint32(base + 12, 0, true);
      dv.setUint32(base + 16, strOff, true);
      dv.setUint32(base + 20, strLen, true);
      dv.setBigInt64(base + 24, intVal, true);
      dv.setFloat64(base + 32, floatVal, true);
    }
    return { count: entries.length, poolLen: poolOff };
  }

  return {
    api,
    compilePo(poBytes, targetPtr = catPtr) {
      const n = writeStr(poPtr, capPo, poBytes);
      const res = Number(api.poraintl_compile_po(poPtr, n, targetPtr, capCat));
      if (res === 0) return null;
      assert.ok(res <= capCat);
      return { ptr: targetPtr, len: res, count: api.poraintl_catalog_count(targetPtr, res) };
    },
    lookup(cat, ctx, id) {
      const cl = writeStr(ctxPtr, 4096, ctx || "");
      const il = writeStr(idPtr, 4096, id);
      const res = Number(
        api.poraintl_lookup(cat.ptr, cat.len, ctxPtr, cl, idPtr, il, outPtr, capBuf),
      );
      if (res === 0) return null;
      const len = res - 1;
      assert.ok(len <= capBuf);
      return readStr(outPtr, len);
    },
    format(locale, pattern, argsObj = {}) {
      const ll = writeStr(locPtr, 128, locale);
      const pl = writeStr(patPtr, capBuf, pattern);
      const { count, poolLen } = encodeArgs(argsObj);
      const res = Number(
        api.poraintl_format(
          locPtr,
          ll,
          patPtr,
          pl,
          argPtr,
          count,
          poolPtr,
          poolLen,
          outPtr,
          capBuf,
        ),
      );
      if (res === 0) return null;
      const len = res - 1;
      assert.ok(len <= capBuf);
      return readStr(outPtr, len);
    },
    formatRich(locale, pattern, argsObj = {}) {
      const ll = writeStr(locPtr, 128, locale);
      const pl = writeStr(patPtr, capBuf, pattern);
      const { count, poolLen } = encodeArgs(argsObj);
      const packed = api.poraintl_format_rich(
        locPtr,
        ll,
        patPtr,
        pl,
        argPtr,
        count,
        poolPtr,
        poolLen,
        outPtr,
        capBuf,
        runPtr,
        maxRuns,
      );
      if (packed === 0n) return null;
      const runCount = Number(packed >> 32n) - 1;
      const textLen = Number(packed & 0xffffffffn);
      assert.ok(runCount >= 0 && runCount <= maxRuns && textLen <= capBuf);
      const text = readStr(outPtr, textLen);
      const dv = new DataView(api.memory.buffer);
      const patBytes = Buffer.from(pattern, "utf8");
      const runs = [];
      for (let i = 0; i < runCount; i++) {
        const b = runPtr + i * runStride;
        const kind = dv.getUint32(b + 0, true);
        const tagId = dv.getUint32(b + 4, true);
        const tagOff = dv.getUint32(b + 8, true);
        const tagLen = dv.getUint32(b + 12, true);
        const start = dv.getUint32(b + 16, true);
        const end = dv.getUint32(b + 20, true);
        const depth = dv.getUint32(b + 24, true);
        const parent = dv.getUint32(b + 28, true);
        assert.ok(start <= end && end <= textLen);
        const tagName =
          tagLen > 0 ? patBytes.subarray(tagOff, tagOff + tagLen).toString("utf8") : "";
        runs.push({ kind, tagId, tagName, start, end, depth, parent });
      }
      return { text, runs };
    },
    resolveFormat(primary, fallback, locale, ctx, id, argsObj = {}) {
      const ll = writeStr(locPtr, 128, locale);
      const cl = writeStr(ctxPtr, 4096, ctx || "");
      const il = writeStr(idPtr, 4096, id);
      const { count, poolLen } = encodeArgs(argsObj);
      const res = Number(
        api.poraintl_resolve_format(
          primary.ptr,
          primary.len,
          fallback.ptr,
          fallback.len,
          locPtr,
          ll,
          ctxPtr,
          cl,
          idPtr,
          il,
          argPtr,
          count,
          poolPtr,
          poolLen,
          outPtr,
          capBuf,
        ),
      );
      if (res === 0) return null;
      return readStr(outPtr, res - 1);
    },
    plural(locale, ordinal, n, fracDigits = 0) {
      const ll = writeStr(locPtr, 128, locale);
      const idx = api.poraintl_plural(locPtr, ll, ordinal ? 1 : 0, n, fracDigits);
      if (idx === 0xffffffff) return null;
      return PLURAL_CATS[idx];
    },
    formatNumber(locale, value, style, minFrac = 0, maxFrac = 3) {
      const ll = writeStr(locPtr, 128, locale);
      const res = Number(
        api.poraintl_format_number(locPtr, ll, value, style, minFrac, maxFrac, outPtr, capBuf),
      );
      if (res === 0) return null;
      return readStr(outPtr, res - 1);
    },
    canonicalLocale(raw) {
      const ll = writeStr(locPtr, 128, raw);
      const res = Number(api.poraintl_canonical_locale(locPtr, ll, outPtr, capBuf));
      if (res === 0) return null;
      return readStr(outPtr, res - 1);
    },
    fbCatPtr,
    close() {
      for (const [ptr, size] of blocks.reverse()) api.blood_free(ptr, size);
      blocks.length = 0;
    },
  };
}

function extractPlaceholders(pattern) {
  const names = new Set();
  const re = /\{\s*([A-Za-z0-9_]+)\s*(?:,|\})/g;
  let match;
  while ((match = re.exec(pattern)) !== null) {
    // Skip ICU quoted occurrences like '{branch}'
    const idx = match.index;
    if (idx > 0 && pattern[idx - 1] === "'") continue;
    names.add(match[1]);
  }
  return [...names];
}

function makeArgsForMessage(pattern, countVal) {
  const args = {};
  for (const name of extractPlaceholders(pattern)) {
    const isPluralVar = new RegExp(`\\{\\s*${name}\\s*,\\s*(plural|selectordinal|number)\\b`).test(
      pattern,
    );
    if (isPluralVar || /count|num|total|index|size|len|days|hours|mins|files|items/i.test(name)) {
      args[name] = countVal;
    } else {
      args[name] = `val_${name}`;
    }
  }
  return args;
}

const m = model();
const d = createDriver(m);
const failures = [];

function checkEq(group, id, actual, expected) {
  if (actual !== expected) {
    if (process.env.DETAIL) console.error(JSON.stringify({ group, id, actual, expected }));
    failures.push(
      `${group} ${id}: got ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`,
    );
  }
}

try {
  // 1. Real Poracode .po catalogs (all 13 locales, 71,617 entries)
  const fmtPo = poFormatter();
  const poLocales = readdirSync(localesDir).sort();
  assert.equal(poLocales.length, 13, "expected 13 Poracode locales");

  let totalEntries = 0;
  let totalFormatted = 0;
  let totalRichChecked = 0;

  for (const loc of poLocales) {
    const poPath = join(localesDir, loc, "messages.po");
    const poText = readFileSync(poPath, "utf8");
    const poBytes = Buffer.from(poText, "utf8");
    const expectedCatalog = fmtPo.parse(poText);
    const expectedEntries = Object.entries(expectedCatalog);

    const compiled = d.compilePo(poBytes);
    assert.ok(compiled, `${loc}: poraintl_compile_po failed`);
    assert.equal(
      compiled.count,
      expectedEntries.length,
      `${loc}: catalog count mismatch (${compiled.count} vs ${expectedEntries.length})`,
    );
    totalEntries += compiled.count;

    // Verify msgctxt collision isolation on every locale
    for (const [ctx, id] of [
      ["", "All"],
      ["modelVisibilityFilter", "All"],
      ["", "More"],
      ["threadDockOverflow", "More"],
    ]) {
      const want = expectedEntries.find(
        ([, entry]) => (entry.context || "") === ctx && entry.message === id,
      );
      if (want) {
        const got = d.lookup(compiled, ctx, id);
        checkEq(`po-msgctxt:${loc}`, `${ctx}|${id}`, got, want[1].translation);
      }
    }

    // Full lookup parity on en & uk; all plurals, rich tags, quotes & sampled entries on all 13
    const i18n = setupI18n({ locale: loc, messages: { [loc]: {} } });
    for (let idx = 0; idx < expectedEntries.length; idx++) {
      const [, entry] = expectedEntries[idx];
      const ctx = entry.context || "";
      const id = entry.message;
      const tr = entry.translation;

      if (loc === "en" || loc === "uk" || idx % 25 === 0) {
        const got = d.lookup(compiled, ctx, id);
        checkEq(`po-lookup:${loc}`, id.slice(0, 48), got, tr);
      }

      const isPlural = /,\s*plural\b/.test(tr);
      const isRich = /<\/?[A-Za-z0-9_]+\/?>/.test(tr);
      const isQuoted = tr.includes("'{") || tr.includes("''");
      const isSampled = idx % 100 === 0;

      if (isPlural || isRich || isQuoted || isSampled) {
        const compiledLingui = compileMessage(tr);
        i18n.load(loc, { __k: compiledLingui });
        const counts = isPlural ? PLURAL_COUNTS : [1];
        for (const c of counts) {
          const args = makeArgsForMessage(tr, c);
          const want = i18n._("__k", args);
          const got = d.format(loc, tr, args);
          checkEq(`icu-real:${loc}:${c}`, tr.slice(0, 60), got, want);
          totalFormatted++;
        }
        if (isRich) {
          const args = makeArgsForMessage(tr, 2);
          const rich = d.formatRich(loc, tr, args);
          assert.ok(rich, `${loc}: formatRich failed on ${tr}`);
          if (tr.includes("<objective>")) {
            assert.ok(
              rich.text.includes("<objective>"),
              `${loc}: unmatched <objective> must stay literal`,
            );
          }
          totalRichChecked++;
        }
      }
    }
  }

  // 2. Differential Intl.PluralRules across all 14 locales (cardinal & ordinal)
  const pluralNums = [];
  for (let i = 0; i <= 200; i++) pluralNums.push([i, 0]);
  pluralNums.push([1000, 0], [1000000, 0], [1000001, 0]);
  const pluralDecimals = [
    [0.0, 1],
    [0.5, 1],
    [1.0, 1],
    [1.1, 1],
    [1.5, 1],
    [2.0, 1],
    [2.5, 1],
    [1000000.0, 1],
  ];
  let pluralChecks = 0;
  for (const loc of ALL_14_LOCALES) {
    const prCard = new Intl.PluralRules(loc, { type: "cardinal" });
    const prOrd = new Intl.PluralRules(loc, { type: "ordinal" });
    for (const [n] of pluralNums) {
      checkEq(`plural-card:${loc}`, String(n), d.plural(loc, false, n, 0), prCard.select(n));
      checkEq(`plural-ord:${loc}`, String(n), d.plural(loc, true, n, 0), prOrd.select(n));
      pluralChecks += 2;
    }
    for (const [n, frac] of pluralDecimals) {
      const prDec = new Intl.PluralRules(loc, {
        type: "cardinal",
        minimumFractionDigits: frac,
        maximumFractionDigits: frac,
      });
      checkEq(
        `plural-dec:${loc}`,
        `${n}(v=${frac})`,
        d.plural(loc, false, n, frac),
        prDec.select(n),
      );
      pluralChecks++;
    }
  }

  // 3. Differential Intl.NumberFormat across all 14 locales
  let numberChecks = 0;
  for (const loc of ALL_14_LOCALES) {
    const nfDec = new Intl.NumberFormat(loc);
    const nfInt = new Intl.NumberFormat(loc, { maximumFractionDigits: 0 });
    const nfPct = new Intl.NumberFormat(loc, { style: "percent" });
    const nfCmp = new Intl.NumberFormat(loc, { notation: "compact", compactDisplay: "short" });
    for (const v of [0, -0, 42, 1234.56, 10000.5, -98765.43]) {
      checkEq(
        `num-dec:${loc}`,
        String(v),
        d.formatNumber(loc, v, 0, 0, 3),
        nfDec.format(v === 0 ? 0 : v),
      );
      numberChecks++;
    }
    for (const v of [1234.6, -42.4]) {
      checkEq(`num-int:${loc}`, String(v), d.formatNumber(loc, v, 1, 0, 0), nfInt.format(v));
      numberChecks++;
    }
    for (const v of [0.42, -0.42, 1.0]) {
      checkEq(`num-pct:${loc}`, String(v), d.formatNumber(loc, v, 2, 0, 0), nfPct.format(v));
      numberChecks++;
    }
    for (const v of [999, 1000, 1200, 10000, 1500000, 2000000000, 1000000000000]) {
      checkEq(`num-cmp:${loc}`, String(v), d.formatNumber(loc, v, 3, 0, 1), nfCmp.format(v));
      numberChecks++;
    }
  }

  // 4. Synthetic ICU corpus: selectordinal, select, offset, nested, zh-TW, classic gettext msgid_plural
  const synthI18n = setupI18n({ locale: "en", messages: { en: {} } });
  const synthCases = [
    ["en", "{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}", { n: 1 }],
    ["en", "{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}", { n: 2 }],
    ["en", "{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}", { n: 3 }],
    ["en", "{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}", { n: 11 }],
    ["en", "{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}", { n: 22 }],
    ["es", "{n, selectordinal, one {#.º} other {#.º}}", { n: 3 }],
    ["uk", "{n, selectordinal, few {#-й} other {#-й}}", { n: 3 }],
    ["en", "{g, select, male {He} female {She} other {They}}", { g: "female" }],
    ["en", "{g, select, male {He} female {She} other {They}}", {}],
    [
      "en",
      "{c, plural, offset:1 =0 {nobody} =1 {just you} one {you and # other} other {you and # others}}",
      { c: 0 },
    ],
    [
      "en",
      "{c, plural, offset:1 =0 {nobody} =1 {just you} one {you and # other} other {you and # others}}",
      { c: 2 },
    ],
    [
      "en",
      "{c, plural, offset:1 =0 {nobody} =1 {just you} one {you and # other} other {you and # others}}",
      { c: 1235 },
    ],
    [
      "en",
      "{g, select, female {{c, plural, one {She has # cat} other {She has # cats}}} other {{c, plural, one {They have # cat} other {They have # cats}}}}",
      { g: "female", c: 2 },
    ],
    ["en", "{c, plural, one {{d, select, x {#} other {no}}} other {many}}", { c: 1, d: "x" }],
    ["en", "{n, number}", { n: 12345.67 }],
    ["fr", "{n, number, percent}", { n: 0.42 }],
    ["tr", "{n, number, percent}", { n: 0.42 }],
  ];
  for (const [loc, pat, args] of synthCases) {
    synthI18n.load(loc, { k: compileMessage(pat) });
    synthI18n.activate(loc);
    checkEq(`synth:${loc}`, pat.slice(0, 48), d.format(loc, pat, args), synthI18n._("k", args));
  }
  // Inline `{n, number, integer}` (verified against Intl.NumberFormat)
  checkEq(
    "synth-int",
    "de",
    d.format("de", "{n, number, integer}", { n: 1234.6 }),
    new Intl.NumberFormat("de", { maximumFractionDigits: 0 }).format(1234.6),
  );

  // BCP-47 canonicalization & fallback chain (`zh-Hant-TW` -> `zh-TW`)
  checkEq("bcp47", "zh_hant_tw", d.canonicalLocale("zh_hant_tw"), "zh-Hant-TW");
  checkEq("bcp47", "pt_br", d.canonicalLocale("pt_br"), "pt-BR");

  // Classic gettext msgid_plural + fallback resolution
  const gettextPo = `msgid ""\nmsgstr "Language: en\\n"\n\nmsgid "One apple"\nmsgid_plural "{count} apples"\nmsgstr[0] "1 apple"\nmsgstr[1] "{count} apples"\n`;
  const fbPo = `msgid ""\nmsgstr "Language: en\\n"\n\nmsgid "fallback.key"\nmsgstr "From fallback: {v}"\n`;
  const gtCat = d.compilePo(gettextPo);
  const fbCat = d.compilePo(fbPo, d.fbCatPtr);
  assert.ok(gtCat && fbCat, "classic gettext & fallback PO compilation failed");
  const gtMsg = d.lookup(gtCat, "", "One apple");
  assert.ok(gtMsg && gtMsg.includes("plural"), `expected synthesized ICU plural, got ${gtMsg}`);
  checkEq(
    "resolve-fallback",
    "fb",
    d.resolveFormat(gtCat, fbCat, "en", "", "fallback.key", { v: "ok" }),
    "From fallback: ok",
  );
  checkEq(
    "resolve-id",
    "raw",
    d.resolveFormat(gtCat, fbCat, "en", "", "Hello {who}", { who: "world" }),
    "Hello world",
  );

  // Malformed inputs must refuse cleanly (return null / 0) without trapping
  assert.equal(d.format("en", "{unclosed", {}), null);
  assert.equal(d.format("en", "{n, plural, one {#}}", { n: 1 }), null);
  assert.equal(d.format("en", Buffer.from([0xff, 0xfe]), {}), null);
  assert.equal(d.formatNumber("en", Number.NaN, 0, 0, 2), null);
  assert.equal(d.formatNumber("en", Number.POSITIVE_INFINITY, 0, 0, 2), null);

  assert.deepEqual(failures, [], `Differential failures:\n${failures.slice(0, 20).join("\n")}`);
  console.log(
    `OK: ${poLocales.length} real PO catalogs (${totalEntries} entries), ` +
      `${totalFormatted} real ICU formats, ${totalRichChecked} rich checks, ` +
      `${pluralChecks} Intl.PluralRules checks, ${numberChecks} Intl.NumberFormat checks`,
  );
} finally {
  d.close();
  m.close();
}
