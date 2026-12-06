/* oxlint-disable jsx-a11y/media-has-caption -- Agent-provided video files have no caption track in the resource contract. */
import type { MouseEvent as ReactMouseEvent, RefObject } from "react";
import { useState } from "react";
import { Button } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { useFileMediaSource } from "@/renderer/components/media/useFileMediaSource";
import { chatVideoFilePath } from "@/shared/chatVideo";
import { MIN_SCALE } from "./useImageLightboxZoom";
import { PAGER_GAP_PX } from "./lightboxPagerMath";
import type {
  LightboxSlideRegistry,
  LightboxSlidePosition,
  LightboxSlideSource,
} from "./lightboxSlideSource";
import type { LightboxImage } from "./lightboxTypes";

/** Zoom and pan of the open image; only the current slide takes part in them. */
export interface LightboxSlideZoom {
  imageRef: RefObject<HTMLImageElement | null>;
  scale: number;
  pan: { x: number; y: number };
  animate: boolean;
  interacting: boolean;
  onDoubleClick: (event: ReactMouseEvent<HTMLImageElement>) => void;
  onImageLoad: () => void;
}

const SLIDE_OFFSETS = { previous: -1, current: 0, next: 1 } as const;

/**
 * One page of the lightbox track, laid over the whole stage and shifted by one
 * stage width plus the gap per step from the current slide. A neighbor paints
 * as an inert picture; the current slide carries zoom, pan and the video player.
 * The same `<img>` serves a slide as neighbor and as current, so promoting a
 * neighbor never remounts it.
 */
export function ImageLightboxSlide(props: {
  image: LightboxImage;
  position: LightboxSlidePosition;
  source: LightboxSlideSource;
  registry: LightboxSlideRegistry;
  /** Required for the current slide. */
  zoom?: LightboxSlideZoom;
}) {
  const { t } = useLingui();
  const { image, position, source, registry, zoom } = props;
  const isCurrent = position === "current";
  const offset = SLIDE_OFFSETS[position];
  const { fullSrc, placeholderSrc, displaySrc, showingPlaceholder } = source;
  // Gallery images carry no dimensions, so the placeholder reports its own
  // natural size on load; the slide is sized from it before the original swaps in.
  const placeholderSize = placeholderSrc
    ? registry.placeholderSizes.get(placeholderSrc)
    : undefined;
  const knownSize =
    image.width && image.height ? { width: image.width, height: image.height } : placeholderSize;
  // An image opened from a card keeps the card's aspect box even while that
  // card is its own original (no separate placeholder), so the later swap to
  // the real original never resizes the stage.
  const sizedFromCard = Boolean(placeholderSrc) || Boolean(image.previewSrc);
  const imageZoom = isCurrent ? zoom : undefined;

  return (
    <div
      className="poracode-image-lightbox__slide"
      data-slide={position}
      aria-hidden={isCurrent ? undefined : true}
      style={
        offset === 0
          ? undefined
          : { transform: `translateX(calc(${offset} * (100% + ${PAGER_GAP_PX}px)))` }
      }
    >
      {isCurrent && image.kind === "video" ? (
        <LightboxVideoPlayer key={image.videoPath ?? image.src} item={image} />
      ) : displaySrc ? (
        <img // eslint-disable-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- the stage handles pointer-drag panning and pinch; keyboard image navigation remains on the dialog
          ref={imageZoom?.imageRef}
          className={`poracode-image-lightbox__image${imageZoom && imageZoom.scale > MIN_SCALE ? " poracode-image-lightbox__image--zoomed" : ""}${imageZoom?.interacting ? " poracode-image-lightbox__image--interacting" : ""}`}
          src={displaySrc}
          alt={isCurrent ? (image.alt ?? "") : ""}
          style={{
            ...(imageZoom
              ? {
                  transform: `translate3d(${imageZoom.pan.x}px, ${imageZoom.pan.y}px, 0) scale(${imageZoom.scale})`,
                  ...(imageZoom.animate ? {} : { transition: "none" }),
                }
              : {}),
            ...(sizedFromCard && knownSize
              ? {
                  width: `min(100%, calc(100cqh * ${knownSize.width} / ${knownSize.height}))`,
                  aspectRatio: `${knownSize.width} / ${knownSize.height}`,
                }
              : {}),
            ...(showingPlaceholder && !knownSize ? { visibility: "hidden" as const } : {}),
          }}
          onClick={imageZoom ? (event) => event.stopPropagation() : undefined}
          onDoubleClick={imageZoom?.onDoubleClick}
          onLoad={(event) => {
            const loaded = event.currentTarget;
            const loadedSrc = loaded.getAttribute("src");
            if (
              placeholderSrc &&
              loadedSrc === placeholderSrc &&
              loaded.naturalWidth > 0 &&
              loaded.naturalHeight > 0
            ) {
              registry.recordPlaceholderSize(
                placeholderSrc,
                loaded.naturalWidth,
                loaded.naturalHeight,
              );
            }
            // A slide painting the original itself proves it loads.
            if (fullSrc && loadedSrc === fullSrc) registry.markDecoded(fullSrc);
            imageZoom?.onImageLoad();
          }}
          onError={(event) => {
            if (fullSrc && event.currentTarget.getAttribute("src") === fullSrc) {
              registry.markFailed(fullSrc);
            }
          }}
          decoding="async"
          draggable={false}
        />
      ) : isCurrent ? (
        <span role="status">{t`Loading…`}</span>
      ) : null}
    </div>
  );
}

function LightboxVideoPlayer({ item }: { item: LightboxImage }) {
  const { t } = useLingui();
  const isDirectUrl = /^(https?:\/\/|blob:|data:)/iu.test(item.src);
  const path = isDirectUrl ? "" : (item.videoPath ?? chatVideoFilePath(item.src) ?? item.src);
  const [reload, setReload] = useState(0);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const { source, failed } = useFileMediaSource(
    !isDirectUrl && path ? (item.mediaLocation ?? null) : null,
    path,
    0,
    reload,
  );
  const resolvedUrl = isDirectUrl ? item.src : source?.url;
  const unavailable = isDirectUrl ? failedUrl === resolvedUrl : failed || failedUrl === resolvedUrl;

  if (resolvedUrl && !unavailable) {
    return (
      <video
        ref={ownVideoPlayer}
        src={resolvedUrl}
        controls
        playsInline
        autoPlay
        aria-label={item.alt || item.fileName || t`Video preview`}
        className="max-h-full max-w-full rounded-lg bg-black object-contain"
        onError={() => setFailedUrl(resolvedUrl)}
      />
    );
  }

  if (unavailable) {
    return (
      <ContentSurface className="flex flex-col items-center gap-2 px-4 py-3 text-sm text-muted">
        <span role="status">
          <Trans>This media preview is unavailable.</Trans>
        </span>
        <Button
          variant="ghost"
          size="sm"
          onPress={() => {
            setFailedUrl(null);
            setReload((value) => value + 1);
          }}
        >
          <Trans>Retry</Trans>
        </Button>
      </ContentSurface>
    );
  }

  return <span role="status">{t`Loading…`}</span>;
}

function ownVideoPlayer(player: HTMLVideoElement | null) {
  if (!player) return;
  return () => {
    player.pause();
    player.removeAttribute("src");
    player.load();
  };
}
