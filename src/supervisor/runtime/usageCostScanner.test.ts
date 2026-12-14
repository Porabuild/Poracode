import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Isolate from the real `~/.claude/projects` (this machine has live logs there)
// by pointing homedir at a temp dir; only the fixture below is read.
const osMock = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => osMock.home };
});

const { clearClaudeCostScanMemo, claudeUsageCachePath, scanClaudeCost } =
  await import("./usageCostScanner");

const NOW = Date.now();

function sessionLine(input: number, messageId = "msg-1", requestId = "req-1"): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: new Date(NOW - 60_000).toISOString(),
    requestId,
    message: {
      id: messageId,
      model: "claude-sonnet-4-5",
      usage: { input_tokens: input, output_tokens: 50 },
    },
  });
}

function writeSessionLog(home: string, content = `${sessionLine(100)}\n`): string {
  const dir = join(home, ".claude", "projects", "proj1");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "session.jsonl");
  writeFileSync(path, content);
  return path;
}

interface CacheEntry {
  path: string;
  offset: number;
  size: number;
  perModelTokens: Record<string, { input: number }>;
}

function readCacheEntry(path: string): CacheEntry | undefined {
  const cache = JSON.parse(readFileSync(claudeUsageCachePath(), "utf8")) as {
    files?: CacheEntry[];
  };
  return cache.files?.find((entry) => entry.path === path);
}

let savedConfigDir: string | undefined;
let savedDataDir: string | undefined;
let savedScannerBin: string | undefined;

beforeEach(() => {
  osMock.home = mkdtempSync(join(tmpdir(), "lc-cost-"));
  savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  savedDataDir = process.env.PORACODE_DATA_DIR;
  savedScannerBin = process.env.PORACODE_USAGE_SCANNER_BIN;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.PORACODE_USAGE_SCANNER_BIN;
  // Keep the native offset cache inside the isolated home, never the real app
  // profile. resolvePoracodePaths() honors this absolute override.
  process.env.PORACODE_DATA_DIR = join(osMock.home, "poracode-data");
  clearClaudeCostScanMemo();
});

afterEach(() => {
  rmSync(osMock.home, { recursive: true, force: true });
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  if (savedDataDir === undefined) delete process.env.PORACODE_DATA_DIR;
  else process.env.PORACODE_DATA_DIR = savedDataDir;
  if (savedScannerBin === undefined) delete process.env.PORACODE_USAGE_SCANNER_BIN;
  else process.env.PORACODE_USAGE_SCANNER_BIN = savedScannerBin;
});

describe("scanClaudeCost", () => {
  it("estimates 30-day tokens/cost from recent Claude session logs", async () => {
    writeSessionLog(osMock.home);
    const scan = await scanClaudeCost(NOW);
    expect(scan.estimate).toBeDefined();
    expect(scan.estimate?.tokens.total).toBe(150);
    expect(scan.estimate?.cost.estimated).toBe(true);
    expect(scan.truncated).toBe(false);
  });

  it("memoizes on an unchanged log tree (same result object)", async () => {
    writeSessionLog(osMock.home);
    const first = await scanClaudeCost(NOW);
    const second = await scanClaudeCost(NOW);
    expect(second).toBe(first);
  });

  it("expires old records even when the log itself has not changed", async () => {
    writeSessionLog(osMock.home);
    expect((await scanClaudeCost(NOW)).estimate?.tokens.total).toBe(150);
    const later = NOW + 30 * 24 * 60 * 60 * 1000;
    expect((await scanClaudeCost(later)).estimate).toBeUndefined();
  });

  it("asks native inventory before reusing memoized totals after a log changes", async () => {
    const path = writeSessionLog(osMock.home, `${sessionLine(100)}\n`);
    const first = await scanClaudeCost(NOW);
    appendFileSync(path, `${sessionLine(25, "msg-2", "req-2")}\n`);

    const changed = await scanClaudeCost(NOW);
    expect(changed).not.toBe(first);
    expect(changed.estimate?.tokens.total).toBe(225);
    expect(changed.scanner?.filesScanned).toBe(1);
    expect(changed.scanner?.bytesRead).toBe(
      Buffer.byteLength(`${sessionLine(25, "msg-2", "req-2")}\n`),
    );
  });

  it("returns no estimate when there are no logs", async () => {
    const scan = await scanClaudeCost(NOW);
    expect(scan.estimate).toBeUndefined();
  });

  it("refuses an unavailable scanner instead of opening whole logs in Node", async () => {
    writeSessionLog(osMock.home);
    process.env.PORACODE_USAGE_SCANNER_BIN = join(osMock.home, "missing");
    await expect(scanClaudeCost(NOW)).rejects.toThrow("poracode-usage-scanner is required");
  });
});

describe("native usage scanner", () => {
  it("streams logs and keeps the first record for a repeated dedup key", async () => {
    const duplicate = sessionLine(999);
    writeSessionLog(osMock.home, `${sessionLine(100)}\n${duplicate}\n`);
    const scan = await scanClaudeCost(NOW);
    expect(scan.estimate?.tokens.total).toBe(150);
    expect(scan.scanner?.filesScanned).toBe(1);
    expect(scan.scanner?.bytesRead).toBeGreaterThan(0);
  });

  it("reuses the offset cache and reads only appended bytes", async () => {
    const first = sessionLine(100);
    const path = writeSessionLog(osMock.home, `${first}\n`);
    const cold = await scanClaudeCost(NOW);
    expect(cold.estimate?.tokens.total).toBe(150);
    const firstEntry = readCacheEntry(path);
    expect(firstEntry?.offset).toBe(statSync(path).size);
    expect(firstEntry?.size).toBe(statSync(path).size);

    const appended = sessionLine(25, "msg-2", "req-2");
    appendFileSync(path, `${appended}\n`);
    clearClaudeCostScanMemo();
    const warm = await scanClaudeCost(NOW);
    expect(warm.estimate?.tokens.total).toBe(225);
    expect(warm.scanner?.filesScanned).toBe(1);
    expect(warm.scanner?.bytesRead).toBe(Buffer.byteLength(`${appended}\n`));
    expect(readCacheEntry(path)?.offset).toBe(statSync(path).size);

    clearClaudeCostScanMemo();
    const unchanged = await scanClaudeCost(NOW);
    expect(unchanged.estimate?.tokens.total).toBe(225);
    expect(unchanged.scanner?.filesScanned).toBe(0);
    expect(unchanged.scanner?.filesCached).toBe(1);
    expect(unchanged.scanner?.bytesRead).toBe(0);
  });
});
