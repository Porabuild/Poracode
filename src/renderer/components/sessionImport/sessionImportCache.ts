import type { ImportSessionFacets, ImportableSession } from "@/shared/contracts";

/**
 * Bounded per-host in-memory cache for the latest unfiltered session import
 * listing. Lets returning to Settings → Import paint immediately while a fresh
 * scan runs in the background, and lets non-truncated hosts filter locally
 * without extra RPC round-trips.
 */
export interface CachedSessionImportListing {
  sessions: ImportableSession[];
  facets: ImportSessionFacets;
  truncated: boolean;
}

const MAX_CACHED_HOSTS = 16;
const cache = new Map<string, CachedSessionImportListing>();

export function getCachedSessionImportListing(
  cacheKey: string,
): CachedSessionImportListing | undefined {
  const entry = cache.get(cacheKey);
  if (!entry) return undefined;
  // Refresh LRU order.
  cache.delete(cacheKey);
  cache.set(cacheKey, entry);
  return entry;
}

export function setCachedSessionImportListing(
  cacheKey: string,
  entry: CachedSessionImportListing,
): void {
  cache.delete(cacheKey);
  cache.set(cacheKey, entry);
  while (cache.size > MAX_CACHED_HOSTS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function clearSessionImportCache(): void {
  cache.clear();
}
