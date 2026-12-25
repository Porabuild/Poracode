import {
  useCallback,
  useEffect,
  useEffectEvent,
  useReducer,
  useState,
  useSyncExternalStore,
} from "react";
import type { LightboxImage } from "./lightboxTypes";

/** Position of a slide relative to the open image. */
export type LightboxSlidePosition = "previous" | "current" | "next";

interface ImageSize {
  width: number;
  height: number;
}

/**
 * Per-URL progressive-load facts shared by every slide. Add-only and keyed by
 * URL, so a render that transiently selects another image can never record the
 * wrong one, and a slide that leaves the track and returns keeps what it learned.
 */
export interface LightboxSlideRegistry {
  /** Originals known to paint. An original that never loads is never counted. */
  decodedSrcs: ReadonlySet<string>;
  /** Originals that failed to load or decode. */
  failedSrcs: ReadonlySet<string>;
  /** Natural size of each placeholder, reported when it loads. */
  placeholderSizes: ReadonlyMap<string, ImageSize>;
  markDecoded: (src: string) => void;
  markFailed: (src: string) => void;
  recordPlaceholderSize: (src: string, width: number, height: number) => void;
}

const emptySrcs: ReadonlySet<string> = new Set();
const emptySizes: ReadonlyMap<string, ImageSize> = new Map();

/** Add-only; returns the same set when `src` is already present so nothing re-renders. */
function withSrc(srcs: ReadonlySet<string>, src: string): ReadonlySet<string> {
  return srcs.has(src) ? srcs : new Set(srcs).add(src);
}

export function useLightboxSlideRegistry(): LightboxSlideRegistry {
  const [decodedSrcs, setDecodedSrcs] = useState(emptySrcs);
  const [failedSrcs, setFailedSrcs] = useState(emptySrcs);
  const [placeholderSizes, setPlaceholderSizes] = useState(emptySizes);
  return {
    decodedSrcs,
    failedSrcs,
    placeholderSizes,
    markDecoded: (src) => setDecodedSrcs((previous) => withSrc(previous, src)),
    markFailed: (src) => setFailedSrcs((previous) => withSrc(previous, src)),
    recordPlaceholderSize: (src, width, height) =>
      setPlaceholderSizes((previous) => {
        const known = previous.get(src);
        return known?.width === width && known.height === height
          ? previous
          : new Map(previous).set(src, { width, height });
      }),
  };
}

/** What one slide paints, derived from its image and what the registry knows. */
export interface LightboxSlideSource {
  /** The resolved original, or "" while it is pending or has been retired. */
  fullSrc: string;
  /** Card painted ahead of the original, or "" when nothing should paint ahead of it. */
  placeholderSrc: string;
  /** URL the slide's `<img>` paints, or "" for an empty slide. */
  displaySrc: string;
  isDecoded: boolean;
  /** The original failed to load or decode and has not painted since. */
  isFailed: boolean;
  /** The slide paints its placeholder because the original is not decoded yet. */
  showingPlaceholder: boolean;
}

const EMPTY_SOURCE: LightboxSlideSource = {
  fullSrc: "",
  placeholderSrc: "",
  displaySrc: "",
  isDecoded: false,
  isFailed: false,
  showingPlaceholder: false,
};

export const subscribeEmptyImage = () => () => undefined;
const emptyImageSnapshot = () => "";

/**
 * URL a slide paints ahead of the original, or "" when there is none. It can
 * equal the original (a small managed image's card coordinate is its full
 * coordinate); the stage then treats it as the original rather than a
 * placeholder, while a neighbor still paints it.
 *
 * An image whose resource serves downscaled cards owns its placeholder: only
 * the resource's live card is used, never the opener's `previewSrc`, which may
 * name a card the cache has since evicted and revoked. Otherwise the preview
 * the opener already displayed is used, unless its original has been retired by
 * the resource (the original URL was revoked, so the thumbnail shares its
 * fate); a preview that is itself the opened `src` has no separate original to
 * retire.
 */
function previewCandidateSrc(
  selected: LightboxImage | undefined,
  fullSrc: string,
  resourcePreviewSrc: string,
): string {
  if (!selected) return "";
  const retiredOriginal =
    selected.resource !== undefined &&
    selected.src !== "" &&
    selected.src !== selected.previewSrc &&
    fullSrc !== selected.src;
  return selected.resource?.getPreviewSnapshot
    ? resourcePreviewSrc
    : selected.previewSrc && !retiredOriginal
      ? selected.previewSrc
      : "";
}

/**
 * Counts every notification of a slide's or strip tile's resource
 * subscriptions. The request effects depend on it: a failed or evicted image
 * notifies when its retry window lapses with its URL still "" on both sides, so
 * no snapshot changes, and only this count makes the effect ask again. Unrelated
 * renders leave it alone, so they never re-request. `bump` is stable.
 */
export function useNotifyRevision(): readonly [revision: number, bump: () => void] {
  const [revision, bump] = useReducer((count: number) => count + 1, 0);
  return [revision, bump];
}

/**
 * Progressive source of one slide.
 *
 * The current slide follows its resource, requests the original, and decodes
 * it off-screen behind the card. A neighbor never touches the original's
 * request or subscription: it paints the original only when that is already
 * resolved and decoded, else the card (requested at prefetch priority), and an
 * image without a resource paints its `previewSrc`, else its `src`.
 */
export function useLightboxSlideSource(
  image: LightboxImage | undefined,
  position: LightboxSlidePosition,
  registry: LightboxSlideRegistry,
): LightboxSlideSource {
  const isCurrent = position === "current";
  const resource = image?.resource;
  const [revision, bump] = useNotifyRevision();
  // `useSyncExternalStore` resubscribes whenever `subscribe` changes identity,
  // and a resubscribe re-requests the image. These are stable per resource and
  // priority (not per render) so a render that changes neither never refetches;
  // the dependencies are the resource's identity, which the React Compiler
  // cannot see changing, so it would keep none of them stable.
  const subscribeOriginal = useCallback(
    (listener: () => void) =>
      isCurrent && resource
        ? resource.subscribe(() => {
            bump();
            listener();
          })
        : subscribeEmptyImage(),
    [isCurrent, resource, bump],
  );
  const resolvedSrc = useSyncExternalStore(
    subscribeOriginal,
    resource?.getSnapshot ?? emptyImageSnapshot,
  );
  // The host's downscaled card: painted while the original loads.
  const subscribePreview = useCallback(
    (listener: () => void) =>
      resource?.subscribePreview
        ? resource.subscribePreview(
            () => {
              bump();
              listener();
            },
            isCurrent ? "focus" : "prefetch",
          )
        : subscribeEmptyImage(),
    [isCurrent, resource, bump],
  );
  const resourcePreviewSrc = useSyncExternalStore(
    subscribePreview,
    resource?.getPreviewSnapshot ?? emptyImageSnapshot,
  );
  const isVideo = image?.kind === "video";
  const fullSrc = image ? (resource ? resolvedSrc : image.src) : "";
  const previewSrc = isVideo ? "" : previewCandidateSrc(image, fullSrc, resourcePreviewSrc);
  // A candidate equal to the original is the original, not a placeholder for it.
  const placeholderSrc = previewSrc === fullSrc ? "" : previewSrc;
  const isDecoded = registry.decodedSrcs.has(fullSrc);
  const recordDecoded = useEffectEvent((src: string) => registry.markDecoded(src));
  const recordFailed = useEffectEvent((src: string) => registry.markFailed(src));

  const displaySrc = isCurrent
    ? placeholderSrc && !isDecoded
      ? placeholderSrc
      : fullSrc
    : !image
      ? ""
      : isVideo
        ? (image.previewSrc ?? "")
        : resource
          ? fullSrc && isDecoded
            ? fullSrc
            : previewSrc
          : image.previewSrc || image.src;

  const hasPlaceholder = placeholderSrc !== "";
  const hasDisplay = displaySrc !== "";
  const requestCurrentForRevision = useEffectEvent(
    (_revision: number, placeholderPresent: boolean) => {
      if (!resource) return;
      // Ask for the card first when nothing paints yet; the original follows.
      if (!placeholderPresent) resource.requestPreview?.("focus");
      resource.request();
    },
  );
  useEffect(() => {
    if (!isCurrent || !resource || resolvedSrc) return;
    // `revision` re-runs this when a notification lapses a failure's retry window.
    requestCurrentForRevision(revision, hasPlaceholder);
  }, [isCurrent, resource, resolvedSrc, hasPlaceholder, revision]);

  const requestNeighborForRevision = useEffectEvent((_revision: number) => {
    if (!resource) return;
    // Refs of 128 KiB or less have no separate card: the preview coordinate is
    // the original itself, so this small prefetch is the whole fetch the
    // neighbor ever makes. Larger refs fetch only their downscaled card.
    resource.requestPreview?.("prefetch");
  });
  useEffect(() => {
    if (isCurrent || !resource || hasDisplay) return;
    // `revision` is a retry trigger, as in the effect above.
    requestNeighborForRevision(revision);
  }, [isCurrent, resource, hasDisplay, revision]);

  useEffect(() => {
    if (!isCurrent || isVideo || !fullSrc || !placeholderSrc || fullSrc === placeholderSrc) return;
    if (isDecoded) return;
    let active = true;
    const decoding = new Image();
    decoding.src = fullSrc;
    void decoding.decode().then(
      () => {
        if (active) recordDecoded(fullSrc);
      },
      () => {
        if (active) recordFailed(fullSrc);
      },
    );
    return () => {
      active = false;
    };
  }, [isCurrent, isVideo, fullSrc, placeholderSrc, isDecoded]);

  if (!image) return EMPTY_SOURCE;
  return {
    fullSrc,
    placeholderSrc,
    displaySrc,
    isDecoded,
    isFailed: registry.failedSrcs.has(fullSrc) && !isDecoded,
    showingPlaceholder: displaySrc !== "" && displaySrc === placeholderSrc && !isDecoded,
  };
}
