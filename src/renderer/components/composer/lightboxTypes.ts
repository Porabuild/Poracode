import type { ProjectLocation } from "@/shared/contracts";
import type { EnvironmentImagePriority } from "@/shared/remote/clientEnvironmentImages";

/** A pre-resolved image or video for the lightbox: a renderable URL plus an accessible label. */
export interface LightboxImage {
  /** Media kind; defaults to `"image"`. */
  kind?: "image" | "video";
  /** Renderable media URL — a `data:`, `poracode-local://`, or remote URL. */
  src: string;
  /** Already-displayed thumbnail to retain until the original is decoded. */
  previewSrc?: string;
  /**
   * Tiny host stand-in for the thumbnail strip only. The stage must not use
   * it: the bitmap is a few dozen pixels and has no layout dimensions.
   */
  stripPreviewSrc?: string;
  width?: number;
  height?: number;
  /** Accessible label / alt text. */
  alt?: string;
  /** Original download name and MIME type, retained when the display URL is opaque. */
  fileName?: string;
  mime?: string;
  /** Page this picture was captured from; it goes along with prompts written on it. */
  sourceUrl?: string;
  /** Local or remote workspace path for requesting video playback grants. */
  videoPath?: string;
  /** Project location used to request video media grants. */
  mediaLocation?: ProjectLocation;
  /** Optional owner-supplied byte read (e.g. the pinned client that issued a media grant). */
  readBytes?: () => Promise<Uint8Array<ArrayBuffer>>;
  /**
   * Stable cache coordinate. `request` loads the full original for the open
   * image. Preview methods read the host's downscaled card for the strip and
   * for neighboring slides, and do not start that original fetch.
   */
  resource?: {
    key: string;
    subscribe: (listener: () => void, priority?: EnvironmentImagePriority) => () => void;
    getSnapshot: () => string;
    request: (priority?: EnvironmentImagePriority) => void;
    getPreviewSnapshot?: () => string;
    subscribePreview?: (listener: () => void, priority?: EnvironmentImagePriority) => () => void;
    requestPreview?: (priority?: EnvironmentImagePriority) => void;
  };
}

/** Identity of an image across live-gallery updates: its cache coordinate, else its source. */
export function lightboxImageKey(image: LightboxImage | undefined): string | undefined {
  return image?.resource?.key ?? image?.src;
}

/**
 * Identity of a stage image. Keyed by the resource (else the opener's preview,
 * else the source) rather than the original or the painted placeholder, so
 * neither swapping the placeholder for the decoded original nor a live-gallery
 * update that drops `previewSrc` counts as a new image.
 */
export function lightboxStageKey(image: LightboxImage): string {
  return image.kind === "video"
    ? (image.videoPath ?? image.src)
    : (image.resource?.key ?? image.previewSrc ?? image.src);
}

/**
 * React keys for every gallery entry. Each entry keeps its stage key for as
 * long as the gallery holds it, so a slide that was a neighbor keeps its DOM
 * node when it becomes the current slide. The key is `${occurrence}:${identity}`
 * with the occurrence number always present (0 for the first entry of an
 * identity): the numeric prefix ends at the first colon, so no identity, not
 * even one shaped like another's suffixed key (`a#1`), can collide with a
 * sibling, and keys do not change across navigation.
 */
export function lightboxSlideKeys(images: readonly LightboxImage[]): string[] {
  const seen = new Map<string, number>();
  return images.map((image) => {
    const identity = lightboxStageKey(image);
    const occurrence = seen.get(identity) ?? 0;
    seen.set(identity, occurrence + 1);
    return `${occurrence}:${identity}`;
  });
}
