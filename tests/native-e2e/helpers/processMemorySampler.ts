import { AsyncSamplingLoop, readProcessOutput, type SamplingTiming } from "./asyncSampling.ts";
import { windowsProcessProbe } from "./windowsProcessSampler.ts";

/**
 * Periodically samples the resident memory of one process and all of its
 * descendants (`ps` snapshot → parent closure), recording the peak of the
 * summed RSS. This is a measurement aid for load-profile evidence: samples are
 * recorded, never asserted against a budget.
 */

export interface ProcessMemorySummary {
  /** Version 3 uses asynchronous, joined probes; version 2 corrected own RSS peaks. */
  readonly samplerVersion: 3;
  readonly sampling: SamplingTiming;
  readonly samples: number;
  readonly probeFailures: number;
  /** Peak summed RSS (host + descendants) in KB across the sampled window. */
  readonly peakTotalRssKb: number | null;
  /** RSS of the tracked process alone at its peak, KB (null when unprobed). */
  readonly peakOwnRssKb: number | null;
  readonly peakBackendRssKb: number | null;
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
  const output = await readProcessOutput("pid=,ppid=,rss=");
  if (output === null) return null;
  const rows: PsRow[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/u.exec(line);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), rssKb: Number(match[3]) });
  }
  return rows;
}

export class ProcessMemorySampler {
  private peakOwnKb: number | null = null;
  private peakBackendKb: number | null = null;
  private peakTotalKb: number | null = null;
  private probeFailures = 0;
  private sampleCount = 0;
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
      samplerVersion: 3,
      sampling: this.loop.timing(),
      samples: this.sampleCount,
      probeFailures: this.probeFailures + this.loop.timing().unexpectedFailures,
      peakTotalRssKb: this.peakTotalKb,
      peakOwnRssKb: this.peakOwnKb,
      peakBackendRssKb: this.peakBackendKb,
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
    if (process.platform === "win32") {
      if (this.rootReplaced) return;
      if (this.rootStarted !== undefined && root.started !== this.rootStarted) {
        this.rootReplaced = true;
        return;
      }
      this.rootStarted = root.started;
    }
    this.peakOwnKb = Math.max(this.peakOwnKb ?? 0, root.rssKb);
    const descendants = new Set<number>([this.rootPid]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of rows) {
        if (descendants.has(row.ppid) && !descendants.has(row.pid)) {
          const parentStart = byPid.get(row.ppid)?.started;
          if (parentStart && row.started && BigInt(row.started) < BigInt(parentStart)) continue;
          descendants.add(row.pid);
          changed = true;
        }
      }
    }
    if (process.platform === "win32") {
      const backend = rows.filter(
        (row) =>
          descendants.has(row.pid) &&
          (row.imageName === "poracode-hostd.exe" || row.imageName === "poracode-supervisor.exe"),
      );
      if (backend.length) {
        const rss = backend.reduce((sum, row) => sum + row.rssKb, 0);
        this.peakBackendKb = Math.max(this.peakBackendKb ?? 0, rss);
      }
    }
    let total = 0;
    for (const pid of descendants) total += byPid.get(pid)?.rssKb ?? 0;
    if (this.peakTotalKb === null || total > this.peakTotalKb) this.peakTotalKb = total;
  }
}
