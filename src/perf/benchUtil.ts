/**
 * Shared timing and memory helpers for the tracked `*.perf.test.ts` lane.
 *
 * These tests assert absolute budgets, so they run only through
 * `vitest.perf.config.ts` (the unit suite excludes `*.perf.test.ts`).
 * Every measurement reports median/min/max over `PORACODE_PERF_REPS` runs
 * (default 3). Set `PORACODE_PERF_SCALE=full` to use the heavier inputs that
 * produced the baselines in the plan's Phase 0 measurements.
 */
import { cpus, totalmem } from "node:os";

export type PerfScale = "smoke" | "full";

export function perfScale(): PerfScale {
  return process.env.PORACODE_PERF_SCALE === "full" ? "full" : "smoke";
}

/** Pick an input size by scale; `smoke` keeps every test inside the 15s timeout. */
export function sized<T>(smoke: T, full: T): T {
  return perfScale() === "full" ? full : smoke;
}

/** Repetitions per measurement: `PORACODE_PERF_REPS`, default 3. */
export function perfReps(fallback = 3): number {
  const parsed = Number(process.env.PORACODE_PERF_REPS);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

export interface PerfStats {
  runs: number;
  median: number;
  min: number;
  max: number;
  mean: number;
  p95: number;
}

export function stats(values: readonly number[]): PerfStats {
  if (values.length === 0) {
    return { runs: 0, median: NaN, min: NaN, max: NaN, mean: NaN, p95: NaN };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return {
    runs: sorted.length,
    median,
    min: sorted[0]!,
    max: sorted.at(-1)!,
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    p95: pick(0.95),
  };
}

export function gc(): void {
  const collect = (globalThis as { gc?: () => void }).gc;
  if (collect) {
    collect();
    collect();
  }
}

export interface MeasureOptions {
  /** Untimed iterations before the sampled runs (JIT and cache warm-up). */
  warmup?: number;
  /** Force a GC before every run when `--expose-gc` is available. */
  collectBeforeEachRun?: boolean;
}

/** Synchronous timing in milliseconds. */
export function measure(
  fn: () => void,
  reps: number = perfReps(),
  options: MeasureOptions = {},
): PerfStats {
  for (let index = 0; index < (options.warmup ?? 0); index += 1) fn();
  const values: number[] = [];
  for (let index = 0; index < reps; index += 1) {
    if (options.collectBeforeEachRun) gc();
    const start = performance.now();
    fn();
    values.push(performance.now() - start);
  }
  return stats(values);
}

/** Asynchronous timing in milliseconds. */
export async function measureAsync(
  fn: () => Promise<void>,
  reps: number = perfReps(),
  options: MeasureOptions = {},
): Promise<PerfStats> {
  for (let index = 0; index < (options.warmup ?? 0); index += 1) await fn();
  const values: number[] = [];
  for (let index = 0; index < reps; index += 1) {
    if (options.collectBeforeEachRun) gc();
    const start = performance.now();
    await fn();
    values.push(performance.now() - start);
  }
  return stats(values);
}

/** Compact one-line metric report so a perf run leaves its numbers in the log. */
export function report(label: string, payload: Record<string, unknown>): void {
  process.stderr.write(`[perf] ${label} ${JSON.stringify(payload)}\n`);
}

export function environment(): Record<string, unknown> {
  const cpuList = cpus();
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuModel: cpuList[0]?.model ?? null,
    cpuCount: cpuList.length,
    totalMemBytes: totalmem(),
    scale: perfScale(),
    reps: perfReps(),
  };
}
