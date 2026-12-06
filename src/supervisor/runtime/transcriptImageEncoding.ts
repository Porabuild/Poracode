import type { RuntimeEvent } from "@/shared/contracts";
import { estimateRuntimeEventBytes } from "@/shared/runtimeEventSize";
import { RUNTIME_EVENT_MAX_SINGLE_EVENT_BYTES } from "./threadSession/runtimeEventBuffer";

/**
 * Raw bytes of all images inlined into one canonical transcript event.
 *
 * Base64 inflates this to about 4 MiB, half of the 8 MiB single-event bound
 * the supervisor enforces (`RUNTIME_EVENT_MAX_SINGLE_EVENT_BYTES`). An event
 * above the per-thread envelope is emitted alone, which is allowed; the host
 * then externalizes the inline image into its blob store, so this budget only
 * has to keep one event admissible. A producer that inlines several images
 * into one event divides this budget among them.
 */
export const TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES = 3 * 1024 * 1024;

/** Headroom for the envelope and serialization around one canonical event. */
const EVENT_HEADROOM_BYTES = 256 * 1024;

/**
 * Raw image bytes that still fit one event whose other content is `event`:
 * the single-event bound minus headroom and the event's own size, converted
 * from base64 back to raw bytes and capped at the per-event image budget.
 */
export function transcriptImageBudgetFor(event: RuntimeEvent): number {
  const room =
    RUNTIME_EVENT_MAX_SINGLE_EVENT_BYTES - EVENT_HEADROOM_BYTES - estimateRuntimeEventBytes(event);
  return Math.max(0, Math.min(TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES, Math.floor((room * 3) / 4)));
}

const MAX_INPUT_PIXELS = 64 * 1024 * 1024;
/** Re-encoded images never exceed this canvas, so a decode stays bounded in memory. */
const MAX_OUTPUT_PIXELS = 16 * 1024 * 1024;
const MAX_CONCURRENT_ENCODES = 2;
const MAX_QUEUED_ENCODES = 8;
const MIN_LONGEST_EDGE = 1024;
const MAX_ATTEMPTS = 4;
const WEBP_QUALITY = 85;
/** Target a little under the budget so the next attempt usually fits. */
const SHRINK_SAFETY = 0.9;

/** Formats forwarded byte-for-byte when they fit; every other decodable format is re-encoded. */
const PASSTHROUGH_MIME_BY_FORMAT: ReadonlyMap<string, string> = new Map([
  ["png", "image/png"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
]);

/**
 * Encode image bytes as a data URL of at most `maxBytes` raw bytes for the
 * transcript's inline image channel. Quality over pixels: png, jpeg, webp and
 * gif bytes that already fit are passed through untouched, and everything
 * else sharp can decode (larger images, and formats such as SVG that must never
 * reach a client as-is) is re-encoded as WebP at its original dimensions before
 * any downscaling, so the lightbox can still show small details. Undecodable
 * bytes yield `undefined`.
 */
export async function encodeTranscriptImage(
  bytes: Buffer,
  maxBytes: number,
): Promise<string | undefined> {
  if (bytes.length === 0 || !(maxBytes > 0)) return undefined;
  if (!(await acquireEncodeSlot())) return undefined;
  try {
    __transcriptImageEncodingTestHooks.onEncodeStart?.();
    return await encodeWithinSlot(bytes, maxBytes);
  } catch {
    // An unavailable image must not fail the tool call that produced it.
    return undefined;
  } finally {
    __transcriptImageEncodingTestHooks.onEncodeEnd?.();
    releaseEncodeSlot();
  }
}

async function encodeWithinSlot(bytes: Buffer, maxBytes: number): Promise<string | undefined> {
  const { default: sharp } = await import("sharp");
  const open = () => sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS });
  const metadata = await open().metadata();
  const passthroughMime = metadata.format
    ? PASSTHROUGH_MIME_BY_FORMAT.get(metadata.format)
    : undefined;
  const width = metadata.width ?? 0;
  // Animated inputs are re-encoded as their first frame, so use one page's height.
  const height = metadata.pageHeight ?? metadata.height ?? 0;
  if (!metadata.format || width <= 0 || height <= 0) return undefined;
  // `metadata()` throws above the pixel limit, so a small file that decodes
  // to a huge canvas is never forwarded to a client either.
  if (passthroughMime && bytes.length <= maxBytes) {
    // The header alone does not prove the file is intact; decode it once so a
    // truncated or corrupt file is never forwarded as-is.
    await open().stats();
    return `data:${passthroughMime};base64,${bytes.toString("base64")}`;
  }

  const render = (edge: number | undefined): Promise<Buffer> => {
    const image = open().rotate();
    return (
      edge === undefined
        ? image
        : image.resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
    )
      .webp({ quality: WEBP_QUALITY })
      .toBuffer();
  };
  let longestEdge = Math.max(width, height);
  // The first attempt already shrinks a canvas above the output pixel bound.
  let firstEdge: number | undefined;
  if (width * height > MAX_OUTPUT_PIXELS) {
    longestEdge = Math.floor(longestEdge * Math.sqrt(MAX_OUTPUT_PIXELS / (width * height)));
    firstEdge = longestEdge;
  }
  let encoded = await render(firstEdge);
  for (let attempt = 1; ; attempt += 1) {
    if (encoded.length <= maxBytes) return `data:image/webp;base64,${encoded.toString("base64")}`;
    if (attempt >= MAX_ATTEMPTS) return undefined;
    const factor = Math.sqrt(maxBytes / encoded.length) * SHRINK_SAFETY;
    const nextEdge = Math.max(MIN_LONGEST_EDGE, Math.floor(longestEdge * factor));
    // Already at the floor: another attempt would reproduce this result.
    if (nextEdge >= longestEdge) return undefined;
    longestEdge = nextEdge;
    encoded = await render(nextEdge);
  }
}

/**
 * Encode several images that share one event's budget. Sources are walked in
 * order and each readable one takes a slot until `maxImages` slots are held by
 * pending or encoded images; header-invalid sources never consume a slot. The
 * pending images are encoded smallest first, each within an equal share of what
 * is left of `totalBudget` across it and the images still pending, so a small
 * image leaves its unused bytes to the larger ones. An image that fails to
 * encode frees its slot, and the next unread source takes it. The successful
 * data URLs come back in the sources' original order.
 */
export async function encodeTranscriptImages(
  sources: readonly Buffer[],
  maxImages: number,
  totalBudget: number,
): Promise<string[]> {
  let sharp: (typeof import("sharp"))["default"];
  try {
    sharp = (await import("sharp")).default;
  } catch {
    return [];
  }
  let next = 0;
  const pending: Array<{ bytes: Buffer; index: number }> = [];
  const results = new Map<number, string>();
  let remaining = totalBudget;
  const fill = async (): Promise<void> => {
    while (results.size + pending.length < maxImages && next < sources.length) {
      const index = next;
      next += 1;
      const bytes = sources[index];
      if (bytes === undefined || bytes.length === 0) continue;
      try {
        const metadata = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
        if (metadata.format && (metadata.width ?? 0) > 0) pending.push({ bytes, index });
      } catch {
        // Not an image sharp can read: skip without using a slot.
      }
    }
  };
  for (;;) {
    await fill();
    pending.sort((a, b) => a.bytes.length - b.bytes.length || a.index - b.index);
    const smallest = pending.shift();
    if (!smallest) break;
    const { bytes, index } = smallest;
    const image = await encodeTranscriptImage(bytes, Math.floor(remaining / (pending.length + 1)));
    if (!image) continue;
    results.set(index, image);
    remaining -= decodedDataUrlBytes(image);
  }
  return [...results.entries()].sort((a, b) => a[0] - b[0]).map(([, image]) => image);
}

function decodedDataUrlBytes(dataUrl: string): number {
  const payload = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return (payload.length * 3) / 4 - padding;
}

/**
 * Every caller shares this gate: a burst of large images (several threads, or
 * many images in one tool result) must neither hold several decoded canvases
 * at once nor queue without bound. Past the queue limit the image is skipped.
 */
let activeEncodes = 0;
const waitingEncodes: Array<() => void> = [];

async function acquireEncodeSlot(): Promise<boolean> {
  if (activeEncodes < MAX_CONCURRENT_ENCODES) {
    activeEncodes += 1;
    return true;
  }
  if (waitingEncodes.length >= MAX_QUEUED_ENCODES) return false;
  // The releaser hands its slot over, so the active count stays unchanged.
  await new Promise<void>((resolve) => waitingEncodes.push(resolve));
  return true;
}

function releaseEncodeSlot(): void {
  const next = waitingEncodes.shift();
  if (next) next();
  else activeEncodes -= 1;
}

/** Test seam: observe when an encode holds a slot. Production never sets these. */
export const __transcriptImageEncodingTestHooks: {
  onEncodeStart?: () => void;
  onEncodeEnd?: () => void;
} = {};
