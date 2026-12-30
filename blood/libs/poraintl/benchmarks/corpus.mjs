import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const localesDir = join(repoRoot, "src/renderer/locales");

export const WORKLOAD = {
  lookupCtx: "modelVisibilityFilter",
  lookupId: "All",
  pluralId: "{0, plural, one {# changed file} other {# changed files}}",
  pluralPatternUk:
    "{0, plural, one {# змінений файл} few {# змінені файли} many {# змінених файлів} other {# зміненого файлу}}",
  plainPattern: "Branch {branch} has {count} commits ahead of {base}",
  richPatternUk: "<0>{envLabel}</0> виконав {percent}% ваших запитів за тиждень",
  richPatternEn: "<1/> Switch to <0>{branch}</0> ({count, plural, one {# file} other {# files}})",
  numberValue: 1234567.89,
};

export function localePoPath(locale) {
  const path = join(localesDir, locale, "messages.po");
  assert.ok(existsSync(path), `Missing locale catalog: ${path}`);
  return path;
}

export function loadCorpus() {
  const enPath = localePoPath("en");
  const ukPath = localePoPath("uk");
  const enPo = readFileSync(enPath);
  const ukPo = readFileSync(ukPath);
  return {
    enPath,
    ukPath,
    enPo,
    ukPo,
    workload: WORKLOAD,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = resolve(process.argv[2] ?? ".");
  const { enPo, ukPo } = loadCorpus();
  writeFileSync(join(outDir, "en.po"), enPo);
  writeFileSync(join(outDir, "uk.po"), ukPo);
  console.log(`Prepared corpus: en.po (${enPo.length} bytes), uk.po (${ukPo.length} bytes)`);
}
