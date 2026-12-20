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

describe("process memory evidence", () => {
  it("retains an earlier own-process peak separately from the process-tree peak", async () => {
    probe.tables = [
      "10 1 400\n20 10 100\n30 20 50\n40 1 9000\n",
      "10 1 100\n20 10 800\n30 20 50\n40 1 9000\n",
    ];
    const sampler = new ProcessMemorySampler(10);
    sampler.start(100);
    await vi.advanceTimersByTimeAsync(100);
    await sampler.stop();

    expect(sampler.summary().peakOwnRssKb).toBe(400);
    expect(sampler.summary().peakTotalRssKb).toBe(950);
    expect(sampler.summary()).toMatchObject({ samplerVersion: 3, samples: 2, probeFailures: 0 });
  });

  it("preserves measured peaks after the root exits or a later probe fails", async () => {
    probe.tables = ["10 1 400\n20 10 100\n", "20 1 900\n", null];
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

  it("reports unobserved memory as unknown rather than zero", async () => {
    probe.tables = [null, "20 1 900\n"];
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
