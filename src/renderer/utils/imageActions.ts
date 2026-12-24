import { readBridge } from "@/renderer/bridge";
import { mainProcessFetch } from "@/renderer/state/remoteServers/mainProcessFetch";

/** Read originals through the desktop bridge for local URLs, or fetch remote/inline URLs. */
export async function fetchImageBytes(src: string): Promise<Uint8Array<ArrayBuffer>> {
  if (/^(?:poracode|lightcode)-local:\/\//.test(src)) {
    return new Uint8Array(await readBridge().readLocalImageFile({ url: src }));
  }
  // Images can display without CORS permission, but renderer fetch cannot read their bytes.
  // Desktop HTTP reads use the off-main bridge; the PWA keeps browser fetch semantics.
  if (/^https?:\/\//i.test(src)) {
    const response = await mainProcessFetch(src);
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Failed to load image (${response.status})`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }
  const response = await fetch(src);
  if (!response.ok) throw new Error(`Failed to load image (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

interface ImageBytesSource {
  src: string;
  mime?: string;
  readBytes?: () => Promise<Uint8Array<ArrayBuffer>>;
}

/** Decode image bytes onto a same-origin canvas, scaled down when it exceeds `maxPixels`. */
export async function decodeImageToCanvas(
  data: Uint8Array<ArrayBuffer>,
  mime: string = "",
  maxPixels: number = Infinity,
): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  try {
    // HTMLImageElement also decodes SVG, which createImageBitmap does not support everywhere.
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, Math.sqrt(maxPixels / (image.naturalWidth * image.naturalHeight)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(image.naturalWidth * scale);
    canvas.height = Math.floor(image.naturalHeight * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx || !canvas.width || !canvas.height) throw new Error("Unable to decode image");
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function encodeCanvas(
  canvas: HTMLCanvasElement,
  mime: "image/png" | "image/jpeg",
): Promise<Uint8Array<ArrayBuffer>> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, 0.92));
  if (!blob) throw new Error("Unable to encode image");
  return new Uint8Array(await blob.arrayBuffer());
}

/** Both desktop and browser clipboards accept PNG; keep saved originals unchanged. */
export async function toClipboardPngBytes(source: ImageBytesSource) {
  const data = source.readBytes ? await source.readBytes() : await fetchImageBytes(source.src);
  // Inspect the bytes as galleries and attachment URLs need not carry MIME metadata.
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return data;
  }
  return encodeCanvas(await decodeImageToCanvas(data, source.mime), "image/png");
}
