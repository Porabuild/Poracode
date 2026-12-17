import { useCallback, useEffect, useSyncExternalStore } from "react";
import { isClientDraftAsset, readClientDraftAsset } from "./clientDraftAssets";

/** Keep unreferenced draft asset preview URLs warm across composer -> transcript handoff. */
export const CLIENT_DRAFT_PREVIEW_GRACE_MS = 30_000;
/** Cap retained unreferenced preview URLs so many large drafts cannot accumulate blobs. */
export const MAX_CLIENT_DRAFT_PREVIEWS = 64;

interface PreviewEntry {
  url: string;
  refCount: number;
  listeners: Set<() => void>;
  pending: Promise<string> | null;
  releaseTimer: ReturnType<typeof setTimeout> | null;
}

const entries = new Map<string, PreviewEntry>();

const noopSubscribe = () => () => undefined;
const emptySnapshot = () => "";

function createEntry(): PreviewEntry {
  return {
    url: "",
    refCount: 0,
    listeners: new Set(),
    pending: null,
    releaseTimer: null,
  };
}

function touchEntry(path: string, entry: PreviewEntry): PreviewEntry {
  entries.delete(path);
  entries.set(path, entry);
  return entry;
}

function getOrCreateEntry(path: string): PreviewEntry {
  return touchEntry(path, entries.get(path) ?? createEntry());
}

function pruneIfIdle(path: string, entry: PreviewEntry): void {
  if (
    entries.get(path) === entry &&
    entry.refCount === 0 &&
    !entry.url &&
    entry.pending === null &&
    entry.listeners.size === 0
  ) {
    clearReleaseTimer(entry);
    entries.delete(path);
  }
}

function revokeObjectUrlSafe(url: string): void {
  if (!url) return;
  if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
}

function clearReleaseTimer(entry: PreviewEntry): void {
  if (entry.releaseTimer === null) return;
  clearTimeout(entry.releaseTimer);
  entry.releaseTimer = null;
}

function scheduleGraceRelease(path: string, entry: PreviewEntry): void {
  clearReleaseTimer(entry);
  entry.releaseTimer = setTimeout(() => {
    entry.releaseTimer = null;
    if (entries.get(path) !== entry || entry.refCount > 0 || entry.pending !== null) return;
    revokeEntry(path, entry);
  }, CLIENT_DRAFT_PREVIEW_GRACE_MS);
}

function revokeEntry(path: string, entry: PreviewEntry, removeEvenWithListeners = false): void {
  clearReleaseTimer(entry);
  entry.pending = null;
  // Keep mounted entries addressable so memoized subscribers stay attached if reloaded.
  if (entries.get(path) === entry && (removeEvenWithListeners || entry.listeners.size === 0)) {
    entries.delete(path);
  }
  if (entry.url) {
    const url = entry.url;
    entry.url = "";
    revokeObjectUrlSafe(url);
  }
  for (const listener of [...entry.listeners]) listener();
}

function evictUnusedPreviewsIfOverLimit(protectedPath?: string): void {
  if (entries.size <= MAX_CLIENT_DRAFT_PREVIEWS) return;
  for (const [candidatePath, candidate] of entries) {
    if (entries.size <= MAX_CLIENT_DRAFT_PREVIEWS) break;
    if (candidatePath === protectedPath) continue;
    if (candidate.refCount === 0 && candidate.pending === null) {
      revokeEntry(candidatePath, candidate);
    }
  }
}

/** Pure snapshot read for `useSyncExternalStore`; never starts side effects. */
export function resolveClientDraftAssetPreview(path: string): string {
  return entries.get(path)?.url ?? "";
}

/** Subscribe to a draft asset preview URL, retaining it across unmount/remount grace. */
export function subscribeClientDraftAssetPreview(path: string, listener: () => void): () => void {
  if (!isClientDraftAsset(path)) return () => undefined;
  const entry = getOrCreateEntry(path);
  clearReleaseTimer(entry);
  entry.refCount += 1;
  entry.listeners.add(listener);

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    entry.listeners.delete(listener);
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entries.get(path) !== entry || entry.refCount > 0) return;
    if (!entry.url && entry.pending === null && entry.listeners.size === 0) {
      pruneIfIdle(path, entry);
      return;
    }
    if (entry.url) {
      scheduleGraceRelease(path, entry);
    }
  };
}

/** Load and cache an object URL for `poracode-draft-asset:` if not already resident. */
export function requestClientDraftAssetPreview(path: string): Promise<string> {
  if (!isClientDraftAsset(path) || typeof URL.createObjectURL !== "function") {
    return Promise.resolve("");
  }
  const existing = entries.get(path);
  if (existing?.url) {
    touchEntry(path, existing);
    if (existing.refCount === 0) {
      scheduleGraceRelease(path, existing);
    }
    return Promise.resolve(existing.url);
  }
  if (existing?.pending) {
    return existing.pending;
  }

  const entry = getOrCreateEntry(path);
  const promise = readClientDraftAsset(path)
    .then((asset) => {
      if (entries.get(path) !== entry || entry.pending !== promise) {
        return "";
      }
      if (typeof URL.createObjectURL !== "function") {
        entry.pending = null;
        pruneIfIdle(path, entry);
        return "";
      }
      const url = URL.createObjectURL(asset.blob);
      if (entries.get(path) !== entry || entry.pending !== promise) {
        revokeObjectUrlSafe(url);
        return "";
      }
      entry.pending = null;
      entry.url = url;
      touchEntry(path, entry);
      evictUnusedPreviewsIfOverLimit(path);
      if (entries.get(path) === entry && entry.refCount === 0 && entry.url) {
        scheduleGraceRelease(path, entry);
      }
      for (const listener of [...entry.listeners]) listener();
      return url;
    })
    .catch(() => {
      if (entries.get(path) === entry && entry.pending === promise) {
        entry.pending = null;
        pruneIfIdle(path, entry);
      }
      return "";
    });

  entry.pending = promise;
  return promise;
}

/** Warm object URLs ahead of optimistic message mount; never rejects. */
export async function warmClientDraftAssetPreviews(paths: readonly string[]): Promise<void> {
  const unique = [...new Set(paths.filter(isClientDraftAsset))];
  if (unique.length === 0) return;
  await Promise.allSettled(unique.map((path) => requestClientDraftAssetPreview(path)));
}

/** Immediately revoke and forget a cached preview (e.g. when the draft asset is reclaimed). */
export function revokeClientDraftAssetPreview(path: string): void {
  const entry = entries.get(path);
  if (!entry) return;
  revokeEntry(path, entry);
}

/** Clear timers, revoke all URLs, and reset the cache for tests. */
export function resetClientDraftAssetPreviewsForTest(): void {
  for (const [path, entry] of [...entries]) {
    revokeEntry(path, entry, true);
  }
}

/** Reactive preview URL for a `poracode-draft-asset:` path. */
export function useClientDraftAssetPreviewUrl(path: string | undefined): string {
  const enabled = path !== undefined && isClientDraftAsset(path);
  const subscribe = useCallback(
    (listener: () => void) =>
      enabled ? subscribeClientDraftAssetPreview(path, listener) : noopSubscribe(),
    [enabled, path],
  );
  const getSnapshot = useCallback(
    () => (enabled ? resolveClientDraftAssetPreview(path) : ""),
    [enabled, path],
  );
  const url = useSyncExternalStore(subscribe, getSnapshot, emptySnapshot);
  useEffect(() => {
    if (!enabled || url) return;
    void requestClientDraftAssetPreview(path);
  }, [enabled, path, url]);
  return url;
}
