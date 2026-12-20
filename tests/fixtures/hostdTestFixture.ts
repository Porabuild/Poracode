import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { awaitProcessTermination } from "@/shared/awaitProcessTermination";
import { resolveHostDbWriterBinary, runRustDatabaseMigrateSync } from "@/shared/host/db/rustWriter";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { SqliteDatabase } from "@/shared/sqliteCompat";

export interface StartedTestHostd {
  readonly child: ChildProcessWithoutNullStreams;
  readonly host: string;
  readonly port: number;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly localHttpBaseUrl: string;
  readonly loopbackHttpBaseUrl: string;
  readonly pairingToken?: string;
  readonly ownerGeneration: string;
  readonly dataRoot: string;
  readonly dbPath: string;
  dispose(): Promise<void>;
}

/** Create or migrate a test SQLite database using `poracode-hostdb-writer` and open it with `SqliteDatabase`. */
export function createMigratedTestDb(dbPath: string): SqliteDatabase {
  const writerBinary = resolveHostDbWriterBinary();
  runRustDatabaseMigrateSync(writerBinary, dbPath);
  return new SqliteDatabase(dbPath);
}

/** Resolve staged/debug `poracode-hostd` binary or throw a descriptive error. */
export function requireTestHostdBinary(): string {
  const binary = tryResolveHostdBinary();
  if (!binary || !existsSync(binary)) {
    throw new Error("Could not locate poracode-hostd binary for integration fixture.");
  }
  return binary;
}

/** Spawn a real `poracode-hostd --serve` instance for integration/E2E tests. */
export async function startTestHostd(options: {
  readonly dataRoot: string;
  readonly dbPath?: string;
  readonly host?: string;
  readonly port?: number;
  readonly mintPairingToken?: boolean;
  readonly hostControl?: boolean;
  readonly extraArgs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly startupTimeoutMs?: number;
  readonly launch?: (
    binary: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => Promise<{
    child: ChildProcessWithoutNullStreams;
    retire(): Promise<void>;
  }>;
}): Promise<StartedTestHostd> {
  const binary = requireTestHostdBinary();
  mkdirSync(options.dataRoot, { recursive: true, mode: 0o700 });
  const dbPath = options.dbPath ?? join(options.dataRoot, "state.sqlite");
  const args = [
    "--serve",
    "--root",
    options.dataRoot,
    "--database",
    dbPath,
    "--host",
    options.host ?? "127.0.0.1",
    "--port",
    String(options.port ?? 0),
    "--exit-on-stdin-eof",
  ];
  if (options.mintPairingToken !== false) args.push("--mint-pairing-token");
  if (options.hostControl) args.push("--host-control");
  if (options.extraArgs) args.push(...options.extraArgs);

  const env = { ...process.env, ...options.env };
  const owned = await options.launch?.(binary, args, env);
  const child =
    owned?.child ??
    spawn(binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      windowsHide: true,
    });

  const stderrChunks: string[] = [];
  child.stderr.on("data", (chunk: Buffer | string) => {
    stderrChunks.push(chunk.toString("utf8"));
  });

  const ready = await new Promise<{
    host: string;
    port: number;
    ownerGeneration: string;
    pairingToken?: string;
  }>((resolve, reject) => {
    let buffer = "";
    const timeout = setTimeout(() => {
      cleanup();
      if (process.platform !== "win32") child.kill("SIGKILL");
      reject(new Error(`poracode-hostd --serve startup timed out: ${stderrChunks.join("")}`));
    }, options.startupTimeoutMs ?? 15_000);
    timeout.unref();

    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as {
            type?: string;
            host?: string;
            port?: number;
            ownerGeneration?: string;
            pairingToken?: string;
          };
          if (parsed.type === "ready" && parsed.host && typeof parsed.port === "number") {
            cleanup();
            resolve({
              host: parsed.host,
              port: parsed.port,
              ownerGeneration: parsed.ownerGeneration ?? "",
              ...(parsed.pairingToken ? { pairingToken: parsed.pairingToken } : {}),
            });
            return;
          }
        } catch {
          // Ignore non-JSON log lines on stdout if any.
        }
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `poracode-hostd --serve exited early (code=${code}, signal=${signal}): ${stderrChunks.join("")}`,
        ),
      );
    };
    const cleanup = () => {
      clearTimeout(timeout);
      child.stdout.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    child.stdout.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
  }).catch(async (error: unknown) => {
    if (owned) await owned.retire();
    else if (process.platform === "win32") await awaitProcessTermination(child);
    throw error;
  });

  const hostForUrl = ready.host.includes(":") ? `[${ready.host}]` : ready.host;
  const httpBaseUrl = `http://${hostForUrl}:${ready.port}`;
  const wsBaseUrl = `ws://${hostForUrl}:${ready.port}`;
  let disposed = false;

  return {
    child,
    host: ready.host,
    port: ready.port,
    httpBaseUrl,
    wsBaseUrl,
    localHttpBaseUrl: httpBaseUrl,
    loopbackHttpBaseUrl: httpBaseUrl,
    ...(ready.pairingToken ? { pairingToken: ready.pairingToken } : {}),
    ownerGeneration: ready.ownerGeneration,
    dataRoot: options.dataRoot,
    dbPath,
    async dispose() {
      if (disposed) return;
      disposed = true;
      try {
        child.stdin.end();
      } catch {
        // Ignore broken stdin pipe during shutdown.
      }
      try {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = await new Promise<boolean>((resolve) => {
            const onExit = () => {
              clearTimeout(timeout);
              resolve(true);
            };
            const timeout = setTimeout(() => {
              child.off("exit", onExit);
              resolve(false);
            }, 5_000);
            child.once("exit", onExit);
          });
          if (!exited) {
            if (owned) throw new Error("Hostd shutdown timed out");
            await awaitProcessTermination(child, { graceMs: 5_000 });
          }
        }
      } finally {
        await owned?.retire();
      }
    },
  };
}
