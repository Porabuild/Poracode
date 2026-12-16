import { spawn } from "node:child_process";
import { z } from "zod";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";

const PROBE_TIMEOUT_MS = 5_000;
const PROCESS_TIMEOUT_MS = 6_000;
const MAX_REPLY_BYTES = 8 * 1024;

const probeReplySchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    fingerprint: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .nullable(),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: z.string(),
  }),
]);

/**
 * V6 A.1: observes the leaf certificate a TLS server actually presents via
 * Rust (`poracode-hostd --tls-probe-stdio` / `managed_tls.rs`).
 *
 * Self-signed LAN certificates are accepted during the probe so callers can
 * compare the returned hex digest against the QR/mDNS `#fp=` value *before*
 * spending the pairing credential. Plain HTTP URLs and transport/handshake
 * failures return `null` so an outage is never misreported as a fingerprint
 * mismatch. Missing `poracode-hostd` fails closed (no Node `node:tls` fallback).
 */
export async function probeTlsCertificateFingerprint(url: string | URL): Promise<string | null> {
  let target: URL;
  try {
    target = typeof url === "string" ? new URL(url) : url;
  } catch {
    return null;
  }
  if (target.protocol !== "https:") return null;
  const port = target.port ? Number(target.port) : 443;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;

  const binary = tryResolveHostdBinary();
  if (!binary) {
    throw new Error("poracode-hostd is required for TLS certificate probing.");
  }

  return await new Promise<string | null>((resolve) => {
    let settled = false;
    let stdout = "";
    let stdoutBytes = 0;

    const child = spawn(binary, ["--tls-probe-stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });

    const finish = (fingerprint: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(fingerprint);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore teardown errors once timed out.
      }
      finish(null);
    }, PROCESS_TIMEOUT_MS);
    timer.unref?.();

    child.stderr.resume();
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_REPLY_BYTES) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore teardown errors on oversized output.
        }
        finish(null);
        return;
      }
      stdout += chunk.toString("utf8");
    });
    child.stdin.on("error", () => finish(null));
    child.once("error", () => finish(null));
    child.once("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      try {
        const parsed = probeReplySchema.safeParse(JSON.parse(stdout.trim()));
        finish(parsed.success && parsed.data.ok ? parsed.data.fingerprint : null);
      } catch {
        finish(null);
      }
    });

    child.stdin.end(JSON.stringify({ url: target.toString(), timeoutMs: PROBE_TIMEOUT_MS }));
  });
}
