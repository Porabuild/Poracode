#!/usr/bin/env node
/**
 * Rust migration closure audit (performance-plan.md, program rule 5).
 *
 * Each phase of the Rust migration ends with this audit: no library crate
 * without a dependent, no packaged binary that nothing launches, no rollout
 * flag still referenced, no migration-surface TypeScript module reachable only
 * from tests, and no status claim in the endgame document that the code
 * contradicts.
 *
 * Findings that exist today are recorded in PHASE_ALLOWLIST with the phase
 * that closes them. CI runs the default mode and fails on an unlisted finding
 * or doc drift. `--strict` fails on any finding at all; `--phase <N>` fails
 * when a finding is unlisted or is due by phase N.
 *
 * Usage:
 *   node scripts/rust-closure-audit.mjs [--strict] [--phase <N>] [--json]
 *                                      [--root <dir>]
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, posix, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/u;
const TEST_FILE_RE =
  /(?:\.(?:test|spec)\.[^./\\]+$)|(?:[\\/](?:__tests__|__fixtures__|fixtures|__snapshots__)[\\/])/u;

/**
 * Pre-migration gaps that are expected on the current master and the phase
 * that closes each one. Keep this list honest: an entry disappears when the
 * phase lands, not when the audit becomes inconvenient. Phase 5 closed the
 * last entry: `src/shared/host/hostd/HostdClient.ts` launches `poracode-hostd`.
 */
export const PHASE_ALLOWLIST = Object.freeze({});

/**
 * Rust binaries the desktop packaging script stages into resources/. The
 * marker is the extraResources source directory; the token is the executable
 * name production code must reference for the binary to have a launcher.
 */
export const PACKAGED_RUST_BINARIES = Object.freeze([
  {
    id: "binary:poracode-computer-use",
    label: "poracode-computer-use",
    token: "poracode-computer-use",
    marker: "resources/computer-use-helper",
    ownNativeMember: "computer-use-helper",
  },
  {
    id: "binary:poracode-execd",
    label: "poracode-execd",
    token: "poracode-execd",
    marker: "resources/execd",
    ownNativeMember: "execd",
  },
  {
    id: "binary:pty-job-owner",
    label: "pty-job-owner",
    token: "pty-job-owner",
    marker: "resources/pty-job-owner",
    ownNativeMember: "pty-job-owner",
  },
  {
    id: "binary:poracode-credstore",
    label: "poracode-credstore",
    token: "poracode-credstore",
    marker: "resources/credstore",
    ownNativeMember: "credstore",
  },
  {
    id: "binary:poracode-hostdb-writer",
    label: "poracode-hostdb-writer",
    token: "poracode-hostdb-writer",
    marker: "resources/hostdb-writer",
    ownNativeMember: "hostdb-writer",
  },
  {
    id: "binary:poracode-hostd",
    label: "poracode-hostd",
    token: "poracode-hostd",
    marker: "resources/hostd",
    ownNativeMember: "hostd",
  },
  {
    id: "binary:poracode-mcp-relay",
    label: "poracode-mcp-relay",
    token: "poracode-mcp-relay",
    marker: "resources/wsl-helpers",
    ownNativeMember: "mcp-relay",
  },
  {
    id: "binary:poracode-git-helper",
    label: "poracode-git-helper",
    token: "poracode-git-helper",
    marker: "resources/wsl-helpers",
    ownNativeMember: "git-helper",
  },
  {
    id: "binary:poracode-wslfs",
    label: "poracode-wslfs",
    token: "poracode-wslfs",
    marker: "resources/wsl-helpers",
    ownNativeMember: "wslfs",
  },
  {
    id: "binary:poracode-wslexec",
    label: "poracode-wslexec",
    token: "poracode-wslexec",
    marker: "resources/wsl-helpers",
    ownNativeMember: "wslexec",
  },
  {
    id: "binary:poracode-usage-scanner",
    label: "poracode-usage-scanner",
    token: "poracode-usage-scanner",
    marker: "resources/wsl-helpers",
    ownNativeMember: "usage-scanner",
  },
  {
    id: "binary:poracode-hook",
    label: "poracode-hook",
    token: "poracode-hook",
    marker: "resources/wsl-helpers",
    ownNativeMember: "poracode-hook",
  },
  {
    id: "binary:poracode-forge-http",
    label: "poracode-forge-http",
    token: "poracode-forge-http",
    marker: "resources/wsl-helpers",
    ownNativeMember: "crates/poracode-forge-http",
  },
  {
    id: "binary:poracode-chrome-native-host",
    label: "poracode-chrome-native-host",
    token: "poracode-chrome-native-host",
    marker: "resources/chrome-native-host",
    ownNativeMember: "chrome-native-host",
  },
]);

export const ROLLOUT_FLAGS = Object.freeze([
  "PORACODE_HOSTD_FRAMED_IPC",
  "PORACODE_EXECD_TERMINAL_OSC",
  "PORACODE_EXECD_NDJSON",
  "PORACODE_DISABLE_GIT_HELPER",
  "PORACODE_DISABLE_USAGE_SCANNER",
  "PORACODE_RELAY_USE_NODE",
  "PORACODE_RUST_MIGRATE",
  "PORACODE_CONTROLLED_POSIX_EXECD",
  "PORACODE_CONTROLLED_WINDOWS_EXECD",
]);

/** TypeScript modules that are part of the migration surface but not shipped. */
export const MIGRATION_SURFACE_MODULES = Object.freeze([]);

const ENDGAME_DOC = ".agents/docs/rust-migration-endgame.md";
const IMPORT_SPECIFIER_RE =
  /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)(["'])([^"'\n]+)\1/gu;
const RETIRED_SUBTREES = [
  "src/supervisor/agents/acp",
  "src/main/ssh-host",
  "src/main/ssh",
  "src/main/computer-use-host",
  "src/shared/host/computer-use",
  "src/server/relay",
  "src/main/supervisor",
  "src/shared/host/supervisor",
];
const RETIRED_PACKAGE_DEPENDENCY = "@agentclientprotocol/sdk";

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function toPosix(path) {
  return path.split(sep).join("/");
}

function walkSourceFiles(directory, files = [], skipDirs = new Set()) {
  if (!existsSync(directory)) return files;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && skipDirs.has(entry.name)) continue;
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) walkSourceFiles(fullPath, files, skipDirs);
    else if (entry.isFile() && SOURCE_FILE_RE.test(entry.name)) files.push(fullPath);
  }
  return files;
}

function walkRustFiles(directory, files = []) {
  if (!existsSync(directory)) return files;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && (entry.name === "target" || entry.name === "tests")) continue;
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) walkRustFiles(fullPath, files);
    else if (entry.isFile() && entry.name.endsWith(".rs")) files.push(fullPath);
  }
  return files;
}

function loadNativeProductionSources(repoRoot) {
  const nativeRoot = join(repoRoot, "native");
  const cargoPath = join(nativeRoot, "Cargo.toml");
  if (!existsSync(cargoPath)) return [];
  const members = parseWorkspaceMembers(readFileSync(cargoPath, "utf8"));
  const sources = [];
  for (const rawMember of members) {
    const member = toPosix(rawMember);
    for (const path of walkRustFiles(join(nativeRoot, member, "src"))) {
      const relativePath = toPosix(relative(repoRoot, path));
      if (/(?:^|\/)bin\/fake_[^/]+\.rs$/u.test(relativePath)) continue;
      const content = readFileSync(path, "utf8");
      const testIdx = content.indexOf("#[cfg(test)]");
      const prodContent = testIdx >= 0 ? content.slice(0, testIdx) : content;
      sources.push({ member, path, relativePath, content: prodContent });
    }
  }
  return sources.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

function loadProductionSources(repoRoot) {
  return walkSourceFiles(join(repoRoot, "src"))
    .map((path) => ({
      path,
      relativePath: toPosix(relative(repoRoot, path)),
      content: readFileSync(path, "utf8"),
    }))
    .filter((source) => !TEST_FILE_RE.test(source.relativePath))
    .sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

const AUXILIARY_SHARED_SKIP_DIRS = new Set(["node_modules", "dist", "build"]);
const PACKAGES_SKIP_DIRS = new Set([...AUXILIARY_SHARED_SKIP_DIRS, "test", "tests"]);

function loadAuxiliaryNonTestSources(repoRoot) {
  const files = [];
  const roots = [
    { dir: "scripts", skipDirs: AUXILIARY_SHARED_SKIP_DIRS },
    { dir: "tests", skipDirs: AUXILIARY_SHARED_SKIP_DIRS },
    { dir: "packages", skipDirs: PACKAGES_SKIP_DIRS },
  ];
  for (const { dir, skipDirs } of roots) {
    for (const path of walkSourceFiles(join(repoRoot, dir), [], skipDirs)) {
      const relativePath = toPosix(relative(repoRoot, path));
      if (TEST_FILE_RE.test(relativePath)) continue;
      if (relativePath === "scripts/rust-closure-audit.mjs") continue;
      files.push({
        path,
        relativePath,
        content: readFileSync(path, "utf8"),
      });
    }
  }
  return files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

function firstLineOf(content, needle) {
  const index = content.indexOf(needle);
  if (index < 0) return null;
  return content.slice(0, index).split("\n").length;
}

function firstUsageLine(content, needle) {
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.includes(needle)) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
      continue;
    }
    return index + 1;
  }
  return firstLineOf(content, needle);
}

function containsToken(content, token) {
  const boundary = `(?<![A-Za-z0-9_-])${escapeRegExp(token)}(?![A-Za-z0-9_-])`;
  return new RegExp(boundary, "u").test(content);
}

function parseWorkspaceMembers(cargoText) {
  const section = cargoText.match(/\[workspace\][\s\S]*?(?=\n\[|$)/u)?.[0] ?? "";
  const members = section.match(/members\s*=\s*\[([\s\S]*?)\]/u)?.[1] ?? "";
  return [...members.matchAll(/"([^"]+)"/gu)].map((match) => match[1]);
}

function readPackageName(manifestText) {
  return manifestText.match(/\[package\][^[]*?name\s*=\s*"([^"]+)"/u)?.[1] ?? null;
}

function hasDependency(manifestText, packageName) {
  const escaped = escapeRegExp(packageName);
  const assignment = new RegExp(`^\\s*${escaped}(?:\\.[A-Za-z0-9_-]+)?\\s*=`, "mu");
  const table = new RegExp(`^\\s*\\[(?:[^\\]\\n]*\\.)?${escaped}\\]\\s*$`, "mu");
  return assignment.test(manifestText) || table.test(manifestText);
}

function collectCrateFindings(repoRoot) {
  const nativeRoot = join(repoRoot, "native");
  const cargoPath = join(nativeRoot, "Cargo.toml");
  if (!existsSync(cargoPath)) {
    throw new Error(`Closure audit requires a workspace manifest at ${cargoPath}`);
  }
  const members = parseWorkspaceMembers(readFileSync(cargoPath, "utf8"));
  const manifests = members.map((member) => ({
    member: toPosix(member),
    manifest: readFileSync(join(nativeRoot, member, "Cargo.toml"), "utf8"),
  }));
  const findings = [];
  for (const entry of manifests) {
    if (!entry.member.startsWith("crates/")) continue;
    const packageName = readPackageName(entry.manifest);
    if (!packageName) continue;
    const dependents = manifests.filter(
      (candidate) =>
        candidate.member !== entry.member && hasDependency(candidate.manifest, packageName),
    );
    if (dependents.length === 0) {
      findings.push({
        id: `crate:${packageName}`,
        kind: "crate",
        message: `Workspace library crate ${packageName} has no Cargo dependent.`,
        reference: `native/${entry.member}/Cargo.toml`,
      });
    }
  }
  return findings;
}

function collectBinaryFindings(repoRoot, productionSources, nativeProductionSources = []) {
  const buildScriptPath = join(repoRoot, "scripts/build-desktop-artifact.mjs");
  if (!existsSync(buildScriptPath)) {
    throw new Error(`Closure audit requires the desktop packaging script at ${buildScriptPath}`);
  }
  const buildScript = readFileSync(buildScriptPath, "utf8");
  const findings = [];
  for (const binary of PACKAGED_RUST_BINARIES) {
    if (!containsToken(buildScript, binary.marker)) continue;
    const launcher =
      productionSources.find((source) => containsToken(source.content, binary.token)) ??
      nativeProductionSources.find(
        (source) =>
          source.member !== binary.ownNativeMember && containsToken(source.content, binary.token),
      );
    if (!launcher) {
      findings.push({
        id: binary.id,
        kind: "binary",
        message: `Packaged Rust binary ${binary.label} has no non-test production reference under src/ or native/ (outside its own crate).`,
        reference: "scripts/build-desktop-artifact.mjs",
      });
    }
  }
  return findings;
}

function collectFlagFindings(productionSources) {
  const findings = [];
  for (const flag of ROLLOUT_FLAGS) {
    const pattern = new RegExp(`\\b${escapeRegExp(flag)}\\b`, "u");
    const source = productionSources.find((entry) => pattern.test(entry.content));
    if (!source) continue;
    findings.push({
      id: `flag:${flag}`,
      kind: "flag",
      message: `Rollout flag ${flag} is still referenced in production code.`,
      reference: `${source.relativePath}:${source.content.slice(0, source.content.search(pattern)).split("\n").length}`,
    });
  }
  return findings;
}

function moduleBase(path) {
  return path.replace(/\.(?:[cm]?[jt]sx?)$/u, "").replace(/\/index$/u, "");
}

function extractSpecifiers(content) {
  const specifiers = [];
  for (const match of content.matchAll(IMPORT_SPECIFIER_RE)) {
    specifiers.push(match[2]);
  }
  return specifiers;
}

function resolveImportBase(importerPath, specifier) {
  if (specifier.startsWith("@/")) return `src/${specifier.slice(2)}`;
  if (specifier.startsWith(".")) {
    return posix.normalize(posix.join(posix.dirname(importerPath), specifier));
  }
  return null;
}

function importsModule(importerPath, content, targetBase) {
  for (const specifier of extractSpecifiers(content)) {
    const candidate = resolveImportBase(importerPath, specifier);
    if (candidate && moduleBase(candidate) === targetBase) return true;
  }
  return false;
}

function readSupervisorEntrypoints(repoRoot) {
  const tsdownPath = join(repoRoot, "tsdown.config.ts");
  if (!existsSync(tsdownPath)) return [];
  const configText = readFileSync(tsdownPath, "utf8");
  const entrypoints = [];
  for (const blockMatch of configText.matchAll(/\bentry\s*:\s*\{([\s\S]*?)\}/gu)) {
    const block = blockMatch[1];
    for (const propMatch of block.matchAll(/[A-Za-z0-9_]+\s*:\s*(["'])([^"'\n]+)\1/gu)) {
      const entryPath = toPosix(propMatch[2]);
      if (entryPath.startsWith("src/supervisor/")) {
        entrypoints.push(entryPath);
      }
    }
  }
  return [...new Set(entrypoints)];
}

function resolveSupervisorModule(importerPath, specifier, supervisorFilesByPath) {
  const candidate = resolveImportBase(importerPath, specifier);
  if (!candidate || !candidate.startsWith("src/supervisor/")) return null;
  const stripped = candidate.replace(/\.(?:[cm]?[jt]sx?)$/u, "");
  for (const pathCandidate of [
    candidate,
    stripped,
    `${stripped}.ts`,
    `${stripped}.mts`,
    `${stripped}.cts`,
    `${stripped}/index.ts`,
  ]) {
    if (supervisorFilesByPath.has(pathCandidate)) return pathCandidate;
  }
  return null;
}

function collectSupervisorClosureFindings(repoRoot, productionSources) {
  const supervisorSources = productionSources.filter(
    (source) =>
      source.relativePath.startsWith("src/supervisor/") && !source.relativePath.endsWith(".d.ts"),
  );
  if (supervisorSources.length === 0) return [];

  const supervisorFilesByPath = new Map(
    supervisorSources.map((source) => [source.relativePath, source]),
  );
  const entrypoints = readSupervisorEntrypoints(repoRoot);
  const visited = new Set();
  const queue = entrypoints.filter((entry) => supervisorFilesByPath.has(entry));

  while (queue.length > 0) {
    const current = queue.shift();
    if (visited.has(current)) continue;
    visited.add(current);
    const source = supervisorFilesByPath.get(current);
    if (!source) continue;
    for (const specifier of extractSpecifiers(source.content)) {
      const resolved = resolveSupervisorModule(current, specifier, supervisorFilesByPath);
      if (resolved && !visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }

  const findings = [];
  for (const source of supervisorSources) {
    if (visited.has(source.relativePath)) continue;
    findings.push({
      id: `supervisor-orphan:${source.relativePath}`,
      kind: "supervisor-orphan",
      message: `${source.relativePath} is not reachable from any active tsdown.config.ts entrypoint in src/supervisor/.`,
      reference: source.relativePath,
    });
  }
  return findings;
}

function collectExternalSupervisorImportFindings(productionSources, auxiliaryNonTestSources) {
  const findings = [];
  const externalSources = [
    ...productionSources.filter((source) => !source.relativePath.startsWith("src/supervisor/")),
    ...auxiliaryNonTestSources,
  ];
  for (const source of externalSources) {
    for (const specifier of extractSpecifiers(source.content)) {
      const candidate = resolveImportBase(source.relativePath, specifier);
      if (candidate === "src/supervisor" || candidate?.startsWith("src/supervisor/")) {
        findings.push({
          id: `external-supervisor-import:${source.relativePath}`,
          kind: "external-supervisor-import",
          message: `Non-test module ${source.relativePath} must not import retired supervisor code (${specifier}).`,
          reference: `${source.relativePath}:${firstUsageLine(source.content, specifier)}`,
        });
        break;
      }
    }
  }
  return findings;
}

function collectRetiredSurfaceFindings(repoRoot, productionSources, auxiliaryNonTestSources) {
  const findings = [];
  for (const subtree of RETIRED_SUBTREES) {
    if (existsSync(join(repoRoot, subtree))) {
      findings.push({
        id: `retired-subtree:${subtree}`,
        kind: "retired-subtree",
        message: `Retired subtree ${subtree} must not be reintroduced.`,
        reference: subtree,
      });
    }
  }

  const allNonTestSources = [...productionSources, ...auxiliaryNonTestSources];
  for (const source of allNonTestSources) {
    for (const specifier of extractSpecifiers(source.content)) {
      const candidate = resolveImportBase(source.relativePath, specifier);
      const matchedSubtree = RETIRED_SUBTREES.find(
        (subtree) => candidate === subtree || candidate?.startsWith(`${subtree}/`),
      );
      if (matchedSubtree) {
        findings.push({
          id: `retired-import:${source.relativePath}`,
          kind: "retired-subtree",
          message: `${source.relativePath} imports retired subtree ${matchedSubtree}.`,
          reference: `${source.relativePath}:${firstUsageLine(source.content, specifier)}`,
        });
        break;
      }
    }
  }

  const pkgPath = join(repoRoot, "package.json");
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const depSections = [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
      "overrides",
      "patchedDependencies",
    ];
    const hasRetiredDep = depSections.some((section) => {
      const entries = pkg[section];
      if (!entries || typeof entries !== "object") return false;
      return Object.keys(entries).some(
        (key) =>
          key === RETIRED_PACKAGE_DEPENDENCY || key.startsWith(`${RETIRED_PACKAGE_DEPENDENCY}@`),
      );
    });
    if (hasRetiredDep) {
      findings.push({
        id: `retired-dependency:${RETIRED_PACKAGE_DEPENDENCY}:package.json`,
        kind: "retired-dependency",
        message: `Retired dependency ${RETIRED_PACKAGE_DEPENDENCY} must not be present in package.json.`,
        reference: "package.json",
      });
    }
  }

  const tsdownPath = join(repoRoot, "tsdown.config.ts");
  if (existsSync(tsdownPath)) {
    const tsdownContent = readFileSync(tsdownPath, "utf8");
    if (tsdownContent.includes(RETIRED_PACKAGE_DEPENDENCY)) {
      findings.push({
        id: `retired-dependency:${RETIRED_PACKAGE_DEPENDENCY}:tsdown.config.ts`,
        kind: "retired-dependency",
        message: `Retired dependency ${RETIRED_PACKAGE_DEPENDENCY} must not be referenced in tsdown.config.ts.`,
        reference: `tsdown.config.ts:${firstUsageLine(tsdownContent, RETIRED_PACKAGE_DEPENDENCY)}`,
      });
    }
  }

  for (const source of allNonTestSources) {
    if (!source.content.includes(RETIRED_PACKAGE_DEPENDENCY)) continue;
    findings.push({
      id: `retired-dependency:${RETIRED_PACKAGE_DEPENDENCY}:${source.relativePath}`,
      kind: "retired-dependency",
      message: `Retired dependency ${RETIRED_PACKAGE_DEPENDENCY} must not be referenced in ${source.relativePath}.`,
      reference: `${source.relativePath}:${firstUsageLine(source.content, RETIRED_PACKAGE_DEPENDENCY)}`,
    });
  }

  return findings;
}

function collectTestOnlyFindings(repoRoot, productionSources) {
  const findings = [];
  for (const modulePath of MIGRATION_SURFACE_MODULES) {
    if (!existsSync(join(repoRoot, modulePath))) continue;
    const targetBase = moduleBase(modulePath);
    const importer = productionSources.find(
      (source) =>
        source.relativePath !== modulePath &&
        importsModule(source.relativePath, source.content, targetBase),
    );
    if (!importer) {
      findings.push({
        id: `test-only-ts:${modulePath}`,
        kind: "test-only-ts",
        message: `${modulePath} has no non-test production importer; only tests reach it.`,
        reference: modulePath,
      });
    }
  }
  return findings;
}

function collectDocFindings(repoRoot) {
  const docPath = join(repoRoot, ENDGAME_DOC);
  if (!existsSync(docPath)) return [];
  const doc = readFileSync(docPath, "utf8");
  const findings = [];
  const seen = new Set();
  const add = (id, message) => {
    if (seen.has(id)) return;
    seen.add(id);
    findings.push({ id, kind: "doc", message, reference: ENDGAME_DOC });
  };

  if (/remain\s+qualified\s+JavaScript\s+fallbacks?/iu.test(doc)) {
    add(
      "doc:mcp-relay-js-fallback",
      "The endgame document claims MCP relay modes remain qualified JavaScript fallbacks, but production fails closed.",
    );
  }

  for (const paragraph of doc.split(/\n\s*\n/u)) {
    const text = paragraph.replace(/\s+/gu, " ");
    if (
      /\bhostd\b/iu.test(text) &&
      /\blive\b/iu.test(text) &&
      !/managed-stdio-v2|managed storage|packaged but not|not yet launched|not launched/iu.test(
        text,
      )
    ) {
      add(
        "doc:hostd-live-unqualified",
        "Qualify live hostd claims with the managed storage scope.",
      );
    }
    if (
      /--serve/u.test(text) &&
      /\blive\b/iu.test(text) &&
      !/two runtime-event|two operations|only two|other writes|every other write|no production importer|remaining storage handoff/iu.test(
        text,
      )
    ) {
      add(
        "doc:writer-handoff-live-unqualified",
        "The endgame document claims hostdb-writer --serve writes are live without qualifying that only two runtime-event operations use it.",
      );
    }
    if (
      /writer handoff/iu.test(text) &&
      /\blive\b/iu.test(text) &&
      !/not yet|no production importer|remaining storage handoff|packaged but not/iu.test(text)
    ) {
      add(
        "doc:writer-handoff-live-unqualified",
        "The endgame document claims the writer handoff is live; writerHandoffExecutor.ts still has no production importer.",
      );
    }
  }
  return findings;
}

/**
 * Run every closure rule against a repository checkout.
 *
 * @param {{ repoRoot?: string, phase?: number | null, strict?: boolean }} [options]
 * @returns {{
 *   version: number,
 *   repository: string,
 *   mode: string,
 *   strict: boolean,
 *   phase: number | null,
 *   ok: boolean,
 *   findings: Array<Record<string, unknown>>,
 *   blocking: Array<Record<string, unknown>>,
 *   summary: { total: number, allowlisted: number, blocking: number }
 * }}
 */
export function runClosureAudit({ repoRoot = process.cwd(), phase = null, strict = false } = {}) {
  if (phase !== null && (!Number.isInteger(phase) || phase < 0)) {
    throw new Error(`--phase must be a non-negative integer, received ${String(phase)}`);
  }
  const root = resolve(repoRoot);
  const productionSources = loadProductionSources(root);
  const auxiliaryNonTestSources = loadAuxiliaryNonTestSources(root);
  const nativeProductionSources = loadNativeProductionSources(root);
  const findings = [
    ...collectCrateFindings(root),
    ...collectBinaryFindings(root, productionSources, nativeProductionSources),
    ...collectFlagFindings(productionSources),
    ...collectTestOnlyFindings(root, productionSources),
    ...collectSupervisorClosureFindings(root, productionSources),
    ...collectExternalSupervisorImportFindings(productionSources, auxiliaryNonTestSources),
    ...collectRetiredSurfaceFindings(root, productionSources, auxiliaryNonTestSources),
    ...collectDocFindings(root),
  ]
    .map((finding) => {
      const closingPhase = PHASE_ALLOWLIST[finding.id] ?? null;
      return { ...finding, closingPhase, allowlisted: closingPhase !== null };
    })
    .sort((left, right) => left.id.localeCompare(right.id));

  let blocking;
  let mode;
  if (strict) {
    mode = "strict";
    blocking = findings;
  } else if (phase !== null) {
    mode = `phase-${phase}`;
    blocking = findings.filter(
      (finding) => finding.closingPhase === null || finding.closingPhase <= phase,
    );
  } else {
    mode = "default";
    blocking = findings.filter((finding) => !finding.allowlisted);
  }

  return {
    version: 1,
    repository: root,
    mode,
    strict,
    phase,
    ok: blocking.length === 0,
    findings,
    blocking,
    summary: {
      total: findings.length,
      allowlisted: findings.filter((finding) => finding.allowlisted).length,
      blocking: blocking.length,
    },
  };
}

function formatReport(report) {
  const blockingIds = new Set(report.blocking.map((finding) => finding.id));
  const lines = [
    "Rust migration closure audit",
    `  repository: ${report.repository}`,
    `  mode: ${report.mode}`,
    `  findings: ${report.summary.total} (${report.summary.allowlisted} allowlisted, ${report.summary.blocking} blocking)`,
  ];
  for (const finding of report.findings) {
    const status = blockingIds.has(finding.id) ? "BLOCK" : "allow";
    const phase = finding.closingPhase === null ? "unlisted" : `phase ${finding.closingPhase}`;
    const reference = finding.reference ? ` (${finding.reference})` : "";
    lines.push(
      `  ${status.padEnd(5)} ${phase.padEnd(8)} ${finding.id} - ${finding.message}${reference}`,
    );
  }
  lines.push(report.ok ? "Closure audit passed." : "Closure audit failed.");
  return lines.join("\n");
}

const USAGE = `Usage: node scripts/rust-closure-audit.mjs [options]

  --strict        Fail when any finding exists, including allowlisted gaps
  --phase <N>     Fail when any finding is unlisted or closes by phase N
  --json          Emit the structured report as JSON
  --root <dir>    Audit a different checkout (default: current directory)
  --help          Show this help`;

function parseArgs(argv) {
  const options = { strict: false, phase: null, json: false, root: process.cwd() };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--strict") options.strict = true;
    else if (argument === "--json") options.json = true;
    else if (argument === "--help" || argument === "-h") return { help: true };
    else if (argument === "--phase" || argument.startsWith("--phase=")) {
      const raw = argument.startsWith("--phase=")
        ? argument.slice("--phase=".length)
        : argv[++index];
      const phase = Number(raw);
      if (!Number.isInteger(phase) || phase < 0) {
        throw new Error(`--phase expects a non-negative integer, received ${String(raw)}`);
      }
      options.phase = phase;
    } else if (argument === "--root" || argument.startsWith("--root=")) {
      const raw = argument.startsWith("--root=") ? argument.slice("--root=".length) : argv[++index];
      if (!raw) throw new Error("--root expects a directory");
      options.root = resolve(raw);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const report = runClosureAudit({
    repoRoot: options.root,
    phase: options.phase,
    strict: options.strict,
  });
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
