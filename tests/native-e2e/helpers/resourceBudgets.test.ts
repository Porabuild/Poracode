import { describe, expect, it } from "vitest";
import { evaluateMemoryBudgets, type MemoryBudgetMeasurements } from "./resourceBudgets.ts";
import { ProcessCpuAccounting } from "./processCpuAccounting.ts";

const measurements: MemoryBudgetMeasurements = {
  rendererRssMb: 100,
  rendererHeapGrowthMbPerMin: 1,
  rendererHeapWindowMs: 60_000,
  nodeHostsRssMb: null,
  processMemorySampler: null,
};

function cpuSummary() {
  const accounting = new ProcessCpuAccounting(1);
  const row = { pid: 1, ppid: 0, started: "1", cpuMs: 0, counterResolutionMs: 1 };
  accounting.observe([row], 0);
  accounting.observe([{ ...row, cpuMs: 200 }], 1000);
  return {
    ...accounting.summary(),
    samplerVersion: 1 as const,
    source: "fixture",
    timingReference: "fixture",
    supportedPlatform: true,
    samples: 2,
    probeFailures: 0,
    sampling: {
      mode: "asynchronous-fixed-delay" as const,
      completedProbes: 2,
      unexpectedFailures: 0,
      totalProbeDurationMs: 0,
      maxProbeDurationMs: 0,
    },
  };
}

describe("resource budgets", () => {
  it("requires a settled window and rejects excess native RSS growth", () => {
    const budgets = { maxSettledBackendGrowthMb: 128 };
    expect(evaluateMemoryBudgets(budgets, measurements, null).passed).toBeNull();
    const measured = {
      ...measurements,
      processMemorySampler: {
        samples: 100,
        backendSamples: 100,
        probeFailures: 0,
        rootReplaced: false,
        peakOwnRssMb: 12,
        peakTotalRssMb: 500,
        peakProviderRssMb: 44,
        settledBackendGrowthMb: 129,
      },
    };
    expect(evaluateMemoryBudgets(budgets, measured, null).passed).toBe(false);
    measured.processMemorySampler.settledBackendGrowthMb = -1;
    expect(evaluateMemoryBudgets(budgets, measured, null).passed).toBe(true);
    for (const gap of [{ probeFailures: 1 }, { rootReplaced: true }, { backendSamples: 99 }]) {
      const partial = evaluateMemoryBudgets(
        { ...budgets, maxNodeHostsRssMb: 512 },
        {
          ...measured,
          nodeHostsRssMb: 50,
          processMemorySampler: { ...measured.processMemorySampler, ...gap },
        },
        null,
      );
      expect(partial.passed).toBeNull();
      expect(partial.unmeasuredBudgets).toEqual(["maxSettledBackendGrowthMb", "maxNodeHostsRssMb"]);
    }
  });

  it("requires every configured measurement", () => {
    const result = evaluateMemoryBudgets(
      { maxRendererRssMb: 200, maxNodeHostsRssMb: 300 },
      measurements,
      null,
    );
    expect(result.passed).toBeNull();
    expect(result.unmeasuredBudgets).toEqual(["maxNodeHostsRssMb"]);
  });

  it("checks CPU time against the common wall window", () => {
    const cpu = cpuSummary();
    expect(evaluateMemoryBudgets({ maxProcessTreeCpuPercent: 21 }, measurements, cpu).passed).toBe(
      true,
    );
    expect(evaluateMemoryBudgets({ maxProcessTreeCpuPercent: 19 }, measurements, cpu).passed).toBe(
      false,
    );
    expect(
      evaluateMemoryBudgets({ maxProcessTreeCpuPercent: 21 }, measurements, {
        ...cpu,
        probeFailures: 1,
      }).passed,
    ).toBeNull();
  });
});
