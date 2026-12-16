import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectLocation } from "@/shared/contracts";
import type { ProviderTransportProcess } from "@/shared/native/providerTransportClient";
import { nativeMuseDataHome } from "../paths";
import { buildMuseServeArgs } from "./argv";
import { MuseMspClient, spawnMuseServeHost } from "./client";
import {
  isTestedCompatibleMspSchema,
  MSP_SCHEMA_VERSION,
  MSP_TESTED_COMPATIBLE_SCHEMAS,
  parseMspModelListResult,
} from "./protocol";

export interface MuseProbedCatalogModel {
  id: string;
  label: string;
  contextLimit: number | null;
  isDefault: boolean;
  efforts?: string[];
  defaultEffort?: string;
}

export interface MuseProbedCatalog {
  models: MuseProbedCatalogModel[];
  source: string;
  providerId: string;
  profileId: string | null;
  sessionMcpSupported?: boolean;
  /** Exact catalog id for Muse's native read-only posture when this host admits it. */
  readOnlyPermissionProfile?: string;
}

export interface ProbeMuseModelCatalogOptions {
  executablePath: string;
  probeEnv?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  clientName?: string;
  clientVersion?: string;
  /**
   * Pause between `model/list` snapshots while the host's provider catalog
   * finishes loading. Muse first answers from its on-disk catalog cache, then
   * swaps in the network catalog. v1 has no catalog subscription, so one
   * immediate list can lock Settings onto the old rows. Tests set `0`.
   */
  settleMs?: number;
  /**
   * How long to keep re-reading `model/list` for the host's background
   * catalog refresh when the first snapshot has not changed. Tests shrink it.
   */
  refreshWindowMs?: number;
  /**
   * Upper bound for waiting when the refresh window passed with no change and
   * Muse has not yet rewritten its catalog cache (a slow cold-start fetch).
   * Always clamped to the probe timeout. Tests shrink it.
   */
  extendedRefreshWindowMs?: number;
  /**
   * Muse's catalog cache directory, watched only as a "refresh finished"
   * signal. `undefined` resolves the native default; `null` disables the
   * signal (WSL hosts, tests).
   */
  catalogCacheDir?: string | null;
  /** Seam for tests — defaults to spawning a real `muse serve` host. */
  spawnHost?: typeof spawnMuseServeHost;
}

const MUSE_CATALOG_SETTLE_MS = 200;
/**
 * Muse 1.4.x answers `model/list` from its cached catalog at once and swaps in
 * the network catalog ~0.6–1.1s after `initialize` (1.0.3 took ~250ms). MSP v1
 * has no catalog subscription or refresh method, so the probe holds the host
 * open long enough for that refresh; ending earlier also aborts Muse's cache
 * rewrite, which left the picker stale until a long-lived Muse run refreshed it.
 */
const MUSE_CATALOG_REFRESH_WINDOW_MS = 3_000;
/** A cold start (first run of an updated binary, busy startup sweep) can take longer. */
const MUSE_CATALOG_EXTENDED_REFRESH_WINDOW_MS = 6_000;
/** Probe time kept back for `permissionProfile/list` (2s timeout) after the catalog. */
const MUSE_PROBE_TAIL_RESERVE_MS = 2_500;

/**
 * Muse rewrites its provider catalog cache (`<data>/model-catalog/*.json`)
 * after every completed refresh, even when nothing changed. The layout is
 * Muse-internal, so it is only a hint for how long to wait, never a model source.
 */
function museCatalogCacheDir(location: ProjectLocation): string | null {
  return location.kind === "wsl" ? null : join(nativeMuseDataHome(), "model-catalog");
}

async function museCatalogCacheWrittenSince(dir: string, sinceMs: number): Promise<boolean> {
  // Floor to the second so coarse filesystem timestamps still count.
  const threshold = Math.floor(sinceMs / 1_000) * 1_000;
  try {
    for (const name of await readdir(dir)) {
      if (!name.endsWith(".json")) continue;
      const info = await stat(join(dir, name)).catch(() => undefined);
      if (info && info.mtimeMs >= threshold) return true;
    }
  } catch {
    // No cache directory yet: no signal, keep the time-based behavior.
  }
  return false;
}

function museCatalogKey(catalog: MuseProbedCatalog): string {
  return JSON.stringify(catalog.models);
}

function parseMuseCatalog(result: Record<string, unknown>): MuseProbedCatalog {
  const parsed = parseMspModelListResult(result);
  return {
    models: parsed.models.map((model) => ({
      id: model.modelId,
      label: model.displayLabel,
      contextLimit: model.contextLimit,
      isDefault: model.isDefault,
      ...(model.efforts ? { efforts: model.efforts } : {}),
      ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
    })),
    source: parsed.source,
    providerId: parsed.providerId,
    profileId: parsed.profileId,
  };
}

async function delayMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  if (ms <= 0) {
    // Still yield a macrotask so a zero-delay polling loop cannot starve timers.
    await new Promise<void>((resolve) => setImmediate(resolve));
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") timer.unref();
    if (!signal) return;
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Read the catalog id exactly; the `:read-only` spelling is host-owned wire data. */
async function probeReadOnlyPermissionProfile(client: MuseMspClient): Promise<string | undefined> {
  try {
    const result = await client.request("permissionProfile/list", {}, 2_000);
    const profiles = Array.isArray(result["profiles"]) ? result["profiles"] : [];
    for (const raw of profiles) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const row = raw as Record<string, unknown>;
      const id = row["profileId"];
      if (typeof id !== "string") continue;
      // The ephemeral probe host marks every profile unavailable (`ephemeralFixed`);
      // presence in its catalog is still proof that this binary speaks the profile API.
      if (id === ":read-only" || id === "read-only") return id;
    }
  } catch {
    // Older hosts omit the experimental profile API; detection simply hides the preset.
  }
  return undefined;
}

/**
 * Re-read `model/list` while the host refreshes its cached catalog. A changed
 * snapshot is returned once it holds for one interval. An unchanged one is
 * re-read until the refresh window ends, then, if Muse has not rewritten its
 * catalog cache yet, until the refresh lands or the extended window ends.
 * Empty first catalogs return immediately so unauthenticated hosts still fall
 * through to the static picker; a transient empty snapshot later is ignored.
 */
async function readSettledMuseCatalog(
  client: MuseMspClient,
  options: {
    settleMs: number;
    refreshWindowMs: number;
    extendedRefreshWindowMs: number;
    /** Epoch ms by which the whole catalog read must finish. */
    budgetDeadline: number;
    refreshLanded?: () => Promise<boolean>;
    signal?: AbortSignal;
  },
): Promise<MuseProbedCatalog> {
  const list = async () => parseMuseCatalog(await client.request("model/list"));
  const first = await list();
  if (first.models.length === 0 || options.signal?.aborted) return first;

  const firstKey = museCatalogKey(first);
  let current = first;
  const startedAt = Date.now();
  const hardDeadline = Math.min(
    options.budgetDeadline,
    startedAt + Math.max(options.refreshWindowMs, options.extendedRefreshWindowMs),
  );
  let deadline = Math.min(startedAt + options.refreshWindowMs, hardDeadline);
  let phase: "window" | "extended" | "landed" = "window";
  for (;;) {
    if (options.signal?.aborted) return current;
    if (Date.now() >= deadline) {
      const unchanged = museCatalogKey(current) === firstKey;
      // Only a live provider catalog refreshes; bundled/config rows never land.
      const refreshable = first.source === "providerCatalog" && options.refreshLanded;
      if (phase !== "window" || !unchanged || !refreshable) break;
      if (Date.now() >= hardDeadline || (await refreshable())) break;
      phase = "extended";
      deadline = hardDeadline;
    }
    await delayMs(options.settleMs, options.signal);
    if (options.signal?.aborted) return current;
    const next = await list();
    if (next.models.length === 0) continue;
    if (museCatalogKey(next) !== museCatalogKey(current)) {
      current = next;
      continue;
    }
    // The host swapped in its refreshed catalog and it held for one interval.
    if (museCatalogKey(current) !== firstKey) return current;
    if (phase === "extended" && options.refreshLanded && (await options.refreshLanded())) {
      // The cache write can precede the in-memory swap; read a little longer.
      phase = "landed";
      deadline = Math.min(hardDeadline, Date.now() + 2 * Math.max(options.settleMs, 50));
    }
  }
  return current;
}

/**
 * Ask a throwaway `muse serve --no-session-log` host for its `model/list`
 * catalog: the only installed-binary source for the models the host will
 * accept in `session/setModel`. This is a host snapshot, which can come from
 * its persisted catalog without a network refresh. Unauthenticated hosts may
 * answer with bundled rows; failures (spawn error, timeout, abort) resolve to
 * `undefined` so detection falls back to the static list. Never touches
 * auth; Poracode writes nothing, though the host may refresh Muse's own
 * catalog cache while it runs.
 */
export async function probeMuseModelCatalog(
  location: ProjectLocation,
  options: ProbeMuseModelCatalogOptions,
): Promise<MuseProbedCatalog | undefined> {
  const tag = "[muse-probe]";
  if (options.signal?.aborted) return undefined;
  const timeoutMs = options.timeoutMs ?? 8_000;
  let child: ProviderTransportProcess | undefined;
  let client: MuseMspClient | undefined;
  let timeout: NodeJS.Timeout | undefined;
  let abortProbe: (() => void) | undefined;

  const stop = () => {
    child?.kill("SIGTERM");
  };

  try {
    const hostStartedAt = Date.now();
    const spawned = await (options.spawnHost ?? spawnMuseServeHost)(location, {
      executablePath: options.executablePath,
      ...(options.probeEnv ? { extraEnv: options.probeEnv } : {}),
      serveArgs: buildMuseServeArgs(undefined, { noSessionLog: true }),
      label: tag,
    });
    child = spawned.child;
    client = new MuseMspClient(spawned.transport);
    const runStartedAt = Date.now();
    const cacheDir =
      options.catalogCacheDir === undefined
        ? museCatalogCacheDir(location)
        : options.catalogCacheDir;

    const run = (async (): Promise<MuseProbedCatalog> => {
      const init = await client!.initialize(
        options.clientName ?? "poracode_probe",
        options.clientVersion ?? "1.0.0",
        ["sessionMcp"],
        { experimentalApi: true },
      );
      // A fingerprint mismatch is advisory for a reviewed same-epoch schema,
      // but unknown versions/fingerprints/epochs still warn and never block
      // model discovery.
      if (!isTestedCompatibleMspSchema(init.schema)) {
        const epoch = init.schema.compatibilityEpoch;
        const epochDetail = epoch === undefined ? "" : ` epoch ${epoch}`;
        console.warn(
          `${tag} MSP schema drift: host reports version ${init.schema.version} ` +
            `fingerprint ${init.schema.fingerprint || "<none>"}${epochDetail}; ` +
            `known compatible version ${MSP_SCHEMA_VERSION} fingerprints are ` +
            `${MSP_TESTED_COMPATIBLE_SCHEMAS.map((entry) => entry.fingerprint).join(", ")}.`,
        );
      }
      const catalog = await readSettledMuseCatalog(client!, {
        ...(options.signal ? { signal: options.signal } : {}),
        settleMs: options.settleMs ?? MUSE_CATALOG_SETTLE_MS,
        refreshWindowMs: options.refreshWindowMs ?? MUSE_CATALOG_REFRESH_WINDOW_MS,
        extendedRefreshWindowMs:
          options.extendedRefreshWindowMs ?? MUSE_CATALOG_EXTENDED_REFRESH_WINDOW_MS,
        budgetDeadline: runStartedAt + timeoutMs - MUSE_PROBE_TAIL_RESERVE_MS,
        ...(cacheDir
          ? { refreshLanded: () => museCatalogCacheWrittenSince(cacheDir, hostStartedAt) }
          : {}),
      });
      const readOnlyPermissionProfile = await probeReadOnlyPermissionProfile(client!);
      return {
        ...catalog,
        sessionMcpSupported: init.grantedCapabilities.includes("sessionMcp"),
        ...(readOnlyPermissionProfile ? { readOnlyPermissionProfile } : {}),
      };
    })();

    const abortPromise = options.signal
      ? new Promise<never>((_, reject) => {
          abortProbe = () => {
            stop();
            reject(new Error("Muse model catalog probe aborted"));
          };
          options.signal!.addEventListener("abort", abortProbe, { once: true });
          if (options.signal!.aborted) abortProbe();
        })
      : undefined;

    return await Promise.race([
      run,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          stop();
          reject(new Error("Muse model catalog probe timed out"));
        }, timeoutMs);
        if (typeof timeout.unref === "function") timeout.unref();
      }),
      ...(abortPromise ? [abortPromise] : []),
    ]);
  } catch (error) {
    console.warn(
      `${tag} model catalog probe failed:`,
      error instanceof Error ? error.message : error,
    );
    return undefined;
  } finally {
    if (timeout) clearTimeout(timeout);
    if (abortProbe) options.signal?.removeEventListener("abort", abortProbe);
    client?.dispose();
    if (child && !child.killed) stop();
  }
}
