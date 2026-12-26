import { useSyncExternalStore } from "react";
import type {
  PluginArtworkTarget,
  PluginCatalogPayload,
  PluginCatalogResult,
} from "@/shared/contracts/pluginCatalog";

const MAX_CACHE_ENTRIES = 512;
const MAX_CONCURRENT_REQUESTS = 6;

const artworkCache = new Map<string, string | null>();
const inFlight = new Map<string, Promise<string | null>>();
const listeners = new Set<() => void>();
let cacheGeneration = 0;

type QueueItem = {
  run: () => void;
};
const pendingQueue: QueueItem[] = [];
let activeRequests = 0;

function pumpQueue(): void {
  while (activeRequests < MAX_CONCURRENT_REQUESTS && pendingQueue.length > 0) {
    const next = pendingQueue.shift();
    if (!next) break;
    activeRequests++;
    next.run();
  }
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    pendingQueue.push({
      run: () => {
        void task()
          .then(resolve, reject)
          .finally(() => {
            activeRequests = Math.max(0, activeRequests - 1);
            pumpQueue();
          });
      },
    });
    pumpQueue();
  });
}

function writeCache(key: string, value: string | null): void {
  if (artworkCache.has(key)) {
    artworkCache.delete(key);
  } else if (artworkCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = artworkCache.keys().next().value;
    if (oldest !== undefined) artworkCache.delete(oldest);
  }
  artworkCache.set(key, value);
}

function subscribeCacheGeneration(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getCacheGeneration(): number {
  return cacheGeneration;
}

/** Reactive epoch bumped whenever `clearPluginArtworkCache()` runs. */
export function usePluginArtworkGeneration(): number {
  return useSyncExternalStore(subscribeCacheGeneration, getCacheGeneration, getCacheGeneration);
}

/** Synchronous lookup: returns `string` (PNG data URL), `null` (confirmed absent), or `undefined` (not yet fetched). */
export function getCachedPluginArtwork(cacheKey: string): string | null | undefined {
  return artworkCache.get(cacheKey);
}

/** Marks a cached artwork URL invalid (e.g. if an `<img>` fails to decode). */
export function invalidatePluginArtworkEntry(cacheKey: string): void {
  writeCache(cacheKey, null);
}

/** Drops all cached renderer artwork (called when catalogs refresh or packages change). */
export function clearPluginArtworkCache(): void {
  cacheGeneration += 1;
  artworkCache.clear();
  inFlight.clear();
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Fetches plugin artwork with bounded concurrency and in-flight deduplication.
 * Identical concurrent requests share one IPC call and populate the bounded cache.
 */
export function loadPluginArtwork(
  cacheKey: string,
  target: PluginArtworkTarget,
  pluginCatalog: (payload: PluginCatalogPayload) => Promise<PluginCatalogResult>,
): Promise<string | null> {
  if (artworkCache.has(cacheKey)) {
    return Promise.resolve(artworkCache.get(cacheKey) ?? null);
  }
  const existing = inFlight.get(cacheKey);
  if (existing) return existing;

  const requestGeneration = cacheGeneration;
  const promise = enqueue(async () => {
    try {
      const result = await pluginCatalog({
        action: "artwork",
        version: 1,
        target,
      });
      const dataUrl = result.artwork?.dataUrl;
      const valid = dataUrl?.startsWith("data:image/png;base64,") ? dataUrl : null;
      if (requestGeneration === cacheGeneration) {
        writeCache(cacheKey, valid);
      }
      return valid;
    } catch {
      /* Older hosts reject the optional artwork action; keep local fallback. */
      return null;
    }
  }).finally(() => {
    if (inFlight.get(cacheKey) === promise) {
      inFlight.delete(cacheKey);
    }
  });

  inFlight.set(cacheKey, promise);
  return promise;
}
