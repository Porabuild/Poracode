/**
 * Fast, diff-scoped, host-OS-only local verification runner.
 *
 * Designed for parallel git worktrees and fast agent feedback loops (inspired
 * by T3 Code's `scripts/check-changed.ts` and Turborepo/Zed workflows):
 *
 * - Runs changed-file format + lint on the fast gate lane (~1–3s).
 * - Runs cached `bun run typecheck` ONLY when root TS/JS/config files changed.
 * - Runs ONLY direct + sibling Vitest unit tests (plus explicit static-asset
 *   consumers) — never transitive `vitest related` fan-out and never `test:all`.
 * - Runs affected `node --test` files and conditional fast structural checks.
 * - For `native/` edits, runs host-OS-only `cargo fmt`, `cargo clippy`, and
 *   `cargo test` scoped to the touched crate(s) with debug profile, incremental
 *   builds ON, and capped `CARGO_BUILD_JOBS` — never WSL2, never cross-OS,
 *   never `--workspace`, and never ThinLTO release `prepare:hostd`.
 * - Prints a clear `CI also runs:` summary for the full regression and
 *   cross-platform checks owned by GitHub CI (PR checks and the post-merge master run).
 *
 * Usage:
 *   bun run check:changed [--since <ref>] [--reuse-passed] [--dry-run] [--format]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { localCargoEnv, withHeavyGate } from "./heavy-run-gate.mjs";
import { pruneStaleNativeBuild, seedNativeBuild } from "./lib/native-build-seed.mjs";
import { withTestTemp } from "./lib/test-temp.mjs";
import { changeBase, collectChanges, gitRoot, runCommand, UsageError } from "./test-local.mjs";

const VITEST_ENTRY = ["node_modules", "vitest", "vitest.mjs"];
const DEFAULT_BASE_REF = "origin/master";
const FILE_BATCH_SIZE = 40;

const FORMATTABLE_EXT = /\.(?:[cm]?[jt]sx?|jsonc?|css|md|mdx|html|ya?ml|toml)$/iu;
const LINTABLE_EXT = /\.(?:[cm]?[jt]sx?)$/iu;
const UNIT_TEST_FILE = /\.test\.tsx?$/u;
const PERF_TEST_FILE = /\.perf\.test\.ts$/u;
const BROWSER_TEST_FILE = /\.chromium\.test\.tsx$/u;
const NODE_TEST_FILE = /\.test\.mjs$/u;
const NODE_SOURCE_FILE = /\.(?:mjs|cjs|js|ts|tsx)$/u;
const TUI_TEST_FILE = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/u;

// Matches `.oxfmtrc.json` / `.oxlintrc.json` / `lint-staged.config.js` ignores.
const LINT_FORMAT_IGNORED_PREFIXES = [
  "tui/opencode/",
  "tui/node_modules/",
  "tui/dist/",
  "dist/",
  "node_modules/",
];
const FORMAT_IGNORED_PREFIXES = [...LINT_FORMAT_IGNORED_PREFIXES, "protocol/remote/v3/generated/"];
const LINT_FORMAT_IGNORED_FILES = new Set([
  "ios/App/App/Resources/mcp-app-host.js",
  "android/app/src/main/assets/mcp-app-host.js",
]);

const STATIC_VITEST_CONSUMERS = [
  ["resources/plugins/", ["src/shared/plugins/builtInCoreSkills.test.ts"]],
  [".agents/skills/interactive-testing/scripts/", ["src/main/debugCdpScripts.test.ts"]],
  [
    "protocol/remote/v3/generated/",
    ["src/shared/remote/contract/generate.test.ts", "protocol/remote/v3/native-parity.test.ts"],
  ],
  ["native/computer-use-helper/", ["src/shared/contracts/computerUseHelperContract.test.ts"]],
  ["src/renderer/locales/", ["src/renderer/i18n/i18n.test.ts"]],
];

const LINUX_ONLY_RUST_CRATES = new Set(["poracode-wslfs", "poracode-wslexec"]);
const WINDOWS_ONLY_RUST_CRATES = new Set([
  "poracode-pty-job-owner",
  "poracode-service-launcher",
  "poracode-winres",
]);

const ROOT_TS_CONFIG_FILES = new Set([
  "package.json",
  "bun.lock",
  "tsconfig.json",
  "vite.config.ts",
  "vitest.config.ts",
  "tsdown.config.ts",
  "lingui.config.ts",
]);

const safePath = (value) => (value.startsWith("-") ? `./${value}` : value);
const toPosix = (value) => value.split(sep).join("/");

function isIgnoredByPrefix(file, prefixes) {
  if (LINT_FORMAT_IGNORED_FILES.has(file)) return true;
  if (file.includes("/skills/heroui-react/") || file.startsWith(".agents/skills/heroui-react/")) {
    return true;
  }
  return prefixes.some((prefix) => file.startsWith(prefix));
}

function isExistingFile(root, relPath) {
  try {
    return fs.statSync(join(root, relPath)).isFile();
  } catch {
    return false;
  }
}

function isCollectedUnitTest(relPath) {
  if (
    !UNIT_TEST_FILE.test(relPath) ||
    PERF_TEST_FILE.test(relPath) ||
    BROWSER_TEST_FILE.test(relPath)
  ) {
    return false;
  }
  return (
    relPath.startsWith("src/") ||
    (relPath.startsWith("protocol/") && relPath.endsWith(".test.ts")) ||
    relPath.startsWith("website/src/") ||
    /^packages\/[^/]+\/src\//u.test(relPath)
  );
}

function isUnitSourceFile(relPath) {
  if (!/\.(?:ts|tsx)$/u.test(relPath) || isCollectedUnitTest(relPath)) return false;
  return (
    relPath.startsWith("src/") ||
    relPath.startsWith("protocol/") ||
    relPath.startsWith("website/src/") ||
    /^packages\/[^/]+\/src\//u.test(relPath)
  );
}

function isNodeOwnedPath(relPath) {
  return (
    relPath.startsWith("scripts/") ||
    relPath.startsWith(".agents/skills/") ||
    relPath.startsWith("packages/poracode-cli/")
  );
}

export function parseArgs(argv) {
  const options = {
    since: null,
    reuse: false,
    dryRun: false,
    format: false,
    help: false,
  };
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--reuse-passed") {
      options.reuse = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--format") {
      options.format = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--since" || arg.startsWith("--since=")) {
      if (options.since !== null) throw new UsageError("--since may be provided only once");
      const value = arg === "--since" ? args[++index] : arg.slice("--since=".length);
      if (!value || value.startsWith("-")) throw new UsageError("--since requires a git ref");
      options.since = value;
    } else {
      throw new UsageError(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

export function hostCompatibleRustCrate(pkgName, platform = process.platform) {
  if (LINUX_ONLY_RUST_CRATES.has(pkgName)) return platform === "linux";
  if (WINDOWS_ONLY_RUST_CRATES.has(pkgName)) return platform === "win32";
  return true;
}

function parsePackageName(manifestText) {
  const section = /\[package\]([\s\S]*?)(?=\n\[|$)/u.exec(manifestText)?.[1];
  if (!section) return null;
  return /^\s*name\s*=\s*"([^"]+)"/mu.exec(section)?.[1] ?? null;
}

/**
 * Discovers Cargo workspace member directories and package names from
 * `native/Cargo.toml` so changed `native/<dir>/...` paths map cleanly to `-p`.
 */
export function discoverRustWorkspace(root) {
  const workspaceManifest = join(root, "native", "Cargo.toml");
  if (!fs.existsSync(workspaceManifest)) return [];
  const text = fs.readFileSync(workspaceManifest, "utf8");
  const membersBlock = /\bmembers\s*=\s*\[([\s\S]*?)\]/u.exec(text)?.[1] ?? "";
  const crates = [];
  for (const match of membersBlock.matchAll(/"([^"]+)"/gu)) {
    const relMember = match[1].replace(/\/+$/u, "");
    const manifestPath = join(root, "native", relMember, "Cargo.toml");
    if (!fs.existsSync(manifestPath)) continue;
    const name = parsePackageName(fs.readFileSync(manifestPath, "utf8"));
    if (!name) continue;
    crates.push({
      name,
      prefix: `native/${relMember}/`,
      dir: `native/${relMember}`,
    });
  }
  // Longest prefix first so nested directories win over shallow prefixes.
  return crates.sort((a, b) => b.prefix.length - a.prefix.length);
}

/**
 * Finds sibling Vitest unit test files for a changed source file without
 * running transitive `vitest related` dependency graph traversal.
 */
export function findSiblingUnitTests(root, relPath, dirCache = new Map()) {
  const dir = dirname(relPath);
  const file = basename(relPath);
  const stem = file.replace(/\.(?:ts|tsx)$/u, "");
  if (!stem || stem === file) return [];
  const matches = new Set();

  const scanDir = (candidateDir) => {
    const absDir = join(root, candidateDir);
    let entries = dirCache.get(absDir);
    if (entries === undefined) {
      try {
        entries = fs.readdirSync(absDir);
      } catch {
        entries = [];
      }
      dirCache.set(absDir, entries);
    }
    for (const entry of entries) {
      if (
        (entry === `${stem}.test.ts` ||
          entry === `${stem}.test.tsx` ||
          (entry.startsWith(`${stem}.`) && UNIT_TEST_FILE.test(entry))) &&
        !PERF_TEST_FILE.test(entry) &&
        !BROWSER_TEST_FILE.test(entry)
      ) {
        const candidate = toPosix(join(candidateDir, entry));
        if (isCollectedUnitTest(candidate) && isExistingFile(root, candidate)) {
          matches.add(candidate);
        }
      }
    }
  };

  scanDir(dir);
  scanDir(join(dir, "__tests__"));
  return [...matches].sort();
}

function findAffectedNodeTests(root, changedPaths) {
  const tests = new Set();
  const addIfExists = (candidate) => {
    if (candidate && isExistingFile(root, candidate)) tests.add(candidate);
  };

  for (const relPath of changedPaths) {
    if (NODE_TEST_FILE.test(relPath) && isNodeOwnedPath(relPath)) {
      addIfExists(relPath);
    }
    if (
      isNodeOwnedPath(relPath) &&
      NODE_SOURCE_FILE.test(relPath) &&
      !NODE_TEST_FILE.test(relPath)
    ) {
      const sibling = `${relPath.replace(/\.(?:mjs|cjs|js|ts|tsx)$/u, "")}.test.mjs`;
      addIfExists(sibling);
      // e.g. scripts/lib/native-helper-prepare.mjs -> scripts/native-helper-prepare.test.mjs
      if (relPath.startsWith("scripts/lib/")) {
        const parentSibling = `scripts/${basename(relPath).replace(/\.(?:mjs|cjs|js|ts|tsx)$/u, "")}.test.mjs`;
        addIfExists(parentSibling);
      }
    }
    if (
      relPath === "AGENTS.md" ||
      relPath.startsWith(".agents/docs/") ||
      /^\.agents\/skills\/[^/]+\/SKILL\.md$/u.test(relPath)
    ) {
      addIfExists("scripts/agent-docs-integrity.test.mjs");
    }
    if (relPath.startsWith(".github/workflows/") || relPath.startsWith(".github/actions/")) {
      addIfExists("scripts/workflow-hygiene.test.mjs");
      addIfExists("scripts/node-version-pin.test.mjs");
    }
    if (relPath === ".nvmrc") {
      addIfExists("scripts/node-version-pin.test.mjs");
    }
    if (
      relPath === "turbo.json" ||
      relPath === ".husky/pre-commit" ||
      relPath === "scripts/turbo.mjs"
    ) {
      addIfExists("scripts/turbo.test.mjs");
    }
    if (relPath === "scripts/local-ci-runner.mjs" || relPath === "scripts/local-ci.mjs") {
      addIfExists("scripts/local-ci.test.mjs");
    }
    if (relPath.startsWith(".agents/skills/interactive-testing/scripts/")) {
      const smokeDir = join(root, ".agents/skills/interactive-testing/scripts");
      try {
        for (const entry of fs.readdirSync(smokeDir)) {
          if (entry.endsWith(".test.mjs")) {
            addIfExists(`.agents/skills/interactive-testing/scripts/${entry}`);
          }
        }
      } catch {
        // Fixture without interactive-testing scripts.
      }
    }
  }
  return [...tests].sort();
}

function affectsRootTypecheck(relPath) {
  if (ROOT_TS_CONFIG_FILES.has(relPath)) return true;
  if (relPath.startsWith("src/") && /\.(?:[cm]?[jt]sx?|json)$/u.test(relPath)) return true;
  if (relPath.startsWith("protocol/") && /\.(?:[cm]?[jt]sx?|json)$/u.test(relPath)) return true;
  if (relPath.startsWith("tests/") && /\.(?:[cm]?[jt]sx?)$/u.test(relPath)) return true;
  if (/^packages\/[^/]+\/(?:src\/|package\.json$|tsconfig[^/]*\.json$)/u.test(relPath)) return true;
  return false;
}

function affectsFullArchitectureCheck(relPath) {
  return (
    relPath === "package.json" ||
    /^scripts\/(?:architecture-imports|provider-isolation-audit|agent-docs-integrity|verify-surface)/u.test(
      relPath,
    )
  );
}

function affectsProviderIsolationAudit(relPath) {
  return relPath.startsWith("src/");
}

/** Pure planner for fast local diff-scoped verification. */
export function planChangedChecks(
  changes,
  root,
  { platform = process.platform, format = false } = {},
) {
  const allPaths = changes.map((entry) => entry.path);
  const existingPaths = changes
    .filter((entry) => entry.status !== "deleted" && isExistingFile(root, entry.path))
    .map((entry) => entry.path);

  const formatFiles = existingPaths
    .filter(
      (file) => FORMATTABLE_EXT.test(file) && !isIgnoredByPrefix(file, FORMAT_IGNORED_PREFIXES),
    )
    .sort();
  const lintFiles = existingPaths
    .filter(
      (file) => LINTABLE_EXT.test(file) && !isIgnoredByPrefix(file, LINT_FORMAT_IGNORED_PREFIXES),
    )
    .sort();
  const typeAwareLintFiles = lintFiles.filter((file) => !file.startsWith("tui/"));

  const runTypecheck = allPaths.some(affectsRootTypecheck);
  const runWebsiteTypecheck = allPaths.some((file) => file.startsWith("website/"));
  const runArchitectureCheck = allPaths.some(affectsFullArchitectureCheck);
  const runProviderIsolationAudit =
    !runArchitectureCheck &&
    allPaths.some(affectsProviderIsolationAudit) &&
    isExistingFile(root, "scripts/provider-isolation-audit.mjs");
  const runProtocolCheck = allPaths.some(
    (file) =>
      file.startsWith("src/shared/remote/contract/") || file.startsWith("protocol/remote/v3/"),
  );

  const dirCache = new Map();
  const vitestSet = new Set();
  for (const relPath of allPaths) {
    if (isCollectedUnitTest(relPath) && isExistingFile(root, relPath)) {
      vitestSet.add(relPath);
    } else if (isUnitSourceFile(relPath)) {
      for (const sibling of findSiblingUnitTests(root, relPath, dirCache)) {
        vitestSet.add(sibling);
      }
    }
    for (const [prefix, consumers] of STATIC_VITEST_CONSUMERS) {
      if (relPath.startsWith(prefix)) {
        for (const consumer of consumers) {
          if (isExistingFile(root, consumer)) vitestSet.add(consumer);
        }
      }
    }
  }
  const vitestFiles = [...vitestSet].sort();

  const nodeTests = findAffectedNodeTests(root, allPaths);

  // TUI scoping
  const tuiPaths = allPaths.filter(
    (file) => file.startsWith("tui/") && !isIgnoredByPrefix(file, LINT_FORMAT_IGNORED_PREFIXES),
  );
  const tuiTypecheck = tuiPaths.length > 0;
  let tuiTests = null;
  if (tuiPaths.length > 0) {
    const onlyTuiTests = tuiPaths.every((file) => TUI_TEST_FILE.test(file));
    tuiTests = onlyTuiTests ? tuiPaths.filter((file) => isExistingFile(root, file)).sort() : [];
  }

  // Host-OS-only Rust scoping (never WSL2, never cross-OS, never --workspace)
  const nativePaths = allPaths.filter((file) => file.startsWith("native/"));
  const workspaceCrates = nativePaths.length > 0 ? discoverRustWorkspace(root) : [];
  const rustPackages = new Set();
  const skippedForeignPackages = new Set();
  let rustQualityTests = false;
  let rustRootManifestChanged = false;
  let rustSourceChanged = false;

  for (const relPath of nativePaths) {
    if (relPath.endsWith(".rs")) rustSourceChanged = true;
    if (relPath.startsWith("native/quality/")) {
      rustQualityTests = true;
      continue;
    }
    const crate = workspaceCrates.find((candidate) => relPath.startsWith(candidate.prefix));
    if (crate) {
      if (hostCompatibleRustCrate(crate.name, platform)) {
        rustPackages.add(crate.name);
      } else {
        skippedForeignPackages.add(crate.name);
      }
    } else if (relPath === "native/Cargo.toml" || relPath === "native/Cargo.lock") {
      rustRootManifestChanged = true;
    }
  }

  const rustFmtFiles = existingPaths
    .filter((file) => file.startsWith("native/") && file.endsWith(".rs"))
    .sort();
  const rust = {
    touched: nativePaths.length > 0,
    fmtFiles: rustFmtFiles,
    review: rustSourceChanged && isExistingFile(root, "scripts/rust-review.mjs"),
    packages: [...rustPackages].sort(),
    skippedForeignPackages: [...skippedForeignPackages].sort(),
    checkFallbackPackage:
      rustRootManifestChanged && rustPackages.size === 0 && !rustQualityTests
        ? "poracode-hostd"
        : null,
    qualityTests: rustQualityTests,
  };

  // Build explicit `CI also runs:` summary so agents know full cross-OS and
  // broad regression gates belong to GitHub Actions.
  const ciAlsoRuns = [];
  if (allPaths.length > 0) {
    if (runTypecheck || vitestFiles.length > 0 || allPaths.some((p) => p.startsWith("src/"))) {
      ciAlsoRuns.push("full 6-shard Vitest suite + canonical web build (ci.yml)");
    }
    if (allPaths.some((p) => p.startsWith("src/renderer/") || BROWSER_TEST_FILE.test(p))) {
      ciAlsoRuns.push("Chromium browser layout suite (browser-layout.yml)");
    }
    if (rust.touched) {
      const skippedNote =
        rust.skippedForeignPackages.length > 0
          ? ` including foreign-OS crates (${rust.skippedForeignPackages.join(", ")})`
          : "";
      ciAlsoRuns.push(
        `cross-OS Rust matrices (Linux / macOS / Windows, cargo doc + cargo deny)${skippedNote}`,
      );
    }
    if (
      allPaths.some(
        (p) =>
          p.includes("/wsl/") ||
          p.startsWith("native/wsl") ||
          p.startsWith("tests/real-wsl/") ||
          p.startsWith("scripts/prepare-wsl"),
      )
    ) {
      ciAlsoRuns.push("real WSL2 Linux qualification (windows-wsl-qualification.yml)");
    }
    if (
      allPaths.some(
        (p) =>
          p.startsWith("src/shared/remote/") ||
          p.startsWith("src/host/") ||
          p.startsWith("src/server/") ||
          p.startsWith("protocol/") ||
          p.startsWith("tests/native-e2e/") ||
          p.startsWith("native/hostd/"),
      )
    ) {
      ciAlsoRuns.push("native E2E foundation & server qualification (native-ci.yml)");
    }
    if (allPaths.some((p) => p.startsWith("android/"))) {
      ciAlsoRuns.push("Android build, lint, and unit/instrumented checks (native-ci.yml)");
    }
    if (allPaths.some((p) => p.startsWith("ios/"))) {
      ciAlsoRuns.push("iOS Swift contract checks and simulator compile (native-ci.yml)");
    }
  }

  return {
    format,
    formatFiles,
    lintFiles,
    typeAwareLintFiles,
    runTypecheck,
    runWebsiteTypecheck,
    runArchitectureCheck,
    runProviderIsolationAudit,
    runProtocolCheck,
    vitestFiles,
    nodeTests,
    tuiTypecheck,
    tuiTests,
    rust,
    ciAlsoRuns,
  };
}

function hasAnyChecks(plan) {
  return (
    plan.formatFiles.length > 0 ||
    plan.lintFiles.length > 0 ||
    plan.runTypecheck ||
    plan.runWebsiteTypecheck ||
    plan.runArchitectureCheck ||
    plan.runProviderIsolationAudit ||
    plan.runProtocolCheck ||
    plan.vitestFiles.length > 0 ||
    plan.nodeTests.length > 0 ||
    plan.tuiTypecheck ||
    plan.tuiTests !== null ||
    plan.rust.fmtFiles.length > 0 ||
    plan.rust.review ||
    plan.rust.packages.length > 0 ||
    plan.rust.checkFallbackPackage !== null ||
    plan.rust.qualityTests
  );
}

function resolveDefaultSince(root) {
  const probe = spawnSync(
    "git",
    ["rev-parse", "--verify", "--quiet", `${DEFAULT_BASE_REF}^{commit}`],
    {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
      windowsHide: true,
    },
  );
  return probe.status === 0 ? DEFAULT_BASE_REF : null;
}

function resolveBunBinary(root) {
  // Always prefer the repository's pinned Bun binary from setup-bun.mjs so
  // bare `bun run check:changed` works even when global PATH has an older Bun
  // without the pinned built-in `lint` / `fmt` / `check` commands.
  const setupScript = join(root, "scripts", "setup-bun.mjs");
  if (fs.existsSync(setupScript)) {
    const resolved = spawnSync(
      process.execPath,
      [setupScript, "--run", "--print", "process.execPath"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    if (resolved.status === 0 && resolved.stdout.trim()) {
      return resolved.stdout.trim();
    }
  }
  const envBin = process.env.npm_execpath;
  if (envBin && /\bbun(?:\.exe)?$/iu.test(envBin) && fs.existsSync(envBin)) {
    return envBin;
  }
  return "bun";
}

function bunEnvWithPath(bunBin, extra = {}) {
  const env = { ...process.env, ...extra };
  if (bunBin !== "bun") {
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    env[pathKey] = `${dirname(bunBin)}${delimiter}${env[pathKey] ?? ""}`;
  }
  return env;
}

function chunk(items, size) {
  const batches = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

function computeFingerprint(root, since, base, changes, plan, bunBin) {
  const unmerged = spawnSync("git", ["ls-files", "-u", "-z"], {
    cwd: root,
    encoding: "buffer",
    windowsHide: true,
  });
  if (unmerged.status !== 0 || unmerged.stdout.length > 0) return null;
  const bunRev = spawnSync(bunBin, ["--revision"], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify([
      "check-changed-v1",
      root,
      since,
      base,
      changes,
      plan,
      process.platform,
      process.arch,
      process.version,
      bunRev.status === 0 ? bunRev.stdout.trim() : "",
    ]),
  );
  for (const dir of ["node_modules", "tui/node_modules"]) {
    const stat = fs.statSync(join(root, dir), { throwIfNoEntry: false });
    hash.update(JSON.stringify([dir, stat?.ino, stat?.birthtimeMs, stat?.mtimeMs]));
  }
  for (const { path } of changes) {
    const abs = join(root, path);
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) return null;
    hash.update(JSON.stringify([path, stat?.mode, stat?.size]));
    if (stat) hash.update(fs.readFileSync(abs));
  }
  return hash.digest("hex");
}

function printPlanSummary(plan, { dryRun = false } = {}) {
  const prefix = dryRun ? "[check:changed] (dry-run) " : "[check:changed] ";
  const items = [];
  if (plan.formatFiles.length) {
    items.push(`${plan.format ? "fmt" : "fmt:check"} (${plan.formatFiles.length} file(s))`);
  }
  if (plan.lintFiles.length) items.push(`lint (${plan.lintFiles.length} file(s))`);
  if (plan.runTypecheck) items.push("typecheck (cached)");
  if (plan.runWebsiteTypecheck) items.push("typecheck:website");
  if (plan.runArchitectureCheck) items.push("architecture:check");
  if (plan.runProviderIsolationAudit) items.push("provider-isolation-audit");
  if (plan.runProtocolCheck) items.push("protocol:remote:v3:check");
  if (plan.vitestFiles.length) items.push(`vitest (${plan.vitestFiles.length} file(s))`);
  if (plan.nodeTests.length) items.push(`node --test (${plan.nodeTests.length} file(s))`);
  if (plan.tuiTypecheck) items.push("tui:typecheck");
  if (plan.tuiTests !== null) {
    items.push(
      plan.tuiTests.length ? `tui test (${plan.tuiTests.length} file(s))` : "tui:test (full TUI)",
    );
  }
  if (plan.rust.fmtFiles.length) {
    items.push(
      `${plan.format ? "rustfmt" : "rustfmt --check"} (${plan.rust.fmtFiles.length} file(s))`,
    );
  }
  if (plan.rust.review) items.push("rust-review");
  if (plan.rust.packages.length) {
    items.push(`cargo clippy+test (${plan.rust.packages.join(", ")})`);
  } else if (plan.rust.checkFallbackPackage) {
    items.push(`cargo check (${plan.rust.checkFallbackPackage})`);
  }
  if (plan.rust.qualityTests) items.push("cargo test (native/quality)");

  console.log(`${prefix}Selected: ${items.length ? items.join(" | ") : "none"}`);
  if (plan.rust.skippedForeignPackages.length > 0) {
    console.log(
      `${prefix}Skipped foreign-OS Rust crate(s) on ${process.platform}: ${plan.rust.skippedForeignPackages.join(", ")}`,
    );
  }
}

function printCiSummary(plan) {
  if (plan.ciAlsoRuns.length === 0) return;
  console.log(`[check:changed] CI also runs: ${plan.ciAlsoRuns.join("; ")}.`);
}

async function runStep(label, fn) {
  const started = Date.now();
  console.log(`[check:changed] -> ${label}`);
  const code = await fn();
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  if (code !== 0) {
    console.error(`[check:changed] FAILED ${label} (${elapsed}s, exit ${code})`);
    return code;
  }
  console.log(`[check:changed] PASSED ${label} (${elapsed}s)`);
  return 0;
}

export async function executePlan(root, plan, bunBin) {
  // Phase 1: Fast static checks on the fast lane (never wait behind heavy suites).
  const hasFastPhase =
    plan.formatFiles.length > 0 ||
    plan.lintFiles.length > 0 ||
    plan.rust.fmtFiles.length > 0 ||
    plan.runTypecheck ||
    plan.runWebsiteTypecheck ||
    plan.runArchitectureCheck ||
    plan.runProviderIsolationAudit ||
    plan.runProtocolCheck;

  if (hasFastPhase) {
    const fastCode = await withHeavyGate(
      async (gateEnv) => {
        if (plan.formatFiles.length > 0) {
          const code = await runStep(
            `${plan.format ? "format" : "format check"} (${plan.formatFiles.length} file(s))`,
            async () => {
              const argsBase = plan.format
                ? ["fmt", "--no-script", "--no-error-on-unmatched-pattern"]
                : ["fmt", "--no-script", "--check", "--no-error-on-unmatched-pattern"];
              for (const batch of chunk(plan.formatFiles, FILE_BATCH_SIZE)) {
                const status = await runCommand(bunBin, [...argsBase, ...batch.map(safePath)], {
                  cwd: root,
                  env: bunEnvWithPath(bunBin, gateEnv),
                });
                if (status !== 0) return status;
              }
              return 0;
            },
          );
          if (code !== 0) return code;
        }

        if (plan.lintFiles.length > 0) {
          const code = await runStep(`lint (${plan.lintFiles.length} file(s))`, async () => {
            for (const batch of chunk(plan.lintFiles, FILE_BATCH_SIZE)) {
              const status = await runCommand(
                bunBin,
                ["lint", "--no-script", "--deny-warnings", ...batch.map(safePath)],
                {
                  cwd: root,
                  env: bunEnvWithPath(bunBin, gateEnv),
                },
              );
              if (status !== 0) return status;
            }
            for (const batch of chunk(plan.typeAwareLintFiles, FILE_BATCH_SIZE)) {
              const status = await runCommand(
                bunBin,
                [
                  "lint",
                  "--no-script",
                  "--type-aware",
                  "--deny-warnings",
                  "-c",
                  ".oxlintrc.type-aware.json",
                  ...batch.map(safePath),
                ],
                {
                  cwd: root,
                  env: bunEnvWithPath(bunBin, gateEnv),
                },
              );
              if (status !== 0) return status;
            }
            return 0;
          });
          if (code !== 0) return code;
        }

        if (plan.rust.fmtFiles.length > 0) {
          const code = await runStep(
            `${plan.format ? "rustfmt" : "rustfmt --check"} (${plan.rust.fmtFiles.length} file(s))`,
            async () => {
              const configPath = join(root, "native", "rustfmt.toml");
              const configArgs = fs.existsSync(configPath)
                ? ["--config-path", configPath]
                : ["--edition", "2024"];
              const modeArgs = plan.format ? [] : ["--check"];
              for (const batch of chunk(plan.rust.fmtFiles, FILE_BATCH_SIZE)) {
                const status = await runCommand(
                  "rustfmt",
                  [...modeArgs, ...configArgs, ...batch.map(safePath)],
                  { cwd: root, env: { ...process.env, ...gateEnv } },
                );
                if (status !== 0) return status;
              }
              return 0;
            },
          );
          if (code !== 0) return code;
        }

        if (plan.runTypecheck) {
          const code = await runStep("typecheck (cached)", () =>
            runCommand(bunBin, ["run", "typecheck"], {
              cwd: root,
              env: bunEnvWithPath(bunBin, gateEnv),
            }),
          );
          if (code !== 0) return code;
        }

        if (plan.runWebsiteTypecheck) {
          const code = await runStep("typecheck:website", () =>
            runCommand(bunBin, ["run", "typecheck:website"], {
              cwd: root,
              env: bunEnvWithPath(bunBin, gateEnv),
            }),
          );
          if (code !== 0) return code;
        }

        if (plan.runArchitectureCheck) {
          const code = await runStep("architecture:check", () =>
            runCommand(bunBin, ["run", "architecture:check"], {
              cwd: root,
              env: bunEnvWithPath(bunBin, gateEnv),
            }),
          );
          if (code !== 0) return code;
        }

        if (plan.runProviderIsolationAudit) {
          const code = await runStep("provider-isolation-audit", () =>
            runCommand(process.execPath, ["scripts/provider-isolation-audit.mjs"], {
              cwd: root,
              env: { ...process.env, ...gateEnv },
            }),
          );
          if (code !== 0) return code;
        }

        if (plan.runProtocolCheck) {
          const code = await runStep("protocol:remote:v3:check", () =>
            runCommand(bunBin, ["run", "protocol:remote:v3:check"], {
              cwd: root,
              env: bunEnvWithPath(bunBin, gateEnv),
            }),
          );
          if (code !== 0) return code;
        }

        return 0;
      },
      { command: "check:changed (fast)", cwd: root, lane: "fast" },
    );
    if (fastCode !== 0) return fastCode;
  }

  // Phase 2: Affected node --test files (lightweight, runs outside heavy slot).
  if (plan.nodeTests.length > 0) {
    const code = await runStep(`node --test (${plan.nodeTests.length} file(s))`, () => {
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      // Strip package-runner lifecycle vars so tests invoking `bun` / `lint-staged`
      // inside isolated fixtures behave identically under `bun run check:changed`.
      for (const key of Object.keys(env)) {
        if (/^npm_(?:lifecycle|package|execpath)/iu.test(key)) delete env[key];
      }
      return runCommand(process.execPath, ["--test", ...plan.nodeTests.map(safePath)], {
        cwd: root,
        env,
      });
    });
    if (code !== 0) return code;
  }

  if (plan.rust.review) {
    const code = await runStep("rust-review", () =>
      runCommand(process.execPath, ["scripts/rust-review.mjs"], { cwd: root }),
    );
    if (code !== 0) return code;
  }

  // Phase 3: Heavy test/compile phase (Vitest, TUI, Cargo) serialized on one heavy gate slot.
  const hasHeavyPhase =
    plan.vitestFiles.length > 0 ||
    plan.tuiTypecheck ||
    plan.tuiTests !== null ||
    plan.rust.packages.length > 0 ||
    plan.rust.checkFallbackPackage !== null ||
    plan.rust.qualityTests;

  if (!hasHeavyPhase) return 0;

  return withHeavyGate(
    async (gateEnv) => {
      if (plan.vitestFiles.length > 0) {
        const code = await runStep(`vitest (${plan.vitestFiles.length} file(s))`, () =>
          runCommand(
            process.execPath,
            [
              join(root, ...VITEST_ENTRY),
              "run",
              "--configLoader",
              "runner",
              ...plan.vitestFiles.map(safePath),
            ],
            { cwd: root, env: { ...process.env, ...gateEnv } },
          ),
        );
        if (code !== 0) return code;
      }

      if (plan.tuiTypecheck || plan.tuiTests !== null) {
        if (
          fs.existsSync(join(root, "tui", "package.json")) &&
          !fs.existsSync(join(root, "tui", "node_modules"))
        ) {
          const installCode = await runStep("tui:install", () =>
            runCommand(bunBin, ["run", "tui:install"], {
              cwd: root,
              env: bunEnvWithPath(bunBin, gateEnv),
            }),
          );
          if (installCode !== 0) return installCode;
        }
        if (plan.tuiTypecheck) {
          const code = await runStep("tui:typecheck", () =>
            runCommand(bunBin, ["run", "tui:typecheck"], {
              cwd: root,
              env: bunEnvWithPath(bunBin, gateEnv),
            }),
          );
          if (code !== 0) return code;
        }
        if (plan.tuiTests !== null) {
          const code = await runStep(
            plan.tuiTests.length ? `tui test (${plan.tuiTests.length} file(s))` : "tui:test",
            () => {
              if (plan.tuiTests.length === 0) {
                return runCommand(bunBin, ["run", "tui:test"], {
                  cwd: root,
                  env: bunEnvWithPath(bunBin, gateEnv),
                });
              }
              const paths = plan.tuiTests.map((file) =>
                safePath(file.startsWith("tui/") ? file.slice(4) : file),
              );
              return runCommand(bunBin, ["test", ...paths], {
                cwd: join(root, "tui"),
                env: bunEnvWithPath(bunBin, gateEnv),
              });
            },
          );
          if (code !== 0) return code;
        }
      }

      const nativeDir = join(root, "native");
      const cargoEnv = localCargoEnv({ ...process.env, ...gateEnv });
      if (plan.rust.packages.length > 0 || plan.rust.checkFallbackPackage) {
        const seeded = seedNativeBuild(nativeDir);
        if (seeded) {
          console.log(`Reused ${seeded.units} compiled dependencies from ${seeded.donor}`);
        } else {
          const pruned = pruneStaleNativeBuild(nativeDir);
          if (pruned && (pruned.removedUnits > 0 || pruned.removedIncremental > 0))
            console.log(
              `Pruned ${pruned.removedUnits} stale build unit(s) and ${pruned.removedIncremental} incremental session(s)`,
            );
        }
      }

      if (plan.rust.packages.length > 0) {
        const pkgArgs = plan.rust.packages.flatMap((pkg) => ["-p", pkg]);
        const clippyCode = await runStep(`cargo clippy (${plan.rust.packages.join(", ")})`, () =>
          runCommand(
            "cargo",
            ["clippy", "--locked", ...pkgArgs, "--all-targets", "--", "-D", "warnings"],
            { cwd: nativeDir, env: cargoEnv },
          ),
        );
        if (clippyCode !== 0) return clippyCode;

        const testCode = await runStep(`cargo test (${plan.rust.packages.join(", ")})`, () =>
          withTestTemp(cargoEnv, (env) =>
            runCommand("cargo", ["test", "--locked", ...pkgArgs], { cwd: nativeDir, env }),
          ),
        );
        if (testCode !== 0) return testCode;
      } else if (plan.rust.checkFallbackPackage) {
        const pkg = plan.rust.checkFallbackPackage;
        const checkCode = await runStep(`cargo check (${pkg})`, () =>
          runCommand("cargo", ["check", "--locked", "-p", pkg], { cwd: nativeDir, env: cargoEnv }),
        );
        if (checkCode !== 0) return checkCode;
      }

      if (plan.rust.qualityTests) {
        const qualityCode = await runStep("cargo test (native/quality)", () =>
          withTestTemp(cargoEnv, (env) =>
            runCommand("cargo", ["test", "--locked", "--manifest-path", "quality/Cargo.toml"], {
              cwd: nativeDir,
              env,
            }),
          ),
        );
        if (qualityCode !== 0) return qualityCode;
      }

      return 0;
    },
    { command: "check:changed (heavy)", cwd: root, lane: "heavy" },
  );
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`[check:changed] ${error.message}`);
    return 2;
  }
  if (options.help) {
    console.log(
      "Usage: bun run check:changed [--since <ref>] [--reuse-passed] [--dry-run] [--format]",
    );
    return 0;
  }

  const root = gitRoot(process.cwd());
  if (!root) {
    console.error("[check:changed] Must be run inside a git checkout.");
    return 2;
  }

  let since = options.since;
  if (since === null) since = resolveDefaultSince(root);

  let base;
  let changes;
  try {
    base = changeBase({ root, since });
    changes = collectChanges({ root, base });
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`[check:changed] ${error.message}`);
    return 2;
  }

  if (changes.length === 0) {
    console.log("[check:changed] No changed files detected; nothing to run.");
    return 0;
  }

  const plan = planChangedChecks(changes, root, { format: options.format });
  printPlanSummary(plan, { dryRun: options.dryRun });
  if (options.dryRun) {
    printCiSummary(plan);
    return 0;
  }

  if (!hasAnyChecks(plan)) {
    console.log("[check:changed] No local checks apply to these changed files.");
    printCiSummary(plan);
    return 0;
  }

  const bunBin = resolveBunBinary(root);
  let receiptPath = null;
  let fingerprint = null;
  if (!options.format) {
    try {
      const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
      }).trim();
      receiptPath = join(gitDir, "poracode-check-changed-v1");
      fingerprint = computeFingerprint(root, since, base, changes, plan, bunBin);
      if (
        options.reuse &&
        fingerprint &&
        fs.existsSync(receiptPath) &&
        fs.readFileSync(receiptPath, "utf8") === fingerprint
      ) {
        console.log("[check:changed] Reusing passing verification for identical inputs.");
        printCiSummary(plan);
        return 0;
      }
      fs.rmSync(receiptPath, { force: true });
    } catch {
      fingerprint = null;
    }
  }

  const code = await executePlan(root, plan, bunBin);
  if (code === 0) {
    if (receiptPath && fingerprint) {
      try {
        const currentBase = changeBase({ root, since });
        const currentChanges = collectChanges({ root, base: currentBase });
        if (
          computeFingerprint(root, since, currentBase, currentChanges, plan, bunBin) === fingerprint
        ) {
          fs.writeFileSync(receiptPath, fingerprint, { flag: "wx" });
        }
      } catch {
        // Non-fatal: cache write skipped.
      }
    }
    printCiSummary(plan);
  }
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
