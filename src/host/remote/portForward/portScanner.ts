import { spawn } from "node:child_process";
import type { DetectedPort } from "@/shared/remote";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";

/** Curated development-server ports; database and control-plane ports are excluded. */
export const DEFAULT_PORT_FORWARD_CANDIDATE_PORTS: readonly number[] = [
  5173, 5174, 3000, 3001, 8081, 4200, 8000, 8080, 4321, 1420, 6006, 5000, 5001, 9000, 8888,
];

export const DEFAULT_PORT_PROBE_TIMEOUT_MS = 250;

const MAX_CANDIDATE_PORTS = 32;
const MAX_TIMEOUT_MS = 5_000;
const MAX_REPLY_BYTES = 128 * 1024;

interface ScanReply {
  readonly ports?: unknown;
  readonly error?: unknown;
}

/** Run a bounded native scan of the caller's configured development-port candidates.
 * hostd connects only to literal 127.0.0.1 and ::1 addresses. */
export async function scanPorts(
  candidatePorts: readonly number[],
  timeoutMs: number,
): Promise<DetectedPort[]> {
  if (
    candidatePorts.length > MAX_CANDIDATE_PORTS ||
    candidatePorts.some((port) => !Number.isSafeInteger(port) || port < 1 || port > 65535)
  ) {
    throw new RangeError("Invalid local development port candidates.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError("Invalid local development port probe timeout.");
  }
  const binary = tryResolveHostdBinary();
  if (!binary) throw new Error("Native local development port discovery is unavailable.");

  const frame = `${JSON.stringify({ candidatePorts, timeoutMs })}\n`;
  const child = spawn(binary, ["--dev-servers-stdio"], {
    env: { PATH: process.env.PATH ?? "" },
    stdio: ["pipe", "pipe", "ignore"],
    shell: false,
    windowsHide: true,
  });

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    // A candidate can spend one timeout on IPv4 connect, one on IPv6 connect,
    // then one more on the HTTP HEAD probe after a successful TCP dial.
    const timer = setTimeout(
      () => stop(new Error("Native local development port scan timed out.")),
      timeoutMs * 3 + 2_000,
    );

    const cleanup = () => {
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      child.stdout?.removeListener("data", onData);
      child.stdout?.removeListener("error", onError);
      child.stdin?.removeListener("error", onError);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
    };
    const finish = (error?: Error, ports?: DetectedPort[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(ports ?? []);
    };
    const stop = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      const complete = () => {
        if (forceTimer) clearTimeout(forceTimer);
        reject(error);
      };
      if (child.exitCode !== null || child.signalCode !== null) {
        complete();
        return;
      }
      child.once("close", complete);
      child.kill("SIGTERM");
      forceTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 1_000);
      forceTimer.unref?.();
    };
    const onError = () => stop(new Error("Native local development port scan failed."));
    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outputBytes += bytes.byteLength;
      if (outputBytes > MAX_REPLY_BYTES) {
        stop(new Error("Native local development port scan returned an oversized reply."));
        return;
      }
      chunks.push(bytes);
    };
    const onClose = (code: number | null) => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error("Native local development port scan exited without a result."));
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        const newline = raw.indexOf("\n");
        if (newline < 0 || raw.slice(newline + 1).trim() !== "") throw new Error();
        const reply = JSON.parse(raw.slice(0, newline)) as ScanReply;
        if (typeof reply.error === "string")
          throw new Error("Native local development port scan failed.");
        if (!Array.isArray(reply.ports) || reply.ports.length > candidatePorts.length)
          throw new Error();
        const ports = reply.ports.map(parseDetectedPort);
        if (ports.some((port) => !candidatePorts.includes(port.port))) throw new Error();
        finish(
          undefined,
          ports.sort((left, right) => left.port - right.port),
        );
      } catch {
        finish(new Error("Native local development port scan returned an invalid result."));
      }
    };

    child.stdout?.on("data", onData);
    child.stdout?.once("error", onError);
    child.stdin?.once("error", onError);
    child.once("error", onError);
    child.once("close", onClose);
    child.stdin?.end(frame);
  });
}

function parseDetectedPort(value: unknown): DetectedPort {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid result.");
  const item = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(item.port) ||
    (item.port as number) < 1 ||
    (item.port as number) > 65535 ||
    (item.protocol !== "http" && item.protocol !== "unknown") ||
    (item.label !== undefined && typeof item.label !== "string")
  ) {
    throw new Error("Invalid result.");
  }
  return {
    port: item.port as number,
    protocol: item.protocol,
    ...(item.label === undefined ? {} : { label: item.label }),
  };
}
