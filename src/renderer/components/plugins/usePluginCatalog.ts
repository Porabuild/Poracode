import { useEffect, useEffectEvent, useRef, useState } from "react";
import { readBridge } from "@/renderer/bridge";
import { usePlugins } from "@/renderer/state/pluginsStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import type { LoadedPlugin, ProjectLocation } from "@/shared/contracts";
import type { PluginCatalogPayload, PluginCatalogResult } from "@/shared/contracts/pluginCatalog";
import { clearPluginArtworkCache } from "./pluginArtworkCache";

export interface PluginCatalogTarget {
  catalogId: string;
  entryName: string;
}

export function catalogEntryKey(target: PluginCatalogTarget): string {
  return JSON.stringify([target.catalogId, target.entryName]);
}

export type PluginCatalogController = ReturnType<typeof usePluginCatalog>;

/** The host operations a catalog browser needs, independent of transport. */
export interface PluginCatalogHost {
  pluginCatalog(payload: PluginCatalogPayload): Promise<PluginCatalogResult>;
  installPlugin(plugin: LoadedPlugin): void | Promise<void>;
  uninstallPlugin(plugin: LoadedPlugin): void | Promise<void>;
  findPlugin(pluginName: string): LoadedPlugin | undefined;
  reloadPlugins(): Promise<void>;
}

const EMPTY_CATALOG_RESULT: PluginCatalogResult = { catalogs: [], installations: [] };
const MAX_CACHED_HOSTS = 8;
const catalogCacheByHost = new Map<string, PluginCatalogResult>();

function isPersistentCacheEnabled(): boolean {
  return import.meta.env.MODE !== "test";
}

function getCachedPluginCatalog(hostKey: string): PluginCatalogResult | undefined {
  return isPersistentCacheEnabled() ? catalogCacheByHost.get(hostKey) : undefined;
}

function setCachedPluginCatalog(hostKey: string, value: PluginCatalogResult): void {
  if (!isPersistentCacheEnabled()) return;
  if (catalogCacheByHost.has(hostKey)) {
    catalogCacheByHost.delete(hostKey);
  } else if (catalogCacheByHost.size >= MAX_CACHED_HOSTS) {
    const oldest = catalogCacheByHost.keys().next().value;
    if (oldest !== undefined) catalogCacheByHost.delete(oldest);
  }
  catalogCacheByHost.set(hostKey, value);
}

/**
 * Merges a refreshed catalog response into the current snapshot so concurrent
 * per-catalog refreshes never regress a sibling catalog back to an older read.
 */
function mergeCatalogRefresh(
  current: PluginCatalogResult,
  incoming: PluginCatalogResult,
): PluginCatalogResult {
  const currentById = new Map(current.catalogs.map((catalog) => [catalog.id, catalog] as const));
  const catalogs = incoming.catalogs.map((catalog) => {
    const existing = currentById.get(catalog.id);
    return existing && existing.refreshedAt > catalog.refreshedAt ? existing : catalog;
  });
  return {
    ...incoming,
    catalogs,
  };
}

async function refreshUnloadedCatalogs(
  result: PluginCatalogResult,
  mergeUpdate: (value: PluginCatalogResult) => void,
  active: () => boolean,
  pluginCatalog: PluginCatalogHost["pluginCatalog"],
): Promise<{ failed: boolean; anyRefreshed: boolean }> {
  const unloaded = result.catalogs.filter((item) => item.refreshedAt === 0);
  if (unloaded.length === 0) return { failed: false, anyRefreshed: false };
  let failed = false;
  let anyRefreshed = false;
  const settled = await Promise.allSettled(
    unloaded.map(async (catalog) => {
      if (!active()) return undefined;
      const value = await pluginCatalog({ action: "refresh", catalogId: catalog.id });
      if (active()) {
        anyRefreshed = true;
        mergeUpdate(value);
      }
      return value;
    }),
  );
  for (const outcome of settled) {
    if (outcome.status === "rejected") failed = true;
  }
  return { failed, anyRefreshed };
}

/** Delays showing a loading indicator so fast IPC responses never flash spinners. */
export function useDelayedLoading(active: boolean, delayMs = 200): boolean {
  const [ready, setReady] = useState(false);
  const [prevActive, setPrevActive] = useState(active);
  if (prevActive !== active) {
    setPrevActive(active);
    if (!active) setReady(false);
  }
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setReady(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs]);
  return active && ready;
}

/**
 * Marketplace state for one host. `hostKey` names the machine so switching
 * hosts reloads the catalog and clears any reviewed package.
 */
export function usePluginCatalog(
  projectLocation?: ProjectLocation,
  host?: PluginCatalogHost,
  hostKey = "local",
) {
  const initialCached = getCachedPluginCatalog(hostKey);
  const [result, setResult] = useState<PluginCatalogResult>(initialCached ?? EMPTY_CATALOG_RESULT);
  const [busy, setBusy] = useState(initialCached === undefined);
  const busyRef = useRef(initialCached === undefined);
  const epochRef = useRef(0);
  const [error, setError] = useState(false);
  const [review, setReview] = useState<{
    target: PluginCatalogTarget;
    inspection: NonNullable<PluginCatalogResult["inspection"]>;
  }>();

  const activeHost: PluginCatalogHost = host ?? {
    pluginCatalog: (payload: PluginCatalogPayload) => readBridge().pluginCatalog(payload),
    installPlugin: (plugin: LoadedPlugin) => useSharedSettings.getState().installPlugin(plugin),
    uninstallPlugin: (plugin: LoadedPlugin) => useSharedSettings.getState().uninstallPlugin(plugin),
    findPlugin: (pluginName: string) =>
      Object.values(usePlugins.getState().pluginsByScope)
        .flat()
        .find((plugin) => plugin.source === "user" && plugin.name === pluginName),
    reloadPlugins: () =>
      usePlugins.getState().load({ rescan: true, ...(projectLocation ? { projectLocation } : {}) }),
  };

  const commitResult = (targetHostKey: string, value: PluginCatalogResult) => {
    setCachedPluginCatalog(targetHostKey, value);
    setResult(value);
  };

  const commitMergedResult = (targetHostKey: string, incoming: PluginCatalogResult) => {
    setResult((current) => {
      const merged = mergeCatalogRefresh(current, incoming);
      setCachedPluginCatalog(targetHostKey, merged);
      return merged;
    });
  };

  const loadInitial = useEffectEvent((epoch: number, targetHostKey: string) => {
    const isCurrent = () => epochRef.current === epoch;
    const source = activeHost;
    const cached = getCachedPluginCatalog(targetHostKey);
    const hasWarmCache = cached !== undefined;
    setBusy(!hasWarmCache);
    busyRef.current = !hasWarmCache;
    setResult(cached ?? EMPTY_CATALOG_RESULT);
    setReview(undefined);
    setError(false);
    void source
      .pluginCatalog({ action: "list" })
      .then(
        async (value) => {
          if (!isCurrent()) return;
          commitResult(targetHostKey, value);
          const hasUnloaded = value.catalogs.some((item) => item.refreshedAt === 0);
          if (hasUnloaded) {
            busyRef.current = true;
            setBusy(true);
          }
          const { failed, anyRefreshed } = await refreshUnloadedCatalogs(
            value,
            (updated) => commitMergedResult(targetHostKey, updated),
            isCurrent,
            source.pluginCatalog,
          );
          if (isCurrent()) {
            if (anyRefreshed) clearPluginArtworkCache();
            setError(failed);
          }
        },
        () => {
          if (isCurrent()) setError(true);
        },
      )
      .finally(() => {
        if (isCurrent()) {
          busyRef.current = false;
          setBusy(false);
        }
      });
  });

  useEffect(() => {
    const epoch = ++epochRef.current;
    loadInitial(epoch, hostKey);
    return () => {
      epochRef.current += 1;
    };
  }, [hostKey]);

  const run = async (payload: PluginCatalogPayload): Promise<PluginCatalogResult | undefined> => {
    if (busyRef.current) return;
    // Advance epoch so any background warm-cache `loadInitial` in flight cannot
    // overwrite this explicit mutation's result, error, or busy state.
    const epoch = ++epochRef.current;
    const targetHostKey = hostKey;
    const isCurrent = () => epochRef.current === epoch;
    busyRef.current = true;
    setBusy(true);
    setError(false);
    if (payload.action !== "install" && payload.action !== "update") setReview(undefined);
    try {
      const source = activeHost;
      const removed =
        payload.action === "remove-package" ? source.findPlugin(payload.pluginName) : undefined;
      const value = await source.pluginCatalog(payload);
      if (!isCurrent()) return undefined;
      if (
        payload.action === "refresh" ||
        payload.action === "add" ||
        payload.action === "remove-source" ||
        payload.action === "install" ||
        payload.action === "update" ||
        payload.action === "remove-package"
      ) {
        clearPluginArtworkCache();
      }
      commitResult(targetHostKey, value);
      setReview(undefined);
      if (payload.action === "inspect" && value.inspection) {
        setReview({
          target: { catalogId: payload.catalogId, entryName: payload.entryName },
          inspection: value.inspection,
        });
      }
      if (payload.action === "list") {
        const { failed, anyRefreshed } = await refreshUnloadedCatalogs(
          value,
          (updated) => commitMergedResult(targetHostKey, updated),
          isCurrent,
          source.pluginCatalog,
        );
        if (isCurrent()) {
          if (anyRefreshed) clearPluginArtworkCache();
          setError(failed);
        }
      }
      if ((payload.action === "install" || payload.action === "update") && value.inspection) {
        if (payload.action === "install") await source.installPlugin(value.inspection.plugin);
        if (isCurrent()) await source.reloadPlugins();
      }
      if (payload.action === "remove-package") {
        if (removed) await source.uninstallPlugin(removed);
        if (isCurrent()) await source.reloadPlugins();
      }
      return isCurrent() ? value : undefined;
    } catch {
      if (isCurrent()) setError(true);
      return undefined;
    } finally {
      if (isCurrent()) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  return { result, busy, error, review, clearReview: () => setReview(undefined), run };
}
