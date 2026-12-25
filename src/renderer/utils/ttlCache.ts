export interface TtlCacheEntry<T> {
  value: T;
  storedAt: number;
}

/** Last known answers kept at module scope, so they outlive the component that asked. */
export type TtlCache<T> = Map<string, TtlCacheEntry<T>>;

export function readTtlCache<T>(cache: TtlCache<T>, key: string, ttlMs: number): T | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.storedAt > ttlMs) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

export function writeTtlCache<T>(cache: TtlCache<T>, key: string, value: T): void {
  cache.set(key, { value, storedAt: Date.now() });
}
