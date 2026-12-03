import assert from "node:assert/strict";
import test from "node:test";
import {
  collectShardDurations,
  parseShardJobName,
  parseShardLog,
  parseShardLogDetails,
  selectShardJobs,
} from "./update-test-durations.mjs";

const prefix = "Test shard (1/8)\tUNKNOWN STEP\t2026-10-31T21:20:00.0000000Z ";

await test("reads per-file times from a shard job log, colored or not", () => {
  const log = [
    // Captured from a CI shard log (Vitest 5 prints milliseconds).
    `${prefix}^[[32m✓^[[39m ^[[30m^[[43m node ^[[49m^[[39m src/server/serverUpgrade.integration.test.ts ^[[2m(^[[22m^[[2m3 tests^[[22m^[[2m)^[[22m^[[33m 1147305^[[2mms^[[22m^[[39m`,
    `${prefix}\u001b[32m ✓ \u001b[39m node  src/a.test.ts (3 tests) 1.25s`,
    `${prefix}^[[32m ✓ ^[[39m renderer  src/b.test.tsx (2 tests | 1 skipped) 340ms`,
    `${prefix} ✓  packages  packages/x/src/c.test.ts (1 test) 12ms`,
    `${prefix}   ✓ a single test inside a file 900ms`,
    `${prefix} Test Files  3 passed (3)`,
  ].join("\n");

  assert.deepEqual(
    [...parseShardLog(log)],
    [
      ["src/server/serverUpgrade.integration.test.ts", 1147305],
      ["src/a.test.ts", 1250],
      ["src/b.test.tsx", 340],
      ["packages/x/src/c.test.ts", 12],
    ],
  );
});

const fileLine = (project, path, duration) =>
  duration === null
    ? ` ↓  ${project}  ${path} (1 test | 1 skipped)`
    : ` ✓  ${project}  ${path} (1 test) ${duration}`;

// Realistic closing summary: total in parens must equal the log's spec count.
const summary = (passed, skipped, total) =>
  ` Test Files  ${passed} passed | ${skipped} skipped (${total})`;
const summaryAllPassed = (total) => ` Test Files  ${total} passed (${total})`;

const shardJob = (index, total, overrides = {}) => ({
  id: 1000 + index,
  name: `Test shard (${index}/${total})`,
  conclusion: "success",
  ...overrides,
});

const jobsFor = (total, overridesFor) =>
  Array.from({ length: total }, (_, i) => shardJob(i + 1, total, overridesFor?.(i + 1)));

// A complete unscoped run: every shard log carries node, renderer and
// packages file lines plus a matching Test Files summary
// (renderer-monaco optional, included on shard 1 only).
const fullRunJobs = jobsFor(3);
const fullRunLogs = new Map([
  [
    1001,
    [
      fileLine("node", "src/n1.test.ts", "400ms"),
      fileLine("renderer", "src/r1.test.tsx", "300ms"),
      fileLine("packages", "packages/p/src/c1.test.ts", "200ms"),
      fileLine("renderer-monaco", "src/m1.test.ts", "100ms"),
      summaryAllPassed(4),
    ].join("\n"),
  ],
  [
    1002,
    [
      fileLine("node", "src/n2.test.ts", "1.25s"),
      fileLine("renderer", "src/r2.test.tsx", "30ms"),
      fileLine("packages", "packages/p/src/c2.test.ts", "260ms"),
      summaryAllPassed(3),
    ].join("\n"),
  ],
  [
    1003,
    [
      fileLine("node", "src/n3.test.ts", "700ms"),
      fileLine("renderer", "src/r3.test.tsx", "900ms"),
      fileLine("packages", "packages/p/src/c3.test.ts", "50ms"),
      summaryAllPassed(3),
    ].join("\n"),
  ],
]);
const fetchFullRun = (job) => fullRunLogs.get(job.id);

await test("parses exact shard job names into index and total", () => {
  assert.deepEqual(parseShardJobName("Test shard (3/6)"), { index: 3, total: 6 });
  assert.equal(parseShardJobName("Test shard (3/6) retry"), null);
  assert.equal(parseShardJobName("test shard (1/6)"), null);
  assert.equal(parseShardJobName("Test shard 1/6"), null);
  assert.equal(parseShardJobName(undefined), null);
});

await test("selectShardJobs accepts a complete successful shard set in any order", () => {
  const jobs = [...jobsFor(3)].reverse();
  jobs.push({ id: 9, name: "Lint", conclusion: "success" });
  jobs.push({ id: 10, name: "Perf suites (uncontended)", conclusion: "skipped" });

  assert.deepEqual(
    selectShardJobs(jobs, "123").map((job) => job.name),
    ["Test shard (1/3)", "Test shard (2/3)", "Test shard (3/3)"],
  );
});

await test("selectShardJobs rejects an empty, inconsistent, incomplete or duplicated set", () => {
  assert.throws(() => selectShardJobs([], "123"), /no test shard jobs/);
  assert.throws(
    () => selectShardJobs([shardJob(1, 6), shardJob(2, 6), shardJob(3, 8)], "123"),
    /inconsistent shard totals/,
  );
  assert.throws(
    () => selectShardJobs([shardJob(1, 3), shardJob(3, 3)], "123"),
    /missing test shard\(s\) 2 of 3/,
  );
  assert.throws(
    () => selectShardJobs([shardJob(1, 2), shardJob(2, 2), shardJob(2, 2)], "123"),
    /duplicate shard index 2/,
  );
  assert.throws(
    () => selectShardJobs([shardJob(1, 2), shardJob(2, 2), shardJob(3, 2)], "123"),
    /outside 1\.\.2/,
  );
  assert.throws(() => selectShardJobs([shardJob(1, 0)], "123"), /invalid shard total/);
});

await test("selectShardJobs rejects a failed or unfinished shard job", () => {
  assert.throws(
    () =>
      selectShardJobs(
        jobsFor(2, (i) => (i === 2 ? { conclusion: "failure" } : {})),
        "123",
      ),
    /Test shard \(2\/2\) is failure/,
  );
  assert.throws(
    () =>
      selectShardJobs(
        jobsFor(2, (i) => (i === 1 ? { conclusion: null } : {})),
        "123",
      ),
    /still running/,
  );
});

await test("collectShardDurations merges a complete 3-project run and rounds like the writer", () => {
  const { durations, shardCount } = collectShardDurations(fullRunJobs, fetchFullRun, "123");

  assert.equal(shardCount, 3);
  assert.deepEqual(durations, {
    "packages/p/src/c1.test.ts": 200,
    "packages/p/src/c2.test.ts": 250,
    "packages/p/src/c3.test.ts": 50,
    "src/m1.test.ts": 100,
    "src/n1.test.ts": 400,
    "src/n2.test.ts": 1250,
    "src/n3.test.ts": 700,
    "src/r1.test.tsx": 300,
    "src/r2.test.tsx": 50,
    "src/r3.test.tsx": 900,
  });
});

await test("collectShardDurations rejects truncated logs via the summary count", () => {
  // Shard 1 drops its renderer-monaco line but keeps the (4) summary: the
  // unique spec count no longer matches, so the run fails before writing even
  // though node/renderer/packages labels are all still present.
  const logs = new Map(fullRunLogs);
  logs.set(
    1001,
    [
      fileLine("node", "src/n1.test.ts", "400ms"),
      fileLine("renderer", "src/r1.test.tsx", "300ms"),
      fileLine("packages", "packages/p/src/c1.test.ts", "200ms"),
      summaryAllPassed(4),
    ].join("\n"),
  );

  assert.throws(
    () => collectShardDurations(fullRunJobs, (job) => logs.get(job.id), "123"),
    /lists 3 file results but its summary reports 4/,
  );
});

await test("collectShardDurations counts fully-skipped files toward the inventory", () => {
  const logs = new Map(fullRunLogs);
  // One extra all-skipped file: 5 specs, summary (5), only 4 timed paths.
  logs.set(
    1001,
    [
      fileLine("node", "src/n1.test.ts", "400ms"),
      fileLine("renderer", "src/r1.test.tsx", "300ms"),
      fileLine("packages", "packages/p/src/c1.test.ts", "200ms"),
      fileLine("renderer-monaco", "src/m1.test.ts", "100ms"),
      fileLine("node", "src/skipOnly.test.ts", null),
      summary(4, 1, 5),
    ].join("\n"),
  );

  const { durations } = collectShardDurations(fullRunJobs, (job) => logs.get(job.id), "123");
  assert.equal(durations["src/skipOnly.test.ts"], undefined);
  assert.equal(Object.keys(durations).length, 10);
});

await test("collectShardDurations rejects a log with no or malformed Test Files summary", () => {
  const noSummary = new Map(fullRunLogs);
  noSummary.set(1002, fullRunLogs.get(1002).split("\n").slice(0, -1).join("\n"));
  assert.throws(
    () => collectShardDurations(fullRunJobs, (job) => noSummary.get(job.id), "123"),
    /No 'Test Files' summary found in the Test shard \(2\/3\) log/,
  );

  const malformed = new Map(fullRunLogs);
  malformed.set(
    1002,
    `${fullRunLogs.get(1002).split("\n").slice(0, -1).join("\n")}\n Test Files  results unavailable`,
  );
  assert.throws(
    () => collectShardDurations(fullRunJobs, (job) => malformed.get(job.id), "123"),
    /No 'Test Files' summary found/,
  );
});

await test("collectShardDurations rejects a spec repeated across shard logs", () => {
  // Each log is internally consistent with its own summary, but shard 2
  // repeats shard 1's node file: the union would double-count the spec.
  const logs = new Map([
    [
      1001,
      [
        fileLine("node", "src/dup.test.ts", "400ms"),
        fileLine("renderer", "src/r1.test.tsx", "300ms"),
        summaryAllPassed(2),
      ].join("\n"),
    ],
    [
      1002,
      [
        fileLine("node", "src/dup.test.ts", "400ms"),
        fileLine("packages", "packages/p/src/c2.test.ts", "200ms"),
        summaryAllPassed(2),
      ].join("\n"),
    ],
    [1003, [fileLine("node", "src/n3.test.ts", "100ms"), summaryAllPassed(1)].join("\n")],
  ]);

  assert.throws(
    () => collectShardDurations(fullRunJobs, (job) => logs.get(job.id), "123"),
    /File result node:src\/dup\.test\.ts appears in more than one shard log/,
  );
});

await test("collectShardDurations preserves previous entries absent from the new logs", () => {
  const previous = {
    "src/legacy-only.test.ts": 777, // not a multiple of 50: must pass through untouched
    "src/n1.test.ts": 9999, // same path as a fresh result: fresh value wins
    "packages/old/pkg.test.ts": 50,
  };

  const { durations } = collectShardDurations(fullRunJobs, fetchFullRun, "123", previous);

  assert.equal(durations["src/legacy-only.test.ts"], 777);
  assert.equal(durations["packages/old/pkg.test.ts"], 50);
  assert.equal(durations["src/n1.test.ts"], 400);
  // Sorted output across merged keys.
  assert.deepEqual(Object.keys(durations), [...Object.keys(durations)].sort());
});

await test("collectShardDurations rejects scoped runs before any write is possible", () => {
  // node scope: only node + packages projects produce results.
  const nodeScopedLogs = new Map([
    [
      1001,
      [
        fileLine("node", "src/n1.test.ts", "400ms"),
        fileLine("packages", "packages/p/c.test.ts", "100ms"),
        summaryAllPassed(2),
      ].join("\n"),
    ],
    [1002, [fileLine("node", "src/n2.test.ts", "300ms"), summaryAllPassed(1)].join("\n")],
    [1003, [fileLine("packages", "packages/p/d.test.ts", "200ms"), summaryAllPassed(1)].join("\n")],
  ]);
  assert.throws(
    () => collectShardDurations(fullRunJobs, (job) => nodeScopedLogs.get(job.id), "123"),
    /no timed results for project\(s\): renderer/,
  );

  // renderer scope: renderer + renderer-monaco only.
  const rendererScopedLogs = new Map([
    [
      1001,
      [
        fileLine("renderer", "src/r1.test.tsx", "300ms"),
        fileLine("renderer-monaco", "src/m.test.ts", "90ms"),
        summaryAllPassed(2),
      ].join("\n"),
    ],
    [1002, [fileLine("renderer", "src/r2.test.tsx", "200ms"), summaryAllPassed(1)].join("\n")],
    [1003, [fileLine("renderer-monaco", "src/m2.test.ts", "80ms"), summaryAllPassed(1)].join("\n")],
  ]);
  assert.throws(
    () => collectShardDurations(fullRunJobs, (job) => rendererScopedLogs.get(job.id), "123"),
    /no timed results for project\(s\): node, packages/,
  );
});

await test("collectShardDurations rejects when a required project only prints skipped files", () => {
  const logs = new Map(fullRunLogs);
  // Every renderer result in the run is a fully-skipped file: counted in the
  // spec inventory but producing no timed result, so coverage still fails.
  logs.set(
    1001,
    [
      fileLine("node", "src/n1.test.ts", "400ms"),
      fileLine("renderer", "src/r1.test.tsx", null),
      fileLine("packages", "packages/p/src/c1.test.ts", "200ms"),
      fileLine("renderer-fast", "src/fast-keep.test.ts", "80ms"),
      fileLine("renderer-monaco", "src/m1.test.ts", "100ms"),
      summary(4, 1, 5),
    ].join("\n"),
  );
  logs.set(
    1002,
    [
      fileLine("node", "src/n2.test.ts", "300ms"),
      fileLine("packages", "packages/p/src/c2.test.ts", "100ms"),
      summaryAllPassed(2),
    ].join("\n"),
  );
  logs.set(
    1003,
    [
      fileLine("node", "src/n3.test.ts", "300ms"),
      fileLine("packages", "packages/p/src/c3.test.ts", "100ms"),
      summaryAllPassed(2),
    ].join("\n"),
  );

  assert.throws(
    () => collectShardDurations(fullRunJobs, (job) => logs.get(job.id), "123"),
    /no timed results for project\(s\): renderer\. The run was likely/,
  );
});

await test("collectShardDurations rejects a shard whose results are all untimed", () => {
  const logs = new Map(fullRunLogs);
  logs.set(
    1002,
    [
      fileLine("node", "src/n2.test.ts", null),
      fileLine("renderer", "src/r2.test.tsx", null),
      fileLine("packages", "packages/p/src/c2.test.ts", null),
      summary(0, 3, 3),
    ].join("\n"),
  );

  assert.throws(
    () => collectShardDurations(fullRunJobs, (job) => logs.get(job.id), "123"),
    /No per-file times found in the Test shard \(2\/3\) log/,
  );
});

await test("collectShardDurations never calls fetchLog when the job set is invalid", () => {
  let fetched = 0;
  const fetchLog = () => {
    fetched += 1;
    return "";
  };

  assert.throws(() => collectShardDurations([shardJob(1, 2)], fetchLog, "123"), /missing/);
  assert.throws(
    () =>
      collectShardDurations(
        jobsFor(2, (i) => (i === 1 ? { conclusion: "failure" } : {})),
        fetchLog,
        "123",
      ),
    /is failure/,
  );
  assert.equal(fetched, 0);
});

await test("project coverage only counts recognized labels on timed file lines", () => {
  const log = [
    fileLine("node", "src/n.test.ts", "100ms"),
    // Unrecognized label: spec and duration count, project coverage does not.
    fileLine("custom-project", "src/x.test.ts", "90ms"),
    // No label at all: same treatment.
    " ✓  src/y.test.ts (1 test) 80ms",
    // Nested test-title lines never match the file-line shape.
    "   ✓ node retries src/inner helper (1 test) 70ms",
    "   ✓ a single test inside a file 60ms",
    // Untimed skipped file: spec counts, no duration, no project credit.
    fileLine("renderer", "src/skipped.test.tsx", null),
    summary(3, 1, 4),
  ].join("\n");

  const { durations, projects, specs, summaryTotal } = parseShardLogDetails(log);

  assert.deepEqual([...durations.keys()].toSorted(), [
    "src/n.test.ts",
    "src/x.test.ts",
    "src/y.test.ts",
  ]);
  assert.deepEqual([...projects], ["node"]);
  assert.equal(specs.size, 4);
  assert.equal(summaryTotal, 4);
});

await test("parseShardLogDetails recognizes the renderer-fast project label", () => {
  const log = [
    fileLine("renderer-fast", "src/renderer/commands/when.test.ts", "42ms"),
    fileLine("renderer-fast", "src/renderer/utils/formatTime.test.ts", null),
    summary(1, 1, 2),
  ].join("\n");

  const { durations, projects, specs, summaryTotal } = parseShardLogDetails(log);

  assert.deepEqual([...durations.keys()], ["src/renderer/commands/when.test.ts"]);
  assert.deepEqual([...projects], ["renderer-fast"]);
  assert.equal(specs.size, 2);
  assert.equal(summaryTotal, 2);
});
