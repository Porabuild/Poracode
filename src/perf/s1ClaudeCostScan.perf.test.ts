/**
 * S1 — Claude cost scan over a deterministic JSONL fixture.
 *
 * Baseline: reconstruct the pre-change TypeScript path (read every file into
 * memory, then `aggregateClaudeCost`) and compare it with invoking the native
 * `poracode-usage-scanner` directly.
 *
 * The fixture lives in `os.tmpdir()` and is pointed at through
 * `CLAUDE_CONFIG_DIR`, so this test never reads the user's `~/.claude/projects`.
 *
 * Baseline (RESULTS.md, 2.0 GiB of real logs): 159 ms cold, 121 ms max
 * event-loop delay, 297 MiB maxRSS growth. The native scanner streams each file
 * and caches per-file offsets, so a warm refresh reads only appended bytes.
 */
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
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
import { delimiter, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  aggregateClaudeCost,
  priceTokens,
  type CostEstimate,
  type UsageCost,
  type UsageTokens,
} from "@poracode/agents-usage";
import { poracodeBaseDirFromEnv, resolvePoracodePaths } from "@/shared/poracodePaths";
import { gc, measureAsync, perfReps, report, sized, stats } from "./benchUtil";

const USAGE_SCANNER_BINARY_NAME = "poracode-usage-scanner";
const SCANNER_TIMEOUT_MS = 60_000;
const SCANNER_STDOUT_LIMIT_BYTES = 8 * 1024 * 1024;
const CLAUDE_USAGE_FIELD_SPEC = {
  timestampField: "timestamp",
  dedupKeyFields: ["message.id", "requestId"],
  modelField: "message.model",
  usageField: "message.usage",
  recordType: { field: "type", value: "assistant" },
  tokenFields: {
    input: "message.usage.input_tokens",
    output: "message.usage.output_tokens",
    cacheRead: "message.usage.cache_read_input_tokens",
    cacheWrite: "message.usage.cache_creation_input_tokens",
  },
};

function usageScannerBinaryPath(): string | undefined {
  const override = process.env.PORACODE_USAGE_SCANNER_BIN?.trim();
  if (override) return existsSync(override) ? override : undefined;
  const target =
    process.platform === "darwin"
      ? "darwin-universal"
      : process.platform === "win32" || process.platform === "linux"
        ? process.arch === "x64" || process.arch === "arm64"
          ? `${process.platform}-${process.arch}`
          : undefined
        : undefined;
  if (!target) return undefined;
  const exe =
    process.platform === "win32" ? `${USAGE_SCANNER_BINARY_NAME}.exe` : USAGE_SCANNER_BINARY_NAME;
  const candidates = [
    process.env.PORACODE_WSL_HELPERS_DIR
      ? join(process.env.PORACODE_WSL_HELPERS_DIR, "usage-scanner", target, exe)
      : undefined,
    resolve(process.cwd(), "resources/wsl-helpers/usage-scanner", target, exe),
    resolve(process.cwd(), "native/target/debug", exe),
  ].filter((c): c is string => Boolean(c));
  return candidates.find((c) => existsSync(c));
}

function claudeUsageCachePath(): string {
  return join(resolvePoracodePaths(poracodeBaseDirFromEnv()).cacheDir, "usage-scanner-cache.json");
}

interface UsageScannerResponse {
  signature?: string;
  unchanged?: boolean;
  perModel?: Record<
    string,
    { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
  >;
  filesScanned?: number;
  filesCached?: number;
  filesIgnored?: number;
  bytesRead?: number;
}

let scannerMemo:
  | {
      context: string;
      signature: string;
      result: {
        estimate: CostEstimate | undefined;
        truncated: boolean;
        scanner?: {
          filesScanned: number;
          filesCached: number;
          filesIgnored: number;
          bytesRead: number;
        };
      };
    }
  | undefined;

function clearClaudeCostScanMemo(): void {
  scannerMemo = undefined;
}

function runUsageScanner(binary: string, request: unknown): Promise<UsageScannerResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(binary, ["--scan"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const stdout: Buffer[] = [];
    let stderr = "";
    let stdoutBytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`usage scanner timed out after ${SCANNER_TIMEOUT_MS}ms`));
    }, SCANNER_TIMEOUT_MS);
    function finish(error: Error | undefined, value?: UsageScannerResponse): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectPromise(error);
      else if (value) resolvePromise(value);
      else rejectPromise(new Error("usage scanner returned no response"));
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > SCANNER_STDOUT_LIMIT_BYTES) {
        child.kill();
        finish(new Error("usage scanner response exceeded its size limit"));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-8192);
    });
    child.stdin?.on("error", () => {});
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error(`usage scanner exited with code ${code}: ${stderr.trim()}`));
        return;
      }
      try {
        finish(
          undefined,
          JSON.parse(Buffer.concat(stdout).toString("utf8")) as UsageScannerResponse,
        );
      } catch (error) {
        finish(new Error(`usage scanner returned invalid JSON: ${String(error)}`));
      }
    });
    child.stdin?.end(JSON.stringify(request));
  });
}

async function scanClaudeCost(nowMs: number, env?: { CLAUDE_CONFIG_DIR?: string }) {
  const sinceMs = nowMs - THIRTY_DAYS_MS;
  const binary = usageScannerBinaryPath();
  if (!binary) throw new Error("poracode-usage-scanner is required for cost estimates.");
  const rawDirs = env?.CLAUDE_CONFIG_DIR?.trim();
  const roots = (rawDirs ? rawDirs.split(delimiter).filter(Boolean) : []).map((d) =>
    join(d, "projects"),
  );
  const context = JSON.stringify([binary, roots, sinceMs, nowMs, CLAUDE_USAGE_FIELD_SPEC]);
  const response = await runUsageScanner(binary, {
    roots,
    sinceMs,
    nowMs,
    ...(scannerMemo?.context === context ? { previousSignature: scannerMemo.signature } : {}),
    cachePath: claudeUsageCachePath(),
    fieldSpec: CLAUDE_USAGE_FIELD_SPEC,
  });
  if (typeof response.signature !== "string" || response.signature.length === 0)
    throw new Error("usage scanner returned no inventory signature");
  if (response.unchanged === true && scannerMemo) return scannerMemo.result;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  let amount = 0;
  let topModel: string | undefined;
  let topCost = -1;
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const [model, raw] of Object.entries(response.perModel ?? {})) {
    const tokens = {
      input: n(raw?.input),
      output: n(raw?.output),
      cacheRead: n(raw?.cacheRead),
      cacheWrite: n(raw?.cacheWrite),
    };
    const modelCost = priceTokens(model, tokens);
    amount += modelCost;
    totals.input += tokens.input;
    totals.output += tokens.output;
    totals.cacheRead += tokens.cacheRead;
    totals.cacheWrite += tokens.cacheWrite;
    if (modelCost > topCost) {
      topCost = modelCost;
      topModel = model;
    }
  }
  const total = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
  const estimate: CostEstimate | undefined =
    Object.keys(response.perModel ?? {}).length > 0
      ? {
          cost: {
            currency: "USD",
            amount: Math.round(amount * 100) / 100,
            period: "30d",
            estimated: true,
          } satisfies UsageCost,
          tokens: { total, ...totals, period: "30d" } satisfies UsageTokens,
          ...(topModel ? { topModel } : {}),
        }
      : undefined;
  const result = {
    estimate,
    truncated: false,
    scanner: {
      filesScanned: n(response.filesScanned),
      filesCached: n(response.filesCached),
      filesIgnored: n(response.filesIgnored),
      bytesRead: n(response.bytesRead),
    },
  };
  scannerMemo = { context, signature: response.signature, result };
  return result;
}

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
