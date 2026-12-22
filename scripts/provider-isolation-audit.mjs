#!/usr/bin/env node
/**
 * Provider-isolation ratchet (AGENTS.md "Shared code is provider-agnostic").
 *
 * Counts string literals that are exactly a provider id (`"codex"`, `'qwen'`)
 * in shared runtime, UI and host code, TypeScript and Rust, i.e. everything
 * outside the provider folders. A Rust file named after a provider
 * (`codex.rs`, `codex_client.rs`) also belongs to it. Existing uses are recorded
 * in `provider-isolation-baseline.json`; the audit fails when a file gains uses or a new file starts using them, and
 * reports files whose debt shrank so the baseline can be lowered with
 * `--update`. Provider ids are the lowercase provider plugin folders under
 * `src/renderer/components/providers/` (excluding shared subdirectories),
 * so a new provider is covered without editing this script.
 *
 * Usage: node scripts/provider-isolation-audit.mjs [--update] [--root <dir>]
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCANNED_ROOTS = ["src", "native"];
const PROVIDER_TERRITORY = [
  "src/supervisor/agents/",
  "src/renderer/components/providers/",
  "src/shared/agents/",
  "src/renderer/locales/",
  "native/hostd/src/native_supervisor/providers/",
  "native/hostd/src/native_supervisor/detection/providers/",
  "native/hostd/src/native_supervisor/usage/collectors/",
];
// Shared agent runtime layers live under src/supervisor/agents/ for colocation,
// but MUST stay provider-agnostic (AGENTS.md "Shared code is provider-agnostic").
const SHARED_AGENT_SUBTREES = ["src/supervisor/agents/base/"];
const SOURCE_FILE = /\.(?:ts|tsx|mts|mjs|rs)$/u;
const EXCLUDED_FILE =
  /(?:\.test\.|\.d\.ts$|[/_]tests?\.rs$|\/(?:__fixtures__|fixtures|generated|tests|benches)\/)/u;
const EXCLUDED_DIRECTORY = /\/(?:target|node_modules)$/u;
/** An inline Rust test module. rustfmt puts the closing brace at the same indent. */
const RUST_TEST_MODULE = /^( *)#\[cfg\(test\)\]\n(?:\1#.*\n)*\1mod \w+ \{\n[\s\S]*?^\1\}$/gmu;
/** `"cursor"` as the name of a paging field, not the provider. */
const RUST_PAGING_FIELD = /"cursor"(?=:)|\["cursor"\]|(?:\.get\(|_str\(\w+, )"cursor"\)/gu;

function isProviderTerritory(path) {
  const normalized = `${path}/`;
  if (SHARED_AGENT_SUBTREES.some((prefix) => normalized.startsWith(prefix))) return false;
  return PROVIDER_TERRITORY.some((prefix) => normalized.startsWith(prefix));
}

function mayContainSharedSubtree(path) {
  const normalized = `${path}/`;
  return SHARED_AGENT_SUBTREES.some((prefix) => prefix.startsWith(normalized));
}

const SHARED_RENDERER_DIRS = new Set(["common", "settings"]);

export function providerIds(root) {
  return readdirSync(join(root, "src/renderer/components/providers"), { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        /^[a-z][a-z0-9]*$/u.test(entry.name) &&
        !SHARED_RENDERER_DIRS.has(entry.name),
    )
    .map((entry) => entry.name)
    .sort();
}

function sourceFiles(root, directory, files = []) {
  if (!existsSync(join(root, directory))) return files;
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRECTORY.test(path)) continue;
      if (isProviderTerritory(path) && !mayContainSharedSubtree(path)) continue;
      sourceFiles(root, path, files);
    } else if (
      !isProviderTerritory(path) &&
      SOURCE_FILE.test(entry.name) &&
      !EXCLUDED_FILE.test(path)
    ) {
      files.push(path);
    }
  }
  return files;
}

export function countProviderLiterals(root, ids = providerIds(root)) {
  const literal = new RegExp(`(["'\`])(?:${ids.join("|")})\\1`, "gu");
  const ownRustFile = new RegExp(`/(?:${ids.join("|")})(?:_\\w+)?\\.rs$`, "u");
  const counts = {};
  for (const scanned of SCANNED_ROOTS) {
    for (const file of sourceFiles(root, scanned)) {
      if (ownRustFile.test(file)) continue;
      let source = readFileSync(join(root, file), "utf8");
      if (file.endsWith(".rs")) {
        source = source
          .replaceAll("\r\n", "\n")
          .replace(RUST_TEST_MODULE, "")
          .replace(RUST_PAGING_FIELD, "");
      }
      const matches = source.match(literal);
      if (matches) counts[file.split(sep).join("/")] = matches.length;
    }
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

export function compareToBaseline(current, baseline) {
  const regressions = [];
  const improvements = [];
  for (const [file, count] of Object.entries(current)) {
    const allowed = baseline[file] ?? 0;
    if (count > allowed) regressions.push({ file, count, allowed });
    else if (count < allowed) improvements.push({ file, count, allowed });
  }
  for (const [file, allowed] of Object.entries(baseline)) {
    if (!(file in current)) improvements.push({ file, count: 0, allowed });
  }
  return { regressions, improvements };
}

export function main(argv = process.argv.slice(2)) {
  const rootIndex = argv.indexOf("--root");
  const root = resolve(
    rootIndex >= 0 ? argv[rootIndex + 1] : fileURLToPath(new URL("..", import.meta.url)),
  );
  const baselinePath = join(root, "scripts/provider-isolation-baseline.json");
  const current = countProviderLiterals(root);
  if (argv.includes("--update")) {
    writeFileSync(baselinePath, `${JSON.stringify(current, null, 2)}\n`);
    process.stdout.write(
      `provider-isolation: baseline updated (${Object.keys(current).length} files)\n`,
    );
    return 0;
  }
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  const { regressions, improvements } = compareToBaseline(current, baseline);
  for (const { file, count, allowed } of improvements) {
    process.stdout.write(
      `provider-isolation: ${file} dropped to ${count} (baseline ${allowed}); run with --update\n`,
    );
  }
  if (regressions.length === 0) {
    process.stdout.write("provider-isolation: no new provider literals in shared code\n");
    return 0;
  }
  for (const { file, count, allowed } of regressions) {
    process.stderr.write(
      `provider-isolation: ${file} has ${count} provider-id literal(s), baseline allows ${allowed}. ` +
        "Move provider behavior behind a named capability declared in the provider folder " +
        "(.agents/docs/agent-adapters.md#provider-isolation--hard-rules).\n",
    );
  }
  return 1;
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) process.exitCode = main();
