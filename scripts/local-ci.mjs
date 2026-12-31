// Compile the PR test commands from the workflows. Provision tools separately:
// never execute hosted-runner apt, sudo, cache or upload steps on a developer host.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { matchesGlob } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { collectChanges } from "./test-local.mjs";
import { pullRequestScope } from "./ci-change-scope.mjs";
import { jobKey, runJobs } from "./local-ci-runner.mjs";
import { resolveLockRoot } from "./heavy-run-gate.mjs";

const workflows = ["ci", "native-ci", "browser-layout", "dependency-audit"];
const setup = new Set([
  "Install Linux integration-test tools",
  "Install Linux helper build tools",
  "Read installed Playwright version",
  "Prepare Ubuntu package mirrors",
  "Install Chromium for Playwright",
  "Install compile SDK",
  "Install dependencies",
  "Install JavaScript dependencies",
]);
const infrastructure = new Set(["changes", "ci_gate", "native_gate"]);
const deviceJobs = new Set(["ios_ui", "android_api37_runtime", "android_api34_runtime"]);

export function plan(paths, hosted = [], platform = process.platform) {
  const scope = pullRequestScope(paths);
  const flags = {
    core: scope.core,
    web_build: scope.core,
    browser_layout: scope.browserLayout,
    website: scope.website,
    tui: scope.tui,
    test_perf: scope.testPerf,
    rust_quality: scope.rustQuality,
    blood_helpers: scope.bloodHelpers,
    rust_helper: scope.rustHelper,
    mcp_relay: scope.mcpRelay,
    git_helper: scope.gitHelper,
    host_services: scope.hostServices,
    contract: scope.nativeContract,
    shared: scope.nativeShared,
    android: scope.nativeAndroid,
    ios: scope.nativeIos,
    ios_compile: scope.nativeIos,
    ios_app_tests: false,
    full: true,
    ios_ui: false,
    server_install: scope.nativeServerInstall,
  };
  const matrices = {
    rust_helper: scope.rustHelperRunners,
    mcp_relay: scope.mcpRelayRunners,
    git_helper: scope.gitHelperRunners,
    host_services: scope.hostServicesRunners,
  };
  const jobs = [];
  for (const workflow of workflows) {
    if (workflow === "browser-layout" && !scope.browserLayout) continue;
    const doc = parse(readFileSync(`.github/workflows/${workflow}.yml`, "utf8"));
    const patterns = doc.on.pull_request?.paths;
    if (
      patterns &&
      paths.length &&
      !paths.some((path) => patterns.some((pattern) => matchesGlob(path, pattern)))
    )
      continue;
    for (const [id, job] of Object.entries(doc.jobs)) {
      // The called Chromium workflow is compiled directly below.
      if (infrastructure.has(id) || job.uses === "./.github/workflows/browser-layout.yml") continue;
      if (deviceJobs.has(id)) {
        if (!/outputs\.(?:ios_ui|android_runtime) == 'true'/u.test(job.if))
          throw new Error(`Review PR scope for ${id}`);
        continue;
      }
      // Like the server recipe, this reusable workflow needs native hosted
      // runners for each target, including Linux arm64 and Windows MSVC.
      if (id === "blood_helpers") {
        if (flags.blood_helpers) hosted.push(id);
        continue;
      }
      if (id === "server_cli" || id === "server_install_qualification") {
        if (flags.server_install) hosted.push(id);
        continue;
      }
      // Only a manual run asks for the desktop packages.
      if (id === "desktop_packages") continue;
      const matrix = job.strategy?.matrix;
      const systems = matrix?.os
        ? matrices[id].map(
            (runner) =>
              ({ "ubuntu-latest": "Linux", "macos-latest": "macOS", "windows-latest": "Windows" })[
                runner
              ],
          )
        : [{ "ubuntu-latest": "Linux", "macos-26": "macOS" }[job["runs-on"]]];
      for (const os of systems) {
        if (!os) throw new Error(`Unknown runner for ${id}`);
        function enabled(condition) {
          if (!condition) return true;
          const runner = /^runner\.os (==|!=) '(Linux|Windows|macOS)'$/u.exec(condition);
          if (runner) return (os === runner[2]) === (runner[1] === "==");
          return condition
            .replace(/^\$\{\{ | \}\}$/gu, "")
            .split(" || ")
            .map((term) => {
              const key = /^needs\.changes\.outputs\.(\w+) == 'true'$/u.exec(term)?.[1];
              if (!Object.hasOwn(flags, key))
                throw new Error(`Unsupported CI condition: ${condition}`);
              return flags[key];
            })
            .some(Boolean);
        }
        if (!enabled(job.if)) continue;
        if (platform === "win32" && os === "macOS") {
          hosted.push(`${os}/${id}`);
          continue;
        }
        for (const shard of matrix?.shard ?? [null]) {
          const steps = [];
          for (const step of job.steps) {
            if (!step.run || setup.has(step.name)) continue;
            const cleanup = step.name === "Delete the AppTests simulator";
            if (!cleanup && !enabled(step.if)) continue;
            const expand = (value) => {
              const result = String(value)
                .replaceAll("${{ matrix.shard }}", String(shard))
                .replaceAll("${{ needs.changes.outputs.test_projects }}", scope.testProjects)
                .replaceAll("${{ needs.changes.outputs.full }}", String(flags.full))
                .replaceAll("${{ needs.changes.outputs.ios_ui }}", "false")
                .replaceAll("${{ needs.changes.outputs.android_runtime }}", "false")
                .replaceAll("${{ github.workspace }}", "@WORKSPACE@");
              if (result.includes("${{") || /\bsudo\b/u.test(result))
                throw new Error(`Review step ${step.name}`);
              return result;
            };
            const env = { ...doc.env, ...job.env, ...step.env };
            steps.push({
              name: step.name,
              cmd: expand(step.run),
              cwd: step["working-directory"] ?? job.defaults?.run?.["working-directory"] ?? ".",
              env: Object.fromEntries(
                Object.entries(env).map(([k, v]) => [
                  k,
                  v === "${{ runner.temp }}" ? "@RUNNER_TEMP@" : expand(v),
                ]),
              ),
              cleanup,
            });
          }
          if (!steps.length) throw new Error(`No tests for ${id}`);
          jobs.push({ id: shard ? `${id}-${shard}` : id, os, steps });
        }
      }
    }
  }
  return jobs;
}

export function checkReports(jobs, sha, reports) {
  if (!sha) throw new Error("Cannot verify results against an uncommitted run");
  const passed = new Set();
  for (const report of reports) {
    if (report.sha !== sha) {
      // Commit messages and parent IDs can change without changing any input.
      // Resolve both trees locally instead of trusting a submitted tree ID.
      if (
        !/^[0-9a-f]{40}$/u.test(report.sha) ||
        git("rev-parse", "--verify", `${report.sha}^{tree}`) !==
          git("rev-parse", "--verify", `${sha}^{tree}`)
      )
        throw new Error("Evidence is from a different commit tree or an uncommitted run");
    }
    for (const result of report.results) {
      const job = jobs.find(
        (candidate) => candidate.os === report.os && candidate.id === result.id,
      );
      if (!job || result.key !== jobKey(job))
        throw new Error("Unexpected or changed CI job: " + result.id);
      if (!Array.isArray(result.failures) || result.failures.length)
        throw new Error("Failed CI job: " + result.id);
      passed.add(job);
    }
  }
  const missing = jobs.filter((job) => !passed.has(job)).map((job) => job.os + "/" + job.id);
  if (missing.length) throw new Error("Missing local results: " + missing.join(", "));
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

// Advisory only. Inspect file names on demand, without fetching or locking
// another agent's index. A squash can leave a worktree behind after merge.
export function worktreeOverlaps(paths) {
  const targets = new Set(paths);
  if (!targets.size) return [];
  const current = git("rev-parse", "--show-toplevel");
  const base = git("rev-parse", "origin/master");
  const matches = [];
  for (const record of git("worktree", "list", "--porcelain", "-z").split("\0\0")) {
    const [directory, revision, ...fields] = record.split("\0");
    const root = directory.slice("worktree ".length);
    if (!root || root === current || !revision.startsWith("HEAD ")) continue;
    const branch = fields.find((line) => line.startsWith("branch refs/heads/"));
    const head = revision.slice("HEAD ".length);
    try {
      const files = new Set(collectChanges({ root }).map((change) => change.path));
      const diff = (range) => git("diff", "--name-only", "--no-renames", "-z", range).split("\0");
      const committed = diff(`${base}...${head}`).filter((path) => targets.has(path));
      if (committed.length) {
        const outstanding = new Set(diff(`${base}..${head}`));
        for (const path of committed) if (outstanding.has(path)) files.add(path);
      }
      const overlap = [...targets].filter((path) => files.has(path));
      if (overlap.length)
        matches.push({
          worktree: branch?.slice("branch refs/heads/".length) ?? root,
          paths: overlap,
        });
    } catch {
      console.warn("Could not inspect worktree", JSON.stringify(root));
    }
  }
  return matches;
}

async function main() {
  const [mode = "list", ...filters] = process.argv.slice(2);
  if (mode === "overlaps") {
    process.env.GIT_OPTIONAL_LOCKS = "0";
    process.env.GIT_NO_LAZY_FETCH = "1";
    const targets = filters.length
      ? filters
      : collectChanges({ since: "origin/master" }).map(({ path }) => path);
    console.log(JSON.stringify(worktreeOverlaps(targets), null, 2));
    return;
  }
  const paths = collectChanges({ since: "origin/master" }).map(({ path }) => path);
  const hosted = [];
  const jobs = plan(paths, hosted);
  if (hosted.length) console.warn("Skipped locally, required in hosted CI:", hosted.join(", "));
  const sha = git("status", "--porcelain") ? null : git("rev-parse", "HEAD");
  if (mode === "list") {
    for (const job of jobs) console.log(job.os, job.id, job.steps.length);
  } else if (mode === "run") {
    await runJobs(jobs, filters, sha);
  } else if (mode === "check") {
    if (!sha) throw new Error("Commit the reviewed snapshot locally before checking evidence");
    checkReports(
      jobs,
      sha,
      filters.map((file) => JSON.parse(readFileSync(file, "utf8"))),
    );
    console.log("Verified", jobs.length, "jobs for", sha);
  } else if (mode === "export") {
    if (!sha) throw new Error("Commit the reviewed snapshot locally before export");
    const dir = `tmp/local-ci/${sha}`;
    mkdirSync(dir, { recursive: true });
    const tree = execFileSync("git", ["ls-tree", "-rz", sha], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const entries = tree
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf("\t");
        const [fileMode, type, hash] = line.slice(0, tab).split(" ");
        if (type !== "blob") throw new Error("Unsupported Git entry: " + line);
        return [line.slice(tab + 1), fileMode, hash];
      });
    writeFileSync(
      `${dir}/plan.json`,
      JSON.stringify({ sha, jobs, entries, hostGateRoot: resolveLockRoot() }),
    );
    git("archive", "--format=tar.gz", "-o", `${dir}/source.tar.gz`, sha);
    console.log(dir);
  } else
    throw new Error(
      "Use list, overlaps [path ...], run [job ...], export or check <results.json ...>",
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
