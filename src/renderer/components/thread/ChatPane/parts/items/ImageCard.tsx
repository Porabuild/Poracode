import { toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { Check, Copy, Download, Maximize2 } from "lucide-react";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import { fetchImageBytes, toClipboardPngBytes } from "@/renderer/utils/imageActions";
import { readBridge } from "@/renderer/bridge";
import {
  imageLightboxRevision,
  openImageLightbox,
  updateImageLightboxFromPreview,
  type LightboxImage,
} from "@/renderer/components/composer/ImageLightbox";
import {
  getThreadGalleryImages,
  openThreadGallery,
} from "@/renderer/components/thread/useThreadGalleryImages";
import { useChatPaneActions } from "../../chatPaneActionsContext";
import { friendlyError } from "@/shared/messages";
import {
  chatInlineImageClass,
  getCachedInlineImageDimensions,
  inlineImageDimensionCacheKey,
  rememberInlineImageDimensions,
  reserveInlineImageSlot,
  resolveInlineImageDimensions,
} from "./chatImageClass";
import type { ImageViewSource } from "./imageViewSource";

interface ImageCardProps {
  source: ImageViewSource;
  className?: string;
  imageClassName?: string;
  isBlock?: boolean;
  /** `"tile"` fills a mosaic grid cell with `object-cover`; `"inline"` keeps intrinsic sizing. */
  layout?: "inline" | "tile";
  /** Optional non-interactive overlay rendered inside the preview button (e.g. `+N` overflow). */
  overlay?: ReactNode;
  /** Number of additional hidden images represented by this overflow tile, for screen readers. */
  overflowCount?: number;
  /** Whether to render the corner copy/download/preview toolbar (defaults to true). */
  showActions?: boolean;
  /** Keep an in-flight lightbox preview upgrade alive if an ephemeral host (e.g. hover popover) unmounts on click. */
  persistPreviewUpgrade?: boolean;
  /** Called right after the card opens the fullscreen preview. */
  onPreviewOpen?: () => void;
  viewportRef?: Ref<HTMLSpanElement>;
  /**
   * Called when the user signals they may open the preview: the pointer
   * resting on the card, pressing it, or keyboard focus. A card that displays
   * a downscaled variant uses it to warm the full-resolution image before the
   * click. May be called more than once. Touch pointers are ignored: a touch
   * that starts a scroll is not intent.
   */
  onPreviewIntent?: () => void;
  /**
   * When the displayed `source.src` is a downscaled variant, resolves the
   * full-resolution URL on demand for preview/copy/download. Resolves ""
   * when unavailable; actions report the failure without using card bytes.
   */
  resolveFullSrc?: () => Promise<string>;
  /**
   * Cache coordinate of the full-resolution original. The lightbox opened from
   * a card with this resource keeps upgrading through it, so a failed or slow
   * `resolveFullSrc` does not leave the downscaled card as the final image. The
   * failure is still reported.
   */
  fullResource?: NonNullable<LightboxImage["resource"]>;
  /** Called when the displayed `source.src` cannot be loaded or decoded. */
  onSourceError?: () => void;
}

const PREVIEW_INTENT_DWELL_MS = 150;

interface CardLoadState {
  readonly src: string;
  readonly key: string | undefined;
  readonly loaded: boolean;
  readonly naturalWidth: number | undefined;
  readonly naturalHeight: number | undefined;
}

function initialCardLoadState(src: string, key: string | undefined): CardLoadState {
  const cached = key ? getCachedInlineImageDimensions(key) : undefined;
  return {
    src,
    key,
    loaded: false,
    naturalWidth: cached?.width,
    naturalHeight: cached?.height,
  };
}

/**
 * Shared interactive image used by tool results, message image blocks, and
 * markdown images. A span root keeps the card valid inside markdown paragraphs.
 */
export const ImageCard = memo(function ImageCard({
  source,
  className,
  imageClassName,
  isBlock = false,
  layout = "inline",
  overlay,
  overflowCount,
  showActions = true,
  persistPreviewUpgrade = false,
  onPreviewOpen,
  viewportRef,
  resolveFullSrc,
  fullResource,
  onPreviewIntent,
  onSourceError,
}: ImageCardProps) {
  const isTile = layout === "tile";
  const { t } = useLingui();
  const imageAlt = source.alt || t`Image`;
  // Thread-wide gallery: opening any transcript image offers prev/next across
  // every image in the loaded history. Resolved click-time (no store
  // subscription) so rows never re-render on unrelated ticks. Falls back to a
  // single-image preview when rendered outside a thread.
  const threadId = useChatPaneActions()?.threadId;
  const imageRef = useRef<HTMLImageElement>(null);
  const intentTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    return () => {
      if (intentTimer.current !== undefined) clearTimeout(intentTimer.current);
    };
  }, []);
  const previewRequest = useRef({ src: source.src, threadId, version: 0 });
  useEffect(() => {
    const owner = { src: source.src, threadId, version: 0 };
    previewRequest.current = owner;
    return () => {
      if (!persistPreviewUpgrade) owner.version++;
    };
  }, [persistPreviewUpgrade, source.src, threadId]);
  const fullSource = async (): Promise<ImageViewSource> => {
    if (!resolveFullSrc) return source;
    const full = await resolveFullSrc();
    if (!full) throw new Error(t`Failed to load`);
    return full !== source.src ? { ...source, src: full } : source;
  };
  const openWith = (full: ImageViewSource) => {
    if (threadId) {
      const gallery = getThreadGalleryImages(threadId);
      if (gallery.some((img) => img.src === full.src)) {
        openThreadGallery(gallery, full.src, 0, threadId);
        return;
      }
    }
    openImageLightbox(
      [{ src: full.src, alt: imageAlt, mime: source.mime, fileName: source.fileName }],
      0,
      threadId ? { composerId: threadId } : undefined,
    );
  };
  const openPreview = () => {
    if (!source.src) return;
    onPreviewOpen?.();
    const owner = previewRequest.current;
    const request = ++owner.version;
    // Without a display variant the preview opens synchronously, as before.
    if (!resolveFullSrc) {
      openWith(source);
      return;
    }
    // The displayed variant can be EXIF-rotated relative to source metadata.
    const cached = dimensionKey ? getCachedInlineImageDimensions(dimensionKey) : undefined;
    const reconciled = resolveInlineImageDimensions(
      source.width,
      source.height,
      cached?.width,
      cached?.height,
    );
    const width = imageRef.current?.naturalWidth || reconciled?.width || source.width;
    const height = imageRef.current?.naturalHeight || reconciled?.height || source.height;
    const dimensions = width && height ? { width, height } : {};
    const readBytes = async () => fetchImageBytes((await fullSource()).src);
    openImageLightbox(
      [
        {
          src: source.src,
          previewSrc: source.src,
          alt: imageAlt,
          mime: source.mime,
          fileName: source.fileName,
          ...dimensions,
          ...(fullResource ? { resource: fullResource } : {}),
          readBytes,
        },
      ],
      0,
      threadId ? { composerId: threadId } : undefined,
    );
    const revision = imageLightboxRevision();
    // The lightbox the user is still looking at: nothing replaced it, and no
    // newer open of this card took over.
    const isCurrent = () =>
      owner === previewRequest.current &&
      request === owner.version &&
      revision === imageLightboxRevision();
    void fullSource()
      .then((full) => {
        if (isCurrent()) {
          const image = {
            src: full.src,
            previewSrc: source.src,
            alt: imageAlt,
            mime: source.mime,
            fileName: source.fileName,
            ...dimensions,
            ...(fullResource ? { resource: fullResource } : {}),
          };
          const gallery = threadId ? getThreadGalleryImages(threadId, { lightbox: true }) : [];
          const galleryIndex = gallery.findIndex(
            (candidate) =>
              candidate.src === full.src ||
              candidate.resource?.getSnapshot() === full.src ||
              (fullResource !== undefined && candidate.resource?.key === fullResource.key),
          );
          const inGallery = galleryIndex >= 0;
          updateImageLightboxFromPreview(
            source.src,
            inGallery
              ? gallery.map((candidate, index) =>
                  index === galleryIndex ? { ...candidate, ...image } : candidate,
                )
              : [image],
            inGallery ? threadId : undefined,
          );
        }
      })
      .catch((error) => {
        if (!isCurrent()) return;
        // The open lightbox keeps upgrading through its resource, so a slow
        // original must not strand the card as a single-image dialog: attach the
        // live gallery around the same image so prev/next still work.
        if (fullResource && threadId) {
          const gallery = getThreadGalleryImages(threadId, { lightbox: true });
          const galleryIndex = gallery.findIndex(
            (candidate) => candidate.resource?.key === fullResource.key,
          );
          if (galleryIndex >= 0) {
            const image = {
              src: source.src,
              previewSrc: source.src,
              alt: imageAlt,
              mime: source.mime,
              fileName: source.fileName,
              ...dimensions,
              resource: fullResource,
              readBytes,
            };
            updateImageLightboxFromPreview(
              source.src,
              gallery.map((candidate, index) =>
                index === galleryIndex ? { ...candidate, ...image } : candidate,
              ),
              threadId,
            );
          }
        }
        toast.danger(friendlyError(error));
      });
  };
  // Let the browser paint decoded images without waiting for React's load
  // handler. In particular, reopening a thread can mount an already-cached
  // image before its load event is delivered. Hiding it until that event adds
  // a blank frame and a fresh fade even though the bytes are already available.
  // An empty source keeps the reserved slot without issuing an <img src="">.
  const hasSource = source.src.length > 0;
  const isInline = source.src.startsWith("data:");
  const dimensionKey = inlineImageDimensionCacheKey(source);
  // Reset for a replacement resource before it paints, without remounting the
  // card or briefly treating the new URI as the previous image's loaded state.
  const [loadState, setLoadState] = useState<CardLoadState>(() =>
    initialCardLoadState(source.src, dimensionKey),
  );
  if (loadState.src !== source.src || loadState.key !== dimensionKey) {
    setLoadState(initialCardLoadState(source.src, dimensionKey));
  }
  useLayoutEffect(() => {
    const img = imageRef.current;
    if (!img || !hasSource || !img.complete) return;
    const { naturalWidth, naturalHeight } = img;
    if (naturalWidth <= 0 || naturalHeight <= 0) return;
    if (dimensionKey) rememberInlineImageDimensions(dimensionKey, naturalWidth, naturalHeight);
    setLoadState((prev) =>
      prev.src === source.src &&
      prev.key === dimensionKey &&
      prev.loaded &&
      prev.naturalWidth === naturalWidth &&
      prev.naturalHeight === naturalHeight
        ? prev
        : {
            src: source.src,
            key: dimensionKey,
            loaded: true,
            naturalWidth,
            naturalHeight,
          },
    );
  }, [dimensionKey, hasSource, source.src]);
  const loaded = isInline || (loadState.src === source.src && loadState.loaded);
  const showPreview = !loaded && Boolean(source.preview);
  const naturalWidth = loadState.key === dimensionKey ? loadState.naturalWidth : undefined;
  const naturalHeight = loadState.key === dimensionKey ? loadState.naturalHeight : undefined;
  const slotDimensions = resolveInlineImageDimensions(
    source.width,
    source.height,
    naturalWidth,
    naturalHeight,
  );
  // Reserve the final box up front so the transcript never reflows when a
  // fetched image lands. Inline `data:` images paint immediately and keep the
  // natural `w-auto` sizing; mosaic tiles fill their fixed grid cell directly.
  const reservedSlot =
    isInline || isTile
      ? undefined
      : reserveInlineImageSlot(slotDimensions?.width, slotDimensions?.height);
  const clearIntentTimer = () => {
    if (intentTimer.current === undefined) return;
    clearTimeout(intentTimer.current);
    intentTimer.current = undefined;
  };
  const previewIntentHandlers =
    onPreviewIntent && hasSource
      ? {
          onPointerEnter: (event: ReactPointerEvent<HTMLSpanElement>) => {
            if (event.pointerType === "touch") return;
            clearIntentTimer();
            intentTimer.current = setTimeout(() => {
              intentTimer.current = undefined;
              onPreviewIntent();
            }, PREVIEW_INTENT_DWELL_MS);
          },
          onPointerLeave: clearIntentTimer,
          onPointerDown: (event: ReactPointerEvent<HTMLSpanElement>) => {
            if (event.pointerType === "touch") return;
            clearIntentTimer();
            onPreviewIntent();
          },
          onFocus: () => onPreviewIntent(),
        }
      : {};

  return (
    <span
      ref={viewportRef}
      {...previewIntentHandlers}
      className={
        isTile
          ? `poracode-image-card relative block size-full overflow-hidden content-surface${className ? ` ${className}` : ""}`
          : `poracode-image-card relative self-start ${isBlock ? "flex w-fit" : "inline-flex"} max-w-full overflow-hidden content-surface${className ? ` ${className}` : ""}`
      }
      data-poracode-image-card="true"
    >
      <button
        type="button"
        className={
          isTile
            ? "relative block size-full cursor-zoom-in bg-black/20"
            : "relative block min-w-0 max-w-full cursor-zoom-in bg-black/20"
        }
        aria-label={
          overflowCount && overflowCount > 0
            ? t`Open image preview (+${overflowCount} more)`
            : t`Open image preview`
        }
        disabled={!hasSource}
        onClick={openPreview}
      >
        {/* Blurred stand-in for a host-held image, painted in the slot the <img>
            has already reserved via its intrinsic width/height. Scaled past the
            edges so the blur has no visible border, and dropped from the tree
            once the real image loads. The image paints above it as soon as the
            browser decodes it, independently of React's load state. */}
        {showPreview ? (
          <span
            aria-hidden="true"
            className="absolute inset-0 scale-110 bg-cover bg-center blur-lg"
            style={{ backgroundImage: `url("${source.preview!}")` }}
          />
        ) : null}
        {/* A new URL needs its own image element: browsers can retain the old
            bitmap while a replacement request loads. Keep the surrounding slot. */}
        {hasSource ? (
          <img
            ref={imageRef}
            key={source.src}
            src={source.src}
            alt={imageAlt}
            draggable={false}
            decoding="async"
            onLoad={(event) => {
              const { naturalWidth: nw, naturalHeight: nh } = event.currentTarget;
              const hasNatural = nw > 0 && nh > 0;
              if (hasNatural && dimensionKey) {
                rememberInlineImageDimensions(dimensionKey, nw, nh);
              }
              setLoadState((prev) => ({
                src: source.src,
                key: dimensionKey,
                loaded: true,
                naturalWidth: hasNatural ? nw : prev.naturalWidth,
                naturalHeight: hasNatural ? nh : prev.naturalHeight,
              }));
            }}
            onError={() => {
              setLoadState((prev) => ({
                src: source.src,
                key: dimensionKey,
                loaded: true,
                naturalWidth: prev.naturalWidth,
                naturalHeight: prev.naturalHeight,
              }));
              onSourceError?.();
            }}
            {...(slotDimensions && !isTile
              ? { width: slotDimensions.width, height: slotDimensions.height }
              : {})}
            {...(reservedSlot ? { style: reservedSlot } : {})}
            className={`${isTile ? "block size-full object-cover" : chatInlineImageClass} relative${imageClassName ? ` ${imageClassName}` : ""}`}
          />
        ) : (
          <span
            aria-hidden="true"
            className={isTile ? "block size-full bg-black/10" : "block max-w-full bg-black/10"}
            {...(reservedSlot ? { style: reservedSlot } : {})}
          />
        )}
        {overlay}
      </button>
      {hasSource && !overlay && showActions ? (
        <span className="poracode-image-action-toolbar absolute right-1.5 top-1.5 flex items-center gap-0.5 rounded-lg bg-black/50 p-0.5 backdrop-blur-sm transition-opacity duration-150">
          <CopyImageButton resolveFullSource={fullSource} />
          <DownloadImageButton fileName={source.fileName} resolveFullSource={fullSource} />
          <ImageActionButton label={t`Open preview`} onClick={openPreview}>
            <Maximize2 className="size-3.5" />
          </ImageActionButton>
        </span>
      ) : null}
    </span>
  );
});

function CopyImageButton({
  resolveFullSource,
}: {
  resolveFullSource: () => Promise<ImageViewSource>;
}) {
  const { t } = useLingui();
  const [copied, setCopied] = useState(false);

  async function onCopy() {
    try {
      const data = await toClipboardPngBytes(await resolveFullSource());
      const ok = await readBridge().copyImageToClipboard({ data });
      if (!ok) {
        console.warn("Clipboard rejected the image (unsupported format)");
        return;
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      console.error("Failed to copy image to clipboard", err);
      toast.danger(friendlyError(err));
    }
  }

  return (
    <ImageActionButton label={copied ? t`Copied` : t`Copy image`} onClick={() => void onCopy()}>
      {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
    </ImageActionButton>
  );
}

function DownloadImageButton({
  fileName,
  resolveFullSource,
}: {
  fileName: string;
  resolveFullSource: () => Promise<ImageViewSource>;
}) {
  const { t } = useLingui();
  async function onDownload() {
    try {
      const data = await fetchImageBytes((await resolveFullSource()).src);
      await readBridge().saveImageFile({ data, suggestedName: fileName });
    } catch (err) {
      console.error("Failed to save image", err);
      toast.danger(friendlyError(err));
    }
  }

  return (
    <ImageActionButton label={t`Download image`} onClick={() => void onDownload()}>
      <Download className="size-3.5" />
    </ImageActionButton>
  );
}

function ImageActionButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className="flex size-6 items-center justify-center rounded-3xl text-white/80 transition-colors hover:bg-white/20 hover:text-white"
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      {children}
    </button>
  );
}
