import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  model,
  loadLingui,
  RUN_TAG_SPAN,
  RUN_SELF_CLOSING,
  NO_TAG_ID,
} from "./benchmarks/model.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const localesDir = join(repoRoot, "src", "renderer", "locales");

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
const EXTRA_CLDR_LOCALES = [
  "ar",
  "cs",
  "sk",
  "lt",
  "lv",
  "sl",
  "ro",
  "he",
  "cy",
  "ga",
  "it",
  "nl",
  "sv",
  "da",
  "nb",
  "fi",
  "hu",
  "id",
  "th",
  "pt-PT",
];
const PLURAL_COUNTS = [0, 1, 2, 3, 4, 5, 11, 21, 22, 100, 101, 1234];

function extractPlaceholders(pattern) {
  const names = new Set();
  const re = /\{\s*([A-Za-z0-9_]+)\s*(?:,|\})/g;
  let match;
  while ((match = re.exec(pattern)) !== null) {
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

function stripNumericRichTags(formatted) {
  return formatted.replace(/<\/?[0-9]+\/?>/g, "");
}

const lingui = loadLingui();
const m = model();
const primarySlot = m.allocCatalogSlot(2 * 1024 * 1024);
const fallbackSlot = m.allocCatalogSlot(2 * 1024 * 1024);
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
  let poLocaleCount = 0;
  let totalEntries = 0;
  let totalFormatted = 0;
  let totalRichChecked = 0;

  // 1. Real Poracode .po catalogs (all 13 locales, 71,617 entries) when Lingui + locales are present
  if (lingui && existsSync(localesDir)) {
    const fmtPo = lingui.formatPo.formatter();
    const { setupI18n } = lingui.core;
    const { compileMessage } = lingui;
    const poLocales = readdirSync(localesDir).sort();
    assert.equal(poLocales.length, 13, "expected 13 Poracode locales");
    poLocaleCount = poLocales.length;

    for (const loc of poLocales) {
      const poPath = join(localesDir, loc, "messages.po");
      const poText = readFileSync(poPath, "utf8");
      const poBytes = Buffer.from(poText, "utf8");
      const expectedCatalog = fmtPo.parse(poText);
      const expectedEntries = Object.entries(expectedCatalog);

      const compiled = m.compilePoInto(poBytes, primarySlot);
      assert.ok(compiled, `${loc}: poraintl_compile_po failed`);
      assert.equal(
        compiled.count,
        expectedEntries.length,
        `${loc}: catalog count mismatch (${compiled.count} vs ${expectedEntries.length})`,
      );
      totalEntries += compiled.count;

      // Verify msgctxt collision isolation on every locale (must exist, never silently skip)
      for (const [ctx, id] of [
        ["", "All"],
        ["modelVisibilityFilter", "All"],
        ["", "More"],
        ["threadDockOverflow", "More"],
      ]) {
        const want = expectedEntries.find(
          ([, entry]) => (entry.context || "") === ctx && entry.message === id,
        );
        assert.ok(want, `${loc}: missing expected msgctxt fixture ${ctx}|${id}`);
        const got = m.lookup(compiled, ctx, id);
        checkEq(`po-msgctxt:${loc}`, `${ctx}|${id}`, got, want[1].translation);
      }

      const i18n = setupI18n({ locale: loc, messages: { [loc]: {} } });
      for (let idx = 0; idx < expectedEntries.length; idx++) {
        const [, entry] = expectedEntries[idx];
        const ctx = entry.context || "";
        const id = entry.message;
        const tr = entry.translation;

        if (loc === "en" || loc === "uk" || idx % 25 === 0) {
          const got = m.lookup(compiled, ctx, id);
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
            const got = m.format(loc, tr, args);
            checkEq(`icu-real:${loc}:${c}`, tr.slice(0, 60), got, want);
            totalFormatted++;
          }
          if (isRich) {
            const args = makeArgsForMessage(tr, 2);
            const plain = i18n._("__k", args);
            const rich = m.formatRich(loc, tr, args);
            assert.ok(rich, `${loc}: formatRich failed on ${tr}`);
            if (tr.includes("<objective>")) {
              assert.ok(
                rich.text.includes("<objective>"),
                `${loc}: unmatched <objective> must stay literal`,
              );
            }
            if (/<[0-9]+\/>|<([0-9]+)>[\s\S]*?<\/\1>/.test(plain)) {
              checkEq(
                `icu-rich-strip:${loc}`,
                tr.slice(0, 60),
                rich.text,
                stripNumericRichTags(plain),
              );
              const hasTagRun = rich.runs.some(
                (r) => r.kind === RUN_TAG_SPAN || r.kind === RUN_SELF_CLOSING,
              );
              assert.ok(hasTagRun, `${loc}: expected tag run for ${tr}`);
              for (let rIdx = 0; rIdx < rich.runs.length; rIdx++) {
                const r = rich.runs[rIdx];
                if (r.depth === 0) {
                  assert.equal(r.parent, NO_TAG_ID);
                } else {
                  assert.ok(r.parent < rIdx, `${loc}: parent must precede child in preorder`);
                  assert.equal(rich.runs[r.parent].depth, r.depth - 1);
                }
              }
            }
            totalRichChecked++;
          }
        }
      }
    }
  }

  // 2. Differential Intl.PluralRules across all 14 Poracode + 20 extra CLDR locales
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
  for (const loc of [...ALL_14_LOCALES, ...EXTRA_CLDR_LOCALES]) {
    const prCard = new Intl.PluralRules(loc, { type: "cardinal" });
    const prOrd = new Intl.PluralRules(loc, { type: "ordinal" });
    for (const [n] of pluralNums) {
      checkEq(`plural-card:${loc}`, String(n), m.pluralName(loc, n), prCard.select(n));
      checkEq(
        `plural-ord:${loc}`,
        String(n),
        m.pluralName(loc, n, { ordinal: true }),
        prOrd.select(n),
      );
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
        m.pluralName(loc, n, { fracDigits: frac }),
        prDec.select(n),
      );
      const prOrdDec = new Intl.PluralRules(loc, {
        type: "ordinal",
        minimumFractionDigits: frac,
        maximumFractionDigits: frac,
      });
      checkEq(
        `plural-ord-dec:${loc}`,
        `${n}(v=${frac})`,
        m.pluralName(loc, n, { ordinal: true, fracDigits: frac }),
        prOrdDec.select(n),
      );
      pluralChecks += 2;
    }
  }

  // 3. Differential Intl.NumberFormat across all 14 locales
  let numberChecks = 0;
  for (const loc of ALL_14_LOCALES) {
    const nfDec = new Intl.NumberFormat(loc);
    const nfInt = new Intl.NumberFormat(loc, { maximumFractionDigits: 0 });
    const nfPct = new Intl.NumberFormat(loc, { style: "percent" });
    const nfCmp = new Intl.NumberFormat(loc, { notation: "compact", compactDisplay: "short" });
    for (const v of [0, -0, 42, 1234.56, 10000.5, -98765.43, 9007199254740991]) {
      checkEq(
        `num-dec:${loc}`,
        String(v),
        m.formatNumber(loc, v, 0, 0, 3),
        nfDec.format(v === 0 ? 0 : v),
      );
      numberChecks++;
    }
    for (const v of [1234.6, -42.4]) {
      checkEq(`num-int:${loc}`, String(v), m.formatNumber(loc, v, 1, 0, 0), nfInt.format(v));
      numberChecks++;
    }
    for (const v of [0.42, -0.42, 1.0]) {
      checkEq(`num-pct:${loc}`, String(v), m.formatNumber(loc, v, 2, 0, 0), nfPct.format(v));
      numberChecks++;
    }
    for (const v of [999, 1000, 1200, 10000, 999999, 1500000, 2000000000, 1000000000000]) {
      checkEq(`num-cmp:${loc}`, String(v), m.formatNumber(loc, v, 3, 0, 1), nfCmp.format(v));
      numberChecks++;
    }
  }

  // 4. Synthetic ICU corpus: selectordinal, select, offset, nested, quoted `#`, rich tags, gettext
  if (lingui) {
    const synthI18n = lingui.core.setupI18n({ locale: "en", messages: { en: {} } });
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
      ["en", "{c, plural, one {'#}'} other {x}}", { c: 1 }],
      ["en", "{c, plural, one {'# {'} other {x}}", { c: 1 }],
      ["en", "{n, number}", { n: 12345.67 }],
      ["fr", "{n, number, percent}", { n: 0.42 }],
      ["tr", "{n, number, percent}", { n: 0.42 }],
    ];
    for (const [loc, pat, args] of synthCases) {
      synthI18n.load(loc, { k: lingui.compileMessage(pat) });
      synthI18n.activate(loc);
      checkEq(`synth:${loc}`, pat.slice(0, 48), m.format(loc, pat, args), synthI18n._("k", args));
    }
  }
  checkEq(
    "synth-int",
    "de",
    m.format("de", "{n, number, integer}", { n: 1234.6 }),
    new Intl.NumberFormat("de", { maximumFractionDigits: 0 }).format(1234.6),
  );
  // Regression checks: large float selectordinal (no Wasm trap), `--5.5`, inner `</0>` in plural
  checkEq(
    "ord-big",
    "en",
    m.format("en", "{n, selectordinal, one {#st} other {big}}", { n: 1e19 }),
    "big",
  );
  checkEq("double-minus", "en", m.format("en", "{n, number}", { n: "--5.5" }), "NaN");
  const innerClose = m.formatRich("en", "<0>hello {c, plural, one {a</0>b} other {ok}}</0>", {
    c: 1,
  });
  assert.ok(innerClose && innerClose.text === "hello a</0>b" && innerClose.runs[0].end === 12);

  // BCP-47 canonicalization
  checkEq("bcp47", "zh_hant_tw", m.canonicalLocale("zh_hant_tw"), "zh-Hant-TW");
  checkEq("bcp47", "pt_br", m.canonicalLocale("pt_br"), "pt-BR");

  // Classic gettext msgid_plural + fallback resolution
  const gettextPo = `msgid ""\nmsgstr "Language: en\\n"\n\nmsgid "One apple"\nmsgid_plural "{count} apples"\nmsgstr[0] "1 apple"\nmsgstr[1] "{count} apples"\n`;
  const fbPo = `msgid ""\nmsgstr "Language: en\\n"\n\nmsgid "fallback.key"\nmsgstr "From fallback: {v}"\n`;
  const gtCat = m.compilePoInto(gettextPo, primarySlot);
  const fbCat = m.compilePoInto(fbPo, fallbackSlot);
  assert.ok(gtCat && fbCat, "classic gettext & fallback PO compilation failed");
  const gtMsg = m.lookup(gtCat, "", "One apple");
  assert.ok(gtMsg && gtMsg.includes("plural"), `expected synthesized ICU plural, got ${gtMsg}`);
  checkEq(
    "resolve-fallback",
    "fb",
    m.resolveFormat(gtCat, fbCat, "en", "", "fallback.key", { v: "ok" }),
    "From fallback: ok",
  );
  checkEq(
    "resolve-id",
    "raw",
    m.resolveFormat(gtCat, fbCat, "en", "", "Hello {who}", { who: "world" }),
    "Hello world",
  );

  // Malformed inputs must refuse cleanly (return null / 0) without trapping
  assert.equal(m.format("en", "{unclosed", {}), null);
  assert.equal(m.format("en", "{n, plural, one {#}}", { n: 1 }), null);
  assert.equal(m.format("en", Buffer.from([0xff, 0xfe]), {}), null);
  assert.equal(m.formatNumber("en", Number.NaN, 0, 0, 2), null);
  assert.equal(m.formatNumber("en", Number.POSITIVE_INFINITY, 0, 0, 2), null);

  assert.deepEqual(failures, [], `Differential failures:\n${failures.slice(0, 20).join("\n")}`);
  console.log(
    `OK: ${poLocaleCount} real PO catalogs (${totalEntries} entries), ` +
      `${totalFormatted} real ICU formats, ${totalRichChecked} rich checks, ` +
      `${pluralChecks} Intl.PluralRules checks, ${numberChecks} Intl.NumberFormat checks`,
  );
} finally {
  m.close();
}
