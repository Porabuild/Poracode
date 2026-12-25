import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { Film, Image as ImageIcon } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { localImageThumbUrl } from "@/shared/localImageThumb";
import type { EnvironmentImagePriority } from "@/shared/remote/clientEnvironmentImages";
import { floatingGlassSurfaceClass } from "@/renderer/components/layout/floatingGlass";
import { subscribeEmptyImage, useNotifyRevision } from "./lightboxSlideSource";
import { lightboxImageKey, type LightboxImage } from "./lightboxTypes";

/** Tiles kept warm around the open image. The strip itself shows about a dozen. */
const LIGHTBOX_STRIP_RADIUS = 12;
/** Tiles that fit in the strip; these load ahead of the off-screen buffer. */
const LIGHTBOX_VISIBLE_RADIUS = 6;

function lightboxThumbEdge(): number {
  const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
  // 3.25rem tile, at 2x device pixels, so the bitmap matches the painted size.
  return Math.ceil(52 * Math.max(1, dpr) * 2);
}

function displayThumb(url: string | undefined, edge: number): string {
  if (!url) return "";
  return localImageThumbUrl(url, edge) ?? url;
}

function stripPreviewPriority(
  distance: number,
  inView: boolean,
): EnvironmentImagePriority | undefined {
  if (distance <= LIGHTBOX_VISIBLE_RADIUS || inView) return "foreground";
  if (distance <= LIGHTBOX_STRIP_RADIUS) return "prefetch";
  return undefined;
}

/**
 * URL painted in one strip tile.
 *
 * Native `loading="lazy"` never starts inside this fixed overlay, so an
 * `<img>` with a URL must be eager and absolutely sized. A card or stand-in
 * wins over the full original so the tile does not decode the open image.
 */
function lightboxThumbSrc(
  item: LightboxImage,
  options: {
    edge: number;
    near: boolean;
    isActive: boolean;
    activeSrc: string;
    previewSnapshot: string;
  },
): string {
  if (item.kind === "video") return "";
  const { edge, near, isActive, activeSrc, previewSnapshot } = options;
  const card = displayThumb(previewSnapshot, edge);
  if (card) return card;
  if (item.previewSrc) return displayThumb(item.previewSrc, edge);
  if (item.stripPreviewSrc) return item.stripPreviewSrc;
  if (!near) return "";
  return (
    displayThumb(item.resource?.getSnapshot(), edge) ||
    displayThumb(item.src, edge) ||
    (isActive ? displayThumb(activeSrc, edge) : "")
  );
}

export function LightboxThumbnailStrip({
  images,
  activeIndex,
  activeSrc,
  onSelect,
}: {
  images: readonly LightboxImage[];
  activeIndex: number;
  activeSrc: string;
  onSelect: (index: number) => void;
}) {
  const { t } = useLingui();
  const [strip, setStrip] = useState<HTMLDivElement | null>(null);
  const [inView, setInView] = useState<ReadonlySet<number>>(() => new Set());
  const edge = lightboxThumbEdge();

  useLayoutEffect(() => {
    const el = strip?.querySelector<HTMLElement>(`[data-thumb-index="${activeIndex}"]`);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest", inline: "center", behavior: "auto" });
    }
  }, [activeIndex, strip]);

  useEffect(() => {
    if (!strip || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(
      (entries) => {
        setInView((current) => {
          const next = new Set(current);
          let changed = false;
          for (const entry of entries) {
            const index = Number(entry.target.getAttribute("data-thumb-index"));
            if (!Number.isInteger(index)) continue;
            if (entry.isIntersecting) {
              if (!next.has(index)) {
                next.add(index);
                changed = true;
              }
            } else if (next.delete(index)) changed = true;
          }
          return changed ? next : current;
        });
      },
      { root: strip, rootMargin: "120px", threshold: 0 },
    );
    const indexes = new Set(images.map((_, index) => index));
    for (const node of strip.querySelectorAll<HTMLElement>("[data-thumb-index]")) {
      const index = Number(node.getAttribute("data-thumb-index"));
      if (indexes.has(index)) observer.observe(node);
    }
    return () => observer.disconnect();
  }, [strip, images]);

  return (
    <div
      ref={setStrip}
      className={`${floatingGlassSurfaceClass} poracode-image-lightbox__strip`}
      data-poracode-lightbox-strip="true"
      role="list"
      aria-label={t`Image preview`}
    >
      {images.map((item, itemIndex) => (
        <LightboxStripThumb
          key={`${lightboxImageKey(item) ?? item.videoPath ?? "media"}:${itemIndex}`}
          item={item}
          itemIndex={itemIndex}
          count={images.length}
          active={itemIndex === activeIndex}
          priority={stripPreviewPriority(Math.abs(itemIndex - activeIndex), inView.has(itemIndex))}
          activeSrc={activeSrc}
          edge={edge}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}

function LightboxStripThumb({
  item,
  itemIndex,
  count,
  active,
  priority,
  activeSrc,
  edge,
  onSelect,
}: {
  item: LightboxImage;
  itemIndex: number;
  count: number;
  active: boolean;
  priority: EnvironmentImagePriority | undefined;
  activeSrc: string;
  edge: number;
  onSelect: (index: number) => void;
}) {
  const { t } = useLingui();
  const resource = item.resource;
  const [revision, bump] = useNotifyRevision();
  const isVideo = item.kind === "video";
  const trackPreview =
    priority !== undefined && !isVideo && resource?.subscribePreview !== undefined;
  // Stable per resource and priority: resubscribing drops the tile's hold on its
  // cached card for a moment, so an unrelated render must not do it.
  const subscribeCard = useCallback(
    (listener: () => void) =>
      trackPreview && resource?.subscribePreview
        ? resource.subscribePreview(() => {
            bump();
            listener();
          }, priority)
        : subscribeEmptyImage(),
    [trackPreview, resource, priority, bump],
  );
  const previewSnapshot = useSyncExternalStore(subscribeCard, () =>
    trackPreview ? (resource?.getPreviewSnapshot?.() ?? "") : "",
  );
  // Subscribing never fetches: without this request a tile only fills when the
  // transcript or a neighboring slide happened to load the same card.
  const requestCardForRevision = useEffectEvent(
    (target: LightboxImage["resource"], _revision: number) => {
      target?.requestPreview?.("foreground");
    },
  );
  // Only tiles in or near view ask. Off-screen tiles show a card that is already
  // cached, but in a full cache their requests would evict each other's cards.
  const needsCard = trackPreview && priority === "foreground" && previewSnapshot === "";
  useEffect(() => {
    if (!needsCard) return;
    // A gallery update resubscribes every tile in one effect pass. Ask after that
    // pass: a request made during it can evict the cards of tiles that have not
    // resubscribed yet, and each eviction updates the gallery again.
    let subscribed = true;
    queueMicrotask(() => {
      // `revision` asks again when a notification lapses a failure's retry window.
      if (subscribed) requestCardForRevision(resource, revision);
    });
    return () => {
      subscribed = false;
    };
  }, [needsCard, resource, revision]);
  const thumbSrc = lightboxThumbSrc(item, {
    edge,
    near: priority !== undefined,
    isActive: active,
    activeSrc,
    previewSnapshot,
  });
  const label = isVideo ? t`Video preview` : t`Open image ${itemIndex + 1} of ${count}`;
  return (
    <div role="listitem" className="shrink-0">
      <button
        type="button"
        data-thumb-index={itemIndex}
        className={`poracode-image-lightbox__thumb${active ? " poracode-image-lightbox__thumb--active" : ""}`}
        aria-label={label}
        aria-current={active ? "true" : undefined}
        title={item.alt || item.fileName || label}
        onClick={(event) => {
          event.stopPropagation();
          onSelect(itemIndex);
        }}
      >
        {isVideo ? (
          <Film className="size-4 text-muted" aria-hidden="true" />
        ) : thumbSrc ? (
          <img
            src={thumbSrc}
            alt=""
            draggable={false}
            decoding="async"
            className="poracode-image-lightbox__thumb-image"
          />
        ) : (
          <ImageIcon className="size-3.5 text-muted" aria-hidden="true" />
        )}
      </button>
    </div>
  );
}
