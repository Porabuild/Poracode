import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { parseWindowsProcessTable, windowsProcessProbe } from "./windowsProcessSampler.ts";
import { ProcessCpuSampler } from "./processCpuSampler.ts";
import { ProcessMemorySampler } from "./processMemorySampler.ts";

vi.mock("node:child_process", { spy: true });

describe("Windows process snapshots", () => {
  it("preserves creation identity, CPU and working set without command lines", () => {
    expect(
      parseWindowsProcessTable(
        "10,1,133000000000000000,125,4096,node.exe;20,10,133000000000000001,50,1024,poracode-hostd.exe",
      ),
    ).toEqual([
      {
        pid: 10,
        ppid: 1,
        started: "133000000000000000",
        cpuMs: 125,
        counterResolutionMs: 1,
        rssKb: 4096,
        imageName: "node.exe",
      },
      {
        pid: 20,
        ppid: 10,
        started: "133000000000000001",
        cpuMs: 50,
        counterResolutionMs: 1,
        rssKb: 1024,
        imageName: "poracode-hostd.exe",
      },
    ]);
  });

  it.each([
    "",
    "failed",
    "10,1,3,4,5;bad",
    "10,1,3,4,5;10,2,4,5,6",
    "10,1,3,-1,5",
    "10,1,3,4,5,command,extra",
  ])("rejects incomplete or invalid snapshots %s", (output) =>
    expect(parseWindowsProcessTable(output)).toBeNull(),
  );

  it.skipIf(process.platform !== "win32")(
    "observes this process for both CPU and memory",
    async () => {
      const cpu = new ProcessCpuSampler(process.pid);
      const memory = new ProcessMemorySampler(process.pid);
      cpu.start(100);
      memory.start(100);
      try {
        windowsProcessProbe.acquire();
        try {
          const [first, second] = await Promise.all([
            windowsProcessProbe.read(),
            windowsProcessProbe.read(),
          ]);
          expect(first).not.toBeNull();
          expect(second).toBe(first);
          const own = first?.find((row) => row.pid === process.pid);
          expect(own?.rssKb).toBeGreaterThan(0);
          expect(own?.cpuMs).toBeGreaterThanOrEqual(0);
        } finally {
          await windowsProcessProbe.release();
        }
      } finally {
        await Promise.all([cpu.stop(), memory.stop()]);
      }
      expect(cpu.summary()).toMatchObject({ probeFailures: 0, supportedPlatform: true });
      expect(cpu.summary().processes.some((row) => row.pid === process.pid)).toBe(true);
      expect(memory.summary().peakOwnRssKb).toBeGreaterThan(0);
      expect(memory.summary().probeFailures).toBe(0);
    },
    30_000,
  );

  it("keeps split Windows line endings together across sample requests", async () => {
    const child = spawn(process.execPath, [
      "-e",
      `
      process.stdout.write("ready\\r\\n");
      let counter = 0;
      process.stdin.on("data", () => {
        process.stdout.write((counter ? "\\n" : "") + "10,1,3," + (++counter) + ",5,node.exe\\r");
      });
    `,
    ]);
    vi.mocked(spawn).mockReturnValueOnce(child);
    windowsProcessProbe.acquire();
    try {
      expect((await windowsProcessProbe.read())?.[0]?.cpuMs).toBe(1);
      const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 100);
      try {
        expect((await windowsProcessProbe.read())?.[0]?.cpuMs).toBe(2);
      } finally {
        clock.mockRestore();
      }
    } finally {
      await windowsProcessProbe.release();
    }
  });
});
