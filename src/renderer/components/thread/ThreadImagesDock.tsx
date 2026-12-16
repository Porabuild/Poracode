import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Film, Images, Play } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { openImageLightbox } from "@/renderer/components/composer/ImageLightbox";
import { lightboxImageKey } from "@/renderer/components/composer/lightboxTypes";
import { useImageViewportPriority } from "@/renderer/components/common/useImageViewportPriority";
import { useRenderOnNotify } from "@/renderer/state/remoteServers/useRemoteImageReadiness";
import type { ThreadGalleryImage } from "./ChatPane/parts/items/threadGalleryImages";
import { DownsampledThumb } from "./DownsampledThumb";
import { CountBadge } from "@/renderer/components/common/CountBadge";
import {
  ThreadDockBody,
  ThreadDockCollapseButton,
  ThreadDockHeader,
  ThreadDockSection,
} from "./ThreadDockUI";
import { threadVideosForLightbox, type ThreadVideo } from "./threadVideos";

const EMPTY_VIDEOS: readonly ThreadVideo[] = [];
const subscribeEmptyImage = () => () => undefined;
const emptyImageSnapshot = () => "";
/** Subpixel tolerance when checking whether the horizontal strip is pinned at its trailing edge. */
const PIN_TO_END_THRESHOLD_PX = 4;

interface TrailingScrollState {
  node: HTMLDivElement;
  resetKey: string | undefined;
  pinnedToEnd: boolean;
  measured: boolean;
  suspended: boolean;
  scrollLeft: number;
  programmaticScrollLeft: number | null;
  headKey: string;
}

function videoMediaKey(video: ThreadVideo): string {
  return `video:${video.target}`;
}

function imageMediaKey(image: ThreadGalleryImage): string {
  return `image:${lightboxImageKey(image) ?? ""}`;
}

function chronologicalHeadKey(
  gallery: readonly ThreadGalleryImage[],
  videos: readonly ThreadVideo[],
): string {
  const oldestVideo = videos.at(-1);
  if (oldestVideo) return videoMediaKey(oldestVideo);
  const oldestImage = gallery.at(-1);
  return oldestImage ? imageMediaKey(oldestImage) : "";
}

function findChronologicalKeyIndex(
  key: string,
  gallery: readonly ThreadGalleryImage[],
  videos: readonly ThreadVideo[],
): number {
  let index = 0;
  for (let i = videos.length - 1; i >= 0; i--, index++) {
    if (videoMediaKey(videos[i]!) === key) return index;
  }
  for (let i = gallery.length - 1; i >= 0; i--, index++) {
    if (imageMediaKey(gallery[i]!) === key) return index;
  }
  return -1;
}

function writeScrollLeft(state: TrailingScrollState, el: HTMLDivElement, target: number) {
  const prev = el.scrollLeft;
  el.scrollLeft = target;
  const actual = el.scrollLeft;
  if (Math.abs(actual - prev) > 0.5) {
    state.programmaticScrollLeft = actual;
  }
  state.scrollLeft = actual;
}

/**
 * Keeps the horizontal media strip anchored to its trailing (newest) edge on
 * initial open, expand, thread switch, resize, and live arrivals when pinned,
 * while preserving the user's scroll position when scrolled left into history
 * (including across `<Activity>` hide/restore cycles and left-edge prepends).
 */
function useTrailingMediaScroll({
  active,
  threadId,
  gallery,
  videos,
}: {
  active: boolean;
  threadId: string | undefined;
  gallery: readonly ThreadGalleryImage[];
  videos: readonly ThreadVideo[];
}) {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const stateRef = useRef<TrailingScrollState | null>(null);

  useLayoutEffect(() => {
    return () => {
      if (stateRef.current) stateRef.current.suspended = true;
    };
  }, []);

  useLayoutEffect(() => {
    const el = stripRef.current;
    if (!el) {
      stateRef.current = null;
      return;
    }
    if (!active) {
      if (stateRef.current?.measured) stateRef.current.suspended = true;
      return;
    }

    const headKey = chronologicalHeadKey(gallery, videos);
    if (
      !stateRef.current ||
      stateRef.current.node !== el ||
      stateRef.current.resetKey !== threadId
    ) {
      stateRef.current = {
        node: el,
        resetKey: threadId,
        pinnedToEnd: true,
        measured: false,
        suspended: false,
        scrollLeft: 0,
        programmaticScrollLeft: null,
        headKey,
      };
    }

    const state = stateRef.current;
    if (el.clientWidth === 0) {
      if (!state.measured) state.headKey = headKey;
      else state.suspended = true;
      return;
    }

    const maxScrollLeft = Math.max(0, el.scrollWidth - el.clientWidth);
    if (!state.measured || state.pinnedToEnd) {
      writeScrollLeft(state, el, maxScrollLeft);
      state.measured = true;
      state.suspended = false;
    } else {
      if (state.suspended) {
        state.suspended = false;
        writeScrollLeft(state, el, Math.min(maxScrollLeft, Math.max(0, state.scrollLeft)));
      }
      if (state.headKey && headKey !== state.headKey) {
        const prevHeadIndex = findChronologicalKeyIndex(state.headKey, gallery, videos);
        if (prevHeadIndex > 0 && gridRef.current) {
          const first = gridRef.current.firstElementChild as HTMLElement | null;
          const child = gridRef.current.children[prevHeadIndex] as HTMLElement | undefined;
          const delta = first && child ? child.offsetLeft - first.offsetLeft : 0;
          if (delta > 0) {
            writeScrollLeft(state, el, Math.min(maxScrollLeft, Math.max(0, el.scrollLeft + delta)));
          }
        }
      }
      if (el.scrollLeft > maxScrollLeft) {
        writeScrollLeft(state, el, maxScrollLeft);
      }
    }

    state.headKey = headKey;
  }, [active, threadId, gallery, videos]);

  useEffect(() => {
    const el = stripRef.current;
    if (!active || !el || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      const state = stateRef.current;
      const current = stripRef.current;
      if (!state || !current || current.clientWidth === 0) return;
      const maxScrollLeft = Math.max(0, current.scrollWidth - current.clientWidth);
      if (!state.measured || state.pinnedToEnd) {
        writeScrollLeft(state, current, maxScrollLeft);
        state.measured = true;
        state.suspended = false;
      } else if (state.suspended) {
        state.suspended = false;
        writeScrollLeft(state, current, Math.min(maxScrollLeft, Math.max(0, state.scrollLeft)));
      } else if (current.scrollLeft > maxScrollLeft) {
        writeScrollLeft(state, current, maxScrollLeft);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [active]);

  const handleScroll = () => {
    const state = stateRef.current;
    const el = stripRef.current;
    if (!active || !state || !el || el.clientWidth === 0 || !state.measured) return;
    if (
      state.programmaticScrollLeft !== null &&
      Math.abs(el.scrollLeft - state.programmaticScrollLeft) <= 0.5
    ) {
      state.programmaticScrollLeft = null;
      return;
    }
    state.programmaticScrollLeft = null;
    state.scrollLeft = el.scrollLeft;
    const maxScrollLeft = Math.max(0, el.scrollWidth - el.clientWidth);
    state.pinnedToEnd = maxScrollLeft - el.scrollLeft <= PIN_TO_END_THRESHOLD_PX;
  };

  return { stripRef, gridRef, handleScroll };
}

/**
 * Right-panel "Media" section (formerly "Images"): a 2-row horizontal mosaic
 * laid out chronologically (earliest on the left, latest on the right, matching
 * the lightbox), starting scrolled to the trailing/newest end so users browse
 * right-to-left into older history. Image thumbnails lazy-load and downsample
 * to a 2x device-pixel cover rect; video tiles show a compact play badge +
 * filename. Clicking any tile opens the fullscreen lightbox at that item.
 */
export function ThreadImagesDock({
  gallery,
  videos = EMPTY_VIDEOS,
  threadId,
  visible = true,
}: {
  gallery: readonly ThreadGalleryImage[];
  videos?: readonly ThreadVideo[];
  /** Enables live gallery updates in the open lightbox when provided. */
  threadId?: string | undefined;
  visible?: boolean;
}) {
  const { t } = useLingui();
  const [collapsed, setCollapsed] = useState(false);
  const totalCount = gallery.length + videos.length;
  const { stripRef, gridRef, handleScroll } = useTrailingMediaScroll({
    active: !collapsed && visible && totalCount > 0,
    threadId,
    gallery,
    videos,
  });
  if (totalCount === 0) return null;
  const label = t`Media`;
  const chronologicalVideos = [...videos].reverse();
  const chronologicalGallery = [...gallery].reverse();

  function openMediaAt(index: number) {
    openImageLightbox(
      [...threadVideosForLightbox(chronologicalVideos, threadId), ...chronologicalGallery],
      index,
      threadId ? { liveThreadId: threadId, includeThreadVideos: true } : undefined,
    );
  }

  return (
    <ThreadDockSection
      placement="right"
      collapsed={collapsed}
      ariaLabel={label}
      className="min-w-0"
    >
      <div data-images-dock="true" className="min-w-0">
        <ThreadDockHeader
          icon={Images}
          title={label}
          collapse={{ collapsed, onToggle: () => setCollapsed(!collapsed) }}
          actions={
            <ThreadDockCollapseButton
              collapsed={collapsed}
              label={collapsed ? t`Expand media` : t`Collapse media`}
              onPress={() => setCollapsed(!collapsed)}
            />
          }
        >
          <CountBadge className="ml-auto">{totalCount}</CountBadge>
        </ThreadDockHeader>
        {!collapsed ? (
          <ThreadDockBody padding="media">
            {/* Full-bleed strip: the negative margin cancels the body's side
                padding so scrolled tiles run to the card edges, while the
                inner w-max grid keeps both left and right resting insets in
                scrollWidth. No stable gutter: it would reserve a vertical
                scrollbar strip on the right. */}
            <div
              ref={stripRef}
              onScroll={handleScroll}
              className="-mx-2.5 overflow-x-auto overflow-y-hidden pb-1"
              role="list"
              aria-label={t`Thread media`}
            >
              <div
                ref={gridRef}
                role="none"
                className="grid w-max auto-cols-max grid-flow-col grid-rows-2 gap-1.5 px-2.5"
              >
                {chronologicalVideos.map((video, index) => (
                  <div key={videoMediaKey(video)} role="listitem" className="shrink-0">
                    <button
                      type="button"
                      aria-label={t`Open video ${index + 1} of ${chronologicalVideos.length}: ${video.name}`}
                      title={video.name || t`Open video preview`}
                      className="group relative flex h-24 w-40 items-center justify-center overflow-hidden content-surface focus-visible:outline-1 focus-visible:outline-offset-[-1px] focus-visible:outline-focus"
                      onClick={() => openMediaAt(index)}
                    >
                      <span className="flex size-8 items-center justify-center rounded-full border border-foreground/15 bg-background/80 text-foreground shadow-sm backdrop-blur-sm transition-transform duration-150 group-hover:scale-105">
                        <Play className="size-3.5 translate-x-[1px] fill-current" />
                      </span>
                      <span className="absolute inset-x-0 bottom-0 flex items-center gap-1 bg-gradient-to-t from-black/75 via-black/45 to-transparent px-2 pb-1.5 pt-4 text-left text-[11px] font-medium text-white">
                        <Film className="size-3 shrink-0 opacity-85" />
                        <span className="truncate">{video.name}</span>
                      </span>
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 rounded-[inherit] bg-foreground/0 transition-colors duration-150 group-hover:bg-foreground/10"
                      />
                    </button>
                  </div>
                ))}
                {chronologicalGallery.map((img, index) => (
                  <div key={imageMediaKey(img)} role="listitem" className="shrink-0">
                    <button
                      type="button"
                      aria-label={t`Open image ${index + 1} of ${chronologicalGallery.length}`}
                      title={img.alt || t`Open image preview`}
                      className="group relative block h-24 w-40 overflow-hidden content-surface focus-visible:outline-1 focus-visible:outline-offset-[-1px] focus-visible:outline-focus"
                      onClick={() => openMediaAt(chronologicalVideos.length + index)}
                    >
                      <ThreadImageThumbnail image={img} visible={visible} />
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 rounded-[inherit] bg-foreground/0 transition-colors duration-150 group-hover:bg-foreground/10"
                      />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </ThreadDockBody>
        ) : null}
      </div>
    </ThreadDockSection>
  );
}

function ThreadImageThumbnail({ image, visible }: { image: ThreadGalleryImage; visible: boolean }) {
  const resource = image.resource;
  const { viewportRef, priority } = useImageViewportPriority(visible && resource !== undefined);
  const active = visible && resource !== undefined && priority === "foreground";
  const onNotify = useRenderOnNotify();
  const resolvedSrc = useSyncExternalStore(
    active
      ? (listener) => resource.subscribe(onNotify(listener), "foreground")
      : subscribeEmptyImage,
    active ? resource.getSnapshot : emptyImageSnapshot,
  );
  useEffect(() => {
    if (active && !resolvedSrc) resource.request("foreground");
  });
  const src = resource ? resolvedSrc : image.src;
  return (
    <span ref={viewportRef} className="block size-full">
      {src ? (
        <DownsampledThumb
          src={src}
          alt={image.alt || ""}
          cssPx={160}
          fit="cover"
          resolutionScale={2}
          className="size-full rounded-[inherit] object-cover [image-rendering:high-quality]"
        />
      ) : null}
    </span>
  );
}
