/**
 * Conservative proof that a collected Vitest test is a leaf.
 *
 * `vitest related <test>` selects the changed test plus every test that reaches
 * it through the module graph. This helper returns true only when a scan of
 * every candidate code file finds no statically resolvable edge to the test:
 * imports, re-exports, requires, mocks, dynamic imports with literal bounds,
 * `import.meta.glob` patterns, aliases, and package exports/imports all resolve
 * to the same answer. A single uncertain candidate returns false and the
 * planner keeps `vitest related`.
 *
 * Candidate files are selected by path mentions plus import/glob mechanisms,
 * then parsed with the repository's TypeScript scanner. A fully opaque
 * `import(variable)` in a collected test is uncertain and keeps `related`
 * unless its constant value or literal bounds resolve to an external source or
 * a different target. Opaque runtime imports in non-test production source are
 * outside Vitest's static related graph; this helper only inspects those with a
 * statically local literal prefix or suffix there, so its selection matches the
 * native graph rather than claiming runtime independence for them.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { minimatch } from "minimatch";
import { parse as parseJsonc } from "jsonc-parser";
import { createResolver } from "./architecture-imports/resolver.mjs";
import { scanSourceReferences } from "./architecture-imports/scanner.mjs";

const CODE_FILE = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const GLOB_EXCLUDES = [
  "**/node_modules/**",
  "**/dist/**",
  "**/.git/**",
  "**/.turbo/**",
  "**/.poracode/**",
  "**/tmp/**",
];

// Selector suites enumerate changed paths on purpose; they are not runtime
// importers of the paths they mention.
const SCAN_EXCLUDED = new Set([
  "scripts/local-test-impact.test.mjs",
  "scripts/local-test-leaf.test.mjs",
]);

const FALLBACK_PATTERNS = [
  "*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "src/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "protocol/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "website/src/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "packages/*/src/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "tests/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "scripts/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "build/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
];

const CONFIG_PATTERNS = [
  "tsconfig*.json",
  "jsconfig*.json",
  "website/tsconfig*.json",
  "packages/*/tsconfig*.json",
];

const PACKAGE_MANIFESTS = ["package.json", "packages/*/package.json", "website/package.json"];

const MECHANISM =
  /(?:import\s*\(|require\s*\(|import\.meta\.glob|(?:vi|jest)\.(?:mock|doMock|unmock|importActual|importMock))/u;

// Only dynamic sites that Vite or the runtime may resolve without carrying the
// test stem in a literal. Literal imports are already found by the path
// needles, and a literal that reaches the test would contain them.
const COMPUTED_MECHANISM =
  /(?:import\s*\(\s*(?:[^"'`]|["'][^)]*\+|`[^`]*\$\{)|require\s*\(\s*(?:[^"'`]|["'][^)]*\+|`[^`]*\$\{)|import\.meta\.glob|(?:vi|jest)\.(?:mock|doMock|importActual|importMock)\s*\(\s*[^"'`])/u;
const LOCAL_COMPUTED =
  /(?:import|require)\s*\(\s*(?:["'`](?:\.|\/|@\/|src\/)|["'`][^"'`]*\+|`[^`]*\$\{)/u;
const GLOB_MECHANISM = /import\.meta\.glob/u;
const ESCAPED_SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*|\brequire\s*\(|\bimport\s*\()\s*["'][^"'\n]*\\[ux](?:\{|[0-9a-fA-F])/u;
const TEST_FILE = /\.test\.tsx?$/u;
const NON_COLLECTED_TEST = /\.(?:perf\.test\.ts|chromium\.test\.tsx)$/u;

function toPosix(path) {
  return path.split(sep).join("/");
}

function repoPath(root, path) {
  if (typeof path !== "string" || path.length === 0 || path.includes("\0")) return null;
  if (isAbsolute(path)) {
    const normalized = toPosix(relative(root, path));
    if (normalized === "" || normalized === ".." || normalized.startsWith("../")) return null;
    return normalized;
  }
  const normalized = toPosix(path).replace(/^\.\//, "");
  if (normalized === "" || normalized === "." || normalized === "..") return null;
  if (normalized.startsWith("../")) return null;
  return normalized;
}

function isExistingFile(root, path) {
  try {
    return fs.statSync(join(root, path)).isFile();
  } catch {
    return false;
  }
}

function readText(root, path) {
  try {
    return fs.readFileSync(join(root, path), "utf8");
  } catch {
    return null;
  }
}

function inScope(scope, importer) {
  return scope === "" || importer === scope || importer.startsWith(`${scope}/`);
}

function matchPattern(pattern, specifier) {
  if (pattern.includes("*")) return wildcardCapture(pattern, specifier);
  return specifier === pattern ? "" : null;
}

function splitTopLevel(body) {
  const parts = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index <= body.length; index += 1) {
    const character = body[index];
    if (character === undefined || (character === "," && depth === 0)) {
      parts.push(body.slice(start, index).trim());
      start = index + 1;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      index = skipQuoted(body, index, character);
      continue;
    }
    if (character === "(" || character === "[" || character === "{") depth += 1;
    else if (character === ")" || character === "]" || character === "}") depth -= 1;
  }
  return parts.filter(Boolean);
}

function configTarget(expression, text, configDirectory, root, seen = new Set()) {
  const trimmed = expression.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z_$][\w$]*$/u.test(trimmed)) {
    if (seen.has(trimmed)) return null;
    seen.add(trimmed);
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const declaration = new RegExp(`\\bconst\\s+${escaped}\\s*=\\s*`, "u").exec(text);
    if (!declaration) return null;
    return configTarget(
      expressionAt(text, declaration.index + declaration[0].length),
      text,
      configDirectory,
      root,
      seen,
    );
  }
  if (/^(?:\/|[A-Za-z]:[\\/])/u.test(trimmed.replace(/^["'`]|["'`]$/gu, "")))
    return trimmed.replace(/^["'`]|["'`]$/gu, "");
  const literals = [...trimmed.matchAll(LITERAL)].map((match) => unquote(match[0]).value);
  if (literals.length > 0 && /^(?:resolve|join|path\.resolve|path\.join)\(/u.test(trimmed)) {
    return join(configDirectory, ...literals);
  }
  if (/^["'`]/u.test(trimmed)) {
    const literal = unquote(trimmed.match(LITERAL)?.[0] ?? "");
    if (literal.value.includes("${")) return null;
    const value = literal.value;
    if (value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value)) return value;
    return join(configDirectory, value);
  }
  return null;
}

function configAliasMappings(root) {
  const mappings = [];
  let uncertain = false;
  const configs = new Set();
  for (const pattern of ["vite.config.*", "vitest*.config.*"]) {
    for (const path of fs.globSync(pattern, { cwd: root, exclude: GLOB_EXCLUDES })) {
      configs.add(toPosix(path));
    }
  }
  for (const configPath of configs) {
    const text = readText(root, configPath);
    if (text === null) {
      uncertain = true;
      continue;
    }
    if (/\bresolveId\s*[:(]/u.test(text)) uncertain = true;
    const configDirectory = dirname(join(root, configPath));
    for (const match of text.matchAll(/\balias\s*:\s*([{[])/gu)) {
      const body = balancedBody(text, match.index + match[0].length);
      for (const entry of splitTopLevel(body)) {
        if (entry.startsWith("{")) {
          const find = /\bfind\s*:\s*([^,}]+)/u.exec(entry)?.[1]?.trim();
          const replacement = /\breplacement\s*:\s*([^,}]+)/u.exec(entry)?.[1]?.trim();
          if (!find || !replacement || find.startsWith("/")) {
            uncertain = true;
            continue;
          }
          const findLiteral = unquote(find).value;
          const target = configTarget(replacement, text, configDirectory, root);
          if (!findLiteral || target === null) {
            uncertain = true;
            continue;
          }
          mappings.push({ pattern: findLiteral, target, scope: "" });
          mappings.push({ pattern: `${findLiteral}/*`, target: `${target}/*`, scope: "" });
          continue;
        }
        const colon = entry.indexOf(":");
        if (colon < 0) {
          uncertain = true;
          continue;
        }
        const keyExpression = entry.slice(0, colon).trim();
        const valueExpression = entry.slice(colon + 1).trim();
        const key = /^["'`]/u.test(keyExpression) ? unquote(keyExpression).value : keyExpression;
        const target = configTarget(valueExpression, text, configDirectory, root);
        if (!key || target === null) {
          uncertain = true;
          continue;
        }
        if (target.includes("/node_modules/") || target.includes("/dist/")) continue;
        mappings.push({ pattern: key, target, scope: "" });
        if (!/\.[cm]?[jt]sx?$/u.test(target)) {
          mappings.push({ pattern: `${key}/*`, target: `${target}/*`, scope: "" });
        }
      }
    }
  }
  return { mappings, uncertain };
}

function loadMappings(root) {
  const aliases = [];
  const packages = [];
  for (const pattern of CONFIG_PATTERNS) {
    for (const configPath of fs.globSync(pattern, { cwd: root, exclude: GLOB_EXCLUDES })) {
      const text = readText(root, configPath);
      if (text === null) return null;
      let config;
      try {
        config = parseJsonc(text);
      } catch {
        return null;
      }
      if (!config || typeof config !== "object") return null;
      const paths = config.compilerOptions?.paths;
      if (!paths || typeof paths !== "object") continue;
      const scope = toPosix(dirname(configPath)).replace(/^\.$/u, "");
      for (const [aliasPattern, targets] of Object.entries(paths)) {
        if (!Array.isArray(targets)) continue;
        for (const target of targets) {
          if (typeof target !== "string" || !target.startsWith(".")) continue;
          aliases.push({
            pattern: aliasPattern,
            target: isAbsolute(target) ? target : join(root, scope, target),
            scope,
          });
        }
      }
    }
  }

  for (const manifestPath of fs.globSync(PACKAGE_MANIFESTS, {
    cwd: root,
    exclude: GLOB_EXCLUDES,
  })) {
    const text = readText(root, manifestPath);
    if (text === null) return null;
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch {
      return null;
    }
    if (!manifest || typeof manifest !== "object") return null;
    const manifestDir = dirname(manifestPath);
    const scope = toPosix(manifestDir).replace(/^\.$/u, "");
    const addTargets = (mappingPattern, value) => {
      const targets = [];
      const collect = (entry) => {
        if (typeof entry === "string") targets.push(entry);
        else if (Array.isArray(entry)) entry.forEach(collect);
        else if (entry && typeof entry === "object") Object.values(entry).forEach(collect);
      };
      collect(value);
      for (const target of targets) {
        if (!target.startsWith("./")) continue;
        packages.push({
          pattern: mappingPattern,
          target: join(root, scope, target),
          scope: mappingPattern.startsWith("#") ? scope : "",
        });
      }
    };
    if (manifest.imports && typeof manifest.imports === "object") {
      for (const [key, value] of Object.entries(manifest.imports)) addTargets(key, value);
    }
    const name = typeof manifest.name === "string" ? manifest.name : null;
    if (name) {
      const exports = manifest.exports;
      if (typeof exports === "string") addTargets(name, exports);
      else if (exports && typeof exports === "object") {
        for (const [key, value] of Object.entries(exports)) {
          if (!key.startsWith(".")) continue;
          addTargets(key === "." ? name : `${name}/${key.slice(2)}`, value);
        }
      }
    }
  }

  const sort = (entries) =>
    entries.sort(
      (left, right) =>
        right.scope.length - left.scope.length || right.pattern.length - left.pattern.length,
    );
  const viteAliases = configAliasMappings(root);
  const mappings = {
    aliases: sort([...aliases, ...viteAliases.mappings]),
    packages: sort(packages),
    uncertain: viteAliases.uncertain,
  };
  return mappings;
}

function expandMapping(pattern, importer, mappings) {
  for (const mapping of mappings) {
    if (!inScope(mapping.scope, importer)) continue;
    const capture = matchPattern(mapping.pattern, pattern);
    if (capture === null) continue;
    if (!mapping.target.includes("*")) return mapping.target;
    return mapping.target.replace("*", capture);
  }
  return null;
}

function resolveAbsolute(root, resolver, target) {
  const resolution = resolver.resolve(target, join(root, "package.json"));
  if (resolution.kind !== "file") return null;
  const path = toPosix(relative(root, resolution.path));
  return path.startsWith("../") ? null : path;
}

function mappingResolvesToTest(root, mapping, capture, resolver, testPath) {
  if (mapping.target.split("*").length > 2) return true;
  const target = mapping.target.includes("*")
    ? mapping.target.replace("*", capture ?? "")
    : mapping.target;
  return resolveAbsolute(root, resolver, target) === testPath;
}

function wildcardCapture(pattern, value) {
  const first = pattern.indexOf("*");
  if (first < 0) return value === pattern ? "" : null;
  const last = pattern.lastIndexOf("*");
  const prefix = pattern.slice(0, first);
  const suffix = pattern.slice(last + 1);
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return null;
  if (value.length < prefix.length + suffix.length) return null;
  if (first !== last) return "";
  return value.slice(prefix.length, value.length - suffix.length);
}

function mappingMayReachTest(root, mapping, testPath, resolver) {
  if (!mapping.target.includes("*")) {
    return resolveAbsolute(root, resolver, mapping.target) === testPath ? "" : null;
  }
  const relativeTarget = toPosix(relative(root, mapping.target));
  if (relativeTarget.startsWith("../")) return null;
  const patterns = [relativeTarget];
  for (const extension of [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]) {
    patterns.push(`${relativeTarget}${extension}`);
  }
  for (const pattern of patterns) {
    const capture = wildcardCapture(pattern, testPath);
    if (capture !== null) return capture;
  }
  return null;
}

function mappingNeedles(mappings, testPath, stem, resolver, root) {
  const needles = new Set();
  for (const mapping of [...mappings.aliases, ...mappings.packages]) {
    const capture = mappingMayReachTest(root, mapping, testPath, resolver);
    if (capture === null) continue;
    if (!mapping.pattern.includes("*")) {
      needles.add(mapping.pattern);
      continue;
    }
    const prefix = mapping.pattern.slice(0, mapping.pattern.indexOf("*"));
    if (prefix === "") continue;
    // A specifier that carries the full stem is already covered by the test
    // needles; only aliases that hide the stem need their own candidate flag.
    if (capture && capture.includes(stem)) continue;
    needles.add(prefix);
  }
  return needles;
}

function candidateNeedles(root, testPath, mappings, resolver) {
  const name = basename(testPath);
  const stem = name.replace(/\.tsx?$/u, "");
  const needles = new Set([testPath, name, stem]);
  for (const needle of mappingNeedles(mappings, testPath, stem, resolver, root)) {
    needles.add(needle);
  }
  return { needles: [...needles], stem };
}

function gitCandidates(root, needles) {
  if (!fs.existsSync(join(root, ".git"))) return null;
  const flags = ["-C", root, "grep", "--untracked", "-l", "-F", "-z"];
  for (const needle of needles) flags.push("-e", needle);
  for (const mechanism of [
    "import(",
    "import (",
    "require(",
    "require (",
    "import.meta.glob",
    "vi.mock",
    "vi.doMock",
    "vi.importActual",
    "vi.importMock",
    "jest.mock",
    "jest.doMock",
    "jest.importActual",
    "jest.importMock",
    "\\u",
    "\\x",
  ]) {
    flags.push("-e", mechanism);
  }
  flags.push("--");
  const result = spawnSync("git", flags, {
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status === null) return null;
  if (result.status === 1) return [];
  if (result.status !== 0) return null;
  return result.stdout.toString("utf8").split("\0").filter(Boolean).map(toPosix);
}

function fallbackCandidates(root, needles) {
  const paths = new Set();
  for (const pattern of FALLBACK_PATTERNS) {
    for (const path of fs.globSync(pattern, { cwd: root, exclude: GLOB_EXCLUDES })) {
      paths.add(toPosix(path));
    }
  }
  const candidates = [];
  for (const path of paths) {
    const text = readText(root, path);
    if (text === null) return null;
    if (
      needles.some((needle) => text.includes(needle)) ||
      MECHANISM.test(text) ||
      ESCAPED_SPECIFIER.test(text)
    ) {
      candidates.push(path);
    }
  }
  return candidates;
}

function specifierResolvesToTest(root, specifier, importer, mappings, resolver, testPath) {
  const clean = specifier.replace(/\?.*$/u, "");
  if (!clean) return false;
  for (const mapping of [...mappings.aliases, ...mappings.packages]) {
    if (!inScope(mapping.scope, importer)) continue;
    const capture = matchPattern(mapping.pattern, clean);
    if (capture === null) continue;
    if (mappingResolvesToTest(root, mapping, capture, resolver, testPath)) return true;
  }
  const resolution = resolver.resolve(clean, join(root, importer));
  if (resolution.kind !== "file") return false;
  return toPosix(relative(root, resolution.path)) === testPath;
}

function globMatchesTest(root, pattern, importer, mappings, testPath) {
  const clean = pattern.replace(/^!/u, "");
  let base = expandMapping(clean, importer, [...mappings.aliases, ...mappings.packages]);
  if (!base) {
    if (clean.startsWith(".")) base = join(root, dirname(importer), clean);
    else if (clean.startsWith("src/") || clean.startsWith("scripts/")) base = join(root, clean);
    else return false;
  }
  const relativePattern = toPosix(relative(root, base));
  if (relativePattern.startsWith("../")) return false;
  const patterns = [relativePattern];
  for (const extension of [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]) {
    patterns.push(`${relativePattern}${extension}`);
  }
  return patterns.some((candidate) => minimatch(testPath, candidate, { dot: true }));
}

function skipQuoted(text, start, quote) {
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === "\\") index += 1;
    else if (text[index] === quote) return index;
  }
  return text.length - 1;
}

function expressionAt(text, offset) {
  let depth = 0;
  for (let index = offset; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"' || character === "'" || character === "`") {
      index = skipQuoted(text, index, character);
      continue;
    }
    if (character === "(" || character === "[" || character === "{") depth += 1;
    else if (character === ")" || character === "]" || character === "}") {
      if (character === ")" && depth === 0) return text.slice(offset, index);
      depth -= 1;
    } else if (character === ";" && depth === 0) {
      return text.slice(offset, index);
    }
  }
  return text.slice(offset);
}

function balancedBody(text, offset) {
  let depth = 0;
  for (let index = offset; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"' || character === "'" || character === "`") {
      index = skipQuoted(text, index, character);
      continue;
    }
    if (character === "(" || character === "[" || character === "{") depth += 1;
    else if (character === ")" || character === "]" || character === "}") {
      if (depth === 0) return text.slice(offset, index);
      depth -= 1;
    }
  }
  return text.slice(offset);
}

function unquote(value) {
  if (value.startsWith("`")) {
    const body = value.slice(1, -1);
    const start = body.indexOf("${");
    const end = body.lastIndexOf("}");
    return {
      value: body,
      prefix: start < 0 ? body.replace(/\\./gu, "") : body.slice(0, start).replace(/\\./gu, ""),
      suffix: start < 0 ? body.replace(/\\./gu, "") : body.slice(end + 1).replace(/\\./gu, ""),
    };
  }
  return { value: value.slice(1, -1), prefix: value.slice(1, -1), suffix: value.slice(1, -1) };
}

const LITERAL = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/gu;

function literalAnalysis(expression) {
  const trimmed = expression.trim();
  const matches = [...trimmed.matchAll(LITERAL)];
  if (matches.length === 0) return { exact: null, prefix: "", suffix: "", literals: [] };
  const first = matches[0];
  const last = matches.at(-1);
  if (matches.length === 1 && first.index === 0 && first[0].length === trimmed.length) {
    return { exact: unquote(first[0]).value, prefix: "", suffix: "", literals: [first[0]] };
  }
  const firstValue = unquote(first[0]);
  const lastValue = unquote(last[0]);
  const prefix = first.index === 0 ? firstValue.prefix : "";
  const suffix = last.index + last[0].length === trimmed.length ? lastValue.suffix : "";
  return { exact: null, prefix, suffix, literals: matches.map((match) => unquote(match[0]).value) };
}

function globArrayOpaque(text) {
  for (const match of text.matchAll(/import\.meta\.glob(?:Eager)?\s*(?:<[^>]*>)?\s*\(/gu)) {
    let index = match.index + match[0].length;
    while (/\s/u.test(text[index] ?? "")) index += 1;
    if (text[index] !== "[") continue;
    const start = index + 1;
    let depth = 0;
    for (index += 1; index < text.length; index += 1) {
      const character = text[index];
      if (character === '"' || character === "'" || character === "`") {
        index = skipQuoted(text, index, character);
        continue;
      }
      if (character === "[" || character === "(" || character === "{") depth += 1;
      else if (character === "]" || character === ")" || character === "}") {
        if (character === "]" && depth === 0) break;
        depth -= 1;
      }
    }
    const body = text.slice(start, index);
    let itemStart = 0;
    depth = 0;
    const items = [];
    for (let cursor = 0; cursor <= body.length; cursor += 1) {
      const character = body[cursor];
      if (character === undefined || (character === "," && depth === 0)) {
        items.push(body.slice(itemStart, cursor).trim());
        itemStart = cursor + 1;
        continue;
      }
      if (character === '"' || character === "'" || character === "`") {
        cursor = skipQuoted(body, cursor, character);
        continue;
      }
      if (character === "[" || character === "(" || character === "{") depth += 1;
      else if (character === "]" || character === ")" || character === "}") depth -= 1;
    }
    if (items.some((item) => item !== "" && literalAnalysis(item).exact === null)) return true;
  }
  return false;
}

function constValues(text, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const declarations = text.match(new RegExp(`\\bconst\\s+${escaped}\\b`, "gu"))?.length ?? 0;
  const mutable = new RegExp(`\\b(?:let|var)\\s+${escaped}\\b`, "gu").test(text);
  if (declarations !== 1 || mutable) return [];
  const imported = text.match(new RegExp(`\\b[A-Za-z_$][\\w$]*\\s+as\\s+${escaped}\\b`, "gu"));
  const parameter = text.match(
    new RegExp(`(?:\\(|,)\\s*${escaped}\\s*:\\s*[^,)=]+[,)]|\\(\\s*${escaped}\\s*\\)\\s*=>`, "gu"),
  );
  if (imported || parameter) return [];
  const pattern = new RegExp(
    `\\bconst\\s+${escaped}\\s*(?::[^=;\\n]+)?=\\s*("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`)`,
    "u",
  );
  const match = pattern.exec(text);
  return match ? [match[1]] : [];
}

function externalLiteral(value) {
  if (/^(?:data:|https?:|node:)/u.test(value)) return true;
  if (value.startsWith(".") || value.startsWith("/")) return false;
  if (value.startsWith("@/") || value.startsWith("src/") || value.startsWith("scripts/"))
    return false;
  if (value.includes(".test.")) return false;
  return true;
}

function expressionMayReach(root, expression, text, importer, mappings, resolver, testPath, seen) {
  const trimmed = expression.trim();
  if (!trimmed) return true;
  if (/^[A-Za-z_$][\w$]*$/u.test(trimmed)) {
    const values = constValues(text, trimmed);
    if (values.length === 0) return true;
    return values.some((value) => {
      if (seen.has(value)) return true;
      seen.add(value);
      return expressionMayReach(root, value, text, importer, mappings, resolver, testPath, seen);
    });
  }
  const analysis = literalAnalysis(trimmed);
  if (analysis.exact !== null) {
    return specifierResolvesToTest(root, analysis.exact, importer, mappings, resolver, testPath);
  }
  if (analysis.prefix || analysis.suffix) {
    if (boundMayReach(root, analysis.prefix, analysis.suffix, importer, mappings, testPath))
      return true;
    return false;
  }
  if (analysis.literals.length > 0) {
    return !analysis.literals.every(externalLiteral);
  }
  return true;
}

function suffixMatches(changedPath, suffix) {
  const alternatives = new Set([suffix]);
  if (suffix.endsWith(".js")) {
    alternatives.add(`${suffix.slice(0, -3)}.ts`);
    alternatives.add(`${suffix.slice(0, -3)}.tsx`);
  }
  if (suffix.endsWith(".mjs")) alternatives.add(`${suffix.slice(0, -4)}.mts`);
  if (suffix.endsWith(".cjs")) alternatives.add(`${suffix.slice(0, -4)}.cts`);
  return [...alternatives].some((candidate) => changedPath.endsWith(candidate));
}

function aliasPrefixMayReach(prefix, mappings) {
  for (const mapping of [...mappings.aliases, ...mappings.packages]) {
    if (!mapping.pattern.includes("*")) continue;
    const fixed = mapping.pattern.slice(0, mapping.pattern.indexOf("*"));
    if (fixed === "") continue;
    if (prefix.startsWith(fixed) || fixed.startsWith(prefix)) return true;
  }
  return false;
}

function boundMayReach(root, prefix, suffix, importer, mappings, testPath) {
  if (!prefix && !suffix) return false;
  if (prefix && aliasPrefixMayReach(prefix, mappings)) {
    return !suffix || suffixMatches(testPath, suffix);
  }
  let base;
  if (!prefix) base = join(root, dirname(importer));
  else {
    base = expandMapping(prefix, importer, [...mappings.aliases, ...mappings.packages]);
    if (!base) {
      if (prefix.startsWith(".")) base = join(root, dirname(importer), prefix);
      else if (prefix.startsWith("src/") || prefix.startsWith("scripts/"))
        base = join(root, prefix);
      else return false;
    }
  }
  let prefixPath = toPosix(relative(root, base));
  if (prefixPath.startsWith("../")) return false;
  if (prefixPath === ".") prefixPath = "";
  const directory = !prefix || /[\\/]$/u.test(prefix);
  if (directory) {
    if (prefixPath && testPath !== prefixPath && !testPath.startsWith(`${prefixPath}/`))
      return false;
  } else if (!testPath.startsWith(prefixPath)) return false;
  return !suffix || suffixMatches(testPath, suffix);
}

function referenceOffset(text, reference) {
  const lines = text.split("\n");
  let offset = reference.column - 1;
  for (let index = 0; index < reference.line - 1; index += 1) offset += lines[index].length + 1;
  return offset;
}

function isConcatenatedReference(text, reference) {
  if (
    reference.kind !== "glob" &&
    reference.kind !== "dynamic" &&
    reference.kind !== "require" &&
    reference.kind !== "import-equals"
  ) {
    return false;
  }
  if (typeof reference.raw !== "string") return false;
  const after = text.slice(
    referenceOffset(text, reference) + reference.raw.length,
    referenceOffset(text, reference) + reference.raw.length + 24,
  );
  return /^\s*\+/u.test(after);
}

function fileReachesTest(root, path, testPath, needles, mappings, resolver) {
  const text = readText(root, path);
  if (text === null) return true;
  const matched = needles.some((needle) => text.includes(needle));
  const glob = GLOB_MECHANISM.test(text);
  if (glob && globArrayOpaque(text)) return true;
  const escaped = ESCAPED_SPECIFIER.test(text);
  const collectableTest = TEST_FILE.test(path) && !NON_COLLECTED_TEST.test(path);
  if (
    !matched &&
    !glob &&
    !escaped &&
    (collectableTest ? !COMPUTED_MECHANISM.test(text) : !LOCAL_COMPUTED.test(text))
  ) {
    return false;
  }
  let references;
  try {
    references = scanSourceReferences(text, path);
  } catch {
    return true;
  }
  for (const reference of references) {
    const concatenated = isConcatenatedReference(text, reference);
    if (reference.kind === "glob") {
      if (reference.computed || concatenated || !reference.specifier) return true;
      if (globMatchesTest(root, reference.specifier, path, mappings, testPath)) return true;
      continue;
    }
    if (reference.computed || concatenated) {
      if (!reference.kind) return true;
      const expression = expressionAt(text, referenceOffset(text, reference));
      // The repository scanner also flags method declarations and member calls
      // named `require`; a typed parameter list is not a module reference.
      if (reference.kind === "require" && /^[A-Za-z_$][\w$]*\s*:/u.test(expression.trim()))
        continue;
      if (
        expressionMayReach(root, expression, text, path, mappings, resolver, testPath, new Set())
      ) {
        return true;
      }
      continue;
    }
    if (!reference.specifier) return true;
    if (specifierResolvesToTest(root, reference.specifier, path, mappings, resolver, testPath)) {
      return true;
    }
  }
  return false;
}

/**
 * @param {string} root Repository root.
 * @param {string} path Repo-relative collected Vitest test path.
 * @returns {boolean} True only when no other code file can statically reach it.
 */
export function isLeafCollectedTest(root, path) {
  const rootPath = resolve(root);
  const testPath = repoPath(rootPath, path);
  if (!testPath || !isExistingFile(rootPath, testPath)) return false;
  const mappings = loadMappings(rootPath);
  if (!mappings || mappings.uncertain) return false;
  const resolver = createResolver({ rootDir: rootPath });
  const { needles } = candidateNeedles(rootPath, testPath, mappings, resolver);
  let candidates = gitCandidates(rootPath, needles);
  if (candidates === null) candidates = fallbackCandidates(rootPath, needles);
  if (candidates === null) return false;
  for (const candidate of candidates) {
    if (candidate === testPath || SCAN_EXCLUDED.has(candidate) || !CODE_FILE.test(candidate))
      continue;
    if (fileReachesTest(rootPath, candidate, testPath, needles, mappings, resolver)) return false;
  }
  return true;
}
