/**
 * S1 — Claude cost scan over a deterministic JSONL fixture.
 *
 * Baseline: reconstruct the pre-change TypeScript path (read every file into
 * memory, then `aggregateClaudeCost`) and compare it with the production
 * scanner, which now delegates to the native `poracode-usage-scanner`.
 *
 * Real module: `src/supervisor/runtime/usageCostScanner.ts` (`scanClaudeCost`).
 * The fixture lives in `os.tmpdir()` and is pointed at through
 * `CLAUDE_CONFIG_DIR`, so this test never reads the user's `~/.claude/projects`.
 *
 * Baseline (RESULTS.md, 2.0 GiB of real logs): 159 ms cold, 121 ms max
 * event-loop delay, 297 MiB maxRSS growth. The native scanner streams each file
 * and caches per-file offsets, so a warm refresh reads only appended bytes.
 */
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { aggregateClaudeCost } from "@poracode/agents-usage";
import {
  clearClaudeCostScanMemo,
  claudeUsageCachePath,
  scanClaudeCost,
  usageScannerBinaryPath,
} from "@/supervisor/runtime/usageCostScanner";
import { gc, measureAsync, perfReps, report, sized, stats } from "./benchUtil";

const fixtureRoot = mkdtempSync(join(tmpdir(), "poracode-s1-cost-scan-"));
// Keep the scanner's persistent offset cache inside the fixture; never touch
// the user's real ~/.poracode cache.
const previousDataDir = process.env.PORACODE_DATA_DIR;
process.env.PORACODE_DATA_DIR = join(fixtureRoot, "profile");
const projectCount = sized(6, 8);
const filesPerProject = sized(8, 8);
const linesPerFile = sized(1600, 4000);
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function writeFixture(): string[] {
  const timestamp = new Date(Date.now() - 60_000).toISOString();
  const files: string[] = [];
  for (let project = 0; project < projectCount; project += 1) {
    const dir = join(fixtureRoot, "projects", `project-${project}`);
    mkdirSync(dir, { recursive: true });
    for (let file = 0; file < filesPerProject; file += 1) {
      const lines: string[] = [];
      for (let line = 0; line < linesPerFile; line += 1) {
        const id = `msg_${project}_${file}_${line}`;
        lines.push(
          JSON.stringify({
            type: "assistant",
            timestamp,
            requestId: `req_${project}_${file}_${line}`,
            message: {
              id,
              model: "claude-sonnet-4-5",
              usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000 },
            },
          }),
        );
        // Exercise first-wins dedup on both implementations.
        if (line > 0 && line % 97 === 0) {
          lines.push(
            JSON.stringify({
              type: "assistant",
              timestamp,
              requestId: `req_${project}_${file}_${line - 1}`,
              message: {
                id: `msg_${project}_${file}_${line - 1}`,
                model: "claude-sonnet-4-5",
                usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000 },
              },
            }),
          );
        }
      }
      const path = join(dir, `session-${file}.jsonl`);
      writeFileSync(path, `${lines.join("\n")}\n`);
      files.push(path);
    }
  }
  return files;
}

function listJsonl(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) listJsonl(path, files);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
  }
  return files;
}

/** The pre-change TypeScript scanner: read every file, then aggregate in memory. */
function legacyScan(nowMs: number) {
  const contents: string[] = [];
  for (const path of listJsonl(fixtureRoot)) contents.push(readFileSync(path, "utf8"));
  const estimate = aggregateClaudeCost(contents, {
    sinceMs: nowMs - THIRTY_DAYS_MS,
    nowMs,
  });
  expect(estimate).toBeDefined();
  return estimate;
}

function appendUniqueLine(path: string, index: number): number {
  const line = JSON.stringify({
    type: "assistant",
    timestamp: new Date(Date.now() - 30_000).toISOString(),
    requestId: `req_warm_${index}`,
    message: {
      id: `msg_warm_${index}`,
      model: "claude-sonnet-4-5",
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000 },
    },
  });
  appendFileSync(path, `${line}\n`);
  return Buffer.byteLength(`${line}\n`);
}

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.PORACODE_DATA_DIR;
  else process.env.PORACODE_DATA_DIR = previousDataDir;
});

describe("S1 Claude cost scan", () => {
  it("streams faster than the read-everything baseline and caches offsets", async () => {
    const scanner = usageScannerBinaryPath();
    expect(scanner, "run node scripts/prepare-usage-scanner.mjs --host-only --force").toBeDefined();

    const files = writeFixture();
    const env = { CLAUDE_CONFIG_DIR: fixtureRoot };
    const nowMs = Date.now();
    const runs = perfReps();
    const baseline: number[] = [];
    const cold: number[] = [];
    const warm: number[] = [];
    let lastWarmBytes = 0;

    for (let run = 0; run < runs; run += 1) {
      rmSync(claudeUsageCachePath(), { force: true });
      // Bust the module-level memo between sampled runs.
      const stamp = Date.now() / 1000 + run + 1;
      for (const file of files) utimesSync(file, stamp, stamp);
      clearClaudeCostScanMemo();

      let baselineTotal = -1;
      const baselineStats = await measureAsync(async () => {
        baselineTotal = legacyScan(nowMs)?.tokens.total ?? -1;
      }, 1);
      baseline.push(baselineStats.median);

      const coldStats = await measureAsync(async () => {
        const scan = await scanClaudeCost(nowMs, env);
        expect(scan.estimate?.tokens.total).toBe(baselineTotal);
        expect(scan.estimate?.cost.amount).toBeGreaterThanOrEqual(0);
        expect(scan.truncated).toBe(false);
        expect(scan.scanner).toBeDefined();
      }, 1);
      cold.push(coldStats.median);

      const appendedBytes = appendUniqueLine(files[run % files.length]!, run);
      const warmStats = await measureAsync(async () => {
        const scan = await scanClaudeCost(nowMs, env);
        expect(scan.estimate).toBeDefined();
        lastWarmBytes = scan.scanner?.bytesRead ?? -1;
      }, 1);
      warm.push(warmStats.median);
      expect(lastWarmBytes).toBe(appendedBytes);
    }

    const totalBytes = files.reduce((total, file) => total + statSync(file).size, 0);
    const baselineStats = stats(baseline);
    const coldStats = stats(cold);
    const warmStats = stats(warm);
    const coldSpeedup = baselineStats.median / coldStats.median;
    const warmSpeedup = baselineStats.median / warmStats.median;

    // Bounded memory: repeated warm scans must not retain file contents.
    const heapBefore = process.memoryUsage().heapUsed;
    for (let index = 0; index < 5; index += 1) {
      appendUniqueLine(files[index % files.length]!, runs + index);
      await scanClaudeCost(nowMs, env);
    }
    gc();
    const heapGrowthMiB = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);

    report("s1-claude-cost-scan", {
      inputs: { files: files.length, bytes: totalBytes, runs },
      baselineReadEverythingMs: baselineStats,
      nativeColdMs: coldStats,
      nativeWarmIncrementalMs: warmStats,
      coldSpeedup,
      warmSpeedup,
      heapGrowthMiB,
    });

    expect(coldSpeedup).toBeGreaterThan(1.05);
    expect(warmSpeedup).toBeGreaterThan(2.5);
    expect(warmStats.median).toBeLessThan(coldStats.median / 2);
    expect(heapGrowthMiB).toBeLessThan(64);
  });
});
