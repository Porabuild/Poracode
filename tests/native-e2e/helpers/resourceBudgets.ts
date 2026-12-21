import type { ProcessCpuSampler } from "./processCpuSampler.ts";
import type { QualificationMemoryBudgets } from "./qualificationCell.ts";

export interface MemoryBudgetMeasurements {
  readonly rendererRssMb: number | null;
  readonly rendererHeapGrowthMbPerMin: number | null;
  readonly rendererHeapWindowMs: number | null;
  readonly nodeHostsRssMb: number | null;
  /** Simultaneous process-tree samples, separated by workload ancestry. */
  readonly processMemorySampler: {
    readonly samples: number;
    readonly backendSamples: number;
    readonly probeFailures: number;
    readonly rootReplaced: boolean;
    readonly peakOwnRssMb: number | null;
    readonly peakTotalRssMb: number | null;
    readonly peakProviderRssMb: number | null;
    readonly settledBackendGrowthMb: number | null;
  } | null;
}

export interface MemoryBudgetVerdicts {
  readonly configured: QualificationMemoryBudgets | null;
  readonly measured: MemoryBudgetMeasurements;
  readonly maxRendererRssMb: boolean | null;
  readonly maxRendererHeapGrowthMbPerMin: boolean | null;
  readonly maxNodeHostsRssMb: boolean | null;
  readonly maxSettledBackendGrowthMb: boolean | null;
  readonly maxProcessTreeCpuPercent: boolean | null;
  readonly measuredProcessTreeCpuPercent: number | null;
  readonly unmeasuredBudgets: readonly string[];
  readonly passed: boolean | null;
}

export function evaluateMemoryBudgets(
  configured: QualificationMemoryBudgets | undefined,
  measurements: MemoryBudgetMeasurements,
  cpu: ReturnType<ProcessCpuSampler["summary"]> | null,
): MemoryBudgetVerdicts {
  const verdict = (budget: number | undefined, measured: number | null): boolean | null =>
    budget === undefined || measured === null ? null : measured <= budget;
  const renderer = verdict(configured?.maxRendererRssMb, measurements.rendererRssMb);
  const heapGrowth = verdict(
    configured?.maxRendererHeapGrowthMbPerMin,
    measurements.rendererHeapGrowthMbPerMin,
  );
  const sampler = measurements.processMemorySampler;
  const complete =
    sampler &&
    sampler.samples > 0 &&
    sampler.backendSamples === sampler.samples &&
    sampler.probeFailures === 0 &&
    !sampler.rootReplaced;
  const nodeHosts = verdict(
    configured?.maxNodeHostsRssMb,
    complete ? measurements.nodeHostsRssMb : null,
  );
  const growth = verdict(
    configured?.maxSettledBackendGrowthMb,
    complete ? sampler.settledBackendGrowthMb : null,
  );
  const cpuPercent =
    cpu &&
    cpu.observedWindowMs &&
    cpu.observedWindowMs >= 1000 &&
    !cpu.rootReplaced &&
    cpu.rootMissingSamples === 0 &&
    cpu.probeFailures === 0 &&
    cpu.counterRegressions === 0 &&
    cpu.untrackedProcessSamples === 0 &&
    cpu.processes.some((p) => p.matchedIntervals > 0)
      ? (cpu.processes.reduce((sum, p) => sum + p.observedCpuMs, 0) / cpu.observedWindowMs) * 100
      : null;
  const cpuVerdict = verdict(configured?.maxProcessTreeCpuPercent, cpuPercent);
  const unmeasuredBudgets = [
    ...(configured?.maxSettledBackendGrowthMb !== undefined && growth === null
      ? ["maxSettledBackendGrowthMb"]
      : []),
    ...(configured?.maxProcessTreeCpuPercent !== undefined && cpuVerdict === null
      ? ["maxProcessTreeCpuPercent"]
      : []),
    ...(configured?.maxRendererRssMb !== undefined && renderer === null
      ? ["maxRendererRssMb"]
      : []),
    ...(configured?.maxRendererHeapGrowthMbPerMin !== undefined && heapGrowth === null
      ? ["maxRendererHeapGrowthMbPerMin"]
      : []),
    ...(configured?.maxNodeHostsRssMb !== undefined && nodeHosts === null
      ? ["maxNodeHostsRssMb"]
      : []),
  ];
  const measuredVerdicts = [renderer, heapGrowth, nodeHosts, growth, cpuVerdict].filter(
    (value): value is boolean => value !== null,
  );
  return {
    configured: configured ?? null,
    measured: measurements,
    maxRendererRssMb: renderer,
    maxRendererHeapGrowthMbPerMin: heapGrowth,
    maxNodeHostsRssMb: nodeHosts,
    maxSettledBackendGrowthMb: growth,
    maxProcessTreeCpuPercent: cpuVerdict,
    measuredProcessTreeCpuPercent: cpuPercent,
    unmeasuredBudgets,
    passed:
      unmeasuredBudgets.length > 0 || measuredVerdicts.length === 0
        ? null
        : measuredVerdicts.every((value) => value === true),
  };
}
