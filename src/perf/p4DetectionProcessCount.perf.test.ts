/**
 * P4 — startup detection process count.
 *
 * `AgentStatusService.getAgentStatuses` answers from cache, then runs a full
 * discovery sweep in the background on every start: a login shell plus roughly
 * three probes per installed provider. This benchmark stubs command execution
 * (each `detectInstall` counts as one probe and resolves on a 1 ms timer) and
 * measures probe invocations per boot plus sweep latency.
 *
 * Baseline (real mode): at least 83 child processes in two minutes, discovery
 * 20 s. Regression budget: one probe per adapter per boot, zero on repeat
 * reads, median sweep under 1 s with the stubbed executor. Post-fix target
 * (Phase 1 P4): skip probes when binary mtime and version are unchanged.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { AgentKind, AgentStatus } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import type { AgentAdapter } from "@/supervisor/agents/base";

vi.mock("@/supervisor/agents/base", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/supervisor/agents/base")>();
  return {
    ...actual,
    primeExecutablePathCache: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    invalidateExecutablePathCache: vi.fn<() => void>(),
  };
});

import { AgentStatusService } from "@/supervisor/runtime/agentStatusService";
import { perfReps, report, sized, stats } from "./benchUtil";

const capabilities: AgentStatus["capabilities"] = {
  models: [],
  efforts: [],
  modelEfforts: {},
  modes: [],
  approvalPolicies: [],
  sandboxModes: [],
  supportsResume: true,
  supportsDirectInput: true,
  liveInputMode: "terminal",
  presentationMode: "terminal",
  settingDefs: [],
};

const ADAPTER_KINDS = [
  "claude",
  "codex",
  "gemini",
  "opencode",
  "cursor",
  "copilot",
  "qwen",
  "kimi",
] as const;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface FakeAdapter {
  adapter: AgentAdapter;
  probes: () => number;
}

function makeAdapter(kind: string, probes: { count: number }): AgentAdapter {
  return {
    kind: kind as AgentKind,
    label: kind,
    capabilities,
    detectInstall: async () => {
      probes.count += 1;
      // Stubbed command execution: one tick plus a timer, never a real spawn.
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
      return {
        kind: kind as AgentKind,
        label: kind,
        installed: true,
        authState: "authenticated",
        capabilities,
      } satisfies AgentStatus;
    },
    buildLaunchArgv: vi.fn<AgentAdapter["buildLaunchArgv"]>(),
    buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>(),
    createInitialSessionRef: vi.fn<AgentAdapter["createInitialSessionRef"]>(() => undefined),
  } as unknown as AgentAdapter;
}

function bootOnce(): Promise<{ probes: number; extraProbes: number; latencyMs: number }> {
  const dir = mkdtempSync(join(tmpdir(), "poracode-p4-boot-"));
  tempDirs.push(dir);
  const adapters: FakeAdapter[] = ADAPTER_KINDS.map((kind) => {
    const probes = { count: 0 };
    const adapter = makeAdapter(kind, probes);
    return { adapter, probes: () => probes.count };
  });
  const probeTotal = () => adapters.reduce((total, entry) => total + entry.probes(), 0);
  let complete: () => void = () => {};
  const completed = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const service = new AgentStatusService({
    adapters: new Map(adapters.map(({ adapter }) => [adapter.kind, adapter])),
    settingsPath: join(dir, "settings.json"),
    statusCachePath: join(dir, "agent-statuses.json"),
    emit: (_event: SupervisorEvent) => {},
    onStartupDetectionComplete: () => complete(),
  });
  const startedAt = performance.now();
  return service.getAgentStatuses({ wslDistros: [] }).then(async () => {
    await completed;
    const probes = probeTotal();
    for (let index = 0; index < 5; index += 1) {
      await service.getAgentStatuses({ wslDistros: [] });
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    return {
      probes,
      extraProbes: probeTotal() - probes,
      latencyMs: performance.now() - startedAt,
    };
  });
}

describe("P4 detection process count", () => {
  it("probes each adapter once per boot and not on cached reads", async () => {
    const boots = sized(3, 5);
    const runs = perfReps();
    const probesPerBoot: number[] = [];
    const extraProbes: number[] = [];
    const latencies: number[] = [];
    for (let index = 0; index < boots; index += 1) {
      // Repeat each boot so the median has `runs` samples when reps > boots.
      for (let repeat = 0; repeat < runs; repeat += 1) {
        const result = await bootOnce();
        probesPerBoot.push(result.probes);
        extraProbes.push(result.extraProbes);
        latencies.push(result.latencyMs);
      }
    }

    const probeStats = stats(probesPerBoot);
    const latencyStats = stats(latencies);
    report("p4-detection-process-count", {
      adapters: ADAPTER_KINDS.length,
      boots: probesPerBoot.length,
      probesPerSweep: probeStats,
      extraProbesOnCachedReads: stats(extraProbes),
      sweepLatencyMs: latencyStats,
    });
    // Baseline here: 8 probes, ~16 ms sweep. 150 ms is ~3x plus CI scheduling.
    expect(probeStats.max).toBe(ADAPTER_KINDS.length);
    expect(probeStats.min).toBe(ADAPTER_KINDS.length);
    expect(extraProbes.every((value) => value === 0)).toBe(true);
    expect(latencyStats.median).toBeLessThan(150);
  });
});
