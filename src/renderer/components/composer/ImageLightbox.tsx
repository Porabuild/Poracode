import {
  isClientDraftAsset,
  resolveClientDraftAssetPreview,
  subscribeClientDraftAssetPreview,
} from "@/renderer/state/composerDrafts/clientDraftDatabase";
import { readDraftAsset } from "@/renderer/state/composerDrafts/readDraftAsset";
import { resolveThreadImageAuthority } from "../thread/threadImageAuthority";
import { galleryImageResource } from "../thread/ChatPane/parts/items/threadGalleryImageReadiness";
import type { RemoteImageReadiness } from "@/renderer/state/remoteServers/environmentSessions";
import { memo, useEffect, useSyncExternalStore } from "react";
import { attachmentImageUrl, type Attachment } from "./useAttachments";
import { ImageLightboxView } from "./ImageLightboxView";
import { lightboxImageKey, type LightboxImage } from "./lightboxTypes";
import { useThreadGalleryImages } from "../thread/useThreadGalleryImages";
import { threadVideosForLightbox, useThreadVideos } from "../thread/threadVideos";

export { ImageLightboxView } from "./ImageLightboxView";
export type { LightboxImage } from "./lightboxTypes";

type LightboxState = {
  images: readonly LightboxImage[];
  initialIndex: number;
  nonce: number;
  /**
   * Thread whose gallery opened this lightbox, when it was opened live. The
   * thread's gallery hook updates the image set through
   * {@link updateImageLightboxFromThread} as pending host-held blobs resolve.
   */
  liveThreadId: string | null;
  /** Composer of the surface that opened this lightbox: a thread id or a draft inbox key. */
  composerId: string | undefined;
  includeThreadVideos: boolean;
  dispose?: () => void;
};

let lightboxState: LightboxState | null = null;
let lightboxNonce = 0;
let attachmentOpenGeneration = 0;
const lightboxListeners = new Set<() => void>();

export function imageLightboxRevision(): number {
  return lightboxNonce;
}

function emitLightboxChange() {
  for (const listener of lightboxListeners) listener();
}

function subscribeLightbox(listener: () => void): () => void {
  lightboxListeners.add(listener);
  return () => {
    lightboxListeners.delete(listener);
  };
}

function getLightboxSnapshot(): LightboxState | null {
  return lightboxState;
}

/**
 * Thread galleries are collected newest first. Both the Media dock and the
 * lightbox display them chronologically instead: the earliest media on the
 * left, the latest on the right, so ArrowLeft steps back in time.
 */
function chronologicalGallery(newestFirst: readonly LightboxImage[]): LightboxImage[] {
  return [...newestFirst].reverse();
}

export function openImageLightbox(
  images: readonly LightboxImage[],
  initialIndex: number,
  options?: {
    readonly liveThreadId?: string;
    /** Composer that takes an edited image; defaults to the live thread's. */
    readonly composerId?: string;
    readonly includeThreadVideos?: boolean;
    /** `images` is a newest-first thread gallery; display it chronologically. */
    readonly newestFirst?: boolean;
    readonly onClose?: () => void;
  },
): void {
  if (images.length === 0) return;
  attachmentOpenGeneration++;
  lightboxState?.dispose?.();
  const clamped = Math.min(Math.max(0, initialIndex), images.length - 1);
  const newestFirst = options?.newestFirst === true;
  lightboxState = {
    images: newestFirst ? chronologicalGallery(images) : [...images],
    initialIndex: newestFirst ? images.length - 1 - clamped : clamped,
    nonce: ++lightboxNonce,
    liveThreadId: options?.liveThreadId ?? null,
    composerId: options?.composerId ?? options?.liveThreadId,
    includeThreadVideos: options?.includeThreadVideos ?? false,
    ...(options?.onClose ? { dispose: options.onClose } : {}),
  };
  emitLightboxChange();
}

/**
 * Replaces the open lightbox's image set when (and only when) it was opened
 * from the same thread's gallery. `images` and `videos` are newest first, as
 * the gallery collects them. The view relocates its current image by source,
 * so a pending image landing never changes what the user is looking at.
 */
export function updateImageLightboxFromThread(
  threadId: string | undefined,
  images: readonly LightboxImage[],
  videos?: readonly LightboxImage[],
): void {
  if (!lightboxState || threadId === undefined || lightboxState.liveThreadId !== threadId) return;
  if (lightboxState.images === images) return;
  const previousImages = new Map(
    lightboxState.images.map((image) => [lightboxImageKey(image), image]),
  );
  const threadVideos =
    videos ?? lightboxState.images.filter((image) => image.kind === "video").reverse();
  const media = chronologicalGallery(
    lightboxState.includeThreadVideos ? [...images, ...threadVideos] : images,
  );
  lightboxState = {
    ...lightboxState,
    images: media.map((image) => {
      const previous = previousImages.get(lightboxImageKey(image));
      const previewSrc = previous?.src === image.src ? previous.previewSrc : undefined;
      const updated = previewSrc ? { ...previous, ...image, previewSrc } : image;
      // Keep the active playback grant when only the surrounding gallery changed.
      return image.kind === "video" &&
        previous?.mediaLocation &&
        JSON.stringify(previous.mediaLocation) === JSON.stringify(image.mediaLocation)
        ? { ...updated, mediaLocation: previous.mediaLocation }
        : updated;
    }),
  };
  emitLightboxChange();
}

/** With `liveThreadId`, `images` is that thread's newest-first gallery. */
export function updateImageLightboxFromPreview(
  previewSrc: string,
  images: readonly LightboxImage[],
  liveThreadId?: string,
): void {
  if (!lightboxState?.images.some((image) => image.src === previewSrc)) return;
  lightboxState = {
    ...lightboxState,
    images: liveThreadId ? chronologicalGallery(images) : images,
    liveThreadId: liveThreadId ?? null,
  };
  emitLightboxChange();
}

/** A retired editor grant must not leave actions pointing at an expired resource. */
export function closeImageLightboxForSource(src: string): void {
  if (
    lightboxState?.liveThreadId === null &&
    lightboxState.images.some((image) => image.src === src)
  )
    closeImageLightbox();
}

export function openAttachmentLightbox(
  attachments: readonly Attachment[],
  initialIndex: number,
  imageUrlForPath?: (path: string) => string,
  remoteImageReadiness?: RemoteImageReadiness,
  composerId?: string,
): void {
  const composer = composerId ? { composerId } : {};
  const describe = (attachment: Attachment): LightboxImage => {
    const authority = attachment.source
      ? resolveThreadImageAuthority({
          id: "attachment-preview",
          ...(attachment.source.remoteServerId
            ? { remoteServerId: attachment.source.remoteServerId }
            : {}),
        })
      : undefined;
    const readiness = attachment.source
      ? authority?.kind === "managed"
        ? undefined
        : authority?.readiness
      : remoteImageReadiness;
    const src = attachmentImageUrl(
      attachment,
      readiness?.resolvePath ?? authority?.localImageUrl ?? imageUrlForPath,
    );
    return {
      src,
      ...(!attachment.previewUrl && readiness && (!src || src.startsWith("blob:"))
        ? { resource: galleryImageResource(readiness, attachment.path) }
        : {}),
      alt: attachment.name,
      fileName: attachment.name,
      ...(attachment.mimeType ? { mime: attachment.mimeType } : {}),
    };
  };
  if (!attachments.some((attachment) => isClientDraftAsset(attachment.path))) {
    openImageLightbox(attachments.map(describe), initialIndex, composer);
    return;
  }
  const generation = ++attachmentOpenGeneration;
  const cleanups: Array<() => void> = [];
  let disposed = false;
  const release = () => {
    disposed = true;
    for (const cleanup of cleanups.splice(0)) cleanup();
  };
  const openCachedDraft = (attachment: Attachment): LightboxImage | null => {
    const cachedSrc = resolveClientDraftAssetPreview(attachment.path);
    if (!cachedSrc) return null;
    cleanups.push(subscribeClientDraftAssetPreview(attachment.path, () => undefined));
    return {
      src: cachedSrc,
      alt: attachment.name,
      fileName: attachment.name,
      ...(attachment.mimeType ? { mime: attachment.mimeType } : {}),
      readBytes: async () =>
        new Uint8Array(await (await readDraftAsset(attachment)).blob.arrayBuffer()),
    };
  };
  const syncImages = attachments.map((attachment): LightboxImage | null =>
    isClientDraftAsset(attachment.path) ? openCachedDraft(attachment) : describe(attachment),
  );
  if (syncImages.every((image): image is LightboxImage => image !== null)) {
    openImageLightbox(syncImages, initialIndex, { ...composer, onClose: release });
    return;
  }
  void Promise.all(
    attachments.map(async (attachment, index): Promise<LightboxImage> => {
      const cached = syncImages[index];
      if (cached) return cached;
      const { blob } = await readDraftAsset(attachment);
      if (disposed || attachmentOpenGeneration !== generation) {
        release();
        throw new DOMException("Attachment preview closed", "AbortError");
      }
      const src = URL.createObjectURL(blob);
      cleanups.push(() => URL.revokeObjectURL(src));
      return {
        src,
        alt: attachment.name,
        fileName: attachment.name,
        mime: blob.type,
        readBytes: async () => new Uint8Array(await blob.arrayBuffer()),
      };
    }),
  )
    .then((images) => {
      if (disposed || attachmentOpenGeneration !== generation) {
        release();
        return;
      }
      openImageLightbox(images, initialIndex, { ...composer, onClose: release });
    })
    .catch((error: unknown) => {
      release();
      if (error instanceof DOMException && error.name === "AbortError") return;
      console.error("[poracode] draft image preview failed", error);
    });
}

export function closeImageLightbox(): void {
  attachmentOpenGeneration++;
  if (lightboxState === null) return;
  lightboxState.dispose?.();
  lightboxNonce++;
  lightboxState = null;
  emitLightboxChange();
}

export const ImageLightboxHost = memo(function ImageLightboxHost() {
  const state = useSyncExternalStore(subscribeLightbox, getLightboxSnapshot, getLightboxSnapshot);
  useEffect(() => closeImageLightbox, []);
  const gallery = useThreadGalleryImages(state?.liveThreadId ?? undefined, {
    lightbox: true,
    requestPending: false,
  });
  const mediaThreadId = state?.includeThreadVideos ? (state.liveThreadId ?? undefined) : undefined;
  const videos = useThreadVideos(mediaThreadId);
  useEffect(() => {
    if (mediaThreadId) {
      updateImageLightboxFromThread(
        mediaThreadId,
        gallery,
        threadVideosForLightbox(videos, mediaThreadId),
      );
    }
  }, [mediaThreadId, gallery, videos]);
  if (!state) return null;
  return (
    <ImageLightboxView
      key={state.nonce}
      images={state.images}
      initialIndex={state.initialIndex}
      composerId={state.composerId}
      onClose={closeImageLightbox}
    />
  );
});
