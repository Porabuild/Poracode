import { type SyntheticEvent, useEffect, useRef, useState } from "react";
import { localImageThumbUrl } from "@/shared/localImageThumb";
import { peekImageThumb, retainImageThumb, storeImageThumb } from "./imageThumbCache";
import { downsampleLoadedImage, type ImageThumbOptions } from "./imageThumbDownsample";

interface DownsampledImageSrcOptions extends ImageThumbOptions {
  /** Separates cached thumbnails of tiles that share a budget but render at different sizes. */
  cacheVariant?: string;
}

/**
 * Small-tile source for `src`, sized for a tile up to `cssPx` CSS pixels.
 * Desktop local files load a host-resized thumbnail directly. Other sources
 * paint `src` first, then swap in a device-pixel thumbnail once it loads; wire
 * `onLoad` and `onError` to the same <img> that renders `displaySrc`.
 */
export function useDownsampledImageSrc(
  src: string,
  cssPx: number,
  options: DownsampledImageSrcOptions = {},
) {
  const scale =
    options.resolutionScale !== undefined &&
    Number.isFinite(options.resolutionScale) &&
    options.resolutionScale > 0
      ? options.resolutionScale
      : 1;
  const dpr = (window.devicePixelRatio || 1) * scale;
  const fit = options.fit === "contain" ? "contain" : "cover";
  const align = options.align === "start" ? "start" : "center";
  // Results are keyed to the full request so a stale bitmap can never swap
  // into a tile whose source, size, crop, or resolution changed mid-flight.
  const variant = options.cacheVariant ? `|${options.cacheVariant}` : "";
  const request = `${cssPx}|${fit}|${align}|${scale}|${window.devicePixelRatio || 1}${variant}`;
  const localThumb = localImageThumbUrl(src, cssPx * dpr);
  const requestRef = useRef({ src, request });
  // A thumbnail finished on an earlier visit paints on the first render.
  const [held, setHeld] = useState(() => ({ src, request, thumb: peekImageThumb(src, request) }));
  const heldIsCurrent = held.src === src && held.request === request;
  if (!heldIsCurrent) setHeld({ src, request, thumb: peekImageThumb(src, request) });
  const thumb = heldIsCurrent ? held.thumb : null;
  const displaySrc = localThumb ?? thumb?.url ?? src;

  useEffect(() => {
    requestRef.current = { src, request };
  }, [src, request]);

  useEffect(() => (thumb ? retainImageThumb(thumb) : undefined), [thumb]);

  // An evicted thumbnail can be revoked before a hidden or lazy tile loads it.
  const onError = () => {
    if (thumb) setHeld({ src, request, thumb: null });
  };

  const onLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    if (displaySrc !== src) return;
    const requestUnchanged = () =>
      requestRef.current.src === src && requestRef.current.request === request;
    const img = event.currentTarget;
    void downsampleLoadedImage(img, {
      fit,
      align,
      resolutionScale: scale,
      // A tile hidden with its panel stays connected and never loads again, so
      // only a removed tile may skip its thumbnail.
      isWanted: () => img.isConnected && requestUnchanged(),
    }).then((url) => {
      if (!url) return;
      // The <img> may already hold another source, so this result is unusable.
      if (!requestUnchanged()) {
        if (url.startsWith("blob:")) URL.revokeObjectURL(url);
        return;
      }
      // An unmounted tile still pays off: the next visit reuses the thumbnail.
      setHeld({ src, request, thumb: storeImageThumb(src, request, url) });
    });
  };

  return { displaySrc, onLoad, onError };
}
