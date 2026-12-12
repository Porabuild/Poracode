import { spawn } from "node:child_process";
import type { Dirent } from "node:fs";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  aggregateClaudeCost,
  priceTokens,
  type CostEstimate,
  type UsageCost,
  type UsageTokens,
} from "@poracode/agents-usage";
import { poracodeBaseDirFromEnv, resolvePoracodePaths } from "@/shared/poracodePaths";
import { claudeConfigDirs } from "./claudeCredentials";

/**
 * Supervisor-side estimated-cost scanner. Reads Claude Code session JSONL from
 * ~/.claude/projects, filtered to the last 30 days.
 *
 * The native `poracode-usage-scanner` streams each JSONL file line by line and
 * keeps a per-file offset cache, so a later refresh skips unchanged files after
 * one stat and reads only appended bytes. The provider's field mapping is sent
 * in the request; the binary itself is provider-neutral. When the helper is not
 * staged, the TypeScript aggregator remains as a bounded fallback.
 *
 * Native host only — WSL-side logs are out of scope (matches the WSL "simple
 * fallback" decision).
 */

export const USAGE_SCANNER_PROTOCOL_VERSION = 1;
export const USAGE_SCANNER_BINARY_NAME = "poracode-usage-scanner";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const SCANNER_TIMEOUT_MS = 60_000;
const SCANNER_STDOUT_LIMIT_BYTES = 8 * 1024 * 1024;

interface FileRef {
  path: string;
  mtimeMs: number;
  size: number;
}

interface ClaudeCostEnv {
  CLAUDE_CONFIG_DIR?: string | undefined;
}

function claudeProjectsDirs(env: ClaudeCostEnv = process.env): string[] {
  return claudeConfigDirs(env).map((dir) => join(dir, "projects"));
}

async function safeReaddir(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function collectRecentClaudeLogs(sinceMs: number, env?: ClaudeCostEnv): Promise<FileRef[]> {
  const files = new Map<string, FileRef>();
  const visit = async (dir: string): Promise<void> => {
    for (const entry of await safeReaddir(dir)) {
      if (entry.isDirectory()) {
        await visit(join(dir, entry.name));
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const path = join(dir, entry.name);
        try {
          const st = await stat(path);
          if (st.mtimeMs < sinceMs) continue;
          files.set(path, { path, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // unreadable file — skip
        }
      }
    }
  };
  for (const dir of claudeProjectsDirs(env)) {
    await visit(dir);
  }
  return [...files.values()];
}

export interface ClaudeCostScan {
  estimate: CostEstimate | undefined;
  /** True if the TypeScript fallback hit its byte cap and skipped recent logs. */
  truncated: boolean;
  /** Diagnostics from the native scanner, when it ran. */
  scanner?: UsageScannerDiagnostics;
}

export interface UsageScannerDiagnostics {
  filesScanned: number;
  filesCached: number;
  filesIgnored: number;
  bytesRead: number;
}

interface UsageScannerModelTokens {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

interface UsageScannerResponse {
  perModel?: Record<string, UsageScannerModelTokens>;
  filesScanned?: number;
  filesCached?: number;
  filesIgnored?: number;
  bytesRead?: number;
}

interface UsageScannerFieldSpec {
  timestampField: string;
  dedupKeyFields: string[];
  modelField: string;
  usageField: string;
  recordType: { field: string; value: string };
  tokenFields: {
    input: string;
    output: string;
    cacheRead: string;
    cacheWrite: string;
  };
}

interface UsageScannerRequest {
  roots: string[];
  sinceMs: number;
  nowMs: number;
  cachePath?: string;
  fieldSpec: UsageScannerFieldSpec;
}

/**
 * Claude Code's declarative field mapping. The Rust scanner never sees the
 * word "Claude"; it resolves these dotted paths generically.
 */
const CLAUDE_USAGE_FIELD_SPEC: UsageScannerFieldSpec = {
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

export function usageScannerTargetId(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  if (platform === "darwin") return "darwin-universal";
  if (platform === "win32") {
    return arch === "x64" || arch === "arm64" ? `win32-${arch}` : undefined;
  }
  if (platform === "linux") {
    return arch === "x64" || arch === "arm64" ? `linux-${arch}` : undefined;
  }
  return undefined;
}

/**
 * Resolve the staged native scanner for this host. Returns undefined when no
 * binary is staged, which keeps the TypeScript fallback in charge.
 */
export function usageScannerBinaryPath(helpersDir?: string): string | undefined {
  const override = process.env.PORACODE_USAGE_SCANNER_BIN?.trim();
  if (override) {
    return existsSync(override) ? override : undefined;
  }
  if (process.env.PORACODE_DISABLE_USAGE_SCANNER === "1") {
    return undefined;
  }
  const id = usageScannerTargetId();
  if (!id) return undefined;
  const executable =
    process.platform === "win32" ? `${USAGE_SCANNER_BINARY_NAME}.exe` : USAGE_SCANNER_BINARY_NAME;

  const candidateRoots: string[] = [];
  const envDir = helpersDir ?? process.env.PORACODE_WSL_HELPERS_DIR;
  if (envDir) candidateRoots.push(envDir);
  try {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    candidateRoots.push(resolve(moduleDir, "../../../resources/wsl-helpers"));
    candidateRoots.push(resolve(moduleDir, "../../resources/wsl-helpers"));
  } catch {
    // Ignore CJS or synthetic URL contexts without fileURLToPath.
  }
  for (const root of candidateRoots) {
    const candidate = join(root, "usage-scanner", id, executable);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Persistent per-file offset cache path for the native scanner. */
export function claudeUsageCachePath(): string {
  return join(resolvePoracodePaths(poracodeBaseDirFromEnv()).cacheDir, "usage-scanner-cache.json");
}

function scannerCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function estimateFromScanner(response: UsageScannerResponse): CostEstimate | undefined {
  const perModel = response.perModel;
  if (!perModel || typeof perModel !== "object") return undefined;
  const entries = Object.entries(perModel);
  if (entries.length === 0) return undefined;

  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let amount = 0;
  let topModel: string | undefined;
  let topCost = -1;
  for (const [model, raw] of entries) {
    const tokens = {
      input: scannerCount(raw?.input),
      output: scannerCount(raw?.output),
      cacheRead: scannerCount(raw?.cacheRead),
      cacheWrite: scannerCount(raw?.cacheWrite),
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
  return {
    cost: {
      currency: "USD",
      amount: Math.round(amount * 100) / 100,
      period: "30d",
      estimated: true,
    } satisfies UsageCost,
    tokens: {
      total,
      input: totals.input,
      output: totals.output,
      cacheRead: totals.cacheRead,
      cacheWrite: totals.cacheWrite,
      period: "30d",
    } satisfies UsageTokens,
    ...(topModel ? { topModel } : {}),
  };
}

function scannerDiagnostics(response: UsageScannerResponse): UsageScannerDiagnostics {
  return {
    filesScanned: scannerCount(response.filesScanned),
    filesCached: scannerCount(response.filesCached),
    filesIgnored: scannerCount(response.filesIgnored),
    bytesRead: scannerCount(response.bytesRead),
  };
}

function runUsageScanner(
  binary: string,
  request: UsageScannerRequest,
): Promise<UsageScannerResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(binary, ["--scan"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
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
    child.stdin?.on("error", () => {
      // The scanner can exit before reading stdin (for example a bad binary).
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error(`usage scanner exited with code ${code}: ${stderr.trim()}`));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(stdout).toString("utf8")) as UsageScannerResponse;
        finish(undefined, parsed);
      } catch (error) {
        finish(
          new Error(
            `usage scanner returned invalid JSON: ${error instanceof Error ? error.message : error}`,
          ),
        );
      }
    });
    child.stdin?.end(JSON.stringify(request));
  });
}

async function scanWithUsageScanner(
  roots: readonly string[],
  sinceMs: number,
  nowMs: number,
): Promise<{ estimate: CostEstimate | undefined; scanner: UsageScannerDiagnostics } | undefined> {
  const binary = usageScannerBinaryPath();
  if (!binary) return undefined;
  const request: UsageScannerRequest = {
    roots: [...roots],
    sinceMs,
    nowMs,
    cachePath: claudeUsageCachePath(),
    fieldSpec: CLAUDE_USAGE_FIELD_SPEC,
  };
  try {
    const response = await runUsageScanner(binary, request);
    return { estimate: estimateFromScanner(response), scanner: scannerDiagnostics(response) };
  } catch (error) {
    // stderr (console.warn), never stdout — the supervisor reserves stdout for IPC.
    console.warn(
      `[usage] native usage scanner failed; using the TypeScript fallback: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

let moduleMemo: { signature: string; result: ClaudeCostScan } | undefined;

function signatureOf(files: readonly FileRef[]): string {
  return files
    .map((f) => `${f.path}:${f.mtimeMs}:${f.size}`)
    .sort()
    .join("|");
}

/** Drop the in-memory memo (tests that need to exercise an unchanged rescan). */
export function clearClaudeCostScanMemo(): void {
  moduleMemo = undefined;
}

async function scanWithTypeScriptFallback(
  files: FileRef[],
  sinceMs: number,
  nowMs: number,
): Promise<ClaudeCostScan> {
  // Newest first so a byte cap keeps the most relevant data.
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const contents: string[] = [];
  let bytes = 0;
  let truncated = false;
  for (const file of files) {
    if (bytes + file.size > MAX_TOTAL_BYTES) {
      truncated = true;
      continue;
    }
    try {
      contents.push(await readFile(file.path, "utf8"));
      bytes += file.size;
    } catch {
      // unreadable file — skip
    }
  }
  if (truncated) {
    console.warn(
      `[usage] Claude cost scan capped at ${MAX_TOTAL_BYTES / (1024 * 1024)}MB; some 30d logs skipped.`,
    );
  }
  return { estimate: aggregateClaudeCost(contents, { sinceMs, nowMs }), truncated };
}

/**
 * Estimate Claude 30-day cost + tokens from local logs. Prefers the native
 * streaming scanner with its persistent offset cache; falls back to the
 * bounded TypeScript aggregator when no binary is staged.
 */
export async function scanClaudeCost(nowMs: number, env?: ClaudeCostEnv): Promise<ClaudeCostScan> {
  const sinceMs = nowMs - THIRTY_DAYS_MS;
  const roots = claudeProjectsDirs(env);
  const files = await collectRecentClaudeLogs(sinceMs, env);
  const binary = usageScannerBinaryPath();
  const signature = `${binary ? "native" : "typescript"}|${signatureOf(files)}`;
  if (moduleMemo && moduleMemo.signature === signature) return moduleMemo.result;

  const native = await scanWithUsageScanner(roots, sinceMs, nowMs);
  const result: ClaudeCostScan = native
    ? {
        estimate: native.estimate,
        truncated: false,
        scanner: native.scanner,
      }
    : await scanWithTypeScriptFallback(files, sinceMs, nowMs);
  moduleMemo = { signature, result };
  return result;
}
