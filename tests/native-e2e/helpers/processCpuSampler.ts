import { AsyncSamplingLoop, readProcessOutput } from "./asyncSampling.ts";
import { ProcessCpuAccounting, parseProcessCpuTable } from "./processCpuAccounting.ts";
import { windowsProcessProbe } from "./windowsProcessSampler.ts";

/** External POSIX observation complements in-process CPU/event-loop traces.
 * No CPU budget is asserted from this partial process-tree observation. */
export class ProcessCpuSampler {
  private readonly accounting: ProcessCpuAccounting;
  private readonly loop = new AsyncSamplingLoop(() => this.sample());
  private samples = 0;
  private probeFailures = 0;
  private acquired = false;

  constructor(rootPid: number) {
    this.accounting = new ProcessCpuAccounting(rootPid);
  }

  start(intervalMs = 1000): void {
    this.loop.start(intervalMs);
    if (process.platform === "win32" && !this.acquired) {
      windowsProcessProbe.acquire();
      this.acquired = true;
    }
  }
  async stop(): Promise<void> {
    await this.loop.stop();
    if (this.acquired) {
      this.acquired = false;
      await windowsProcessProbe.release();
    }
  }

  summary() {
    return {
      samplerVersion: 1,
      source:
        process.platform === "win32"
          ? "Windows system process snapshot"
          : "ps cumulative process CPU time",
      timingReference:
        "monotonic probe completion; snapshot timing varies within the recorded probe duration",
      supportedPlatform:
        process.platform === "win32" ||
        process.platform === "darwin" ||
        process.platform === "linux",
      samples: this.samples,
      probeFailures: this.probeFailures + this.loop.timing().unexpectedFailures,
      sampling: this.loop.timing(),
      ...this.accounting.summary(),
      ...(process.platform === "win32"
        ? {
            identity: "PID and Windows process creation time",
            accounting:
              "Matched cumulative CPU deltas only; 100 percent is one CPU core. Short-lived processes and exit tails can be unobserved; Windows CPU counters are scheduler-quantized.",
          }
        : {}),
    };
  }

  private async sample(): Promise<void> {
    this.samples++;
    if (process.platform === "win32") {
      const rows = await windowsProcessProbe.read();
      if (!rows) this.probeFailures++;
      else this.accounting.observe(rows, performance.now());
      return;
    }
    if (process.platform !== "darwin" && process.platform !== "linux") {
      this.probeFailures++;
      return;
    }
    const output = await readProcessOutput("pid=,ppid=,time=,lstart=");
    const rows = output === null ? null : parseProcessCpuTable(output);
    if (!rows) {
      this.probeFailures++;
      return;
    }
    this.accounting.observe(rows, performance.now());
  }
}
