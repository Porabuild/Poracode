import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildMemoryReportSummary,
  createMemoryReport,
  parseByteSize,
  parseFootprintOutput,
  parseMemoryReportArgs,
  parseProcessTable,
  selectInspectorTarget,
  selectProcessTree,
} from "./dev-memory-report.mjs";

const CWD = "/fixture/repo";
const NOW = new Date("2026-12-11T10:00:00.000Z");

void test("CLI parsing accepts explicit options and defaults the report directory", () => {
  const defaults = parseMemoryReportArgs([], { cwd: CWD, now: NOW, env: {} });
  assert.equal(defaults.pid, process.pid);
  assert.equal(defaults.cdpPort, null);
  assert.deepEqual(defaults.inspectPorts, []);
  assert.equal(defaults.outDir, join(CWD, "tmp", "memory-report-2026-12-11T10-00-00-000Z"));

  const explicit = parseMemoryReportArgs(
    [
      "--pid",
      "4321",
      "--cdp-port",
      "9222",
      "--inspect-ports",
      "9230, 9231,9230",
      "--out",
      "tmp/custom-report",
    ],
    { cwd: CWD, now: NOW, env: {} },
  );
  assert.equal(explicit.pid, 4321);
  assert.equal(explicit.cdpPort, 9222);
  assert.deepEqual(explicit.inspectPorts, [9230, 9231]);
  assert.equal(explicit.outDir, join(CWD, "tmp", "custom-report"));

  const inline = parseMemoryReportArgs(["--pid=99", "--cdp-port=9333"], {
    cwd: CWD,
    now: NOW,
    env: {},
  });
  assert.equal(inline.pid, 99);
  assert.equal(inline.cdpPort, 9333);

  const fromEnv = parseMemoryReportArgs([], {
    cwd: CWD,
    now: NOW,
    env: { PORACODE_MEMORY_REPORT_PID: "777" },
  });
  assert.equal(fromEnv.pid, 777);

  for (const value of ["", "   "]) {
    const emptyEnv = parseMemoryReportArgs([], {
      cwd: CWD,
      now: NOW,
      env: { PORACODE_MEMORY_REPORT_PID: value },
    });
    assert.equal(emptyEnv.pid, process.pid, "an empty PID env value means unset");
  }

  assert.equal(parseMemoryReportArgs(["--help"], { cwd: CWD, now: NOW, env: {} }).help, true);
});

void test("CLI parsing rejects invalid values before collecting anything", () => {
  for (const [argv, message] of [
    [["--pid", "0"], /--pid must be a positive integer/u],
    [["--pid", "abc"], /--pid must be a positive integer/u],
    [["--cdp-port", "70000"], /--cdp-port must be an integer/u],
    [["--inspect-ports", "9229,nope"], /--inspect-ports must be an integer/u],
    [["--out"], /--out requires a value/u],
    [["--unknown"], /Unknown argument/u],
    [["stray"], /Unknown argument/u],
  ]) {
    assert.throws(() => parseMemoryReportArgs(argv, { cwd: CWD, now: NOW, env: {} }), message);
  }
});

void test("process table parsing keeps parent links and names with spaces", () => {
  const table = parseProcessTable(`   1     0  25520 /sbin/launchd
 100     1  6352 /Applications/Poracode Helper.app/Contents/MacOS/Poracode Helper
 101   100 10240 Electron
not a process line
`);
  assert.deepEqual(
    table.map((entry) => ({ pid: entry.pid, ppid: entry.ppid, rssBytes: entry.rssBytes })),
    [
      { pid: 1, ppid: 0, rssBytes: 25_520 * 1024 },
      { pid: 100, ppid: 1, rssBytes: 6352 * 1024 },
      { pid: 101, ppid: 100, rssBytes: 10_240 * 1024 },
    ],
  );
  assert.equal(table[1].name, "/Applications/Poracode Helper.app/Contents/MacOS/Poracode Helper");
});

void test("process tree selection follows children breadth-first and tolerates a missing root", () => {
  const processes = parseProcessTable(` 10  1  100 root
 12  10 200 second-child
 11  10 300 first-child
 13  11 400 grandchild
 14   1 500 sibling
`);
  assert.deepEqual(
    selectProcessTree(processes, 10).map((entry) => entry.pid),
    [10, 11, 12, 13],
  );
  assert.deepEqual(selectProcessTree(processes, 999), []);
});

void test("footprint output and byte sizes parse into exact bytes", () => {
  assert.equal(parseFootprintOutput("    phys_footprint: 1856 KB\n"), 1_900_544);
  assert.equal(parseFootprintOutput("phys_footprint: 1.5 MB"), 1_572_864);
  assert.equal(parseFootprintOutput("no footprint here"), null);
  assert.equal(parseByteSize("512 B"), 512);
  assert.equal(parseByteSize("2 GB"), 2 * 1024 ** 3);
  assert.throws(() => parseByteSize("12 parsecs"), /Unrecognized byte size/u);
});

void test("summary generation totals measured processes and preserves nulls", () => {
  const summary = buildMemoryReportSummary({
    generatedAt: NOW.toISOString(),
    outDir: "/tmp/report",
    rootPid: 10,
    cdpPort: 9222,
    inspectPorts: [9230],
    processes: [
      { pid: 10, ppid: 1, name: "/Apps/Poracode", rssBytes: 1024, physFootprintBytes: 2048 },
      { pid: 11, ppid: 10, name: "/Apps/Poracode Helper (Renderer)", rssBytes: 4096 },
    ],
    snapshots: [
      { kind: "renderer", port: 9222, path: "/tmp/report/renderer.heapsnapshot", bytes: 9 },
    ],
    errors: [],
  });
  assert.equal(summary.schemaVersion, 1);
  assert.equal(summary.rendererMode, undefined);
  assert.equal(summary.processCount, 2);
  assert.deepEqual(summary.totals, {
    rssBytes: 5120,
    physFootprintBytes: 2048,
    physFootprintProcesses: 1,
  });
  assert.equal(summary.processes[0].name, "Poracode");
  assert.equal(summary.processes[1].name, "Poracode Helper (Renderer)");
  assert.equal(summary.processes[1].physFootprintBytes, null);
  assert.deepEqual(summary.snapshots, [
    { kind: "renderer", port: 9222, path: "/tmp/report/renderer.heapsnapshot", bytes: 9 },
  ]);
});

void test("inspector target selection skips the browser endpoint", () => {
  assert.deepEqual(
    selectInspectorTarget([
      { type: "browser", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/abc" },
      { type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1" },
    ]),
    { type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1" },
  );
  assert.equal(selectInspectorTarget([{ type: "page" }]), null);
  assert.equal(selectInspectorTarget([]), null);
});

void test("report creation writes summary.json and snapshots every requested endpoint", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "poracode-memory-report-"));
  const snapshotPorts = [];
  try {
    const summary = await createMemoryReport(
      { pid: 10, cdpPort: 9222, inspectPorts: [9230], outDir },
      {
        platform: "linux",
        now: NOW,
        listProcesses: async () =>
          parseProcessTable(` 10  1  100 root
 11 10  200 child
`),
        collect: async (processes) =>
          processes.map((entry) => ({ ...entry, physFootprintBytes: entry.pid * 1024 })),
        snapshot: async ({ port, outputPath }) => {
          snapshotPorts.push(port);
          await writeFile(outputPath, "{}");
          return { path: outputPath, bytes: 2 };
        },
      },
    );
    assert.deepEqual(snapshotPorts, [9222, 9230]);
    assert.equal(summary.processCount, 2);
    assert.deepEqual(
      summary.snapshots.map((entry) => entry.path),
      [join(outDir, "renderer.heapsnapshot"), join(outDir, "node-9230.heapsnapshot")],
    );
    assert.deepEqual(summary.errors, []);
    assert.deepEqual(JSON.parse(await readFile(join(outDir, "summary.json"), "utf8")), summary);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

void test("report creation records snapshot failures instead of losing the process report", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "poracode-memory-report-"));
  try {
    const summary = await createMemoryReport(
      { pid: 10, cdpPort: 9222, inspectPorts: [], outDir },
      {
        platform: "linux",
        now: NOW,
        listProcesses: async () => parseProcessTable(" 10  1  100 root\n"),
        collect: async (processes) => processes,
        snapshot: async () => {
          throw new Error("inspector unavailable");
        },
      },
    );
    assert.equal(summary.processCount, 1);
    assert.deepEqual(summary.snapshots, []);
    assert.match(summary.errors[0], /renderer heap snapshot: inspector unavailable/u);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
