/**
 * Chooses the narrowest safe local test plan for a set of changed files.
 *
 * `planLocalTests` is synchronous and filesystem-aware. Ordinary unit sources
 * and tests are handed to the installed `vitest related` graph, which resolves
 * aliases, transitive imports, explicit extensions, side-effect imports, and
 * test modules imported as libraries. This module only models the edges that a
 * static Vitest graph cannot see: dynamically bundled workers and fixtures,
 * raw filesystem reads, node:test/TUI ownership, and opt-in separate runners.
 *
 * Modes:
 * - `none`: no root unit test work (docs, node:test/TUI-only, separate lanes).
 * - `files`: run exactly these root unit test files.
 * - `related`: feed these paths to `vitest related`.
 * - `full`: file-level root unit selection is unsafe.
 *
 * Optional fields:
 * - `nodeTests`: repo-relative node:test files for `node --test`.
 * - `tuiTests`: repo-relative TUI test files when a TUI test-only edit is safe;
 *   `[]` means run the full TUI unit suite for implementation/unknown changes.
 * - `separateCommands`: concrete owning commands for opt-in separate lanes.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { parse as parseBabel } from "@babel/parser";
import { parse as parseJsonc } from "jsonc-parser";
import { isLeafCollectedTest } from "./local-test-leaf.mjs";

const UNIT_TEST_FILE = /\.test\.tsx?$/;
const PERF_TEST_FILE = /\.perf\.test\.ts$/;
const BROWSER_TEST_FILE = /\.chromium\.test\.tsx$/;
const NODE_TEST_FILE = /\.test\.mjs$/;
const NODE_SOURCE_FILE = /\.(?:mjs|cjs|js|ts|tsx)$/;
const TUI_TEST_FILE = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const DOCUMENTATION_FILE = /\.(?:md|mdx)$/i;
const CODE_FILE = /\.(?:ts|tsx)$/;
const WORKER_FILE = /(?:^|\/)[^/]*(?:Worker|worker)\.ts$/;
const PROCESS_FIXTURE = /(?:^|\/)[^/]*\.(?:processFixture|crashFixture)\.(?:ts|mjs)$/;
const FIXTURE_PATH = /(?:^|\/)(?:__)?fixtures?(?:\/|$)/;
// Every renderer test loads the i18n module from its setup file, and that
// module's locale template import reaches every catalog. Handing a catalog to
// `vitest related` therefore selects about a third of the suite; run its readers
// and the tests that switch to that locale instead.
const LOCALE_CATALOG = /^src\/renderer\/locales\/([^/]+)\/messages\.po$/;
const LOCK_FILES = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);

// Selector tests mention nearly every path on purpose; they are not runtime
// consumers of those paths.
const CONSUMER_SCAN_EXCLUDED = new Set([
  "scripts/local-test-impact.test.mjs",
  "scripts/local-test-leaf.test.mjs",
]);

// Qualification suites whose prerequisites are staged artifacts. Keep them
// opt-in with an explicit command instead of guessing from prose.
const OPT_IN_NODE_COMMANDS = new Map([
  [
    "scripts/device-hub-runtime/native-patch.test.mjs",
    "node --test scripts/device-hub-runtime/native-patch.test.mjs",
  ],
]);

// Whole directories with a real consumer test/project. These are the only
// hand-built groups: the raw-read scan below covers individual file reads.
const KNOWN_PREFIX_CONSUMERS = [
  [
    "resources/plugins/",
    ["src/supervisor/plugins/conformance.test.ts", "src/shared/plugins/builtInCoreSkills.test.ts"],
  ],
  [".agents/skills/interactive-testing/scripts/", ["src/main/debugCdpScripts.test.ts"]],
  [
    "protocol/remote/v3/generated/",
    [
      "src/shared/remote/contract/generate.test.ts",
      "protocol/remote/v3/replay-git-state-parity.test.ts",
      "protocol/remote/v3/native-parity.test.ts",
      "protocol/remote/v3/docs-counts.test.ts",
    ],
  ],
  ["native/computer-use-helper/", ["src/host/computer-use/helper/contract.test.ts"]],
  [
    "android/",
    [
      "protocol/remote/v3/native-protocol-version.test.ts",
      "protocol/remote/v3/project-fixtures.test.ts",
      "src/shared/remote/contract/generate.test.ts",
    ],
  ],
  [
    "ios/",
    ["protocol/remote/v3/project-fixtures.test.ts", "src/shared/remote/contract/generate.test.ts"],
  ],
  // Catalogs load through a template import (`../locales/${locale}/messages.po`)
  // or a path join, so neither the Vitest graph nor the raw scan sees them. These
  // tests compile or read every locale's catalog.
  [
    "src/renderer/locales/",
    [
      "src/main/i18n/promotionMessages.generated.test.ts",
      "src/renderer/components/crew/crewTemplates.test.ts",
      "src/renderer/i18n/i18n.test.ts",
    ],
  ],
];

// Entries bundled, forked, or executed by path. Their transitive import
// closure is computed below; the static Vitest graph cannot see these edges.
const IMPLICIT_ENTRY_CONSUMERS = new Map([
  [
    // Compare the offline reader against native search whenever its projection changes.
    "src/host/db/databaseReadParityWorker.testFixtures.ts",
    ["src/host/db/asyncReads.test.ts", "src/host/db/conversationSearch.test.ts"],
  ],
  ["src/host/db/databaseReadWorker.testFixtures.ts", ["src/host/db/asyncReads.test.ts"]],
  ["src/supervisor/mcp/mcpStdioWorker.ts", ["src/supervisor/mcp/mcpStdioWorker.test.ts"]],
  [
    "src/backend/settings/SettingsAuthority.processFixture.ts",
    ["src/backend/settings/SettingsAuthority.process.test.ts"],
  ],
  [
    "src/server/headlessDataFenceAdmission.processFixture.ts",
    ["src/server/headlessDataFenceAdmission.process.test.ts"],
  ],
  [
    "src/host/ssh/runtimeBundleColdWork.processFixture.ts",
    [
      "src/host/ssh/runtimeBundleColdWork.process.test.ts",
      "src/main/ssh/sshEnvironmentSupervisor.test.ts",
      "src/host/ssh/sshEnvironmentWorkerService.test.ts",
    ],
  ],
  [
    "src/backend/backendChildProcessRegister.mjs",
    [
      "src/backend/backendChildDataFence.process.test.ts",
      "src/backend/backendChildNativeActivity.process.test.ts",
      "src/server/headlessDataFenceAdmission.process.test.ts",
    ],
  ],
]);

const RUNTIME_ENTRIES = new Set([
  "src/main/main.ts",
  "src/main/preload.ts",
  "src/backend/index.ts",
  "src/supervisor/index.ts",
  "src/server/cli.ts",
  "src/server/relay/cli.ts",
  "src/main/remoteHttp/remoteHttpBridgeHost.ts",
  "src/main/ssh/sshEnvironmentWorkerHost.ts",
  "src/main/ssh/runtimeBundle.ts",
  "src/supervisor/wsl/staging/worker.ts",
  "src/supervisor/agents/commandcode/mcpMod.ts",
  "src/supervisor/agents/pi/mcpExtension.ts",
]);

const TEST_INFRASTRUCTURE = new Set([
  "tests/rendererSetup.ts",
  "scripts/renderer-fast-test-files.mjs",
  "scripts/renderer-fast-test-files.d.mts",
  "scripts/heavy-run-gate.mjs",
  "src/build/runtimePayloadProjectionVitePlugin.ts",
  "src/build/durationShardSequencer.ts",
  "src/build/flakyTestReporter.ts",
]);

const ROOT_TEST_CONFIG = new Set([
  "package.json",
  "bunfig.toml",
  "tsdown.config.ts",
  "vite.config.ts",
  "vitest.config.ts",
  "postcss.config.mjs",
  "lingui.config.ts",
  "turbo.json",
]);

const TOOLING_FILES = new Set([
  ".editorconfig",
  ".gitattributes",
  ".gitignore",
  ".vercelignore",
  "vercel.json",
  "skills-lock.json",
  "lint-staged.config.js",
  ".oxlintrc.json",
  ".oxlintrc.type-aware.json",
  ".oxfmtrc.json",
]);

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

function toPosix(path) {
  return path.split(sep).join("/");
}

function repoPath(root, path) {
  if (typeof path !== "string" || path.length === 0 || path.includes("\0")) return null;
  if (isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path)) {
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

function isCollectedUnitTest(path) {
  if (!UNIT_TEST_FILE.test(path) || PERF_TEST_FILE.test(path) || BROWSER_TEST_FILE.test(path))
    return false;
  if (path.startsWith("src/")) return true;
  if (path.startsWith("protocol/")) return path.endsWith(".test.ts");
  if (path.startsWith("website/src/")) return true;
  if (/^packages\/[^/]+\/src\//.test(path)) return true;
  return false;
}

function isUnitPath(path) {
  return (
    path.startsWith("src/") ||
    path.startsWith("protocol/") ||
    path.startsWith("website/src/") ||
    /^packages\/[^/]+\/src\//.test(path)
  );
}

function isUnitAsset(path) {
  return isUnitPath(path) && !CODE_FILE.test(path);
}

function isDocumentation(path) {
  return DOCUMENTATION_FILE.test(path) || path === "LICENSE";
}

function isNodeOwned(path) {
  return (
    path.startsWith("scripts/") ||
    path.startsWith(".agents/skills/") ||
    path.startsWith("packages/poracode-cli/")
  );
}

function isNodeMetadata(path) {
  return (
    path === ".nvmrc" ||
    path.startsWith(".github/workflows/") ||
    path.startsWith(".github/actions/")
  );
}

function isToolingOnly(path) {
  if (TOOLING_FILES.has(path)) return true;
  if (path.startsWith(".github/") && !isNodeMetadata(path) && !isDocumentation(path)) return true;
  return path.startsWith(".husky/") || path.startsWith(".vscode/");
}

function nodeSuiteCommand(path) {
  if (path.startsWith("scripts/")) return "node --test scripts";
  if (path.startsWith(".agents/skills/")) return "node --test .agents/skills";
  if (path.startsWith(".github/") || path === ".nvmrc") return "node --test scripts";
  return "node --test packages/poracode-cli/test";
}

function nodeTestSibling(path) {
  if (!NODE_SOURCE_FILE.test(path) || NODE_TEST_FILE.test(path)) return null;
  return `${path.replace(/\.(?:mjs|cjs|js|ts|tsx)$/, "")}.test.mjs`;
}

function nearestCargoManifest(root, path) {
  let directory = path.split("/").slice(0, -1).join("/");
  while (directory) {
    if (directory === "native") break;
    if (!directory.startsWith("native/")) return null;
    const manifest = `${directory}/Cargo.toml`;
    if (isExistingFile(root, manifest)) return manifest;
    directory = directory.slice(0, directory.lastIndexOf("/"));
  }
  return isExistingFile(root, "native/Cargo.toml") ? "native/Cargo.toml" : null;
}

function separateSuite(root, path) {
  if (path.startsWith("tui/")) {
    return { kind: "tui", label: "TUI (bun test)", command: "bun run tui:test" };
  }
  if (path === "vitest.browser.config.ts" || BROWSER_TEST_FILE.test(path)) {
    return { kind: "separate", label: "browser Vitest config", command: "bun run test:browser" };
  }
  if (path === "vitest.perf.config.ts" || PERF_TEST_FILE.test(path)) {
    const filter = PERF_TEST_FILE.test(path) ? ` ${path}` : "";
    return {
      kind: "separate",
      label: "perf Vitest config",
      command: `bun run vitest run --configLoader runner --config vitest.perf.config.ts${filter}`,
    };
  }
  if (path === "vitest.integration.config.ts" || path.startsWith("tests/integration/")) {
    return {
      kind: "separate",
      label: "integration Vitest config",
      command: "bun run test:integration:providers",
    };
  }
  if (path.startsWith("tests/native-e2e/")) {
    return { kind: "separate", label: "native-e2e Vitest config", command: "bun run native:e2e" };
  }
  if (path.startsWith("tests/real-wsl/")) {
    return {
      kind: "separate",
      label: "real-WSL Vitest config",
      command: "bun run vitest run --configLoader runner --config tests/real-wsl/vitest.config.ts",
    };
  }
  if (path.startsWith("native/")) {
    const manifest = nearestCargoManifest(root, path);
    return {
      kind: "separate",
      label: "native Cargo tests",
      command: manifest ? `cargo test --manifest-path ${manifest}` : "cargo test",
    };
  }
  if (path.startsWith("android/")) {
    return {
      kind: "separate",
      label: "Android unit tests",
      command: "./android/gradlew -p android testDebugUnitTest",
    };
  }
  if (path.startsWith("ios/")) {
    return {
      kind: "separate",
      label: "iOS AppTests",
      command: "xcodebuild test -project ios/App/App.xcodeproj -scheme App -only-testing:AppTests",
    };
  }
  if (path.startsWith("website/") && !path.startsWith("website/src/")) {
    return { kind: "separate", label: "website build", command: "bun run website:build" };
  }
  return null;
}

function isRootTestConfig(path, root) {
  if (ROOT_TEST_CONFIG.has(path) || LOCK_FILES.has(path)) return true;
  if (path.startsWith("patches/")) return true;
  if (/^\.env(?:\.|$)/.test(path)) return true;
  if (isNodeOwned(path) || isNodeMetadata(path) || separateSuite(root, path)) return false;
  return /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json)$/.test(path);
}

function rootFullImpact(root, path) {
  if (RUNTIME_ENTRIES.has(path)) return "runtime entry";
  if (TEST_INFRASTRUCTURE.has(path)) return "test infrastructure";
  if (isRootTestConfig(path, root)) return "test configuration or toolchain";
  return null;
}

function summarize(paths, limit = 3) {
  const shown = paths.slice(0, limit).join(", ");
  return paths.length > limit ? `${shown}, +${paths.length - limit} more` : shown;
}

function groupConsumers(path) {
  const consumers = new Set();
  for (const [prefix, tests] of KNOWN_PREFIX_CONSUMERS) {
    if (path.startsWith(prefix)) for (const test of tests) consumers.add(test);
  }
  return [...consumers].sort();
}

function nodeGroupConsumers(path) {
  if (
    path === ".nvmrc" ||
    path.startsWith(".github/workflows/") ||
    path.startsWith(".github/actions/")
  ) {
    return ["scripts/node-version-pin.test.mjs"];
  }
  // The generator reads every catalog through a template path.
  if (path.startsWith("src/renderer/locales/"))
    return ["scripts/generate-native-news-catalog.test.mjs"];
  return [];
}

const GLOB_EXCLUDES = ["**/node_modules/**", "**/dist/**", "**/.git/**", "**/.turbo/**"];

function globPaths(root, patterns) {
  const paths = new Set();
  for (const pattern of patterns) {
    for (const path of fs.globSync(pattern, { cwd: root, exclude: GLOB_EXCLUDES })) {
      const normalized = toPosix(path);
      if (/(?:^|\/)(?:node_modules|dist|\.git|\.turbo)\//u.test(normalized)) continue;
      paths.add(normalized);
    }
  }
  return [...paths];
}

function collectedUnitTests(root) {
  return globPaths(root, [
    "src/**/*.test.ts",
    "src/**/*.test.tsx",
    "protocol/**/*.test.ts",
    "website/src/**/*.test.ts",
    "website/src/**/*.test.tsx",
    "packages/*/src/**/*.test.ts",
    "packages/*/src/**/*.test.tsx",
  ])
    .filter(isCollectedUnitTest)
    .sort();
}

function nodeTestFiles(root) {
  return globPaths(root, [
    "scripts/**/*.test.mjs",
    ".agents/skills/**/*.test.mjs",
    "packages/poracode-cli/test/**/*.test.mjs",
  ])
    .filter((path) => !CONSUMER_SCAN_EXCLUDED.has(path))
    .sort();
}

function tuiTestFiles(root) {
  return globPaths(root, [
    "tui/src/**/*.test.ts",
    "tui/src/**/*.test.tsx",
    "tui/src/**/*.test.js",
    "tui/src/**/*.test.jsx",
    "tui/src/**/*.test.mjs",
    "tui/src/**/*.test.cjs",
    "tui/src/**/*.spec.ts",
    "tui/src/**/*.spec.tsx",
    "tui/src/**/*.spec.js",
    "tui/src/**/*.spec.jsx",
    "tui/src/**/*.spec.mjs",
    "tui/src/**/*.spec.cjs",
  ]).sort();
}

// Mirrors `tui/src/desktop/bunPlugin.ts`, which replaces the renderer catalog
// module with the English TUI stand-in so TUI tests never load `.po` catalogs.
const TUI_MODULE_SHIMS = new Map([["src/renderer/i18n/i18n.ts", "tui/src/desktop/i18n.ts"]]);

function stripTypeOnlyImports(text) {
  return text
    .replace(
      /(?:^|[;\n])\s*(?:import|export)\s+type\s+(?:(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\}|[A-Za-z_$][\w$]*)\s+from\s+)?(["'])[^"']+\1\s*;?/gu,
      "\n",
    )
    .replace(
      /(?:^|[;\n])\s*(?:import|export)\s+\{([^{}]*)\}\s+from\s+(["'])[^"']+\2\s*;?/gu,
      (match, inner) => {
        const items = inner
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        return items.length > 0 && items.every((item) => /^type\s+(?!as\b)/u.test(item))
          ? "\n"
          : match;
      },
    );
}

function importSpecifiers(text) {
  const runtimeText = stripTypeOnlyImports(text);
  const specifiers = new Set();
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(["'])([^"']+)\1/gu;
  for (const match of runtimeText.matchAll(pattern)) {
    if (match[2] && !match[2].includes("\n")) specifiers.add(match[2]);
  }
  // A conditional dynamic import (import(flag ? "./a" : "./b")) still names
  // local targets. Keep those literal candidates in the native closure.
  for (const match of runtimeText.matchAll(/\b(?:import|require)\s*\(([\s\S]{0,300}?)\)/gu)) {
    for (const literal of match[1].matchAll(/(["'`])([^"'`\n]+)\1/gu)) {
      if (literal[2].startsWith(".") || literal[2].startsWith("@/")) specifiers.add(literal[2]);
    }
  }
  return specifiers;
}

function hasUnresolvedDynamicImport(text) {
  for (const match of text.matchAll(/\b(?:import|require)\s*\(([\s\S]{0,300}?)\)/gu)) {
    const body = match[1].trim();
    if (body.includes("${")) return true;
    if (!/^["'`][^"'`]*["'`]$/u.test(body)) return true;
  }
  return false;
}

function dynamicImportBounds(text) {
  let ast;
  try {
    ast = parseBabel(text, {
      sourceType: "unambiguous",
      plugins: ["typescript", "jsx"],
      allowAwaitOutsideFunction: true,
      errorRecovery: false,
    });
  } catch {
    return null;
  }
  const imports = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (node.type === "ImportExpression") {
      imports.push(node.source);
    }
    if (node.type === "CallExpression") {
      const isRequire = node.callee?.type === "Identifier" && node.callee.name === "require";
      if (isRequire) imports.push(node.arguments?.[0]);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "start" || key === "end" || key === "extra") continue;
      visit(value);
    }
  };
  visit(ast.program);

  const patternsFor = (node, seen = new Set()) => {
    if (!node) return [[null]];
    switch (node.type) {
      case "StringLiteral":
        return [[node.value]];
      case "TemplateLiteral": {
        const parts = [];
        for (let index = 0; index < node.quasis.length; index += 1) {
          parts.push(node.quasis[index].value.cooked ?? node.quasis[index].value.raw);
          if (index < node.expressions.length) {
            const resolved = patternsFor(node.expressions[index], seen);
            if (resolved.length === 1 && resolved[0].every((part) => part !== null)) {
              parts.push(...resolved[0]);
            } else {
              parts.push(null);
            }
          }
        }
        return [parts];
      }
      case "BinaryExpression": {
        if (node.operator !== "+") return [[null]];
        const left = patternsFor(node.left, seen);
        const right = patternsFor(node.right, seen);
        return left.flatMap((a) => right.map((b) => [...a, ...b]));
      }
      case "ConditionalExpression":
        return [...patternsFor(node.consequent, seen), ...patternsFor(node.alternate, seen)];
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSNonNullExpression":
      case "TypeCastExpression":
        return patternsFor(node.expression, seen);
      default:
        return [[null]];
    }
  };

  let unknown = false;
  const bounds = [];
  for (const argument of imports) {
    for (const parts of patternsFor(argument)) {
      const firstWildcard = parts.indexOf(null);
      const lastWildcard = parts.lastIndexOf(null);
      if (firstWildcard < 0) {
        bounds.push({ exact: parts.join(""), prefix: "", suffix: "" });
        continue;
      }
      const prefix = parts.slice(0, firstWildcard).join("");
      const suffix = parts.slice(lastWildcard + 1).join("");
      if (!prefix && !suffix) {
        unknown = true;
        continue;
      }
      bounds.push({ exact: null, prefix, suffix });
    }
  }
  return { unknown, bounds };
}

function aliasBase(root, importerPath, specifier, aliases) {
  for (const alias of aliases) {
    if (alias.pattern.endsWith("*")) {
      const prefix = alias.pattern.slice(0, -1);
      if (!specifier.startsWith(prefix)) continue;
      const suffix = specifier.slice(prefix.length);
      return alias.target.endsWith("*") ? alias.target.slice(0, -1) + suffix : alias.target;
    }
    if (specifier === alias.pattern) return alias.target;
  }
  if (specifier.startsWith("@/")) return join(root, "src", specifier.slice(2));
  if (specifier.startsWith(".")) {
    return join(root, importerPath.split("/").slice(0, -1).join("/"), specifier);
  }
  return null;
}

function applyRedirect(root, path, redirects) {
  const redirected = redirects?.get(path);
  return redirected && isExistingFile(root, redirected) ? redirected : path;
}

function importCandidates(root, importerPath, specifier, aliases, redirects) {
  const base = aliasBase(root, importerPath, specifier, aliases);
  if (!base) return [];
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.js`,
  ];
  if (/\.(?:js|mjs|cjs)$/u.test(base)) {
    const stem = base.replace(/\.(?:js|mjs|cjs)$/u, "");
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  }
  candidates.push(`${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`);
  return [
    ...new Set(
      candidates
        .map((candidate) => toPosix(relative(root, candidate)))
        .filter((candidate) => !candidate.startsWith("../"))
        .map((candidate) => applyRedirect(root, candidate, redirects)),
    ),
  ];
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

function dynamicBoundMatches(root, importerPath, changedPath, bound, aliases, redirects = null) {
  if (bound.exact !== null) {
    return importCandidates(root, importerPath, bound.exact, aliases, redirects).includes(
      changedPath,
    );
  }
  if (bound.prefix) {
    const prefixBase = aliasBase(root, importerPath, bound.prefix, aliases);
    if (!prefixBase) return false;
    const prefixRelative = toPosix(relative(root, prefixBase)).replace(/\/$/u, "");
    if (prefixRelative.startsWith("../")) return false;
    const directoryPrefix = bound.prefix.endsWith("/") || bound.prefix.endsWith("\\");
    if (directoryPrefix) {
      if (!changedPath.startsWith(`${prefixRelative}/`)) return false;
    } else if (!changedPath.startsWith(prefixRelative)) {
      return false;
    }
  }
  if (bound.suffix && !suffixMatches(changedPath, bound.suffix)) return false;
  return Boolean(bound.prefix || bound.suffix);
}

const DYNAMIC_CANDIDATE_LIMIT = 2000;
// Documented generated roots only: a source directory named `build` (for
// example `src/build/`) must stay scannable.
const DYNAMIC_WALK_GENERATED_ROOTS = new Set([
  "dist",
  "coverage",
  ".build",
  "tmp",
  ".tmp",
  ".poracode",
  "tui/dist",
]);

function dataOnlyDynamicBound(bound) {
  return bound.suffix.toLowerCase().endsWith(".po");
}

function dynamicBoundCandidates(root, importerPath, bound, aliases) {
  if (!bound.prefix) return null;
  const prefixBase = aliasBase(root, importerPath, bound.prefix, aliases);
  if (!prefixBase) return null;
  const prefixRelative = toPosix(relative(root, prefixBase));
  if (prefixRelative === ".." || prefixRelative.startsWith("../")) return null;
  const directoryPrefix = /[\\/]$/u.test(bound.prefix);
  const lastSeparator = prefixBase.lastIndexOf(sep);
  const startDirectory = directoryPrefix
    ? prefixBase
    : prefixBase.slice(0, Math.max(0, lastSeparator));
  const normalizedPrefix = prefixRelative.replace(/\/+$/u, "");
  const pathPrefix =
    directoryPrefix && normalizedPrefix ? `${normalizedPrefix}/` : normalizedPrefix;
  let startRelative = toPosix(relative(root, startDirectory));
  if (startRelative === ".") startRelative = "";
  if (startRelative === ".." || startRelative.startsWith("../")) return null;
  if (
    [...DYNAMIC_WALK_GENERATED_ROOTS].some(
      (generated) => startRelative === generated || startRelative.startsWith(`${generated}/`),
    )
  )
    return null;
  const candidates = [];
  const pending = [startRelative];
  while (pending.length > 0) {
    const directory = pending.pop();
    let entries;
    try {
      entries = fs.readdirSync(join(root, directory), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        const skip =
          entry.name === "node_modules" ||
          entry.name === ".git" ||
          DYNAMIC_WALK_GENERATED_ROOTS.has(child);
        if (!skip) pending.push(child);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!child.startsWith(pathPrefix)) continue;
      if (!suffixMatches(child, bound.suffix)) continue;
      candidates.push(child);
      if (candidates.length > DYNAMIC_CANDIDATE_LIMIT) return null;
    }
  }
  return candidates.sort();
}

function dynamicImportReaches(root, starts, changedPath, aliases, importGraphFor, redirects) {
  const pending = [...starts];
  const seen = new Set();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    if (current === changedPath) return true;
    if (!isExistingFile(root, current)) continue;
    const graph = importGraphFor(current);
    for (const specifier of graph.specifiers) {
      if (importCandidates(root, current, specifier, aliases, redirects).includes(changedPath))
        return true;
      const resolved = resolveImport(root, current, specifier, aliases, redirects);
      if (resolved) pending.push(resolved);
    }
    if (!graph.unresolved) continue;
    if (graph.bounds === null || graph.bounds.unknown) return true;
    for (const bound of graph.bounds.bounds) {
      if (dynamicBoundMatches(root, current, changedPath, bound, aliases, redirects)) return true;
      if (bound.exact !== null) {
        pending.push(...importCandidates(root, current, bound.exact, aliases, redirects));
        continue;
      }
      if (dataOnlyDynamicBound(bound)) continue;
      const candidates = dynamicBoundCandidates(root, current, bound, aliases);
      if (candidates === null) return true;
      pending.push(...candidates.map((candidate) => applyRedirect(root, candidate, redirects)));
    }
  }
  return false;
}

function tuiAliases(root) {
  let config;
  try {
    config = parseJsonc(fs.readFileSync(join(root, "tui/tsconfig.json"), "utf8"));
  } catch {
    return [];
  }
  const paths = config?.compilerOptions?.paths;
  if (!paths || typeof paths !== "object") return [];
  const aliases = [];
  for (const [pattern, targets] of Object.entries(paths)) {
    if (!Array.isArray(targets)) continue;
    for (const target of targets) {
      if (typeof target === "string") aliases.push({ pattern, target: join(root, "tui", target) });
    }
  }
  return aliases.sort((a, b) => b.pattern.length - a.pattern.length);
}

function resolveImport(root, fromPath, specifier, aliases = [], redirects = null) {
  const clean = specifier.replace(/[?#].*$/u, "");
  let base;
  for (const alias of aliases) {
    if (alias.pattern.endsWith("*")) {
      const prefix = alias.pattern.slice(0, -1);
      if (!clean.startsWith(prefix)) continue;
      const suffix = clean.slice(prefix.length);
      base = alias.target.endsWith("*") ? alias.target.slice(0, -1) + suffix : alias.target;
    } else if (clean === alias.pattern) {
      base = alias.target;
    } else {
      continue;
    }
    break;
  }
  if (!base) {
    if (clean.startsWith("@/")) base = join(root, "src", clean.slice(2));
    else if (clean.startsWith("."))
      base = join(root, fromPath.split("/").slice(0, -1).join("/"), clean);
    else return null;
  }
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.js`,
  ];
  if (/\.(?:js|mjs|cjs)$/u.test(base)) {
    const stem = base.replace(/\.(?:js|mjs|cjs)$/u, "");
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  }
  candidates.push(`${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`);
  for (const candidate of candidates) {
    const repoRelative = toPosix(relative(root, candidate));
    if (!repoRelative.startsWith("../") && isExistingFile(root, repoRelative)) {
      return applyRedirect(root, repoRelative, redirects);
    }
  }
  return null;
}

const CONSUMER_MARKER =
  /(?:readFile|readFileSync|readdir|readdirSync|readJson|execFile|execFileSync|spawn|spawnSync|import|require|from\s*["'])/u;

function hasConsumerMarker(text, index) {
  return CONSUMER_MARKER.test(text.slice(Math.max(0, index - 250), index + 250));
}

function rootDocumentRead(text, base) {
  const escaped = escapeRegExp(base);
  return new RegExp(
    `(?:(?:process\\.cwd\\(\\)|repoRoot|repositoryRoot)[^\\n]{0,80}["']${escaped}["']|["']${escaped}["'][^\\n]{0,80}(?:process\\.cwd\\(\\)|repoRoot|repositoryRoot))`,
    "u",
  ).test(text);
}

function referencesDirectory(root, text, directory, testPath) {
  const testDirectory = testPath ? testPath.slice(0, testPath.lastIndexOf("/")) : "";
  const relativePath = testPath
    ? toPosix(relative(join(root, testDirectory), join(root, directory)))
    : "";
  const candidates = [directory, relativePath, relativePath ? `./${relativePath}` : ""].filter(
    Boolean,
  );
  const lastDirectory = directory.slice(directory.lastIndexOf("/") + 1);
  const quoted = (body, value) =>
    body.includes(`"${value}"`) || body.includes(`'${value}'`) || body.includes(`\`${value}\``);
  for (const match of text.matchAll(
    /(?:readdirSync|readdir|globSync|glob)\s*\(([\s\S]{0,300}?)\)/gu,
  )) {
    const body = match[1];
    if (candidates.some((candidate) => quoted(body, candidate))) return true;
    const identifier = /^\s*([A-Za-z_$][\w$]*)\s*$/u.exec(body)?.[1];
    if (!identifier) continue;
    const declaration = new RegExp(
      `(?:const|let|var)\\s+${identifier.replace(/\$/gu, "\\$")}\\s*=\\s*([^\\n;]{0,300})`,
      "u",
    ).exec(text)?.[1];
    if (declaration && quoted(declaration, lastDirectory)) return true;
  }
  return false;
}

function referencesPath(root, text, path, { requireMarker = false, testPath = null } = {}) {
  const matches = (needle) => {
    if (!text.includes(needle)) return false;
    if (!requireMarker) return true;
    for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + 1)) {
      if (hasConsumerMarker(text, index)) return true;
    }
    return false;
  };

  if (testPath) {
    const testDirectory = testPath.slice(0, testPath.lastIndexOf("/"));
    const relativePath = toPosix(relative(join(root, testDirectory), join(root, path)));
    const candidates = new Set([relativePath, `./${relativePath}`]);
    const relativeStem = relativePath.replace(/\.[^.]+$/u, "");
    if (relativeStem !== relativePath) candidates.add(relativeStem);
    for (const candidate of candidates) if (matches(candidate)) return true;
  }

  const base = path.slice(path.lastIndexOf("/") + 1);
  if (isDocumentation(path) && !path.includes("/")) return rootDocumentRead(text, base);
  const parent = path.slice(0, path.lastIndexOf("/"));
  const lastDirectory = parent.slice(parent.lastIndexOf("/") + 1);
  if (path.startsWith("resources/")) {
    const markerMatches = (needle) => {
      if (!text.includes(needle)) return false;
      for (
        let index = text.indexOf(needle);
        index !== -1;
        index = text.indexOf(needle, index + 1)
      ) {
        if (hasConsumerMarker(text, index)) return true;
      }
      return false;
    };
    return (
      markerMatches(base) &&
      (text.includes(parent) || text.includes(lastDirectory) || text.includes(path))
    );
  }
  if (matches(path)) return true;
  if (!text.includes(base)) return false;
  if (isDocumentation(path)) {
    return (
      (matches(base) && text.includes(parent)) ||
      (matches(base) && text.includes(lastDirectory)) ||
      matches(path)
    );
  }
  if (path === ".nvmrc") return matches(base);
  if (path.startsWith("scripts/") || path.startsWith(".agents/skills/")) {
    const stem = base.replace(/\.[^.]+$/u, "");
    return matches(base) || matches(stem);
  }
  if (path.startsWith("packages/poracode-cli/")) return matches(base);
  if (path.startsWith(".github/")) return matches(path) || matches(base);
  if (path.startsWith("docs/")) {
    return matches(base) && (text.includes(parent) || text.includes(lastDirectory));
  }
  if (!path.includes("/")) return matches(base);
  return (
    matches(base) &&
    (text.includes(parent) ||
      (!requireMarker &&
        (text.includes(`"${lastDirectory}"`) || text.includes(`'${lastDirectory}'`))))
  );
}

function buildImportConsumers(
  root,
  entries,
  { adjacency = new Map(), aliases = [], redirects = null, textCache = new Map() } = {},
) {
  const consumers = new Map();
  const readText = (path) => {
    if (!textCache.has(path)) {
      try {
        textCache.set(path, fs.readFileSync(join(root, path), "utf8"));
      } catch {
        textCache.set(path, "");
      }
    }
    return textCache.get(path);
  };
  for (const [entry, entryConsumers] of entries) {
    const stack = [entry];
    const seen = new Set();
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current || seen.has(current)) continue;
      seen.add(current);
      if (!consumers.has(current)) consumers.set(current, new Set());
      for (const consumer of entryConsumers) consumers.get(current).add(consumer);
      if (!adjacency.has(current)) {
        const resolved = [];
        for (const specifier of importSpecifiers(readText(current))) {
          const target = resolveImport(root, current, specifier, aliases, redirects);
          if (target) resolved.push(target);
        }
        adjacency.set(current, resolved);
      }
      for (const target of adjacency.get(current)) stack.push(target);
    }
  }
  return consumers;
}

function createContext(root) {
  let workerClosure = null;
  let nodeClosure = null;
  let tuiClosure = null;
  let rawIndex = null;
  let nodeHelpers = null;
  let tuiIncomplete = null;
  const importGraphs = new Map();
  const defaultAdjacency = new Map();
  const tuiAdjacency = new Map();
  const importTexts = new Map();
  const aliases = tuiAliases(root);
  const readImportText = (path) => {
    if (!importTexts.has(path)) {
      try {
        importTexts.set(path, fs.readFileSync(join(root, path), "utf8"));
      } catch {
        importTexts.set(path, "");
      }
    }
    return importTexts.get(path);
  };
  const importGraphFor = (file) => {
    let graph = importGraphs.get(file);
    if (graph === undefined) {
      const text = readImportText(file);
      const unresolved = hasUnresolvedDynamicImport(text);
      graph = {
        specifiers: [...importSpecifiers(text)],
        unresolved,
        bounds: unresolved ? dynamicImportBounds(text) : null,
      };
      importGraphs.set(file, graph);
    }
    return graph;
  };

  const ensureTuiClosure = () => {
    tuiClosure ??= buildImportConsumers(
      root,
      new Map(tuiTestFiles(root).map((test) => [test, new Set([test])])),
      { adjacency: tuiAdjacency, aliases, redirects: TUI_MODULE_SHIMS, textCache: importTexts },
    );
    return tuiClosure;
  };

  const ensureNodeClosure = () => {
    nodeClosure ??= buildImportConsumers(
      root,
      new Map(nodeTestFiles(root).map((test) => [test, new Set([test])])),
      { adjacency: defaultAdjacency, textCache: importTexts },
    );
    return nodeClosure;
  };

  const ensureNodeHelpers = () => {
    if (nodeHelpers) return nodeHelpers;
    const read = (path) => {
      try {
        return fs.readFileSync(join(root, path), "utf8");
      } catch {
        return "";
      }
    };
    nodeHelpers = [...ensureNodeClosure()]
      .filter(([path]) => !NODE_TEST_FILE.test(path))
      .map(([path, consumers]) => ({ path, consumers, text: read(path) }));
    return nodeHelpers;
  };

  const ensureRawIndex = () => {
    if (rawIndex) return rawIndex;
    const read = (path) => {
      try {
        return fs.readFileSync(join(root, path), "utf8");
      } catch {
        return "";
      }
    };
    rawIndex = {
      root: collectedUnitTests(root).map((path) => ({ path, text: read(path) })),
      node: nodeTestFiles(root).map((path) => ({ path, text: read(path) })),
    };
    return rawIndex;
  };

  return {
    workerConsumersFor(path) {
      workerClosure ??= buildImportConsumers(root, IMPLICIT_ENTRY_CONSUMERS, {
        adjacency: defaultAdjacency,
        textCache: importTexts,
      });
      const consumers = workerClosure.get(path);
      return consumers ? [...consumers].sort() : [];
    },
    nodeConsumersFor(path) {
      const consumers = ensureNodeClosure().get(path);
      return consumers ? [...consumers].sort() : [];
    },
    nodeHelperConsumersFor(path) {
      const consumers = new Set();
      const directory = path.slice(0, path.lastIndexOf("/"));
      for (const helper of ensureNodeHelpers()) {
        if (
          referencesPath(root, helper.text, path, { testPath: helper.path }) ||
          (directory.length > 0 && referencesDirectory(root, helper.text, directory, helper.path))
        ) {
          for (const consumer of helper.consumers) consumers.add(consumer);
        }
      }
      return [...consumers].sort();
    },
    nodeDynamicTestsFor(path) {
      const tests = ensureRawIndex()
        .node.filter(
          (test) => hasUnresolvedDynamicImport(test.text) && !OPT_IN_NODE_COMMANDS.has(test.path),
        )
        .map((test) => test.path);
      const helpers = ensureNodeHelpers()
        .filter((helper) => hasUnresolvedDynamicImport(helper.text))
        .flatMap((helper) => [...helper.consumers])
        .filter((test) => !OPT_IN_NODE_COMMANDS.has(test));
      if (path.startsWith("packages/poracode-cli/"))
        return [...new Set([...tests, ...helpers])]
          .filter((test) => test.startsWith("packages/poracode-cli/test/"))
          .sort();
      if (path.startsWith(".agents/skills/"))
        return [...new Set([...tests, ...helpers])]
          .filter((test) => test.startsWith(".agents/skills/"))
          .sort();
      return [...new Set([...tests, ...helpers])]
        .filter((test) => test.startsWith("scripts/"))
        .sort();
    },
    tuiConsumersFor(path) {
      const closure = ensureTuiClosure();
      const consumers = new Set(closure.get(path) ?? []);
      for (const [file, owners] of closure) {
        const graph = importGraphFor(file);
        if (!graph.unresolved) continue;
        const bounds = graph.bounds;
        if (bounds === null || bounds.unknown) {
          for (const owner of owners) consumers.add(owner);
          continue;
        }
        let reached = false;
        for (const bound of bounds.bounds) {
          if (dynamicBoundMatches(root, file, path, bound, aliases, TUI_MODULE_SHIMS)) {
            reached = true;
            break;
          }
          if (bound.exact !== null) {
            if (
              dynamicImportReaches(
                root,
                importCandidates(root, file, bound.exact, aliases, TUI_MODULE_SHIMS),
                path,
                aliases,
                importGraphFor,
                TUI_MODULE_SHIMS,
              )
            ) {
              reached = true;
              break;
            }
            continue;
          }
          if (dataOnlyDynamicBound(bound)) continue;
          const candidates = dynamicBoundCandidates(root, file, bound, aliases);
          if (candidates === null) {
            reached = true;
            break;
          }
          if (
            candidates.length > 0 &&
            dynamicImportReaches(
              root,
              candidates.map((candidate) => applyRedirect(root, candidate, TUI_MODULE_SHIMS)),
              path,
              aliases,
              importGraphFor,
              TUI_MODULE_SHIMS,
            )
          ) {
            reached = true;
            break;
          }
        }
        if (reached) for (const owner of owners) consumers.add(owner);
      }
      if (!isExistingFile(root, path)) {
        for (const [file, owners] of closure) {
          for (const specifier of importGraphFor(file).specifiers) {
            if (importCandidates(root, file, specifier, aliases, TUI_MODULE_SHIMS).includes(path)) {
              for (const owner of owners) consumers.add(owner);
            }
          }
        }
      }
      return consumers;
    },
    tuiGraphIncomplete() {
      if (tuiIncomplete !== null) return tuiIncomplete;
      // A dynamic import bounded to data catalogs adds no code edge, and
      // tuiConsumersFor already matches those catalogs against its bounds.
      tuiIncomplete = [...ensureTuiClosure().keys()].some((path) => {
        const graph = importGraphFor(path);
        if (!graph.unresolved) return false;
        if (graph.bounds === null || graph.bounds.unknown) return true;
        return graph.bounds.bounds.some((bound) => !dataOnlyDynamicBound(bound));
      });
      return tuiIncomplete;
    },
    localeTestsFor(path) {
      const locale = LOCALE_CATALOG.exec(path)?.[1];
      if (!locale) return [];
      const named = new RegExp(`["'\`]${escapeRegExp(locale)}["'\`]`, "u");
      return ensureRawIndex()
        .root.filter((test) => /locale/iu.test(test.text) && named.test(test.text))
        .map((test) => test.path);
    },
    rawConsumersFor(path) {
      const index = ensureRawIndex();
      const directory = path.slice(0, path.lastIndexOf("/"));
      const matches = (test, options) =>
        referencesPath(root, test.text, path, { ...options, testPath: test.path }) ||
        (directory.length > 0 && referencesDirectory(root, test.text, directory, test.path));
      return {
        root: index.root.filter((test) => matches(test, {})).map((test) => test.path),
        node: index.node
          .filter((test) => matches(test, { requireMarker: true }))
          .map((test) => test.path),
      };
    },
    nodeTestsFor(path) {
      const tests = ensureRawIndex().node.map((test) => test.path);
      if (path.startsWith("packages/poracode-cli/"))
        return tests.filter((test) => test.startsWith("packages/poracode-cli/test/"));
      if (path.startsWith(".agents/skills/"))
        return tests.filter((test) => test.startsWith(".agents/skills/"));
      return tests.filter((test) => test.startsWith("scripts/"));
    },
  };
}

function poEntries(text) {
  const entries = new Map();
  for (const block of text.replace(/\r\n/gu, "\n").split(/\n{2,}/u)) {
    const references = [];
    const fields = new Map();
    let field = null;
    for (const line of block.split("\n")) {
      if (line.startsWith("#:")) {
        references.push(...line.slice(2).trim().split(/\s+/u).filter(Boolean));
        continue;
      }
      if (line.startsWith("#")) continue;
      const start = /^(msgctxt|msgid|msgid_plural|msgstr(?:\[\d+\])?)\s+(".*")$/u.exec(line);
      if (start) {
        field = start[1];
        fields.set(field, start[2]);
      } else if (field && line.startsWith('"')) {
        fields.set(field, fields.get(field) + line);
      }
    }
    if (!fields.has("msgid")) continue;
    const key = `${fields.get("msgctxt") ?? ""}\u0004${fields.get("msgid")}`;
    const value = [...fields].filter(([name]) => name !== "msgctxt" && name !== "msgid");
    entries.set(key, { value: JSON.stringify(value), references });
  }
  return entries;
}

// Past this many sources, the catalog's own related graph is the shorter command.
const CATALOG_SOURCE_LIMIT = 150;

/**
 * Source files referenced by the catalog entries that differ from `base`, or
 * null to relate the catalog itself: no base, a new catalog, an unreadable base
 * copy, or too many changed sources. A header-only edit returns [].
 */
function catalogEntrySources(root, path, status, base) {
  if (!base || status !== "modified") return null;
  const shown = spawnSync("git", ["show", `${base}:${path}`], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (shown.status !== 0) return null;
  let after;
  try {
    after = fs.readFileSync(join(root, path), "utf8");
  } catch {
    return null;
  }
  const previous = poEntries(shown.stdout);
  const current = poEntries(after);
  const sources = new Set();
  for (const key of new Set([...previous.keys(), ...current.keys()])) {
    const old = previous.get(key);
    const next = current.get(key);
    if (old && next && old.value === next.value) continue;
    for (const reference of [...(old?.references ?? []), ...(next?.references ?? [])]) {
      const source = reference.replace(/:\d+$/u, "");
      if (isExistingFile(root, source)) sources.add(source);
    }
  }
  return sources.size > CATALOG_SOURCE_LIMIT ? null : [...sources].sort();
}

function parseSnapshotOwner(path) {
  const match = /^(.*)\/__snapshots__\/(.+)\.snap$/u.exec(path);
  if (!match || !UNIT_TEST_FILE.test(match[2])) return null;
  return `${match[1]}/${match[2]}`;
}

function normalizeChanges(changes, root) {
  if (!Array.isArray(changes)) return { error: "changes must be an array" };
  const byPath = new Map();
  for (const change of changes) {
    if (!change || typeof change !== "object") return { error: "malformed change entry" };
    const path = repoPath(root, change.path);
    if (!path) return { error: "invalid change path" };
    const status = change.status;
    if (status !== "added" && status !== "modified" && status !== "deleted") {
      return { error: `unexpected status for ${path}` };
    }
    if (byPath.has(path) && byPath.get(path).status !== status) {
      return { error: `conflicting duplicate status for ${path}` };
    }
    byPath.set(path, { path, status });
  }
  return { changes: [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : 1)) };
}

/**
 * @param {Array<{path: string, status: "added"|"modified"|"deleted"}>} changes
 * @param {string} [root]
 * @param {{base?: string | null}} [options] `base` is the commit the changes are
 *   measured against; with it, catalog edits relate only their changed entries.
 */
export function planLocalTests(changes, root = process.cwd(), { base = null } = {}) {
  const repositoryRoot = typeof root === "string" && root.length > 0 ? root : process.cwd();
  const normalized = normalizeChanges(changes, repositoryRoot);
  if (normalized.error) {
    return { mode: "full", paths: [], reason: `conservative fallback: ${normalized.error}` };
  }
  const entries = normalized.changes;
  if (entries.length === 0) return { mode: "none", paths: [], reason: "no changed files" };

  const context = createContext(repositoryRoot);
  const relatedPaths = new Set();
  const testPaths = new Set();
  const nodeTests = new Set();
  const separateCommands = new Set();
  const nodeLabels = new Set();
  const tuiTests = new Set();
  const ignoredDocs = [];
  const ignoredSeparate = new Set();
  const ignoredTooling = [];
  const missingConsumers = [];
  let tuiFull = false;
  let tuiTouched = false;
  let fullReason = null;

  const addRootTests = (tests) => {
    for (const test of tests) {
      if (isExistingFile(repositoryRoot, test)) testPaths.add(test);
      else missingConsumers.push(test);
    }
  };
  const addNodeTests = (tests) => {
    for (const test of tests) {
      if (!isExistingFile(repositoryRoot, test)) continue;
      const optIn = OPT_IN_NODE_COMMANDS.get(test);
      if (optIn) {
        separateCommands.add(optIn);
      } else {
        nodeTests.add(test);
      }
    }
  };
  const addSeparate = (suite) => {
    if (suite.command) separateCommands.add(suite.command);
  };
  const fail = (reason) => {
    fullReason = fullReason ?? reason;
  };
  const noteTui = (path, deleted) => {
    tuiTouched = true;
    if (tuiFull) return;
    if (deleted || !TUI_TEST_FILE.test(path) || !isExistingFile(repositoryRoot, path)) {
      tuiFull = true;
      return;
    }
    if (context.tuiConsumersFor(path).size !== 1 || context.tuiGraphIncomplete()) {
      tuiFull = true;
      return;
    }
    tuiTests.add(path);
  };
  const guidance = () => {
    const extra = {};
    const node = [...nodeTests].sort();
    if (node.length > 0) extra.nodeTests = node;
    if (tuiTouched) extra.tuiTests = tuiFull ? [] : [...tuiTests].sort();
    const commands = [...separateCommands].sort();
    if (commands.length > 0) extra.separateCommands = commands;
    return extra;
  };

  const addNodeFallback = (path) => {
    const command = nodeSuiteCommand(path);
    separateCommands.add(command);
    nodeLabels.add(command);
  };

  const handleDocumentation = (path, rootConsumers, nodeConsumers) => {
    addRootTests(rootConsumers);
    addNodeTests(nodeConsumers);
    if (rootConsumers.length === 0 && nodeConsumers.length === 0) ignoredDocs.push(path);
  };

  const handleNode = (path, deleted, rootConsumers, nodeConsumers) => {
    const sibling = NODE_TEST_FILE.test(path) ? null : nodeTestSibling(path);
    const existingSibling = sibling && isExistingFile(repositoryRoot, sibling) ? sibling : null;
    if (!deleted && NODE_TEST_FILE.test(path)) addNodeTests([path]);
    if (existingSibling) addNodeTests([existingSibling]);
    addNodeTests(nodeConsumers);
    addRootTests(rootConsumers);
    const usableConsumers = nodeConsumers.filter((test) => isExistingFile(repositoryRoot, test));
    if (usableConsumers.length === 0 && !existingSibling) {
      if (deleted || !NODE_TEST_FILE.test(path)) addNodeFallback(path);
    }
  };

  const handleSuite = (path, deleted, suite, rootConsumers, nodeConsumers) => {
    if (suite.kind === "tui") noteTui(path, deleted);
    addSeparate(suite);
    addRootTests(rootConsumers);
    addNodeTests(nodeConsumers);
    if (suite.kind !== "tui" && rootConsumers.length === 0 && nodeConsumers.length === 0)
      ignoredSeparate.add(suite.label);
  };

  const handleSnapshot = (path, deleted) => {
    const owner = parseSnapshotOwner(path);
    if (!owner) return false;
    const suite = separateSuite(repositoryRoot, owner);
    if (!isExistingFile(repositoryRoot, owner)) {
      fail(`snapshot owner is missing: ${path}`);
    } else if (suite?.kind === "tui") {
      noteTui(owner, deleted);
      addSeparate(suite);
    } else if (suite) {
      addSeparate(suite);
      ignoredSeparate.add(suite.label);
    } else if (isCollectedUnitTest(owner)) {
      testPaths.add(owner);
    } else {
      fail(`snapshot owner is not a root unit test: ${path}`);
    }
    return true;
  };

  for (const change of entries) {
    const path = change.path;
    const deleted = change.status === "deleted";

    if (!deleted && !isExistingFile(repositoryRoot, path)) {
      fail(`changed path is missing: ${path}`);
      continue;
    }

    if (handleSnapshot(path, deleted)) continue;

    const documentation = isDocumentation(path);
    const nodeOwned = isNodeOwned(path);
    const nodeMetadata = isNodeMetadata(path);
    const suite = separateSuite(repositoryRoot, path);
    const metadataOnly = nodeMetadata && !nodeOwned;
    const raw =
      isCollectedUnitTest(path) || path === ".nvmrc"
        ? { root: [], node: [] }
        : context.rawConsumersFor(path);
    const worker =
      isUnitPath(path) && !isCollectedUnitTest(path) ? context.workerConsumersFor(path) : [];
    const rootConsumers = [
      ...new Set([
        ...(metadataOnly ? [] : raw.root),
        ...worker,
        ...groupConsumers(path),
        ...context.localeTestsFor(path),
      ]),
    ].sort();
    const nodeConsumers = [
      ...new Set([
        ...raw.node,
        ...nodeGroupConsumers(path),
        ...(nodeOwned ? context.nodeConsumersFor(path) : []),
        ...(!isCollectedUnitTest(path) ? context.nodeHelperConsumersFor(path) : []),
        ...(nodeOwned ? context.nodeDynamicTestsFor(path) : []),
      ]),
    ].sort();

    if (!path.startsWith("tui/")) {
      const tuiConsumers = context.tuiConsumersFor(path);
      if (tuiConsumers.size > 0) {
        tuiTouched = true;
        if (context.tuiGraphIncomplete()) {
          tuiFull = true;
        } else {
          for (const test of tuiConsumers) {
            if (isExistingFile(repositoryRoot, test)) tuiTests.add(test);
          }
        }
        separateCommands.add("bun run tui:test");
      }
    }

    const impact = rootFullImpact(repositoryRoot, path);
    if (impact) {
      if (isNodeOwned(path) && !NODE_TEST_FILE.test(path)) {
        const sibling = nodeTestSibling(path);
        if (sibling && isExistingFile(repositoryRoot, sibling)) addNodeTests([sibling]);
      }
      addNodeTests(nodeConsumers);
      fail(`${impact} changed: ${path}`);
      continue;
    }

    if (documentation) {
      handleDocumentation(path, rootConsumers, nodeConsumers);
      continue;
    }
    if (nodeOwned || nodeMetadata) {
      handleNode(path, deleted, rootConsumers, nodeConsumers);
      continue;
    }
    if (suite) {
      handleSuite(path, deleted, suite, rootConsumers, nodeConsumers);
      continue;
    }
    if (deleted) {
      fail(`deleted file requires the full suite: ${path}`);
      continue;
    }

    const assetImpact =
      WORKER_FILE.test(path) && rootConsumers.length === 0
        ? "worker entry"
        : PROCESS_FIXTURE.test(path) && rootConsumers.length === 0
          ? "process fixture"
          : FIXTURE_PATH.test(path) && rootConsumers.length === 0
            ? "fixture"
            : null;
    if (assetImpact) {
      fail(`${assetImpact} changed: ${path}`);
      continue;
    }

    if (isToolingOnly(path)) {
      if (rootConsumers.length > 0 || nodeConsumers.length > 0) {
        addRootTests(rootConsumers);
        addNodeTests(nodeConsumers);
        continue;
      }
      ignoredTooling.push(path);
      continue;
    }

    if (isCollectedUnitTest(path)) {
      if (
        entries.length === 1 &&
        !tuiTouched &&
        rootConsumers.length === 0 &&
        nodeConsumers.length === 0 &&
        isLeafCollectedTest(repositoryRoot, path)
      ) {
        testPaths.add(path);
        continue;
      }
      relatedPaths.add(path);
      continue;
    }

    if (isUnitPath(path)) {
      if (isUnitAsset(path) && rootConsumers.length === 0) {
        fail(`implicit asset has no known consumer: ${path}`);
        continue;
      }
      const sources = LOCALE_CATALOG.test(path)
        ? catalogEntrySources(repositoryRoot, path, change.status, base)
        : null;
      for (const related of sources ?? [path]) relatedPaths.add(related);
      addRootTests(rootConsumers);
      addNodeTests(nodeConsumers);
      continue;
    }

    addRootTests(rootConsumers);
    addNodeTests(nodeConsumers);
    if (rootConsumers.length === 0 && nodeConsumers.length === 0) {
      fail(`unclassified change requires the full suite: ${path}`);
    }
  }

  if (missingConsumers.length > 0) {
    return {
      mode: "full",
      paths: [],
      reason: `known consumer test is missing: ${summarize(missingConsumers)}`,
      ...guidance(),
    };
  }
  if (fullReason) return { mode: "full", paths: [], reason: fullReason, ...guidance() };

  const allPaths = [...new Set([...relatedPaths, ...testPaths])].sort();
  for (const path of allPaths) {
    if (!isExistingFile(repositoryRoot, path)) {
      return {
        mode: "full",
        paths: [],
        reason: `selected path is missing: ${path}`,
        ...guidance(),
      };
    }
  }

  if (relatedPaths.size > 0) {
    return {
      mode: "related",
      paths: allPaths,
      reason: `related to ${summarize([...relatedPaths].sort())}`,
      ...guidance(),
    };
  }
  if (testPaths.size > 0) {
    return {
      mode: "files",
      paths: allPaths,
      reason: `test files: ${summarize(allPaths)}`,
      ...guidance(),
    };
  }

  const reasons = [];
  if (ignoredDocs.length > 0) reasons.push(`documentation only: ${summarize(ignoredDocs)}`);
  if (nodeTests.size > 0) reasons.push(`node tests: ${summarize([...nodeTests].sort())}`);
  if (nodeLabels.size > 0) reasons.push(`node suites: ${[...nodeLabels].sort().join(", ")}`);
  if (tuiTouched) reasons.push("separate suites only: TUI (bun test)");
  if (ignoredSeparate.size > 0)
    reasons.push(`separate suites only: ${[...ignoredSeparate].sort().join(", ")}`);
  if (ignoredTooling.length > 0) reasons.push(`tooling only: ${summarize(ignoredTooling)}`);
  return {
    mode: "none",
    paths: [],
    reason: reasons.length > 0 ? reasons.join("; ") : "no root unit tests affected",
    ...guidance(),
  };
}
