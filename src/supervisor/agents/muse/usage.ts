import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import type { ProjectLocation } from "@/shared/contracts";
import { toWslUncPath } from "@/shared/wsl";
import { MUSE_PROVIDER_ID, type UsageSnapshot, type UsageWindow } from "@poracode/agents-usage";
import {
  batchWslCommandsAsync,
  isWslInteropBinaryPath,
  readAgentCommandOutput,
  resolveExecutablePathAsync,
} from "../base";
import { resolveMuseWindowsExecutable } from "./mcpSupport";
import { MUSE_DISABLE_AUTO_UPDATE_ENV } from "./detection";
import { nativeMuseAuthPath, WSL_MUSE_AUTH_PATH } from "./paths";

/**
 * Muse Code quota from the official `muse usage --json` command.
 *
 * The CLI owns account selection, so its allowance is the only quota source;
 * the optional dashboard session supplies billed spend alone (museDashboard).
 * Output is parsed and discarded: raw stdout/stderr never reaches a log, an
 * error message, or the renderer.
 */

/** First CLI release advertising `usage --json` with the v1 allowance schema. */
export const MUSE_USAGE_MIN_VERSION = [1, 4, 13] as const;

const VERSION_TIMEOUT_MS = 8_000;
const USAGE_TIMEOUT_MS = 15_000;
/** The CLI resolves its own session host; a neutral cwd keeps it out of projects. */
const WSL_USAGE_CWD = "/tmp";

export interface MuseUsageTarget {
  location: ProjectLocation;
  executable: string;
}

export interface MuseUsageRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface MuseUsageDeps {
  /** Native executable candidates in precedence order; undefined when not installed. */
  resolveNativeExecutable(): Promise<string | undefined>;
  /** Live WSL distros supplied by the shared supervisor composition. */
  activeWslDistros(): readonly string[];
  /** Resolve a real (non-interop) Linux executable inside a distro. */
  resolveWslExecutable(distro: string): Promise<string | undefined>;
  /**
   * Nonsecret CLI account metadata used only to scope cached quota. Must never
   * read, decrypt, hash, or persist an access token, API key, or Keychain blob.
   */
  readCliAccountIdentity(): Promise<string>;
  /** Same metadata from a live distro's auth file, without booting anything. */
  readWslAccountIdentity(distro: string): Promise<string>;
  run(
    target: MuseUsageTarget,
    args: string[],
    options: { timeoutMs: number; signal?: AbortSignal | undefined },
  ): Promise<MuseUsageRunResult>;
}

interface MuseAllowanceWindow {
  usedPercent?: unknown;
  resetsAtMs?: unknown;
}

interface MuseAllowance {
  tier?: unknown;
  window?: MuseAllowanceWindow | null;
  weekly?: MuseAllowanceWindow | null;
  asOfMs?: unknown;
  source?: unknown;
}

interface MuseUsageJson {
  schemaVersion?: unknown;
  allowance?: MuseAllowance | null;
  reason?: unknown;
  hint?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Percent stays on the CLI's 0-100 scale; a finite value outside the range is malformed. */
function allowanceWindow(
  id: UsageWindow["id"],
  label: string,
  raw: MuseAllowanceWindow | null | undefined,
): UsageWindow | undefined {
  if (!isRecord(raw)) return undefined;
  const used = raw.usedPercent;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100)
    return undefined;
  const reset = raw.resetsAtMs;
  // `resetsAt` is an integer nonnegative epoch in the shared snapshot schema, so
  // a fractional or malformed value is dropped rather than rounded into it.
  const resetsAt =
    typeof reset === "number" && Number.isInteger(reset) && reset > 0 ? reset : undefined;
  return {
    id,
    label,
    usedPercent: Math.round(used * 10) / 10,
    unit: "percent",
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

function errorSnapshot(nowMs: number): UsageSnapshot {
  return { providerId: MUSE_PROVIDER_ID, status: "error", windows: [], fetchedAt: nowMs };
}

function authMissing(nowMs: number): UsageSnapshot {
  return { providerId: MUSE_PROVIDER_ID, status: "auth-missing", windows: [], fetchedAt: nowMs };
}

/** Signed in without a subscription allowance (API-key-only or lapsed plan). */
function absentAllowance(nowMs: number, tier: string | undefined): UsageSnapshot {
  return {
    providerId: MUSE_PROVIDER_ID,
    status: "ok",
    windows: [],
    fetchedAt: nowMs,
    ...(tier ? { plan: tier } : {}),
  };
}

/**
 * Pure: map one `muse usage --json` document to a snapshot. `schemaVersion` must
 * be exactly 1; a future or missing schema is malformed for this reader. Any
 * subset of the two windows is accepted, and a valid null allowance means the
 * CLI is signed in without a subscription (API-key-only setup).
 */
export function parseMuseUsageJson(raw: string, nowMs: number): UsageSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return errorSnapshot(nowMs);
  }
  if (!isRecord(parsed)) return errorSnapshot(nowMs);
  const doc = parsed as MuseUsageJson;
  if (doc.schemaVersion !== 1) return errorSnapshot(nowMs);
  const reason = nonEmpty(doc.reason)?.toLowerCase();
  if (doc.allowance === null) {
    // The CLI reports signed-out accounts as a null allowance plus a reason;
    // every other null (API key, no plan) is a valid absent allowance.
    return reason?.includes("not logged in")
      ? authMissing(nowMs)
      : absentAllowance(nowMs, undefined);
  }
  if (!isRecord(doc.allowance)) return errorSnapshot(nowMs);
  const allowance = doc.allowance as MuseAllowance;
  const windows: UsageWindow[] = [];
  // Current window first, weekly second — the shared card order.
  const current = allowanceWindow("session-5h", "Session (5h)", allowance.window);
  if (current) windows.push(current);
  const weekly = allowanceWindow("weekly", "Weekly", allowance.weekly);
  if (weekly) windows.push(weekly);
  const tier = nonEmpty(allowance.tier);
  if (!tier && windows.length === 0) {
    // A malformed allowance must not read as a healthy empty account.
    return /not logged in/.test(reason ?? "") ? authMissing(nowMs) : errorSnapshot(nowMs);
  }
  return {
    providerId: MUSE_PROVIDER_ID,
    status: "ok",
    windows,
    fetchedAt: nowMs,
    ...(tier ? { plan: tier } : {}),
  };
}

/** True when `muse --version` names a release that supports `usage --json`. */
export function museVersionSupportsUsage(raw: string): boolean {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(raw);
  if (!match) return false;
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const [minMajor, minMinor, minPatch] = MUSE_USAGE_MIN_VERSION;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

/**
 * Pure: the nonsecret `providers.meta` metadata that identifies the CLI account
 * for cache custody. Nothing else in the auth file is read — no access token,
 * API key, or Keychain material ever enters this value. Missing metadata is
 * reported as an empty marker so a degraded file still produces a stable key.
 */
export function parseMuseAccountIdentity(raw: string | undefined): string {
  if (!raw) return JSON.stringify({});
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return JSON.stringify({});
  }
  if (!isRecord(parsed) || !isRecord(parsed.providers)) return JSON.stringify({});
  const meta = parsed.providers["meta"];
  if (!isRecord(meta)) return JSON.stringify({});
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  return JSON.stringify({
    userEmail: text(meta.user_email).toLowerCase(),
    mechanism: text(meta.mechanism),
    storage: text(meta.storage),
    obtainedVia: text(meta.obtained_via),
  });
}

function unsupported(nowMs: number): UsageSnapshot {
  return { providerId: MUSE_PROVIDER_ID, status: "unsupported", windows: [], fetchedAt: nowMs };
}

/**
 * The CLI answers a signed-out call with a non-zero exit and a reason on stdout
 * or stderr. Nothing else about the text is interpreted or persisted.
 */
function looksSignedOut(result: MuseUsageRunResult): boolean {
  return /not logged in|log ?in required|no account/i.test(`${result.stdout}\n${result.stderr}`);
}

interface MuseCliOutcome {
  snapshot: UsageSnapshot;
  /** The CLI answered definitively, so a WSL fallback cannot improve on it. */
  terminal: boolean;
}

async function readCliOutcome(
  target: MuseUsageTarget,
  nowMs: number,
  deps: MuseUsageDeps,
  signal: AbortSignal | undefined,
): Promise<MuseCliOutcome> {
  const version = await deps.run(target, ["--version"], {
    timeoutMs: VERSION_TIMEOUT_MS,
    signal,
  });
  // A binary that would not execute is an environment failure, not an old CLI;
  // only a successfully read version can prove the meter schema is missing.
  if (!version.ok) return { snapshot: errorSnapshot(nowMs), terminal: false };
  if (!museVersionSupportsUsage(`${version.stdout}\n${version.stderr}`)) {
    return { snapshot: unsupported(nowMs), terminal: false };
  }
  const usage = await deps.run(target, ["usage", "--json"], {
    timeoutMs: USAGE_TIMEOUT_MS,
    signal,
  });
  // Known account states come first: an unsigned-in CLI exits non-zero with an
  // empty stdout, so a "no output" transient check would mask the real state.
  if (looksSignedOut(usage)) return { snapshot: authMissing(nowMs), terminal: false };
  if (usage.ok) {
    const snapshot = parseMuseUsageJson(usage.stdout, nowMs);
    // A successful read is authoritative even when it reports no plan.
    return { snapshot, terminal: snapshot.status === "ok" };
  }
  // An older host rejects the subcommand outright; that is not an outage.
  if (/unknown|unrecognized|unexpected/i.test(`${usage.stderr}\n${usage.stdout}`)) {
    return { snapshot: unsupported(nowMs), terminal: false };
  }
  return { snapshot: errorSnapshot(nowMs), terminal: false };
}

async function resolveNativeTarget(deps: MuseUsageDeps): Promise<MuseUsageTarget | undefined> {
  const executable = await deps.resolveNativeExecutable();
  if (!executable) return undefined;
  // The official Windows shim forwards through PowerShell; follow its marker.
  const resolved =
    process.platform === "win32" ? await resolveMuseWindowsExecutable(executable) : executable;
  return {
    executable: resolved,
    location:
      process.platform === "win32"
        ? { kind: "windows", path: homedir() }
        : { kind: "posix", path: homedir() },
  };
}

/**
 * Read quota from the native CLI, falling back to a live WSL distro only when
 * the native install is missing, too old, or signed out. A transient native
 * failure never masquerades as "the user is signed out elsewhere".
 */
export async function collectMuseCliUsage(
  nowMs: number,
  deps: MuseUsageDeps,
  signal?: AbortSignal,
): Promise<UsageSnapshot> {
  signal?.throwIfAborted();
  const native = await resolveNativeTarget(deps);
  let fallback: UsageSnapshot | undefined = native ? undefined : unsupported(nowMs);
  if (native) {
    const nativeOutcome = await readCliOutcome(native, nowMs, deps, signal);
    if (nativeOutcome.terminal) return nativeOutcome.snapshot;
    // An execution failure is a transient native fault; falling into another
    // environment would report a different agent's account as this one's quota.
    if (nativeOutcome.snapshot.status === "error") return nativeOutcome.snapshot;
    fallback = nativeOutcome.snapshot;
  }
  // A signed-out distro does not mean the next live distro is; only an account
  // that actually answered, or an outage, ends the search. Distros are ordered
  // deterministically so the same live set always probes (and reports) alike.
  for (const distro of [...new Set(deps.activeWslDistros())].sort()) {
    signal?.throwIfAborted();
    const executable = await deps.resolveWslExecutable(distro);
    if (!executable) continue;
    const outcome = await readCliOutcome(
      {
        executable,
        location: {
          kind: "wsl",
          distro,
          linuxPath: WSL_USAGE_CWD,
          uncPath: toWslUncPath(distro, ""),
        },
      },
      nowMs,
      deps,
      signal,
    );
    if (outcome.snapshot.status === "ok") return outcome.snapshot;
    if (outcome.snapshot.status === "error") return outcome.snapshot;
    // Keep an auth-missing answer so "signed out" survives when nothing answers.
    if (outcome.snapshot.status === "auth-missing") fallback = outcome.snapshot;
  }
  return fallback ?? unsupported(nowMs);
}

/** Production dependencies: real CLI discovery, login-shell probes, no logs. */
export function createMuseUsageDeps(options: {
  activeWslDistros: () => readonly string[];
}): MuseUsageDeps {
  return {
    resolveNativeExecutable: () => resolveExecutablePathAsync("muse"),
    activeWslDistros: options.activeWslDistros,
    resolveWslExecutable: async (distro) => {
      const [result] = await batchWslCommandsAsync(distro, ["command -v muse"]);
      const candidate = result?.ok ? result.stdout.trim() : "";
      return candidate && !isWslInteropBinaryPath(candidate) ? candidate : undefined;
    },
    // Metadata only: `parseMuseAccountIdentity` never touches credential values.
    readCliAccountIdentity: async () =>
      parseMuseAccountIdentity(await readFile(nativeMuseAuthPath(), "utf8").catch(() => undefined)),
    readWslAccountIdentity: async (distro) => {
      const [result] = await batchWslCommandsAsync(distro, [
        `cat "${WSL_MUSE_AUTH_PATH}" 2>/dev/null || true`,
      ]);
      return parseMuseAccountIdentity(result?.ok ? result.stdout : undefined);
    },
    run: (target, args, runOptions) =>
      readAgentCommandOutput(target.location, target.executable, args, {
        timeoutMs: runOptions.timeoutMs,
        env: MUSE_DISABLE_AUTO_UPDATE_ENV,
        ...(target.location.kind === "wsl"
          ? { wslLinuxCwd: WSL_USAGE_CWD }
          : { posixCwd: homedir() }),
        ...(runOptions.signal ? { signal: runOptions.signal } : {}),
      }),
  };
}
