import { useEffect, useMemo, useRef, useState } from "react";
import {
  environmentImageRefKey,
  environmentLocalImageKey,
} from "@/shared/remote/clientEnvironmentImages";
import { useRemoteBridgeImageReadiness } from "@/renderer/browser/useRemoteBridgeImages";
import { useAppStore } from "@/renderer/state/appStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useManagedLoopbackImageSession } from "@/renderer/state/managedLoopbackImages";
import { managedRootOwner } from "@/renderer/state/managedRootCatalog/rootCatalogCommands";
import { resolveThreadImageAuthority, useRemoteImageServer } from "./threadImageAuthority";
import { i18n as i18nSingleton } from "@/renderer/i18n/i18n";
import {
  openImageLightbox,
  updateImageLightboxFromThread,
} from "@/renderer/components/composer/ImageLightbox";
import {
  buildGalleryResolversFromState,
  getCachedThreadGallery,
  invalidateCachedThreadGallery,
  selectRemoteGalleryRevision,
  type ThreadGalleryCollection,
  type ThreadGalleryImage,
} from "./ChatPane/parts/items/threadGalleryImages";
import {
  currentThreadHistoryIndexEntry,
  ensureThreadHistoryIndexLoaded,
  mergedRuntimeItemsView,
  useThreadHistoryIndexEntry,
} from "@/renderer/state/threadHistoryIndex";

const EMPTY_IDS: readonly string[] = [];
const EMPTY_BY_ID: Record<string, never> = {};
const EMPTY_GALLERY: readonly ThreadGalleryImage[] = [];
const EMPTY_COLLECTION: ThreadGalleryCollection = {
  images: EMPTY_GALLERY,
  pendingRemoteRefs: [],
  pendingRemotePaths: [],
  readyRemoteRefs: [],
  readyRemotePaths: [],
};

/**
 * Ordered gallery of every renderable image in a thread's history (loaded window plus the older-history index prefix when present):
 * user attachments, assistant markdown images + image blocks, and generated
 * `image_view` / tool-call images. Resolvers mirror `ChatPane` so remote
 * sessions (paired-desktop image endpoints, host-held refs) and local
 * project-relative markdown targets resolve exactly like the transcript.
 *
 * Collection is shared through a module cache keyed on the store slices, so
 * the bubble, the mosaic, and click-time lookups reuse one computation per
 * store update instead of rebuilding display URLs per subscriber.
 *
 * Host-held environment images that are still pending are NOT part of the
 * collection yet; the hook subscribes to their existing bounded keyed
 * readiness surface and invalidates the cache on transition, so an open
 * gallery — and a lightbox opened from this thread's gallery — picks the image
 * up when its authenticated blob lands. Ready coordinates remain subscribed
 * so ordinary cache eviction also removes revoked URLs without a store tick.
 */
export interface UseThreadGalleryOptions {
  /** Retain unresolved coordinates and request only the displayed original. */
  readonly lightbox?: boolean;
  /**
   * Whether pending host-held images are fetched in the background. Only a
   * consumer that displays the images (dock, lightbox) should pay for that:
   * the count bubble mounts on every thread open, and requesting the whole
   * history there fills the bounded image-fetch queue with offscreen oldest
   * images ahead of the transcript cards the user is looking at.
   */
  readonly requestPending?: boolean;
}

export function useThreadGalleryImages(
  threadId: string | undefined,
  options?: UseThreadGalleryOptions,
): readonly ThreadGalleryImage[] {
  return useThreadGalleryCollection(threadId, options).images;
}

export function useThreadGalleryCollection(
  threadId: string | undefined,
  options?: UseThreadGalleryOptions,
): ThreadGalleryCollection {
  const requestPending = options?.requestPending !== false;
  const lightbox = options?.lightbox === true;
  const locale = i18nSingleton.locale;
  const itemIds = useAppStore((s) =>
    threadId ? (s.runtimeItemIdsByThread[threadId] ?? EMPTY_IDS) : EMPTY_IDS,
  );
  const itemsById = useAppStore((s) =>
    threadId ? (s.runtimeItemsByIdByThread[threadId] ?? EMPTY_BY_ID) : EMPTY_BY_ID,
  );
  const thread = useAppStore((s) =>
    threadId ? s.threads.find((t) => t.id === threadId) : undefined,
  );
  const project = useAppStore((s) =>
    thread ? s.projects.find((candidate) => candidate.id === thread.projectId) : undefined,
  );
  const structuralVersion = useAppStore((s) =>
    threadId ? (s.runtimeStructuralVersionByThread[threadId] ?? 0) : 0,
  );
  const historyIndexEntry = useThreadHistoryIndexEntry(threadId);
  const remoteServerId = thread?.remoteServerId;
  const browserImageReadiness = useRemoteBridgeImageReadiness();
  const managedImageSession = useManagedLoopbackImageSession();
  const imageReadinessFor = useRemoteServersStore((s) => s.imageReadinessFor);
  const remoteServerRecord = useRemoteImageServer(remoteServerId);
  const remoteRevision = useRemoteServersStore((s) =>
    selectRemoteGalleryRevision(s, remoteServerId),
  );
  const imageAuthority = resolveThreadImageAuthority(thread, {
    managedSession: managedImageSession,
    browserReadiness: browserImageReadiness,
  }).custody;
  const isManagedThread = thread !== undefined && managedRootOwner(thread) !== undefined;
  // Keyed readiness or eviction transitions invalidate the cached collection
  // without requiring unrelated transcript or connection changes.
  const [readinessRevision, setReadinessRevision] = useState(0);

  const mergedView = threadId
    ? mergedRuntimeItemsView(
        threadId,
        itemIds,
        itemsById as Record<
          string,
          import("@/renderer/state/slices/runtimeEventSlice").RuntimeChatItem
        >,
        historyIndexEntry,
      )
    : {
        itemIds,
        itemsById: itemsById as Record<
          string,
          import("@/renderer/state/slices/runtimeEventSlice").RuntimeChatItem
        >,
      };
  const mergedItemIds = mergedView.itemIds;
  const mergedItemsById = mergedView.itemsById;
  // eslint-disable-next-line react-hooks/preserve-manual-memoization -- intentional escape hatch: the module cache below already dedupes across subscribers; this memo only re-reads the live remote clients per store update
  const collection = useMemo(() => {
    if (!threadId) return EMPTY_COLLECTION;
    const resolvers = buildGalleryResolversFromState(useAppStore.getState(), threadId);
    const readiness = lightbox ? resolveThreadImageAuthority(thread).readiness : undefined;
    if (readiness) resolvers.lightboxReadiness = readiness;
    return getCachedThreadGallery(threadId, mergedItemIds, mergedItemsById, resolvers, {
      structuralVersion,
      remoteRevision,
      locale,
      imageAuthority,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional: resolvers derive from live store state per update
  }, [
    threadId,
    mergedItemIds,
    mergedItemsById,
    thread,
    project,
    structuralVersion,
    remoteRevision,
    locale,
    readinessRevision,
    imageAuthority,
    lightbox,
    historyIndexEntry,
  ]);
  const images = collection.images;
  const readyRefs = collection.readyRemoteRefs;
  const readyPaths = collection.readyRemotePaths;
  const pendingRefs = collection.pendingRemoteRefs;
  const pendingPaths = collection.pendingRemotePaths;
  const pendingKey = [
    ...pendingRefs.map((ref) => environmentImageRefKey(ref)),
    ...pendingPaths.map((path) => environmentLocalImageKey(path)),
  ].join("\n");
  const readinessKey = [
    ...readyRefs.map((ref) => environmentImageRefKey(ref)),
    ...readyPaths.map((path) => environmentLocalImageKey(path)),
    pendingKey,
  ].join("\n");
  const readyRefsRef = useRef(readyRefs);
  const readyPathsRef = useRef(readyPaths);
  const pendingRefsRef = useRef(pendingRefs);
  const pendingPathsRef = useRef(pendingPaths);
  useEffect(() => {
    readyRefsRef.current = readyRefs;
    readyPathsRef.current = readyPaths;
    pendingRefsRef.current = pendingRefs;
    pendingPathsRef.current = pendingPaths;
  });

  useEffect(() => {
    if (
      !threadId ||
      (pendingKey.length === 0 &&
        readyRefsRef.current.length === 0 &&
        readyPathsRef.current.length === 0)
    )
      return;
    // Re-resolve the readiness surface at effect time: it is bound to the live
    // session, and a real environment-client rebuild is picked up by the
    // subscription itself (which rebinds mounted listeners).
    const readiness = resolveThreadImageAuthority(
      useAppStore.getState().threads.find((candidate) => candidate.id === threadId),
      { managedSession: managedImageSession, browserReadiness: browserImageReadiness },
    ).readiness;
    if (!readiness) return;
    const refs = pendingRefsRef.current;
    const paths = pendingPathsRef.current;
    const onTransition = () => {
      invalidateCachedThreadGallery(threadId);
      setReadinessRevision((revision) => revision + 1);
    };
    const unsubscribes = [
      ...readyRefsRef.current.map((ref) =>
        readiness.subscribeRef(ref, onTransition, "background", undefined, requestPending),
      ),
      ...readyPathsRef.current.map((path) =>
        readiness.subscribePath(path, onTransition, "background", undefined, requestPending),
      ),
      ...refs.map((ref) =>
        readiness.subscribeRef(ref, onTransition, "background", undefined, requestPending),
      ),
      ...paths.map((path) =>
        readiness.subscribePath(path, onTransition, "background", undefined, requestPending),
      ),
    ];
    if (requestPending) {
      for (const ref of refs) readiness.requestRef(ref, "background");
      for (const path of paths) readiness.requestPath(path, "background");
    }
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [
    threadId,
    remoteServerId,
    pendingKey,
    readinessKey,
    readinessRevision,
    browserImageReadiness,
    imageReadinessFor,
    remoteServerRecord,
    isManagedThread,
    managedImageSession,
    requestPending,
  ]);

  useEffect(() => {
    if (lightbox) updateImageLightboxFromThread(threadId, images);
  }, [threadId, images, lightbox]);

  return collection;
}

/**
 * Click-time gallery lookup without subscribing the caller to the runtime
 * stores. Transcript rows (which previously never re-rendered on unrelated
 * ticks) use this inside their preview handlers so opening the gallery costs
 * one cache hit instead of a permanent subscription.
 */
export function getThreadGalleryImages(
  threadId: string,
  options?: UseThreadGalleryOptions,
): readonly ThreadGalleryImage[] {
  const state = useAppStore.getState();
  const itemIds = state.runtimeItemIdsByThread[threadId] ?? EMPTY_IDS;
  const itemsById = state.runtimeItemsByIdByThread[threadId] ?? EMPTY_BY_ID;
  const merged = mergedRuntimeItemsView(
    threadId,
    itemIds,
    itemsById as Record<
      string,
      import("@/renderer/state/slices/runtimeEventSlice").RuntimeChatItem
    >,
    currentThreadHistoryIndexEntry(threadId),
  );
  const thread = state.threads.find((t) => t.id === threadId);
  const resolvers = buildGalleryResolversFromState(state, threadId);
  const readiness = options?.lightbox ? resolveThreadImageAuthority(thread).readiness : undefined;
  if (readiness) resolvers.lightboxReadiness = readiness;
  return getCachedThreadGallery(threadId, merged.itemIds, merged.itemsById, resolvers, {
    structuralVersion: state.runtimeStructuralVersionByThread[threadId] ?? 0,
    remoteRevision: selectRemoteGalleryRevision(
      useRemoteServersStore.getState(),
      thread?.remoteServerId,
    ),
    locale: i18nSingleton.locale,
    imageAuthority: resolveThreadImageAuthority(thread).custody,
  }).images;
}

/**
 * Open the thread gallery in the fullscreen lightbox at `initialSrc` (or 0).
 * `threadId` marks the lightbox live: while it is open, the thread's gallery
 * hook keeps its image set in sync as pending host-held blobs resolve.
 */
export function openThreadGallery(
  images: readonly ThreadGalleryImage[],
  initialSrc?: string,
  initialIndex = 0,
  threadId?: string,
): void {
  if (images.length === 0) return;
  if (threadId) ensureThreadHistoryIndexLoaded(threadId);
  const selected = initialSrc
    ? images.find((image) => image.src === initialSrc)
    : images[initialIndex];
  const gallery = threadId ? getThreadGalleryImages(threadId, { lightbox: true }) : images;
  const atSrc = selected
    ? gallery.findIndex((img) =>
        selected.resource ? img.resource?.key === selected.resource.key : img.src === selected.src,
      )
    : -1;
  const index = atSrc >= 0 ? atSrc : Math.min(Math.max(0, initialIndex), gallery.length - 1);
  openImageLightbox(gallery, index, {
    newestFirst: true,
    ...(threadId ? { liveThreadId: threadId } : {}),
  });
}
