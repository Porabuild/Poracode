import type { InlineImagePath } from "@/shared/inlineImagePayload";
import { getProfileConnection, registerBeforeDatabaseClose } from "@/host/db/profileConnection";
import { runtimeHistoryRevision } from "@/host/db/runtimeHistoryRevision";
import { addRuntimeItemCommitListener } from "@/host/db/runtimeItemCommitListeners";
import type { ResolvedRefImage } from "./imageRefProjection";

/**
 * Bounded in-memory cache of decoded host-held image bytes.
 *
 * Resolving a reference otherwise re-reads the item row, JSON-parses the
 * whole payload, and base64-decodes it on every request — work the client
 * repeats whenever its own bounded blob cache evicts (thread switches,
 * scroll churn). This cache sits behind the exact same admission gate as
 * the committed read it accelerates, and its correctness rests on three
 * invalidation channels, all required:
 *
 * - Ordinary payload writes: the writer's post-commit listener
 *   (`notifyRuntimeItemsCommitted`) drops the written items. Entries are
 *   only ever served while `canReadCommittedRuntimeItem` holds, and a
 *   queued-but-uncommitted write disables that gate, so a stale entry can
 *   never outlive the commit that replaces it.
 * - Wholesale mutations (replace/truncate/reset/delete): entries carry the
 *   thread's `runtimeHistoryRevision` and a mismatch is a miss.
 * - Database close/reopen in one process: entries carry the SQLite handle
 *   identity; a different handle clears the cache. Revisions are also keyed
 *   by handle, so a fresh database's revision 0 can never alias a previous
 *   database's entries.
 */
export const IMAGE_BYTES_CACHE_MAX_ENTRIES = 64;
export const IMAGE_BYTES_CACHE_MAX_BYTES = 24 * 1024 * 1024;
export const IMAGE_BYTES_CACHE_IDLE_TTL_MS = 2 * 60_000;

export interface ImageBytesCacheOptions {
  readonly idleTtlMs?: number;
  readonly sweepIntervalMs?: number;
  readonly now?: () => number;
}

interface ImageBytesCacheEntry {
  readonly threadId: string;
  readonly itemId: string;
  readonly mime: string;
  readonly data: Buffer;
  readonly revision: number;
  readonly connection: object;
  lastAccessedAt: number;
}

type ConnectionToken = object | null;

export class ImageBytesCache {
  private readonly entries = new Map<string, ImageBytesCacheEntry>();
  private totalBytes = 0;
  private readonly idleTtlMs: number;
  private readonly sweepIntervalMs: number;
  private readonly now: () => number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly maxEntries: number = IMAGE_BYTES_CACHE_MAX_ENTRIES,
    private readonly maxBytes: number = IMAGE_BYTES_CACHE_MAX_BYTES,
    private readonly revisionFor: (threadId: string) => number = runtimeHistoryRevision,
    private readonly connectionFor: () => ConnectionToken = currentConnection,
    options: ImageBytesCacheOptions = {},
  ) {
    this.idleTtlMs = options.idleTtlMs ?? IMAGE_BYTES_CACHE_IDLE_TTL_MS;
    const defaultSweepMs =
      this.idleTtlMs > 0 ? Math.max(5_000, Math.min(30_000, Math.floor(this.idleTtlMs / 2))) : 0;
    this.sweepIntervalMs = options.sweepIntervalMs ?? defaultSweepMs;
    this.now = options.now ?? Date.now;
  }

  get(threadId: string, itemId: string, path: InlineImagePath): ResolvedRefImage | null {
    const connection = this.connectionFor();
    if (!connection) return null;
    const key = cacheKey(threadId, itemId, path);
    const entry = this.entries.get(key);
    if (!entry) return null;
    const now = this.now();
    if (
      this.isExpired(entry, now) ||
      entry.connection !== connection ||
      entry.revision !== this.revisionFor(threadId)
    ) {
      this.deleteKey(key);
      return null;
    }
    // LRU touch.
    entry.lastAccessedAt = now;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { mime: entry.mime, data: entry.data };
  }

  put(threadId: string, itemId: string, path: InlineImagePath, image: ResolvedRefImage): void {
    const now = this.now();
    this.evictExpired(now);
    if (image.data.byteLength > this.maxBytes || this.maxEntries <= 0) return;
    const connection = this.connectionFor();
    if (!connection) return;
    const key = cacheKey(threadId, itemId, path);
    this.deleteKey(key);
    this.entries.set(key, {
      threadId,
      itemId,
      mime: image.mime,
      data: image.data,
      revision: this.revisionFor(threadId),
      connection,
      lastAccessedAt: now,
    });
    this.totalBytes += image.data.byteLength;
    this.trim();
    this.ensureSweepTimer();
  }

  /** Evict idle-expired entries immediately and stop the sweep timer when empty. */
  evictExpired(now = this.now()): number {
    if (this.idleTtlMs <= 0 || this.entries.size === 0) return 0;
    let evicted = 0;
    for (const [key, entry] of this.entries) {
      if (this.isExpired(entry, now)) {
        this.deleteKey(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  /** Post-commit invalidation from the writer's listener notification. */
  invalidate(threadId: string, itemIds: ReadonlySet<string> | "all"): void {
    for (const [key, entry] of this.entries) {
      if (entry.threadId !== threadId) continue;
      if (itemIds === "all" || itemIds.has(entry.itemId)) this.deleteKey(key);
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
    this.stopSweepTimer();
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  private isExpired(entry: ImageBytesCacheEntry, now: number): boolean {
    return this.idleTtlMs > 0 && now - entry.lastAccessedAt >= this.idleTtlMs;
  }

  private ensureSweepTimer(): void {
    if (
      this.sweepTimer ||
      this.idleTtlMs <= 0 ||
      this.sweepIntervalMs <= 0 ||
      this.entries.size === 0
    ) {
      return;
    }
    this.sweepTimer = setInterval(() => {
      this.evictExpired();
    }, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  private stopSweepTimer(): void {
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  private deleteKey(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.totalBytes -= entry.data.byteLength;
    if (this.entries.size === 0) {
      this.stopSweepTimer();
    }
  }

  private trim(): void {
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.deleteKey(oldest);
    }
  }
}

function cacheKey(threadId: string, itemId: string, path: InlineImagePath): string {
  return `${threadId}\u0000${itemId}\u0000${JSON.stringify(path)}`;
}

function currentConnection(): ConnectionToken {
  try {
    return getProfileConnection();
  } catch {
    return null;
  }
}

const shared = new ImageBytesCache();
let listenerRegistered = false;
let commitGeneration = 0;

/** A read submitted before a commit must never refill an invalidated entry. */
export function pinImageRead(threadId: string) {
  sharedCache();
  const connection = currentConnection();
  const generation = commitGeneration;
  const revision = connection && runtimeHistoryRevision(threadId);
  return () =>
    connection === currentConnection() &&
    generation === commitGeneration &&
    revision === (connection && runtimeHistoryRevision(threadId));
}

function sharedCache(): ImageBytesCache {
  if (!listenerRegistered) {
    listenerRegistered = true;
    addRuntimeItemCommitListener((threadId, itemIds) => {
      commitGeneration++;
      shared.invalidate(threadId, itemIds);
    });
    registerBeforeDatabaseClose(() => shared.clear());
  }
  return shared;
}

export function getCachedImageBytes(
  threadId: string,
  itemId: string,
  path: InlineImagePath,
): ResolvedRefImage | null {
  return sharedCache().get(threadId, itemId, path);
}

export function putCachedImageBytes(
  threadId: string,
  itemId: string,
  path: InlineImagePath,
  image: ResolvedRefImage,
): void {
  sharedCache().put(threadId, itemId, path, image);
}

/** Exposed for tests. */
export function clearImageBytesCache(): void {
  shared.clear();
}
