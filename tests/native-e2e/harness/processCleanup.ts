import { rmSync } from "node:fs";
import type { ChildProcess } from "node:child_process";

export interface Disposable {
  stop(): Promise<void> | void;
}

export class ProcessCleanup {
  private readonly disposers: Array<() => Promise<void> | void> = [];
  private readonly children = new Set<ChildProcess>();
  private readonly childStops = new Map<ChildProcess, () => Promise<void>>();
  private readonly tempDirs = new Set<string>();
  private readonly signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  private readonly shutdownTimeoutMs: number;
  private attached = false;
  private stopping = false;

  constructor(options?: { readonly shutdownTimeoutMs?: number }) {
    this.shutdownTimeoutMs = options?.shutdownTimeoutMs ?? 5_000;
  }

  get isShuttingDown(): boolean {
    return this.stopping;
  }

  add(disposer: () => Promise<void> | void): void {
    this.disposers.push(disposer);
  }

  trackChild(child: ChildProcess, stop?: () => Promise<void>): void {
    if (child.pid === undefined) return;
    this.children.add(child);
    if (stop) this.childStops.set(child, stop);
    child.once("exit", () => {
      this.children.delete(child);
      this.childStops.delete(child);
    });
  }

  trackTempDir(dir: string): void {
    this.tempDirs.add(dir);
  }

  attachSignals(): void {
    if (this.attached) return;
    this.attached = true;
    for (const signal of this.signals) {
      process.on(signal, () => {
        void this.shutdown(signal);
      });
    }
    process.on("exit", () => {
      this.killChildren("SIGKILL");
      this.removeTempDirs();
    });
  }

  async shutdown(reason = "shutdown"): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    void reason;
    await Promise.all([...this.childStops.values()].map((stop) => stop().catch(() => undefined)));
    this.killChildren("SIGTERM");
    if (this.children.size > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.shutdownTimeoutMs);
        for (const child of this.children) {
          child.once("exit", () => {
            if (this.children.size > 0) return;
            clearTimeout(timer);
            resolve();
          });
        }
      });
    }
    this.killChildren("SIGKILL");
    for (const disposer of [...this.disposers].reverse()) {
      try {
        await disposer();
      } catch {
        // Best-effort shutdown.
      }
    }
    this.removeTempDirs();
  }

  private killChildren(signal: NodeJS.Signals): void {
    for (const child of this.children) {
      // A sent signal is not an observed exit: child.killed only records that
      // kill() was called, while exitCode/signalCode record a real exit. Skip
      // only a child that has actually exited (by code or by signal), so the
      // SIGTERM -> forced SIGKILL escalation still reaches stubborn children.
      if (child.exitCode !== null || child.signalCode !== null) continue;
      try {
        if (child.pid && (process.platform === "darwin" || process.platform === "linux")) {
          try {
            process.kill(-child.pid, signal);
            continue;
          } catch {
            // Fall back to the direct child.
          }
        }
        child.kill(signal);
      } catch {
        // Already gone.
      }
    }
  }

  private removeTempDirs(): void {
    for (const dir of this.tempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort.
      }
    }
  }
}
