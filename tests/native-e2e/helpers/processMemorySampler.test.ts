import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProcessMemorySampler } from "./processMemorySampler";

const probe = vi.hoisted(() => ({ tables: [] as Array<string | null> }));

vi.mock("./asyncSampling.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./asyncSampling.ts")>()),
  readProcessOutput: async () => probe.tables.shift() ?? null,
}));

vi.mock("./windowsProcessSampler.ts", () => ({
  windowsProcessProbe: {
    acquire: () => {},
    release: async () => {},
    read: async () => {
      const table = probe.tables.shift();
      if (table == null) return null;
      return table
        .trim()
        .split("\n")
        .map((line) => {
          const [pid, ppid, rssKb, started, imageName] = line.split(" ");
          return { pid: Number(pid), ppid: Number(ppid), rssKb: Number(rssKb), started, imageName };
        });
    },
  },
}));

beforeEach(() => {
  probe.tables = [];
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function row(pid: number, ppid: number, rss: number, name = "other", start = 1): string {
  const identity =
    process.platform === "win32"
      ? `${start} ${name}.exe`
      : `Mon Dec 21 00:00:0${start} 2026 ${name}`;
  return `${pid} ${ppid} ${rss} ${identity}\n`;
}

describe("process memory evidence", () => {
  it("retains an earlier own-process peak separately from the process-tree peak", async () => {
    probe.tables = [
      row(10, 1, 400) + row(20, 10, 100) + row(30, 20, 50) + row(40, 1, 9000),
      row(10, 1, 100) + row(20, 10, 800) + row(30, 20, 50) + row(40, 1, 9000),
    ];
    const sampler = new ProcessMemorySampler(10);
    sampler.start(100);
    await vi.advanceTimersByTimeAsync(100);
    await sampler.stop();

    expect(sampler.summary().peakOwnRssKb).toBe(400);
    expect(sampler.summary().peakTotalRssKb).toBe(950);
    expect(sampler.summary()).toMatchObject({ samplerVersion: 4, samples: 2, probeFailures: 0 });
  });

  it("measures settled growth only after observing the host itself", async () => {
    const root = row(10, 1, 200, "electron");
    const executor = row(30, 10, 80, "execd-v1");
    const provider = row(40, 30, 300, "agent");
    probe.tables = [
      root + executor + provider,
      root + row(20, 10, 100, "poracode-hostd") + executor + provider,
      root + row(20, 10, 125, "poracode-hostd") + executor + provider,
    ];
    const sampler = new ProcessMemorySampler(10);
    sampler.start(30_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(sampler.summary().peakBackendRssKb).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    await sampler.stop();
    expect(sampler.summary()).toMatchObject({
      peakBackendRssKb: 205,
      peakProviderRssKb: 300,
      settledBackendGrowthKb: 25,
    });
  });

  it("preserves measured peaks after the root exits or a later probe fails", async () => {
    probe.tables = [row(10, 1, 400) + row(20, 10, 100), row(20, 1, 900), null];
    const sampler = new ProcessMemorySampler(10);
    sampler.start(100);
    await vi.advanceTimersByTimeAsync(200);
    await sampler.stop();

    expect(sampler.summary()).toMatchObject({
      peakOwnRssKb: 400,
      peakTotalRssKb: 500,
      samples: 3,
      probeFailures: 1,
    });
  });

  it("counts gaps between valid backend samples and stops at root PID reuse", async () => {
    const table = (start: number) =>
      row(10, 1, 400, "electron", start) + row(20, 10, 100, "poracode-hostd", 3);
    probe.tables = [table(1), null, row(21, 1, 200), table(1), table(2)];
    const sampler = new ProcessMemorySampler(10);
    sampler.start(30_000);
    await vi.advanceTimersByTimeAsync(120_000);
    await sampler.stop();
    expect(sampler.summary()).toMatchObject({
      samples: 5,
      backendSamples: 2,
      probeFailures: 1,
      rootReplaced: true,
    });
  });

  it.skipIf(process.platform !== "win32")(
    "counts only simultaneous backend descendants with valid creation times",
    async () => {
      probe.tables = [
        "10 1 400 10 electron.exe\n20 10 100 11 poracode-hostd.exe\n30 20 60 12 poracode-supervisor.exe\n40 1 9000 15 poracode-hostd.exe\n50 10 9000 9 poracode-hostd.exe",
        "10 1 400 10 electron.exe\n20 10 150 11 poracode-hostd.exe",
        "10 1 400 20 electron.exe\n20 10 9000 21 poracode-hostd.exe",
      ];
      const sampler = new ProcessMemorySampler(10);
      sampler.start(100);
      await vi.advanceTimersByTimeAsync(200);
      await sampler.stop();
      expect(sampler.summary().peakBackendRssKb).toBe(160);
    },
  );

  it.skipIf(process.platform === "win32")(
    "separates native backend and provider peaks from unrelated processes",
    async () => {
      probe.tables = [
        row(10, 1, 400, "electron") +
          row(20, 10, 100, "/app/poracode-hostd") +
          row(30, 20, 60, "/app/poracode-execd") +
          row(40, 30, 80, "/bin/any-provider") +
          row(50, 1, 9000, "/app/poracode-hostd"),
      ];
      const sampler = new ProcessMemorySampler(10);
      sampler.start(100);
      await vi.advanceTimersByTimeAsync(0);
      await sampler.stop();
      expect(sampler.summary()).toMatchObject({
        peakBackendRssKb: 160,
        peakProviderRssKb: 80,
      });
    },
  );
  it("reports unobserved memory as unknown rather than zero", async () => {
    probe.tables = [null, row(20, 1, 900)];
    const sampler = new ProcessMemorySampler(10);
    sampler.start(100);
    await vi.advanceTimersByTimeAsync(100);
    await sampler.stop();

    expect(sampler.summary()).toMatchObject({
      peakOwnRssKb: null,
      peakTotalRssKb: null,
      samples: 2,
      probeFailures: 1,
    });
  });
});
