import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { toNamespacedPath } from "node:path";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";

interface Stores {
  devinSessions: { input: { cwd: string }; result: string[] };
  cursorCheckpoint: { input: { agentId: string }; result: string };
  openCodeAccount: {
    input: unknown;
    result: { credential?: { apiKey: string; plan: "Go" | "Zen" } } | null;
  };
}

type Request = {
  [K in keyof Stores]: { kind: K; path: string } & Stores[K]["input"];
}[keyof Stores];

/** Optional usage and resume metadata. No arbitrary SQL crosses this boundary.
 * An unavailable store yields undefined. Only a confirmed absent account table
 * returns null, preventing stale JSON credentials from being reused on errors. */
export async function readProviderStore<Q extends Request>(
  request: Q,
): Promise<Stores[Q["kind"]]["result"] | undefined> {
  const path = toNamespacedPath(request.path);
  if (!existsSync(path)) return undefined;
  const hostd = tryResolveHostdBinary();
  if (!hostd) return undefined;
  return new Promise((resolve) => {
    const child = execFile(
      hostd,
      ["--provider-store-read"],
      {
        windowsHide: true,
        timeout: 10_000,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error) {
          console.warn("[sqlite] Native provider store unavailable", request.kind);
          return resolve(undefined);
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve(undefined);
        }
      },
    );
    child.stdin?.on("error", () => resolve(undefined));
    child.stdin?.end(JSON.stringify({ ...request, path }));
  });
}
