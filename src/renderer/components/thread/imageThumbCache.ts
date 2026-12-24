/**
 * Finished page-side thumbnails, kept across unmounts. Building one costs tens
 * of milliseconds of main-thread bitmap work, and a thread switch remounts
 * every media tile, so revisiting a thread must not rebuild them.
 *
 * The cache owns the blob URLs. Mounted tiles retain their entry, and an evicted
 * URL is revoked only after its last tile lets go.
 */
interface ImageThumb {
  readonly src: string;
  readonly url: string;
  retainCount: number;
  evicted: boolean;
}

const MAX_THUMBS = 96;
/** Data-URL sources are the keys, so bound the text they keep alive too. */
const MAX_SOURCE_CHARS = 32 * 1024 * 1024;

/**
 * Nested by source, then request, so multi-megabyte data URLs are never
 * concatenated into a combined key. Sources are ordered least recently used first.
 */
const thumbsBySrc = new Map<string, Map<string, ImageThumb>>();
let thumbCount = 0;
let sourceChars = 0;

function revokeIfUnused(thumb: ImageThumb) {
  if (thumb.evicted && thumb.retainCount === 0 && thumb.url.startsWith("blob:")) {
    URL.revokeObjectURL(thumb.url);
  }
}

function evictThumb(thumb: ImageThumb) {
  thumb.evicted = true;
  thumbCount -= 1;
  revokeIfUnused(thumb);
}

function evictSource(src: string) {
  const thumbs = thumbsBySrc.get(src);
  if (!thumbs) return;
  thumbsBySrc.delete(src);
  sourceChars -= src.length;
  for (const thumb of thumbs.values()) evictThumb(thumb);
}

/** Pure lookup, safe during render. */
export function peekImageThumb(src: string, request: string): ImageThumb | null {
  return thumbsBySrc.get(src)?.get(request) ?? null;
}

export function storeImageThumb(src: string, request: string, url: string): ImageThumb {
  const thumb: ImageThumb = { src, url, retainCount: 0, evicted: false };
  let thumbs = thumbsBySrc.get(src);
  if (thumbs) {
    thumbsBySrc.delete(src);
  } else {
    thumbs = new Map();
    sourceChars += src.length;
  }
  thumbsBySrc.set(src, thumbs);
  const replaced = thumbs.get(request);
  thumbs.set(request, thumb);
  thumbCount += 1;
  if (replaced) evictThumb(replaced);
  for (const oldest of thumbsBySrc.keys()) {
    if (oldest === src || (thumbCount <= MAX_THUMBS && sourceChars <= MAX_SOURCE_CHARS)) break;
    evictSource(oldest);
  }
  return thumb;
}

/** Hold a thumbnail while a tile shows it; call the result to let go. */
export function retainImageThumb(thumb: ImageThumb): () => void {
  thumb.retainCount += 1;
  const thumbs = thumbsBySrc.get(thumb.src);
  if (thumbs && !thumb.evicted) {
    thumbsBySrc.delete(thumb.src);
    thumbsBySrc.set(thumb.src, thumbs);
  }
  return () => {
    thumb.retainCount -= 1;
    revokeIfUnused(thumb);
  };
}

export function clearImageThumbs(): void {
  for (const src of [...thumbsBySrc.keys()]) evictSource(src);
}
