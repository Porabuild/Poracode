import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { readProviderStore } from "../../runtime/sqliteRead";

const OPENCODE_GO_PROVIDER_ID = "opencode-go";
const OPENCODE_PROVIDER_ID = "opencode";

export interface OpenCodeUsageCredential {
  apiKey: string;
  plan: "Go" | "Zen";
}

function openCodeDataDirs(): string[] {
  const home = homedir();
  const candidates: string[] = [];
  const xdgData = process.env.XDG_DATA_HOME?.trim();
  if (xdgData) candidates.push(join(xdgData, "opencode"));
  candidates.push(join(home, ".local", "share", "opencode"));
  if (process.platform === "darwin") {
    candidates.push(join(home, "Library", "Application Support", "opencode"));
  }
  if (process.platform === "win32") {
    for (const envVar of ["APPDATA", "LOCALAPPDATA"]) {
      const base = process.env[envVar]?.trim();
      if (base) candidates.push(join(base, "opencode"));
    }
  }
  return [...new Set(candidates)];
}

function openCodeDbPaths(): string[] {
  const database = process.env.OPENCODE_DB?.trim() || "opencode.db";
  if (isAbsolute(database)) return [database];
  return openCodeDataDirs().map((dir) => join(dir, database));
}

function openCodeAuthPaths(): string[] {
  return openCodeDataDirs().map((dir) => join(dir, "auth.json"));
}

/**
 * Read OpenCode's active Go key from its native credential table, or the
 * legacy `auth.json` when no native credential store exists. Never resurrect
 * a stale JSON key after the native account has been removed or switched.
 */
export async function readOpenCodeUsageCredential(): Promise<OpenCodeUsageCredential | undefined> {
  for (const dbPath of openCodeDbPaths()) {
    if (!existsSync(dbPath)) continue;
    const native = await readProviderStore({ kind: "openCodeAccount", path: dbPath });
    if (native !== null) return native?.credential;
  }
  for (const path of openCodeAuthPaths()) {
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      for (const id of [OPENCODE_GO_PROVIDER_ID, OPENCODE_PROVIDER_ID]) {
        const entry = parsed[id];
        if (!entry || typeof entry !== "object") continue;
        const key = (entry as { key?: unknown }).key;
        if (typeof key === "string" && key.trim()) {
          return { apiKey: key.trim(), plan: id === OPENCODE_GO_PROVIDER_ID ? "Go" : "Zen" };
        }
      }
    } catch {
      // try the next auth path
    }
  }
  return undefined;
}
