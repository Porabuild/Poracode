// Regenerates src/build/testDurations.json from the per-file times a CI run's
// "Test shard (i/N)" jobs printed. The duration sequencer reads it to balance
// shards; refresh it when shard times drift apart.
//
// Usage: node scripts/update-test-durations.mjs <CI run id>
// Needs the gh CLI, authenticated, run inside this checkout (it resolves the repository).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const USAGE = "usage: node scripts/update-test-durations.mjs <CI run id>";
const OUTPUT = resolve(import.meta.dirname, "../src/build/testDurations.json");
// Vitest's default reporter: ` ✓  node  src/a.test.ts (3 tests | 1 skipped) 412ms`.
// Fully skipped files print the same shape without a duration:
// ` ↓  node  src/x.test.ts (1 test | 1 skipped)`. Group 1 is the optional
// project label, group 2 the repo-relative path, groups 3-4 the duration.
const FILE_LINE =
  /^\s*[✓×↓]\s+(?:(\S+)\s+)?(\S+\.test\.tsx?)\s+\(\d+ tests?[^)]*\)\s*(?:(?:\d+ms\s+)?(\d+(?:\.\d+)?)(ms|s))?\s*$/u;
// The run's closing summary, e.g. ` Test Files  2952 passed | 10 skipped (2962)`.
// The last match wins: nested Vitest output inside test stdout can print its
// own summaries earlier in the log.
const TEST_FILES_SUMMARY = /^\s*Test Files\s.*\((\d+)\)\s*$/u;
const SHARD_JOB_NAME = /^Test shard \((\d+)\/(\d+)\)$/u;
// The project labels vitest.config.ts can print; only these count toward
// coverage so a project-scoped run can never pass as a full run.
const KNOWN_PROJECTS = new Set([
  "node",
  "renderer",
  "renderer-fast",
  "renderer-monaco",
  "packages",
]);
// renderer-fast and renderer-monaco only split audited subsets out of
// renderer and stay optional so runs from before renderer-fast still import;
// node, renderer and packages must each produce at least one timed result.
const REQUIRED_PROJECTS = ["node", "renderer", "packages"];

// ANSI colors, raw or as the literal "^[[" that GitHub job logs sometimes print.
const COLOR_CODES = new RegExp(`(?:${String.fromCharCode(27)}|\\^\\[)\\[[0-9;]*m`, "gu");

function stripJobLogPrefix(raw) {
  // Job logs prefix each line with the job name, step and a timestamp.
  return raw.replace(/^[^\t]*\t[^\t]*\t\S+Z /u, "").replace(COLOR_CODES, "");
}

// Per-file results of one shard job log: every `project:path` spec (timed or
// fully skipped), the timed path -> ms map, the recognized projects that
// produced timed results, and the last `Test Files` summary total.
export function parseShardLogDetails(log) {
  const durations = new Map();
  const projects = new Set();
  const specs = new Set();
  let summaryTotal = null;
  for (const raw of log.split(/\r?\n/)) {
    const line = stripJobLogPrefix(raw);
    const fileMatch = FILE_LINE.exec(line);
    if (fileMatch) {
      const label = fileMatch[1];
      specs.add(`${label ?? ""}:${fileMatch[2]}`);
      if (fileMatch[3] !== undefined) {
        const ms = Number(fileMatch[3]) * (fileMatch[4] === "s" ? 1000 : 1);
        durations.set(fileMatch[2], Math.max(durations.get(fileMatch[2]) ?? 0, ms));
        if (label !== undefined && KNOWN_PROJECTS.has(label)) projects.add(label);
      }
      continue;
    }
    const summaryMatch = TEST_FILES_SUMMARY.exec(line);
    if (summaryMatch) summaryTotal = Number(summaryMatch[1]);
  }
  return { durations, projects, specs, summaryTotal };
}

// Per-file times of one shard job log, max-merged per path. Untimed
// (fully skipped) file results contribute specs but no duration.
export function parseShardLog(log) {
  return parseShardLogDetails(log).durations;
}

// Exact "Test shard (i/N)" job names parse to { index, total }; null otherwise.
export function parseShardJobName(name) {
  const match = SHARD_JOB_NAME.exec(typeof name === "string" ? name : "");
  if (!match) return null;
  return { index: Number(match[1]), total: Number(match[2]) };
}

// Validates a run's shard jobs before any log is downloaded: the matching
// jobs must cover indices 1..N exactly once under one positive total N, and
// every one must have concluded successfully. Returns them sorted by index.
export function selectShardJobs(jobs, runId) {
  const shards = [];
  for (const job of Array.isArray(jobs) ? jobs : []) {
    const parsed = parseShardJobName(job?.name);
    if (parsed !== null) shards.push({ job, ...parsed });
  }
  if (shards.length === 0) throw new Error(`Run ${runId} has no test shard jobs.`);
  const totals = new Set(shards.map((shard) => shard.total));
  if (totals.size !== 1) {
    throw new Error(
      `Run ${runId} has inconsistent shard totals: ${shards.map((shard) => shard.job.name).join(", ")}.`,
    );
  }
  const total = shards[0].total;
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new Error(`Run ${runId} has an invalid shard total in ${shards[0].job.name}.`);
  }
  const seen = new Set();
  for (const shard of shards) {
    if (shard.index < 1 || shard.index > total) {
      throw new Error(
        `Run ${runId} shard index ${shard.index} is outside 1..${total}: ${shard.job.name}.`,
      );
    }
    if (seen.has(shard.index)) {
      throw new Error(`Run ${runId} has duplicate shard index ${shard.index}: ${shard.job.name}.`);
    }
    seen.add(shard.index);
  }
  const missing = [];
  for (let index = 1; index <= total; index += 1) {
    if (!seen.has(index)) missing.push(index);
  }
  if (missing.length > 0) {
    throw new Error(
      `Run ${runId} is missing test shard(s) ${missing.join(", ")} of ${total}; ` +
        `use a run with the complete shard set.`,
    );
  }
  for (const shard of shards) {
    if (shard.job.conclusion !== "success") {
      throw new Error(
        `${shard.job.name} is ${shard.job.conclusion ?? "still running"}; use a completed, successful run.`,
      );
    }
  }
  return shards.sort((a, b) => a.index - b.index).map((shard) => shard.job);
}

// Aggregates all shard job logs into the durations table via fetchLog(job),
// merged over previousDurations. Every validation happens before this returns
// (hence before the caller can write): the job set must be complete and
// successful, each log must carry a `Test Files` summary whose total equals
// its unique `project:path` spec count, no spec may repeat across shards,
// every log must contain timed results, and the union must cover the required
// projects. Fresh rounded timings overwrite same-path entries; entries absent
// from these logs (native-contract lane files, all-skipped files) are
// preserved rather than pruned.
export function collectShardDurations(jobs, fetchLog, runId, previousDurations = {}) {
  const shards = selectShardJobs(jobs, runId);
  const all = new Map();
  const specs = new Set();
  const projects = new Set();
  for (const job of shards) {
    const {
      durations,
      projects: logProjects,
      specs: logSpecs,
      summaryTotal,
    } = parseShardLogDetails(fetchLog(job));
    if (summaryTotal === null) {
      throw new Error(`No 'Test Files' summary found in the ${job.name} log.`);
    }
    if (logSpecs.size !== summaryTotal) {
      throw new Error(
        `The ${job.name} log lists ${logSpecs.size} file results but its summary reports ` +
          `${summaryTotal}; the log is truncated or the reporter format changed.`,
      );
    }
    // An empty timed parse means the log or Vitest's reporter format changed;
    // never overwrite the data with a partial set.
    if (durations.size === 0) {
      throw new Error(`No per-file times found in the ${job.name} log.`);
    }
    for (const spec of logSpecs) {
      if (specs.has(spec)) {
        throw new Error(`File result ${spec} appears in more than one shard log.`);
      }
      specs.add(spec);
    }
    for (const project of logProjects) projects.add(project);
    for (const [file, ms] of durations) all.set(file, ms);
  }
  const missing = REQUIRED_PROJECTS.filter((project) => !projects.has(project));
  if (missing.length > 0) {
    throw new Error(
      `Run ${runId} shard logs have no timed results for project(s): ${missing.join(", ")}. ` +
        `The run was likely scoped by PORACODE_TEST_PROJECTS or a shard is missing; ` +
        `use a completed, unscoped run.`,
    );
  }
  // Rounded so a refresh only rewrites files whose time really changed.
  const fresh = Object.fromEntries(
    [...all]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([file, ms]) => [file, Math.max(50, Math.round(ms / 50) * 50)]),
  );
  const durations = Object.fromEntries(
    Object.entries({ ...previousDurations, ...fresh }).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  return { durations, shardCount: shards.length };
}

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const runId = process.argv[2];
  if (!runId || !/^\d+$/u.test(runId)) {
    console.error(USAGE);
    process.exit(2);
  }
  const jobs = JSON.parse(
    gh(["api", `repos/{owner}/{repo}/actions/runs/${runId}/jobs?per_page=100&filter=latest`]),
  ).jobs;
  // Entries absent from the new core-lane logs (the native-contract lane and
  // all-skipped files never appear there) must survive the refresh.
  const previousDurations = JSON.parse(readFileSync(OUTPUT, "utf8"));
  const { durations, shardCount } = collectShardDurations(
    jobs,
    (job) => gh(["run", "view", "--job", String(job.id), "--log"]),
    runId,
    previousDurations,
  );
  writeFileSync(OUTPUT, `${JSON.stringify(durations, null, 2)}\n`);
  console.log(
    `Wrote ${Object.keys(durations).length} file durations from ${shardCount} shards of run ${runId}.`,
  );
}
