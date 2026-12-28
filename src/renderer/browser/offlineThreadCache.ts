import { remoteThreadSnapshotSchema, type RemoteThreadSnapshot } from "@/shared/remote";
import { normalizeInboundThreadSnapshotBody } from "@/shared/remote/clientBoundedReads";
import { stripVolatileSessionConfigOptions } from "@/renderer/state/volatileSessionConfigOptions";
import { mergeCachedThreadSnapshot, prependCachedRuntimePage } from "./offlineThreadHistoryWindow";

const DATABASE_NAME = "poracode-browser-cache";
const STORE_NAME = "threadSnapshots";
const CACHE_ACCESS_TIMEOUT_MS = 5_000;
const MAX_CACHED_THREAD_SNAPSHOTS = 20;
const MAX_CACHED_THREAD_SNAPSHOT_BYTES = 16 * 1024 * 1024;

interface CachedThreadSnapshot {
  readonly threadId: string;
  readonly snapshot: RemoteThreadSnapshot;
  readonly updatedAt: number;
  readonly bytes?: number;
}

const UPDATED_AT_INDEX = "updatedAt";

let databasePromise: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  databasePromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    // v2 adds the updatedAt prune index; a v1 store upgrades in place and
    // its cached rows keep working (WS6 P1-11b).
    const request = indexedDB.open(DATABASE_NAME, 2);
    let settled = false;
    const finish = (error: unknown, database?: IDBDatabase): void => {
      if (settled) {
        database?.close();
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(database!);
    };
    const timer = setTimeout(
      () => finish(new Error("Browser cache open timed out.")),
      CACHE_ACCESS_TIMEOUT_MS,
    );
    request.onblocked = () => finish(new Error("Browser cache upgrade is blocked."));
    request.onupgradeneeded = () => {
      if (settled) {
        request.transaction?.abort();
        return;
      }
      const store = request.result.objectStoreNames.contains(STORE_NAME)
        ? request.transaction!.objectStore(STORE_NAME)
        : request.result.createObjectStore(STORE_NAME, { keyPath: "threadId" });
      if (!store.indexNames.contains(UPDATED_AT_INDEX)) {
        store.createIndex(UPDATED_AT_INDEX, "updatedAt");
      }
    };
    request.onsuccess = () => {
      if (!settled) {
        request.result.onversionchange = () => {
          request.result.close();
          databasePromise = null;
        };
      }
      finish(null, request.result);
    };
    request.onerror = () => finish(request.error ?? new Error("Unable to open browser cache."));
  }).catch((error: unknown) => {
    databasePromise = null;
    throw error;
  });
  return databasePromise;
}

/**
 * `sessionConfigOptions` is live runtime metadata owned by a session
 * incarnation (see `stripVolatileSessionConfigOptions`): the host cannot
 * redeliver it from storage, so a cached transcript must never carry it across
 * reloads or into an offline hydrate, where it would present stale composer
 * controls for a session that no longer exists. Cached rows are stripped on
 * BOTH sides: writes never persist the key, and reads normalize it away from
 * rows already written before the write-side strip. A clean snapshot is
 * returned as-is; a contaminated one is cloned, never mutated, so the
 * caller's live snapshot keeps its event-delivered inventory.
 */
function stripVolatileSessionConfigOptionsFromSnapshot(
  snapshot: RemoteThreadSnapshot,
): RemoteThreadSnapshot {
  // Cache values are validated by the hydration reader after this boundary.
  // Leave malformed envelopes to that validator instead of throwing inside
  // the IndexedDB success callback and waiting for the read timeout.
  if (
    typeof snapshot !== "object" ||
    snapshot === null ||
    typeof snapshot.thread !== "object" ||
    snapshot.thread === null
  )
    return snapshot;
  const thread = stripVolatileSessionConfigOptions(snapshot.thread);
  return thread === snapshot.thread ? snapshot : { ...snapshot, thread };
}

export async function cacheBrowserThreadSnapshot(snapshot: RemoteThreadSnapshot): Promise<void> {
  await updateCachedSnapshot(snapshot.thread.id, (current) =>
    mergeCachedThreadSnapshot(current, snapshot),
  );
}

export async function cacheBrowserThreadRuntimePage(
  threadId: string,
  page: Parameters<typeof prependCachedRuntimePage>[1],
  isCurrent: () => boolean,
): Promise<void> {
  // Admission is fenced synchronously, before the first await. Once admitted,
  // preserve write order with later snapshots: an overlapping refresh may renew
  // the UI generation while this transaction is queued. Its newer transaction
  // merges the accepted prefix or replaces it when the history resets.
  if (!isCurrent()) return;
  await updateCachedSnapshot(threadId, (current) => prependCachedRuntimePage(current, page));
}

async function updateCachedSnapshot(
  threadId: string,
  update: (current: RemoteThreadSnapshot | null) => RemoteThreadSnapshot | null,
): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    const database = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      const store = transaction.objectStore(STORE_NAME);
      let settled = false;
      const finish = (error: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        try {
          transaction.abort();
        } catch {
          /* Already completed. */
        }
        finish(new Error("Browser cache write timed out."));
      }, CACHE_ACCESS_TIMEOUT_MS);
      const request = store.get(threadId);
      request.onsuccess = () => {
        if (settled) return;
        try {
          const current = (request.result as CachedThreadSnapshot | undefined)?.snapshot ?? null;
          const parsed = remoteThreadSnapshotSchema.safeParse(
            normalizeInboundThreadSnapshotBody(current),
          );
          const snapshot = update(parsed.success ? parsed.data : null);
          if (!snapshot) return;
          const sanitized = stripVolatileSessionConfigOptionsFromSnapshot(snapshot);
          const entryBytes = JSON.stringify(sanitized).length;
          if (entryBytes > MAX_CACHED_THREAD_SNAPSHOT_BYTES) {
            store.delete(threadId);
            return;
          }
          store.put({
            threadId,
            snapshot: sanitized,
            updatedAt: Date.now(),
            bytes: entryBytes,
          } satisfies CachedThreadSnapshot);
          // Prune over the updatedAt index newest-first in the SAME transaction —
          // enforcing both the entry count and byte ceiling.
          let kept = 0;
          let keptBytes = 0;
          const cursorRequest = store.index(UPDATED_AT_INDEX).openCursor(null, "prev");
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            const row = cursor.value as CachedThreadSnapshot | undefined;
            const rowBytes =
              typeof row?.bytes === "number"
                ? row.bytes
                : row
                  ? JSON.stringify(row.snapshot).length
                  : 0;
            if (
              kept < MAX_CACHED_THREAD_SNAPSHOTS &&
              (kept === 0 || keptBytes + rowBytes <= MAX_CACHED_THREAD_SNAPSHOT_BYTES)
            ) {
              kept += 1;
              keptBytes += rowBytes;
            } else {
              cursor.delete();
            }
            cursor.continue();
          };
        } catch (error) {
          try {
            transaction.abort();
          } catch {
            /* Already completed. */
          }
          finish(error);
        }
      };
      transaction.oncomplete = () => finish(null);
      transaction.onerror = () =>
        finish(transaction.error ?? new Error("Unable to write browser cache."));
      transaction.onabort = () =>
        finish(transaction.error ?? new Error("Browser cache write aborted."));
    });
  } catch (error) {
    console.warn("[browser-cache] unable to cache thread snapshot", error);
  }
}

export async function readCachedBrowserThreadSnapshot(
  threadId: string,
): Promise<RemoteThreadSnapshot | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const deadline = performance.now() + CACHE_ACCESS_TIMEOUT_MS;
    const database = await openDatabase();
    const remaining = deadline - performance.now();
    if (remaining <= 0) return null;
    return await new Promise<RemoteThreadSnapshot | null>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME);
      const request = transaction.objectStore(STORE_NAME).get(threadId);
      let settled = false;
      const finish = (error: unknown, snapshot: RemoteThreadSnapshot | null = null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(snapshot);
      };
      const timer = setTimeout(() => {
        try {
          transaction.abort();
        } catch {
          /* Already completed. */
        }
        finish(new Error("Browser cache read timed out."));
      }, remaining);
      request.onsuccess = () => {
        const cached = (request.result as CachedThreadSnapshot | undefined)?.snapshot ?? null;
        finish(null, cached ? stripVolatileSessionConfigOptionsFromSnapshot(cached) : null);
      };
      request.onerror = () => finish(request.error ?? new Error("Unable to read browser cache."));
      transaction.onabort = () =>
        finish(transaction.error ?? new Error("Unable to read browser cache."));
      transaction.onerror = () =>
        finish(transaction.error ?? new Error("Unable to read browser cache."));
    });
  } catch (error) {
    console.warn("[browser-cache] unable to read thread snapshot", error);
    return null;
  }
}

export function __resetBrowserThreadCacheForTest(): void {
  void databasePromise?.then((database) => database.close()).catch(() => undefined);
  databasePromise = null;
}
