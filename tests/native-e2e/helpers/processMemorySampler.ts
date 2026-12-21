import { AsyncSamplingLoop, readProcessOutput, type SamplingTiming } from "./asyncSampling.ts";
import { windowsProcessProbe } from "./windowsProcessSampler.ts";

/**
 * Periodically samples the resident memory of one process and all of its
 * descendants. Record simultaneous peaks and settled backend growth for the
 * qualification budgets.
 */

export interface ProcessMemorySummary {
  /** Version 4 separates native backend RSS from executor descendants on all platforms. */
  readonly samplerVersion: 4;
  readonly sampling: SamplingTiming;
  readonly samples: number;
  readonly probeFailures: number;
  readonly backendSamples: number;
  readonly rootReplaced: boolean;
  /** Peak summed RSS (host + descendants) in KB across the sampled window. */
  readonly peakTotalRssKb: number | null;
  /** RSS of the tracked process alone at its peak, KB (null when unprobed). */
  readonly peakOwnRssKb: number | null;
  readonly peakBackendRssKb: number | null;
  readonly peakProviderRssKb: number | null;
  readonly settledBackendGrowthKb: number | null;
}

interface PsRow {
  readonly pid: number;
  readonly ppid: number;
  readonly rssKb: number;
  readonly started?: string;
  readonly imageName?: string;
}

async function readProcessTable(): Promise<PsRow[] | null> {
  if (process.platform === "win32") return windowsProcessProbe.read();
  const output = await readProcessOutput(
    process.platform === "linux" ? "pid=,ppid=,rss=,lstart=,exe=" : "pid=,ppid=,rss=,lstart=,comm=",
  );
  if (output === null) return null;
  const rows: PsRow[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const match =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.+))?$/u.exec(
        line,
      );
    if (!match) return null;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssKb: Number(match[3]),
      started: match[4]!,
      imageName: match[5]?.split("/").at(-1)?.toLowerCase() ?? "",
    });
  }
  return rows;
}

const backendNames = new Set([
  "poracode-hostd",
  "poracode-execd",
  "poracode-supervisor",
  "poracode-git-helper",
  "poracode-hostdb-writer",
  "poracode-wslexec",
  "poracode-mcp-relay",
  "poracode-usage-scanner",
  "poracode-computer-use",
  "poracode-pty-job-owner",
  "execd-v1",
  "poracode-serve",
  "poracode-hook",
  "poracode-cli",
]);

export class ProcessMemorySampler {
  private startedAt = performance.now();
  private peakOwnKb: number | null = null;
  private peakBackendKb: number | null = null;
  private peakProviderKb: number | null = null;
  private peakTotalKb: number | null = null;
  private firstBackendSample: { at: number; kb: number } | null = null;
  private lastBackendSample: { at: number; kb: number } | null = null;
  private probeFailures = 0;
  private sampleCount = 0;
  private backendSamples = 0;
  private acquired = false;
  private rootStarted: string | undefined;
  private rootReplaced = false;
  private readonly loop = new AsyncSamplingLoop(() => this.sample());

  constructor(private readonly rootPid: number) {}

  start(intervalMs = 1_000): void {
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

  summary(): ProcessMemorySummary {
    return {
      samplerVersion: 4,
      sampling: this.loop.timing(),
      samples: this.sampleCount,
      backendSamples: this.backendSamples,
      rootReplaced: this.rootReplaced,
      probeFailures: this.probeFailures + this.loop.timing().unexpectedFailures,
      peakTotalRssKb: this.peakTotalKb,
      peakOwnRssKb: this.peakOwnKb,
      peakBackendRssKb: this.peakBackendKb,
      peakProviderRssKb: this.peakProviderKb,
      settledBackendGrowthKb:
        this.firstBackendSample &&
        this.lastBackendSample &&
        this.lastBackendSample.at - this.firstBackendSample.at >= 30_000
          ? this.lastBackendSample.kb - this.firstBackendSample.kb
          : null,
    };
  }

  private async sample(): Promise<void> {
    this.sampleCount += 1;
    const rows = await readProcessTable();
    if (!rows) {
      this.probeFailures += 1;
      return;
    }
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    const root = byPid.get(this.rootPid);
    if (!root) return; // Process not (yet or anymore) present.
    if (this.rootReplaced) return;
    if (this.rootStarted !== undefined && root.started !== this.rootStarted) {
      this.rootReplaced = true;
      return;
    }
    this.rootStarted = root.started;
    this.peakOwnKb = Math.max(this.peakOwnKb ?? 0, root.rssKb);
    const descendants = new Set<number>([this.rootPid]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of rows) {
        if (descendants.has(row.ppid) && !descendants.has(row.pid)) {
          const parentStart = byPid.get(row.ppid)?.started;
          if (
            process.platform === "win32" &&
            parentStart &&
            row.started &&
            BigInt(row.started) < BigInt(parentStart)
          )
            continue;
          descendants.add(row.pid);
          changed = true;
        }
      }
    }
    const workload = new Set<number>();
    let backend = 0;
    let providers = 0;
    let foundHost = false;
    let total = 0;
    for (const pid of descendants) {
      const row = byPid.get(pid);
      if (!row) continue;
      total += row.rssKb;
      const name = (row.imageName ?? "").replace(/\.exe$/u, "");
      if (backendNames.has(name)) {
        backend += row.rssKb;
        if (name === "poracode-hostd" && row.rssKb > 0) foundHost = true;
        if (name === "poracode-execd" || name === "execd-v1") workload.add(pid);
      } else if (workload.has(row.ppid)) {
        workload.add(pid);
        providers += row.rssKb;
      }
    }
    if (foundHost) {
      this.backendSamples++;
      this.peakBackendKb = Math.max(this.peakBackendKb ?? 0, backend);
      const now = performance.now();
      if (now - this.startedAt >= 30_000) {
        this.firstBackendSample ??= { at: now, kb: backend };
        this.lastBackendSample = { at: now, kb: backend };
      }
    }
    this.peakProviderKb = Math.max(this.peakProviderKb ?? 0, providers);
    if (this.peakTotalKb === null || total > this.peakTotalKb) this.peakTotalKb = total;
  }
}
