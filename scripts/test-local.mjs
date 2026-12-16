/**
 * Local unit-test launcher.
 *
 * `bun run test` unions staged, unstaged, and untracked changes, then runs the
 * affected unit tests plus planner-selected Node/TUI suites. `bun run test:all`
 * is still the exact heavy-gated full command. CI, explicit positional filters,
 * native Vitest selections (changed, project, config, ...), and shards run the
 * full runner; ordinary options such as `--reporter` or `--maxWorkers` are forwarded while keeping the affected selection. Nothing is shell-
 * interpolated.
 *
 *   node scripts/test-local.mjs
 *   node scripts/test-local.mjs --since <ref> [--reuse-passed] [ordinary Vitest options]
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createCLI, parseCLI } from "vitest/node";

const VITEST_ENTRY = ["node_modules", "vitest", "vitest.mjs"];
const GATE_ENTRY = ["scripts", "heavy-run-gate.mjs"];
const RUN_ARGS = ["run"];
const RELATED_ARGS = ["related", "--run"];
const LOADER_ARGS = ["--configLoader", "runner"];
const safePath = (path) => (path.startsWith("-") ? `./${path}` : path);

const FULL_SELECTION_OPTIONS = new Set([
  "changed",
  "shard",
  "config",
  "project",
  "root",
  "mode",
  "dir",
  "exclude",
  "browser",
  "typecheck",
  "workspace",
  "testNamePattern",
  "lastFailed",
  "sinceLastRun",
  "tags",
  "tagsFilter",
  "listTags",
  "help",
  "version",
  "watch",
  "ui",
  "open",
  "api",
  "standalone",
  "mergeReports",
  "clearCache",
]);
// Installed Vitest's own option table, used to reject unknown flags instead of
// silently swallowing them as local selectors.
const KNOWN_OPTION_NAMES = new Set(
  createCLI().globalCommand.options.flatMap((option) => option.names),
);

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

function runGit(root, args, allowFailure = false) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw new UsageError(`git ${args[0]} failed: ${result.error.message}`);
  if (result.status !== 0) {
    if (allowFailure) return null;
    const stderr = result.stderr?.toString("utf8").trim();
    throw new UsageError(`git ${args[0]} failed${stderr ? `: ${stderr}` : ""}`);
  }
  return result.stdout;
}

const trimTerminator = (buffer) => buffer.toString("utf8").replace(/[\r\n]+$/, "");
// Strip only the list terminator so leading/trailing spaces in paths survive.
const nulText = (buffer) => {
  const value = buffer.toString("utf8");
  return value.endsWith("\0") ? value.slice(0, -1) : value;
};

export function gitRoot(cwd = process.cwd()) {
  const output = runGit(cwd, ["rev-parse", "--show-toplevel"], true);
  return output ? trimTerminator(output) || null : null;
}

const hasHead = (root) => runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"], true) !== null;

function resolveCommit(root, ref) {
  if (ref.startsWith("-")) throw new UsageError(`invalid --since ref '${ref}'`);
  const output = runGit(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], true);
  if (!output) throw new UsageError(`unknown --since ref '${ref}'`);
  return trimTerminator(output);
}

function mergeBase(root, ref) {
  // Compare the target to the pending merge just as we would after committing it.
  // Git treats all arguments after the first as parents of a hypothetical merge.
  const pending = runGit(root, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], true);
  const parents = pending ? ["HEAD", trimTerminator(pending)] : ["HEAD"];
  const output = runGit(root, ["merge-base", ref, ...parents], true);
  if (!output) throw new UsageError(`no merge base between HEAD and '${ref}'`);
  return trimTerminator(output);
}

// Rename detection is disabled, so every NUL record is `status\0path\0`.
function parseNameStatusZ(buffer) {
  const tokens = buffer.toString("utf8").split("\0");
  if (tokens.at(-1) === "") tokens.pop();
  const changes = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const code = tokens[index][0];
    const path = tokens[index + 1];
    if (!path) throw new UsageError(`unexpected name-status record: ${tokens[index]}`);
    changes.push({
      path,
      status: code === "A" ? "added" : code === "D" ? "deleted" : "modified",
    });
  }
  return changes;
}

function untrackedChanges(root) {
  return nulText(runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"]))
    .split("\0")
    .filter(Boolean)
    .map((path) => ({ path, status: "added" }));
}

function mergeChanges(root, entries) {
  const merged = new Map();
  for (const entry of entries) {
    const current = merged.get(entry.path);
    if (!current) {
      merged.set(entry.path, entry);
      continue;
    }
    const statuses = new Set([current.status, entry.status]);
    const status =
      !fs.existsSync(join(root, entry.path)) && statuses.has("deleted")
        ? "deleted"
        : statuses.has("added")
          ? "added"
          : "modified";
    merged.set(entry.path, { path: entry.path, status });
  }
  return [...merged.values()].sort((left, right) => left.path.localeCompare(right.path));
}

/** The commit `collectChanges` compares against, or null before the first commit. */
export function changeBase({ root = process.cwd(), since = null } = {}) {
  const initial = !hasHead(root);
  if (initial && since) throw new UsageError("cannot use --since before the first commit");
  return initial ? null : since ? mergeBase(root, resolveCommit(root, since)) : "HEAD";
}

/**
 * Working-tree changes relative to HEAD, or to the merge base with `since`.
 * Index and worktree diffs are collected separately so a staged change still
 * counts when the working copy cancels it. Tests exercise worktree bytes.
 */
export function collectChanges({
  root = process.cwd(),
  since = null,
  base = changeBase({ root, since }),
} = {}) {
  const entries = [];
  for (const args of [
    ["diff", "--no-renames", "--cached", "--name-status", "-z", ...(base ? [base] : [])],
    ["diff", "--no-renames", "--name-status", "-z"],
  ]) {
    entries.push(...parseNameStatusZ(runGit(root, args)));
  }
  return mergeChanges(root, [...entries, ...untrackedChanges(root)]);
}

function needsFullRunner(args) {
  if (args.length === 0) return false;
  // parseCLI renders help/version as a side effect; route them untouched.
  if (
    args.some(
      (arg) =>
        ["-h", "--help", "-v", "--version"].includes(arg) ||
        arg.startsWith("--help=") ||
        arg.startsWith("--version="),
    )
  ) {
    return true;
  }
  let parsed;
  try {
    parsed = parseCLI(["vitest", "run", ...args]);
  } catch {
    return true; // Preserve Vitest's own diagnostic for a bad invocation.
  }
  if (parsed.filter.length > 0) return true;
  const options = parsed.options;
  if (Object.keys(options).some((key) => key !== "--" && !KNOWN_OPTION_NAMES.has(key))) {
    return true; // Unknown option: let Vitest interpret or reject it.
  }
  return [...FULL_SELECTION_OPTIONS].some((key) => Boolean(options[key]));
}

const REUSE_COMPATIBLE_VALUE_FLAGS = new Set(["--maxWorkers", "--minWorkers", "--reporter"]);
const REUSE_COMPATIBLE_BOOL_FLAGS = new Set(["--silent", "--color", "--no-color"]);

/**
 * Execution-tuning and output-only Vitest flags do not change which tests run
 * or their pass/fail criteria, so they can safely share `--reuse-passed` receipts.
 */
export function isReuseCompatibleArgs(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (REUSE_COMPATIBLE_BOOL_FLAGS.has(arg)) continue;
    const eq = arg.indexOf("=");
    if (eq > 0) {
      const flag = arg.slice(0, eq);
      if (flag === "--silent") continue;
      if (REUSE_COMPATIBLE_VALUE_FLAGS.has(flag) && eq + 1 < arg.length) continue;
      return false;
    }
    if (REUSE_COMPATIBLE_VALUE_FLAGS.has(arg)) {
      if (index + 1 >= args.length || args[index + 1].startsWith("-")) return false;
      index += 1;
      continue;
    }
    return false;
  }
  return true;
}

/** Splits `--since` from forwarded arguments and classifies the invocation. */
export function parseInvocation(argv, env = process.env) {
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  let since = null;
  const forwarded = [];
  let reuse = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--reuse-passed") {
      reuse = true;
    } else if (arg === "--since" || arg.startsWith("--since=")) {
      if (since !== null) throw new UsageError("--since may be provided only once");
      const value = arg === "--since" ? args[++index] : arg.slice("--since=".length);
      if (!value || value.startsWith("-")) throw new UsageError("--since requires a git ref");
      since = value;
    } else {
      forwarded.push(arg);
    }
  }
  if (env.CI) return { mode: "full", args: forwarded, reason: "CI" };
  if (needsFullRunner(forwarded)) {
    return { mode: "full", args: forwarded, reason: "explicit Vitest selection" };
  }
  return { mode: "local", since, args: forwarded, ...(reuse && { reuse }) };
}

/** Full runs and related graph walks take a gate slot; file filters do not. */
export function buildCommand(root, plan, forwarded = []) {
  const supplied = (name) => forwarded.some((arg) => arg === name || arg.startsWith(`${name}=`));
  const loader = supplied("--configLoader") ? [] : LOADER_ARGS;
  let args;
  if (plan.mode === "full") {
    args = [...RUN_ARGS, ...loader, ...forwarded];
  } else {
    if (plan.mode !== "files" && plan.mode !== "related") {
      throw new UsageError(`unsupported plan mode: ${String(plan.mode)}`);
    }
    if (!Array.isArray(plan.paths) || plan.paths.length === 0) {
      throw new UsageError(`${plan.mode} plan has no paths`);
    }
    const paths = plan.paths.map(safePath);
    if (plan.mode === "files") {
      args = [...RUN_ARGS, ...loader, ...forwarded, ...paths];
    } else {
      // `vitest related` defaults passWithNoTests to true; changed source must
      // not go green when the graph finds nothing. Do not duplicate an
      // explicit caller option, which stays their choice.
      const pass = supplied("--passWithNoTests") ? [] : ["--passWithNoTests=false"];
      args = [...RELATED_ARGS, ...loader, ...forwarded, ...paths, ...pass];
    }
  }
  const vitest = [join(root, ...VITEST_ENTRY), ...args];
  return plan.mode === "files"
    ? { command: process.execPath, args: vitest }
    : {
        command: process.execPath,
        args: [join(root, ...GATE_ENTRY), "--", process.execPath, ...vitest],
      };
}

/** Runs a child with inherited stdio and forwards termination signals. */
export function runCommand(command, args, { cwd = process.cwd(), env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: "inherit", windowsHide: true });
    const handlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) => {
      const handler = () => {
        try {
          child.kill(signal);
        } catch {
          // The child already exited; its close event carries the result.
        }
      };
      process.on(signal, handler);
      return [signal, handler];
    });
    const cleanup = () => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    };
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (code, signal) => {
      cleanup();
      if (code !== null) return resolve(code);
      const number = signal ? osConstants.signals[signal] : undefined;
      resolve(number ? 128 + number : 1);
    });
  });
}

async function runPlan(root, plan, forwarded, reason) {
  const message =
    plan.mode === "full"
      ? `Running the full unit suite (${reason || "full runner"})`
      : plan.mode === "files"
        ? `Running ${plan.paths.length} changed test file(s)`
        : `Running tests related to ${plan.paths.length} changed file(s)`;
  console.log(`[test-local] ${message}.`);
  const { command, args } = buildCommand(root, plan, forwarded);
  return runCommand(command, args, { cwd: root });
}

async function runNodeTests(root, files) {
  console.log(`[test-local] Running ${files.length} Node test file(s).`);
  // A launcher invoked from a node:test process must not leak the parent's
  // runner context, or Node skips the requested files.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return runCommand(process.execPath, ["--test", ...files.map(safePath)], { cwd: root, env });
}

async function ensureTuiInstalled(root) {
  if (
    fs.existsSync(join(root, "tui", "package.json")) &&
    !fs.existsSync(join(root, "tui", "node_modules"))
  ) {
    console.log("[test-local] tui/node_modules is missing; running `bun run tui:install`.");
    return runCommand("bun", ["run", "tui:install"], { cwd: root });
  }
  return 0;
}

async function runTuiTests(root, files) {
  const installCode = await ensureTuiInstalled(root);
  if (installCode !== 0) return installCode;
  if (files.length === 0) {
    console.log("[test-local] Running the full TUI suite.");
    return runCommand("bun", ["run", "tui:test"], { cwd: root });
  }
  console.log(`[test-local] Running ${files.length} TUI test file(s).`);
  const paths = files.map((path) => {
    const normalized = path.replace(/^\.\//, "");
    return safePath(normalized.startsWith("tui/") ? normalized.slice(4) : normalized);
  });
  return runCommand("bun", ["test", ...paths], { cwd: join(root, "tui") });
}

function reportSeparateCommands(plan) {
  let separateCount = 0;
  const tuiFullCommands = new Set(["bun run tui:test", "bun run --cwd tui test"]);
  if (Array.isArray(plan.separateCommands)) {
    for (const command of plan.separateCommands) {
      if (typeof command !== "string" || !command) continue;
      // An empty tuiTests plan already runs the full TUI suite itself.
      if (plan.tuiTests?.length === 0 && tuiFullCommands.has(command.trim())) continue;
      console.log(`[test-local] Not run (separate suite): ${command}`);
      separateCount += 1;
    }
  }
  return separateCount;
}

/**
 * Runs a local planner result. Optional `nodeTests` always run through the
 * current Node test runner; a Vitest files/related/full plan runs as well.
 * `separateCommands` only prints opt-in lanes and never executes them.
 */
export async function runLocalPlan(root, plan, forwarded = [], { hadChanges = false } = {}) {
  const nodeTests = plan.nodeTests ?? [];
  if (!Array.isArray(nodeTests) || nodeTests.some((path) => typeof path !== "string" || !path)) {
    throw new UsageError("planner returned invalid nodeTests");
  }
  const tuiTests = plan.tuiTests;
  if (
    tuiTests !== undefined &&
    (!Array.isArray(tuiTests) || tuiTests.some((path) => typeof path !== "string" || !path))
  ) {
    throw new UsageError("planner returned invalid tuiTests");
  }
  const separateCount = reportSeparateCommands(plan);
  const finish = (code) => {
    if (separateCount > 0) {
      console.log(`[test-local] ${separateCount} separate suite command(s) were not run.`);
    }
    return code;
  };

  const passed = [];
  const failed = [];
  let status = 0;
  if (nodeTests.length > 0) {
    const code = await runNodeTests(root, nodeTests);
    if (code >= 128) return finish(code);
    status ||= code;
    (code === 0 ? passed : failed).push("Node");
  }
  if (tuiTests !== undefined) {
    const code = await runTuiTests(root, tuiTests);
    if (code >= 128) return finish(code);
    status ||= code;
    (code === 0 ? passed : failed).push("TUI");
  }

  if (plan.mode === "none") {
    if (failed.length > 0) {
      console.log(
        `[test-local] No affected Vitest unit tests; ${failed.join(" and ")} tests failed.`,
      );
    } else if (passed.length > 0) {
      console.log(
        `[test-local] No affected Vitest unit tests; ${passed.join(" and ")} tests passed.`,
      );
    } else {
      console.log(
        hadChanges
          ? `[test-local] No affected unit tests (${plan.reason ?? "no matching changes"}).`
          : "[test-local] No local changes; no tests to run.",
      );
    }
    return finish(status);
  }

  const vitestCode = await runPlan(root, plan, forwarded, plan.reason);
  return finish(status || vitestCode);
}

// The immutable base accounts for unchanged files. Hash actual worktree bytes
// for the delta so staging or committing it alone keeps a passing result valid.
function testFingerprint(root, since, base, changes, plan) {
  if (runGit(root, ["ls-files", "-u", "-z"]).length) return null;
  const bun = spawnSync("bun", ["--revision"], { cwd: root, encoding: "utf8", windowsHide: true });
  if (bun.status !== 0 || !bun.stdout.trim()) return null;
  // Shell sessions get distinct IDs and fnm links to the same installation.
  const fnm = process.env.FNM_MULTISHELL_PATH;
  const install = fnm && fs.realpathSync.native(fnm);
  const env = Object.keys(process.env)
    .filter((key) => key !== "CODEX_TOOL_CALL_ID" && key !== "__MISE_SESSION")
    .sort()
    .map((key) => {
      const value = process.env[key];
      return [
        key,
        fnm && /^(path|node|npm_node_execpath|fnm_multishell_path)$/i.test(key)
          ? value.replaceAll(fnm, () => install)
          : value,
      ];
    });
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify([
      root,
      since,
      base,
      changes,
      plan,
      process.platform,
      process.arch,
      fs.realpathSync.native(process.execPath),
      process.version,
      bun.stdout.trim(),
      env,
    ]),
  );
  // Bun can replace the install or relink packages without changing the lockfile.
  for (const dir of ["node_modules", "tui/node_modules"]) {
    for (const name of ["", ".bun", ".bin"]) {
      const stat = fs.statSync(join(root, dir, name), { throwIfNoEntry: false });
      hash.update(JSON.stringify([dir, name, stat?.ino, stat?.birthtimeMs, name && stat?.mtimeMs]));
    }
  }
  const inputs = [
    ...changes.map(({ path }) => path),
    join(...VITEST_ENTRY),
    "node_modules/vitest/package.json",
    ...fs
      .globSync([".env", ".env.*", "packages/codex-protocol/generated/**/*.ts"], { cwd: root })
      .sort(),
  ];
  for (const path of inputs) {
    const file = join(root, path);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) return null;
    hash.update(JSON.stringify([path, stat?.mode, stat?.size]));
    if (stat) hash.update(fs.readFileSync(file));
  }
  return hash.digest("hex");
}

/** CLI entry. Returns the process exit code. */
export async function main(argv = process.argv.slice(2), env = process.env) {
  let invocation;
  try {
    invocation = parseInvocation(argv, env);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`[test-local] ${error.message}`);
    return 2;
  }

  let root = null;
  try {
    root = gitRoot(process.cwd());
  } catch {
    // Full runs can still work from a non-checkout cwd.
  }
  if (invocation.mode === "full") {
    return runPlan(root ?? process.cwd(), { mode: "full" }, invocation.args, invocation.reason);
  }
  if (!root) {
    if (invocation.since) {
      console.error("[test-local] --since requires a git checkout");
      return 2;
    }
    return runPlan(process.cwd(), { mode: "full" }, invocation.args, "not a git checkout");
  }

  let changes;
  let base;
  try {
    base = changeBase({ root, since: invocation.since });
    changes = collectChanges({ root, base });
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`[test-local] ${error.message}`);
    return 2;
  }

  let plan;
  try {
    const { planLocalTests } = await import("./local-test-impact.mjs");
    plan = await Promise.resolve(planLocalTests(changes, root, { base }));
  } catch (error) {
    console.error(`[test-local] planner failed: ${error instanceof Error ? error.message : error}`);
    return 2;
  }
  if (!plan || !["none", "files", "related", "full"].includes(plan.mode)) {
    console.error(`[test-local] planner returned an invalid mode: ${String(plan?.mode)}`);
    return 2;
  }
  if (plan.mode !== "none" && plan.mode !== "full") {
    if (!Array.isArray(plan.paths) || plan.paths.length === 0) {
      console.error(`[test-local] planner returned ${plan.mode} without paths`);
      return 2;
    }
  }
  // Ensure TUI dependencies exist before computing the reuse fingerprint so
  // installing `tui/node_modules` during the first run does not invalidate its receipt.
  if (plan.tuiTests !== undefined) {
    const installCode = await ensureTuiInstalled(root);
    if (installCode !== 0) return installCode;
  }
  // Keep one disposable result in the private Git directory of this worktree.
  // A fresh run invalidates it before starting, including on failure or interruption.
  let receipt;
  let fingerprint;
  if (
    invocation.since &&
    isReuseCompatibleArgs(invocation.args) &&
    plan.mode !== "full" &&
    (plan.mode !== "none" || plan.nodeTests?.length || plan.tuiTests)
  ) {
    try {
      const gitDir = trimTerminator(runGit(root, ["rev-parse", "--absolute-git-dir"]));
      receipt = join(gitDir, "poracode-test-v1");
      fingerprint = testFingerprint(root, invocation.since, base, changes, plan);
      if (
        invocation.reuse &&
        fingerprint &&
        fs.existsSync(receipt) &&
        fs.readFileSync(receipt, "utf8") === fingerprint
      ) {
        console.log("[test-local] Reusing the passing branch tests for identical inputs.");
        reportSeparateCommands(plan);
        return 0;
      }
      fs.rmSync(receipt, { force: true });
    } catch {
      fingerprint = null;
      console.warn("[test-local] Cannot verify previous results. Running tests.");
    }
  }
  try {
    const code = await runLocalPlan(root, plan, invocation.args, {
      hadChanges: changes.length > 0,
    });
    if (code === 0 && fingerprint) {
      try {
        const current = changeBase({ root, since: invocation.since });
        const files = collectChanges({ root, base: current });
        if (testFingerprint(root, invocation.since, current, files, plan) === fingerprint) {
          fs.writeFileSync(receipt, fingerprint, { flag: "wx" });
        }
      } catch {
        console.warn("[test-local] Could not record passing tests for reuse.");
      }
    }
    return code;
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`[test-local] ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
