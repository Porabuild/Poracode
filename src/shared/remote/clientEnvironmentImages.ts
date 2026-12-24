import { localImageCoordinateQuery } from "@/shared/localImageRevision";
import { remoteImageRefPath, type RemoteImageRefValue } from "./imageRef";
import {
  ClientEnvironmentImageBlobPool,
  type EnvironmentImageBlobResource,
} from "./clientEnvironmentImageBlobPool";

/**
 * Bounded, authenticated image-blob cache for environment records (R3).
 *
 * The environment data plane cannot be reached by a headerless `<img>` GET —
 * the parent proxy requires the parent credential header before it dials the
 * child — so the TS image surface for an environment resolves through this
 * cache instead of a ticketed child URL. Bytes are fetched with the same
 * client transport (child bearer + parent header + parent pin) and exposed as
 * `blob:` object URLs under the existing synchronous `string` resolver
 * contract: the first resolution starts the fetch and returns `""`, later
 * resolutions return the cached URL.
 *
 * React contract (`useSyncExternalStore`):
 * - `resolutionForImageKey` is a PURE snapshot read: it never starts, restarts,
 *   or reorders a fetch, and it returns an immutable object whose identity is
 *   stable until the key's state actually changes. Missing keys get a cached
 *   frozen empty snapshot, so a repeated read cannot render-loop React.
 * - Starting and retrying are explicit side effects on the request entry points
 *   (`imageRefResolution` / `localImageResolution`) — the renderer calls them
 *   from an effect, keeping `getSnapshot` pure.
 *
 * Bounds and lifecycle, all pinned by tests:
 * - LRU by coordinate count and unique resource bytes within each priority.
 *   Foreground requests/subscriptions refresh recency; background gallery
 *   enumeration never displaces admitted work merely to enqueue more keys.
 * - Fetch concurrency is bounded (`maxConcurrentFetches`): excess keys wait in
 *   a queue ordered by transcript rank, then newest demand, within each
 *   priority, with focused and then mounted consumers first, so the transient
 *   retained model is `maxBytes` (unique encoded resources, including
 *   comparison pins) + `(maxConcurrentFetches + 1 focus slot) x per-fetch cap`
 *   (in-flight byte arrays) + one bounded comparison slice + queue metadata.
 *   A queued entry retains no bytes.
 *   Eviction/abort reserves its slot until fetch and admission actually settle.
 * - Independently authenticated successful coordinates may share a Blob/URL
 *   only after bounded exact-byte comparison of equal response MIME/size.
 *   Resources are cache-private and revoked when their last coordinate leaves.
 * - An eviction or a failure latches the key for the retry window and
 *   notifies once, so a visible-but-over-budget or failing image cannot drive
 *   a blind refetch loop; the latch expiry notifies and allows exactly one
 *   retry. Foreground demand can bypass a background eviction's latch, while
 *   genuine failures retain their backoff. A single image larger than the
 *   aggregate byte budget is latched permanently ("oversized"): it can never
 *   fit, so it is never refetched.
 * - Eviction and dispose revoke every object URL and abort in-flight fetches;
 *   a late completion from a replaced/evicted generation is dropped and its
 *   object URL (if any) revoked.
 * - One notification per `(key, generation)` on the pending→ready and
 *   pending→failed transitions, plus one when a latch's retry window elapses.
 *   `subscribeImageKey` is the explicit keyed subscription consumers drive
 *   `useSyncExternalStore` with.
 * - Per-fetch streaming byte cap is enforced by the injected `fetchBytes`
 *   implementation (the client uses the host's bounded body reader).
 */

export const ENVIRONMENT_IMAGE_CACHE_MAX_ENTRIES = 64;
export const ENVIRONMENT_IMAGE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
/** Failed/evicted keys latch for this long, then notify so a consumer can retry once. */
export const ENVIRONMENT_IMAGE_RETRY_WINDOW_MS = 15_000;
/** Concurrent authenticated image fetches; queued keys retain no bytes. */
export const ENVIRONMENT_IMAGE_MAX_CONCURRENT_FETCHES = 4;

/**
 * Instance-local scheduling; persisted references and wire formats stay valid.
 * `focus` is foreground demand the user is looking at directly (the open
 * lightbox image): while a `focus` subscription holds the key, it starts ahead
 * of every queued key and may use one fetch slot reserved for it, so it never
 * waits behind transcript or gallery work. A `focus` request without that
 * subscription is ordinary foreground demand.
 *
 * `prefetch` is bounded speculative demand for an image the user is likely to
 * see next (the newest images of a thread running out of view). It starts after
 * foreground demand and ahead of `background` enumeration, and unlike that
 * enumeration it may replace least-recently-used unmounted entries at capacity.
 * It never displaces an image a mounted consumer holds.
 */
export type EnvironmentImagePriority = "focus" | "foreground" | "prefetch" | "background";
type EntryPriority = Exclude<EnvironmentImagePriority, "focus">;

/** Focus and foreground subscriptions mark a key as held by a mounted consumer. */
function holdsForeground(priority: EnvironmentImagePriority): boolean {
  return priority === "focus" || priority === "foreground";
}
/** Extra in-flight fetch kept for focused keys beyond `maxConcurrentFetches`. */
const FOCUS_RESERVED_FETCHES = 1;

/**
 * Downscaled display variant served by the host's image routes
 * (`?variant=card`). A variant coordinate is a distinct cache entry from
 * the full-resolution one: transcript cards display the variant, while the
 * lightbox/copy/download paths keep resolving full resolution. Hosts that
 * do not know the parameter ignore it and serve full bytes, which this
 * cache then simply holds under the variant key.
 */
export type EnvironmentImageVariant = "card";

/**
 * Encoded-size floor for bothering with a separate variant coordinate. The
 * host serves full bytes for sources at or below its own decoded-size
 * floor, so requesting a variant for a small image would only split the
 * cache entry (and duplicate the fetch against the gallery's full-res
 * coordinate) for no transfer saving. `RemoteImageRefValue.bytes` is the
 * encoded (base64) size, hence the slightly larger floor here.
 */
const CARD_VARIANT_MIN_SOURCE_BYTES = 128 * 1024;

/** The display variant a transcript card requests for `ref`; shared so prefetch warms the same key. */
export function cardVariantForRef(ref: RemoteImageRefValue): EnvironmentImageVariant | undefined {
  return ref.bytes > CARD_VARIANT_MIN_SOURCE_BYTES ? "card" : undefined;
}

/** Missing-key snapshots are cached to keep `getSnapshot` identity stable. */
const MISSING_SNAPSHOT_LIMIT = 256;

/** Keyed resolution state; `url` is empty while pending, failed, or evicted. */
export interface RemoteEnvironmentImageResolution {
  readonly key: string;
  readonly url: string;
  readonly pending: boolean;
}

export interface RemoteEnvironmentImageBytes {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export interface RemoteEnvironmentImageCacheOptions {
  /** Performs the authenticated, byte-capped fetch for one relative path. */
  readonly fetchBytes: (
    requestPath: string,
    signal: AbortSignal,
  ) => Promise<RemoteEnvironmentImageBytes>;
  readonly createObjectUrl: (blob: Blob) => string;
  readonly revokeObjectUrl: (url: string) => void;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly retryWindowMs?: number;
  readonly maxConcurrentFetches?: number;
}

/** Stable key for one host-held image reference; matches the resolution cache. */
export function environmentImageRefKey(
  ref: RemoteImageRefValue,
  variant?: EnvironmentImageVariant,
): string {
  return `ref:${ref.threadId}/${ref.itemId}/${JSON.stringify(ref.path)}${variant ? `#${variant}` : ""}`;
}

/** Stable key for one absolute host path or revisioned coordinate (`localImageRevision`). */
export function environmentLocalImageKey(
  absolutePath: string,
  variant?: EnvironmentImageVariant,
): string {
  return variant ? `path-variant:${variant}:${absolutePath}` : `path:${absolutePath}`;
}

type ImageEntryStatus = "queued" | "pending" | "ready" | "failed" | "oversized";

interface ImageCacheEntry {
  requestPath: string;
  priority: EntryPriority;
  /** Transcript position of the latest request; higher starts first. */
  rank: number | undefined;
  status: ImageEntryStatus;
  controller: AbortController | undefined;
  resource: EnvironmentImageBlobResource | undefined;
  retryAtMs: number | undefined;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Immutable snapshot; replaced only on an observable state transition. */
  snapshot: RemoteEnvironmentImageResolution;
}

interface EvictionLatch {
  readonly requestPath: string;
  readonly priority: EntryPriority;
  readonly retryAtMs: number;
  readonly retryTimer: ReturnType<typeof setTimeout>;
}

export class RemoteEnvironmentImageCache {
  private readonly fetchBytes: RemoteEnvironmentImageCacheOptions["fetchBytes"];
  private readonly blobs: ClientEnvironmentImageBlobPool;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly retryWindowMs: number;
  private readonly maxConcurrentFetches: number;
  /** Insertion order is LRU order: touches move the entry to the end. */
  private readonly entries = new Map<string, ImageCacheEntry>();
  private readonly latches = new Map<string, EvictionLatch>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly foregroundSubscriptions = new Map<string, number>();
  private readonly focusSubscriptions = new Map<string, number>();
  private readonly missingSnapshots = new Map<string, RemoteEnvironmentImageResolution>();
  /** Includes evicted/aborted jobs until their fetch and admission finally settle. */
  private readonly jobs = new Set<AbortController>();
  private disposed = false;

  constructor(options: RemoteEnvironmentImageCacheOptions) {
    this.fetchBytes = options.fetchBytes;
    this.blobs = new ClientEnvironmentImageBlobPool(
      options.createObjectUrl,
      options.revokeObjectUrl,
    );
    this.maxEntries = options.maxEntries ?? ENVIRONMENT_IMAGE_CACHE_MAX_ENTRIES;
    this.maxBytes = options.maxBytes ?? ENVIRONMENT_IMAGE_CACHE_MAX_BYTES;
    this.retryWindowMs = options.retryWindowMs ?? ENVIRONMENT_IMAGE_RETRY_WINDOW_MS;
    this.maxConcurrentFetches =
      options.maxConcurrentFetches ?? ENVIRONMENT_IMAGE_MAX_CONCURRENT_FETCHES;
  }

  imageRefUrl(ref: RemoteImageRefValue, variant?: EnvironmentImageVariant): string {
    return this.imageRefResolution(ref, "foreground", variant).url;
  }

  localImageUrl(absolutePath: string, variant?: EnvironmentImageVariant): string {
    return this.localImageResolution(absolutePath, "foreground", variant).url;
  }

  /**
   * Side-effecting request entry point: starts (or retries) the fetch for a
   * host-held reference and returns the current snapshot.
   */
  imageRefResolution(
    ref: RemoteImageRefValue,
    priority: EnvironmentImagePriority = "foreground",
    variant?: EnvironmentImageVariant,
    rank?: number,
  ): RemoteEnvironmentImageResolution {
    return this.requestResolution(
      environmentImageRefKey(ref, variant),
      variant ? `${remoteImageRefPath(ref)}&variant=${variant}` : remoteImageRefPath(ref),
      priority,
      rank,
    );
  }

  /** Side-effecting request entry point for an absolute host path. */
  localImageResolution(
    absolutePath: string,
    priority: EnvironmentImagePriority = "foreground",
    variant?: EnvironmentImageVariant,
    rank?: number,
  ): RemoteEnvironmentImageResolution {
    return this.requestResolution(
      environmentLocalImageKey(absolutePath, variant),
      localImageRequestPath(absolutePath, variant),
      priority,
      rank,
    );
  }

  /**
   * Admit bytes just uploaded through this cache's owning authenticated client.
   * The caller must fence the upload to that same connection. Reuses ordinary
   * byte/entry budgets, admission, notifications and revocation; no queued job
   * retains an extra upload buffer when the fetch slots are already occupied.
   */
  async admitUploadedLocalImage(
    absolutePath: string,
    image: RemoteEnvironmentImageBytes,
  ): Promise<void> {
    if (this.disposed || this.jobs.size >= this.maxConcurrentFetches) return;
    if (image.bytes.byteLength > this.maxBytes) return;
    const key = environmentLocalImageKey(absolutePath);
    const previous = this.entries.get(key);
    if (previous?.status === "ready") return;
    if (previous) {
      this.entries.delete(key);
      this.release(previous);
    }
    this.clearLatch(key);
    const controller = new AbortController();
    const entry: ImageCacheEntry = {
      requestPath: localImageRequestPath(absolutePath),
      priority: "foreground",
      rank: undefined,
      status: "pending",
      controller,
      resource: undefined,
      retryAtMs: undefined,
      retryTimer: undefined,
      snapshot: snapshotFor(key, "", true),
    };
    this.entries.set(key, entry);
    this.jobs.add(controller);
    this.trim();
    await this.load(key, entry, controller, image);
  }

  /**
   * Pure snapshot read for `useSyncExternalStore`. Never starts, retries, or
   * reorders a fetch; the returned object is stable until the key transitions.
   */
  resolutionForImageKey(key: string): RemoteEnvironmentImageResolution {
    if (this.disposed) return this.missingSnapshot(key);
    const entry = this.entries.get(key);
    return entry ? entry.snapshot : this.missingSnapshot(key);
  }

  /**
   * Keyed subscription for one resolution key. Listeners fire on the state
   * transitions above and never on a repeat resolution of unchanged state.
   */
  subscribeImageKey(
    key: string,
    listener: () => void,
    priority: EnvironmentImagePriority = "foreground",
  ): () => void {
    if (holdsForeground(priority)) {
      this.foregroundSubscriptions.set(key, (this.foregroundSubscriptions.get(key) ?? 0) + 1);
      const entry = this.entries.get(key);
      if (entry) entry.priority = "foreground";
      this.touch(key);
    }
    if (priority === "focus") {
      this.focusSubscriptions.set(key, (this.focusSubscriptions.get(key) ?? 0) + 1);
      if (this.entries.get(key)?.status === "queued") this.pump();
    }
    let listeners = this.listeners.get(key);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(key, listeners);
    }
    listeners.add(listener);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      if (priority === "focus") releaseCount(this.focusSubscriptions, key);
      if (holdsForeground(priority) && releaseCount(this.foregroundSubscriptions, key)) {
        const entry = this.entries.get(key);
        if (entry) entry.priority = "background";
      }
      const current = this.listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(key);
    };
  }

  /** Revokes every object URL, aborts every in-flight fetch, clears timers. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.blobs.dispose();
    for (const controller of this.jobs) controller.abort();
    for (const entry of this.entries.values()) this.release(entry);
    this.entries.clear();
    for (const latch of this.latches.values()) clearTimeout(latch.retryTimer);
    this.latches.clear();
    this.listeners.clear();
    this.foregroundSubscriptions.clear();
    this.focusSubscriptions.clear();
    this.missingSnapshots.clear();
  }

  private requestResolution(
    key: string,
    requestPath: string,
    requestedPriority: EnvironmentImagePriority,
    rank?: number,
  ): RemoteEnvironmentImageResolution {
    if (this.disposed) return this.missingSnapshot(key);
    const priority: EntryPriority =
      holdsForeground(requestedPriority) || this.foregroundSubscriptions.has(key)
        ? "foreground"
        : requestedPriority === "prefetch"
          ? "prefetch"
          : "background";
    if (priority !== "background") this.touch(key);
    const latch = this.latches.get(key);
    if (latch) {
      // Foreground demand bypasses a speculative eviction's latch; failures
      // latch as foreground and keep their backoff.
      if (
        Date.now() < latch.retryAtMs &&
        !(priority === "foreground" && latch.priority !== "foreground")
      )
        return this.missingSnapshot(key);
      this.clearLatch(key);
    }
    const entry = this.entries.get(key);
    if (entry) {
      if (priority === "foreground") entry.priority = priority;
      else if (priority === "prefetch" && entry.priority === "background")
        entry.priority = priority;
      if (rank !== undefined) entry.rank = rank;
      return this.requestEntry(key, entry);
    }
    const atCapacity =
      this.entries.size >= this.maxEntries || this.blobs.totalBytes >= this.maxBytes;
    // A gallery can enumerate more coordinates than fit in the cache. Refuse
    // background work at capacity instead of evicting and aborting the images
    // that enumeration just requested. Bounded prefetch may replace an
    // unmounted entry, but never one a mounted consumer holds. A mounted row
    // can still request any key.
    if (
      atCapacity &&
      (priority === "background" || (priority === "prefetch" && !this.hasSpeculativeEviction()))
    )
      return this.missingSnapshot(key);
    return this.startOrQueue(key, requestPath, priority, rank).snapshot;
  }

  /** Retry policy for an existing entry: only a lapsed failure is restarted. */
  private requestEntry(key: string, entry: ImageCacheEntry): RemoteEnvironmentImageResolution {
    if (entry.status === "failed") {
      if (entry.retryAtMs !== undefined && Date.now() < entry.retryAtMs) return entry.snapshot;
      if (entry.retryTimer !== undefined) clearTimeout(entry.retryTimer);
      entry.retryTimer = undefined;
      entry.retryAtMs = undefined;
      entry.status = "queued";
      entry.snapshot = snapshotFor(key, "", true);
      this.pump();
    }
    return entry.snapshot;
  }

  private startOrQueue(
    key: string,
    requestPath: string,
    priority: EntryPriority,
    rank: number | undefined,
  ): ImageCacheEntry {
    const entry: ImageCacheEntry = {
      requestPath,
      priority,
      rank,
      status: "queued",
      controller: undefined,
      resource: undefined,
      retryAtMs: undefined,
      retryTimer: undefined,
      snapshot: snapshotFor(key, "", true),
    };
    this.entries.set(key, entry);
    this.trim();
    this.pump();
    this.trim();
    return entry;
  }

  /**
   * Focused keys go first, then mounted consumers. Within each priority the
   * highest rank (transcript position) starts first, so a thread loads its
   * images bottom to top however its rows mount; unranked demand (outside the
   * transcript) precedes ranked, and ties go to the most recent demand. A
   * focused key may also take the reserved extra slot.
   */
  private pump(): void {
    while (!this.disposed) {
      let focus: [string, ImageCacheEntry] | undefined;
      let foreground: [string, ImageCacheEntry] | undefined;
      let prefetch: [string, ImageCacheEntry] | undefined;
      let background: [string, ImageCacheEntry] | undefined;
      for (const [key, entry] of this.entries) {
        if (entry.status !== "queued") continue;
        if (this.focusSubscriptions.has(key)) focus = [key, entry];
        else if (entry.priority === "foreground") foreground = laterDemand(foreground, key, entry);
        else if (entry.priority === "prefetch") prefetch = laterDemand(prefetch, key, entry);
        else background = laterDemand(background, key, entry);
      }
      const limit = this.maxConcurrentFetches + (focus ? FOCUS_RESERVED_FETCHES : 0);
      if (this.jobs.size >= limit) return;
      const candidate = focus ?? foreground ?? prefetch ?? background;
      if (!candidate) return;
      const [key, entry] = candidate;
      this.startFetch(key, entry, entry.requestPath);
    }
  }

  /** Promotes one entry to an in-flight fetch; the entry is already in the map. */
  private startFetch(key: string, entry: ImageCacheEntry, requestPath: string): void {
    if (this.disposed) return;
    entry.requestPath = requestPath;
    entry.status = "pending";
    entry.controller = new AbortController();
    entry.retryAtMs = undefined;
    if (entry.retryTimer !== undefined) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = undefined;
    }
    entry.snapshot = snapshotFor(key, "", true);
    this.jobs.add(entry.controller);
    void this.load(key, entry, entry.controller);
  }

  private async load(
    key: string,
    entry: ImageCacheEntry,
    controller: AbortController,
    uploadedImage?: RemoteEnvironmentImageBytes,
  ): Promise<void> {
    try {
      const { bytes, contentType } =
        uploadedImage ?? (await this.fetchBytes(entry.requestPath, controller.signal));
      // Generation guard: a replaced, evicted, or disposed entry owns identity,
      // so only the exact object still in the map may publish a result.
      if (!this.isCurrentFetch(key, entry, controller)) return;
      if (bytes.byteLength > this.maxBytes) {
        // A single image can never fit the aggregate budget: latch it
        // permanently instead of evicting and refetching it forever. No object
        // URL is created (there is nothing to revoke).
        entry.status = "oversized";
        entry.controller = undefined;
        entry.snapshot = snapshotFor(key, "", false);
        this.notify(key);
        return;
      }
      await this.blobs.admit(
        bytes,
        contentType,
        controller.signal,
        () => this.isCurrentFetch(key, entry, controller),
        (resource) => this.publishReady(key, entry, controller, resource),
      );
    } catch {
      this.latchFailure(key, entry, controller);
    } finally {
      this.jobs.delete(controller);
      this.pump();
    }
  }

  private publishReady(
    key: string,
    entry: ImageCacheEntry,
    controller: AbortController,
    resource: EnvironmentImageBlobResource,
  ): void {
    if (!this.isCurrentFetch(key, entry, controller)) {
      this.blobs.release(resource);
      return;
    }
    entry.status = "ready";
    entry.resource = resource;
    entry.controller = undefined;
    entry.snapshot = snapshotFor(key, resource.url, false);
    // A speculative response whose actual bytes do not fit must not displace
    // images already in use. Prefetch first replaces older unmounted entries;
    // foreground requests retain the ordinary LRU gate.
    if (entry.priority === "prefetch") {
      this.touch(key);
      this.trimSpeculative(key);
    }
    if (entry.priority !== "foreground" && this.blobs.totalBytes > this.maxBytes) {
      this.entries.delete(key);
      this.release(entry);
      this.setLatch(key, entry.requestPath, "background");
      this.notify(key);
      return;
    }
    this.touch(key);
    this.trim();
    if (this.isCurrent(key, entry)) this.notify(key);
  }

  private latchFailure(key: string, entry: ImageCacheEntry, controller: AbortController): void {
    // An abort is owner-initiated (dispose, eviction, replacement): the entry is
    // already gone or intentionally superseded, so no failure is latched.
    if (!this.isCurrentFetch(key, entry, controller)) return;
    entry.status = "failed";
    entry.controller = undefined;
    entry.retryAtMs = Date.now() + this.retryWindowMs;
    entry.snapshot = snapshotFor(key, "", false);
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = undefined;
      if (this.disposed || !this.isCurrent(key, entry)) return;
      this.entries.delete(key);
      this.notify(key);
    }, this.retryWindowMs);
    this.notify(key);
  }

  private isCurrent(key: string, entry: ImageCacheEntry): boolean {
    return !this.disposed && this.entries.get(key) === entry;
  }

  private isCurrentFetch(
    key: string,
    entry: ImageCacheEntry,
    controller: AbortController,
  ): boolean {
    return (
      this.isCurrent(key, entry) && entry.controller === controller && !controller.signal.aborted
    );
  }

  /** Moves an entry to the most-recently-used position (real LRU). */
  private touch(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private release(entry: ImageCacheEntry): void {
    entry.controller?.abort();
    entry.controller = undefined;
    if (entry.retryTimer !== undefined) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = undefined;
    }
    if (entry.resource !== undefined) {
      const resource = entry.resource;
      entry.resource = undefined;
      this.blobs.release(resource);
    }
  }

  private trim(): void {
    while (this.entries.size > this.maxEntries || this.blobs.totalBytes > this.maxBytes) {
      const candidate = this.evictionCandidate();
      if (!candidate) return;
      this.evict(candidate[0], candidate[1]);
      if (this.disposed) return;
    }
  }

  /**
   * Over-budget trim for a just-admitted prefetch (the most recently used
   * entry): evicts older unmounted entries only, never a mounted consumer's
   * image and never the prefetch itself. The caller drops the prefetch when
   * that cannot bring the cache back within budget.
   */
  private trimSpeculative(keep: string): void {
    while (this.entries.size > this.maxEntries || this.blobs.totalBytes > this.maxBytes) {
      const candidate = this.evictionCandidate();
      if (!candidate || candidate[0] === keep || !isPrefetchVictim(candidate[1])) return;
      this.evict(candidate[0], candidate[1]);
      if (this.disposed) return;
    }
  }

  private evict(key: string, entry: ImageCacheEntry): void {
    const latched = entry.status === "ready" || entry.status === "failed";
    this.entries.delete(key);
    this.release(entry);
    if (this.disposed) return;
    if (latched)
      this.setLatch(
        key,
        entry.requestPath,
        entry.status === "failed" ? "foreground" : entry.priority,
      );
    this.notify(key);
  }

  /** At capacity, can a prefetch replace an unmounted entry instead of a mounted one? */
  private hasSpeculativeEviction(): boolean {
    const candidate = this.evictionCandidate();
    return candidate !== undefined && isPrefetchVictim(candidate[1]);
  }

  /**
   * Least-recently-used eviction candidate. Permanently-latched oversized
   * entries are never evicted (they hold no bytes and can never refetch);
   * speculative (background and prefetch) entries yield to mounted consumers.
   * Each tier remains LRU.
   */
  private evictionCandidate(): [string, ImageCacheEntry] | undefined {
    let foreground: [string, ImageCacheEntry] | undefined;
    for (const [key, entry] of this.entries) {
      if (entry.status === "oversized") continue;
      if (entry.priority !== "foreground") return [key, entry];
      foreground ??= [key, entry];
    }
    return foreground;
  }

  private setLatch(key: string, requestPath: string, priority: EntryPriority): void {
    this.clearLatch(key);
    const latch: EvictionLatch = {
      requestPath,
      priority,
      retryAtMs: Date.now() + this.retryWindowMs,
      retryTimer: setTimeout(() => {
        this.latches.delete(key);
        this.notify(key);
      }, this.retryWindowMs),
    };
    this.latches.set(key, latch);
    const cap = Math.max(this.maxEntries, 8);
    while (this.latches.size > cap) {
      const oldest = this.latches.keys().next().value;
      if (oldest === undefined) break;
      this.clearLatch(oldest);
    }
  }

  private clearLatch(key: string): void {
    const latch = this.latches.get(key);
    if (!latch) return;
    clearTimeout(latch.retryTimer);
    this.latches.delete(key);
  }

  /** Frozen empty snapshots keyed by request, identity-stable for React. */
  private missingSnapshot(key: string): RemoteEnvironmentImageResolution {
    const cached = this.missingSnapshots.get(key);
    if (cached) return cached;
    const snapshot = snapshotFor(key, "", false);
    this.missingSnapshots.set(key, snapshot);
    while (this.missingSnapshots.size > MISSING_SNAPSHOT_LIMIT) {
      const oldest = this.missingSnapshots.keys().next().value;
      if (oldest === undefined) break;
      this.missingSnapshots.delete(oldest);
    }
    return snapshot;
  }

  private notify(key: string): void {
    const listeners = this.listeners.get(key);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A consumer's render callback must never break cache bookkeeping.
      }
    }
  }
}

/**
 * Entries a prefetch may replace: unmounted background work, or an earlier
 * prefetch that already settled. Replacing a queued or in-flight prefetch
 * would let a burst of prefetches abort each other in turn.
 */
function isPrefetchVictim(entry: ImageCacheEntry): boolean {
  if (entry.priority === "background") return true;
  return entry.priority === "prefetch" && entry.status !== "queued" && entry.status !== "pending";
}

/** The queued candidate that starts first: higher rank, then more recent demand. */
function laterDemand(
  current: [string, ImageCacheEntry] | undefined,
  key: string,
  entry: ImageCacheEntry,
): [string, ImageCacheEntry] {
  const rank = (candidate: ImageCacheEntry) => candidate.rank ?? Number.POSITIVE_INFINITY;
  return current && rank(current[1]) > rank(entry) ? current : [key, entry];
}

/** Drops one reference; true when the key has no references left. */
function releaseCount(counts: Map<string, number>, key: string): boolean {
  const count = (counts.get(key) ?? 1) - 1;
  if (count > 0) {
    counts.set(key, count);
    return false;
  }
  counts.delete(key);
  return true;
}

function snapshotFor(key: string, url: string, pending: boolean): RemoteEnvironmentImageResolution {
  return Object.freeze({ key, url, pending });
}

function localImageRequestPath(absolutePath: string, variant?: EnvironmentImageVariant): string {
  const search = localImageCoordinateQuery(absolutePath);
  if (variant) search.set("variant", variant);
  return `/api/files/image?${search.toString()}`;
}
