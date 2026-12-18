import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";

// JSON escaping can expand the native command's 256 KiB UTF-8 output bound
// several-fold when scripts print control characters.
const MAX_REPLY_BYTES = 2 * 1024 * 1024;

/** Native hostd implementation of SSH target resolution and key custody. */
export interface NativeSshTrustTransport {
  invoke<T>(
    op:
      | "host.ssh.resolveTarget"
      | "host.ssh.probe"
      | "host.ssh.readSystemTrust"
      | "host.ssh.writeKnownHosts"
      | "host.ssh.bundle.build"
      | "host.ssh.archive.read"
      | "host.ssh.runtime.install"
      | "host.ssh.execScript"
      | "host.ssh.archive.upload",
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T>;
  dispose(): Promise<void>;
}

/** Synchronous build-tool entry point for native SSH runtime packaging. */
export function invokeHostdSshSync<T>(
  op: "host.ssh.bundle.build" | "host.ssh.archive.read",
  params: Record<string, unknown>,
): T {
  const binary = tryResolveHostdBinary();
  if (!binary) throw new Error("poracode-hostd is required for SSH runtime packaging.");
  const child = spawnSync(binary, ["--ssh-transport"], {
    input: `${JSON.stringify({ op, params })}\n`,
    encoding: "utf8",
    maxBuffer: MAX_REPLY_BYTES,
    windowsHide: true,
  });
  if (child.error) throw child.error;
  if (child.status !== 0)
    throw new Error(
      child.stderr.trim() ||
        `poracode-hostd SSH transport exited with ${child.status ?? "unknown"}.`,
    );
  const line = child.stdout.trim();
  if (!line) throw new Error("Native SSH runtime packaging returned no response.");
  const reply = JSON.parse(line) as { ok?: unknown; result?: T; error?: unknown };
  if (reply.ok !== true)
    throw new Error(
      typeof reply.error === "string" ? reply.error : "Native SSH runtime packaging failed.",
    );
  return reply.result as T;
}

/** A bounded, joined one-shot hostd invocation for the SSH utility. */
export class HostdSshTrustTransport implements NativeSshTrustTransport {
  private readonly children = new Set<ReturnType<typeof spawn>>();
  private disposed = false;

  async invoke<T>(
    op:
      | "host.ssh.resolveTarget"
      | "host.ssh.probe"
      | "host.ssh.readSystemTrust"
      | "host.ssh.writeKnownHosts"
      | "host.ssh.bundle.build"
      | "host.ssh.archive.read"
      | "host.ssh.runtime.install"
      | "host.ssh.execScript"
      | "host.ssh.archive.upload",
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.disposed) throw new Error("Native SSH trust transport is closed.");
    if (signal?.aborted) throw abortError(signal.reason);
    const binary = tryResolveHostdBinary();
    if (!binary) throw new Error("poracode-hostd is required for SSH host-key trust.");
    const child = spawn(binary, ["--ssh-transport", "--cancel-on-stdin-eof"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    child.stdin.on("error", () => {});
    this.children.add(child);
    try {
      return await new Promise<T>((resolve, reject) => {
        let settled = false;
        let outputBytes = 0;
        let stderr = "";
        let result: T | undefined;
        let received = false;
        let failure: Error | undefined;
        let abortKillTimer: ReturnType<typeof setTimeout> | null = null;
        let aborting = false;
        const lines = createInterface({ input: child.stdout });
        const finish = (error?: Error, value?: T): void => {
          if (settled) return;
          settled = true;
          if (abortKillTimer !== null) clearTimeout(abortKillTimer);
          signal?.removeEventListener("abort", onAbort);
          lines.close();
          try {
            if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
          } catch {
            // Child already closed stdin.
          }
          if (error) reject(error);
          else resolve(value as T);
        };
        const onAbort = (): void => {
          if (aborting) return;
          aborting = true;
          failure = abortError(signal?.reason);
          requestGracefulShutdown(child);
          abortKillTimer = setTimeout(() => signalHostdProcessTree(child, "SIGKILL"), 2_000);
          abortKillTimer.unref?.();
        };
        lines.on("line", (line) => {
          // hostd can observe SIGTERM, reap its SSH child, and still write a
          // cancellation error reply before exiting. Once the caller aborts,
          // that reply must not replace the caller-facing AbortError.
          if (aborting) return;
          outputBytes += Buffer.byteLength(line, "utf8");
          if (outputBytes > MAX_REPLY_BYTES) {
            failure = new Error("Native SSH trust response exceeded its limit.");
            signalHostdProcessTree(child, "SIGTERM");
            return;
          }
          try {
            const reply = JSON.parse(line) as { ok?: unknown; result?: T; error?: unknown };
            received = true;
            if (reply.ok === true) result = reply.result;
            else
              failure = new Error(
                typeof reply.error === "string" ? reply.error : "Native SSH trust failed.",
              );
          } catch {
            failure = new Error("Native SSH trust returned invalid JSON.");
            signalHostdProcessTree(child, "SIGTERM");
          }
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString("utf8")).slice(-4096);
        });
        child.once("error", (error) => {
          if (aborting) {
            finish(failure ?? abortError(signal?.reason));
            return;
          }
          failure = error;
          finish(error);
        });
        child.once("exit", (code) => {
          if (settled) return;
          if (aborting) {
            finish(failure ?? abortError(signal?.reason));
            return;
          }
          if (failure) finish(failure);
          else if (code === 0 && received) finish(undefined, result);
          else
            finish(
              new Error(
                stderr.trim() || `poracode-hostd SSH transport exited with ${code ?? "unknown"}.`,
              ),
            );
        });
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
        else child.stdin.write(`${JSON.stringify({ op, params })}\n`);
      });
    } finally {
      this.children.delete(child);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const children = [...this.children];
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        let escalation: ReturnType<typeof setTimeout> | undefined;
        const exited = new Promise<void>((resolve) => {
          child.once("exit", () => resolve());
          requestGracefulShutdown(child);
          escalation = setTimeout(() => signalHostdProcessTree(child, "SIGKILL"), 2_000);
          escalation.unref?.();
        });
        await exited;
        if (escalation) clearTimeout(escalation);
      }),
    );
  }
}

function requestGracefulShutdown(child: ReturnType<typeof spawn>): void {
  if (process.platform === "win32") {
    // Closing stdin cancels --cancel-on-stdin-eof cleanly so hostd can drop
    // staging tempdirs before exiting; SIGKILL escalation handles hangs.
    try {
      if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
        return;
      }
    } catch {
      // Fall through to hard kill if stdin cannot be closed.
    }
  }
  signalHostdProcessTree(child, "SIGTERM");
}

function signalHostdProcessTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) {
    child.kill(signal);
    return;
  }
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    spawnSync(join(systemRoot, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
      encoding: "utf8",
      timeout: 1_500,
      windowsHide: true,
      stdio: "ignore",
    });
    child.kill(signal);
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    child.kill(signal);
  }
}

function abortError(reason: unknown): Error {
  const error = new Error(
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason
        ? reason
        : "SSH trust operation cancelled.",
    reason instanceof Error ? { cause: reason } : undefined,
  );
  error.name = "AbortError";
  return error;
}
