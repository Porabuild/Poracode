import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HostPort, Logger } from "@poracode/agents-usage";
import { createNativeCredentialStore } from "./usageCredentials";
import { createNativeUsageHttpClient } from "./usageHttpClient";

/**
 * Native implementation of the usage-collection HostPort. Supplies Rust HTTP,
 * native credential resolution, and a wall clock. This is the
 * only place the otherwise-pure `@poracode/agents-usage` package touches the
 * outside world.
 */

/** Dev-only file logger: dumps collector debug payloads to `<cacheDir>/usage-debug.json`. */
function createDevFileLogger(cacheDir: string): Logger {
  const path = join(cacheDir, "usage-debug.json");
  return {
    debug: (message, meta) => {
      try {
        writeFileSync(path, JSON.stringify({ message, meta, at: Date.now() }, null, 2));
      } catch {
        // best-effort diagnostics; never throw
      }
    },
    warn: () => {},
  };
}

export function createNativeUsageHost(cacheDir?: string, settingsPath?: string): HostPort {
  const devLog =
    process.env.PORACODE_IS_DEV === "1" && cacheDir ? createDevFileLogger(cacheDir) : undefined;
  return {
    http: createNativeUsageHttpClient(),
    credentials: createNativeCredentialStore(cacheDir, settingsPath),
    env: process.env,
    homeDirectory: homedir,
    now: () => Date.now(),
    ...(devLog ? { log: devLog } : {}),
  };
}
