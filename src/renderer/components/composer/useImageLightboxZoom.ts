import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { isDismissPointerType, isVerticalDrag } from "./lightboxDismissMath";
import { recordVelocitySample, releaseVelocity, type VelocitySample } from "./lightboxPagerMath";
import type { LightboxDismissController } from "./useImageLightboxDismiss";
import type { LightboxSwipeController } from "./useImageLightboxPager";

export const MIN_SCALE = 1;
/** Zoom ceiling for images that carry no more detail than the fitted size shows. */
export const BASE_MAX_SCALE = 4;
/** Hard ceiling regardless of how large the original is. */
export const ABSOLUTE_MAX_SCALE = 32;
/** At the adaptive ceiling one image pixel spans this many CSS pixels. */
export const NATIVE_DETAIL_FACTOR = 2;
/** Toolbar zoom ladder; the largest reachable step is capped by the measured ceiling. */
const ZOOM_STEPS = [1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32] as const;
const ZOOM_STEP_EPSILON = 0.001;

const DOUBLE_CLICK_SCALE = 2;
const WHEEL_LINE_HEIGHT_PX = 16;
const WHEEL_ZOOM_RATE = 0.002;
/** Quiet period after the last ctrl-wheel event before the raster layer is released. */
const WHEEL_SETTLE_MS = 150;
const CLICK_SUPPRESS_DISTANCE = 4;
const SWIPE_LOCK_DISTANCE = 10;
const SWIPE_HORIZONTAL_RATIO = 1.2;
/** Slack, in px, when deciding that a zoomed image rests against a horizontal pan bound. */
const PAN_EDGE_EPSILON_PX = 1;

function isHorizontalSwipe(dx: number, dy: number, minDistance: number): boolean {
  return Math.abs(dx) >= minDistance && Math.abs(dx) > Math.abs(dy) * SWIPE_HORIZONTAL_RATIO;
}

/** Layout width of the stage: one page of the pager. */
function stageWidth(stage: HTMLDivElement | null): number {
  return stage ? stage.clientWidth || stage.getBoundingClientRect().width : 0;
}

type Point = { x: number; y: number };

type ImageMetrics = Pick<
  HTMLImageElement,
  "naturalWidth" | "naturalHeight" | "clientWidth" | "clientHeight"
>;

interface ZoomState {
  /** Fraction of the original displayed at the minimum (fitted) zoom. */
  fit: number;
  scale: number;
  pan: Point;
  animate: boolean;
  /** Measured per image and layout; see {@link lightboxMaxScale}. */
  maxScale: number;
}

/**
 * Independent owners of the stage's compositor promotion. Each input source
 * sets and clears only its own flag, so one finishing never ends another's
 * in-flight gesture.
 */
interface InteractionState {
  pointer: boolean;
  gesture: boolean;
  wheel: boolean;
}

const IDLE_INTERACTION: InteractionState = { pointer: false, gesture: false, wheel: false };

/** Returns `previous` when the patch changes nothing so idle updates never re-render. */
function patchInteraction(
  previous: InteractionState,
  patch: Partial<InteractionState>,
): InteractionState {
  const next = { ...previous, ...patch };
  return next.pointer === previous.pointer &&
    next.gesture === previous.gesture &&
    next.wheel === previous.wheel
    ? previous
    : next;
}

interface PointerEntry {
  pointerId: number;
  pointerType: string;
  x: number;
  y: number;
  startX: number;
  startY: number;
  imageKey: string;
  resetRevision: number;
  captureTarget: HTMLElement;
  /** Recent horizontal positions, for the swipe's release velocity. Shared across updates. */
  samples: VelocitySample[];
  /** Recent vertical positions (in `x`), for the dismissal's release velocity. Shared likewise. */
  verticalSamples: VelocitySample[];
}

/** Which horizontal pan bounds a zoomed image rests against. */
interface PanEdges {
  /** The image's left edge is showing: its pan is at the positive bound. */
  left: boolean;
  /** The image's right edge is showing: its pan is at the negative bound. */
  right: boolean;
}

const NO_EDGES: PanEdges = { left: false, right: false };

interface NativeGestureEvent extends Event {
  readonly scale?: number;
  readonly clientX?: number;
  readonly clientY?: number;
}

interface NativeGestureState {
  /** Cumulative WebKit gesture scale; each change applies the ratio from this. */
  scale: number;
}

/**
 * Highest useful zoom for an image: the scale at which one image pixel spans
 * {@link NATIVE_DETAIL_FACTOR} CSS pixels, bounded to
 * [{@link BASE_MAX_SCALE}, {@link ABSOLUTE_MAX_SCALE}]. Layout size is the
 * untransformed box (`clientWidth` / `clientHeight`), so the result does not
 * depend on the current zoom. Unmeasurable input keeps the base ceiling.
 */
export function lightboxMaxScale(
  naturalWidth: number,
  naturalHeight: number,
  layoutWidth: number,
  layoutHeight: number,
): number {
  for (const value of [naturalWidth, naturalHeight, layoutWidth, layoutHeight]) {
    if (!Number.isFinite(value) || value <= 0) return BASE_MAX_SCALE;
  }
  const detailScale =
    NATIVE_DETAIL_FACTOR * Math.max(naturalWidth / layoutWidth, naturalHeight / layoutHeight);
  return Math.min(ABSOLUTE_MAX_SCALE, Math.max(BASE_MAX_SCALE, detailScale));
}

function clampScale(value: number, maxScale: number): number {
  return Math.min(maxScale, Math.max(MIN_SCALE, value));
}

function nextZoomInScale(scale: number, maxScale: number): number {
  const step = ZOOM_STEPS.find((candidate) => candidate > scale + ZOOM_STEP_EPSILON);
  return step === undefined ? maxScale : Math.min(step, maxScale);
}

function nextZoomOutScale(scale: number): number {
  const step = ZOOM_STEPS.findLast((candidate) => candidate < scale - ZOOM_STEP_EPSILON);
  return Math.max(step ?? MIN_SCALE, MIN_SCALE);
}

function clampPan(
  point: Point,
  scale: number,
  stage: HTMLDivElement | null,
  image: ImageMetrics | null,
): Point {
  if (!stage || !image || scale <= MIN_SCALE) return { x: 0, y: 0 };
  const maxX = Math.max(0, (image.clientWidth * scale - stage.clientWidth) / 2);
  const maxY = Math.max(0, (image.clientHeight * scale - stage.clientHeight) / 2);
  return {
    x: Math.min(maxX, Math.max(-maxX, point.x)),
    y: Math.min(maxY, Math.max(-maxY, point.y)),
  };
}

/** Pointer position relative to the stage's center. */
function stageAnchor(stage: HTMLDivElement | null, clientX: number, clientY: number): Point {
  if (!stage) return { x: 0, y: 0 };
  const rect = stage.getBoundingClientRect();
  return {
    x: clientX - (rect.left + rect.width / 2),
    y: clientY - (rect.top + rect.height / 2),
  };
}

function zoomedState(
  previous: ZoomState,
  requestedScale: number,
  oldAnchor: Point,
  newAnchor: Point,
  animate: boolean,
  stage: HTMLDivElement | null,
  image: ImageMetrics | null,
): ZoomState {
  const scale = clampScale(requestedScale, previous.maxScale);
  const ratio = scale / previous.scale;
  const pan = {
    x: newAnchor.x - (oldAnchor.x - previous.pan.x) * ratio,
    y: newAnchor.y - (oldAnchor.y - previous.pan.y) * ratio,
  };
  return { ...previous, scale, pan: clampPan(pan, scale, stage, image), animate };
}

/**
 * Re-measure the zoom ceiling from the rendered image and pull the current
 * scale and pan back inside it. Returns `previous` when nothing changed so an
 * unchanged layout never re-renders.
 */
function measuredZoomState(
  previous: ZoomState,
  stage: HTMLDivElement | null,
  image: ImageMetrics | null,
  preservePixels = false,
): ZoomState {
  const maxScale = image
    ? lightboxMaxScale(
        image.naturalWidth,
        image.naturalHeight,
        image.clientWidth,
        image.clientHeight,
      )
    : previous.maxScale;
  // clientWidth rounds a height-constrained image to whole pixels.
  const fit =
    image && image.naturalWidth && image.clientWidth
      ? Math.min(
          1,
          image.clientHeight === stage?.clientHeight && image.naturalHeight
            ? image.clientHeight / image.naturalHeight
            : image.clientWidth / image.naturalWidth,
        )
      : 1;
  // Keep the user's chosen pixel scale when switching stages or resizing.
  const scale =
    !preservePixels || previous.scale === MIN_SCALE
      ? Math.min(previous.scale, maxScale)
      : clampScale((previous.scale * previous.fit) / fit, maxScale);
  const pan = clampPan(previous.pan, scale, stage, image);
  if (
    fit === previous.fit &&
    maxScale === previous.maxScale &&
    scale === previous.scale &&
    pan.x === previous.pan.x &&
    pan.y === previous.pan.y
  ) {
    return previous;
  }
  return { ...previous, fit, maxScale, scale, pan };
}

function midpoint(first: PointerEntry, second: PointerEntry): Point {
  return { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
}

function distance(first: PointerEntry, second: PointerEntry): number {
  return Math.hypot(second.x - first.x, second.y - first.y);
}

function readGestureScale(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Zoom, pan, and continuous gesture state for the shared image lightbox.
 *
 * Continuous wheel, touch, and WebKit gesture input share one functional zoom
 * updater so React batching cannot drop increments. Toolbar and double-click
 * zoom use the same clamped math but keep the CSS transition.
 */
export function useImageLightboxZoom(
  currentImageKey: string | undefined,
  swipe?: LightboxSwipeController,
  dismiss?: LightboxDismissController,
  canvas = false,
) {
  const [zoom, setZoom] = useState<ZoomState>({
    fit: 1,
    scale: MIN_SCALE,
    pan: { x: 0, y: 0 },
    animate: true,
    maxScale: BASE_MAX_SCALE,
  });
  // Set only while a pan, pinch, swipe or wheel zoom is in flight. The stage
  // image promotes its own compositor layer then; leaving the promotion on
  // keeps Chromium rastering at the scale-1 size and stretching it.
  const [interaction, setInteraction] = useState(IDLE_INTERACTION);
  const interacting = interaction.pointer || interaction.gesture || interaction.wheel;
  const wheelSettleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [interactionImageKey, setInteractionImageKey] = useState(currentImageKey);
  if (interactionImageKey !== currentImageKey) {
    setInteractionImageKey(currentImageKey);
    // A new image ends native-gesture and wheel zoom in flight; the pointer
    // flag is cleared by the cleanup that releases that image's pointers.
    if (interaction.gesture || interaction.wheel) {
      setInteraction((previous) => patchInteraction(previous, { gesture: false, wheel: false }));
    }
  }
  const [resetRevision, setResetRevision] = useState(0);
  // The generation a pointer that goes down now belongs to: the image and zoom
  // reset it started under, kept in a ref so a handler never reads a stale one.
  const generationRef = useRef({ imageKey: currentImageKey ?? "", resetRevision });
  useLayoutEffect(() => {
    generationRef.current = { imageKey: currentImageKey ?? "", resetRevision };
  }, [currentImageKey, resetRevision]);
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const canvasMetrics = useRef<ImageMetrics | null>(null);
  const metricsRef = canvas ? canvasMetrics : imageRef;
  const pointersRef = useRef(new Map<number, PointerEntry>());
  const nativeGestureRef = useRef<NativeGestureState | null>(null);
  const suppressClickRef = useRef(false);
  const preserveClickSuppressionRef = useRef(false);
  const hadMultiTouchRef = useRef(false);
  const swipeLockedRef = useRef(false);
  // A single finger or pen at fit scale is classified once, at the swipe slop: a drag
  // that is then more vertical than horizontal is locked to dismissing the lightbox.
  const dismissDecidedRef = useRef(false);
  const dismissLockedRef = useRef(false);
  // Set once a zoomed single-touch gesture has been classified (as a swipe or a pan).
  const zoomGestureDecidedRef = useRef(false);
  // The pan bounds the zoomed image rested against when the gesture began.
  const edgesAtStartRef = useRef<PanEdges>(NO_EDGES);

  useEffect(() => {
    if (canvas) return;
    function handleResize() {
      setZoom((previous) => measuredZoomState(previous, stageRef.current, imageRef.current, true));
    }
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [canvas]);

  // An already-decoded image (cached, or navigated back to) never fires `load`
  // again, so measure it as soon as it is on screen.
  useLayoutEffect(() => {
    const image = imageRef.current;
    if (canvas || currentImageKey === undefined || !image?.complete) return;
    setZoom((previous) => measuredZoomState(previous, stageRef.current, image, true));
  }, [currentImageKey, canvas]);

  useEffect(
    () => () => {
      if (wheelSettleTimerRef.current !== undefined) clearTimeout(wheelSettleTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (currentImageKey === undefined) return;
    const stage = stageRef.current;
    if (!stage) return;

    function zoomAtFactor(factor: number, anchor: Point) {
      if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return;
      setZoom((previous) =>
        zoomedState(
          previous,
          previous.scale * factor,
          anchor,
          anchor,
          false,
          stageRef.current,
          metricsRef.current,
        ),
      );
    }

    function onWheel(event: WheelEvent) {
      if (!event.ctrlKey && (!canvas || event.target instanceof HTMLTextAreaElement)) return;
      event.preventDefault();
      event.stopPropagation();
      // A WebKit gesture already owns this pinch; the synthesized ctrl-wheel
      // must not apply the same scale a second time.
      if (nativeGestureRef.current) return;
      const stageHeight = stageRef.current?.clientHeight ?? 0;
      const deltaPixels =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? event.deltaY * WHEEL_LINE_HEIGHT_PX
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? event.deltaY * stageHeight
            : event.deltaY;
      if (!Number.isFinite(deltaPixels) || deltaPixels === 0) return;
      setInteraction((previous) => patchInteraction(previous, { wheel: true }));
      if (wheelSettleTimerRef.current !== undefined) clearTimeout(wheelSettleTimerRef.current);
      wheelSettleTimerRef.current = setTimeout(() => {
        wheelSettleTimerRef.current = undefined;
        setInteraction((previous) => patchInteraction(previous, { wheel: false }));
      }, WHEEL_SETTLE_MS);
      zoomAtFactor(
        Math.exp(-deltaPixels * WHEEL_ZOOM_RATE),
        stageAnchor(stage, event.clientX, event.clientY),
      );
    }

    function onGestureStart(rawEvent: Event) {
      const event = rawEvent as NativeGestureEvent;
      event.preventDefault();
      // A locked swipe owns the gesture, as it does for an extra finger: Safari
      // must neither zoom the page nor let the image zoom under the swipe.
      if (swipeLockedRef.current) return;
      event.stopPropagation();
      suppressClickRef.current = true;
      nativeGestureRef.current = {
        scale: readGestureScale(event.scale) ?? 1,
      };
      setInteraction((previous) => patchInteraction(previous, { gesture: true }));
    }

    function onGestureChange(rawEvent: Event) {
      const event = rawEvent as NativeGestureEvent;
      event.preventDefault();
      if (swipeLockedRef.current) return;
      event.stopPropagation();
      const nextScale = readGestureScale(event.scale);
      if (nextScale === null) return;
      const gesture = nativeGestureRef.current;
      if (!gesture) return;
      setInteraction((previous) => patchInteraction(previous, { gesture: true }));
      const previousScale = gesture.scale;
      gesture.scale = nextScale;
      // Touch pointers already own this pinch.
      if (pointersRef.current.size >= 2) return;
      const clientX = event.clientX;
      const clientY = event.clientY;
      const anchor =
        typeof clientX === "number" &&
        Number.isFinite(clientX) &&
        typeof clientY === "number" &&
        Number.isFinite(clientY)
          ? stageAnchor(stage, clientX, clientY)
          : { x: 0, y: 0 };
      zoomAtFactor(nextScale / previousScale, anchor);
    }

    function onGestureEnd(rawEvent: Event) {
      rawEvent.preventDefault();
      rawEvent.stopPropagation();
      nativeGestureRef.current = null;
      setInteraction((previous) => patchInteraction(previous, { gesture: false }));
    }

    stage.addEventListener("wheel", onWheel, { passive: false });
    stage.addEventListener("gesturestart", onGestureStart, { passive: false });
    stage.addEventListener("gesturechange", onGestureChange, { passive: false });
    stage.addEventListener("gestureend", onGestureEnd, { passive: false });
    return () => {
      stage.removeEventListener("wheel", onWheel);
      stage.removeEventListener("gesturestart", onGestureStart);
      stage.removeEventListener("gesturechange", onGestureChange);
      stage.removeEventListener("gestureend", onGestureEnd);
    };
  }, [currentImageKey, canvas, metricsRef]);

  // A key+revision generation owns only the pointers started in that generation.
  useEffect(() => {
    if (currentImageKey === undefined) return;
    const pointers = pointersRef.current;
    const imageKeyForEffect = currentImageKey;
    const revisionForEffect = resetRevision;
    nativeGestureRef.current = null;
    // The flags themselves clear during render (new image) or in `resetZoom`.
    if (wheelSettleTimerRef.current !== undefined) {
      clearTimeout(wheelSettleTimerRef.current);
      wheelSettleTimerRef.current = undefined;
    }
    swipeLockedRef.current = false;
    dismissDecidedRef.current = false;
    dismissLockedRef.current = false;
    zoomGestureDecidedRef.current = false;
    hadMultiTouchRef.current = false;
    if (preserveClickSuppressionRef.current) {
      preserveClickSuppressionRef.current = false;
    } else {
      suppressClickRef.current = false;
    }
    return () => {
      const owned = [...pointers.values()].filter(
        (entry) =>
          entry.imageKey === imageKeyForEffect && entry.resetRevision === revisionForEffect,
      );
      for (const entry of owned) pointers.delete(entry.pointerId);
      for (const entry of owned) {
        if (entry.captureTarget.hasPointerCapture(entry.pointerId)) {
          entry.captureTarget.releasePointerCapture(entry.pointerId);
        }
      }
      // Released captures arrive as `lostpointercapture` for entries that no
      // longer exist, so the finish path would never clear the flag.
      if (owned.length > 0 && pointers.size === 0) {
        setInteraction((previous) => patchInteraction(previous, { pointer: false }));
      }
    };
  }, [currentImageKey, resetRevision]);

  function zoomToScale(nextScale: (previous: ZoomState) => number) {
    setZoom((previous) => {
      const scale = clampScale(nextScale(previous), previous.maxScale);
      return {
        ...previous,
        scale,
        pan: clampPan(previous.pan, scale, stageRef.current, metricsRef.current),
        animate: true,
      };
    });
  }

  /** Wire to the stage `<img onLoad>`: the original's natural size sets the ceiling. */
  function measureImage() {
    if (canvas) return;
    setZoom((previous) => measuredZoomState(previous, stageRef.current, imageRef.current));
  }

  function measureCanvas(image: ImageMetrics) {
    canvasMetrics.current = image;
    setZoom((previous) => measuredZoomState(previous, stageRef.current, image, true));
  }

  function zoomIn() {
    zoomToScale(({ scale, maxScale, fit }) => {
      const step = nextZoomInScale(scale, maxScale);
      return scale < 1 / fit - ZOOM_STEP_EPSILON ? Math.min(step, 1 / fit) : step;
    });
  }

  function zoomOut() {
    zoomToScale(({ scale, fit }) => {
      const step = nextZoomOutScale(scale);
      return scale > 1 / fit + ZOOM_STEP_EPSILON ? Math.max(step, 1 / fit) : step;
    });
  }

  function resetZoom() {
    if (wheelSettleTimerRef.current !== undefined) {
      clearTimeout(wheelSettleTimerRef.current);
      wheelSettleTimerRef.current = undefined;
    }
    setInteraction((previous) => patchInteraction(previous, { gesture: false, wheel: false }));
    setResetRevision((revision) => revision + 1);
    setZoom((previous) => ({
      fit: 1,
      scale: MIN_SCALE,
      pan: { x: 0, y: 0 },
      animate: true,
      maxScale: previous.maxScale,
    }));
  }

  function onDoubleClick(event: ReactMouseEvent<HTMLImageElement>) {
    event.preventDefault();
    event.stopPropagation();
    const anchor = stageAnchor(stageRef.current, event.clientX, event.clientY);
    setZoom((previous) => {
      if (previous.scale > MIN_SCALE) {
        return {
          fit: previous.fit,
          scale: MIN_SCALE,
          pan: { x: 0, y: 0 },
          animate: true,
          maxScale: previous.maxScale,
        };
      }
      return zoomedState(
        previous,
        DOUBLE_CLICK_SCALE,
        anchor,
        anchor,
        true,
        stageRef.current,
        imageRef.current,
      );
    });
  }

  /** Horizontal pan bounds the current zoomed image rests against. */
  function panEdgesNow(): PanEdges {
    const stage = stageRef.current;
    const image = imageRef.current;
    if (!stage || !image || zoom.scale <= MIN_SCALE) return NO_EDGES;
    const maxX = Math.max(0, (image.clientWidth * zoom.scale - stage.clientWidth) / 2);
    return {
      left: zoom.pan.x >= maxX - PAN_EDGE_EPSILON_PX,
      right: zoom.pan.x <= -maxX + PAN_EDGE_EPSILON_PX,
    };
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    const firstPointer = pointersRef.current.size === 0;
    if (firstPointer) {
      suppressClickRef.current = false;
      hadMultiTouchRef.current = false;
      swipeLockedRef.current = false;
      dismissDecidedRef.current = false;
      dismissLockedRef.current = false;
      zoomGestureDecidedRef.current = false;
    }
    // A swipe owns the gesture until every finger lifts: an extra finger neither
    // pinches nor abandons it, and the swipe carries on with the first finger.
    if (!firstPointer && swipeLockedRef.current) {
      suppressClickRef.current = true;
      return;
    }
    const isTouch = event.pointerType === "touch";
    // A finger landing on a settling track freezes it where it is and the pager owns the
    // gesture from here: there is no slop to wait for, so a swipe down cannot dismiss.
    if (isTouch && firstPointer && swipe?.begin()) swipeLockedRef.current = true;
    const image = metricsRef.current;
    // Swiping needs no image, so a touch registers without one; zoom and pan do. A pen
    // registers at fit scale too, so a swipe down can dismiss; a mouse never does.
    const penDismisses = dismiss !== undefined && isDismissPointerType(event.pointerType);
    if (
      !isTouch &&
      (!image || event.button !== (canvas ? 1 : 0) || (zoom.scale <= MIN_SCALE && !penDismisses))
    ) {
      return;
    }
    if (isTouch && firstPointer) edgesAtStartRef.current = panEdgesNow();
    const captureTarget =
      event.target instanceof HTMLElement &&
      (event.target === imageRef.current || (canvas && event.target instanceof HTMLCanvasElement))
        ? event.target
        : event.currentTarget;
    captureTarget.setPointerCapture(event.pointerId);
    pointersRef.current.set(event.pointerId, {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      x: event.clientX,
      y: event.clientY,
      startX: event.clientX,
      startY: event.clientY,
      imageKey: generationRef.current.imageKey,
      resetRevision: generationRef.current.resetRevision,
      captureTarget,
      samples: [{ t: event.timeStamp, x: event.clientX }],
      verticalSamples: [{ t: event.timeStamp, x: event.clientY }],
    });
    if (pointersRef.current.size >= 2) {
      suppressClickRef.current = true;
      hadMultiTouchRef.current = true;
      // A second finger ends a dismissal drag, which snaps back; the pinch takes over.
      if (dismissLockedRef.current) {
        dismissLockedRef.current = false;
        dismiss?.cancel();
      }
    }
    setInteraction((previous) => patchInteraction(previous, { pointer: true }));
    setZoom((previous) => (previous.animate ? { ...previous, animate: false } : previous));
    if (!isTouch && zoom.scale > MIN_SCALE) event.preventDefault();
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const entry = pointersRef.current.get(event.pointerId);
    if (
      !entry ||
      entry.imageKey !== (currentImageKey ?? "") ||
      entry.resetRevision !== resetRevision
    ) {
      return;
    }
    const before = [...pointersRef.current.values()].slice(0, 2);
    const previousX = entry.x;
    const previousY = entry.y;
    const updated = { ...entry, x: event.clientX, y: event.clientY };
    pointersRef.current.set(event.pointerId, updated);
    const after = [...pointersRef.current.values()].slice(0, 2);
    const moved = event.clientX !== previousX || event.clientY !== previousY;
    if (
      moved &&
      (pointersRef.current.size >= 2 ||
        Math.hypot(event.clientX - entry.startX, event.clientY - entry.startY) >=
          CLICK_SUPPRESS_DISTANCE)
    ) {
      suppressClickRef.current = true;
    }
    if (after.length >= 2) {
      if (!moved) return;
      const beforeFirst = before[0];
      const beforeSecond = before[1];
      const afterFirst = after[0];
      const afterSecond = after[1];
      if (!beforeFirst || !beforeSecond || !afterFirst || !afterSecond) return;
      // Pinch zoom scales the image; with none there is nothing to scale.
      if (!metricsRef.current) return;
      const oldDistance = distance(beforeFirst, beforeSecond);
      const newDistance = distance(afterFirst, afterSecond);
      if (oldDistance <= 0 || newDistance <= 0) return;
      const oldMidpoint = midpoint(beforeFirst, beforeSecond);
      const newMidpoint = midpoint(afterFirst, afterSecond);
      const oldAnchor = stageAnchor(stageRef.current, oldMidpoint.x, oldMidpoint.y);
      const newAnchor = stageAnchor(stageRef.current, newMidpoint.x, newMidpoint.y);
      setZoom((previous) =>
        zoomedState(
          previous,
          previous.scale * (newDistance / oldDistance),
          oldAnchor,
          newAnchor,
          false,
          stageRef.current,
          metricsRef.current,
        ),
      );
      return;
    }
    if (!moved) return;
    // A single finger draws until a second finger takes over the gesture.
    if (canvas && entry.pointerType === "touch" && !hadMultiTouchRef.current) return;
    if (
      dismiss &&
      zoom.scale <= MIN_SCALE &&
      !hadMultiTouchRef.current &&
      !swipeLockedRef.current &&
      isDismissPointerType(entry.pointerType)
    ) {
      const totalX = event.clientX - entry.startX;
      const totalY = event.clientY - entry.startY;
      if (!dismissDecidedRef.current && Math.hypot(totalX, totalY) >= SWIPE_LOCK_DISTANCE) {
        dismissDecidedRef.current = true;
        if (isVerticalDrag(totalX, totalY)) {
          dismissLockedRef.current = true;
        } else if (entry.pointerType === "touch" && swipe) {
          // The decision is final both ways: anything not vertical belongs to the pager
          // from this movement on, with no second ratio gate to stall a diagonal drag.
          swipeLockedRef.current = true;
        }
      }
      if (dismissLockedRef.current) {
        recordVelocitySample(entry.verticalSamples, event.timeStamp, event.clientY);
        dismiss.drag(totalY);
        return;
      }
    }
    if (entry.pointerType === "touch" && !hadMultiTouchRef.current && swipe) {
      recordVelocitySample(entry.samples, event.timeStamp, event.clientX);
      const totalX = event.clientX - entry.startX;
      const totalY = event.clientY - entry.startY;
      if (zoom.scale <= MIN_SCALE || swipeLockedRef.current) {
        if (swipeLockedRef.current || isHorizontalSwipe(totalX, totalY, SWIPE_LOCK_DISTANCE)) {
          swipeLockedRef.current = true;
          swipe.drag(totalX, stageWidth(stageRef.current));
        }
        return;
      }
      // Zoomed: the first locked movement decides the whole gesture. Starting
      // against a pan bound and moving horizontally outward past it pages; any
      // other gesture pans, with the pan following the finger until it is decided.
      if (!zoomGestureDecidedRef.current && Math.hypot(totalX, totalY) >= SWIPE_LOCK_DISTANCE) {
        zoomGestureDecidedRef.current = true;
        const edges = edgesAtStartRef.current;
        const outward = totalX < 0 ? edges.right : edges.left;
        if (outward && isHorizontalSwipe(totalX, totalY, SWIPE_LOCK_DISTANCE)) {
          swipeLockedRef.current = true;
        }
      }
      if (swipeLockedRef.current) {
        swipe.drag(totalX, stageWidth(stageRef.current));
        return;
      }
    }
    // At fit scale there is nothing to pan; a pen or a lone image has no swipe above.
    if (zoom.scale <= MIN_SCALE) return;
    const deltaX = event.clientX - previousX;
    const deltaY = event.clientY - previousY;
    setZoom((previous) => ({
      ...previous,
      pan: clampPan(
        { x: previous.pan.x + deltaX, y: previous.pan.y + deltaY },
        previous.scale,
        stageRef.current,
        metricsRef.current,
      ),
      animate: false,
    }));
  }

  function finishPointer(event: ReactPointerEvent<HTMLDivElement>, allowSwipeCommit: boolean) {
    const entry = pointersRef.current.get(event.pointerId);
    if (!entry) return;
    pointersRef.current.delete(event.pointerId);
    if (entry.captureTarget.hasPointerCapture(event.pointerId)) {
      entry.captureTarget.releasePointerCapture(event.pointerId);
    }
    const wasSwiping = swipeLockedRef.current;
    const wasDismissing = dismissLockedRef.current;
    if (pointersRef.current.size === 0) {
      swipeLockedRef.current = false;
      dismissDecidedRef.current = false;
      dismissLockedRef.current = false;
      zoomGestureDecidedRef.current = false;
      hadMultiTouchRef.current = false;
      setInteraction((previous) => patchInteraction(previous, { pointer: false }));
    }
    if (wasDismissing && dismiss) {
      setZoom((previous) => (previous.animate ? previous : { ...previous, animate: true }));
      if (
        !allowSwipeCommit ||
        entry.imageKey !== (currentImageKey ?? "") ||
        entry.resetRevision !== resetRevision
      ) {
        dismiss.cancel();
      } else {
        const velocity = releaseVelocity(entry.verticalSamples, event.timeStamp, event.clientY);
        dismiss.release(event.clientY - entry.startY, velocity);
      }
      return;
    }
    if (!wasSwiping || !swipe) return;
    setZoom((previous) => (previous.animate ? previous : { ...previous, animate: true }));
    if (
      !allowSwipeCommit ||
      entry.imageKey !== (currentImageKey ?? "") ||
      entry.resetRevision !== resetRevision
    ) {
      swipe.cancel();
      return;
    }
    const velocity = releaseVelocity(entry.samples, event.timeStamp, event.clientX);
    const navigates = swipe.release(
      event.clientX - entry.startX,
      velocity,
      stageWidth(stageRef.current),
    );
    // The click that follows a navigating swipe must not dismiss the lightbox
    // once the new image's reset would otherwise clear its suppression.
    if (navigates) preserveClickSuppressionRef.current = true;
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    finishPointer(event, true);
  }

  function endPointer(event: ReactPointerEvent<HTMLDivElement>) {
    finishPointer(event, false);
  }

  function onClickCapture(event: ReactMouseEvent<HTMLDivElement>) {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  }

  return {
    scale: zoom.scale,
    fit: zoom.fit,
    measureCanvas,
    maxScale: zoom.maxScale,
    pan: zoom.pan,
    animate: zoom.animate,
    interacting,
    stageRef,
    imageRef,
    zoomIn,
    zoomOut,
    resetZoom,
    onImageLoad: measureImage,
    onDoubleClick,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: endPointer,
    onLostPointerCapture: endPointer,
    onClickCapture,
  };
}
